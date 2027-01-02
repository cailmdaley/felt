defmodule ShuttleWeb.BoardControllerTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest
  import Plug.Conn
  import Shuttle.Test.ApiConn

  @endpoint ShuttleWeb.Endpoint

  defmodule FakePoller do
    use GenServer
    def start_link(entries), do: GenServer.start_link(__MODULE__, entries)

    # Readers find the Poller's state in its published ETS table.
    def init(entries) do
      table = :ets.new(__MODULE__, [:set, :public, read_concurrency: true])

      :ets.insert(
        table,
        {:thread_inputs, %{entries: entries, local_live: MapSet.new(), own_host_id: "host"}}
      )

      :persistent_term.put({:shuttle_poller_published_state, self()}, table)
      {:ok, entries}
    end

    def terminate(_reason, _entries) do
      :persistent_term.erase({:shuttle_poller_published_state, self()})
      :ok
    end
  end

  defmodule RemoteClient do
    def get(_url, _headers, _timeout) do
      now = System.system_time(:millisecond)

      records = [
        %{
          "id" => "duplicate",
          "timestamp" => now,
          "type" => "board",
          "kind" => "post",
          "fiber" => "child",
          "text" => "remote duplicate"
        },
        %{
          "id" => "remote",
          "timestamp" => now,
          "type" => "board",
          "kind" => "asked",
          "fiber" => "child"
        }
      ]

      {:ok, 200, [], Jason.encode!(%{records: records})}
    end
  end

  defmodule LateRemoteClient do
    def get(_url, _headers, _timeout) do
      record = %{
        "id" => "late",
        "timestamp" => System.system_time(:millisecond) - 15 * 60_000,
        "type" => "board",
        "kind" => "post",
        "fiber" => "child",
        "text" => "arrived late"
      }

      {:ok, 200, [], Jason.encode!(%{records: [record]})}
    end
  end

  test "marks endpoint joins this host's ledgers into per-thread marks over the board's reach" do
    import Shuttle.Test.Ledgers
    sessions = ledger_setup!("SHUTTLE_SESSIONS_FILE", "board_marks_sessions")
    commits = ledger_setup!("SHUTTLE_COMMITS_FILE", "board_marks_commits")
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "host")
    host = Shuttle.Poller.own_host_id()
    now = System.system_time(:millisecond)
    old = now - Shuttle.Board.retention_ms() - 120_000

    write_jsonl!(sessions, [
      %{"uid" => "U1", "session" => "s1", "host" => host, "at" => old, "kind" => "dispatch"},
      %{"uid" => "U1", "session" => "s2", "host" => host, "at" => now - 1000, "kind" => "resume"}
    ])

    write_jsonl!(commits, [
      commit_record(%{"at" => old, "session" => "s1", "sha" => "a"}),
      commit_record(%{"at" => now - 500, "session" => "s2", "sha" => "b"}),
      commit_record(%{"at" => now - 400, "session" => "elsewhere", "sha" => "c"})
    ])

    body = api_conn() |> get("/api/v1/board/marks") |> json_response(200)
    assert body["reach_ms"] == Shuttle.Board.retention_ms()
    assert body["marks"] == %{"U1" => %{"launches" => [now - 1000], "commits" => [now - 500]}}
    assert Map.has_key?(body["origins"], host)
  end

  test "holdings appends each report as one line stamped with the host's local time" do
    dir = Path.join(System.tmp_dir!(), "board-holdings-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(dir) end)
    Shuttle.Test.Env.put_env("SHUTTLE_DATA_DIR", dir)

    report = %{
      "page" => 1,
      "frames" => 3,
      "reader" => [%{"key" => "local:/a.html", "chars" => 9}]
    }

    for _ <- 1..2 do
      assert %{"ok" => true} =
               api_conn()
               |> post("/api/v1/board/holdings", Jason.encode!(report))
               |> json_response(200)
    end

    lines =
      dir
      |> Path.join("tmp/board-holdings.jsonl")
      |> File.read!()
      |> String.split("\n", trim: true)

    assert [first, _] = Enum.map(lines, &Jason.decode!/1)
    assert Map.delete(first, "time") == report
    assert first["time"] =~ ~r/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/
  end

  test "family endpoint composes and deduplicates a remote feed" do
    path = Path.join(System.tmp_dir!(), "board-family-api-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm(path) end)
    now = System.system_time(:millisecond)

    record = %{
      "type" => "board",
      "id" => "duplicate",
      "timestamp" => now,
      "kind" => "post",
      "fiber" => "child",
      "text" => "local"
    }

    File.write!(path, Jason.encode!(record) <> "\n")
    Shuttle.Test.EventFiles.scope!(path)
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "host")

    entries =
      for {id, uid} <- [{"hub", "root"}, {"hub/child", "child"}],
          do: %{
            felt_store: "/store",
            fiber: %{
              "id" => id,
              "slug" => id,
              "uid" => uid,
              "name" => uid,
              "shuttle" => %{"host" => "host"}
            }
          }

    poller = start_supervised!({FakePoller, entries})
    Shuttle.Test.Env.put_server(Shuttle.Poller, poller)
    dir = Path.join(System.tmp_dir!(), "board-cache-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(dir) end)

    registry =
      start_supervised!(
        {Shuttle.RemoteTemporalRegistry,
         name: nil,
         remotes: [%Shuttle.Remote{name: "remote", url: "http://remote"}],
         client: RemoteClient,
         store_dir: dir}
      )

    Shuttle.Test.Env.put_server(Shuttle.RemoteTemporalRegistry, registry)

    assert %{"family" => nil, "viewer" => nil, "records" => []} =
             api_conn() |> get("/api/v1/board/family?session=pi:unknown") |> json_response(200)

    assert :sys.get_state(registry).entries["remote"].feeds.board.last_attempt_at == nil
    assert %{items: [_ | _]} = Shuttle.RemoteTemporalRegistry.entries(registry, :board)["remote"]
    result = api_conn() |> get("/api/v1/board/family?fiber=root&since_ms=0") |> json_response(200)
    assert result["family"]["root_uid"] == "root"
    assert result["reach_ms"] == Shuttle.Board.retention_ms()

    assert [%{"id" => "duplicate", "text" => "local"}, %{"id" => "remote", "delivered" => true}] =
             result["records"]

    assert %{"family" => nil, "viewer" => nil, "records" => []} =
             api_conn() |> get("/api/v1/board/family?session=pi:unknown") |> json_response(200)

    assert 400 == get(api_conn(), "/api/v1/board/family").status
  end

  defmodule QuietRemoteClient do
    def get(_url, _headers, _timeout), do: {:ok, 200, [], Jason.encode!(%{records: []})}
  end

  # The board polls the same address every few seconds until a record arrives. A
  # poll that composed the answer to find out that nothing had cost the hub as much
  # as a new record does; one that missed a record would leave it off the board.
  test "a family poll composes the board only once something in it changed" do
    path = Path.join(System.tmp_dir!(), "board-poll-api-#{System.unique_integer([:positive])}")
    dir = path <> "-remote"
    on_exit(fn -> Enum.each([path, dir], &File.rm_rf/1) end)
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "host")
    now = System.system_time(:millisecond)
    record = %{"type" => "board", "timestamp" => now, "kind" => "post", "fiber" => "root"}

    say = fn id ->
      File.write!(path, Jason.encode!(Map.put(record, "id", id)) <> "\n", [:append])
    end

    say.("first")
    Shuttle.Test.EventFiles.scope!(path)

    entries =
      for {id, uid} <- [{"hub", "root"}, {"hub/child", "child"}],
          do: %{
            felt_store: "/store",
            fiber: %{
              "id" => id,
              "slug" => id,
              "uid" => uid,
              "name" => uid,
              "shuttle" => %{"host" => "host"}
            }
          }

    poller = start_supervised!({FakePoller, entries})
    Shuttle.Test.Env.put_server(Shuttle.Poller, poller)

    registry =
      start_supervised!(
        {Shuttle.RemoteTemporalRegistry,
         name: nil,
         remotes: [%Shuttle.Remote{name: "remote", url: "http://remote"}],
         client: RemoteClient,
         store_dir: dir}
      )

    Shuttle.Test.Env.put_server(Shuttle.RemoteTemporalRegistry, registry)

    # Composing an answer calls it once; answering from the remembered ETag never.
    scope = Shuttle.Env.scope_key(:build)

    poll = fn etag ->
      parent = self()
      ref = make_ref()
      handler = {__MODULE__, ref}

      :telemetry.attach(
        handler,
        [:shuttle, :board_family, :build],
        fn _event, _measurements, %{scope: ^scope}, _config -> send(parent, {ref, :built}) end,
        nil
      )

      conn =
        try do
          api_conn()
          |> put_req_header("if-none-match", etag)
          |> get("/api/v1/board/family?fiber=root&since_ms=0")
        after
          :telemetry.detach(handler)
        end

      composed? =
        receive do
          {^ref, :built} -> true
        after
          0 -> false
        end

      {conn.status, composed?, conn |> get_resp_header("etag") |> hd()}
    end

    # With no fetch made yet one is due, and only a composed answer asks for it.
    {200, true, _} = poll.("")
    assert :sys.get_state(registry).entries["remote"].feeds.board.last_attempt_at

    # Waits for the fetch, so its records are in every answer from here on.
    Shuttle.RemoteTemporalRegistry.entries(registry, :board)
    {200, true, etag} = poll.("")
    assert poll.(etag) == {304, false, etag}
    assert poll.("") == {200, false, etag}

    say.("second")
    assert {200, true, etag} = poll.(etag)
    assert poll.(etag) == {304, false, etag}

    # This remote says something new at every fetch.
    Shuttle.RemoteTemporalRegistry.refresh_now(registry)
    assert {200, true, etag} = poll.(etag)
    assert poll.(etag) == {304, false, etag}
  end

  # A reader catching up from a cursor still learns what waits from before it.
  test "family endpoint names what waits on the human over the board's whole reach" do
    path = Path.join(System.tmp_dir!(), "board-waiting-api-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm(path) end)
    now = System.system_time(:millisecond)

    record = %{
      "type" => "board",
      "id" => "to-cail",
      "timestamp" => now - 60_000,
      "kind" => "post",
      "fiber" => "child",
      "to" => %{"label" => "Cail"},
      "text" => "the fit converged"
    }

    File.write!(path, Jason.encode!(record) <> "\n")
    Shuttle.Test.EventFiles.scope!(path)
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "host")

    entries =
      for {id, uid} <- [{"hub", "root"}, {"hub/child", "child"}],
          do: %{
            felt_store: "/store",
            fiber: %{
              "id" => id,
              "slug" => id,
              "uid" => uid,
              "name" => uid,
              "shuttle" => %{"host" => "host"}
            }
          }

    poller = start_supervised!({FakePoller, entries})
    Shuttle.Test.Env.put_server(Shuttle.Poller, poller)
    dir = Path.join(System.tmp_dir!(), "board-cache-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(dir) end)

    registry =
      start_supervised!(
        {Shuttle.RemoteTemporalRegistry,
         name: nil,
         remotes: [%Shuttle.Remote{name: "remote", url: "http://remote"}],
         client: QuietRemoteClient,
         store_dir: dir}
      )

    Shuttle.Test.Env.put_server(Shuttle.RemoteTemporalRegistry, registry)

    result =
      api_conn()
      |> get("/api/v1/board/family?fiber=root&since_ms=#{now - 1000}")
      |> json_response(200)

    assert result["records"] == []
    assert result["waiting"] == %{"child" => %{"id" => "to-cail", "at" => now - 60_000}}
  end

  test "a late remote record is selected by local receive time" do
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "host")

    entries =
      for {id, uid} <- [{"hub", "root"}, {"hub/child", "child"}],
          do: %{
            felt_store: "/store",
            fiber: %{
              "id" => id,
              "slug" => id,
              "uid" => uid,
              "name" => uid,
              "shuttle" => %{"host" => "host"}
            }
          }

    poller = start_supervised!({FakePoller, entries})
    Shuttle.Test.Env.put_server(Shuttle.Poller, poller)
    dir = Path.join(System.tmp_dir!(), "board-cache-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(dir) end)
    Shuttle.Test.EventFiles.scope!(Path.join(dir, "events.jsonl"))

    registry =
      start_supervised!(
        {Shuttle.RemoteTemporalRegistry,
         name: nil,
         remotes: [%Shuttle.Remote{name: "remote", url: "http://remote"}],
         client: LateRemoteClient,
         store_dir: dir}
      )

    Shuttle.Test.Env.put_server(Shuttle.RemoteTemporalRegistry, registry)
    now = System.system_time(:millisecond)
    since = now - 5 * 60_000

    api_conn() |> get("/api/v1/board/family?fiber=root&since_ms=0") |> json_response(200)
    assert %{items: [_]} = Shuttle.RemoteTemporalRegistry.entries(registry, :board)["remote"]

    result =
      api_conn()
      |> get("/api/v1/board/family?fiber=root&since_ms=#{since}")
      |> json_response(200)

    assert [%{"id" => "late", "timestamp" => timestamp, "received_at" => received_at}] =
             result["records"]

    assert timestamp < since
    assert received_at >= since

    by_ts =
      api_conn()
      |> get("/api/v1/board/family?fiber=root&since_ms=#{since}&since_by=timestamp")
      |> json_response(200)

    assert by_ts["records"] == []
    assert 400 == get(api_conn(), "/api/v1/board/family?fiber=root&since_by=invalid").status
  end

  test "local feed filters and supports conditional requests" do
    path = Path.join(System.tmp_dir!(), "board-api-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm(path) end)
    now = System.system_time(:millisecond)
    record = %{"type" => "board", "id" => "brd-test", "timestamp" => now, "kind" => "post"}
    File.write!(path, Jason.encode!(record) <> "\n")
    Shuttle.Test.EventFiles.scope!(path)
    first = get(api_conn(), "/api/v1/board?since_ms=#{now}")
    assert %{"records" => [^record]} = json_response(first, 200)
    [etag] = get_resp_header(first, "etag")

    assert (api_conn()
            |> put_req_header("if-none-match", etag)
            |> get("/api/v1/board?since_ms=#{now}")).status == 304

    assert %{"records" => []} =
             api_conn() |> get("/api/v1/board?since_ms=#{now + 1}") |> json_response(200)
  end

  test "open asks every board on the stream to show a page of a fiber" do
    {:ok, _} = Registry.register(Shuttle.Voice.Streams, :board_open, nil)

    body = %{fiber_id: "01FIBER", origin: "fir", page: "tapestry"}
    assert %{"ok" => true} = api_conn() |> post("/api/v1/board/open", body) |> json_response(200)
    assert_receive {:board_open, %{fiber_id: "01FIBER", origin: "fir", page: "tapestry"}}

    assert 400 == post(api_conn(), "/api/v1/board/open", %{fiber_id: "01FIBER", page: "x"}).status
    assert 400 == post(api_conn(), "/api/v1/board/open", %{page: "files"}).status
    refute_receive {:board_open, _}, 30
  end

  defmodule OpenForwardClient do
    def post(url, body, _type, _timeout) do
      send(:persistent_term.get({__MODULE__, :test}), {:forwarded, url, Jason.decode!(body)})
      {:ok, 200, ~s({"ok":true})}
    end
  end

  test "open passes the request once to every other daemon in the fleet" do
    :persistent_term.put({OpenForwardClient, :test}, self())
    Shuttle.Test.Env.put_app_env(:write_forward_client, OpenForwardClient)

    Shuttle.Test.Env.put_app_env(:remotes, [
      %{name: "fir", url: "http://127.0.0.1:4101"},
      %{name: Shuttle.Poller.own_host_id(), url: "http://127.0.0.1:4102"}
    ])

    body = %{fiber_id: "01FIBER", page: "files"}
    assert %{"ok" => true} = api_conn() |> post("/api/v1/board/open", body) |> json_response(200)
    own = Shuttle.Poller.own_host_id()

    assert_receive {:forwarded, "http://127.0.0.1:4101/api/v1/board/open",
                    %{
                      "fiber_id" => "01FIBER",
                      "origin" => ^own,
                      "page" => "files",
                      "forwarded" => true
                    }}

    refute_receive {:forwarded, _, _}, 50

    forwarded = Map.put(body, :forwarded, true)

    assert %{"ok" => true} =
             api_conn() |> post("/api/v1/board/open", forwarded) |> json_response(200)

    refute_receive {:forwarded, _, _}, 50
  end

  test "family RuntimeCache entries overwrite in place across version bumps and moving since_ms" do
    path = Path.join(System.tmp_dir!(), "board-rc-singleton-#{System.unique_integer([:positive])}")
    dir = path <> "-remote"
    on_exit(fn -> Enum.each([path, dir], &File.rm_rf/1) end)
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "host")
    now = System.system_time(:millisecond)

    say = fn id ->
      rec = %{"type" => "board", "id" => id, "timestamp" => now, "kind" => "post", "fiber" => "root"}
      File.write!(path, Jason.encode!(rec) <> "\n", [:append])
    end

    say.("init")
    Shuttle.Test.EventFiles.scope!(path)

    entries = [
      %{
        felt_store: "/store",
        fiber: %{
          "id" => "hub",
          "slug" => "hub",
          "uid" => "root",
          "name" => "root",
          "shuttle" => %{"host" => "host"}
        }
      }
    ]

    poller = start_supervised!({FakePoller, entries})
    Shuttle.Test.Env.put_server(Shuttle.Poller, poller)
    table = :persistent_term.get({:shuttle_poller_published_state, poller})

    registry =
      start_supervised!(
        {Shuttle.RemoteTemporalRegistry,
         name: nil, remotes: [], store_dir: dir}
      )

    Shuttle.Test.Env.put_server(Shuttle.RemoteTemporalRegistry, registry)

    for n <- 1..10 do
      :ets.insert(table, {:feed_version, make_ref()})
      say.("post-#{n}")

      body =
        api_conn()
        |> get("/api/v1/board/family?all=true&since_ms=0")
        |> json_response(200)

      assert Enum.any?(body["records"], &(&1["id"] == "post-#{n}"))

      cursor_body =
        api_conn()
        |> get("/api/v1/board/family?all=true&since_ms=#{now - 10_000 + n}")
        |> json_response(200)

      assert Enum.any?(cursor_body["records"], &(&1["id"] == "post-#{n}"))
    end

    scope = Shuttle.Env.scope_key(:probe) |> elem(1)

    count_tag = fn tag ->
      :ets.match_object(Shuttle.RuntimeCache, :_)
      |> Enum.count(fn
        {{{ShuttleWeb.BoardController, ^tag}, ^scope}, _, _} -> true
        {{{ShuttleWeb.BoardController, ^tag, _}, ^scope}, _, _} -> true
        _ -> false
      end)
    end

    assert count_tag.(:family_index) == 1
    assert count_tag.(:family_board_data) == 1
    # One :full slot (since_ms=0) and one :cursor slot overwritten across all 10 moving timestamps.
    assert count_tag.(:family_response) == 2
  end
end
