defmodule ShuttleWeb.LifecycleControllerTest do
  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Plug.Conn
  import Phoenix.ConnTest

  @endpoint ShuttleWeb.Endpoint

  defmodule StoppingPoller do
    use GenServer
    def start_link, do: GenServer.start_link(__MODULE__, nil)
    @impl true
    def init(state), do: {:ok, state}
    @impl true
    def handle_call(_, _, state), do: {:stop, :shutdown, state}
  end

  @tag :tmp_dir
  test "owner refuses an absent path instead of mutating a same-leaf constitution", %{
    tmp_dir: tmp
  } do
    store = Path.join(tmp, "loom")
    project = Path.join(tmp, "project")
    path = Path.join([store, ".felt", "science", "team", "worker", "worker.md"])
    File.mkdir_p!(Path.dirname(path))
    File.mkdir_p!(project)
    File.ln_s!(Path.join([store, ".felt", "science", "team"]), Path.join(project, ".felt"))
    uid = "01ARZ3NDEKTSV4RRFFQ69G5FAX"

    content =
      "---\nid: #{uid}\nname: Worker\nstatus: active\nshuttle:\n  kind: oneshot\n  host: test-host\n  project_dir: #{project}\n---\nBody\n"

    File.write!(path, content)
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", store <> "," <> project)
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "test-host")

    for action <- ["resume", "rest", "role"] do
      id = "missing/worker"

      conn =
        post(
          api_conn(),
          "/api/v1/lifecycle",
          Jason.encode!(%{
            action: action,
            fiber: id,
            role: "editor"
          })
        )

      assert conn.status == 404
      assert conn.resp_body =~ "fiber not found on test-host: #{id}"
      assert File.read!(path) == content
    end

    # A subtree view can also contain a different document at the doubled path.
    # The writer must use the resolved namespace, not reinterpret the id there.
    doubled =
      Path.join([store, ".felt", "science", "team", "science", "team", "worker", "worker.md"])

    File.mkdir_p!(Path.dirname(doubled))
    other = String.replace(content, uid, "01ARZ3NDEKTSV4RRFFQ69G5FAY")
    File.write!(doubled, other)
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", project)

    # The sender's path can lag a move; the owner's intrinsic identity cannot.
    conn = post(api_conn(), "/api/v1/lifecycle", Jason.encode!(%{action: "rest", fiber: uid}))
    assert conn.status == 200
    assert conn.resp_body =~ "status: open, horizon: stashed"

    assert {:ok, parsed} =
             File.read!(path)
             |> String.split("---\n", parts: 3)
             |> Enum.at(1)
             |> YamlElixir.read_from_string()

    assert %{"id" => ^uid, "status" => "open", "horizon" => "stashed"} = parsed
    assert File.read!(doubled) == other
  end

  test "a poller stopping during a lifecycle request returns a structured uncertainty" do
    fixture_store!("shuttle-lifecycle-stop", "tests/operator", "Operator")
    {:ok, poller} = StoppingPoller.start_link()
    Process.unlink(poller)
    Shuttle.Test.Env.put_server(Shuttle.Poller, poller)

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "close", "fiber" => "tests/operator"})
      )

    assert %{"retryable" => true, "error" => error} = json_response(conn, 503)
    assert error =~ "outcome"
    assert error =~ "Check the fiber after the poller settles or restarts"
  end

  # Interactivity is retired: install never forwards --interactive, even if a
  # stale client still posts the key. The flag is silently dropped, not relayed.
  test "install drops a stale interactive key rather than forwarding it" do
    store = fixture_store!("shuttle-lifecycle-install", "tests/interactive", "Interactive")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "install",
          "fiber" => "tests/interactive",
          "project_dir" => "/tmp/project",
          "interactive" => true
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\ninstall\ntests/interactive\n--project-dir\n/tmp/project\n"
  end

  # rest puts a card in Resting without review; the controller forwards it to
  # `shuttle rest` with --local, like pause.
  test "rest delegates to shuttle with --local" do
    store = fixture_store!("shuttle-lifecycle-rest", "tests/operator", "Operator")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "rest", "fiber" => "tests/operator"})
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nrest\ntests/operator\n--fiber-path\ntests/operator\n--local\n"
  end

  test "dated and undated rest pass the date through the serialized writer" do
    store = fixture_store!("shuttle-rest-date", "tests/operator", "Operator")
    args_file = install_fake_cli!()

    for until <- ["2099-06-12", ""] do
      conn =
        post(
          api_conn(),
          "/api/v1/lifecycle",
          Jason.encode!(%{"action" => "rest", "fiber" => "tests/operator", "until" => until})
        )

      assert conn.status == 200

      assert File.read!(args_file) ==
               "-C\n#{store}\nrest\ntests/operator\n--until\n#{until}\n--fiber-path\ntests/operator\n--local\n"
    end
  end

  test "pin is no longer a lifecycle action" do
    fixture_store!("shuttle-lifecycle-nopin", "tests/operator", "Operator")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "pin", "fiber" => "tests/operator"})
      )

    assert conn.status == 400
    refute File.exists?(args_file)
  end

  # `reshape` is the surgical shape edit on an existing block: the kind rides as
  # an optional POSITIONAL right after the fiber, then the schedule flags. It
  # rides the same id-resolution clause as `install`, so the store
  # flag still lands ahead of the verb.
  test "reshape delegates to shuttle with kind as a positional" do
    store = fixture_store!("shuttle-lifecycle-reshape", "tests/nightly", "Nightly")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "reshape",
          "fiber" => "tests/nightly",
          "kind" => "standing",
          "schedule" => "0 7 * * *",
          "tz" => "Europe/Paris"
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nreshape\ntests/nightly\nstanding\n--schedule\n0 7 * * *\n" <>
               "--tz\nEurope/Paris\n--local\n"
  end

  # A schedule-only edit passes NO kind positional — the CLI keeps the current
  # kind. Nothing may be invented in its place (an echoed kind would be the
  # controller choosing the shape the user didn't touch).
  test "reshape omits the kind positional for a schedule-only edit" do
    store = fixture_store!("shuttle-lifecycle-reshape-sched", "tests/cadence", "Cadence")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "reshape",
          "fiber" => "tests/cadence",
          "schedule" => "30 6 * * 1",
          "tz" => "UTC"
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nreshape\ntests/cadence\n--schedule\n30 6 * * 1\n--tz\nUTC\n--local\n"
  end

  # Only the legal kinds reach the CLI — any other value is rejected here
  # rather than forwarded as a positional felt would have to argue with.
  test "reshape rejects a kind outside oneshot/standing" do
    fixture_store!("shuttle-lifecycle-reshape-badkind", "tests/badkind", "Bad kind")
    args_file = install_fake_cli!()

    for bad <- ["perpetual", "pinned"] do
      conn =
        post(
          api_conn(),
          "/api/v1/lifecycle",
          Jason.encode!(%{
            "action" => "reshape",
            "fiber" => "tests/badkind",
            "kind" => bad
          })
        )

      assert conn.status == 400
      assert conn.resp_body =~ "unknown shuttle kind"
      refute File.exists?(args_file)
    end
  end

  # Regression: a project whose `.felt` symlinks INTO a subtree of the loom sees
  # its fibers under project-relative ids (`lightcone/desk`), while the loom that
  # actually owns the file sees `ai-futures/lightcone/lightcone/desk`. The board
  # sends whichever id served the card's row. A write that forwarded that id raw
  # against the default store would die with `no fiber found matching
  # "lightcone/desk"`. The controller must resolve to the OWNING store and
  # rewrite the id owner-relative; reshape carries the guard here.
  test "reshape rewrites a project-relative id to its owning store" do
    root =
      System.tmp_dir!()
      |> Path.join("shuttle-lifecycle-nested-#{System.unique_integer([:positive])}")

    loom = Path.join(root, "loom")
    nested = Path.join([loom, ".felt", "ai-futures", "lightcone"])
    fiber_dir = Path.join([nested, "lightcone", "desk"])
    File.mkdir_p!(fiber_dir)
    File.write!(Path.join(fiber_dir, "desk.md"), "---\nname: Desk\n---\n\n")

    # The project store is a symlink into the loom subtree — the real topology
    # that produces two valid ids for one file.
    project = Path.join(root, "LightconeResearch")
    File.mkdir_p!(project)
    File.ln_s!(nested, Path.join(project, ".felt"))

    args_file = install_fake_cli!()
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", "#{loom},#{project}")
    on_exit(fn -> File.rm_rf(root) end)

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "reshape",
          "fiber" => "ai-futures/lightcone/lightcone/desk",
          "kind" => "oneshot"
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{loom}\nreshape\nai-futures/lightcone/lightcone/desk\noneshot\n--local\n"
  end

  test "close forwards its quiet choice through the owning Poller" do
    store = fixture_store!("shuttle-quiet-close-route", "tests/quiet-close", "Quiet close")

    for quiet <- [true, false] do
      args_file = install_fake_cli!()

      conn =
        post(
          api_conn(),
          "/api/v1/lifecycle",
          Jason.encode!(%{
            "action" => "close",
            "fiber" => "tests/quiet-close",
            "quiet" => quiet
          })
        )

      assert conn.status == 200
      flag = if quiet, do: "--quiet\n", else: ""

      assert File.read!(args_file) ==
               "-C\n#{store}\nclose\ntests/quiet-close\n#{flag}--fiber-path\ntests/quiet-close\n--local\n"
    end
  end

  test "close forwards a closing post's wake" do
    store = fixture_store!("shuttle-wake-close-route", "tests/wake-close", "Wake close")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "close",
          "fiber" => "tests/wake-close",
          "post" => "settled",
          "wake" => true
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nclose\ntests/wake-close\n--post\nsettled\n--wake\n--fiber-path\ntests/wake-close\n--local\n"
  end

  test "close forwards a thread's mark for review" do
    store = fixture_store!("shuttle-review-close-route", "tests/review-close", "Review close")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "close",
          "fiber" => "tests/review-close",
          "review" => "the fit moved"
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nclose\ntests/review-close\n--review\nthe fit moved\n--fiber-path\ntests/review-close\n--local\n"
  end

  test "close forwards the closing post and the files its caller sent" do
    store = fixture_store!("shuttle-post-close-route", "tests/post-close", "Post close")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "close",
          "fiber" => "tests/post-close",
          "post" => "the fit converged",
          "files" => ["/tmp/a.png", "/tmp/b.png"]
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nclose\ntests/post-close\n--post\nthe fit converged\n--attached\n/tmp/a.png\n--attached\n/tmp/b.png\n--fiber-path\ntests/post-close\n--local\n"
  end

  # The daemon writes outside any harness session, so a caller's session rides
  # the request: the writer decides whether it is the thread's orchestrator.
  test "rest and close pass their caller's session to the writer" do
    store = fixture_store!("shuttle-lifecycle-actor", "tests/actor", "Actor")

    for {action, extra, flags} <- [
          {"rest", %{}, "--actor\nchair\n"},
          {"rest", %{"until" => "2099-06-12"}, "--until\n2099-06-12\n--actor\nchair\n"},
          {"close", %{"quiet" => true}, "--quiet\n--actor\nchair\n"}
        ] do
      args_file = install_fake_cli!()
      body = Map.merge(%{"action" => action, "fiber" => "tests/actor", "actor" => "chair"}, extra)
      conn = post(api_conn(), "/api/v1/lifecycle", Jason.encode!(body))
      assert conn.status == 200

      assert File.read!(args_file) ==
               "-C\n#{store}\n#{action}\ntests/actor\n#{flags}--fiber-path\ntests/actor\n--local\n"
    end
  end

  test "close and reopen delegate through the existing lifecycle endpoint" do
    close_store =
      fixture_store!("shuttle-lifecycle-close-route", "tests/close-route", "Close route")

    close_args = install_fake_cli!()

    close_conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "close", "fiber" => "tests/close-route", "tempered" => true})
      )

    assert close_conn.status == 200

    assert File.read!(close_args) ==
             "-C\n#{close_store}\nclose\ntests/close-route\n--temper\n--fiber-path\ntests/close-route\n--local\n"

    reopen_store =
      fixture_store!("shuttle-lifecycle-reopen-route", "tests/reopen-route", "Reopen route")

    reopen_args = install_fake_cli!()

    reopen_conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "reopen",
          "fiber" => "tests/reopen-route",
          "as_draft" => true,
          "project_dir" => "/tmp/project"
        })
      )

    assert reopen_conn.status == 200

    assert File.read!(reopen_args) ==
             "-C\n#{reopen_store}\nreopen\ntests/reopen-route\n--as-draft\n--project-dir\n/tmp/project\n--fiber-path\ntests/reopen-route\n--local\n"
  end

  # set-interactive is retired: the controller no longer allows the action, so a
  # stale client gets a clean rejection rather than a shuttle invocation.
  test "set-interactive is rejected as an unknown lifecycle action" do
    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "set-interactive",
          "fiber" => "tests/interactive",
          "interactive" => false
        })
      )

    assert conn.status == 400
    assert conn.resp_body =~ "unknown lifecycle action"
  end

  test "set-outcome delegates to shuttle, preserving a multi-line value as one arg" do
    store = fixture_store!("shuttle-lifecycle-outcome", "tests/outcome-edit", "Outcome edit")

    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "set-outcome",
          "fiber" => "tests/outcome-edit",
          "outcome" => "Blocked: waiting on ADS token\nsecond line"
        })
      )

    assert conn.status == 200

    # The multi-line outcome rides as a single argv element (one `--outcome`
    # value), so the block scalar survives without stdin piping.
    assert File.read!(args_file) ==
             "-C\n#{store}\nset-outcome\ntests/outcome-edit\n--outcome\nBlocked: waiting on ADS token\nsecond line\n--local\n"
  end

  # T2: pause is the kanban's most-hit lifecycle write — the drag-a-card-off
  # column gesture. This argv is built by `Shuttle.CLI.run_lifecycle/4`
  # (destructuring `run/2`'s `[verb, fiber_id | rest]`), not a per-callsite
  # hand-rolled list; this locks in that the store flag lands BEFORE the verb
  # and the verb/fiber_id/flags land in the right order after it — the exact
  # shape a real `shuttle` binary requires.
  test "pause delegates to shuttle with the store flag ahead of the verb" do
    store = fixture_store!("shuttle-lifecycle-pause", "tests/pause-edit", "Pause edit")

    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "pause", "fiber" => "tests/pause-edit"})
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\npause\ntests/pause-edit\n--fiber-path\ntests/pause-edit\n--local\n"
  end

  test "pause --no-kill appends the flag after the verb and fiber id" do
    store =
      fixture_store!("shuttle-lifecycle-pause-nokill", "tests/pause-nokill", "Pause no-kill")

    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "pause", "fiber" => "tests/pause-nokill", "no_kill" => true})
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\npause\ntests/pause-nokill\n--no-kill\n--fiber-path\ntests/pause-nokill\n--local\n"
  end

  # set-agent composes base agent × effort × chrome × ultracode in one
  # validated write.
  # The agent positional is optional and the axes ride as flags; a switch
  # always renders explicitly (`--chrome=true|false`) so a toggle-off is unambiguous,
  # and effort passes through verbatim.
  test "set-agent forwards agent plus its axes to shuttle" do
    store = fixture_store!("shuttle-lifecycle-set-agent", "tests/axes-edit", "Axes edit")

    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "set-agent",
          "fiber" => "tests/axes-edit",
          "agent" => "claude-opus",
          "effort" => "xhigh",
          "chrome" => true,
          "ultracode" => false
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nset-agent\ntests/axes-edit\nclaude-opus\n--effort\nxhigh\n--chrome=true\n--ultracode=false\n--local\n"
  end

  test "set-agent can update project_dir without changing agent axes" do
    store =
      fixture_store!("shuttle-lifecycle-set-project-dir", "tests/project-dir", "Project dir")

    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "set-agent",
          "fiber" => "tests/project-dir",
          "project_dir" => "/tmp/project"
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nset-agent\ntests/project-dir\n--project-dir\n/tmp/project\n--local\n"
  end

  test "seat forwards its boolean toggle, or --clear, to shuttle" do
    store = fixture_store!("shuttle-lifecycle-seat", "tests/hub", "Hub")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "seat",
          "fiber" => "tests/hub",
          "clear" => false
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nseat\ntests/hub\n--fiber-path\ntests/hub\n--local\n"

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "seat", "fiber" => "tests/hub", "clear" => true})
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nseat\ntests/hub\n--clear\n--fiber-path\ntests/hub\n--local\n"
  end

  defmodule SeatRunner do
    @behaviour Shuttle.Runner

    def cmd("shuttle", ["-C", _store, verb | _] = args, opts)
        when verb in ["role", "seat", "channel", "ask", "close"] do
      # The process that started this one: the Poller, for one of its operations.
      writer = hd(Process.get(:"$callers"))
      send(Shuttle.Env.app(:seat_writer_observer), {:seat_writer, writer, args})
      Shuttle.Runner.Default.cmd("shuttle", args, opts)
    end

    def cmd(command, args, opts) when command in ["felt", "shuttle"],
      do: Shuttle.Runner.Default.cmd(command, args, opts)

    def cmd(_command, _args, _opts), do: {"", 1}
  end

  test "a close queued in a stopped Poller is not replayed by its replacement" do
    store = fixture_store!("shuttle-close-restart", "tests/hub", "Hub")
    install_fake_cli!()
    Shuttle.Test.Env.put_app_env(:seat_writer_observer, self())
    Shuttle.Test.Env.put_app_env(:dispatch_call_timeout_ms, 50)
    opts = [runner: SeatRunner, felt_stores: [store], poll_interval_ms: 60_000]
    {:ok, poller} = Shuttle.Test.PollerHelpers.start_poller!(opts)
    :sys.suspend(poller)

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "close", "fiber" => "tests/hub"})
      )

    assert %{"error" => error} = json_response(conn, 503)
    assert error =~ "lost on restart"

    Process.exit(poller, :kill)
    {:ok, _replacement} = Shuttle.Test.PollerHelpers.start_poller!(opts)
    refute_receive {:seat_writer, _, ["-C", _, "close" | _]}, 100
  end

  test "role, seat and channel edits and the board's ask-clear are written by the Poller" do
    store = fixture_store!("shuttle-seat-serialized", "tests/hub", "Hub")
    install_fake_cli!()
    Shuttle.Test.Env.put_app_env(:seat_writer_observer, self())
    Shuttle.Test.Env.put_app_env(:felt_runner, SeatRunner)

    {:ok, poller} =
      Shuttle.Test.PollerHelpers.start_poller!(
        runner: SeatRunner,
        felt_stores: [store],
        poll_interval_ms: 60_000
      )

    for {action, params, office_args} <- [
          {"role", %{"role" => "cmbx-chair"}, ["cmbx-chair"]},
          {"role", %{"role" => "editor", "new_name" => "Office editor"},
           ["editor", "--new", "Office editor"]},
          {"role", %{"clear" => true}, ["--clear"]},
          {"seat", %{}, []},
          {"seat", %{"clear" => true}, ["--clear"]},
          {"channel", %{"channel" => "Cosmic shear"}, ["Cosmic shear"]},
          {"channel", %{"channel" => nil}, ["--clear"]},
          {"channel", %{}, ["--clear"]}
        ] do
      conn =
        post(
          api_conn(),
          "/api/v1/lifecycle",
          Jason.encode!(Map.merge(params, %{"action" => action, "fiber" => "tests/hub"}))
        )

      assert conn.status == 200
      assert_receive {:seat_writer, writer, args}
      assert writer == poller

      assert args ==
               ["-C", store, action, "tests/hub"] ++
                 office_args ++ ["--fiber-path", "tests/hub", "--local"]
    end

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "ask-clear", "fiber" => "tests/hub"})
      )

    assert conn.status == 200
    assert_receive {:seat_writer, ^poller, args}

    assert args ==
             ["-C", store, "ask", "tests/hub", "--clear", "--answered-by", "human"] ++
               ["--fiber-path", "tests/hub"]
  end

  test "a channel that is neither a string nor null is refused before shelling" do
    fixture_store!("shuttle-lifecycle-channel-bad", "tests/hub", "Hub")
    args_file = install_fake_cli!()

    for channel <- [42, true, %{"name" => "x"}] do
      conn =
        post(
          api_conn(),
          "/api/v1/lifecycle",
          Jason.encode!(%{"action" => "channel", "fiber" => "tests/hub", "channel" => channel})
        )

      assert conn.status in 400..499
      assert conn.resp_body =~ "channel must be a string, or null to clear"
    end

    refute File.exists?(args_file)
  end

  test "a channel name that starts with a dash is refused before shelling, so it is never read as a flag" do
    fixture_store!("shuttle-lifecycle-channel-dash", "tests/hub", "Hub")
    args_file = install_fake_cli!()

    for channel <- ["--help", "--clear", "-x"] do
      conn =
        post(
          api_conn(),
          "/api/v1/lifecycle",
          Jason.encode!(%{"action" => "channel", "fiber" => "tests/hub", "channel" => channel})
        )

      assert conn.status in 400..499
      assert conn.resp_body =~ "must not start with"
    end

    refute File.exists?(args_file)
  end

  # The real CLI writes the channel on a closed constitution and removes it,
  # leaving the rest of the document as it was; ask-clear removes a question.
  @tag :tmp_dir
  test "channel and ask-clear write a closed constitution through the real CLI", %{
    tmp_dir: tmp
  } do
    store = Path.join(tmp, "loom")
    path = Path.join([store, ".felt", "tests", "hub", "hub.md"])
    File.mkdir_p!(Path.dirname(path))
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "test-host")
    Shuttle.Test.Env.put_env("SHUTTLE_EVENTS", "")

    content =
      "---\nid: 01ARZ3NDEKTSV4RRFFQ69G5FAX\nname: Hub\nstatus: closed\noutcome: Done.\n" <>
        "closed_at: 2026-11-01T10:00:00Z\nshuttle:\n  kind: oneshot\n  host: test-host\n" <>
        "  project_dir: #{tmp}\n  ask:\n    text: which prior?\n    at: 2026-11-01T09:00:00Z\n---\nBody\n"

    File.write!(path, content)

    lifecycle = fn body ->
      post(api_conn(), "/api/v1/lifecycle", Jason.encode!(Map.put(body, "fiber", "tests/hub")))
    end

    frontmatter = fn ->
      {:ok, parsed} =
        path
        |> File.read!()
        |> String.split("---\n", parts: 3)
        |> Enum.at(1)
        |> YamlElixir.read_from_string()

      parsed
    end

    original = frontmatter.()

    conn = lifecycle.(%{"action" => "channel", "channel" => "  Cosmic shear  "})
    assert conn.status == 200, conn.resp_body
    assert conn.resp_body =~ ~s(speaks in channel "Cosmic shear")

    assert %{
             "status" => "closed",
             "outcome" => "Done.",
             "shuttle" => %{"channel" => "Cosmic shear"}
           } =
             frontmatter.()

    conn = lifecycle.(%{"action" => "channel", "channel" => "two\nlines"})
    assert conn.status == 422
    assert conn.resp_body =~ "channel name must be one line"

    conn = lifecycle.(%{"action" => "channel", "channel" => nil})
    assert conn.status == 200, conn.resp_body
    assert frontmatter.() == original

    conn = lifecycle.(%{"action" => "ask-clear"})
    assert conn.status == 200, conn.resp_body
    assert conn.resp_body == "updated question for 01ARZ3NDEKTSV4RRFFQ69G5FAX\n"
    refute Map.has_key?(frontmatter.()["shuttle"], "ask")
    assert %{"status" => "closed", "outcome" => "Done."} = frontmatter.()
  end

  test "role without a slug or --clear is refused before shelling" do
    fixture_store!("shuttle-lifecycle-seat-bare", "tests/bare", "Bare")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "role", "fiber" => "tests/bare", "clear" => false})
      )

    assert conn.status in 400..499
    refute File.exists?(args_file)
  end

  test "the set-model wire action shells set-agent in the resolved owning store" do
    store =
      fixture_store!(
        "shuttle-lifecycle-set-model-store",
        "science/cmbx/explorations/spt-talk-push",
        "Road to the SPT Summer-2026 talk"
      )

    write_fiber!(
      store,
      "science/cmbx/explorations/spt-talk-push",
      "---\nname: Road to the SPT Summer-2026 talk\nstatus: active\nshuttle:\n  kind: oneshot\n  host: cineca\n  agent: claude-opus\n---\n\n"
    )

    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "set-model",
          "fiber" => "science/cmbx/explorations/spt-talk-push",
          "agent" => "codex"
        })
      )

    assert conn.status == 200

    assert File.read!(args_file) ==
             "-C\n#{store}\nset-agent\nscience/cmbx/explorations/spt-talk-push\ncodex\n--local\n"
  end

  test "command errors collapse duplicated cobra error lines" do
    store =
      fixture_store!(
        "shuttle-lifecycle-command-error",
        "science/cmbx/explorations/spt-talk-push",
        "Road to the SPT Summer-2026 talk"
      )

    write_fiber!(
      store,
      "science/cmbx/explorations/spt-talk-push",
      "---\nname: Road to the SPT Summer-2026 talk\nstatus: active\nshuttle:\n  kind: oneshot\n  host: cineca\n  agent: claude-opus\n---\n\n"
    )

    install_fake_cli!("""
    printf 'Error: no fiber found matching "science/cmbx/explorations/spt-talk-push"\\nno fiber found matching "science/cmbx/explorations/spt-talk-push"\\n'
    exit 1
    """)

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{
          "action" => "set-model",
          "fiber" => "science/cmbx/explorations/spt-talk-push",
          "agent" => "codex"
        })
      )

    assert conn.status == 422

    assert conn.resp_body ==
             ~s(shuttle exited 1: no fiber found matching "science/cmbx/explorations/spt-talk-push")
  end

  # resume is Shuttle's to write: the controller runs
  # `shuttle resume <fiber> --local` in the fiber's owning store (through
  # the Poller when one is running — none is in this suite) and relays Shuttle's
  # answer. The document write is covered by the CLI's Go tests
  # (internal/shuttlecli/lifecycle_test.go).
  test "resume runs Shuttle's writer with --local in the owning store" do
    store = fixture_store!("shuttle-lifecycle-resume", "tests/standing", "Standing")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "resume", "fiber" => "tests/standing"})
      )

    assert conn.status == 200
    assert conn.resp_body == "ok\n"

    assert File.read!(args_file) ==
             "-C\n#{store}\nresume\ntests/standing\n--fiber-path\ntests/standing\n--local\n"
  end

  test "resume relays Shuttle's refusal as a 422 with the cobra prefix stripped" do
    fixture_store!("shuttle-lifecycle-resume-refused", "tests/standing-closed", "Closed")

    install_fake_cli!("""
    printf 'Error: fiber tests/standing-closed has status: closed; use shuttle reopen to arm it\\n' >&2
    exit 1
    """)

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "resume", "fiber" => "tests/standing-closed"})
      )

    assert conn.status == 422

    assert conn.resp_body ==
             "shuttle exited 1: fiber tests/standing-closed has status: closed; " <>
               "use shuttle reopen to arm it"
  end

  test "accept is not a lifecycle action" do
    fixture_store!("shuttle-lifecycle-accept", "tests/standing", "Standing")
    args_file = install_fake_cli!()

    conn =
      post(
        api_conn(),
        "/api/v1/lifecycle",
        Jason.encode!(%{"action" => "accept", "fiber" => "tests/standing"})
      )

    assert conn.status == 400
    assert conn.resp_body =~ ~s(unknown lifecycle action "accept")
    refute File.exists?(args_file)
  end

  # The lifecycle controller shells felt for fiber-store resolution and
  # shuttle for the lifecycle write. This fixture provides both binaries so
  # tests exercise the executable boundary as well as the argv ordering.
  defp install_fake_cli!(shuttle_body \\ nil) do
    args_file =
      Path.join(
        System.tmp_dir!(),
        "shuttle-lifecycle-args-#{System.unique_integer([:positive])}"
      )

    real_felt = Shuttle.Test.FakeCli.real!("felt")
    real_shuttle = Shuttle.Test.FakeCli.real!("shuttle")

    shuttle_body =
      shuttle_body ||
        """
        printf '%s\\n' "$@" > "$SHUTTLE_ARGS_FILE"
        printf 'ok\\n'
        """

    Shuttle.Test.FakeCli.install!(%{
      "felt" => """
      #!/bin/sh
      exec "#{real_felt}" "$@"
      """,
      "shuttle" => """
      #!/bin/sh
      case "$1" in inbox|scan-substores) exec "#{real_shuttle}" "$@" ;; esac
      #{shuttle_body}
      """
    })

    Shuttle.Test.Env.put_env("SHUTTLE_ARGS_FILE", args_file)
    on_exit(fn -> File.rm(args_file) end)

    args_file
  end

  # A throwaway single-store felt root holding one empty fiber at `slug`, wired
  # to `SHUTTLE_STORES` for the duration of the test. Lifecycle verbs resolve the
  # posted id against the configured stores, so a test that posts an id needs
  # that id to actually exist somewhere — otherwise the controller (correctly)
  # answers 400 `fiber not found` before it ever shells out to felt.
  defp fixture_store!(prefix, slug, name) do
    root =
      System.tmp_dir!()
      |> Path.join("#{prefix}-#{System.unique_integer([:positive])}")

    store = Path.join(root, "loom")
    fiber_dir = Path.join([store, ".felt" | Path.split(slug)])
    File.mkdir_p!(fiber_dir)
    File.write!(Path.join(fiber_dir, "#{Path.basename(slug)}.md"), "---\nname: #{name}\n---\n\n")

    Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
    on_exit(fn -> File.rm_rf(root) end)

    store
  end

  # Overwrite the fixture fiber's file with a body this test needs (schedules,
  # runtime frontmatter, …) and hand back its path. Separate from
  # `fixture_store!` because these bodies interpolate the store path itself.
  defp write_fiber!(store, slug, content) do
    path = Path.join([store, ".felt" | Path.split(slug)] ++ ["#{Path.basename(slug)}.md"])
    File.write!(path, content)
    path
  end
end
