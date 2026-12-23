defmodule Shuttle.RemoteFiberRegistryTest do
  # group: Shuttle.TailnetPeers keeps its peers in an ETS table named after the module, which Remotes.configured/0 reads when :remotes is unset
  use ExUnit.Case, async: true, group: :tailnet_peers

  alias Shuttle.Remote
  alias Shuttle.RemoteFiberRegistry

  # Deterministic HTTP stub: tests script per-URL responses so we can drive the
  # happy path, transient failure, and malformed-body paths without a real
  # endpoint. Mirrors the MockClient in remote_registry_test.exs and implements
  # the same Shuttle.RemoteRegistry.Client behaviour the registry consumes.
  defmodule MockClient do
    @behaviour Shuttle.RemoteRegistry.Client
    use Agent

    def start_link(_ \\ []), do: Agent.start_link(fn -> %{} end, name: __MODULE__)
    def reset, do: Agent.update(__MODULE__, fn _ -> %{} end)
    def set(url, response), do: Agent.update(__MODULE__, &Map.put(&1, url, response))
    def calls(url), do: Agent.get(__MODULE__, &Map.get(&1, {:calls, url}, 0))

    @impl true
    def get(url, _timeout_ms) do
      Agent.get_and_update(__MODULE__, fn state ->
        {Map.get(state, url, {:error, :not_set}), Map.update(state, {:calls, url}, 1, &(&1 + 1))}
      end)
    end

    # Conditional-fetch transport. Derives a content etag from the scripted
    # response body and honors If-None-Match: a matching etag returns 304 (empty
    # body); otherwise a 200 with the body and an `etag` header. Errors pass
    # through unchanged. This lets tests exercise the real 200/304 round-trip.
    @impl true
    def get(url, req_headers, _timeout_ms) do
      response =
        Agent.get_and_update(__MODULE__, fn state ->
          {Map.get(state, url, {:error, :not_set}),
           Map.update(state, {:calls, url}, 1, &(&1 + 1))}
        end)

      case response do
        {:ok, body} ->
          etag = etag_for(body)
          inm = header(req_headers, "if-none-match")
          # Mirror the server: the cache block rides `x-shuttle-cache` on both
          # 200 and 304 (a 304 has no body to carry it).
          resp_headers = [{"etag", etag} | cache_header(body)]

          if inm == etag,
            do: {:ok, 304, resp_headers, ""},
            else: {:ok, 200, resp_headers, body}

        {:error, reason} ->
          {:error, reason}

        {:blocked, test_pid, tag, body} ->
          send(test_pid, {:fetch_started, tag, self()})

          receive do
            {:release, ^tag} -> {:ok, 200, [{"etag", etag_for(body)}], body}
          end
      end
    end

    # Mirror the server: the etag is over the FIBERS only, not the cache block —
    # so a cache-only change (e.g. refreshed_at advancing) still 304s and the new
    # cache rides the header.
    defp etag_for(body) do
      fibers =
        case Jason.decode(body) do
          {:ok, %{"fibers" => f}} -> f
          _ -> body
        end

      ~s("#{Integer.to_string(:erlang.phash2(fibers), 16)}")
    end

    defp cache_header(body) do
      case Jason.decode(body) do
        {:ok, %{"cache" => cache}} -> [{"x-shuttle-cache", Jason.encode!(cache)}]
        _ -> []
      end
    end

    defp header(headers, key) do
      Enum.find_value(headers, fn {k, v} -> if String.downcase(k) == key, do: v end)
    end
  end

  setup do
    start_supervised!(MockClient)
    MockClient.reset()

    # Every registry gets its own on-disk store: the default would be the real
    # `~/.shuttle/remote-fibers`, and a suite must not write there — nor read a
    # developer's live cache into a test's feeds.
    dir = Path.join(System.tmp_dir!(), "rfr-store-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(dir) end)

    {:ok, dir: dir}
  end

  defp candide(opts \\ []) do
    %Remote{
      name: "candide",
      url: "http://localhost:4001",
      poll_interval_ms: Keyword.get(opts, :poll_interval_ms, 50),
      request_timeout_ms: Keyword.get(opts, :request_timeout_ms, 100),
      stale_multiplier: Keyword.get(opts, :stale_multiplier, 2)
    }
  end

  defp feed_body(fibers), do: Jason.encode!(%{"host" => "candide", "fibers" => fibers})

  # Poll feeds until the named origin has fibers (or give up). The stub returns
  # instantly, so a populated feed arrives within a few ticks; this just avoids
  # racing the async Task without a fixed sleep.
  # A ceiling of ~30 s, reached only when the condition never holds: a passing
  # test returns as soon as it does, however loaded the machine.
  defp wait_for_feed(pid, name, attempts \\ 6_000) do
    entry = Map.get(RemoteFiberRegistry.feeds(pid), name, %{fibers: []})

    cond do
      entry[:fibers] not in [nil, []] ->
        entry

      attempts <= 0 ->
        flunk("feed for #{name} never populated")

      true ->
        Process.sleep(5)
        wait_for_feed(pid, name, attempts - 1)
    end
  end

  # About 30 s, reached only when the condition never holds.
  defp wait_until(fun, attempts \\ 3_000)
  defp wait_until(_fun, 0), do: flunk("condition did not become true")

  defp wait_until(fun, attempts) do
    if fun.() do
      :ok
    else
      Process.sleep(10)
      wait_until(fun, attempts - 1)
    end
  end

  defp tick_registry(pid) do
    send(pid, {:tick, make_ref()})
    :sys.get_state(pid)
  end

  defp wait_for_successful_feed(pid, name) do
    wait_until(fn ->
      case RemoteFiberRegistry.cached_feeds(pid) do
        %{^name => %{last_polled_at: %DateTime{}, stale: false}} -> true
        _ -> false
      end
    end)
  end

  # A clock the test owns: `clock` reads it, `advance.(ms)` moves it forward.
  defp fake_clock do
    agent = start_supervised!({Agent, fn -> DateTime.utc_now() end}, id: make_ref())
    clock = fn -> Agent.get(agent, & &1) end
    advance = fn ms -> Agent.update(agent, &DateTime.add(&1, ms, :millisecond)) end
    {clock, advance}
  end

  defp sample_fiber(id) do
    %{
      "felt_store" => "/loom",
      "path" => "#{id}/#{id}.md",
      "fiber" => %{"id" => id, "name" => id, "status" => "active"},
      "runtime" => %{"tmux_session" => "shuttle-#{id}"}
    }
  end

  describe "Remote.fibers_url/1" do
    test "appends the owner-only fibers query" do
      assert Remote.fibers_url(candide()) == "http://localhost:4001/api/v1/fibers?shuttle=true"
    end

    test "trims a trailing slash on the base url" do
      remote = %Remote{name: "x", url: "http://localhost:4001/"}
      assert Remote.fibers_url(remote) == "http://localhost:4001/api/v1/fibers?shuttle=true"
    end
  end

  describe "feeds/0 with no registry running" do
    test "returns an empty map for graceful degradation" do
      assert RemoteFiberRegistry.feeds(:rfr_absent_name) == %{}
    end
  end

  describe "fetch + cache" do
    test "caches a successful feed and exposes its fibers, fresh", %{dir: dir} do
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_happy,
           remotes: [candide(poll_interval_ms: 60_000)],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)
      feeds = RemoteFiberRegistry.feeds(pid)

      assert %{"candide" => entry} = feeds
      assert entry.stale == false
      assert entry.last_error == nil

      assert [%{"fiber" => %{"id" => "foo"}, "runtime" => %{"tmux_session" => "shuttle-foo"}}] =
               entry.fibers
    end

    test "refresh updates a single remote feed immediately", %{dir: dir} do
      url = Remote.fibers_url(candide())
      MockClient.set(url, {:ok, feed_body([sample_fiber("before")])})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_single_refresh,
           remotes: [candide(poll_interval_ms: 60_000)],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{fibers: [%{"fiber" => %{"id" => "before"}}]}} =
               RemoteFiberRegistry.feeds(pid)

      MockClient.set(url, {:ok, feed_body([sample_fiber("after")])})

      assert :ok = RemoteFiberRegistry.refresh(pid, "candide")

      assert %{"candide" => %{stale: false, fibers: [%{"fiber" => %{"id" => "after"}}]}} =
               RemoteFiberRegistry.feeds(pid)
    end

    for refresh <- [:single, :all] do
      @refresh refresh
      test "#{refresh} forced refresh revokes an older background observation", %{dir: dir} do
        url = Remote.fibers_url(candide())
        MockClient.set(url, {:blocked, self(), :old, feed_body([sample_fiber("old")])})

        registry =
          start_supervised!(
            {RemoteFiberRegistry,
             name: nil,
             remotes: [candide(poll_interval_ms: 60_000)],
             client: MockClient,
             auto_poll: false,
             tick_interval_ms: 60_000,
             store_dir: dir}
          )

        send(registry, {:tick, make_ref()})
        assert_receive {:fetch_started, :old, old_task}
        old_monitor = Process.monitor(old_task)
        MockClient.set(url, {:blocked, self(), :new, feed_body([sample_fiber("new")])})

        refresh =
          Task.async(fn ->
            case @refresh do
              :single -> RemoteFiberRegistry.refresh(registry, "candide")
              :all -> RemoteFiberRegistry.refresh_now(registry)
            end
          end)

        assert_receive {:fetch_started, :new, new_task}
        send(old_task, {:release, :old})
        assert_receive {:DOWN, ^old_monitor, :process, ^old_task, :normal}
        send(new_task, {:release, :new})
        assert Task.await(refresh, 30_000) == :ok

        assert %{"candide" => %{fibers: [%{"fiber" => %{"id" => "new"}}]}} =
                 RemoteFiberRegistry.feeds(registry)

        assert %{"fibers" => [%{"fiber" => %{"id" => "new"}}]} =
                 Jason.decode!(File.read!(Path.join(dir, "candide.json")))
      end
    end

    test "a refresh waiting on a slow remote holds up no reader and no other refresh", %{
      dir: dir
    } do
      # The fetch used to run inside the registry, so one slow owner stalled
      # every board read and the Poller for up to its whole 20 s timeout.
      slow = candide(poll_interval_ms: 60_000)
      quick = %{slow | name: "quick", url: "http://localhost:4002"}
      MockClient.set(Remote.fibers_url(slow), {:ok, feed_body([sample_fiber("held")])})
      MockClient.set(Remote.fibers_url(quick), {:ok, feed_body([sample_fiber("before")])})

      registry =
        start_supervised!(
          {RemoteFiberRegistry,
           name: nil, remotes: [slow, quick], client: MockClient, auto_poll: false, store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(registry)

      MockClient.set(
        Remote.fibers_url(slow),
        {:blocked, self(), :slow, feed_body([sample_fiber("landed")])}
      )

      refresh = Task.async(fn -> RemoteFiberRegistry.refresh(registry, "candide") end)
      assert_receive {:fetch_started, :slow, slow_task}

      MockClient.set(Remote.fibers_url(quick), {:ok, feed_body([sample_fiber("after")])})
      assert RemoteFiberRegistry.refresh(registry, "quick") == :ok

      assert %{
               "candide" => %{fibers: [%{"fiber" => %{"id" => "held"}}]},
               "quick" => %{fibers: [%{"fiber" => %{"id" => "after"}}]}
             } = RemoteFiberRegistry.feeds(registry)

      # And a reader doesn't wait on the registry even when it is busy.
      :sys.suspend(registry)
      assert %{"quick" => %{fibers: [_]}} = RemoteFiberRegistry.feeds(registry)
      :sys.resume(registry)

      send(slow_task, {:release, :slow})
      assert Task.await(refresh, 30_000) == :ok

      assert %{"candide" => %{fibers: [%{"fiber" => %{"id" => "landed"}}]}} =
               RemoteFiberRegistry.feeds(registry)
    end

    test "a refresh superseded by another returns with the later one's rows", %{dir: dir} do
      url = Remote.fibers_url(candide())

      registry =
        start_supervised!(
          {RemoteFiberRegistry,
           name: nil,
           remotes: [candide(poll_interval_ms: 60_000)],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      refreshes =
        for tag <- [:first, :second] do
          MockClient.set(url, {:blocked, self(), tag, feed_body([sample_fiber("#{tag}")])})
          task = Task.async(fn -> RemoteFiberRegistry.refresh(registry, "candide") end)
          assert_receive {:fetch_started, ^tag, fetch}
          {task, fetch}
        end

      # Releasing only the second fetch answers both callers: the first would
      # otherwise be parked on a fetch nobody listens to any more.
      [{_, _}, {_, second}] = refreshes
      send(second, {:release, :second})
      assert Enum.map(refreshes, fn {task, _} -> Task.await(task, 30_000) end) == [:ok, :ok]

      assert %{"candide" => %{fibers: [%{"fiber" => %{"id" => "second"}}]}} =
               RemoteFiberRegistry.feeds(registry)
    end

    test "a fetch that crashes still answers its refresh caller", %{dir: dir} do
      # No clause of the stub handles this, so the task dies without a result.
      MockClient.set(Remote.fibers_url(candide()), :unscripted)

      registry =
        start_supervised!(
          {RemoteFiberRegistry,
           name: nil, remotes: [candide()], client: MockClient, auto_poll: false, store_dir: dir}
        )

      assert RemoteFiberRegistry.refresh(registry, "candide") == :ok
      assert %{"candide" => %{last_error: {_, _}}} = RemoteFiberRegistry.feeds(registry)
    end

    test "malformed JSON on a never-succeeded feed reads stale (nil last-success)", %{dir: dir} do
      url = Remote.fibers_url(candide())
      MockClient.set(url, {:ok, "{not json"})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_garbage,
           remotes: [candide()],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{stale: true, last_error: :malformed_json, fibers: []}} =
               RemoteFiberRegistry.feeds(pid)
    end

    test "a well-formed envelope without a fibers key yields zero fibers, fresh", %{dir: dir} do
      url = Remote.fibers_url(candide())
      MockClient.set(url, {:ok, Jason.encode!(%{"host" => "candide", "error" => "felt_busy"})})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_empty,
           remotes: [candide(poll_interval_ms: 60_000)],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{stale: false, fibers: []}} = RemoteFiberRegistry.feeds(pid)
    end
  end

  describe "conditional fetch (etag / 304)" do
    test "a 304 keeps last-good fibers and advances last_polled_at (clears staleness)", %{
      dir: dir
    } do
      # Generous poll_interval so freshness is stable across the assertions; the
      # point is that the 304 SUCCEEDS (keeps fibers, advances the success clock),
      # not the time-based staleness edge (covered elsewhere).
      remote = candide(poll_interval_ms: 60_000)
      url = Remote.fibers_url(remote)
      MockClient.set(url, {:ok, feed_body([sample_fiber("foo")])})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_304, remotes: [remote], client: MockClient, auto_poll: false, store_dir: dir}
        )

      # First fetch: 200, stores the feed AND the etag.
      :ok = RemoteFiberRegistry.refresh_now(pid)
      %{"candide" => first} = RemoteFiberRegistry.feeds(pid)
      assert first.stale == false
      assert [%{"fiber" => %{"id" => "foo"}}] = first.fibers
      t1 = first.last_polled_at
      Process.sleep(5)

      # Body UNCHANGED → the conditional re-fetch sends the stored etag and the
      # stub replies 304. The feed keeps its fibers and, because the poll
      # SUCCEEDED, last_polled_at advances and staleness stays clear.
      :ok = RemoteFiberRegistry.refresh_now(pid)
      %{"candide" => second} = RemoteFiberRegistry.feeds(pid)

      assert second.stale == false
      assert second.last_error == nil
      assert [%{"fiber" => %{"id" => "foo"}}] = second.fibers
      assert DateTime.compare(second.last_polled_at, t1) == :gt
    end

    test "a changed body busts the etag and delivers the new feed (200)", %{dir: dir} do
      url = Remote.fibers_url(candide())
      MockClient.set(url, {:ok, feed_body([sample_fiber("before")])})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_etag_change,
           remotes: [candide()],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{fibers: [%{"fiber" => %{"id" => "before"}}]}} =
               RemoteFiberRegistry.feeds(pid)

      # Different body → different etag → the stored If-None-Match no longer
      # matches → a full 200 with the new fibers.
      MockClient.set(url, {:ok, feed_body([sample_fiber("after")])})
      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{fibers: [%{"fiber" => %{"id" => "after"}}]}} =
               RemoteFiberRegistry.feeds(pid)
    end

    test "a 304 refreshes cache metadata from the x-shuttle-cache header (no freeze)", %{dir: dir} do
      remote = candide(poll_interval_ms: 60_000)
      url = Remote.fibers_url(remote)

      body_at = fn t ->
        Jason.encode!(%{
          "host" => "candide",
          "fibers" => [sample_fiber("foo")],
          "cache" => %{"state" => "fresh", "refreshed_at" => t, "entries" => 1}
        })
      end

      MockClient.set(url, {:ok, body_at.("2026-07-20T10:00:00Z")})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_304_cache,
           remotes: [remote],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{cache: %{"refreshed_at" => "2026-07-20T10:00:00Z"}}} =
               RemoteFiberRegistry.feeds(pid)

      # The server's fibers are UNCHANGED but its cache advanced refreshed_at.
      # Since the etag is over fibers only, the conditional re-fetch 304s — and
      # the fresher cache block rides the x-shuttle-cache header, so the client's
      # refreshed_at tracks instead of freezing.
      MockClient.set(url, {:ok, body_at.("2026-07-20T10:05:00Z")})
      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => entry} = RemoteFiberRegistry.feeds(pid)
      assert entry.cache["refreshed_at"] == "2026-07-20T10:05:00Z"
      assert [%{"fiber" => %{"id" => "foo"}}] = entry.fibers
    end

    test "a cold empty 200 keeps last-good fibers and does NOT advance last_polled_at", %{
      dir: dir
    } do
      remote = candide(poll_interval_ms: 60_000)
      url = Remote.fibers_url(remote)

      warm =
        Jason.encode!(%{
          "host" => "candide",
          "fibers" => [sample_fiber("foo")],
          "cache" => %{"state" => "fresh", "entries" => 1}
        })

      MockClient.set(url, {:ok, warm})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_cold_keep,
           remotes: [remote],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)
      %{"candide" => first} = RemoteFiberRegistry.feeds(pid)
      assert [%{"fiber" => %{"id" => "foo"}}] = first.fibers
      t1 = first.last_polled_at

      Process.sleep(5)

      # The owner restarts: its next poll hasn't warmed yet, so it serves a COLD
      # empty feed. The viewer must NOT lose its last-good cards, and staleness
      # must stay honest (last_polled_at frozen at the last WARM success).
      cold =
        Jason.encode!(%{"host" => "candide", "fibers" => [], "cache" => %{"state" => "cold"}})

      MockClient.set(url, {:ok, cold})
      :ok = RemoteFiberRegistry.refresh_now(pid)

      %{"candide" => second} = RemoteFiberRegistry.feeds(pid)
      assert [%{"fiber" => %{"id" => "foo"}}] = second.fibers
      assert second.last_polled_at == t1
      assert second.last_error == nil
      assert second.cache["state"] == "cold"
    end

    test "carries the server's cache staleness metadata into the feed", %{dir: dir} do
      url = Remote.fibers_url(candide())

      body =
        Jason.encode!(%{
          "host" => "candide",
          "fibers" => [sample_fiber("foo")],
          "cache" => %{"state" => "fresh", "entries" => 1, "last_refresh_ms" => 42}
        })

      MockClient.set(url, {:ok, body})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_cache_meta,
           remotes: [candide()],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{cache: %{"state" => "fresh", "entries" => 1}}} =
               RemoteFiberRegistry.feeds(pid)
    end
  end

  describe "background tick (async Task path)" do
    test "auto-poll populates the feed via the supervised Task, not inline", %{dir: dir} do
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      # auto_poll: true exercises the real production path: the tick spawns a
      # Task.Supervisor.async_nolink fetch and folds the result in via
      # handle_info, rather than refresh_now's inline fetch.
      # tick_interval drives the auto-poll cadence (fast: fetch on the first
      # tick — `due?` is true with no prior attempt). poll_interval drives the
      # STALENESS threshold (stale_multiplier × poll_interval); keep it generous
      # so the freshly-fetched feed still reads `stale: false` by the time
      # wait_for_feed returns and we assert — at 5ms the threshold was ~5ms, so
      # any scheduling jitter flipped the feed stale before the assertion.
      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_async,
           remotes: [candide(poll_interval_ms: 60_000)],
           client: MockClient,
           tick_interval_ms: 5,
           auto_poll: true,
           store_dir: dir}
        )

      entry = wait_for_feed(pid, "candide")
      assert entry.stale == false
      assert [%{"fiber" => %{"id" => "foo"}}] = entry.fibers
    end
  end

  describe "a read while polls land" do
    test "a feed's rows and its state are of the same poll", %{dir: dir} do
      url = Remote.fibers_url(candide())

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_read_together,
           remotes: [candide()],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      # Poll `n` answers one fiber, `f<n>`, and says `n` in its cache block.
      poll = fn n ->
        body =
          Jason.encode!(%{
            "host" => "candide",
            "fibers" => [sample_fiber("f#{n}")],
            "cache" => %{"state" => "fresh", "entries" => n}
          })

        MockClient.set(url, {:ok, body})
        :ok = RemoteFiberRegistry.refresh_now(pid)
      end

      poll.(0)
      done = :atomics.new(1, [])

      readers =
        for _ <- 1..2 do
          Task.async(fn ->
            Stream.repeatedly(fn -> RemoteFiberRegistry.cached_feeds(pid)["candide"] end)
            |> Stream.take_while(fn _ -> :atomics.get(done, 1) == 0 end)
            |> Enum.find(fn %{fibers: [%{"fiber" => %{"id" => id}}], cache: cache} ->
              id != "f#{cache["entries"]}"
            end)
          end)
        end

      Enum.each(1..300, poll)
      :atomics.put(done, 1, 1)

      assert Task.await_many(readers) == [nil, nil]
    end
  end

  describe "reader-driven cadence" do
    test "cached feed reads do not reheat polling, retain the idle staleness window, and refresh is immediate",
         %{
           dir: dir
         } do
      {clock, advance} = fake_clock()
      remote = candide(poll_interval_ms: 5, stale_multiplier: 1)
      url = Remote.fibers_url(remote)
      MockClient.set(url, {:ok, feed_body([sample_fiber("foo")])})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_reader_cadence,
           remotes: [remote],
           client: MockClient,
           tick_interval_ms: 60_000,
           auto_poll: false,
           store_dir: dir,
           clock: clock}
        )

      tick_registry(pid)
      wait_until(fn -> MockClient.calls(url) == 1 end)
      wait_for_successful_feed(pid, "candide")

      advance.(30_000)
      tick_registry(pid)
      assert MockClient.calls(url) == 1

      assert %{"candide" => %{stale: false}} = RemoteFiberRegistry.feeds(pid)
      tick_registry(pid)
      wait_until(fn -> MockClient.calls(url) == 2 end)
      wait_for_successful_feed(pid, "candide")

      # A board's 15s composite refresh is well inside the 45s reader lease.
      advance.(15_000)
      tick_registry(pid)
      wait_until(fn -> MockClient.calls(url) == 3 end)
      wait_for_successful_feed(pid, "candide")

      advance.(30_001)
      read_at = :sys.get_state(pid).last_read_at
      assert %{"candide" => %{stale: false}} = RemoteFiberRegistry.cached_feeds(pid)
      assert :sys.get_state(pid).last_read_at == read_at
      tick_registry(pid)
      assert MockClient.calls(url) == 3

      :ok = RemoteFiberRegistry.refresh_now(pid)
      assert MockClient.calls(url) == 4
    end
  end

  describe "staleness over time" do
    # A feed is stale iff its last SUCCESS is older than stale_multiplier ×
    # poll_interval (here 1 × 200ms), or there has been none. A failed poll
    # records its error and keeps the last-good fibers but leaves that clock
    # alone, so a single blip does not flip the badge while sustained failure
    # does; a success clears staleness at once. The registry reads a clock the
    # test owns, so the feed ages only when an :aging step advances it. The last
    # two advances are each shorter than the window and the feed is not read
    # between them, so only a clock that a failure leaves untouched reads stale
    # at the end. A nil expectation reads nothing.
    @window_ms 200
    @history [
      {:never_polled, nil, %{stale: true, fibers: [], last_error: nil}},
      {:success, "foo", %{stale: false, fibers: ["foo"], last_error: nil}},
      {:aging, @window_ms + 50, %{stale: true, fibers: ["foo"], last_error: nil}},
      {:recovery, "bar", %{stale: false, fibers: ["bar"], last_error: nil}},
      {:blip, :econnrefused, %{stale: false, fibers: ["bar"], last_error: :econnrefused}},
      {:aging, div(@window_ms * 3, 5), nil},
      {:blip, :timeout, nil},
      {:aging, div(@window_ms * 3, 5), %{stale: true, fibers: ["bar"], last_error: :timeout}}
    ]

    test "a feed is stale from the last success, not the last poll", %{dir: dir} do
      {clock, advance} = fake_clock()
      remote = candide(poll_interval_ms: @window_ms, stale_multiplier: 1)
      url = Remote.fibers_url(remote)

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_staleness_history,
           remotes: [remote],
           client: MockClient,
           auto_poll: false,
           store_dir: dir,
           clock: clock}
        )

      for {step, arg, expected} <- @history do
        case step do
          :never_polled ->
            :ok

          :aging ->
            advance.(arg)

          ok when ok in [:success, :recovery] ->
            poll(pid, url, {:ok, feed_body([sample_fiber(arg)])})

          :blip ->
            poll(pid, url, {:error, arg})
        end

        if expected do
          %{"candide" => entry} = RemoteFiberRegistry.feeds(pid)

          observed = %{
            stale: entry.stale,
            fibers: Enum.map(entry.fibers, & &1["fiber"]["id"]),
            last_error: entry.last_error
          }

          assert observed == expected, "after #{step} #{inspect(arg)}"
        end
      end
    end

    defp poll(pid, url, response) do
      MockClient.set(url, response)
      :ok = RemoteFiberRegistry.refresh_now(pid)
    end
  end

  # ── Live fleet reload ──

  describe "fleet reload" do
    setup do
      dir = Path.join(System.tmp_dir!(), "rfr-fleet-#{System.unique_integer([:positive])}")
      File.mkdir_p!(dir)
      path = Path.join(dir, "remotes.json")

      Shuttle.Test.Env.put_env("SHUTTLE_REMOTES_FILE", path)
      Shuttle.Test.Env.delete_app_env(:remotes)
      on_exit(fn -> File.rm_rf(dir) end)

      {:ok, path: path}
    end

    # Through the daemon's own document writer, which drops the snapshot the
    # registry caches for a second, so the next refresh reads the new fleet.
    defp write_fleet(path, entries) do
      Shuttle.RuntimeDocuments.change(path, fn ->
        File.write!(path, Jason.encode!(%{"version" => 1, "remotes" => entries}))
      end)
    end

    test "an empty boot keeps ticking and discovers a later peer without restart", %{
      dir: dir,
      path: path
    } do
      write_fleet(path, [])
      url = "http://127.0.0.1:4002/api/v1/fibers?shuttle=true"
      MockClient.set(url, {:ok, feed_body([sample_fiber("late-peer")])})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_empty_boot_discovery,
           client: MockClient,
           auto_poll: true,
           tick_interval_ms: 5,
           store_dir: dir}
        )

      Process.sleep(15)
      assert MockClient.calls(url) == 0

      write_fleet(path, [%{"name" => "cineca", "port" => 4002, "poll_interval_ms" => 60_000}])

      wait_until(fn -> MockClient.calls(url) > 0 end)

      wait_until(fn ->
        case RemoteFiberRegistry.cached_feeds(pid) do
          %{"cineca" => %{fibers: [%{"fiber" => %{"id" => "late-peer"}}], stale: false}} -> true
          _ -> false
        end
      end)
    end

    test "an added remote joins the board and a removed one leaves it", %{dir: dir, path: path} do
      write_fleet(path, [%{"name" => "candide", "port" => 4001}])

      MockClient.set(
        "http://127.0.0.1:4001/api/v1/fibers?shuttle=true",
        {:ok, feed_body([sample_fiber("a")])}
      )

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_fleet, client: MockClient, auto_poll: false, store_dir: dir}
        )

      :ok = RemoteFiberRegistry.refresh_now(pid)
      assert Map.keys(RemoteFiberRegistry.feeds(pid)) == ["candide"]

      write_fleet(path, [
        %{"name" => "candide", "port" => 4001},
        %{"name" => "cineca", "port" => 4002}
      ])

      MockClient.set(
        "http://127.0.0.1:4002/api/v1/fibers?shuttle=true",
        {:ok, feed_body([sample_fiber("b")])}
      )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      feeds = RemoteFiberRegistry.feeds(pid)
      assert Enum.sort(Map.keys(feeds)) == ["candide", "cineca"]

      # The pre-existing feed kept its cached rows — a reload must not force a
      # cold refetch of every origin.
      assert [%{"fiber" => %{"id" => "a"}}] = feeds["candide"].fibers

      write_fleet(path, [%{"name" => "cineca", "port" => 4002}])
      :ok = RemoteFiberRegistry.refresh_now(pid)
      assert Map.keys(RemoteFiberRegistry.feeds(pid)) == ["cineca"]
    end

    # A discovered peer always joins after boot. Were its file read only at boot,
    # its cards would be gone until a whole feed had been fetched again.
    test "a remote that joins after boot shows its remembered rows, stale", %{
      dir: dir,
      path: path
    } do
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("a")])})
      before = boot(dir, [])
      :ok = RemoteFiberRegistry.refresh_now(before)
      %{"candide" => %{last_polled_at: polled_at}} = RemoteFiberRegistry.feeds(before)
      stop_supervised!(before)

      write_fleet(path, [])

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_late_restore, client: MockClient, auto_poll: false, store_dir: dir}
        )

      assert RemoteFiberRegistry.feeds(pid) == %{}

      # Nothing is scripted on this port, so the peer's only rows are the disk's.
      write_fleet(path, [%{"name" => "candide", "port" => 4999}])
      :ok = RemoteFiberRegistry.refresh_now(pid)

      feed = RemoteFiberRegistry.feeds(pid)["candide"]
      assert [%{"fiber" => %{"id" => "a"}}] = feed.fibers
      assert feed.stale
      assert feed.last_polled_at == polled_at
    end

    test "an explicit :remotes opt pins the list against the file", %{dir: dir, path: path} do
      write_fleet(path, [%{"name" => "from-file", "port" => 4001}])
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("a")])})

      pid =
        start_supervised!(
          {RemoteFiberRegistry,
           name: :rfr_fleet_pinned,
           remotes: [candide()],
           client: MockClient,
           auto_poll: false,
           store_dir: dir}
        )

      write_fleet(path, [
        %{"name" => "from-file", "port" => 4001},
        %{"name" => "another", "port" => 4002}
      ])

      :ok = RemoteFiberRegistry.refresh_now(pid)
      assert Map.keys(RemoteFiberRegistry.feeds(pid)) == ["candide"]
    end
  end

  # ── Disk persistence ──
  #
  # A remote-owned fiber reaches this board through this cache and nowhere else,
  # so the cache has to outlive the process: without it, a daemon restart while
  # a host is unreachable makes that host's cards vanish instead of reading
  # "waiting on <host>".

  describe "disk persistence" do
    # A fresh GenServer over the same store_dir — the restart under test. Each
    # start needs its own supervisor child id as well as its own name.
    defp boot(dir, opts) do
      id = :"rfr_disk_#{System.unique_integer([:positive])}"

      start_supervised!(
        {RemoteFiberRegistry,
         Keyword.merge(
           [
             name: id,
             remotes: [candide(poll_interval_ms: 60_000)],
             client: MockClient,
             auto_poll: false,
             store_dir: dir
           ],
           opts
         )},
        id: id
      )

      id
    end

    defp store_path(dir, name \\ "candide"), do: Path.join(dir, "#{name}.json")

    test "a successful poll writes the remote's feed to disk", %{dir: dir} do
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      reg = boot(dir, [])
      :ok = RemoteFiberRegistry.refresh_now(reg)

      assert {:ok, raw} = File.read(store_path(dir))

      assert %{"fibers" => [%{"fiber" => %{"id" => "foo"}}], "last_polled_at" => at} =
               Jason.decode!(raw)

      assert {:ok, %DateTime{}, _} = DateTime.from_iso8601(at)
    end

    test "a restart serves the persisted rows, and they read STALE until a live poll", %{dir: dir} do
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      first = boot(dir, [])
      :ok = RemoteFiberRegistry.refresh_now(first)
      assert %{"candide" => %{stale: false}} = RemoteFiberRegistry.feeds(first)
      stop_supervised!(first)

      # The new daemon has never spoken to candide. Its rows are last-known-good,
      # so the board shows them — flagged stale, which is what renders
      # "⌛ waiting on candide" rather than implying a fresh observation. The
      # 60s poll_interval means the CLOCK would call this feed fresh; only the
      # restored flag keeps it honest.
      second = boot(dir, [])
      assert %{"candide" => restored} = RemoteFiberRegistry.feeds(second)
      assert [%{"fiber" => %{"id" => "foo"}}] = restored.fibers
      assert restored.stale == true
      assert restored.last_error == nil
      # `last_polled_at` is restored unfaked, so "last seen at T" is true.
      assert %DateTime{} = restored.last_polled_at

      # An unreachable owner leaves the restored rows exactly as they are.
      MockClient.set(Remote.fibers_url(candide()), {:error, :econnrefused})
      :ok = RemoteFiberRegistry.refresh_now(second)
      assert %{"candide" => still} = RemoteFiberRegistry.feeds(second)
      assert [%{"fiber" => %{"id" => "foo"}}] = still.fibers
      assert still.stale == true

      # The host comes back: one live success and the feed is fresh again.
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})
      :ok = RemoteFiberRegistry.refresh_now(second)
      assert %{"candide" => %{stale: false}} = RemoteFiberRegistry.feeds(second)
    end

    test "a live poll REPLACES restored rows — disk never resurrects a dropped fiber", %{dir: dir} do
      url = Remote.fibers_url(candide())
      MockClient.set(url, {:ok, feed_body([sample_fiber("kept"), sample_fiber("dropped")])})

      first = boot(dir, [])
      :ok = RemoteFiberRegistry.refresh_now(first)
      stop_supervised!(first)

      second = boot(dir, [])
      assert %{"candide" => %{fibers: [_, _]}} = RemoteFiberRegistry.feeds(second)

      # The owner has since closed "dropped". Its smaller feed wins outright.
      MockClient.set(url, {:ok, feed_body([sample_fiber("kept")])})
      :ok = RemoteFiberRegistry.refresh_now(second)

      assert %{"candide" => %{stale: false, fibers: [%{"fiber" => %{"id" => "kept"}}]}} =
               RemoteFiberRegistry.feeds(second)

      # And the file was rewritten, so the next restart cannot bring it back.
      stop_supervised!(second)
      third = boot(dir, [])

      assert %{"candide" => %{fibers: [%{"fiber" => %{"id" => "kept"}}]}} =
               RemoteFiberRegistry.feeds(third)
    end

    test "a 304 against a restored etag confirms the rows (fresh, no refetch)", %{dir: dir} do
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      first = boot(dir, [])
      :ok = RemoteFiberRegistry.refresh_now(first)
      stop_supervised!(first)

      # The etag rides to disk with the rows it describes, so the restarted
      # daemon's first conditional fetch 304s — and a 304 means the owner's feed
      # still equals what we restored, which settles it as observed.
      second = boot(dir, [])
      assert %{"candide" => %{stale: true}} = RemoteFiberRegistry.feeds(second)

      :ok = RemoteFiberRegistry.refresh_now(second)

      assert %{"candide" => %{stale: false, fibers: [%{"fiber" => %{"id" => "foo"}}]}} =
               RemoteFiberRegistry.feeds(second)
    end

    test "a cold 200 carrying the owner's last-known rows shows them, still stale and unwritten",
         %{dir: dir} do
      url = Remote.fibers_url(candide())

      # A viewer with nothing remembered meets an owner that has just restarted
      # and serves its persisted last warm feed, marked cold.
      MockClient.set(
        url,
        {:ok,
         Jason.encode!(%{
           "host" => "candide",
           "fibers" => [sample_fiber("remembered")],
           "cache" => %{"state" => "cold"}
         })}
      )

      first = boot(dir, [])
      :ok = RemoteFiberRegistry.refresh_now(first)

      assert %{"candide" => entry} = RemoteFiberRegistry.feeds(first)
      assert [%{"fiber" => %{"id" => "remembered"}}] = entry.fibers
      assert entry.stale == true
      assert entry.last_polled_at == nil

      # Remembered rows never reach this viewer's disk.
      stop_supervised!(first)
      second = boot(dir, [])
      assert %{"candide" => %{fibers: []}} = RemoteFiberRegistry.feeds(second)

      # The owner warms: its live rows replace the remembered ones, fresh.
      MockClient.set(url, {:ok, feed_body([sample_fiber("live")])})
      :ok = RemoteFiberRegistry.refresh_now(second)

      assert %{"candide" => %{stale: false, fibers: [%{"fiber" => %{"id" => "live"}}]}} =
               RemoteFiberRegistry.feeds(second)
    end

    test "warm, then cold with older rows, then warm-empty: ours are kept stale, then replaced",
         %{dir: dir} do
      url = Remote.fibers_url(candide())
      MockClient.set(url, {:ok, feed_body([sample_fiber("newer")])})

      pid = boot(dir, [])
      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{stale: false, last_polled_at: warm_at}} =
               RemoteFiberRegistry.feeds(pid)

      # The owner restarts and serves its disk copy, older than what we just saw.
      # We keep our rows, and they stop reading fresh even inside the window.
      MockClient.set(
        url,
        {:ok,
         Jason.encode!(%{
           "host" => "candide",
           "fibers" => [sample_fiber("older")],
           "cache" => %{"state" => "cold"}
         })}
      )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => cold} = RemoteFiberRegistry.feeds(pid)
      assert [%{"fiber" => %{"id" => "newer"}}] = cold.fibers
      assert cold.stale == true
      assert cold.last_polled_at == warm_at

      # The owner warms with no rows: that observation replaces ours, fresh.
      MockClient.set(url, {:ok, feed_body([])})
      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{stale: false, fibers: [], last_polled_at: empty_at}} =
               RemoteFiberRegistry.feeds(pid)

      # Owner restarts before persisting its empty snapshot and serves obsolete
      # cold rows: our observed-empty provenance prevents resurrecting them.
      MockClient.set(
        url,
        {:ok,
         Jason.encode!(%{
           "host" => "candide",
           "fibers" => [sample_fiber("zombie")],
           "cache" => %{"state" => "cold"}
         })}
      )

      :ok = RemoteFiberRegistry.refresh_now(pid)

      assert %{"candide" => %{stale: true, fibers: [], last_polled_at: ^empty_at}} =
               RemoteFiberRegistry.feeds(pid)

      # Warm-empty again restores freshness.
      MockClient.set(url, {:ok, feed_body([])})
      :ok = RemoteFiberRegistry.refresh_now(pid)
      assert %{"candide" => %{stale: false, fibers: []}} = RemoteFiberRegistry.feeds(pid)
    end

    test "a cold empty 200 is not written, so a restart keeps the last WARM rows", %{dir: dir} do
      url = Remote.fibers_url(candide())
      MockClient.set(url, {:ok, feed_body([sample_fiber("foo")])})

      first = boot(dir, [])
      :ok = RemoteFiberRegistry.refresh_now(first)

      # The owner restarts and serves a cold empty feed. In memory the rows are
      # kept; on disk nothing moves — persisting the cold etag beside warm rows
      # would let the restart's first 304 declare remembered rows fresh.
      MockClient.set(
        url,
        {:ok,
         Jason.encode!(%{"host" => "candide", "fibers" => [], "cache" => %{"state" => "cold"}})}
      )

      :ok = RemoteFiberRegistry.refresh_now(first)
      stop_supervised!(first)

      second = boot(dir, [])
      assert %{"candide" => entry} = RemoteFiberRegistry.feeds(second)
      assert [%{"fiber" => %{"id" => "foo"}}] = entry.fibers
      assert entry.stale == true

      # And this is why the cold etag must stay off disk: the owner is STILL
      # cold, so the restarted daemon's first fetch must be a 200 of the cold
      # feed (rows kept, still remembered) — not a 304 against a cold etag, which
      # would have declared the remembered rows freshly observed.
      :ok = RemoteFiberRegistry.refresh_now(second)
      assert %{"candide" => after_cold} = RemoteFiberRegistry.feeds(second)
      assert [%{"fiber" => %{"id" => "foo"}}] = after_cold.fibers
      assert after_cold.stale == true

      # The owner warms up: the live rows land and the feed is fresh.
      MockClient.set(url, {:ok, feed_body([sample_fiber("foo")])})
      :ok = RemoteFiberRegistry.refresh_now(second)
      assert %{"candide" => %{stale: false}} = RemoteFiberRegistry.feeds(second)
    end

    test "a corrupt file is a warm-start miss, not a crash", %{dir: dir} do
      File.mkdir_p!(dir)
      File.write!(store_path(dir), "{not json")
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      reg = boot(dir, [])
      assert %{"candide" => %{fibers: [], stale: true}} = RemoteFiberRegistry.feeds(reg)

      # The registry is otherwise untouched: the next poll works and rewrites it.
      :ok = RemoteFiberRegistry.refresh_now(reg)
      assert %{"candide" => %{stale: false, fibers: [_]}} = RemoteFiberRegistry.feeds(reg)
      assert %{"fibers" => [_]} = Jason.decode!(File.read!(store_path(dir)))
    end

    test "a well-formed file without a fibers list restores nothing", %{dir: dir} do
      File.mkdir_p!(dir)

      File.write!(
        store_path(dir),
        Jason.encode!(%{"etag" => ~s("x"), "last_polled_at" => "nope"})
      )

      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      reg = boot(dir, [])

      assert %{"candide" => %{fibers: [], stale: true, last_polled_at: nil}} =
               RemoteFiberRegistry.feeds(reg)
    end

    test "a missing store dir is a warm-start miss", %{dir: dir} do
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      reg = boot(Path.join(dir, "never-created"), [])
      assert %{"candide" => %{fibers: []}} = RemoteFiberRegistry.feeds(reg)
      :ok = RemoteFiberRegistry.refresh_now(reg)
      assert %{"candide" => %{stale: false, fibers: [_]}} = RemoteFiberRegistry.feeds(reg)
    end

    test "a failed write neither crashes the registry nor loses in-memory feeds", %{dir: dir} do
      # The store dir's parent is a regular FILE, so mkdir_p! cannot succeed and
      # every persist raises — which the registry must swallow.
      File.mkdir_p!(dir)
      blocker = Path.join(dir, "blocker")
      File.write!(blocker, "not a directory")

      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      reg = boot(Path.join(blocker, "store"), [])
      :ok = RemoteFiberRegistry.refresh_now(reg)

      assert %{"candide" => entry} = RemoteFiberRegistry.feeds(reg)
      assert entry.stale == false
      assert [%{"fiber" => %{"id" => "foo"}}] = entry.fibers
      assert Process.alive?(Process.whereis(reg))
    end

    test "unchanged polls leave the file alone until it is ten minutes behind", %{dir: dir} do
      # Every 304 used to rewrite the whole feed: about twelve times a minute
      # per host for a file whose rows had not moved.
      url = Remote.fibers_url(candide())
      MockClient.set(url, {:ok, feed_body([sample_fiber("foo")])})
      {clock, advance} = fake_clock()
      reg = boot(dir, clock: clock)
      saved_at = fn -> Jason.decode!(File.read!(store_path(dir)))["last_polled_at"] end

      :ok = RemoteFiberRegistry.refresh_now(reg)
      first = saved_at.()
      assert first == DateTime.to_iso8601(clock.())

      # Gone, so any write shows. Deleting the directory must not disable the
      # writes that are due, either.
      File.rm_rf!(dir)
      advance.(599_999)
      :ok = RemoteFiberRegistry.refresh_now(reg)
      refute File.exists?(store_path(dir))

      advance.(1)
      :ok = RemoteFiberRegistry.refresh_now(reg)
      assert saved_at.() == DateTime.to_iso8601(clock.())

      assert %{"fibers" => [%{"fiber" => %{"id" => "foo"}}]} =
               Jason.decode!(File.read!(store_path(dir)))

      # Changed rows are written at once.
      advance.(1)
      MockClient.set(url, {:ok, feed_body([sample_fiber("bar")])})
      :ok = RemoteFiberRegistry.refresh_now(reg)

      assert %{"fibers" => [%{"fiber" => %{"id" => "bar"}}]} =
               Jason.decode!(File.read!(store_path(dir)))
    end

    test "persistence is off when store_dir is nil", %{dir: dir} do
      MockClient.set(Remote.fibers_url(candide()), {:ok, feed_body([sample_fiber("foo")])})

      reg = boot(dir, store_dir: nil)
      :ok = RemoteFiberRegistry.refresh_now(reg)

      assert %{"candide" => %{fibers: [_]}} = RemoteFiberRegistry.feeds(reg)
      refute File.exists?(store_path(dir))
    end
  end
end
