defmodule Shuttle.RemoteTemporalRegistryTest do
  # group: Shuttle.TailnetPeers keeps its peers in an ETS table named after the module, which Remotes.configured/0 reads when :remotes is unset
  @moduledoc """
  The cross-host temporal cache: four feeds per remote, fetched only when a
  composite asks, behind a freshness gate, with last-good data that survives
  both a failed fetch and a daemon restart.

  Driven against a scripted HTTP stub that records every URL it is asked for,
  so each test can say exactly which fetches a request caused.
  """
  use ExUnit.Case, async: true, group: :tailnet_peers

  alias Shuttle.Remote
  alias Shuttle.RemoteTemporalRegistry

  # Scripted per-URL transport. Responses are keyed by the URL's PATH ONLY, so a
  # test scripts "the activity feed" once rather than re-deriving the window's
  # query string. Every request is logged; a path can be given a delay.
  defmodule MockClient do
    @behaviour Shuttle.RemoteRegistry.Client
    use Agent

    def start_link(_ \\ []),
      do: Agent.start_link(fn -> %{bodies: %{}, delays: %{}, log: []} end, name: __MODULE__)

    def reset, do: Agent.update(__MODULE__, &%{&1 | bodies: %{}})
    def set(path, response), do: Agent.update(__MODULE__, &put_in(&1, [:bodies, path], response))
    def delay(path, ms), do: Agent.update(__MODULE__, &put_in(&1, [:delays, path], ms))

    @doc """
    Hold every fetch of `path` until the test releases it: the fetching process
    sends `{:fetch_held, fetcher}` to the caller and waits for `:release`.
    """
    def hold(path), do: delay(path, {:hold, self()})

    @doc "The URLs requested so far, oldest first."
    def log, do: Agent.get(__MODULE__, &Enum.reverse(&1.log))

    def calls(path), do: Enum.count(log(), &(URI.parse(&1).path == path))

    @impl true
    def get(url, _timeout_ms), do: scripted(url)

    # Honors If-None-Match against an etag derived from the scripted body, so a
    # test can assert the real 200-then-304 round trip.
    @impl true
    def get(url, req_headers, _timeout_ms) do
      case scripted(url) do
        {:ok, body} ->
          etag = ~s("#{Integer.to_string(:erlang.phash2(body), 16)}")
          inm = Enum.find_value(req_headers, fn {k, v} -> if k == "if-none-match", do: v end)

          if inm == etag,
            do: {:ok, 304, [{"etag", etag}], ""},
            else: {:ok, 200, [{"etag", etag}], body}

        {:error, reason} ->
          {:error, reason}
      end
    end

    defp scripted(url) do
      path = URI.parse(url).path

      {response, delay} =
        Agent.get_and_update(__MODULE__, fn state ->
          {{Map.get(state.bodies, path, {:error, :not_set}), Map.get(state.delays, path, 0)},
           %{state | log: [url | state.log]}}
        end)

      case delay do
        {:hold, test} ->
          send(test, {:fetch_held, self()})
          receive do: (:release -> :ok)

        ms ->
          Process.sleep(ms)
      end

      response
    end
  end

  setup context do
    start_supervised!(MockClient)

    dir = Path.join(System.tmp_dir!(), "shuttle-temporal-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(dir) end)

    script(context[:script] || :full)
    {:ok, dir: dir}
  end

  @record %{"fiber" => "work/paper", "host" => "candide", "at" => 1_770_000_000_000}
  @ledgered_commit %{
    "at" => 1_770_000_000_000,
    "kind" => "commit",
    "sha" => "79def80887a45cfdaea4e23a6e0444df808e908a",
    "subject" => "paper: a section",
    "repo" => "/home/me/paper",
    "files" => 1,
    "insertions" => 4,
    "deletions" => 0,
    "session" => "s0"
  }
  @sent_file %{
    "fullPath" => "/repo/frame.png",
    "basename" => "frame.png",
    "timestamp" => 1_770_000_000_000,
    "sessionId" => "s0",
    "uid" => "01KTS261GJMMRDRHS2QDMEFV3K"
  }

  @paths ~w(/api/v1/sessions /api/v1/commits /api/v1/sent-files/all)

  defp script(:full) do
    MockClient.set("/api/v1/sessions", {:ok, Jason.encode!(%{"records" => [@record]})})
    MockClient.set("/api/v1/commits", {:ok, Jason.encode!(%{"records" => [@ledgered_commit]})})
    MockClient.set("/api/v1/sent-files/all", {:ok, Jason.encode!(%{"files" => [@sent_file]})})
  end

  defp script(_), do: :ok

  defp candide, do: %Remote{name: "candide", url: "http://localhost:4001"}

  defp start_registry(dir, opts \\ []) do
    name = :"temporal_#{System.unique_integer([:positive])}"

    pid =
      start_supervised!(
        {RemoteTemporalRegistry,
         Keyword.merge(
           [name: name, remotes: [candide()], client: MockClient, store_dir: dir],
           opts
         )},
        id: name
      )

    {pid, name}
  end

  defp candide(name, feed), do: RemoteTemporalRegistry.entries(name, feed)["candide"]

  # A ceiling of ~30 s, reached only when the condition never holds: a passing
  # test returns as soon as it does, however loaded the machine.
  defp wait_until(fun, attempts \\ 3_000)
  defp wait_until(fun, 0), do: fun.()

  defp wait_until(fun, attempts) do
    if fun.() do
      true
    else
      Process.sleep(10)
      wait_until(fun, attempts - 1)
    end
  end

  # A clock the test owns: `clock` reads it, `advance.(ms)` moves it forward.
  # Staleness and the freshness gate are then decided by explicit time, not by
  # how long the scheduler took to run the test.
  defp fake_clock do
    agent = start_supervised!({Agent, fn -> DateTime.utc_now() end}, id: make_ref())
    clock = fn -> Agent.get(agent, & &1) end
    advance = fn ms -> Agent.update(agent, &DateTime.add(&1, ms, :millisecond)) end
    {clock, advance}
  end

  test "nonblocking board reads share an in-flight refresh and expose it after completion", %{
    dir: dir
  } do
    record = %{"id" => "brd-test", "timestamp" => 100}
    MockClient.set("/api/v1/board", {:ok, Jason.encode!(%{"records" => [record]})})
    MockClient.hold("/api/v1/board")
    {_pid, name} = start_registry(dir)
    assert %{items: []} = RemoteTemporalRegistry.entries_nowait(name, :board)["candide"]
    assert_receive {:fetch_held, fetcher}
    assert %{items: []} = RemoteTemporalRegistry.entries_nowait(name, :board)["candide"]
    assert MockClient.calls("/api/v1/board") == 1
    send(fetcher, :release)

    assert wait_until(fn ->
             match?(
               [%{"id" => "brd-test", "received_at" => at}] when is_integer(at),
               RemoteTemporalRegistry.entries_nowait(name, :board)["candide"].items
             )
           end)

    assert MockClient.calls("/api/v1/board") == 1
  end

  # A reader that holds the last version reads no entries, and reading them is what
  # asks the remote again: with a version that stood still past the gate, a quiet
  # board would stop hearing from its remotes.
  test "a feed's version moves when a fetch falls due", %{dir: dir} do
    {clock, advance} = fake_clock()
    {_pid, name} = start_registry(dir, freshness_ms: 50, clock: clock)
    version = fn -> RemoteTemporalRegistry.versions(name, :sessions)["candide"] end

    candide(name, :sessions)
    held = version.()
    assert version.() == held

    advance.(60)
    assert version.() != held
    assert MockClient.calls("/api/v1/sessions") == 1

    candide(name, :sessions)
    assert version.() == held
  end

  test "board feed fetches its retained window and persists last good records", %{dir: dir} do
    record = %{"id" => "brd-test", "type" => "board", "timestamp" => 100}
    MockClient.set("/api/v1/board", {:ok, Jason.encode!(%{"records" => [record]})})
    {pid, name} = start_registry(dir)

    assert %{items: [%{"id" => "brd-test", "received_at" => received_at}], stale: false} =
             candide(name, :board)

    assert is_integer(received_at)
    assert Enum.any?(MockClient.log(), &String.ends_with?(&1, "/api/v1/board?since_ms=0"))
    GenServer.stop(pid)
    MockClient.set("/api/v1/board", {:error, :offline})
    {_pid, restored} = start_registry(dir)

    assert %{items: [%{"id" => "brd-test", "received_at" => ^received_at}], last_error: :offline} =
             candide(restored, :board)
  end

  test "a board record keeps its first receive time when a later refresh changes its order", %{
    dir: dir
  } do
    first = %{"id" => "first", "timestamp" => 1}
    later = %{"id" => "later", "timestamp" => 2}
    MockClient.set("/api/v1/board", {:ok, Jason.encode!(%{"records" => [first, later]})})
    {_pid, name} = start_registry(dir)
    initial = candide(name, :board).items
    assert [%{"id" => "first", "received_at" => received_at}, %{"id" => "later"}] = initial

    stop_supervised!(name)
    MockClient.set("/api/v1/board", {:ok, Jason.encode!(%{"records" => [later, first]})})
    {_pid, restarted} = start_registry(dir)
    refreshed = candide(restarted, :board).items

    assert [%{"id" => "later"}, %{"id" => "first", "received_at" => ^received_at}] =
             refreshed
  end

  test "malformed board rows survive refreshes and cache restoration", %{dir: dir} do
    record = %{"id" => "good", "timestamp" => 100, "text" => "first"}
    rows = [nil, 42, "bad", record]
    MockClient.set("/api/v1/board", {:ok, Jason.encode!(%{"records" => rows})})
    {pid, name} = start_registry(dir)

    assert %{items: [nil, 42, "bad", %{"id" => "good", "received_at" => received_at}]} =
             candide(name, :board)

    assert is_integer(received_at)
    updated = %{record | "text" => "refreshed"}

    MockClient.set(
      "/api/v1/board",
      {:ok, Jason.encode!(%{"records" => [nil, 42, "bad", updated]})}
    )

    assert :ok = RemoteTemporalRegistry.refresh_now(name)

    assert %{items: [nil, 42, "bad", %{"text" => "refreshed", "received_at" => ^received_at}]} =
             candide(name, :board)

    GenServer.stop(pid)
    MockClient.set("/api/v1/board", {:error, :offline})
    {_pid, restored} = start_registry(dir)

    assert %{
             items: [nil, 42, "bad", %{"text" => "refreshed", "received_at" => ^received_at}],
             last_error: :offline
           } =
             candide(restored, :board)
  end

  describe "demand-driven fetching" do
    test "nothing is fetched until a composite asks", %{dir: dir} do
      {pid, _name} = start_registry(dir)
      # A round trip through the mailbox: had init scheduled anything, it would
      # have had its chance.
      :sys.get_state(pid)
      Process.sleep(50)

      assert MockClient.log() == []
    end

    test "asking for a feed fetches that feed, from every remote, and nothing else",
         %{dir: dir} do
      other = %Remote{name: "other-host", url: "http://localhost:4002"}
      {_pid, name} = start_registry(dir, remotes: [candide(), other])

      entries = RemoteTemporalRegistry.entries(name, :sessions)

      assert entries["candide"].items == [@record]
      assert entries["other-host"].items == [@record]
      refute entries["candide"].stale
      assert MockClient.calls("/api/v1/sessions") == 2
      for path <- @paths -- ["/api/v1/sessions"], do: assert(MockClient.calls(path) == 0)
    end

    test "each feed's list key is decoded into items", %{dir: dir} do
      {_pid, name} = start_registry(dir)

      assert candide(name, :sessions).items == [@record]
      assert candide(name, :commits).items == [@ledgered_commit]
      assert candide(name, :sent_files).items == [@sent_file]
    end

    test "within the freshness gate a request is answered from memory", %{dir: dir} do
      {_pid, name} = start_registry(dir)

      assert candide(name, :commits).items == [@ledgered_commit]
      assert candide(name, :commits).items == [@ledgered_commit]
      assert MockClient.calls("/api/v1/commits") == 1
    end

    test "past the gate the feed is refetched conditionally, and a 304 keeps the data",
         %{dir: dir} do
      {_pid, name} = start_registry(dir, freshness_ms: 0)

      first = candide(name, :commits)
      Process.sleep(5)
      second = candide(name, :commits)

      assert MockClient.calls("/api/v1/commits") == 2
      assert second.items == [@ledgered_commit]
      assert second.etag == first.etag
      assert DateTime.compare(second.last_polled_at, first.last_polled_at) == :gt
    end

    # Catches: a hub fetching a remote's whole session ledger again for each line
    # added to it, and a windowed fetch losing what is older than its window.
    test "sessions are fetched whole once a day, and in between from a day before that",
         %{dir: dir} do
      {clock, advance} = fake_clock()
      minute = 60_000
      day = 24 * 60 * minute
      start = DateTime.to_unix(clock.(), :millisecond)
      row = fn fiber, at -> %{"fiber" => fiber, "at" => at} end
      old = row.("old", start - 30 * day)
      recent = row.("recent", start - minute)
      added = row.("added", start + minute)

      sinces = fn path ->
        for url <- MockClient.log(), %{path: ^path, query: query} <- [URI.parse(url)] do
          %{"since_ms" => since} = URI.decode_query(query)
          String.to_integer(since)
        end
      end

      serve = &MockClient.set("/api/v1/sessions", {:ok, Jason.encode!(%{"records" => &1})})
      {_pid, name} = start_registry(dir, freshness_ms: minute, clock: clock)
      serve.([old, recent])
      assert candide(name, :sessions).items == [old, recent]

      # The owner answers the window alone; the older line is still held.
      advance.(2 * minute)
      serve.([recent, added])
      first = candide(name, :sessions)
      assert first.items == [old, recent, added]

      # A restart keeps the bound, so the etag still answers for it.
      stop_supervised!(name)
      {_pid, name} = start_registry(dir, freshness_ms: minute, clock: clock)
      assert %{items: [^old, ^recent, ^added], last_error: nil} = candide(name, :sessions)
      assert sinces.("/api/v1/sessions") == [0, start - day, start - day]

      # The next whole fetch drops what the owner no longer holds.
      advance.(day)
      serve.([recent, added, row.("next", start + day)])
      assert candide(name, :sessions).items == [recent, added, row.("next", start + day)]
      assert List.last(sinces.("/api/v1/sessions")) == 0

      # An amended commit is added under its old date, so commits stay whole.
      for _ <- 1..2 do
        candide(name, :commits)
        advance.(2 * minute)
      end

      assert sinces.("/api/v1/commits") == [0, 0]
    end

    test "concurrent requests for one feed share one in-flight fetch", %{dir: dir} do
      MockClient.delay("/api/v1/sessions", 200)
      {_pid, name} = start_registry(dir)

      views =
        1..4
        |> Enum.map(fn _ -> Task.async(fn -> candide(name, :sessions) end) end)
        |> Enum.map(&Task.await(&1, 30_000))

      assert Enum.all?(views, &(&1.items == [@record]))
      assert MockClient.calls("/api/v1/sessions") == 1
    end

    # The bounded wait is the subject. The fetch is held until the request has
    # returned, so the request can only have come back through its own wait;
    # the elapsed bound (under the 5 s default wait) is wall-clock, hence the
    # tag, with a margin no plausible load reaches.
    @tag :timing
    test "a request waits a bounded time, then serves what is held; the fetch lands later",
         %{dir: dir} do
      MockClient.hold("/api/v1/sessions")
      {_pid, name} = start_registry(dir, wait_ms: 30)

      {elapsed_us, early} = :timer.tc(fn -> candide(name, :sessions) end)

      assert elapsed_us < 2_500_000
      assert early.items == []
      assert early.stale

      assert_receive {:fetch_held, fetcher}
      send(fetcher, :release)

      # Still inside the gate, so no second fetch: the late result is served.
      assert wait_until(fn -> candide(name, :sessions).items == [@record] end)
      refute candide(name, :sessions).stale
      assert MockClient.calls("/api/v1/sessions") == 1
    end
  end

  describe "failure semantics" do
    test "a failing fetch keeps last-good data and records the error", %{dir: dir} do
      {clock, advance} = fake_clock()
      {_pid, name} = start_registry(dir, freshness_ms: 50, clock: clock)
      assert candide(name, :sessions).items == [@record]

      MockClient.reset()
      advance.(60)
      view = candide(name, :sessions)
      assert MockClient.calls("/api/v1/sessions") == 2

      assert view.items == [@record]
      assert view.last_error == :not_set
      # The last success is moments old: an error alone does not make it stale.
      refute view.stale
    end

    test "feeds fail independently", %{dir: dir} do
      MockClient.set("/api/v1/commits", {:error, :timeout})
      {_pid, name} = start_registry(dir)

      assert %{items: [@record], last_error: nil, stale: false} = candide(name, :sessions)
      assert %{items: [], last_error: :timeout, stale: true} = candide(name, :commits)
    end

    test "a feed that has never succeeded is stale", %{dir: dir} do
      MockClient.reset()
      {_pid, name} = start_registry(dir)

      view = candide(name, :sessions)
      assert view.last_polled_at == nil
      assert view.stale
    end

    test "stale means no success within ten freshness gates", %{dir: dir} do
      {clock, advance} = fake_clock()
      {_pid, name} = start_registry(dir, freshness_ms: 10, clock: clock)
      refute candide(name, :sessions).stale

      MockClient.reset()
      advance.(150)

      view = candide(name, :sessions)
      assert view.stale
      assert view.items == [@record]
      assert view.last_error == :not_set
    end

    test "an unreachable remote retries at most once per gate", %{dir: dir} do
      MockClient.reset()
      {_pid, name} = start_registry(dir)

      for _ <- 1..3, do: candide(name, :sessions)
      assert MockClient.calls("/api/v1/sessions") == 1
    end

    # The wait is far beyond the read timeout, so a request that waited on the
    # held retry could not come back at all.
    test "a remote whose last attempt failed is retried but not waited for", %{dir: dir} do
      {clock, advance} = fake_clock()
      MockClient.reset()
      {_pid, name} = start_registry(dir, freshness_ms: 50, wait_ms: 600_000, clock: clock)
      assert candide(name, :sessions).last_error == :not_set

      script(:full)
      MockClient.hold("/api/v1/sessions")
      advance.(60)

      assert %{items: [], last_error: :not_set} = candide(name, :sessions)
      assert_receive {:fetch_held, fetcher}
      send(fetcher, :release)

      assert wait_until(fn -> candide(name, :sessions).items == [@record] end)
      assert MockClient.calls("/api/v1/sessions") == 2
    end

    test "an envelope without the list key is zero items, not a failure", %{dir: dir} do
      MockClient.set("/api/v1/sessions", {:ok, Jason.encode!(%{"error" => "nope"})})
      {_pid, name} = start_registry(dir)

      assert %{items: [], last_error: nil} = candide(name, :sessions)
    end

    test "no remotes configured is an empty map, not a crash", %{dir: dir} do
      {_pid, name} = start_registry(dir, remotes: [])
      assert RemoteTemporalRegistry.entries(name, :sessions) == %{}
      assert MockClient.log() == []
    end
  end

  describe "refresh_now/1" do
    test "fetches every feed inline, ignoring the gate", %{dir: dir} do
      {_pid, name} = start_registry(dir)
      :ok = RemoteTemporalRegistry.refresh_now(name)
      :ok = RemoteTemporalRegistry.refresh_now(name)

      for path <- @paths, do: assert(MockClient.calls(path) == 2)
      # And primes the gate: a request right after is served from memory.
      assert candide(name, :sessions).items == [@record]
      assert MockClient.calls("/api/v1/sessions") == 2
    end
  end

  describe "disk persistence" do
    test "a restarted registry serves the last-good cache for an unreachable remote",
         %{dir: dir} do
      {_pid, name} = start_registry(dir)
      :ok = RemoteTemporalRegistry.refresh_now(name)
      polled_at = candide(name, :sessions).last_polled_at
      stop_supervised!(name)

      # The remote is gone entirely; the fresh registry has only the disk.
      MockClient.reset()
      {_pid, restarted} = start_registry(dir)

      view = candide(restarted, :sessions)
      assert view.items == [@record]
      assert view.last_error == :not_set
      # Freshness is INHERITED, not reset: the entry reads "last seen at T",
      # where T is when the data was actually fetched.
      assert DateTime.compare(view.last_polled_at, polled_at) == :eq
      assert candide(restarted, :commits).items == [@ledgered_commit]
    end

    test "a cache last polled long ago restores as stale", %{dir: dir} do
      {_pid, name} = start_registry(dir)
      :ok = RemoteTemporalRegistry.refresh_now(name)
      stop_supervised!(name)

      path = Path.join([dir, "sessions", "candide.json"])
      cached = path |> File.read!() |> Jason.decode!()
      long_ago = DateTime.utc_now() |> DateTime.add(-3_600, :second) |> DateTime.to_iso8601()
      File.write!(path, Jason.encode!(%{cached | "last_polled_at" => long_ago}))

      MockClient.reset()
      {_pid, restarted} = start_registry(dir)

      view = candide(restarted, :sessions)
      assert view.items == [@record]
      assert view.stale
    end

    test "a restored etag makes the first fetch after boot a 304", %{dir: dir} do
      {_pid, name} = start_registry(dir)
      assert candide(name, :sessions).items == [@record]
      stop_supervised!(name)

      {_pid, restarted} = start_registry(dir)
      view = candide(restarted, :sessions)

      assert MockClient.calls("/api/v1/sessions") == 2
      assert view.items == [@record]
      refute view.stale
    end

    test "each feed is one JSON object per remote, under the feed's directory", %{dir: dir} do
      {_pid, name} = start_registry(dir)
      :ok = RemoteTemporalRegistry.refresh_now(name)

      decoded = Path.join([dir, "sessions", "candide.json"]) |> File.read!() |> Jason.decode!()
      assert decoded["items"] == [@record]
      assert is_binary(decoded["etag"])
      # Fleet config is authoritative at boot and is deliberately not persisted.
      refute Map.has_key?(decoded, "remote")

      for feed <- ~w(sessions commits sent_files),
          do: assert(File.exists?(Path.join([dir, feed, "candide.json"])))
    end

    # A discovered peer always joins after boot. Were its files read only at
    # boot, its history would be gone until every feed had been fetched again.
    test "a remote that joins after boot shows its remembered history", %{dir: dir} do
      {_pid, before} = start_registry(dir)
      :ok = RemoteTemporalRegistry.refresh_now(before)
      polled_at = candide(before, :sessions).last_polled_at
      stop_supervised!(before)
      MockClient.reset()

      path = Path.join(dir, "remotes.json")
      Shuttle.Test.Env.put_env("SHUTTLE_REMOTES_FILE", path)
      Shuttle.Test.Env.delete_app_env(:remotes)
      File.write!(path, ~s({"version": 1, "remotes": []}))

      pid =
        start_supervised!(
          {RemoteTemporalRegistry, name: :temporal_late, client: MockClient, store_dir: dir}
        )

      assert RemoteTemporalRegistry.entries(pid, :sessions) == %{}

      # Through the daemon's own document writer, which drops its cached copy.
      Shuttle.RuntimeDocuments.change(path, fn ->
        File.write!(path, ~s({"version": 1, "remotes": [{"name": "candide", "port": 4001}]}))
      end)

      view = candide(pid, :sessions)
      assert view.items == [@record]
      assert view.last_error == :not_set
      assert view.last_polled_at == polled_at
    end

    test "a corrupt cache file degrades to an empty feed", %{dir: dir} do
      File.mkdir_p!(Path.join(dir, "sessions"))
      File.write!(Path.join([dir, "sessions", "candide.json"]), "{not json")

      MockClient.reset()
      {_pid, name} = start_registry(dir)

      view = candide(name, :sessions)
      assert view.items == []
      assert view.stale
    end
  end
end
