defmodule ShuttleWeb.RexPageFocusControllerTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn
  alias Shuttle.Test.{Env, FakeRex, RexFamilyStore}
  alias Shuttle.Terminal.{RexBindings, RexLayout, RexPageFocus}
  alias Shuttle.Terminal.Rex, as: Backend

  @endpoint ShuttleWeb.Endpoint
  @moduletag :tmp_dir
  @root "work/design/family"
  @uid "01JABCDEFGHJKMNPQRSTVWXYZ0"
  @worker "a-#{@uid}-shuttle"

  setup %{tmp_dir: dir} do
    Env.put_app_env(:os_type, {:unix, :darwin})
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_app_env(:fake_rex, start_supervised!({FakeRex, []}))
    Env.put_app_env(:rex_runner, FakeRex)
    host = Path.join(dir, "host.json")
    File.write!(host, ~s({"pages":{"enabled":true,"base":"http://hub.test:4000","desk":true}}))
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)
    RexFamilyStore.write(dir, [@root, @root <> "/a"])

    # Isolate the focus state agent per test.
    focus_pid = start_supervised!({Agent, &RexPageFocus.nothing_open/0})
    Env.put_server(RexPageFocus, focus_pid)

    FakeRex.clients([
      %{
        "client_id" => "client:mac",
        "info" => %{"kind" => "app", "platform" => "macos"},
        "connection_state" => "connected"
      },
      %{
        "client_id" => "client:ios",
        "info" => %{"kind" => "app", "platform" => "ios"},
        "connection_state" => "connected"
      }
    ])

    :ok
  end

  defp post_focus(body), do: post(api_conn(), "/api/v1/rex/page-focus", Jason.encode!(body))

  defp set_owner(sid, bid, owner) do
    sessions =
      Map.update!(FakeRex.state().sessions, sid, fn s ->
        %{
          s
          | blocks:
              Enum.map(s.blocks, fn b ->
                if b["block_id"] == bid, do: Map.put(b, "owner", owner), else: b
              end)
        }
      end)

    FakeRex.sessions(sessions)
  end

  defp performs do
    for {_, _, opts} <- FakeRex.calls(),
        opts[:input],
        {:ok, %{"action" => _} = payload} <- [Jason.decode(opts[:input])],
        do: payload
  end

  test "worker split pane owned by iOS bounces left and opens loopback URL concurrently; Mac owner is ignored" do
    assert :ok = Backend.launch(FakeRex, @worker, "/tmp", "worker.sh", fiber: @root <> "/a")
    {:ok, doc} = RexBindings.read()
    %{"session_id" => sid, "page_block_id" => page_bid} = doc["bindings"][@worker]
    url = "http://localhost:4000/thread?f=#{@uid}@hub"

    # Owned by Mac: completely ignored (Mac-safe).
    set_owner(sid, page_bid, "client:mac")

    assert %{"opened" => false, "reason" => "not_ios_owner"} =
             post_focus(%{block_id: page_bid, url: url}) |> json_response(200)

    assert performs() == []

    # Owned by iOS: bounces pane left and opens http://127.0.0.1:4000/... in Rex iOS.
    set_owner(sid, page_bid, "client:ios")

    assert %{
             "opened" => true,
             "bounced" => true,
             "client_id" => "client:ios",
             "url" => "http://127.0.0.1:4000/thread?f=" <> _
           } = post_focus(%{block_id: page_bid, url: url}) |> json_response(200)

    actions = performs() |> Enum.map(& &1["action"]) |> Enum.sort()
    assert actions == ["client.url.open", "pane.focus.left"]

    # Immediate duplicate Focus-In is debounced.
    assert %{"opened" => false, "reason" => "debounced"} =
             post_focus(%{block_id: page_bid, url: url}) |> json_response(200)
  end

  test "a swipe asks Rex who holds the page and who is connected at the same time" do
    assert {:ok, %{"session_id" => sid, "page_block_id" => bid}} =
             RexLayout.ensure_surface(FakeRex, :desk)

    set_owner(sid, bid, "client:ios")
    test = self()

    # Each question holds until the other has been asked too.
    Env.put_app_env(:fake_rex_hook, fn key ->
      if key in ["client.list", "session.list_blocks"] do
        send(test, {:asked, key, self()})

        receive do
          :answer -> :ok
        after
          2_000 -> :ok
        end
      end
    end)

    swipe =
      Task.async(fn -> RexPageFocus.handle(FakeRex, bid, "http://localhost:4000/desk") end)

    assert_receive {:asked, "client.list", clients}, 1_000
    assert_receive {:asked, "session.list_blocks", blocks}, 1_000
    send(clients, :answer)
    send(blocks, :answer)
    assert {:ok, %{opened: true, client_id: "client:ios"}} = Task.await(swipe)
  end

  test "single-pane Desk tab auto-opens on entry, suppresses the dismiss Focus-In, and always opens on tap" do
    assert {:ok, %{"session_id" => sid, "page_block_id" => desk_bid}} =
             RexLayout.ensure_surface(FakeRex, :desk)

    set_owner(sid, desk_bid, "client:ios")
    url = "http://localhost:4000/desk"

    # 1. Enter Desk tab -> opens without bouncing left.
    assert {:ok, %{opened: true, bounced: false}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: 10_000)

    assert [%{"action" => "client.url.open", "args" => %{"url" => "http://127.0.0.1:4000/desk"}}] =
             performs()

    # 2. Fast dismiss (< 1.5s) still clears single_open rather than getting stuck behind debounce.
    assert {:ok, %{opened: false, reason: "dismiss_suppressed"}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: 10_500)

    # 3. Switching away and returning to Desk -> auto-opens again cleanly!
    assert {:ok, %{opened: true, bounced: false}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: 25_000)

    # 4. Explicit tap always opens (even while single_open is set) and re-arms dismiss suppression.
    assert {:ok, %{opened: true, bounced: false}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "tap", now_ms: 26_500)

    assert {:ok, %{opened: false, reason: "dismiss_suppressed"}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: 30_000)

    # 5. External iOS navigation clears single_open so returning to Desk auto-opens immediately.
    assert {:ok, %{opened: true}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: 35_000)

    RexPageFocus.clear_single_open()

    assert {:ok, %{opened: true}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: 40_000)

    # 6. Transient client.url.open failure rolls back single_open so the next focus still opens.
    RexPageFocus.clear_single_open()
    FakeRex.reply("client.perform", {"transient error", 1})

    assert {:error, _} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: 45_000)

    FakeRex.clear_reply("client.perform")

    assert {:ok, %{opened: true}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: 45_200)
  end

  test "a link opens its page even where the reader last dismissed it, or another page over the tab, once" do
    assert {:ok, %{"session_id" => sid, "page_block_id" => desk_bid} = desk} =
             RexLayout.ensure_surface(FakeRex, :desk)

    set_owner(sid, desk_bid, "client:ios")
    url = "http://localhost:4000/desk"
    focus = &RexPageFocus.handle(FakeRex, desk_bid, url, "focus", now_ms: &1)

    # The page stands open and Rex is left; coming back alone would take the
    # focus for the page's dismissal.
    assert {:ok, %{opened: true}} = focus.(10_000)
    RexPageFocus.expect(desk_bid, nil, now_ms: 60_000)
    assert {:ok, %{opened: true, url: "http://127.0.0.1:4000/desk"}} = focus.(61_000)
    assert {:ok, %{opened: false, reason: "dismiss_suppressed"}} = focus.(65_000)

    # A failed open leaves the link standing for the next focus.
    RexPageFocus.expect(desk_bid, "http://localhost:4000/thread?f=a@b", now_ms: 100_000)
    FakeRex.reply("client.perform", {"transient error", 1})
    assert {:error, _} = focus.(101_000)
    FakeRex.clear_reply("client.perform")

    assert {:ok, %{opened: true, url: "http://127.0.0.1:4000/thread?f=a@b"}} = focus.(101_200)

    # What it was for is shown once: the tab's own page opens by a tap after.
    assert {:ok, %{opened: true, url: "http://127.0.0.1:4000/desk"}} =
             RexPageFocus.handle(FakeRex, desk_bid, url, "tap", now_ms: 110_000)

    # A link nobody followed in time is forgotten.
    RexPageFocus.expect(desk_bid, "http://localhost:4000/thread?f=a@b", now_ms: 200_000)
    assert {:ok, %{opened: false, reason: "dismiss_suppressed"}} = focus.(330_000)

    # The route that hands out links says so itself.
    body = Jason.encode!(%{target: "desk", show: "/thread?f=#{@uid}@hub&view=tapestry"})
    Env.put_app_env(:terminal_backend, Backend)

    Env.put_env(
      "SHUTTLE_HOST_CONFIG_FILE",
      listening(Path.dirname(Shuttle.Env.get("SHUTTLE_HOST_CONFIG_FILE")))
    )

    assert %{"place" => "desk"} =
             post(api_conn(), "/api/v1/go/link", body) |> json_response(200)

    assert desk["page_block_id"] == desk_bid

    # The phone is on that tab, so the page opens without waiting for a focus.
    wait_until(fn ->
      match?(
        %{"args" => %{"url" => "http://127.0.0.1:4000/thread?f=" <> _}},
        List.last(performs())
      )
    end)

    for show <- ["https://example.com/", "//example.com/", "desk"] do
      assert post(api_conn(), "/api/v1/go/link", Jason.encode!(%{target: "desk", show: show}))
             |> json_response(400)
    end
  end

  test "a link opens its page once the phone shows the tab with Rex on the screen, with no focus told, and once" do
    assert {:ok, %{"session_id" => sid, "page_block_id" => bid}} =
             RexLayout.ensure_surface(FakeRex, :channels)

    url = "http://127.0.0.1:4000/channels"
    page = "http://localhost:4000/channels"
    opens = fn -> Enum.count(performs(), &(&1["action"] == "client.url.open")) end

    # The Mac holds the tab, so nothing opens.
    set_owner(sid, bid, "client:mac")
    RexPageFocus.expect(bid, page, runner: FakeRex)
    Process.sleep(400)
    assert opens.() == 0

    # The phone takes it, but Rex is still off the screen and refuses.
    FakeRex.reply("client.perform", {"Rex is not on screen", 1})
    set_owner(sid, bid, "client:ios")
    wait_until(fn -> opens.() > 0 end)
    FakeRex.clear_reply("client.perform")
    tried = opens.()
    wait_until(fn -> opens.() > tried end)

    # The focus of the arrival opens nothing more, nor does the page's dismissal.
    assert {:ok, %{reason: "debounced"}} = RexPageFocus.handle(FakeRex, bid, page)
    assert {:ok, %{reason: "dismiss_suppressed"}} = RexPageFocus.handle(FakeRex, bid, page)
    opened = opens.()
    Process.sleep(700)
    assert opens.() == opened
    assert %{"args" => %{"url" => ^url}} = List.last(performs())
  end

  defp wait_until(fun, left \\ 60) do
    cond do
      fun.() -> :ok
      left == 0 -> flunk("it did not happen in time")
      true -> Process.sleep(50) && wait_until(fun, left - 1)
    end
  end

  # This host's config with a TCP port that Chrome and Rex's own browser reach.
  defp listening(dir) do
    path = Path.join(dir, "listening.json")

    File.write!(
      path,
      ~s({"listen":"tcp://127.0.0.1:4000","pages":{"enabled":true,"base":"http://hub.test:4000","desk":true}})
    )

    path
  end

  test "recognizes Tab 1 family views stored in bindings doc[\"views\"]" do
    sid = "session:view-1"
    view_bid = "block:view-page-1"

    FakeRex.sessions(%{
      sid => %{
        label: "design/family",
        windows: [%{"window_id" => "window:v1", "label" => "family"}],
        blocks: [
          %{
            "block_id" => view_bid,
            "label" => "rexweb shuttle",
            "window_id" => "window:v1",
            "owner" => "client:ios"
          }
        ]
      }
    })

    assert :ok =
             RexBindings.put_view(
               @root,
               %{"session_id" => sid, "window_id" => "window:v1", "page_block_id" => view_bid},
               "test-server"
             )

    assert %{"opened" => true, "bounced" => false} =
             post_focus(%{block_id: view_bid, url: "http://localhost:4000/thread?f=#{@uid}@hub"})
             |> json_response(200)
  end

  test "rejects non-loopback URLs and missing parameters" do
    assert %{"opened" => false, "reason" => "non_loopback"} =
             post_focus(%{block_id: "block:1", url: "https://example.com/desk"})
             |> json_response(200)

    assert %{"opened" => false} = post_focus(%{block_id: "block:1"}) |> json_response(400)
  end
end
