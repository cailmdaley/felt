defmodule Shuttle.RexEndpointTest do
  use ExUnit.Case, async: true
  import ExUnit.CaptureLog
  alias Shuttle.{RexEndpoint, Test.Env, Test.FakeCli, Test.FakeRex}
  alias Shuttle.Terminal.Rex
  @moduletag :tmp_dir

  # `server.status` of a running Rex 1.x as narval's and rorqual's servers
  # answered it on 5 Dec 2026: with and without the tailnet listener.
  @unix %{
    "endpoint" => "unix:///home/u/.shuttle/rex/server.sock",
    "transport" => "unix",
    "primary" => true
  }
  @tailnet %{
    "endpoint" => "tailnet://:7297",
    "addresses" => ["127.0.0.1:7297"],
    "transport" => "tailscale"
  }
  @disabled %{"state" => "disabled", "allow_tailnet_members" => false}

  setup %{tmp_dir: dir} do
    Env.put_app_env(:os_type, {:unix, :linux})
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", Path.join(dir, "host.json"))
    Env.put_app_env(:fake_rex, start_supervised!({FakeRex, []}))
    Env.put_app_env(:rex_runner, FakeRex)
    Env.delete_app_env(:tailscale_socket)
    tailscaled("Running")
    Env.put_app_env(:rex_listener_probe, fn _ -> false end)
    FakeRex.reply("server.stop", {"{}", 0})
    FakeRex.reply("server.tailscale.enable", {"{}", 0})
    :ok
  end

  defp tailscaled(state) do
    status =
      Jason.encode!(%{"BackendState" => state, "Self" => %{"DNSName" => "narval.tail0.ts.net."}})

    cli = FakeCli.script!("tailscale", "#!/bin/sh\necho '#{status}'\n")
    Env.put_app_env(:tailscale_cli_locations, [cli])
  end

  defp status(listeners, ts \\ @disabled),
    do: {Jason.encode!(%{"instance_id" => "i1", "tailscale" => ts, "listeners" => listeners}), 0}

  defp calls(method),
    do: for({_, args, opts} <- FakeRex.calls(), method in args, do: {args, opts[:input]})

  defp starts, do: for({_, args, _} <- FakeRex.calls(), "start" in args, do: args)

  test "the URL comes from the listener the server reports, or from embedded Tailscale" do
    assert %{state: "tailnet_listener", url: "http://narval.tail0.ts.net:7297"} =
             RexEndpoint.classify(%{"tailscale" => @disabled, "listeners" => [@unix, @tailnet]})

    assert %{state: "tailscale", url: "https://narval-rex.tail0.ts.net"} =
             RexEndpoint.classify(%{
               "tailscale" => %{
                 "state" => "running",
                 "https" => %{"state" => "available", "url" => "https://narval-rex.tail0.ts.net"}
               },
               "listeners" => nil
             })

    assert %{state: "tailscale_pending", url: nil, detail: "embedded Tailscale is needs_login"} =
             RexEndpoint.classify(%{"tailscale" => %{"state" => "needs_login"}})

    assert %{state: "local_only", url: nil} =
             RexEndpoint.classify(%{"tailscale" => @disabled, "listeners" => [@unix]})

    assert %{state: "unreported"} = RexEndpoint.classify(%{"tailscale" => @disabled})
  end

  test "a listing restarts an idle local-only server with the listener once tailscaled runs" do
    FakeRex.reply("server.status", status([@unix]))

    Env.put_app_env(:fake_rex_hook, fn
      "server.stop" -> FakeRex.reply("whoami", {"server is not running", 4})
      "server.start" -> FakeRex.reply("server.status", status([@unix, @tailnet]))
      _ -> :ok
    end)

    assert capture_log(fn -> assert {:ok, []} = Rex.list(FakeRex) end) =~ "restarting it"
    assert [{_, ~s({"if_idle":true}\n)}] = calls("server.stop")
    assert [start] = starts()
    assert "--extra-listen" in start

    assert %{state: "tailnet_listener", url: "http://narval.tail0.ts.net:7297"} =
             RexEndpoint.report()

    version = ShuttleWeb.VersionController.show(Plug.Test.conn(:get, "/api/v1/version"), %{})

    assert %{"rex_endpoint" => %{"url" => "http://narval.tail0.ts.net:7297"}} =
             Jason.decode!(version.resp_body)
  end

  test "the report names the version the running server answers with" do
    FakeRex.reply("server.status", status([@unix, @tailnet]))
    FakeRex.reply("whoami", {~s({"instance_id":"i1","rex_version":"1.0.1"}), 0})
    assert {:ok, []} = Rex.list(FakeRex)
    assert %{state: "tailnet_listener", version: "1.0.1"} = RexEndpoint.report()

    FakeRex.reply("whoami", {~s({"instance_id":"i1"}), 0})
    RexEndpoint.forget()
    assert {:ok, []} = Rex.list(FakeRex)
    assert %{state: "tailnet_listener", version: nil} = RexEndpoint.report()
  end

  test "a server in use stays up and local-only, and says what holds it" do
    FakeRex.reply("server.status", status([@unix]))
    FakeRex.reply("server.stop", {"conflict: the server has 2 sessions", 1})

    assert {:ok, []} = Rex.list(FakeRex)
    assert [_] = calls("server.stop")
    assert starts() == []
    assert %{state: "local_only", detail: detail} = RexEndpoint.report()
    assert detail =~ "once idle"
    assert detail =~ "2 sessions"
  end

  test "nothing is stopped while tailscaled is not running" do
    tailscaled("NeedsLogin")
    FakeRex.reply("server.status", status([@unix]))

    assert {:ok, []} = Rex.list(FakeRex)
    assert calls("server.stop") == []
    assert %{state: "local_only", detail: "tailscaled is NeedsLogin"} = RexEndpoint.report()
  end

  test "a listener that fails to start while tailscaled runs is not retried by restarts" do
    FakeRex.reply("server.status", status([@unix]))

    Env.put_app_env(:fake_rex_hook, fn
      "server.stop" ->
        FakeRex.reply("whoami", {"server is not running", 4})

      "server.start" ->
        if Enum.any?(FakeRex.calls(), fn {_, args, _} -> "start" in args end),
          do: FakeRex.clear_reply("server.start"),
          else: FakeRex.reply("server.start", {"listen tailnet://:7297: address in use", 1})

      _ ->
        :ok
    end)

    capture_log(fn -> assert {:ok, []} = Rex.list(FakeRex) end)
    assert [_] = calls("server.stop")
    assert [with_listener, local_only] = starts()
    assert "--extra-listen" in with_listener
    refute "--extra-listen" in local_only
    assert %{state: "local_only", detail: detail} = RexEndpoint.report()
    assert detail =~ "while tailscaled was running"

    RexEndpoint.forget()
    assert {:ok, []} = Rex.list(FakeRex)
    assert [_] = calls("server.stop")
  end

  test "embedded Tailscale is turned on at runtime, without a restart", %{tmp_dir: dir} do
    File.write!(
      Path.join(dir, "host.json"),
      ~s({"terminal":"rex","rex_tailscale_hostname":"narval-rex"})
    )

    FakeRex.reply("server.status", status([@unix]))

    Env.put_app_env(:fake_rex_hook, fn
      "server.tailscale.enable" ->
        FakeRex.reply("server.status", status(nil, %{"state" => "needs_login"}))

      _ ->
        :ok
    end)

    FakeRex.reply(
      "server.tailscale.enable",
      {Jason.encode!(%{"tailscale" => %{"state" => "needs_login"}}), 0}
    )

    capture_log(fn -> assert {:ok, []} = Rex.list(FakeRex) end)
    assert [{_, input}] = calls("server.tailscale.enable")
    assert Jason.decode!(input) == %{"hostname" => "narval-rex", "allow_tailnet_members" => false}
    assert calls("server.stop") == []

    assert %{state: "tailscale_pending", detail: "embedded Tailscale is needs_login"} =
             RexEndpoint.report()

    # Turned on once per server instance: a failing HTTPS listener that turns
    # it off again is reported, not re-enabled every minute.
    FakeRex.reply(
      "server.status",
      status([@unix], %{"state" => "disabled", "error" => "tls: no cert"})
    )

    RexEndpoint.forget()
    assert {:ok, []} = Rex.list(FakeRex)
    assert [_] = calls("server.tailscale.enable")

    assert %{state: "local_only", detail: "embedded Tailscale stopped: tls: no cert"} =
             RexEndpoint.report()
  end

  test "macOS reports the app's server and never repairs it" do
    Env.put_app_env(:os_type, {:unix, :darwin})
    FakeRex.reply("server.status", status([@unix]))

    assert {:ok, []} = Rex.list(FakeRex)
    assert calls("server.stop") == []
    assert %{state: "local_only"} = RexEndpoint.report()
  end

  test "a Rex too old to report its listeners is found by its loopback refusal on :7297" do
    FakeRex.reply("server.status", {Jason.encode!(%{"tailscale" => @disabled}), 0})
    assert {:ok, []} = Rex.list(FakeRex)
    assert %{state: "unreported"} = RexEndpoint.report()

    Env.put_app_env(:rex_listener_probe, fn 7297 -> true end)
    RexEndpoint.forget()
    assert {:ok, []} = Rex.list(FakeRex)

    assert %{state: "tailnet_listener", url: "http://narval.tail0.ts.net:7297"} =
             RexEndpoint.report()

    assert calls("server.stop") == []
  end

  test "the loopback probe recognizes Rex's refusal and nothing else" do
    for {body, want} <- [
          {~s(HTTP/1.1 403 Forbidden\r\n\r\n{"error":"connection was not classified by its listener"}),
           true},
          {"HTTP/1.1 404 Not Found\r\n\r\nnot found", false}
        ] do
      {:ok, listen} =
        :gen_tcp.listen(0, [:binary, active: false, reuseaddr: true, ip: {127, 0, 0, 1}])

      {:ok, port} = :inet.port(listen)

      server =
        Task.async(fn ->
          {:ok, socket} = :gen_tcp.accept(listen, 2_000)
          {:ok, _request} = :gen_tcp.recv(socket, 0, 2_000)
          :ok = :gen_tcp.send(socket, body)
          :gen_tcp.close(socket)
        end)

      assert RexEndpoint.loopback_listener?(port) == want
      Task.await(server)
      :gen_tcp.close(listen)
    end

    {:ok, listen} = :gen_tcp.listen(0, ip: {127, 0, 0, 1})
    {:ok, closed} = :inet.port(listen)
    :gen_tcp.close(listen)
    refute RexEndpoint.loopback_listener?(closed)
  end
end
