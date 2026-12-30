defmodule Shuttle.PersonPostsTest do
  # Two people share a store and run separate fleets. These are the recipient's
  # side: what the board serves of a post `shuttle board pull` recorded, and
  # where the human's answer goes.
  use ExUnit.Case, async: true

  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn
  import ExUnit.CaptureLog

  alias Shuttle.Test.Env

  @endpoint ShuttleWeb.Endpoint
  @theirs "01KTS00000000000000000THEM"
  @ours "01KTS00000000000000000MYNE"

  defmodule FakePoller do
    use GenServer
    def start_link(entries), do: GenServer.start_link(__MODULE__, entries)

    def init(entries) do
      table = :ets.new(__MODULE__, [:set, :public, read_concurrency: true])

      :ets.insert(table, [
        {:thread_inputs, %{entries: entries, local_live: MapSet.new(), own_host_id: "test-host"}},
        {:feed_inputs,
         %{
           entries: entries,
           notes_only_rows: [],
           last_known: [],
           cache: %{state: "fresh"},
           felt_stores: [],
           running: %{},
           dispatch_failures: %{},
           pending_results: %{},
           scheduled_messages: %{},
           pulses: %{}
         }}
      ])

      :persistent_term.put({:shuttle_poller_published_state, self()}, table)
      {:ok, entries}
    end

    def handle_call(_dispatch, _from, entries), do: {:reply, {:error, :not_owner}, entries}

    def terminate(_reason, _entries),
      do: :persistent_term.erase({:shuttle_poller_published_state, self()})
  end

  # Tells the test what the daemon ran, and answers as the test set.
  defmodule Runner do
    # The shared checkout holds their fiber at this address.
    def cmd("felt", ["-C", _store, "show", "shapes/mask" | _], _opts) do
      {Jason.encode!(%{
         id: "shapes/mask",
         uid: "01KTS00000000000000000THEM",
         path: "/store/.felt/shapes/mask/mask.md"
       }), 0}
    end

    def cmd(exe, args, opts) do
      send(Shuttle.Env.app(:person_posts_test, self()), {:ran, exe, args, opts[:input]})
      Shuttle.Env.app(:person_posts_answer, {"{}", 0})
    end
  end

  setup do
    Env.put_app_env(:felt_runner, Runner)
    Env.put_app_env(:felt_stores_runner, Runner)
    Env.put_app_env(:person_posts_test, self())
    :ok
  end

  defp entry(uid, host, id),
    do: %{
      felt_store: "/store",
      path: id <> "/fiber.md",
      fiber: %{
        "id" => uid,
        "slug" => id,
        "uid" => uid,
        "name" => id,
        "status" => "active",
        "shuttle" => %{"host" => host}
      }
    }

  defp received(uid, id, written, arrived, text),
    do: %{
      "type" => "board",
      "id" => id,
      "timestamp" => written,
      "received_at" => arrived,
      "kind" => "post",
      "fiber" => uid,
      "text" => text,
      "by" => %{
        "person" => "calum",
        "label" => "Calum’s agent",
        "fiber" => uid,
        "id" => "pando/shapes/mask",
        "name" => "Mask for the shape catalogue"
      },
      "to" => %{"label" => "Cail"}
    }

  defp board(entries, records) do
    dir = Path.join(System.tmp_dir!(), "person-posts-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf(dir) end)
    path = Path.join(dir, "events.jsonl")
    File.write!(path, Enum.map_join(records, &(Jason.encode!(&1) <> "\n")))
    Shuttle.Test.EventFiles.scope!(path)
    Env.put_env("SHUTTLE_STORES", dir)
    Env.put_server(Shuttle.Poller, start_supervised!({FakePoller, entries}))
  end

  defp rows(query),
    do: (api_conn() |> get("/api/v1/fibers/composite" <> query) |> json_response(200))["fibers"]

  test "a fiber of the other fleet gets a resting row, its records, and a wait; the owner feed omits it" do
    now = System.system_time(:millisecond)

    board([entry(@ours, "test-host", "pando/ours")], [
      received(@theirs, "brd-1", now - 7_200_000, now - 7_000_000, "the mask is ready"),
      received(@theirs, "brd-2", now - 3_600_000, now - 1_000, "the mask was wrong"),
      received(@ours, "brd-3", now - 3_600_000, now - 1_000, "thanks")
    ])

    assert [_ours, row] = rows("?archived=false")

    assert %{
             "from" => "calum",
             "origin" => "test-host",
             "column" => "resting",
             "fiber" => %{
               "uid" => @theirs,
               "name" => "Mask for the shape catalogue",
               "outcome" => "the mask was wrong",
               "shuttle" => %{"channel" => "Calum"}
             }
           } = row

    assert [%{"fiber" => %{"uid" => @ours}}] = rows("")
    assert rows("?archived=only") == []

    # An incremental read finds a post by when it arrived, not when it was written.
    family =
      api_conn()
      |> get("/api/v1/board/family?fiber=#{@theirs}&since_ms=#{now - 60_000}")
      |> json_response(200)

    assert family["family"]["root_uid"] == @theirs
    assert [%{"id" => "brd-2", "actor" => "Calum’s agent"}] = family["records"]
    assert %{@theirs => %{"id" => "brd-2"}, @ours => %{"id" => "brd-3"}} = family["waiting"]

    # A worker's digest takes what is not marked delivered, so theirs reaches our worker.
    assert %{"records" => [%{"id" => "brd-3", "delivered" => false}]} =
             api_conn()
             |> get("/api/v1/board/family?fiber=#{@ours}&since_ms=#{now - 60_000}")
             |> json_response(200)
  end

  test "the human's line on their fiber goes back as a post; an agent's line and a bare start do not" do
    now = System.system_time(:millisecond)
    # The shared checkout holds their fiber, owned by a host outside this fleet.
    board([entry(@theirs, "calum-laptop", "pando/shapes/mask")], [
      received(@theirs, "brd-1", now - 2_000, now - 1_000, "first"),
      received(@theirs, "brd-2", now - 1_000, now - 500, "second")
    ])

    say = fn params ->
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(Map.merge(%{fiber_id: @theirs, force: true, ad_hoc: true}, params))
      )
    end

    assert %{"posted" => true, "to" => "calum"} =
             say.(%{user_message: "use the new one"}) |> json_response(200)

    assert_received {:ran, "shuttle", ["board", "reply", "brd-2"], "use the new one"}

    # A page that read the checkout's copy names the fiber by its address.
    assert %{"posted" => true} =
             say.(%{fiber_id: "shapes/mask", user_message: "by address"}) |> json_response(200)

    assert_received {:ran, "shuttle", ["board", "reply", "brd-2"], "by address"}

    assert %{"error" => "a reply to Calum carries text only" <> _} =
             say.(%{user_message: "look", images: [%{name: "a.png", data: "aGk="}]})
             |> json_response(400)

    Env.put_app_env(:person_posts_answer, {"the post did not reach calum's store", 1})

    assert %{"error" => "the post did not reach calum's store"} =
             say.(%{user_message: "again"}) |> json_response(502)

    assert_received {:ran, "shuttle", ["board", "reply", _], "again"}

    say.(%{user_message: "from an agent", from: "claude:s"})
    say.(%{})
    refute_received {:ran, "shuttle", ["board", "reply" | _], _}
  end

  test "the human's line on a fiber of this fleet stays with its worker" do
    now = System.system_time(:millisecond)

    board([entry(@ours, "test-host", "pando/ours")], [
      received(@ours, "brd-1", now - 2_000, now - 1_000, "a reply from them")
    ])

    post(
      api_conn(),
      "/api/v1/dispatch",
      Jason.encode!(%{fiber_id: @ours, user_message: "carry on", force: true})
    )

    refute_received {:ran, "shuttle", ["board", "reply" | _], _}
  end

  test "a fiber of this fleet with a verdict, or with no host, is theirs to answer on" do
    now = System.system_time(:millisecond)
    settled = put_in(entry(@ours, "test-host", "pando/ours").fiber["status"], "closed")
    settled = put_in(settled.fiber["tempered"], true)

    board([settled, entry(@theirs, nil, "pando/shapes/mask")], [
      received(@ours, "brd-1", now - 2_000, now - 1_000, "one more thing"),
      received(@theirs, "brd-2", now - 2_000, now - 1_000, "the mask is ready")
    ])

    # The live board has no row of its own for settled work, so the post brings one.
    assert %{"from" => "calum", "fiber" => %{"outcome" => "one more thing"}} =
             Enum.find(rows("?archived=false"), &(&1["fiber"]["uid"] == @ours))

    for {uid, post} <- [{@ours, "brd-1"}, {@theirs, "brd-2"}] do
      assert %{"posted" => true} =
               api_conn()
               |> post(
                 "/api/v1/dispatch",
                 Jason.encode!(%{fiber_id: uid, user_message: "noted", force: true})
               )
               |> json_response(200)

      assert_received {:ran, "shuttle", ["board", "reply", ^post], "noted"}
    end
  end

  test "the timer pulls, and logs a store that stays unreachable once" do
    Env.put_app_env(
      :person_posts_answer,
      {"warning: a post was skipped\n" <>
         Jason.encode!(%{stores: [%{repo: "/pando", person: "cail", error: "no route to host"}]}) <>
         "\n", 0}
    )

    log =
      capture_log(fn ->
        {:ok, state} = Shuttle.PersonPosts.init(boot_delay_ms: 60_000)
        {:noreply, state} = Shuttle.PersonPosts.handle_info(:pull, state)
        assert_received {:ran, "shuttle", ["board", "pull"], nil}
        Shuttle.PersonPosts.handle_info(:pull, state)
      end)

    assert [_] = Regex.scan(~r{/pando: no route to host}, log)
  end

  defmodule RemoteBoardClient do
    @behaviour Shuttle.RemoteRegistry.Client

    def get(url, _timeout) do
      records =
        if String.contains?(url, "/api/v1/board"),
          do: Shuttle.Env.app(:remote_person_board_records, []),
          else: []

      {:ok, Jason.encode!(%{"records" => records})}
    end
  end

  test "a cross-person post on a plain fiber from a remote host appears in /api/v1/now, /api/v1/palette, and /api/v1/board/family" do
    now = System.system_time(:millisecond)
    plain_uid = "01KTS0000000000000000PLAIN"

    bug_report = %{
      "type" => "board",
      "id" => "brd-remote-1",
      "timestamp" => now - 120_000,
      "received_at" => now - 119_000,
      "kind" => "post",
      "fiber" => plain_uid,
      "text" => "Bug report from a plain fiber with no shuttle block.",
      "by" => %{
        "person" => "robin",
        "label" => "Robin’s agent",
        "fiber" => plain_uid,
        "id" => "household/welcome",
        "name" => "Welcome"
      },
      "to" => %{"label" => "Sam"}
    }

    follow_up = %{
      "type" => "board",
      "id" => "brd-remote-2",
      "timestamp" => now - 60_000,
      "received_at" => now - 59_000,
      "kind" => "post",
      "fiber" => plain_uid,
      "text" => "Second post on the same plain fiber.",
      "by" => %{
        "person" => "robin",
        "label" => "Robin’s agent",
        "fiber" => plain_uid,
        "id" => "household/welcome",
        "name" => "Welcome"
      },
      "to" => %{"label" => "Sam"}
    }

    board([entry(@ours, "test-host", "pando/ours")], [])
    Env.put_app_env(:remote_person_board_records, [bug_report, follow_up])

    cache_dir = Path.join(System.tmp_dir!(), "person-posts-remote-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(cache_dir) end)

    registry =
      start_supervised!(
        {Shuttle.RemoteTemporalRegistry,
         name: nil,
         remotes: [%Shuttle.Remote{name: "remote-hub", url: "http://remote-hub"}],
         client: RemoteBoardClient,
         store_dir: cache_dir}
      )

    Env.put_server(Shuttle.RemoteTemporalRegistry, registry)
    assert %{items: [_, _]} = Shuttle.RemoteTemporalRegistry.entries(registry, :board)["remote-hub"]

    # /api/v1/now includes the remote plain-fiber post with origin routed to the holding host.
    now_body = api_conn() |> get("/api/v1/now") |> json_response(200)

    assert %{
             "kind" => "said",
             "name" => "Welcome",
             "slug" => "household/welcome",
             "origin" => "remote-hub",
             "fiber_id" => ^plain_uid,
             "answerable" => true,
             "text" => "Robin’s agent: Second post on the same plain fiber.",
             "clear" => clear
           } = Enum.find(now_body["items"], &(&1["fiber_id"] == plain_uid))

    assert clear == "clear:#{plain_uid}:#{follow_up["timestamp"]}"

    # /api/v1/palette also includes it as a searchable thread (not a channel), with no lifecycle actions.
    palette_body = api_conn() |> get("/api/v1/palette?fiber_id=#{plain_uid}") |> json_response(200)

    assert %{
             "kind" => "thread",
             "title" => "Welcome",
             "subtitle" => "household/welcome · remote-hub",
             "detail" => "from Robin",
             "origin" => "remote-hub",
             "fiber_id" => ^plain_uid
           } = Enum.find(palette_body["items"], &(&1["fiber_id"] == plain_uid))

    refute Enum.any?(palette_body["items"], &(&1["kind"] == "action"))

    # Opening the fiber's family board returns BOTH posts (the earlier bug report is preserved).
    family =
      api_conn()
      |> get("/api/v1/board/family?fiber=#{plain_uid}&since_ms=0")
      |> json_response(200)

    assert family["family"]["root_uid"] == plain_uid
    assert Enum.map(family["records"], & &1["id"]) == ["brd-remote-1", "brd-remote-2"]
    assert family["waiting"][plain_uid]["id"] == "brd-remote-2"
  end
end
