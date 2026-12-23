defmodule ShuttleWeb.SearchControllerTest do
  @moduledoc """
  `GET /api/v1/search` — the board's body search.

  felt is shelled through the `:felt_runner` seam, so these assertions never
  depend on what happens to be in the real loom (or on felt being on PATH).
  """

  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Plug.Conn
  import Phoenix.ConnTest

  @endpoint ShuttleWeb.Endpoint

  defmodule MockRunner do
    @behaviour Shuttle.Runner

    @rows [
      %{
        "id" => "ai-futures/felt/kanban-search",
        "uid" => "01J0",
        "name" => "kanban search bar",
        "status" => "closed",
        "created_at" => "2026-01-01T00:00:00Z",
        "closed_at" => "2026-02-01T00:00:00Z",
        "tempered" => true,
        "outcome" => "shipped",
        "body" => "the search input lives on the right of the title row"
      },
      %{
        "id" => "ai-futures/felt/rails",
        "uid" => "01J1",
        "name" => "day rails",
        "status" => "open",
        "created_at" => "2026-03-01T00:00:00Z",
        "closed_at" => nil,
        "outcome" => "",
        "body" => "a rail opens at 6am. The search never sees this word twice."
      }
    ]

    @impl true
    def cmd("felt", args, _opts) do
      cond do
        "--body" in args and "boom" in args -> {"felt: exploded", 1}
        "--body" in args -> {Jason.encode!(@rows), 0}
        true -> {"[]", 0}
      end
    end
  end

  setup do
    Shuttle.Test.Env.put_app_env(:felt_runner, MockRunner)

    # configured_stores/0 falls through to SHUTTLE_STORES / the persisted
    # ~/.config/shuttle/stores.json registry — on a dev machine that registry is
    # rarely empty, so this suite silently rode ambient config and only CI (a
    # fresh runner with neither) exposed it. One store is enough: MockRunner
    # answers every `felt` invocation regardless of which store it names.
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", "/tmp/shuttle-search-controller-test-store")

    :ok
  end

  test "a blank query answers empty without shelling felt" do
    conn = get(api_conn(), "/api/v1/search?q=%20%20")
    assert conn.status == 200
    assert Jason.decode!(conn.resp_body) == %{"query" => "", "results" => [], "errors" => []}
  end

  defmodule HeldRunner do
    def cmd("felt", args, opts) do
      test = Shuttle.Env.app(:search_test_pid)
      send(test, {:felt, self()})
      receive do: (:release -> MockRunner.cmd("felt", args, opts))
    end
  end

  # Catches: two boards searching for the same words each walking every store.
  test "identical searches at once run felt once" do
    Shuttle.Test.Env.put_app_env(:search_test_pid, self())
    Shuttle.Test.Env.put_app_env(:felt_runner, HeldRunner)
    search = fn limit -> get(api_conn(), "/api/v1/search?q=search&limit=#{limit}") end

    first = Task.async(fn -> search.(25) end)
    assert_receive {:felt, held}, 5_000
    second = Task.async(fn -> search.(1) end)

    key =
      Shuttle.Env.scope_key({:search, "/tmp/shuttle-search-controller-test-store", "search"})

    Shuttle.Test.PollerCase.wait_until(fn ->
      match?(%{^key => {_, [_, _]}}, :sys.get_state(Shuttle.SingleFlight).flights)
    end)

    send(held, :release)
    hits = &(Task.await(&1, 30_000) |> json_response(200) |> Map.fetch!("results") |> length())
    assert {hits.(first), hits.(second)} == {2, 1}
    refute_received {:felt, _}
  end

  defmodule NoteRunner do
    def cmd("felt", _args, _opts), do: {Jason.encode!([Shuttle.Env.app(:search_test_note)]), 0}
  end

  # Catches: the board's own matches and the daemon's ranked on two scales. The
  # board's suite runs the same cases.
  test "ranks a hit as the board does" do
    Shuttle.Test.Env.put_app_env(:felt_runner, NoteRunner)

    %{"cases" => [_ | _] = cases} =
      "../../fixtures/search/cases.json"
      |> Path.expand(__DIR__)
      |> File.read!()
      |> Jason.decode!()

    for %{"query" => query, "note" => note, "where" => where, "rank" => rank} <- cases do
      Shuttle.Test.Env.put_app_env(:search_test_note, note)
      body = json_response(get(api_conn(), "/api/v1/search", %{"q" => query}), 200)
      assert [%{"where" => ^where, "rank" => ^rank}] = body["results"], "searching for #{query}"
    end
  end

  test "matches on name, id, outcome and body, and says which" do
    conn = get(api_conn(), "/api/v1/search?q=search")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["query"] == "search"

    by_id = Map.new(body["results"], &{&1["id"], &1})
    hit = by_id["ai-futures/felt/kanban-search"]
    assert "name" in hit["where"]
    assert "id" in hit["where"]
    assert "body" in hit["where"]
    # The closed/tempered record is in scope — body search covers the whole record.
    assert hit["status"] == "closed"
    assert hit["tempered"] == true

    other = by_id["ai-futures/felt/rails"]
    assert other["where"] == ["body"]
    assert other["excerpt"] =~ "search never sees"
    # The body itself never crosses the wire; only the excerpt does.
    refute Map.has_key?(other, "body")
  end

  test "a name match outranks a body-only match" do
    conn = get(api_conn(), "/api/v1/search?q=search")
    [first | _] = Jason.decode!(conn.resp_body)["results"]
    assert first["id"] == "ai-futures/felt/kanban-search"
  end

  test "limit caps the result list" do
    conn = get(api_conn(), "/api/v1/search?q=search&limit=1")
    assert length(Jason.decode!(conn.resp_body)["results"]) == 1
  end

  test "a failing store is reported without failing the request" do
    conn = get(api_conn(), "/api/v1/search?q=boom")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["results"] == []
    assert [%{"error" => "felt: exploded"} | _] = body["errors"]
  end

  @tag :tmp_dir
  test "a query that opens with a dash is not read as a flag", %{tmp_dir: store} do
    # The real felt, whose flag parser is the one that would refuse it.
    Shuttle.Test.Env.delete_app_env(:felt_runner)
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
    dir = Path.join([store, ".felt", "flags"])
    File.mkdir_p!(dir)

    File.write!(Path.join(dir, "flags.md"), """
    ---
    name: Flags
    status: open
    shuttle:
      kind: oneshot
    ---
    Pass --dry-run first.
    """)

    body = Jason.decode!(get(api_conn(), "/api/v1/search?q=--dry-run").resp_body)
    assert %{"errors" => [], "results" => [%{"name" => "Flags"}]} = body
  end
end
