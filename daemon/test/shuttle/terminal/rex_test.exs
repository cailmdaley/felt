defmodule Shuttle.Terminal.RexTest do
  use ExUnit.Case, async: true
  import ExUnit.CaptureLog
  alias Shuttle.{Test.Env, Test.FakeRex}
  alias Shuttle.Terminal.{Rex, RexBindings}
  @moduletag :tmp_dir
  @name "probe-01JABCDEFGHJKMNPQRSTVWXYZ-shuttle"

  setup %{tmp_dir: dir} do
    Env.put_app_env(:os_type, {:unix, :darwin})
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_app_env(:fake_rex, start_supervised!({FakeRex, []}))
    Env.put_app_env(:rex_runner, FakeRex)
    Env.put_app_env(:paste_submit_delay_ms, 0)
    :ok
  end

  @tag :reservation_preflight
  test "a read-only session-list timeout cannot reserve a never-launched name" do
    Env.put_app_env(:terminal_backend, Rex)
    FakeRex.reply("session.list", {"request timed out", :timeout})

    assert {:error, _} =
             Shuttle.Terminal.launch(FakeRex, "mint-b", "/tmp", "sleep 30\n",
               launch_evidence: false
             )

    refute Shuttle.Terminal.LaunchAttempts.pending?("mint-b")
    refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "session.create" in args end)
    FakeRex.clear_reply("session.list")
    FakeRex.sessions(%{"session:human" => %{label: "human", blocks: []}})
    FakeRex.reply("session.list_blocks", {"request timed out", :timeout})

    assert :ok =
             Shuttle.Terminal.launch(FakeRex, "mint-b", "/tmp", "sleep 30\n",
               launch_evidence: false
             )

    on_exit(fn ->
      for path <- Path.wildcard(Path.join(System.tmp_dir!(), "shuttle-run-mint-b.*.sh")),
          do: File.rm(path)
    end)
  end

  @tag :phantom
  test "a family session alone does not prove its bound worker block exists" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "/tmp/worker.sh", [])
    assert {:ok, %{"bindings" => %{@name => binding}}} = RexBindings.read()

    FakeRex.sessions(%{
      binding["session_id"] => %{
        label: "human sibling",
        blocks: [%{"block_id" => "block:human", "label" => "human"}]
      }
    })

    assert {:ok, []} = Rex.list(FakeRex)
  end

  @tag :phantom
  @tag :inventory_diagnostic
  test "a failed block inventory holds the whole inventory and names the unreadable session" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "/tmp/worker.sh", [])
    assert {:ok, %{"bindings" => %{@name => binding}}} = RexBindings.read()
    sid = binding["session_id"]
    sessions = Map.update!(FakeRex.state().sessions, sid, &%{&1 | label: "unreadable family"})
    FakeRex.sessions(sessions)
    FakeRex.reply("session.list_blocks", {"request timed out", :timeout})
    log = capture_log(fn -> assert {:error, :unknown} = Rex.list(FakeRex) end)
    assert log =~ sid
    assert log =~ "unreadable family"
    assert log =~ "request timed out"
    assert {:ok, %{"bindings" => %{@name => ^binding}}} = RexBindings.read()
  end

  test "version exposes unusable Rex configuration without probing the server", %{tmp_dir: dir} do
    Env.put_app_env(:terminal_backend, Rex)
    Env.put_env("SHUTTLE_REX_BIN", Path.join(dir, "missing-rex"))
    conn = ShuttleWeb.VersionController.show(Plug.Test.conn(:get, "/api/v1/version"), %{})

    assert %{
             "rex_backend" => %{
               "state" => "unavailable",
               "available" => false,
               "reason" => reason
             }
           } = Jason.decode!(conn.resp_body)

    assert reason =~ "executable not found"

    assert {:error, {:rex_server_unavailable, _}} =
             Shuttle.Terminal.launch(FakeRex, @name, "/tmp", "true")

    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    File.mkdir_p!(Path.dirname(RexBindings.path()))
    File.write!(RexBindings.path(), "invalid")
    assert %{state: "unavailable", available: false, reason: invalid} = Rex.health()
    assert invalid =~ "invalid_bindings"
    assert {:error, {:rex_server_unavailable, _}} = Rex.ensure_ready(FakeRex)
    assert FakeRex.calls() == []
  end

  test "Linux readiness starts a private persistent server with the selected tailscaled", %{
    tmp_dir: dir
  } do
    Env.put_app_env(:os_type, {:unix, :linux})
    Env.put_app_env(:tailscale_socket, "/private/tailscaled.sock")
    FakeRex.reply("whoami", {"server is not running", 4})
    assert :ok = Rex.ensure_ready(FakeRex)
    [{_, argv, _}] = Enum.filter(FakeRex.calls(), fn {_, args, _} -> "start" in args end)

    assert argv ==
             Shuttle.Rex.flags() ++
               [
                 "server",
                 "start",
                 "--state-dir",
                 Path.join(dir, "rex/state"),
                 "--restore=false",
                 "--tailscaled-socket",
                 "/private/tailscaled.sock",
                 "--extra-listen",
                 "tailnet://:7297"
               ]

    assert Bitwise.band(File.stat!(Path.join(dir, "rex")).mode, 0o777) == 0o700
    assert :ok = Rex.ensure_ready(FakeRex)
    assert Enum.count(FakeRex.calls(), fn {_, args, _} -> "start" in args end) == 1
    refute Enum.any?(FakeRex.calls(), fn {bin, args, _} -> bin == "open" or "stop" in args end)
  end

  test "Linux watcher accepts only a receipt whose live process runs that worker script", %{
    tmp_dir: dir
  } do
    Env.put_app_env(:os_type, {:unix, :linux})
    proc_root = Path.join(dir, "proc")
    Env.put_app_env(:proc_root, proc_root)
    whoami = FakeRex.fixture("whoami")
    sid = "session:receipt-probe"
    bid = "block:receipt-probe"
    binding = %{"session_id" => sid, "block_id" => bid, "created_at" => "now"}
    assert :ok = RexBindings.put(@name, binding, whoami["host_id"])

    pid = 12345
    script_path = Path.join(dir, "shuttle-run-#{@name}.123.sh")
    File.mkdir_p!(Path.join([proc_root, to_string(pid)]))

    File.write!(
      Path.join([proc_root, to_string(pid), "cmdline"]),
      "/bin/bash\0-l\0#{script_path}\0"
    )

    receipt = RexBindings.pid_path(bid)
    File.mkdir_p!(Path.dirname(receipt))
    File.write!(receipt, "#{pid}\n#{bid}\n")

    for _ <- 1..60, do: assert(:present = Rex.probe(FakeRex, @name))
    assert FakeRex.calls() == []

    # A run script started before the receipt dropped its session line, under
    # a Rex that sets no REX_SESSION, left that line empty.
    for session_line <- [sid, ""] do
      File.write!(receipt, "#{pid}\n#{session_line}\n#{bid}\n")
      assert :present = Rex.probe(FakeRex, @name)
      assert FakeRex.calls() == []
    end

    File.write!(receipt, "#{pid}\n#{sid}\nblock:replaced\n")
    assert :absent = Rex.probe(FakeRex, @name)
    assert FakeRex.calls() != []

    assert :ok = RexBindings.put(@name, binding, whoami["host_id"])
    File.write!(receipt, "not-a-pid\n#{sid}\n#{bid}\n")
    Agent.update(Shuttle.Env.app(:fake_rex), fn state -> %{state | calls: []} end)
    assert :absent = Rex.probe(FakeRex, @name)
    assert FakeRex.calls() != []

    assert :ok = RexBindings.put(@name, binding, whoami["host_id"])
    reused_pid = String.to_integer(System.pid())
    reused_cmdline = Path.join([proc_root, to_string(reused_pid), "cmdline"])
    File.mkdir_p!(Path.dirname(reused_cmdline))
    File.write!(reused_cmdline, "beam.smp\0")
    File.write!(receipt, "#{reused_pid}\n#{sid}\n#{bid}\n")
    Agent.update(Shuttle.Env.app(:fake_rex), fn state -> %{state | calls: []} end)
    assert :absent = Rex.probe(FakeRex, @name)
    assert FakeRex.calls() != []
  end

  test "Linux falls back to local-only without tailscaled and logs the missing listener" do
    Env.put_app_env(:os_type, {:unix, :linux})
    Env.put_app_env(:tailscale_socket, "system")
    FakeRex.reply("whoami", {"server is not running", 4})

    Env.put_app_env(:fake_rex_hook, fn
      "server.start" ->
        if Enum.any?(FakeRex.calls(), fn {_, args, _} -> "start" in args end),
          do: FakeRex.clear_reply("server.start"),
          else: FakeRex.reply("server.start", {"Failed to connect to local Tailscale daemon", 1})

      _ ->
        :ok
    end)

    assert capture_log(fn -> assert :ok = Rex.ensure_ready(FakeRex) end) =~ "local-only"
    [first, second] = for {_, args, _} <- FakeRex.calls(), "start" in args, do: args
    assert "--extra-listen" in first
    refute "--tailscaled-socket" in first
    refute "--extra-listen" in second
    refute "--tailscaled-socket" in second
  end

  test "Linux readiness uses embedded Tailscale when rex_tailscale_hostname is set", %{
    tmp_dir: dir
  } do
    Env.put_app_env(:os_type, {:unix, :linux})
    Env.put_app_env(:tailscale_socket, "/private/tailscaled.sock")
    host_file = Path.join(dir, "host.json")
    File.write!(host_file, ~s({"terminal":"rex","rex_tailscale_hostname":"rex-worker"}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host_file)
    FakeRex.reply("whoami", {"server is not running", 4})

    assert :ok = Rex.ensure_ready(FakeRex)
    [{_, argv, _}] = Enum.filter(FakeRex.calls(), fn {_, args, _} -> "start" in args end)

    assert argv ==
             Shuttle.Rex.flags() ++
               [
                 "server",
                 "start",
                 "--state-dir",
                 Path.join(dir, "rex/state"),
                 "--restore=false",
                 "--tailscale",
                 "--tailscale-hostname",
                 "rex-worker"
               ]

    refute "--tailscaled-socket" in argv
    refute "--extra-listen" in argv
  end

  test "Linux embedded Tailscale falls back once to local-only on startup error", %{tmp_dir: dir} do
    Env.put_app_env(:os_type, {:unix, :linux})
    host_file = Path.join(dir, "host.json")
    File.write!(host_file, ~s({"terminal":"rex","rex_tailscale_hostname":"rex-worker"}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host_file)
    FakeRex.reply("whoami", {"server is not running", 4})

    Env.put_app_env(:fake_rex_hook, fn
      "server.start" ->
        if Enum.any?(FakeRex.calls(), fn {_, args, _} -> "start" in args end),
          do: FakeRex.clear_reply("server.start"),
          else: FakeRex.reply("server.start", {"tsnet init failed", 1})

      _ ->
        :ok
    end)

    assert capture_log(fn -> assert :ok = Rex.ensure_ready(FakeRex) end) =~ "local-only"
    [first, second] = for {_, args, _} <- FakeRex.calls(), "start" in args, do: args
    assert "--tailscale" in first
    assert "--tailscale-hostname" in first
    assert "rex-worker" in first
    refute "--extra-listen" in first
    refute "--tailscale" in second
    refute "--tailscale-hostname" in second
  end

  test "tailscale_status extracts state and requires https.state available for endpoint" do
    base = FakeRex.fixture("whoami")

    assert Shuttle.Rex.tailscale_status(FakeRex) == nil

    running_available =
      Map.put(base, "tailscale", %{
        "state" => "running",
        "dns_name" => "rex-worker.example.ts.net",
        "https" => %{"state" => "available", "url" => "https://rex-worker.example.ts.net"}
      })

    FakeRex.reply("whoami", {Jason.encode!(running_available), 0})

    assert Shuttle.Rex.tailscale_status(FakeRex) == %{
             state: "running",
             endpoint: "https://rex-worker.example.ts.net"
           }

    running_pending =
      Map.put(base, "tailscale", %{
        "state" => "running",
        "dns_name" => "rex-worker.example.ts.net",
        "https" => %{"state" => "pending", "url" => "https://rex-worker.example.ts.net"}
      })

    FakeRex.reply("whoami", {Jason.encode!(running_pending), 0})
    assert Shuttle.Rex.tailscale_status(FakeRex) == %{state: "running", endpoint: nil}

    needs_login =
      Map.put(base, "tailscale", %{
        "state" => "needs_login",
        "auth_url" => "https://login.tailscale.com/a/example",
        "dns_name" => "rex-worker.example.ts.net"
      })

    FakeRex.reply("whoami", {Jason.encode!(needs_login), 0})
    assert Shuttle.Rex.tailscale_status(FakeRex) == %{state: "needs_login", endpoint: nil}

    needs_approval =
      Map.put(base, "tailscale", %{
        "state" => "needs_machine_approval"
      })

    FakeRex.reply("whoami", {Jason.encode!(needs_approval), 0})

    assert Shuttle.Rex.tailscale_status(FakeRex) == %{
             state: "needs_machine_approval",
             endpoint: nil
           }

    disabled_error =
      Map.put(base, "tailscale", %{
        "state" => "disabled",
        "error" => "tsnet init failed"
      })

    FakeRex.reply("whoami", {Jason.encode!(disabled_error), 0})
    assert Shuttle.Rex.tailscale_status(FakeRex) == %{state: "disabled", endpoint: nil}

    FakeRex.reply("whoami", {"server is not running", 4})
    assert Shuttle.Rex.tailscale_status(FakeRex) == nil
  end

  test "Linux startup failure propagates, and uncertain liveness never starts a server" do
    Env.put_app_env(:os_type, {:unix, :linux})
    FakeRex.reply("whoami", {"request timed out", :timeout})
    assert :ok = Rex.ensure_ready(FakeRex)
    refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "start" in args end)
    FakeRex.reply("whoami", {"not found", 3})
    assert :ok = Rex.ensure_ready(FakeRex)
    refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "start" in args end)
    FakeRex.reply("whoami", {"server is not running", 4})
    FakeRex.reply("server.start", {"permission denied", 1})

    assert capture_log(fn ->
             assert {:error, {:rex_server_unavailable, reason}} = Rex.ensure_ready(FakeRex)
             assert reason =~ "permission denied"
           end) =~ "local-only"
  end

  test "Linux owner reveals a worker to its attached app without activating it" do
    Env.put_app_env(:os_type, {:unix, :linux})
    FakeRex.clients([%{"client_id" => "client:app", "info" => %{"kind" => "app"}}])
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    conn =
      ShuttleWeb.AttachController.reveal(Plug.Test.conn(:post, "/api/v1/terminal/reveal"), %{
        "name" => @name
      })

    assert %{"revealed" => true} = Jason.decode!(conn.resp_body)

    assert [{_, _, opts}] =
             Enum.filter(FakeRex.calls(), fn {_, args, _} -> "client.perform" in args end)

    assert %{"args" => %{"session_id" => _, "window_id" => _}} = Jason.decode!(opts[:input])
    refute Enum.any?(FakeRex.calls(), fn {bin, _, _} -> bin == "open" end)
  end

  test "Linux owner reports no app client and an absent worker" do
    Env.put_app_env(:os_type, {:unix, :linux})
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    conn =
      ShuttleWeb.AttachController.reveal(Plug.Test.conn(:post, "/api/v1/terminal/reveal"), %{
        "name" => @name
      })

    assert conn.status == 422
    body = Jason.decode!(conn.resp_body)
    assert body == %{"code" => "no_app_client", "error" => "No Rex app client is attached"}

    whoami_ts =
      Map.put(FakeRex.fixture("whoami"), "tailscale", %{
        "state" => "running",
        "dns_name" => "rex-worker.example.ts.net",
        "https" => %{"state" => "available", "url" => "https://rex-worker.example.ts.net"}
      })

    FakeRex.reply("whoami", {Jason.encode!(whoami_ts), 0})

    conn =
      ShuttleWeb.AttachController.reveal(Plug.Test.conn(:post, "/api/v1/terminal/reveal"), %{
        "name" => @name
      })

    assert conn.status == 422

    assert Jason.decode!(conn.resp_body) == %{
             "code" => "no_app_client",
             "error" => "No Rex app client is attached",
             "endpoint" => "https://rex-worker.example.ts.net"
           }

    whoami_pending =
      Map.put(FakeRex.fixture("whoami"), "tailscale", %{
        "state" => "running",
        "dns_name" => "rex-worker.example.ts.net",
        "https" => %{"state" => "pending", "url" => "https://rex-worker.example.ts.net"}
      })

    FakeRex.reply("whoami", {Jason.encode!(whoami_pending), 0})

    conn =
      ShuttleWeb.AttachController.reveal(Plug.Test.conn(:post, "/api/v1/terminal/reveal"), %{
        "name" => @name
      })

    assert conn.status == 422

    assert Jason.decode!(conn.resp_body) == %{
             "code" => "no_app_client",
             "error" => "No Rex app client is attached",
             "tailscale_state" => "running"
           }

    FakeRex.clear_reply("whoami")

    conn =
      ShuttleWeb.AttachController.reveal(Plug.Test.conn(:post, "/api/v1/terminal/reveal"), %{
        "name" => "missing"
      })

    assert %{"error" => reason, "code" => "absent", "name" => "missing"} =
             Jason.decode!(conn.resp_body)

    assert reason =~ "absent or unobservable"
    refute Enum.any?(FakeRex.calls(), fn {bin, _, _} -> bin == "open" end)
  end

  test "launch uses the captured specification and persists nested create IDs" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "/tmp/worker.sh", [])

    [{_, argv, opts}] =
      Enum.filter(FakeRex.calls(), fn {_, args, _} -> "session.create" in args end)

    assert "--autostart=false" in argv
    spec = Jason.decode!(opts[:input])

    expected =
      FakeRex.fixture("session_create_request")
      |> put_in(["initial_windows", Access.at(0), "layout", "block", "options", "cwd"], "/tmp")
      |> put_in(["initial_windows", Access.at(0), "layout", "block", "options", "command"], [
        "bash",
        "-l",
        "/tmp/worker.sh"
      ])

    assert spec == expected

    assert {:ok, %{"version" => 1, "server" => server, "bindings" => %{@name => binding}}} =
             RexBindings.read()

    assert server == FakeRex.fixture("whoami")["host_id"]
    assert binding["session_id"] == sid()
    assert binding["block_id"] == bid()
    assert {:ok, _, _} = DateTime.from_iso8601(binding["created_at"])
    assert Rex.probe(FakeRex, @name) == :present
  end

  test "rejects control-containing names before a create" do
    assert {:error, _} = Rex.launch(FakeRex, "bad\nlabel", "/tmp", "x", [])
    assert FakeRex.calls() == []
  end

  test "a 120-character fiber leaf launches with a unique bounded recovery index" do
    name =
      Shuttle.Dispatcher.session_name(String.duplicate("x", 120), "01KVBR5K0FZHZQK18845TZ01Q2")

    assert :ok = Rex.launch(FakeRex, name, "/tmp", "worker.sh", [])
    [{_, _, opts}] = Enum.filter(FakeRex.calls(), fn {_, args, _} -> "session.create" in args end)
    spec = Jason.decode!(opts[:input])
    label = spec["label"]
    assert String.length(label) == 127
    assert hd(spec["initial_windows"])["layout"]["block"]["label"] == label
    refute Rex.worker_label(name <> "other") == label
    assert {:ok, %{"bindings" => %{^name => binding}}} = RexBindings.read()
    assert :ok = RexBindings.delete(name, binding)
    assert :present = Rex.probe(FakeRex, name)
    assert {:ok, %{"bindings" => %{^name => %{"recovered" => true}}}} = RexBindings.read()
  end

  test "bound address survives label drift and takes precedence over duplicate labels" do
    seed()
    assert :present = Rex.probe(FakeRex, @name)

    FakeRex.sessions(%{
      sid() => %{label: "human rename", blocks: blocks()},
      "session:duplicate" => %{label: @name, blocks: blocks()}
    })

    assert :present = Rex.probe(FakeRex, @name)
    assert :ok = Rex.paste(FakeRex, @name, "first\nsecond")

    [paste, submit] =
      Enum.filter(FakeRex.calls(), fn {_, args, _} ->
        "block.event" in args or "send-key" in args
      end)

    {_, args, opts} = paste
    assert sid() in args

    assert Jason.decode!(opts[:input]) == %{
             "block_id" => bid(),
             "event" => %{"type" => "paste", "payload" => %{"text" => "first\nsecond"}}
           }

    assert {_,
            [
              "--autostart=false",
              "--timeout",
              "5s",
              "send-key",
              "-s",
              session,
              "-b",
              block,
              "enter"
            ], _} = submit

    assert session == sid() and block == bid()
  end

  test "duplicate label recovery is unknown and does not bind or destroy" do
    seed()

    FakeRex.sessions(
      Map.put(FakeRex.state().sessions, "session:duplicate", %{label: @name, blocks: blocks()})
    )

    assert capture_log(fn -> assert :unknown = Rex.probe(FakeRex, @name) end) =~
             "session:duplicate"

    assert {:ok, %{"bindings" => %{}} = doc} = RexBindings.read()
    assert map_size(doc["bindings"]) == 0
    refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "session.destroy" in args end)
  end

  test "bound session disappearance prunes, but transport failures preserve bindings" do
    seed()
    assert :present = Rex.probe(FakeRex, @name)

    for {status, expected} <- [{4, :absent}, {:timeout, :unknown}, {1, :unknown}] do
      FakeRex.reply("session.list_blocks", {"failure", status})
      assert Rex.probe(FakeRex, @name) == expected
      assert {:ok, %{"bindings" => %{@name => _}}} = RexBindings.read()
    end

    FakeRex.clear_reply("session.list_blocks")
    FakeRex.sessions(%{})
    assert :absent = Rex.probe(FakeRex, @name)
    assert {:ok, %{"bindings" => bindings}} = RexBindings.read()
    assert bindings == %{}
  end

  test "missing worker block destroys an empty owned session but preserves other panes" do
    own_seed()
    assert :present = Rex.probe(FakeRex, @name)
    FakeRex.sessions(%{sid() => %{label: @name, blocks: []}})
    assert :absent = Rex.probe(FakeRex, @name)
    assert FakeRex.state().sessions == %{}
    own_seed()
    assert :present = Rex.probe(FakeRex, @name)

    FakeRex.sessions(%{
      sid() => %{label: @name, blocks: [%{"block_id" => "block:other", "label" => "human"}]}
    })

    assert :absent = Rex.probe(FakeRex, @name)
    assert Map.has_key?(FakeRex.state().sessions, sid())
  end

  describe "a harness that takes a paste and its Enter at once" do
    setup %{tmp_dir: dir} do
      Env.put_env("SHUTTLE_SESSIONS_FILE", Path.join(dir, "sessions.jsonl"))
      own_seed()
      :ok
    end

    defp runs(harness) do
      Shuttle.SessionLedger.record(
        fiber: "tests/paste",
        session: "11111111-2222-3333-4444-555555555555",
        kind: :dispatch,
        tmux: @name,
        harness: harness,
        host: "test-host"
      )
    end

    defp typed do
      for {_, args, _} <- FakeRex.calls(),
          method <- ["block.method", "block.event", "send-key"],
          method in args,
          do: method
    end

    test "gets both in one call" do
      runs("codex")
      assert :ok = Rex.paste(FakeRex, @name, "first\nsecond")
      assert typed() == ["block.method"]
      {_, _, opts} = Enum.find(FakeRex.calls(), fn {_, args, _} -> "block.method" in args end)

      assert Jason.decode!(opts[:input]) == %{
               "block_id" => bid(),
               "method" => "input",
               "args" => %{"parts" => [%{"paste" => "first\nsecond"}, %{"key" => "enter"}]}
             }
    end

    test "gets them one after the other from a Rex without that call" do
      runs("claude-code")

      FakeRex.reply(
        "block.method",
        {~s|Error: stream response "control-3" failed: method not found: "input" (status=404 code=method_not_found)|,
         3}
      )

      assert :ok = Rex.paste(FakeRex, @name, "message")
      assert typed() == ["block.method", "block.event", "send-key"]
    end

    test "is not typed to twice when the call's outcome is unknown" do
      runs("codex")
      FakeRex.reply("block.method", {"request timed out", 1})
      assert {:error, {:unknown, _}} = Rex.paste(FakeRex, @name, "message")
      assert typed() == ["block.method"]
    end

    test "any other harness gets them one after the other" do
      runs("antigravity")
      assert :ok = Rex.paste(FakeRex, @name, "message")
      assert typed() == ["block.event", "send-key"]
    end
  end

  test "close destroys the session and binding; paste errors never submit" do
    own_seed()
    assert :present = Rex.probe(FakeRex, @name)
    FakeRex.reply("block.event", {"timeout", 1})
    assert {:error, {:unknown, _}} = Rex.paste(FakeRex, @name, "message")
    refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "send-key" in args end)
    FakeRex.reply("block.event", {"block not found", 3})
    assert {:error, reason} = Rex.paste(FakeRex, @name, "message")
    assert is_binary(reason)
    FakeRex.clear_reply("block.event")
    FakeRex.reply("send-key", {"timeout", 1})
    assert {:error, {:unknown, _}} = Rex.paste(FakeRex, @name, "message")
    FakeRex.clear_reply("send-key")
    assert :ok = Rex.close(FakeRex, @name)
    assert FakeRex.state().sessions == %{}
    assert :absent = Rex.close(FakeRex, @name)
  end

  test "lists bound names and recoverable worker labels, prunes stale bindings" do
    seed()
    assert :present = Rex.probe(FakeRex, @name)
    assert {:ok, [@name]} = Rex.list(FakeRex)
    FakeRex.sessions(%{sid() => %{label: "human rename", blocks: blocks()}})
    assert {:ok, [@name]} = Rex.list(FakeRex)
    FakeRex.sessions(%{})
    assert {:ok, []} = Rex.list(FakeRex)
    assert {:ok, %{"bindings" => bindings}} = RexBindings.read()
    assert bindings == %{}
    FakeRex.reply("session.list", {"timeout", 1})
    assert {:error, :unknown} = Rex.list(FakeRex)
    FakeRex.reply("session.list", {"server gone", 4})
    assert {:ok, []} = Rex.list(FakeRex)
  end

  test "a poll list restarts a server that was absent at the start of the tick" do
    Env.put_app_env(:os_type, {:unix, :linux})
    FakeRex.reply("whoami", {"server is not running", 4})

    assert {:ok, []} = Rex.list(FakeRex)
    assert Enum.count(FakeRex.calls(), fn {_, args, _} -> "start" in args end) == 1
    assert Enum.any?(FakeRex.calls(), fn {_, args, _} -> "session.list" in args end)
  end

  test "a poll list preserves uncertainty when the server cannot start" do
    Env.put_app_env(:os_type, {:unix, :linux})
    FakeRex.reply("whoami", {"server is not running", 4})
    FakeRex.reply("server.start", {"permission denied", 1})

    assert {:error, :unknown} = Rex.list(FakeRex)
    refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "session.list" in args end)
  end

  test "a poll list never starts Rex when whoami is uncertain or not found" do
    for failure <- [{"request timed out", :timeout}, {"not found", 3}] do
      FakeRex.reply("whoami", failure)

      assert {:error, :unknown} = Rex.list(FakeRex)
      refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "start" in args end)

      FakeRex.clear_reply("whoami")
    end
  end

  test "native rename is idempotent, refuses a conflicting live label, and owns native blocks" do
    seed()
    assert :ok = Rex.rename(FakeRex, sid(), "canonical")
    assert :ok = Rex.rename(FakeRex, sid(), "canonical")
    assert :present = Rex.probe(FakeRex, "canonical")
    assert Rex.owns_pane?(FakeRex, "canonical", bid())
    refute Rex.owns_pane?(FakeRex, "canonical", "block:other")
    assert :ok = Rex.rename(FakeRex, bid(), "new-name")
    assert {:ok, %{"bindings" => bindings}} = RexBindings.read()
    assert Map.keys(bindings) == ["new-name"]

    FakeRex.sessions(
      Map.put(FakeRex.state().sessions, "session:other", %{label: "taken", blocks: blocks()})
    )

    assert {:error, :rename_failed} = Rex.rename(FakeRex, sid(), "taken")
    assert FakeRex.state().sessions[sid()].label == "new-name"
  end

  test "release unbinds a claimed block and relabels it so no probe recovers the worker" do
    seed()
    assert :ok = Rex.rename(FakeRex, sid(), "canonical")
    assert :present = Rex.probe(FakeRex, "canonical")

    assert :ok = Rex.release(FakeRex, "canonical", "leaf")
    assert {:ok, %{"bindings" => bindings}} = RexBindings.read()
    assert bindings == %{}
    assert FakeRex.state().sessions[sid()].label == "leaf"
    assert Enum.map(FakeRex.state().sessions[sid()].blocks, & &1["label"]) == ["leaf"]
    assert :absent = Rex.probe(FakeRex, "canonical")
    assert {:ok, []} = Rex.list(FakeRex)
    assert Map.has_key?(FakeRex.state().sessions, sid())

    assert :absent = Rex.release(FakeRex, "canonical", "leaf")
  end

  defmodule ClaimRunner do
    def cmd("ps", ["-o", "lstart=", "-p", _], _opts), do: Process.get(:lstart, {"", 1})
    def cmd(bin, argv, opts), do: FakeRex.cmd(bin, argv, opts)
  end

  test "an exited claim's block is released through the facade, never closed" do
    Env.put_app_env(:terminal_backend, Rex)
    seed()
    assert :ok = Rex.rename(FakeRex, sid(), "canonical")
    Process.put(:lstart, {"Sat Nov 14 20:00:00 2026\n", 0})
    assert :ok = Shuttle.Terminal.Receipts.claim(ClaimRunner, "canonical", 77, "leaf")

    assert :ok = Shuttle.Terminal.release_exited(ClaimRunner, "canonical")
    assert {:ok, %{"bindings" => %{"canonical" => _}}} = RexBindings.read()

    Process.put(:lstart, {"", 1})
    assert Shuttle.Terminal.status(ClaimRunner, "canonical", backends: [Rex]) == :gone
    assert :ok = Shuttle.Terminal.release_exited(ClaimRunner, "canonical")
    assert {:ok, %{"bindings" => bindings}} = RexBindings.read()
    assert bindings == %{}
    assert Enum.map(FakeRex.state().sessions[sid()].blocks, & &1["label"]) == ["leaf"]
    assert Shuttle.Terminal.Receipts.process_receipt("canonical") == :none
    refute Enum.any?(FakeRex.calls(), fn {_, argv, _} -> "session.destroy" in argv end)
  end

  test "a canonical rename is a no-op and preserves human display labels" do
    seed()
    assert :present = Rex.probe(FakeRex, @name)
    FakeRex.sessions(%{sid() => %{label: "human display", blocks: blocks()}})
    before = FakeRex.calls()
    assert :ok = Rex.rename(FakeRex, @name, @name)
    assert FakeRex.calls() == before
    assert FakeRex.state().sessions[sid()].label == "human display"
  end

  test "multi-block native sessions refuse an arbitrary worker block" do
    seed()

    FakeRex.sessions(%{
      sid() => %{
        label: "human",
        blocks: blocks() ++ [%{"block_id" => "block:other", "label" => "other"}]
      }
    })

    assert {:error, :rename_failed} = Rex.rename(FakeRex, sid(), "canonical")
    assert :ok = Rex.rename(FakeRex, bid(), "canonical")
  end

  test "readiness starts only a positively absent server, and reveal uses the app client" do
    assert :ok = Rex.ensure_ready(FakeRex)
    FakeRex.reply("whoami", {"uncertain", 1})
    assert :ok = Rex.ensure_ready(FakeRex)
    refute Enum.any?(FakeRex.calls(), fn {bin, _, _} -> bin == "open" end)
    FakeRex.reply("whoami", {"not running", 4})
    FakeRex.reply("open", {"cannot open", 1})
    assert {:error, {:rex_server_unavailable, _}} = Rex.ensure_ready(FakeRex)
    FakeRex.clear_reply("whoami")
    FakeRex.clear_reply("open")
    seed()
    FakeRex.clients([%{"client_id" => "client:app", "info" => %{"kind" => "app"}}])
    assert :ok = Rex.reveal(@name, nil)

    assert Enum.any?(FakeRex.calls(), fn {bin, args, _} ->
             bin == "open" and args == ["-b", "com.superlogical.rex"]
           end)
  end

  test "script exports only the fixed environment, preserves quotes and targets its own native IDs" do
    Env.put_env("SHUTTLE_HOST", "host'quoted")
    Env.put_env("PATH", "/daemon/tools:/bin")
    Env.put_env("SSH_AUTH_SOCK", "/daemon/agent.sock")
    Env.put_env("SECRET_TOKEN", "never-export")
    Env.put_env("TMUX_TMPDIR", "/daemon/tmux")
    Env.put_env("CODEX_HOME", "/operator/codex")
    Env.delete_env("SHUTTLE_LISTEN")
    snippets = Rex.script(@name)
    assert snippets.wait_for_viewer == ""
    assert snippets.env =~ "unset TMUX TMUX_PANE"
    assert snippets.env =~ "export SHUTTLE_HOST='host'\\''quoted'"
    assert snippets.env =~ "export PATH='/daemon/tools:/bin'"
    assert snippets.env =~ "export SSH_AUTH_SOCK='/daemon/agent.sock'"
    assert snippets.env =~ "export TMUX_TMPDIR='/daemon/tmux'"
    assert snippets.env =~ "export CODEX_HOME='/operator/codex'"
    assert snippets.env =~ "unset SHUTTLE_LISTEN"
    refute snippets.env =~ "SECRET_TOKEN"

    assert snippets.answer_resume_warning =~
             ~s(send-key -s "${REX_SESSION:-$REX_BLOCK}" -b "$REX_BLOCK" enter)

    refute snippets.answer_resume_warning =~ "tmux"
  end

  test "a failed PID receipt does not abort the worker under set -e", %{tmp_dir: dir} do
    File.write!(Path.join(dir, "terminals"), "not a directory")
    script = "set -e\n" <> Rex.script(@name).env <> "printf worker-starts"
    assert {output, 0} = System.cmd("/bin/bash", ["-c", script], stderr_to_stdout: true)
    assert output =~ "worker-starts"
  end

  test "binding index serializes distinct worker writes and conditional prune preserves newer values" do
    binding = %{
      "session_id" => sid(),
      "block_id" => bid(),
      "created_at" => "2026-10-29T00:00:00Z"
    }

    1..30
    |> Task.async_stream(
      fn n ->
        RexBindings.put("worker-#{n}", Map.put(binding, "session_id", "session:#{n}"), "server")
      end,
      max_concurrency: 10,
      timeout: 60_000
    )
    |> Enum.each(fn result -> assert result == {:ok, :ok} end)

    assert {:ok, snapshot} = RexBindings.read()
    assert map_size(snapshot["bindings"]) == 30
    changed = Map.put(binding, "session_id", "session:new")
    assert :ok = RexBindings.put("worker-1", changed, "server")
    assert :ok = RexBindings.prune(snapshot, [])
    assert {:ok, %{"bindings" => %{"worker-1" => ^changed}}} = RexBindings.read()
    File.write!(RexBindings.path(), "broken")
    assert {:error, :invalid_bindings} = RexBindings.put("new", binding, "server")
    assert :unknown = Rex.probe(FakeRex, @name)
    assert File.read!(RexBindings.path()) == "broken"
  end

  test "unchanged binding updates and prunes preserve the file inode" do
    own_seed()
    assert {:ok, doc} = RexBindings.read()
    assert {:ok, before} = File.stat(RexBindings.path())
    assert :ok = RexBindings.put(@name, doc["bindings"][@name], doc["server"])
    assert :ok = RexBindings.prune(doc, [sid()])
    assert :ok = RexBindings.delete("missing", %{})
    assert {:ok, after_stat} = File.stat(RexBindings.path())
    assert after_stat.inode == before.inode
  end

  test "removing bindings deletes only their unreferenced PID receipts" do
    own_seed()
    assert {:ok, doc} = RexBindings.read()
    receipt = RexBindings.pid_path(bid())
    File.mkdir_p!(Path.dirname(receipt))
    File.write!(receipt, "receipt")
    stale = Map.put(doc["bindings"][@name], "created_at", "stale")
    assert :ok = RexBindings.delete(@name, stale)
    assert File.exists?(receipt)
    assert :ok = RexBindings.delete(@name, doc["bindings"][@name])
    refute File.exists?(receipt)
    own_seed()
    File.write!(receipt, "receipt")
    assert {:ok, snapshot} = RexBindings.read()
    assert :ok = RexBindings.prune(snapshot, [])
    refute File.exists?(receipt)
  end

  test "stale ledger resolution cannot overwrite a replaced binding's fiber" do
    own_seed()
    assert {:ok, doc} = RexBindings.read()
    old = doc["bindings"][@name]
    replacement = Map.merge(old, %{"block_id" => "block:new", "fiber" => "work/new"})
    assert :ok = RexBindings.put(@name, replacement, doc["server"])
    assert :ok = RexBindings.put_fiber(@name, "work/stale", old)
    assert {:ok, %{"bindings" => %{@name => ^replacement}}} = RexBindings.read()
  end

  test "RexBindings Desk tabs: put, delete, prune, validation, and server mismatch" do
    map_entry = %{
      "session_id" => "session:desk1",
      "window_id" => "window:map1",
      "page_block_id" => "block:map1",
      "url" => "http://127.0.0.1:4000/map?in=rex"
    }

    assert :ok = RexBindings.put_surface("map", map_entry, "server-a")
    assert {:ok, %{"server" => "server-a", "map" => ^map_entry} = snap} = RexBindings.read()

    # A stale delete does not remove a changed entry.
    assert :ok =
             RexBindings.delete_surface("map", Map.put(map_entry, "window_id", "window:other"))

    assert {:ok, %{"map" => ^map_entry}} = RexBindings.read()

    # Prune keeps map when its session is live, removes it when gone.
    assert :ok = RexBindings.prune(snap, ["session:desk1"])
    assert {:ok, %{"map" => ^map_entry}} = RexBindings.read()
    assert :ok = RexBindings.prune(snap, [])
    assert {:ok, doc_pruned} = RexBindings.read()
    refute Map.has_key?(doc_pruned, "map")

    # Server mismatch on put/3 clears map alongside desk.
    assert :ok = RexBindings.put_surface("map", map_entry, "server-a")

    binding = %{
      "session_id" => "session:b1",
      "block_id" => "block:b1",
      "created_at" => "2026-11-22T00:00:00Z"
    }

    assert :ok = RexBindings.put("worker-new", binding, "server-b")
    assert {:ok, doc_switched} = RexBindings.read()
    refute Map.has_key?(doc_switched, "map")

    # A matching delete removes the entry cleanly.
    assert :ok = RexBindings.put_surface("map", map_entry, "server-b")
    assert :ok = RexBindings.delete_surface("map", map_entry)
    assert {:ok, doc_deleted} = RexBindings.read()
    refute Map.has_key?(doc_deleted, "map")

    # A closed tab holds only its session, and is valid and prunable.
    closed_map = %{"session_id" => "session:desk1"}
    assert :ok = RexBindings.put_surface("map", closed_map, "server-b")
    assert {:ok, %{"map" => ^closed_map} = closed_snap} = RexBindings.read()
    assert :ok = RexBindings.prune(closed_snap, ["session:desk1"])
    assert {:ok, %{"map" => ^closed_map}} = RexBindings.read()
    assert :ok = RexBindings.prune(closed_snap, [])
    assert {:ok, closed_pruned} = RexBindings.read()
    refute Map.has_key?(closed_pruned, "map")

    # Each tab keeps its own entry.
    channels_entry = %{map_entry | "window_id" => "window:ch1", "page_block_id" => "block:ch1"}
    assert :ok = RexBindings.put_surface("map", map_entry, "server-b")
    assert :ok = RexBindings.put_surface("channels", channels_entry, "server-b")
    assert {:ok, %{"map" => ^map_entry, "channels" => ^channels_entry}} = RexBindings.read()

    # A tab with a window but no page block fails decode validation.
    File.write!(
      RexBindings.path(),
      Jason.encode!(%{
        "version" => 1,
        "server" => "server-b",
        "bindings" => %{},
        "channels" => Map.delete(channels_entry, "page_block_id")
      })
    )

    assert {:error, :invalid_bindings} = RexBindings.put_surface("map", map_entry, "server-b")

    # Malformed map entry fails decode validation.
    File.write!(
      RexBindings.path(),
      Jason.encode!(%{
        "version" => 1,
        "server" => "server-b",
        "bindings" => %{},
        "map" => %{"session_id" => "bad"}
      })
    )

    assert {:error, :invalid_bindings} = RexBindings.put_surface("map", map_entry, "server-b")
  end

  test "an exited worker cannot adopt or paste into a surviving human pane on later probes" do
    seed()
    assert :present = Rex.probe(FakeRex, @name)

    FakeRex.sessions(%{
      sid() => %{label: @name, blocks: [%{"block_id" => "block:human", "label" => "human"}]}
    })

    assert :absent = Rex.probe(FakeRex, @name)
    assert :absent = Rex.probe(FakeRex, @name)
    assert {:error, reason} = Rex.paste(FakeRex, @name, "not for the human")
    assert is_binary(reason)
    assert :absent = Rex.close(FakeRex, @name)

    refute Enum.any?(FakeRex.calls(), fn {_, args, _} ->
             "block.event" in args or "session.destroy" in args
           end)

    assert FakeRex.state().sessions[sid()].blocks == [
             %{"block_id" => "block:human", "label" => "human"}
           ]
  end

  test "lost-binding recovery refuses a sole block whose label is not the worker's recovery index" do
    FakeRex.sessions(%{
      sid() => %{label: @name, blocks: [%{"block_id" => "block:human", "label" => "human"}]}
    })

    assert :absent = Rex.probe(FakeRex, @name)
    assert {:error, _} = Rex.paste(FakeRex, @name, "not for the human")
  end

  test "lost-binding recovery never destroys a session based on a label" do
    FakeRex.sessions(%{sid() => %{label: @name, blocks: []}})
    assert :absent = Rex.probe(FakeRex, @name)
    assert Map.has_key?(FakeRex.state().sessions, sid())
    seed()
    assert :present = Rex.probe(FakeRex, @name)
    assert {:error, message} = Rex.close(FakeRex, @name)
    assert message =~ "recovered only by block label"
    FakeRex.sessions(%{sid() => %{label: @name, blocks: []}})
    assert :absent = Rex.probe(FakeRex, @name)
    assert Map.has_key?(FakeRex.state().sessions, sid())
    refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "session.destroy" in args end)
  end

  test "rename holds launch's destination-name lock across its check and mutation" do
    seed()
    Env.put_app_env(:terminal_backend, Rex)
    parent = self()

    Env.put_app_env(:fake_rex_hook, fn
      "session.set_label" ->
        send(parent, {:rename_paused, self()})

        receive do
          :continue -> :ok
        after
          30_000 -> raise "rename test barrier timed out"
        end

      _ ->
        :ok
    end)

    rename = Task.async(fn -> Rex.rename(FakeRex, sid(), "canonical") end)
    assert_receive {:rename_paused, renamer}

    launch =
      Task.async(fn -> Shuttle.Terminal.launch(FakeRex, "canonical", "/tmp", "sleep 30\n") end)

    assert Task.yield(launch, 100) == nil
    refute Enum.any?(FakeRex.calls(), fn {_, args, _} -> "session.create" in args end)
    send(renamer, :continue)
    assert Task.await(rename, 30_000) == :ok
    assert Task.await(launch, 30_000) == {:error, :already_running}
  end

  defp own_seed do
    seed()

    RexBindings.put(
      @name,
      %{"session_id" => sid(), "block_id" => bid(), "created_at" => "2026-10-29T00:00:00Z"},
      FakeRex.fixture("whoami")["host_id"]
    )
  end

  defp seed, do: FakeRex.sessions(%{sid() => %{label: @name, blocks: blocks()}})
  defp sid, do: FakeRex.fixture("session_create")["session_id"]
  defp bid, do: hd(FakeRex.fixture("session_create")["initial_windows"])["block_ids"] |> hd()
  defp blocks, do: FakeRex.fixture("list_blocks")["blocks"]
end
