defmodule ShuttleWeb.MapTerrainControllerTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn

  alias Shuttle.MapTerrain
  alias Shuttle.Test.{Env, FiberUid}

  @endpoint ShuttleWeb.Endpoint
  @moduletag :tmp_dir

  defmodule StubRunner do
    @behaviour Shuttle.Runner

    def cmd("shuttle", _args, _opts) do
      if counter = Shuttle.Env.app(:map_controller_counter) do
        Agent.update(counter, &(&1 + 1))
      end

      case Shuttle.Env.app(:map_controller_response) do
        {out, status} -> {out, status}
        _ -> {Jason.encode!(Shuttle.Env.app(:map_controller_rows, [])), 0}
      end
    end
  end

  setup %{tmp_dir: dir} do
    store = Path.join(dir, "store")
    felt = Path.join(store, ".felt")
    File.mkdir_p!(felt)

    for n <- 1..5 do
      path = Path.join([felt, "atlas/n#{n}", "n#{n}.md"])
      File.mkdir_p!(Path.dirname(path))
      body = if n >= 2, do: "see [[atlas/n1]]", else: "hello"
      File.write!(path, "---\nname: Node #{n}\n---\n#{body}")
    end

    rows =
      Enum.map(1..5, fn n ->
        base = %{
          "id" => "atlas/n#{n}",
          "uid" => FiberUid.for("atlas/n#{n}"),
          "name" => "Node #{n}",
          "status" => "open",
          "created_at" => "2026-11-15T12:00:00Z",
          "modified_at" => "2026-11-20T12:00:00Z",
          "tags" => []
        }

        if n == 1 do
          Map.put(base, "shuttle", %{"host" => "test-host", "kind" => "oneshot"})
        else
          base
        end
      end)

    counter = start_supervised!({Agent, fn -> 0 end})
    Env.put_env("SHUTTLE_STORES", store)
    Env.put_env("SHUTTLE_MAP_CONFIG", Path.join(dir, "nonexistent-map.json"))
    Env.put_app_env(:felt_runner, StubRunner)
    Env.put_app_env(:map_controller_counter, counter)
    Env.put_app_env(:map_controller_rows, rows)
    Env.put_app_env(:own_host_id, "test-host")
    MapTerrain.clear_cache()

    on_exit(fn -> MapTerrain.clear_cache() end)
    {:ok, counter: counter}
  end

  test "GET /api/v1/map/terrain returns terrain JSON shape and serves cached entries without ?refresh=1 bypass",
       %{counter: counter} do
    conn = get(api_conn(), "/api/v1/map/terrain")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)

    assert is_binary(body["generatedAt"])
    assert is_map(body["origins"])
    assert body["mapConfig"] == %{"quiet" => []}

    assert [%{"id" => "atlas", "total" => 5, "cities" => 1, "kind" => "project"}] =
             body["continents"]

    assert is_list(body["areas"])
    assert is_list(body["areaLinks"])
    assert is_list(body["domainLinks"])
    assert is_list(body["tree"])
    assert is_list(body["treeLinks"])

    assert [%{"id" => "atlas/n1", "continent" => "atlas", "origin" => "test-host"}] =
             body["cities"]

    assert Agent.get(counter, & &1) == 1

    # Second call (even with ?refresh=1) hits the ETS cache.
    conn2 = get(api_conn(), "/api/v1/map/terrain?refresh=1")
    assert conn2.status == 200
    assert Agent.get(counter, & &1) == 1
  end

  test "GET /api/v1/map/terrain compresses for a client that takes gzip and answers 304 to a known map" do
    plain = get(api_conn(), "/api/v1/map/terrain")
    assert Plug.Conn.get_resp_header(plain, "content-encoding") == []
    assert Plug.Conn.get_resp_header(plain, "x-shuttle-cache") == ["fresh"]
    assert [etag] = Plug.Conn.get_resp_header(plain, "etag")

    gzip =
      api_conn()
      |> Plug.Conn.put_req_header("accept-encoding", "br, gzip;q=0.8")
      |> get("/api/v1/map/terrain")

    assert Plug.Conn.get_resp_header(gzip, "content-encoding") == ["gzip"]
    assert :zlib.gunzip(gzip.resp_body) == plain.resp_body

    refused =
      api_conn()
      |> Plug.Conn.put_req_header("accept-encoding", "gzip;q=0")
      |> get("/api/v1/map/terrain")

    assert refused.resp_body == plain.resp_body

    known =
      api_conn()
      |> Plug.Conn.put_req_header("if-none-match", etag)
      |> get("/api/v1/map/terrain")

    assert known.status == 304
    assert known.resp_body == ""
  end

  test "GET /api/v1/map/steps leads from a place by this host's steps and a slow remote's", %{
    tmp_dir: dir
  } do
    alias Shuttle.Test.Ledgers

    path = Ledgers.ledger_setup!("SHUTTLE_VISITS_FILE", "shuttle_visits_ctrl")
    week = 604_800_000

    Ledgers.write_jsonl!(path, [
      %{"at" => week, "session" => "s", "note" => FiberUid.for("atlas/n2")},
      %{"at" => week + 1, "session" => "s", "ref" => "n1"},
      %{"at" => week + 2, "session" => "s", "ref" => "nowhere"}
    ])

    defmodule StepsClient do
      def get("http://far/api/v1/steps", headers, _timeout) do
        # Longer than a request waits for it: the first count is made without it.
        Process.sleep(200)
        {_, "gzip"} = List.keyfind(headers, "accept-encoding", 0)
        steps = [[FiberUid.for("atlas/n1"), FiberUid.for("atlas/n2"), 2]]
        body = Jason.encode!(%{host: "far", weeks: [%{week: 1, steps: steps}]})
        {:ok, 200, [{"content-encoding", "gzip"}], :zlib.gzip(body)}
      end
    end

    Env.start_scoped!(
      {Shuttle.RemoteTemporalRegistry,
       name: nil,
       remotes: [%Shuttle.Remote{name: "far", url: "http://far"}],
       client: StepsClient,
       store_dir: dir,
       wait_ms: 1},
      Shuttle.RemoteTemporalRegistry
    )

    ways = fn -> json_response(get(api_conn(), "/api/v1/map/steps?from=atlas/n1"), 200) end
    assert %{"to" => [["atlas/n2", 1, _, _, 1]]} = ways.()

    assert Shuttle.Test.PollerCase.wait_until(fn -> match?(%{"to" => [[_, 3 | _]]}, ways.()) end)
    assert %{"from" => "atlas/n1", "to" => [["atlas/n2", 3, worn, worn, 1]]} = ways.()
    assert json_response(get(api_conn(), "/api/v1/map/steps"), 400)

    own = json_response(get(api_conn(), "/api/v1/steps"), 200)
    assert [%{"week" => 1, "steps" => [[_, _, 1], [_, _, 1]]}] = own["weeks"]
  end

  test "GET /api/v1/map/findings gathers what notes leave open and lately concluded" do
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    try = %{
      "question" => "Why  so low?",
      "what" => "Look",
      "answered" => "no",
      "at" => "2026-12-01"
    }

    lines = %{
      "atlas/n2" => %{"tried" => [%{try | "what" => "Later", "at" => "2026-12-02"}]},
      "atlas/n3" => %{"tried" => [try], "outcome" => "It is\n  low.", "created_at" => now},
      "atlas/n4" => %{"asks" => ["why so LOW", "And then?", "Is it so?"], "outcome" => "Old."},
      "atlas/n5" => %{
        "asks" => ["and then"],
        "tried" => [%{try | "question" => "is it so", "answered" => "yes"}]
      },
      "atlas/n1" => %{"outcome" => "A thread's own.", "created_at" => now}
    }

    rows = for r <- Shuttle.Env.app(:map_controller_rows), do: Map.merge(r, lines[r["id"]] || %{})
    Env.put_app_env(:map_controller_rows, rows)

    body = Jason.decode!(get(api_conn(), "/api/v1/map/findings").resp_body)

    # An attempt that failed leaves its question open; one that answered closes it.
    assert body["questions"] == [
             %{"text" => "And then?", "asks" => ["atlas/n4", "atlas/n5"]},
             %{"text" => "why so LOW", "asks" => ["atlas/n4"]}
           ]

    assert [%{"note" => "atlas/n3", "says" => "It is low."}] = body["found"]
  end

  test "GET /api/v1/map/names gives a long name whole and cuts only what is no name" do
    long = String.duplicate("a name that says it all ", 6) |> String.trim()
    names = %{"atlas/n2" => long, "atlas/n3" => String.duplicate("do this then that ", 60)}

    rows =
      for r <- Shuttle.Env.app(:map_controller_rows),
          do: %{r | "name" => names[r["id"]] || r["name"]}

    Env.put_app_env(:map_controller_rows, rows)

    tree = Jason.decode!(get(api_conn(), "/api/v1/map/names").resp_body)["tree"]
    told = Map.new(tree, fn [_, slug, name | _] -> {slug, name} end)
    assert told["n2"] == long
    assert String.length(told["n3"]) == 300 and String.ends_with?(told["n3"], "…")
  end

  test "GET /api/v1/map/names returns the titles the terrain leaves out for a place or the whole map" do
    rows = fn path -> Jason.decode!(get(api_conn(), path).resp_body)["tree"] end

    assert [["Atlas", ""] | leaves] =
             "/api/v1/map/terrain" |> rows.() |> Enum.map(&Enum.slice(&1, 2, 2))

    assert Enum.uniq(leaves) == [["", ""]]

    for path <- ["/api/v1/map/names", "/api/v1/map/names?under=atlas"] do
      assert [[-1, "atlas", "Atlas", ""], [0, "n1", "Node 1", uid] | rest] = rows.(path)
      assert uid == FiberUid.for("atlas/n1")
      assert Enum.map(rest, &Enum.at(&1, 2)) == ["Node 2", "Node 3", "Node 4", "Node 5"]
    end

    one = get(api_conn(), "/api/v1/map/names?under=atlas/n3")
    assert one.status == 200
    assert %{"tree" => [[-1, "atlas/n3", "Node 3", _uid]]} = Jason.decode!(one.resp_body)
    assert [etag] = Plug.Conn.get_resp_header(one, "etag")

    known =
      api_conn()
      |> Plug.Conn.put_req_header("if-none-match", etag)
      |> get("/api/v1/map/names?under=atlas/n3")

    assert known.status == 304

    assert get(api_conn(), "/api/v1/map/names?under=atlas/nowhere").status == 404
  end

  test "GET /api/v1/map/citers returns citing fibers and 400 or 404 on invalid or unknown id" do
    bad = get(api_conn(), "/api/v1/map/citers")
    assert bad.status == 400

    missing = get(api_conn(), "/api/v1/map/citers?id=atlas/does-not-exist")
    assert missing.status == 404

    ok = get(api_conn(), "/api/v1/map/citers?id=atlas/n1")
    assert ok.status == 200
    payload = Jason.decode!(ok.resp_body)
    assert payload["id"] == "atlas/n1"
    assert payload["total"] == 4
    assert length(payload["citers"]) == 4

    assert Enum.map(payload["citers"], & &1["id"]) |> Enum.sort() == [
             "atlas/n2",
             "atlas/n3",
             "atlas/n4",
             "atlas/n5"
           ]
  end

  test "GET /api/v1/map/terrain returns 503 when every configured store fails" do
    Env.put_app_env(:map_controller_response, {"store unavailable", 1})

    conn = get(api_conn(), "/api/v1/map/terrain")
    assert conn.status == 503
    assert %{"error" => "map_terrain_failed", "reason" => reason} = Jason.decode!(conn.resp_body)
    assert reason =~ "store unavailable"
  end
end
