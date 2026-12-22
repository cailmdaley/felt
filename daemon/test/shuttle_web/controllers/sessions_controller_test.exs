defmodule ShuttleWeb.SessionsControllerTest do
  @moduledoc """
  Wiring for `GET /api/v1/sessions` — the session ledger as join rung 0.

  `Shuttle.SessionLedgerTest` covers the reader; this covers the envelope, the
  `since_ms` bound, and the degradations.
  """
  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Plug.Conn
  import Phoenix.ConnTest
  import Shuttle.Test.Ledgers

  @endpoint ShuttleWeb.Endpoint

  setup do
    {:ok, path: ledger_setup!("SHUTTLE_SESSIONS_FILE", "shuttle_sessions_ctrl")}
  end

  defp record(overrides) do
    Map.merge(
      %{
        "fiber" => "work/paper/edits",
        "uid" => "01KTS261GJMMRDRHS2QDMEFV3K",
        "session" => "0883ade1-08e0-4457-94c6-7ac12137eb0f",
        "harness" => "claude-code",
        "host" => "dapmcw68",
        "tmux" => "edits-01KTS261GJMMRDRHS2QDMEFV3K-shuttle",
        "at" => 1_786_203_000_000,
        "kind" => "dispatch"
      },
      overrides
    )
  end

  test "200 with the host stamp and every record, oldest first", %{path: path} do
    write_jsonl!(path, [
      record(%{"fiber" => "second", "at" => 200}),
      record(%{"fiber" => "first", "at" => 100, "kind" => "claim"})
    ])

    conn = get(api_conn(), "/api/v1/sessions")
    assert conn.status == 200

    body = json_response(conn, 200)
    assert body["host"] == Shuttle.Poller.own_host_id()
    assert Enum.map(body["records"], & &1["fiber"]) == ["first", "second"]

    # The wire record is served verbatim — every key the writer wrote.
    assert %{
             "fiber" => "first",
             "uid" => "01KTS261GJMMRDRHS2QDMEFV3K",
             "session" => "0883ade1-08e0-4457-94c6-7ac12137eb0f",
             "harness" => "claude-code",
             "host" => "dapmcw68",
             "tmux" => "edits-01KTS261GJMMRDRHS2QDMEFV3K-shuttle",
             "at" => 100,
             "kind" => "claim"
           } = hd(body["records"])
  end

  test "since_ms filters, inclusively", %{path: path} do
    write_jsonl!(path, [
      record(%{"fiber" => "old", "at" => 100}),
      record(%{"fiber" => "edge", "at" => 200}),
      record(%{"fiber" => "new", "at" => 300})
    ])

    conn = get(api_conn(), "/api/v1/sessions?since_ms=200")

    assert Enum.map(json_response(conn, 200)["records"], & &1["fiber"]) == ["edge", "new"]
  end

  test "uid narrows the ledger to one fiber's pairings, here and on the composite", %{path: path} do
    other = "01KTS261GJMMRDRHS2QDMEFV3Z"

    write_jsonl!(path, [
      record(%{"fiber" => "mine", "at" => 100}),
      # Naming the uid elsewhere in the line is not being paired with it.
      record(%{"fiber" => "mine", "at" => 150, "tmux" => "moved-#{other}-shuttle"}),
      record(%{"fiber" => "theirs", "at" => 200, "uid" => other})
    ])

    for route <- ["/api/v1/sessions", "/api/v1/sessions/composite"] do
      conn = get(api_conn(), "#{route}?uid=#{other}")
      assert Enum.map(json_response(conn, 200)["records"], & &1["fiber"]) == ["theirs"]
    end

    conn = get(api_conn(), "/api/v1/sessions?uid=")
    assert length(json_response(conn, 200)["records"]) == 3
  end

  # A remote that never answers, standing for one slow behind a relay.
  defmodule SilentRemote do
    @behaviour Shuttle.RemoteRegistry.Client
    @impl true
    def get(_url, _timeout_ms), do: Process.sleep(:infinity)
    @impl true
    def get(_url, _headers, _timeout_ms), do: Process.sleep(:infinity)
    @impl true
    def post(_url, _body, _type, _timeout_ms), do: {:error, :unused}
    @impl true
    def get_file(_url, _timeout_ms), do: {:error, :unused}
  end

  test "wait=0 answers from what the registry holds without waiting on a slow remote",
       %{path: path} do
    write_jsonl!(path, [record(%{"fiber" => "here", "at" => 100})])

    registry =
      start_supervised!(
        {Shuttle.RemoteTemporalRegistry,
         name: nil,
         remotes: [%Shuttle.Remote{name: "slow", url: "http://slow"}],
         client: SilentRemote,
         wait_ms: 60_000,
         store_dir:
           Path.join(System.tmp_dir!(), "sessions_ctrl_#{System.unique_integer([:positive])}")}
      )

    Shuttle.Test.Env.put_server(Shuttle.RemoteTemporalRegistry, registry)

    {elapsed_us, conn} =
      :timer.tc(fn -> get(api_conn(), "/api/v1/sessions/composite?wait=0") end)

    assert Enum.map(json_response(conn, 200)["records"], & &1["fiber"]) == ["here"]
    assert elapsed_us < 5_000_000
  end

  test "200 with an empty list when this host has no ledger yet" do
    conn = get(api_conn(), "/api/v1/sessions?since_ms=0")
    assert json_response(conn, 200)["records"] == []
  end

  test "malformed lines are skipped rather than 500ing the endpoint", %{path: path} do
    File.write!(
      path,
      "{ not json\n\n" <> Jason.encode!(record(%{"fiber" => "survivor", "at" => 10})) <> "\n"
    )

    conn = get(api_conn(), "/api/v1/sessions")
    assert conn.status == 200
    assert Enum.map(json_response(conn, 200)["records"], & &1["fiber"]) == ["survivor"]
  end

  test "400 when since_ms is present but not an integer" do
    for query <- ["?since_ms=abc", "?since_ms=1e9", "?since_ms=100x", "?since_ms="] do
      conn = get(api_conn(), "/api/v1/sessions" <> query)
      assert conn.status == 400, "expected 400 for #{inspect(query)}"
      assert %{"error" => error} = json_response(conn, 400)
      assert error =~ "since_ms"
    end
  end
end
