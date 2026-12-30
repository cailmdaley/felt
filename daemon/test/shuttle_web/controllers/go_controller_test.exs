defmodule ShuttleWeb.GoControllerTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn
  import Shuttle.Test.PollerHelpers
  alias Shuttle.Test.{Env, FakeRex, FiberUid}
  alias Shuttle.Terminal.Rex
  @endpoint ShuttleWeb.Endpoint
  @moduletag :tmp_dir
  @name "probe-01JABCDEFGHJKMNPQRSTVWXYZ-shuttle"

  defmodule Opener do
    def open(name, host) do
      send(Shuttle.Env.app(:go_test), {:opened, name, host})
      Shuttle.Env.app(:open_result, :ok)
    end
  end

  defmodule Forward do
    def post(url, body, _, _) do
      send(Shuttle.Env.app(:go_test), {:forward, url, Jason.decode!(body)})
      Shuttle.Env.app(:forward_response, {:ok, 200, ~s({"went":true,"place":"live"})})
    end
  end

  defmodule QuietRunner do
    @behaviour Shuttle.Runner
    def cmd(_command, _args, _opts), do: {"", 1}
  end

  # {id, frontmatter, its shuttle block, whether a worker is live}
  @fibers [
    {"live", "status: active", "kind: oneshot", true},
    {"quiet", "status: active", "kind: oneshot", false},
    {"kept", "status: closed\ntempered: true", "kind: oneshot", false},
    {"dropped", "status: closed\ntempered: false", "kind: oneshot", false},
    # Tempered, then resumed on its card: its worker launched after the close.
    {"resumed", "status: closed\ntempered: true\nclosed_at: 2026-01-01T00:00:00Z",
     "kind: oneshot\nruntime:\n  dispatched_at: 2026-01-02T00:00:00Z", true},
    {"standing", "status: open", "kind: standing\nschedule: \"0 9 * * *\"", true},
    {"seat", "status: open\nhorizon: stashed", "kind: oneshot\nrole: steward\nseat: true", true}
  ]

  setup %{tmp_dir: dir} do
    # SHUTTLE_STORES is a list: a store path of its own, free of the test name's punctuation.
    store = Path.join(System.tmp_dir!(), "shuttle-go-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(store) end)

    for {id, frontmatter, shuttle, _} <- @fibers do
      path = Path.join(store, ".felt/#{id}/#{id}.md")
      File.mkdir_p!(Path.dirname(path))
      block = shuttle |> String.split("\n") |> Enum.map_join("\n", &("  " <> &1))

      File.write!(
        path,
        "---\nid: #{uid(id)}\nname: #{id}\n#{frontmatter}\nshuttle:\n  host: test-host\n#{block}\n---\n"
      )
    end

    Env.put_env("SHUTTLE_STORES", store)
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_app_env(:own_host_id, "test-host")
    Env.put_app_env(:fake_rex, start_supervised!({FakeRex, []}))
    Env.put_app_env(:rex_runner, FakeRex)
    Env.put_app_env(:terminal_backend, Rex)
    Env.put_app_env(:os_type, {:unix, :darwin})
    Env.put_app_env(:opener_impl, Opener)
    Env.put_app_env(:write_forward_client, Forward)
    Env.put_app_env(:go_test, self())
    Env.put_app_env(:remotes, [%{name: "remote-a", url: "http://worker.example.test:4000"}])
    live!(for {id, _, _, true} <- @fibers, do: id)

    FakeRex.clients([
      %{"client_id" => "client:phone", "info" => %{"kind" => "app", "platform" => "ios"}},
      %{"client_id" => "client:mac", "info" => %{"kind" => "app", "platform" => "macos"}}
    ])

    :ok
  end

  # This test's Poller, past its boot cycle so no poll overwrites them, running
  # a worker for each of `ids` under its uid.
  defp live!(ids) do
    {:ok, poller} =
      start_poller!(runner: QuietRunner, poll_interval_ms: 60_000, felt_stores: [])

    await_boot_cycle!(poller)
    now = DateTime.utc_now()

    :sys.replace_state(poller, fn state ->
      running =
        Map.new(ids, fn id ->
          uid = uid(id)

          {uid,
           %{
             pid: nil,
             session: session(id),
             uid: uid,
             fiber_id: id,
             agent_id: nil,
             started_at: now,
             last_activity_at: now
           }}
        end)

      %{state | running: running}
    end)

    # A callback publishes the replaced state for the mailbox-free reader.
    GenServer.call(poller, :sync)
  end

  defp session("live"), do: @name
  defp session(id), do: "#{id}-#{uid(id)}-shuttle"
  defp uid(id), do: FiberUid.for(id)

  defp go(body), do: post(api_conn(), "/api/v1/go", Jason.encode!(body))

  defp link(body), do: post(api_conn(), "/api/v1/go/link", Jason.encode!(body))

  # This host's Rex server as another machine's app reaches it.
  defp reachable! do
    status = %{
      "tailscale" => %{
        "state" => "running",
        "https" => %{"state" => "available", "url" => "https://box-rex.example.test"}
      }
    }

    FakeRex.reply("server.status", {Jason.encode!(status), 0})
    :ok = Shuttle.RexEndpoint.refresh(FakeRex, %{})
  end

  # The form Rex for iOS copies: rex://session/session:<id>?window_id=window:<id>.
  defp tab_link(%{"session_id" => session, "window_id" => window}),
    do: "rex://session/#{session}?window_id=#{window}"

  defp requests(method),
    do: for({_, _, opts} <- FakeRex.calls(), r = decoded(opts), r && r["method"] == method, do: r)

  defp decoded(opts) do
    case opts[:input] && Jason.decode(opts[:input]) do
      {:ok, %{"action" => _} = args} -> %{"method" => "client.perform", "args" => args}
      _ -> nil
    end
  end

  defp activated?,
    do: Enum.any?(FakeRex.calls(), &match?({"open", ["-b", "com.superlogical.rex"], _}, &1))

  test "a live Rex worker's window is selected in the Mac's app, which comes forward" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    assert %{"went" => true, "place" => "live"} =
             go(%{fiber_id: uid("live"), origin: "test-host"}) |> json_response(200)

    [window] = FakeRex.fixture("session_create")["initial_windows"]

    assert [
             %{
               "args" => %{
                 "client_id" => "client:mac",
                 "action" => "session.select",
                 "args" => args
               }
             }
           ] = requests("client.perform")

    assert args["window_id"] == window["window_id"]
    assert activated?()
  end

  test "with only a phone attached, nothing moves and Rex says it could not show the worker" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    FakeRex.clients([
      %{"client_id" => "client:phone", "info" => %{"kind" => "app", "platform" => "ios"}}
    ])

    assert %{"went" => false, "place" => "live"} =
             go(%{fiber_id: uid("live")}) |> json_response(200)

    assert requests("client.perform") == []
    refute activated?()
  end

  test "an owner's leg selects without bringing its app forward" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])
    assert %{"went" => true} = go(%{fiber_id: uid("live"), forwarded: true}) |> json_response(200)
    assert [_] = requests("client.perform")
    refute activated?()
  end

  test "a fiber with no live worker goes nowhere, and nothing is started" do
    assert %{"went" => false, "place" => "none"} =
             go(%{fiber_id: uid("quiet")}) |> json_response(200)

    # A live worker no terminal holds is live, but Rex cannot show it.
    assert %{"went" => false, "place" => "live"} =
             go(%{fiber_id: uid("live")}) |> json_response(200)

    assert requests("client.perform") == []
    refute Enum.any?(FakeRex.calls(), fn {_, argv, _} -> "session.create" in argv end)
    refute_received {:opened, _, _}
  end

  test "live-only go selects an existing Rex worker but creates no place or tmux viewer", %{
    tmp_dir: dir
  } do
    host = Path.join(dir, "host.json")
    File.write!(host, ~s({"pages":{"enabled":true,"base":"http://hub.test:4000"}}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)

    assert %{"went" => false, "place" => "none"} =
             go(%{fiber_id: uid("quiet"), live_only: true}) |> json_response(200)

    assert requests("client.perform") == []
    refute Enum.any?(FakeRex.calls(), fn {_, argv, _} -> "session.create" in argv end)
    refute activated?()

    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    assert %{"went" => true, "place" => "live"} =
             go(%{fiber_id: uid("live"), live_only: true}) |> json_response(200)

    assert [_] = requests("client.perform")

    FakeRex.reply("tmux", {"", 0})

    assert %{"went" => false, "place" => "live"} =
             go(%{fiber_id: uid("standing"), live_only: true}) |> json_response(200)

    refute_received {:opened, _, _}
  end

  test "live-only go leaves a hidden Rex worker hidden" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    assert {:ok, %{"bindings" => %{@name => %{"session_id" => sid, "block_id" => bid}}}} =
             Shuttle.Terminal.RexBindings.read()

    assert {:ok, _} =
             Shuttle.Rex.call(FakeRex, "session.detach_block", %{"block_id" => bid}, session: sid)

    before = length(FakeRex.calls())

    assert %{"went" => false, "place" => "live"} =
             go(%{fiber_id: uid("live"), live_only: true}) |> json_response(200)

    after_calls = Enum.drop(FakeRex.calls(), before)
    refute Enum.any?(after_calls, fn {_, args, _} -> "session.new_window" in args end)
    refute activated?()
  end

  test "live-only go forwards the restriction to the owner" do
    Env.put_app_env(:forward_response, {:ok, 200, ~s({"went":false,"place":"none"})})

    assert %{"went" => false, "place" => "none"} =
             go(%{fiber_id: "far", origin: "remote-a", live_only: true}) |> json_response(200)

    assert_received {:forward, "http://worker.example.test:4000/api/v1/go",
                     %{"fiber_id" => "far", "forwarded" => true, "live_only" => true}}

    refute activated?()
    refute_received {:opened, _, _}
  end

  test "a tmux worker opens as the /attach viewer here, and is named to the hub from an owner's leg" do
    FakeRex.reply("tmux", {"", 0})

    assert %{"went" => true, "place" => "live"} =
             go(%{fiber_id: uid("live")}) |> json_response(200)

    assert_received {:opened, @name, nil}

    assert %{"went" => false, "place" => "live", "tmux_session" => @name} =
             go(%{fiber_id: uid("live"), forwarded: true}) |> json_response(200)

    refute_received {:opened, _, _}
  end

  test "tempered and discarded fibers return none when pages are off; an unknown one is not found" do
    for id <- ["kept", "dropped"] do
      assert %{"went" => false, "place" => "none"} =
               go(%{fiber_id: uid(id)}) |> json_response(200)
    end

    assert %{"error" => "not_found"} = go(%{fiber_id: "nowhere"}) |> json_response(404)
  end

  test "a closed fiber resumed after its close, a standing fiber and a seat at rest go to their live workers" do
    for id <- ["resumed", "standing", "seat"] do
      FakeRex.reply("tmux", {"", 0})

      assert %{"went" => true, "place" => "live"} =
               go(%{fiber_id: uid(id)}) |> json_response(200)

      session = session(id)
      assert_received {:opened, ^session, nil}
    end
  end

  test "a remote owner's go is forwarded to it, and the Mac's Rex app comes forward after it moves" do
    assert %{"went" => true, "place" => "live"} =
             go(%{fiber_id: "far", origin: "remote-a"}) |> json_response(200)

    assert_received {:forward, "http://worker.example.test:4000/api/v1/go",
                     %{"fiber_id" => "far", "forwarded" => true} = body}

    refute Map.has_key?(body, "origin")
    assert activated?()
  end

  test "a remote tmux worker opens here; a remote that moved nothing brings no app forward; its refusal is relayed" do
    Env.put_app_env(
      :forward_response,
      {:ok, 200, ~s({"went":false,"place":"live","tmux_session":"far-w"})}
    )

    assert %{"went" => true} = go(%{fiber_id: "far", origin: "remote-a"}) |> json_response(200)
    assert_received {:opened, "far-w", "remote-a"}

    for place <- ["none", "live"] do
      Env.put_app_env(:forward_response, {:ok, 200, ~s({"went":false,"place":"#{place}"})})

      assert %{"went" => false, "place" => ^place} =
               go(%{fiber_id: "far", origin: "remote-a"}) |> json_response(200)
    end

    refute activated?()

    Env.put_app_env(
      :forward_response,
      {:ok, 422, ~s({"went":false,"error":"the fiber is tempered"})}
    )

    assert %{"error" => "the fiber is tempered"} =
             go(%{fiber_id: "far", origin: "remote-a"}) |> json_response(422)

    Env.put_app_env(:forward_response, {:error, :econnrefused})
    assert %{"error" => error} = go(%{fiber_id: "far", origin: "remote-a"}) |> json_response(502)
    assert error =~ "remote-a"
  end

  test "a live worker's link names its session and tab as Rex's own does, and moves no app" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    assert %{"url" => nil, "place" => "live"} =
             link(%{fiber_id: uid("live")}) |> json_response(200)

    reachable!()

    assert %{"url" => url, "place" => "live"} =
             link(%{fiber_id: uid("live"), origin: "test-host"}) |> json_response(200)

    assert {:ok, %{"bindings" => %{@name => binding}}} = Shuttle.Terminal.RexBindings.read()
    assert url == tab_link(binding)

    assert requests("client.perform") == []
    refute activated?()
  end

  test "a quiet fiber's link leads to its view-only place, and a page's to its tab", %{
    tmp_dir: dir
  } do
    reachable!()

    # With pages off there is no place to lead to.
    assert %{"url" => nil, "place" => "none"} =
             link(%{fiber_id: uid("quiet")}) |> json_response(200)

    assert %{"url" => nil, "place" => "none"} = link(%{target: "map"}) |> json_response(200)

    host = Path.join(dir, "host.json")
    File.write!(host, ~s({"pages":{"enabled":true,"base":"http://hub.test:4000","desk":true}}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)

    assert %{"url" => url, "place" => "view"} =
             link(%{fiber_id: uid("quiet")}) |> json_response(200)

    assert %{"url" => map, "place" => "map"} = link(%{target: "map"}) |> json_response(200)
    assert {:ok, doc} = Shuttle.Terminal.RexBindings.read()

    for {url, place} <- [{url, doc["places"][uid("quiet")]}, {map, doc["map"]}] do
      assert url == tab_link(place)
    end

    assert requests("client.perform") == []
    refute activated?()
  end

  test "an owner makes the link to its own worker; what cannot be linked is refused as go refuses it" do
    answer = ~s({"url":"rex://session/session:1?window_id=window:1","place":"live"})
    Env.put_app_env(:forward_response, {:ok, 200, answer})

    assert %{"url" => "rex://session/session:1?window_id=window:1"} =
             link(%{fiber_id: "far", origin: "remote-a"}) |> json_response(200)

    assert_received {:forward, "http://worker.example.test:4000/api/v1/go/link",
                     %{"fiber_id" => "far"}}

    assert link(%{fiber_id: "nowhere"}) |> json_response(404)
    assert link(%{fiber_id: "live", origin: "missing-owner"}) |> json_response(400)
    assert link(%{target: "garden"}) |> json_response(400)
    assert link(%{origin: "test-host"}) |> json_response(400)
  end

  test "an unknown origin is refused before any local read; a body without a fiber is a 400" do
    assert %{"error" => error} =
             go(%{fiber_id: "live", origin: "missing-owner"}) |> json_response(400)

    assert error =~ ~s(unknown origin "missing-owner")
    assert FakeRex.calls() == []
    assert %{"error" => "fiber_id is required"} = go(%{origin: "test-host"}) |> json_response(400)
  end

  test "with pages enabled, go on a quiet fiber creates its page place, selects it, and activates Rex",
       %{tmp_dir: dir} do
    host = Path.join(dir, "host.json")
    File.write!(host, ~s({"pages":{"enabled":true,"base":"http://hub.test:4000"}}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)

    assert %{"went" => true, "place" => "view"} =
             go(%{fiber_id: uid("quiet"), origin: "test-host"}) |> json_response(200)

    assert {:ok, doc} = Shuttle.Terminal.RexBindings.read()
    place = doc["places"][uid("quiet")]
    assert is_binary(place["session_id"])
    assert is_binary(place["window_id"])
    assert is_binary(place["page_block_id"])
    assert is_binary(place["asked_at"])

    assert [
             %{
               "args" => %{
                 "client_id" => "client:mac",
                 "action" => "session.select",
                 "args" => %{"session_id" => sid, "window_id" => wid}
               }
             }
           ] = requests("client.perform")

    assert sid == place["session_id"]
    assert wid == place["window_id"]
    assert activated?()

    # Tempered and discarded fibers open on-demand view-only places with pages on.
    for id <- ["kept", "dropped"] do
      assert %{"went" => true, "place" => "view"} =
               go(%{fiber_id: uid(id)}) |> json_response(200)

      closed_place =
        Shuttle.Terminal.RexBindings.read() |> elem(1) |> get_in(["places", uid(id)])

      assert is_binary(closed_place["session_id"])
      assert is_binary(closed_place["window_id"])
      assert is_binary(closed_place["page_block_id"])
      assert is_binary(closed_place["asked_at"])
      assert closed_place["on_demand"] == true
    end
  end

  test "remote go preserves place view when the remote owner opens a quiet thread" do
    Env.put_app_env(:forward_response, {:ok, 200, ~s({"went":true,"place":"view"})})

    assert %{"went" => true, "place" => "view"} =
             go(%{fiber_id: "far", origin: "remote-a"}) |> json_response(200)

    assert activated?()
  end

  test "go with activate: false selects locally and remotely without activating Rex" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    assert {:ok, %{went: true, place: "live"}} =
             Shuttle.Go.go(uid("live"), "test-host", activate: false)

    assert [%{"args" => %{"action" => "session.select"}}] = requests("client.perform")
    refute activated?()

    Env.put_app_env(:forward_response, {:ok, 200, ~s({"went":true,"place":"live"})})

    assert {:ok, %{went: true, place: "live"}} =
             Shuttle.Go.go("far", "remote-a", activate: false)

    refute activated?()
  end

  test "POST /api/v1/go with target map creates and selects Fleet Map when pages.desk is enabled",
       %{tmp_dir: dir} do
    host = Path.join(dir, "host.json")
    File.write!(host, ~s({"pages":{"enabled":true,"base":"http://hub.test:4000","desk":true}}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)

    assert %{"went" => true, "place" => "map"} =
             go(%{target: "map"}) |> json_response(200)

    assert {:ok, doc} = Shuttle.Terminal.RexBindings.read()
    assert %{"session_id" => sid, "window_id" => map_wid, "page_block_id" => map_bid} = doc["map"]
    assert doc["desk"]["session_id"] == sid
    refute doc["desk"]["window_id"] == map_wid

    assert [
             %{
               "args" => %{
                 "client_id" => "client:mac",
                 "action" => "session.select",
                 "args" => %{"session_id" => ^sid, "window_id" => ^map_wid}
               }
             }
           ] = requests("client.perform")

    assert activated?()

    # Closing Fleet Map and reconciling records it closed; target: "desk" leaves it closed,
    # while target: "map" explicitly reopens and selects it.
    assert {:ok, _} =
             Shuttle.Rex.call(FakeRex, "block.close", %{"block_id" => map_bid}, session: sid)

    assert :ok = Shuttle.Terminal.RexLayout.reconcile(FakeRex, fibers: [])

    assert {:ok, %{"map" => %{"session_id" => ^sid} = closed}} =
             Shuttle.Terminal.RexBindings.read()

    refute Map.has_key?(closed, "window_id")

    assert %{"went" => true, "place" => "desk"} = go(%{target: "desk"}) |> json_response(200)
    assert {:ok, %{"map" => ^closed}} = Shuttle.Terminal.RexBindings.read()

    assert %{"went" => true, "place" => "map"} = go(%{target: "map"}) |> json_response(200)

    assert {:ok, %{"map" => %{"session_id" => ^sid, "window_id" => new_map_wid} = reopened}} =
             Shuttle.Terminal.RexBindings.read()

    refute new_map_wid == map_wid
    assert is_binary(reopened["page_block_id"])

    # target: "channels" selects the Channels tab beside them; an unknown target is refused.
    assert %{"went" => true, "place" => "channels"} =
             go(%{target: "channels"}) |> json_response(200)

    assert {:ok, %{"channels" => %{"session_id" => ^sid, "window_id" => channels_wid}}} =
             Shuttle.Terminal.RexBindings.read()

    assert %{"args" => %{"args" => %{"window_id" => ^channels_wid}}} =
             List.last(requests("client.perform"))

    assert %{"went" => false} = go(%{target: "garden"}) |> json_response(400)

    # Disabling pages.desk returns went: false, place: none.
    File.write!(host, ~s({"pages":{"enabled":true,"base":"http://hub.test:4000","desk":false}}))
    assert %{"went" => false, "place" => "none"} = go(%{target: "map"}) |> json_response(200)
  end

  test "platform ios selects the iOS Rex app locally and remotely without macOS activation" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    assert %{"went" => true, "place" => "live"} =
             go(%{fiber_id: uid("live"), origin: "test-host", platform: "ios"})
             |> json_response(200)

    assert [
             %{
               "args" => %{
                 "client_id" => "client:phone",
                 "action" => "session.select"
               }
             }
           ] = requests("client.perform")

    refute activated?()

    # Forwards platform: "ios" to remote owners and never activates macOS Rex.
    Env.put_app_env(:forward_response, {:ok, 200, ~s({"went":true,"place":"live"})})

    assert %{"went" => true, "place" => "live"} =
             go(%{fiber_id: "far", origin: "remote-a", platform: "ios"})
             |> json_response(200)

    assert_received {:forward, "http://worker.example.test:4000/api/v1/go",
                     %{"fiber_id" => "far", "forwarded" => true, "platform" => "ios"}}

    refute activated?()

    # Unknown platform is rejected with 400.
    assert %{"went" => false} =
             go(%{fiber_id: uid("live"), platform: "android"}) |> json_response(400)
  end

  test "the app that asked moves: a phone's go moves the phone, with a Mac attached or without" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    # Two phones and a Mac: the asker is the second phone, not the first iOS app.
    FakeRex.clients([
      app("client:mac", "macos"),
      app("client:tablet", "ios"),
      app("client:phone", "ios")
    ])

    assert %{"went" => true, "place" => "live"} =
             go(%{fiber_id: uid("live"), client_id: "client:phone"}) |> json_response(200)

    FakeRex.clients([app("client:phone", "ios")])

    assert %{"went" => true} =
             go(%{fiber_id: uid("live"), client_id: "client:phone"}) |> json_response(200)

    assert ["client:phone", "client:phone"] =
             for(%{"args" => args} <- requests("client.perform"), do: args["client_id"])

    refute activated?()

    # A Mac that asks still comes forward.
    FakeRex.clients([app("client:phone", "ios"), app("client:mac", "macos")])

    assert %{"went" => true} =
             go(%{fiber_id: uid("live"), client_id: "client:mac"}) |> json_response(200)

    assert %{"args" => %{"client_id" => "client:mac"}} = List.last(requests("client.perform"))
    assert activated?()
  end

  test "a phone's go to a global page or a quiet thread moves the phone", %{tmp_dir: dir} do
    host = Path.join(dir, "host.json")
    File.write!(host, ~s({"pages":{"enabled":true,"base":"http://hub.test:4000","desk":true}}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)

    for body <- [%{target: "desk"}, %{fiber_id: uid("quiet")}] do
      assert %{"went" => true} =
               go(Map.put(body, :client_id, "client:phone")) |> json_response(200)

      assert %{"args" => %{"client_id" => "client:phone"}} =
               List.last(requests("client.perform"))
    end

    refute activated?()
  end

  test "a phone whose connection dropped moves nothing, the Mac least of all" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])

    FakeRex.clients([
      app("client:mac", "macos"),
      Map.put(app("client:phone", "ios"), "connection_state", "lost")
    ])

    assert %{"went" => false, "place" => "live"} =
             go(%{fiber_id: uid("live"), client_id: "client:phone"}) |> json_response(200)

    assert requests("client.perform") == []
    refute activated?()
  end

  test "a phone's go to another host names its platform, since a client id means nothing there" do
    assert %{"went" => true} =
             go(%{fiber_id: "far", origin: "remote-a", client_id: "client:phone"})
             |> json_response(200)

    assert_received {:forward, _, %{"platform" => "ios", "forwarded" => true} = body}
    refute Map.has_key?(body, "client_id")
    refute activated?()

    # A tmux worker there is not opened on the hub's display for a phone.
    Env.put_app_env(
      :forward_response,
      {:ok, 200, ~s({"went":false,"place":"live","tmux_session":"far-w"})}
    )

    assert %{"went" => false, "place" => "live"} =
             go(%{fiber_id: "far", origin: "remote-a", client_id: "client:phone"})
             |> json_response(200)

    refute_received {:opened, _, _}
  end

  test "the worker's window and the app that asked are looked up at once" do
    assert :ok = Rex.launch(FakeRex, @name, "/tmp", "worker.sh", [])
    started = :ets.new(:started, [:public, :bag])
    test = self()

    # Each of the two waits for the other to start before it answers.
    Env.put_app_env(:fake_rex_hook, fn
      "client.perform" ->
        :ok

      key ->
        side = if key == "client.list", do: :app, else: :worker
        other = if side == :app, do: :worker, else: :app
        :ets.insert(started, {side})
        met? = Enum.any?(1..100, fn _ -> :ets.member(started, other) || !Process.sleep(10) end)
        send(test, {:met, side, met?})
    end)

    assert %{"went" => true} =
             go(%{fiber_id: uid("live"), client_id: "client:phone"}) |> json_response(200)

    assert_received {:met, :app, true}
    assert_received {:met, :worker, true}
  end

  test "go opens a view-only place for a cross-person post whose fiber is absent from local stores", %{
    tmp_dir: dir
  } do
    host = Path.join(dir, "host.json")
    File.write!(host, ~s({"pages":{"enabled":true,"base":"http://hub.test:4000","desk":true}}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)
    plain_uid = "01KTS0000000000000000PLAIN"
    now = System.system_time(:millisecond)

    post = %{
      "type" => "board",
      "id" => "brd-go-1",
      "timestamp" => now - 5_000,
      "received_at" => now - 4_000,
      "kind" => "post",
      "fiber" => plain_uid,
      "text" => "Hello from a shared store fiber.",
      "by" => %{
        "person" => "robin",
        "label" => "Robin’s agent",
        "fiber" => plain_uid,
        "id" => "household/welcome",
        "name" => "Welcome"
      },
      "to" => %{"label" => "Sam"}
    }

    events_file = Path.join(dir, "go-person-events.jsonl")
    File.write!(events_file, Jason.encode!(post) <> "\n")
    Shuttle.Test.EventFiles.scope!(events_file)

    assert %{"went" => true, "place" => "view"} =
             go(%{fiber_id: plain_uid, client_id: "client:phone"}) |> json_response(200)
  end

  defp app(id, platform),
    do: %{"client_id" => id, "info" => %{"kind" => "app", "platform" => platform}}
end
