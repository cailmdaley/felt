defmodule Shuttle.RemoteRegistryTest do
  # group: Shuttle.TailnetPeers keeps its peers in an ETS table named after the module, which Remotes.configured/0 reads when :remotes is unset
  use ExUnit.Case, async: true, group: :tailnet_peers
  import ExUnit.CaptureLog

  alias Shuttle.Remote
  alias Shuttle.RemoteRegistry
  alias Shuttle.RemoteRegistry.Recovery
  alias Shuttle.Runner

  # ── Mock Client ──
  #
  # A deterministic stub for the HTTP transport. Tests script per-URL
  # responses (success body, error reason) so we can drive happy-path,
  # transient-failure, and stale paths without spinning up a Bandit
  # endpoint or stubbing :httpc directly.

  defmodule MockClient do
    @behaviour Shuttle.RemoteRegistry.Client

    use Agent

    def start_link(_ \\ []) do
      Agent.start_link(fn -> %{} end, name: __MODULE__)
    end

    def reset, do: Agent.update(__MODULE__, fn _ -> %{} end)

    def set(url, response), do: Agent.update(__MODULE__, &Map.put(&1, url, response))

    def calls(url), do: Agent.get(__MODULE__, &Map.get(&1, {:calls, url}, 0))

    @impl true
    def get(url, _timeout_ms) do
      Agent.get_and_update(__MODULE__, fn state ->
        {Map.get(state, url, {:error, :not_set}), Map.update(state, {:calls, url}, 1, &(&1 + 1))}
      end)
    end
  end

  defmodule ConditionalClient do
    @behaviour Shuttle.RemoteRegistry.Client
    use Agent

    def start_link(_ \\ []),
      do: Agent.start_link(fn -> %{responses: [], requests: []} end, name: __MODULE__)

    def reset, do: Agent.update(__MODULE__, fn _ -> %{responses: [], requests: []} end)
    def set(responses), do: Agent.update(__MODULE__, &%{&1 | responses: responses})
    def requests, do: Agent.get(__MODULE__, &Enum.reverse(&1.requests))

    @impl true
    def get(_url, _timeout_ms), do: {:error, :unexpected_unconditional_get}

    @impl true
    def get(url, headers, _timeout_ms) do
      Agent.get_and_update(__MODULE__, fn state ->
        [response | remaining] = state.responses
        {response, %{state | responses: remaining, requests: [{url, headers} | state.requests]}}
      end)
    end
  end

  defmodule MockRunner do
    @behaviour Runner

    use Agent

    def start_link(_ \\ []) do
      Agent.start_link(fn -> %{responses: %{}, calls: []} end, name: __MODULE__)
    end

    def reset, do: Agent.update(__MODULE__, fn _ -> %{responses: %{}, calls: []} end)

    def set(command, responses) when is_binary(command) and is_list(responses) do
      Agent.update(__MODULE__, fn state ->
        put_in(state, [:responses, command], responses)
      end)
    end

    def calls do
      Agent.get(__MODULE__, fn state -> Enum.reverse(state.calls) end)
    end

    # A scripted response may be a function of the call's options.
    @impl true
    def cmd(command, args, opts) do
      case next_response(command, args) do
        respond when is_function(respond, 1) -> respond.(opts)
        response -> response
      end
    end

    defp next_response(command, args) do
      Agent.get_and_update(__MODULE__, fn state ->
        queue = Map.get(state.responses, command, [])

        {response, remaining} =
          case queue do
            [next | rest] -> {next, rest}
            [] -> {{"", 0}, []}
          end

        new_state = %{
          state
          | responses: Map.put(state.responses, command, remaining),
            calls: [{command, args} | state.calls]
        }

        {response, new_state}
      end)
    end
  end

  setup do
    start_supervised!(MockClient)
    start_supervised!(MockRunner)
    MockClient.reset()
    MockRunner.reset()
    :ok
  end

  # The port-forwarded shape: a local forwarded port, so `Remote.ssh_host/1`
  # reads the routing name as the ssh destination and the recovery cascade can
  # check and restart the remote over ssh. A remote WITHOUT a port is a
  # different animal — see "a url remote with no tunnel and no ssh".
  defp candide_remote(opts \\ []) do
    %Remote{
      name: "candide",
      url: "http://localhost:4001",
      port: 4001,
      poll_interval_ms: Keyword.get(opts, :poll_interval_ms, 50),
      request_timeout_ms: Keyword.get(opts, :request_timeout_ms, 100),
      stale_multiplier: Keyword.get(opts, :stale_multiplier, 2)
    }
  end

  defp snapshot_with_running(fiber_ids) do
    Jason.encode!(%{
      "host" => "candide",
      "eligible" => Enum.map(fiber_ids, &%{"fiber_id" => &1}),
      "blocked" => [],
      "retrying" => []
    })
  end

  # ── Remote struct ──

  # A clock the test owns: `clock` reads it, `advance.(ms)` moves it forward.
  defp fake_clock(initial \\ DateTime.utc_now()) do
    agent = start_supervised!({Agent, fn -> initial end}, id: make_ref())
    clock = fn -> Agent.get(agent, & &1) end
    advance = fn ms -> Agent.update(agent, &DateTime.add(&1, ms, :millisecond)) end
    {clock, advance}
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

  describe "Remote.from_config/1 with a remote_socket" do
    test "a socket entry reads remote_port 0 and keeps its local tcp port" do
      r =
        Remote.from_config(%{
          "name" => "hub-a",
          "port" => 4001,
          "remote_socket" => " /srv/shuttle/sock/daemon.sock "
        })

      assert r.remote_socket == "/srv/shuttle/sock/daemon.sock"
      assert r.remote_port == 0
      assert r.url == "http://127.0.0.1:4001"
      assert Remote.ssh_host(r) == "hub-a"
    end

    test "an empty remote_socket is absent" do
      r = Remote.from_config(%{"name" => "hub-a", "port" => 4001, "remote_socket" => ""})
      assert r.remote_socket == nil
      assert r.remote_port == 4000
    end

    test "the allowlist admits the characters a real socket path uses" do
      for path <- ["/home/op/.shuttle/sock/daemon.sock", "/srv/a-b_c@d+e/x.sock"] do
        assert %Remote{remote_socket: ^path} =
                 Remote.from_config(%{"name" => "hub-a", "port" => 4001, "remote_socket" => path})
      end
    end

    # Mirrors the remote_socket rows of the rejected-input table in
    # internal/shuttlecli/remotes_test.go, line for line, plus the non-string case.
    test "entries the Go reader refuses are dropped" do
      for entry <- [
            %{"remote_socket" => "/srv/s.sock", "remote_port" => 4000},
            %{"remote_socket" => "sock/daemon.sock"},
            %{"remote_socket" => "/srv/a:b.sock"},
            %{"remote_socket" => "/srv/$(id).sock"},
            %{"remote_socket" => "/srv/a'b.sock"},
            %{"remote_socket" => "/srv/</string>.sock"},
            %{"remote_socket" => "/srv/%h.sock"},
            %{"remote_socket" => "/srv/../etc/d.sock"},
            %{"remote_socket" => "/srv/sock/"},
            %{"remote_socket" => "/srv/a b.sock"},
            # and the extra hostile paths Go's renderer test refuses
            %{"remote_socket" => "/srv/$(touch pwned).sock"},
            %{"remote_socket" => "/srv/a'; rm -rf ~; '.sock"},
            %{"remote_socket" => "/srv/</string><string>-oProxyCommand=x.sock"},
            %{"remote_socket" => ~s(/srv/a"b.sock)},
            %{"remote_socket" => "/srv//d.sock"},
            %{"remote_socket" => "/srv/./d.sock"},
            %{"remote_socket" => 42}
          ] do
        assert Remote.from_config(Map.merge(%{"name" => "hub-a", "port" => 4001}, entry)) ==
                 nil,
               "expected #{inspect(entry)} to be dropped"
      end
    end
  end

  describe "Remote.from_config/1" do
    test "parses a complete map" do
      r =
        Remote.from_config(%{
          name: "candide",
          url: "http://localhost:4001",
          poll_interval_ms: 3000
        })

      assert r.name == "candide"
      assert r.url == "http://localhost:4001"
      assert r.poll_interval_ms == 3000
      # Default still applies for fields not provided
      assert r.request_timeout_ms == 2000
    end

    test "accepts string keys" do
      r = Remote.from_config(%{"name" => "candide", "url" => "http://localhost:4001"})
      assert r.name == "candide"
    end

    test "accepts keyword list" do
      r = Remote.from_config(name: "candide", url: "http://localhost:4001")
      assert r.name == "candide"
    end

    test "returns nil when name is missing" do
      assert Remote.from_config(%{url: "http://localhost:4001"}) == nil
    end

    test "returns nil when url is missing" do
      assert Remote.from_config(%{name: "candide"}) == nil
    end

    test "rejects malformed numeric settings instead of leaking them downstream" do
      for key <- [:port, :remote_port, :poll_interval_ms, :request_timeout_ms, :stale_multiplier] do
        entry =
          Map.merge(%{name: "candide", url: "http://localhost:4001"}, %{key => "not-a-number"})

        assert Remote.from_config(entry) == nil
      end
    end

    test "rejects non-positive numeric settings" do
      for key <- [:port, :remote_port, :poll_interval_ms, :request_timeout_ms, :stale_multiplier] do
        entry = Map.merge(%{name: "candide", url: "http://localhost:4001"}, %{key => -1})
        assert Remote.from_config(entry) == nil
      end

      assert Remote.from_config(%{
               name: "candide",
               url: "http://localhost:4001",
               remote_port: 65_536
             }) == nil
    end

    test "zero numeric settings use the sparse-file defaults" do
      remote =
        Remote.from_config(%{
          name: "candide",
          url: "http://localhost:4001",
          port: 0,
          remote_port: 0,
          poll_interval_ms: 0,
          request_timeout_ms: 0,
          stale_multiplier: 0
        })

      assert remote.port == nil
      assert remote.remote_port == 4000
      assert remote.poll_interval_ms == 5000
      assert remote.request_timeout_ms == 2000
      assert remote.stale_multiplier == 4
    end
  end

  test "remote state ETags reuse a cached snapshot after a valid 304" do
    start_supervised!(ConditionalClient)
    etag = ~s(W/"boot-1-7")
    body = Jason.encode!(%{"host" => "candide", "eligible" => [%{"fiber_id" => "work/a"}]})

    ConditionalClient.set([
      {:ok, 200, [{"etag", etag}], body},
      {:ok, 304, [{"etag", etag}], ""}
    ])

    # The 304 crosses a second boundary while its microsecond field decreases.
    # Timestamp freshness must use chronological, rather than struct, ordering.
    {clock, advance} = fake_clock(~U[2026-10-30 01:55:30.970346Z])
    remote = candide_remote(poll_interval_ms: 50)

    registry =
      start_supervised!(
        {RemoteRegistry,
         remotes: [remote], client: ConditionalClient, clock: clock, auto_poll: false}
      )

    :ok = RemoteRegistry.poll_now(registry)
    first = RemoteRegistry.snapshot(registry, "candide")
    assert first.snapshot["eligible"] == [%{"fiber_id" => "work/a"}]
    assert first.stale == false

    advance.(60)
    :ok = RemoteRegistry.poll_now(registry)
    second = RemoteRegistry.snapshot(registry, "candide")

    assert second.snapshot == first.snapshot
    assert second.stale == false
    assert DateTime.compare(second.last_polled_at, first.last_polled_at) == :gt
    assert second.recovery.state == :healthy

    assert ConditionalClient.requests() == [
             {Remote.state_url(remote), [{"accept-encoding", "gzip"}]},
             {Remote.state_url(remote), [{"accept-encoding", "gzip"}, {"if-none-match", etag}]}
           ]
  end

  test "a valid 304 clears in-flight or tripped recovery state" do
    start_supervised!(ConditionalClient)
    etag = ~s(W/"boot-1-8")
    body = Jason.encode!(%{"host" => "candide", "eligible" => []})
    ConditionalClient.set([{:ok, 200, [{"etag", etag}], body}, {:ok, 304, [{"etag", etag}], ""}])

    {clock, advance} = fake_clock()
    remote = candide_remote(poll_interval_ms: 1)

    registry =
      start_supervised!(
        {RemoteRegistry,
         remotes: [remote],
         client: ConditionalClient,
         clock: clock,
         auto_poll: false,
         tripped_poll_floor_ms: 1}
      )

    :ok = RemoteRegistry.poll_now(registry)

    :sys.replace_state(registry, fn state ->
      entry = Map.fetch!(state.snapshots, "candide")

      recovery = %Recovery{
        state: :reviving,
        step: :ssh_check,
        attempt: 2,
        trip_count: 1,
        last_error: :connection_refused,
        last_action: "checking remote",
        action_due_at: DateTime.add(clock.(), 60, :second)
      }

      put_in(state.snapshots["candide"], %{entry | recovery: recovery})
    end)

    advance.(2)
    :ok = RemoteRegistry.poll_now(registry)

    recovered = RemoteRegistry.snapshot(registry, "candide")
    assert recovered.recovery.state == :healthy
    assert recovered.recovery.attempt == 0
    assert recovered.recovery.last_error == nil
    assert recovered.recovery.last_action == nil
  end

  test "a new 200 body without an ETag clears the prior validator" do
    start_supervised!(ConditionalClient)
    old_etag = ~s(W/"boot-1-9")

    ConditionalClient.set([
      {:ok, 200, [{"etag", old_etag}], Jason.encode!(%{"host" => "old"})},
      {:ok, 200, [], Jason.encode!(%{"host" => "new"})}
    ])

    {clock, advance} = fake_clock()
    remote = candide_remote(poll_interval_ms: 1)

    registry =
      start_supervised!(
        {RemoteRegistry,
         remotes: [remote], client: ConditionalClient, clock: clock, auto_poll: false}
      )

    :ok = RemoteRegistry.poll_now(registry)
    assert :sys.get_state(registry).snapshots["candide"].etag == old_etag

    advance.(2)
    :ok = RemoteRegistry.poll_now(registry)

    current = RemoteRegistry.snapshot(registry, "candide")
    assert current.snapshot["host"] == "new"
    assert :sys.get_state(registry).snapshots["candide"].etag == nil
  end

  describe "Remote.stale?/3" do
    test "nil last_polled_at is always stale" do
      assert Remote.stale?(candide_remote(), nil, DateTime.utc_now())
    end

    test "fresh poll within threshold is not stale" do
      now = DateTime.utc_now()
      recent = DateTime.add(now, -10, :millisecond)
      remote = candide_remote(poll_interval_ms: 100)
      refute Remote.stale?(remote, recent, now)
    end

    test "old poll past 2× threshold is stale" do
      now = DateTime.utc_now()
      old = DateTime.add(now, -300, :millisecond)
      remote = candide_remote(poll_interval_ms: 100, stale_multiplier: 2)
      assert Remote.stale?(remote, old, now)
    end
  end

  # ── RemoteRegistry happy path ──

  describe "registry polling" do
    test "polls configured remote and exposes the snapshot" do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:ok, snapshot_with_running(["work/foo"])}
      )

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_happy,
          remotes: [candide_remote()],
          client: MockClient,
          auto_poll: false,
          tick_interval_ms: 60_000
        )

      :ok = RemoteRegistry.poll_now(:reg_happy)

      snapshots = RemoteRegistry.snapshots(:reg_happy)
      assert Map.has_key?(snapshots, "candide")

      candide = snapshots["candide"]
      refute candide.stale
      assert is_struct(candide.last_polled_at, DateTime)
      assert candide.last_error == nil
      assert get_in(candide, [:snapshot, "host"]) == "candide"
    end

    test "the fleet view names each remote's running workers once a sweep has finished" do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:ok, snapshot_with_running(["work/foo"])}
      )

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_fleet,
          remotes: [candide_remote()],
          client: MockClient,
          auto_poll: false,
          tick_interval_ms: 60_000
        )

      # Before that an unpolled remote would read as unreachable, not unknown.
      assert RemoteRegistry.fleet(:reg_fleet) == nil
      :ok = RemoteRegistry.poll_now(:reg_fleet)

      assert %{"candide" => %{remote: %Remote{name: "candide"}} = candide} =
               RemoteRegistry.fleet(:reg_fleet)

      assert MapSet.member?(candide.running, "work/foo")
      assert %DateTime{} = candide.last_polled_at
    end

    test "a tick publishes only the remotes whose entry moved" do
      # Each tick used to copy the whole fleet's state in and out of the table,
      # and a changed remote rewrote every other one's.
      {clock, advance} = fake_clock(~U[2026-11-05 00:00:00Z])
      often = candide_remote(poll_interval_ms: 60_000)
      seldom = %{often | name: "seldom", url: "http://localhost:4002", poll_interval_ms: 600_000}

      for port <- [4001, 4002],
          do:
            MockClient.set(
              "http://localhost:#{port}/api/v1/state",
              {:ok, snapshot_with_running(["work/foo"])}
            )

      {:ok, pid} =
        RemoteRegistry.start_link(
          name: nil,
          remotes: [often, seldom],
          client: MockClient,
          auto_poll: false,
          clock: clock
        )

      tick_registry(pid)
      session = :trace.session_create(:remote_registry_writes, self(), [])
      :trace.process(session, pid, true, [:call])
      :trace.function(session, {:ets, :insert, 2}, true, [])

      written = fn ->
        tick_registry(pid)
        ref = :trace.delivered(session, pid)
        assert_receive {:trace_delivered, ^pid, ^ref}
        Stream.repeatedly(fn -> receive_insert() end) |> Enum.take_while(& &1)
      end

      # `:swept` is the marker a finished sweep leaves.
      assert written.() == [:swept]
      advance.(60_000)
      assert written.() == ["candide", :swept]
      :trace.session_destroy(session)
    end

    defp receive_insert do
      receive do
        {:trace, _pid, :call, {:ets, :insert, [_table, row]}} -> elem(row, 0)
      after
        0 -> nil
      end
    end
  end

  describe "reader-driven cadence" do
    test "idle polls use the 60-second floor; a snapshot read restores fast polling until it expires" do
      url = "http://localhost:4001/api/v1/state"
      MockClient.set(url, {:ok, snapshot_with_running([])})
      {clock, advance} = fake_clock(~U[2026-11-05 00:00:00Z])

      {:ok, pid} =
        RemoteRegistry.start_link(
          name: :reg_reader_cadence,
          remotes: [candide_remote(poll_interval_ms: 5_000)],
          client: MockClient,
          auto_poll: false,
          clock: clock
        )

      tick_registry(pid)
      assert MockClient.calls(url) == 1

      advance.(20_000)
      tick_registry(pid)
      assert MockClient.calls(url) == 1

      assert %{} != RemoteRegistry.snapshot(pid, "candide")
      tick_registry(pid)
      assert MockClient.calls(url) == 2

      # The board refreshes its composite every 15s; one such refresh must
      # leave the configured fast cadence active.
      advance.(15_000)
      tick_registry(pid)
      assert MockClient.calls(url) == 3

      advance.(30_001)
      tick_registry(pid)
      assert MockClient.calls(url) == 3

      assert %{} != RemoteRegistry.snapshot(pid, "candide")
      tick_registry(pid)
      assert MockClient.calls(url) == 4
    end
  end

  # ── Failure paths ──

  describe "transient failures" do
    test "a responding but busy daemon keeps its snapshot and never starts recovery" do
      url = "http://localhost:4001/api/v1/state"
      snapshot = snapshot_with_running(["work/current"])
      MockClient.set(url, {:ok, snapshot})
      {clock, advance} = fake_clock()

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_busy,
          remotes: [candide_remote(poll_interval_ms: 1)],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1,
          clock: clock
        )

      :ok = RemoteRegistry.poll_now(:reg_busy)
      previous = RemoteRegistry.snapshot(:reg_busy, "candide")
      advance.(3)

      MockClient.set(
        url,
        {:error,
         {:http_status, 503, ~s({"error":"poller_unavailable","reason":"Poller call timed out"})}}
      )

      log = capture_log(fn -> :ok = RemoteRegistry.poll_now(:reg_busy) end)
      entry = RemoteRegistry.snapshot(:reg_busy, "candide")

      assert entry.snapshot == Jason.decode!(snapshot)
      assert entry.stale
      assert entry.last_polled_at == previous.last_polled_at
      assert entry.last_error == "poller_unavailable: Poller call timed out"
      assert entry.recovery.state == :healthy
      assert log =~ "poller_unavailable: Poller call timed out"
      assert MockRunner.calls() == []
    end

    test "degradation warning includes the failure reason" do
      MockClient.set("http://localhost:4001/api/v1/state", {:error, :econnrefused})

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_warning_reason,
          remotes: [candide_remote()],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1
        )

      log = capture_log(fn -> :ok = RemoteRegistry.poll_now(:reg_warning_reason) end)
      assert log =~ "last error: :econnrefused"
    end

    test "booting 503 keeps the snapshot and does not count as a remote failure" do
      url = "http://localhost:4001/api/v1/state"
      snapshot = snapshot_with_running(["work/current"])
      MockClient.set(url, {:ok, snapshot})
      {clock, advance} = fake_clock()

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_booting_busy,
          remotes: [candide_remote(poll_interval_ms: 1)],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1,
          clock: clock
        )

      :ok = RemoteRegistry.poll_now(:reg_booting_busy)
      previous = RemoteRegistry.snapshot(:reg_booting_busy, "candide")
      advance.(3)
      MockClient.set(url, {:error, {:http_status, 503, ~s({"error":"booting","ready":false})}})
      :ok = RemoteRegistry.poll_now(:reg_booting_busy)

      entry = RemoteRegistry.snapshot(:reg_booting_busy, "candide")
      assert entry.snapshot == Jason.decode!(snapshot)
      assert entry.last_polled_at == previous.last_polled_at
      assert entry.last_error == "booting"
      assert entry.recovery.state == :healthy
      assert MockRunner.calls() == []
    end

    test "a busy response during recovery cancels the cascade and retains the last snapshot" do
      url = "http://localhost:4001/api/v1/state"
      snapshot = snapshot_with_running(["work/current"])
      MockClient.set(url, {:ok, snapshot})
      MockRunner.set("ssh", [{"daemon=alive\n", 0}])
      {clock, advance} = fake_clock()

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_busy_recovery,
          remotes: [candide_remote(poll_interval_ms: 1)],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1,
          restart_wait_ms: 1,
          clock: clock
        )

      :ok = RemoteRegistry.poll_now(:reg_busy_recovery)
      previous = RemoteRegistry.snapshot(:reg_busy_recovery, "candide")
      advance.(3)
      MockClient.set(url, {:error, :econnrefused})
      :ok = RemoteRegistry.poll_now(:reg_busy_recovery)
      advance.(3)
      :ok = RemoteRegistry.poll_now(:reg_busy_recovery)
      advance.(3)

      MockClient.set(
        url,
        {:error, {:http_status, 503, ~s({"error":"poller_unavailable","reason":"timed out"})}}
      )

      :ok = RemoteRegistry.poll_now(:reg_busy_recovery)

      entry = RemoteRegistry.snapshot(:reg_busy_recovery, "candide")
      assert entry.snapshot == Jason.decode!(snapshot)
      assert entry.last_polled_at == previous.last_polled_at
      assert entry.last_error == "poller_unavailable: timed out"
      assert entry.recovery.state == :healthy
      assert Enum.count(MockRunner.calls(), fn {command, _} -> command == "ssh" end) == 1
    end

    test "an unrecognized 503 body remains a normal HTTP failure" do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:error, {:http_status, 503, "not-json"}}
      )

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_503_garbage,
          remotes: [candide_remote()],
          client: MockClient,
          auto_poll: false,
          tick_interval_ms: 60_000
        )

      :ok = RemoteRegistry.poll_now(:reg_503_garbage)
      entry = RemoteRegistry.snapshot(:reg_503_garbage, "candide")
      assert entry.stale
      assert entry.last_error == {:http_status, 503}
    end

    test "non-200 response marks the remote stale with last_error set" do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:error, {:http_status, 502}}
      )

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_502,
          remotes: [candide_remote()],
          client: MockClient,
          auto_poll: false,
          tick_interval_ms: 60_000
        )

      :ok = RemoteRegistry.poll_now(:reg_502)

      candide = RemoteRegistry.snapshot(:reg_502, "candide")
      assert candide.stale
      assert candide.last_error == {:http_status, 502}
    end

    test "connection error marks the remote stale" do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:error, :econnrefused}
      )

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_refused,
          remotes: [candide_remote()],
          client: MockClient,
          auto_poll: false,
          tick_interval_ms: 60_000
        )

      :ok = RemoteRegistry.poll_now(:reg_refused)

      candide = RemoteRegistry.snapshot(:reg_refused, "candide")
      assert candide.stale
      assert candide.last_error == :econnrefused
    end

    test "a remote is away while its polls cannot connect, and not when it answers slowly" do
      {clock, advance} = fake_clock()
      url = "http://localhost:4001/api/v1/state"
      MockClient.set(url, {:ok, snapshot_with_running([])})

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_away,
          remotes: [candide_remote(poll_interval_ms: 5_000, stale_multiplier: 4)],
          client: MockClient,
          runner: MockRunner,
          clock: clock,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 100
        )

      # Each answer follows a poll made this long after the last one.
      away_after = fn ms, response ->
        MockClient.set(url, response)
        advance.(ms)
        :ok = RemoteRegistry.poll_now(:reg_away)
        RemoteRegistry.away?("candide", :reg_away)
      end

      refused = {:error, {:failed_connect, [{:inet, [:inet], :econnrefused}]}}

      refute away_after.(0, {:ok, snapshot_with_running([])})
      refute away_after.(6_000, refused), "one failed poll is a blip"
      assert away_after.(20_000, refused)
      refute away_after.(6_000, {:error, :timeout}), "slow is not away"
      assert away_after.(6_000, {:error, {:tailnet_dial, :dial, :host_unreachable}})
      refute away_after.(6_000, {:error, {:tailnet_dial, :relay, :closed}})
      assert away_after.(6_000, refused)

      advance.(31_000)
      refute RemoteRegistry.away?("candide", :reg_away), "old evidence spares no call"

      refute away_after.(0, {:ok, snapshot_with_running([])})
      refute RemoteRegistry.away?("nowhere", :reg_away)
      refute RemoteRegistry.away?("candide", :no_such_registry)
    end

    test "malformed JSON marks the remote stale" do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:ok, "not json {"}
      )

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_garbage,
          remotes: [candide_remote()],
          client: MockClient,
          auto_poll: false,
          tick_interval_ms: 60_000
        )

      :ok = RemoteRegistry.poll_now(:reg_garbage)

      candide = RemoteRegistry.snapshot(:reg_garbage, "candide")
      assert candide.stale
      assert candide.last_error == :malformed_json
    end
  end

  # ── Staleness derivation ──

  describe "staleness derivation" do
    test "fresh poll, then long enough wait, becomes stale" do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:ok, snapshot_with_running(["work/temp"])}
      )

      {clock, advance} = fake_clock()

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_stale,
          # stale = 2 × 50ms = 100ms on the test's clock.
          remotes: [candide_remote(poll_interval_ms: 50, stale_multiplier: 2)],
          client: MockClient,
          auto_poll: false,
          tick_interval_ms: 60_000,
          clock: clock
        )

      :ok = RemoteRegistry.poll_now(:reg_stale)

      # Fresh through the threshold itself, stale one millisecond past it.
      refute RemoteRegistry.snapshot(:reg_stale, "candide").stale
      advance.(100)
      refute RemoteRegistry.snapshot(:reg_stale, "candide").stale
      advance.(1)
      assert RemoteRegistry.snapshot(:reg_stale, "candide").stale
    end
  end

  # ── Recovery cascade ──

  describe "recovery cascade" do
    test "runs ssh_check after the failure threshold and returns healthy on the next good probe" do
      {clock, advance} = fake_clock()

      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:error, :econnrefused}
      )

      MockRunner.set("ssh", [{"daemon=alive\n", 0}])

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_recovery_happy,
          remotes: [candide_remote(poll_interval_ms: 1)],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 3,
          restart_wait_ms: 1,
          backoff_schedule_ms: [5],
          clock: clock
        )

      Enum.each(1..3, fn _ ->
        :ok = RemoteRegistry.poll_now(:reg_recovery_happy)
        advance.(2)
      end)

      degraded = RemoteRegistry.snapshot(:reg_recovery_happy, "candide")
      assert degraded.recovery.state == :degraded
      assert degraded.recovery.attempt == 1

      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:ok, snapshot_with_running(["work/recovered"])}
      )

      :ok = RemoteRegistry.poll_now(:reg_recovery_happy)
      advance.(2)
      :ok = RemoteRegistry.poll_now(:reg_recovery_happy)

      healed = RemoteRegistry.snapshot(:reg_recovery_happy, "candide")
      refute healed.stale
      assert healed.recovery.state == :healthy
      assert healed.recovery.attempt == 0
      assert get_in(healed, [:snapshot, "eligible"]) == [%{"fiber_id" => "work/recovered"}]

      assert [{"ssh", _}] = MockRunner.calls()
    end

    defp recovery_at_ssh_check(name, responses, opts \\ []) do
      MockClient.set("http://localhost:4001/api/v1/state", {:error, {:http_status, 503}})
      MockRunner.set("ssh", responses)

      # A 1 ms cadence lets every poll_now probe; a minute's staleness keeps a
      # poll's answer fresh however long a loaded host takes to read it back.
      remote = candide_remote(poll_interval_ms: 1, stale_multiplier: 60_000)

      {:ok, _pid} =
        RemoteRegistry.start_link(
          Keyword.merge(
            [
              name: name,
              remotes: [remote],
              client: MockClient,
              runner: MockRunner,
              auto_poll: false,
              tick_interval_ms: 60_000,
              failure_threshold: 1,
              restart_wait_ms: 60_000
            ],
            opts
          )
        )

      # Failed HTTP poll, then SSH health check.
      Enum.each(1..2, fn _ -> :ok = RemoteRegistry.poll_now(name) end)
    end

    test "a healthy supervised daemon needs no tmux session" do
      recovery_at_ssh_check(:reg_supervised, [{"daemon=alive\n", 0}], restart_wait_ms: 1)

      entry = RemoteRegistry.snapshot(:reg_supervised, "candide")
      assert entry.recovery.last_action == "remote daemon alive; waiting for route"

      {"ssh", args} =
        Enum.find(MockRunner.calls(), fn {command, args} ->
          command == "ssh" and Enum.any?(args, &String.contains?(&1, "ps -u"))
        end)

      refute List.last(args) =~ "tmux"
      refute List.last(args) =~ "shuttle-launch"

      assert {"daemon=alive\n", 0} =
               System.cmd("/bin/sh", [
                 "-c",
                 "id() { echo test; }; ps() { echo beam.smp; }; " <> List.last(args)
               ])

      MockClient.set("http://localhost:4001/api/v1/state", {:ok, snapshot_with_running([])})
      Process.sleep(2)
      :ok = RemoteRegistry.poll_now(:reg_supervised)
      assert RemoteRegistry.snapshot(:reg_supervised, "candide").recovery.state == :healthy
      assert [{"ssh", _}] = MockRunner.calls()
    end

    test "passive probes continue while recovery waits between actions" do
      recovery_at_ssh_check(:reg_recovery_passive, [{"daemon=alive\n", 0}],
        restart_wait_ms: 60_000
      )

      :ok = RemoteRegistry.poll_now(:reg_recovery_passive)
      waiting = RemoteRegistry.snapshot(:reg_recovery_passive, "candide")
      assert waiting.recovery.state == :reviving
      assert waiting.recovery.last_action == "remote daemon alive; waiting for route"
      assert waiting.last_error == {:http_status, 503}
      assert [{"ssh", _}] = MockRunner.calls()
    end

    test "a live daemon behind a broken route reaches backoff and trips" do
      {clock, advance} = fake_clock()
      MockClient.set("http://localhost:4001/api/v1/state", {:error, :econnrefused})
      MockRunner.set("ssh", List.duplicate({"daemon=alive\n", 0}, 100))

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_live_route,
          clock: clock,
          trip_threshold: 2,
          backoff_schedule_ms: [10],
          restart_wait_ms: 10,
          remotes: [candide_remote(poll_interval_ms: 1)],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1
        )

      Enum.each(1..2, fn _ ->
        advance.(20)
        :ok = RemoteRegistry.poll_now(:reg_live_route)
      end)

      waiting = RemoteRegistry.snapshot(:reg_live_route, "candide").recovery
      assert waiting.last_action == "remote daemon alive; waiting for route"

      advance.(20)
      :ok = RemoteRegistry.poll_now(:reg_live_route)
      assert RemoteRegistry.snapshot(:reg_live_route, "candide").recovery.state == :unreachable

      Enum.each(1..4, fn _ ->
        advance.(20)
        :ok = RemoteRegistry.poll_now(:reg_live_route)
      end)

      recovery = RemoteRegistry.snapshot(:reg_live_route, "candide").recovery
      assert recovery.state == :tripped
      assert recovery.attempt == 2
      assert Enum.count(MockRunner.calls(), &(elem(&1, 0) == "ssh")) == 2
    end

    test "a bound daemon with readiness-gated state waits through boot" do
      recovery_at_ssh_check(:reg_booting, [{"daemon=alive\n", 0}], restart_wait_ms: 20)

      assert RemoteRegistry.snapshot(:reg_booting, "candide").recovery.last_action ==
               "remote daemon alive; waiting for route"

      :ok = RemoteRegistry.poll_now(:reg_booting)
      assert [{"ssh", args}] = MockRunner.calls()
      assert List.last(args) =~ "ps -u"
      assert List.last(args) =~ "-o comm="
      refute List.last(args) =~ "shuttle-launch"

      assert {"daemon=alive\n", 0} =
               System.cmd("/bin/sh", [
                 "-c",
                 "id() { echo test; }; ps() { echo beam.smp; }; " <> List.last(args)
               ])

      MockClient.set("http://localhost:4001/api/v1/state", {:ok, snapshot_with_running([])})
      Process.sleep(25)
      :ok = RemoteRegistry.poll_now(:reg_booting)
      assert RemoteRegistry.snapshot(:reg_booting, "candide").recovery.state == :healthy
      assert [{"ssh", _}] = MockRunner.calls()
    end

    test "SSH distinguishes an absent daemon from an SSH failure" do
      recovery_at_ssh_check(:reg_not_running, [{"daemon=dead\n", 0}])

      assert RemoteRegistry.snapshot(:reg_not_running, "candide").recovery.last_action ==
               "remote daemon not running; restarting"

      recovery_at_ssh_check(:reg_unknown, [{"daemon=unknown\n", 0}])
      unknown = RemoteRegistry.snapshot(:reg_unknown, "candide")
      assert unknown.recovery.state == :unreachable
      assert unknown.recovery.last_action == "daemon liveness uncertain; refusing restart"

      {"ssh", args} =
        Enum.find(MockRunner.calls(), fn {command, args} ->
          command == "ssh" and Enum.any?(args, &String.contains?(&1, "ps -u"))
        end)

      assert {"daemon=unknown\n", 0} =
               System.cmd("/bin/sh", [
                 "-c",
                 "id() { echo test; }; ps() { return 1; }; " <> List.last(args)
               ])

      refute Enum.any?(MockRunner.calls(), fn {command, args} ->
               command == "ssh" and Enum.any?(args, &String.contains?(&1, "shuttle-launch"))
             end)

      recovery_at_ssh_check(:reg_ssh_unreachable, [{"connection refused\n", 255}])
      unreachable = RemoteRegistry.snapshot(:reg_ssh_unreachable, "candide")
      assert unreachable.recovery.state == :unreachable
      assert unreachable.recovery.last_action == "ssh check failed"
    end

    # A sweep polls one remote after another. With no bound of its own a hung ssh
    # held it for the runner's 60 s, and the time read before the first poll was
    # then used for everything after it: the next remote's fresh answer was
    # already old, and the backoff had been running since before the ssh.
    test "a hung ssh holds the sweep for 20 s, and what follows uses the time after it" do
      {clock, advance} = fake_clock()
      cineca = %{candide_remote() | name: "cineca", url: "http://localhost:4002", port: 4002}
      MockClient.set(Remote.state_url(cineca), {:ok, snapshot_with_running([])})
      started = clock.()

      hang = fn opts ->
        advance.(Keyword.get(opts, :timeout_ms, 60_000))
        {"timed out", :timeout}
      end

      recovery_at_ssh_check(:reg_hung_ssh, [hang],
        remotes: [candide_remote(), cineca],
        clock: clock,
        backoff_schedule_ms: [30_000]
      )

      assert DateTime.diff(clock.(), started, :millisecond) == 20_000

      %{"candide" => hung, "cineca" => next} = RemoteRegistry.snapshots(:reg_hung_ssh)
      assert DateTime.diff(hung.recovery.next_retry_at, clock.(), :millisecond) == 30_000
      assert next.last_polled_at == clock.()
      refute next.stale
    end

    test "an SSH restart timeout re-probes the remote before entering backoff" do
      recovery_at_ssh_check(:reg_restart_timeout, [{"daemon=dead\n", 0}])
      MockRunner.set("ssh", [{"command timed out", :timeout}])

      :ok = RemoteRegistry.poll_now(:reg_restart_timeout)
      timed_out = RemoteRegistry.snapshot(:reg_restart_timeout, "candide")
      assert timed_out.recovery.state == :reviving
      assert timed_out.recovery.last_action == "SSH restart timed out; re-probing route"

      MockClient.set("http://localhost:4001/api/v1/state", {:ok, snapshot_with_running([])})
      :ok = RemoteRegistry.poll_now(:reg_restart_timeout)

      recovered = RemoteRegistry.snapshot(:reg_restart_timeout, "candide")
      assert recovered.recovery.state == :healthy
      refute recovered.stale
    end

    @tag :tmp_dir
    test "a queued restart probes again and leaves a responding daemon alone", %{tmp_dir: dir} do
      recovery_at_ssh_check(:reg_recovered_before_restart, [
        {"daemon=dead\n", 0},
        {"daemon=responding\n", 0}
      ])

      :ok = RemoteRegistry.poll_now(:reg_recovered_before_restart)

      assert RemoteRegistry.snapshot(:reg_recovered_before_restart, "candide").recovery.last_action ==
               "remote daemon responding; waiting"

      :ok = RemoteRegistry.poll_now(:reg_recovered_before_restart)
      assert [{"ssh", _}, {"ssh", args}] = MockRunner.calls()
      script = List.last(args)

      # Execute the generated guard in the shell. A live same-user BEAM
      # suppresses the launcher; a successful process scan with no BEAM allows it.
      bin = Path.join(dir, ".local/bin")
      File.mkdir_p!(bin)
      launcher = Path.join(bin, "shuttle-launch")
      File.write!(launcher, "#!/bin/sh\nRECOVERY=1\ntouch \"$HOME/launched\"\n")
      File.chmod!(launcher, 0o755)

      assert {"daemon=responding\n", 0} =
               System.cmd(
                 "/bin/sh",
                 ["-c", "id() { echo test; }; ps() { echo beam.smp; }; " <> script],
                 env: [{"HOME", dir}]
               )

      refute File.exists?(Path.join(dir, "launched"))

      assert {_, 0} =
               System.cmd(
                 "/bin/sh",
                 ["-c", "id() { echo test; }; ps() { return 0; }; " <> script],
                 env: [{"HOME", dir}]
               )

      assert File.exists?(Path.join(dir, "launched"))
    end

    @tag :tmp_dir
    test "restart guard preserves a live BEAM regardless of HTTP responsiveness", %{
      tmp_dir: dir
    } do
      MockClient.set("http://localhost:4001/api/v1/state", {:error, :econnrefused})
      MockRunner.set("ssh", [{"daemon=dead\n", 0}])

      remote = %Remote{
        candide_remote(poll_interval_ms: 1)
        | remote_port: 4001
      }

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_slow_live,
          remotes: [remote],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1
        )

      :ok = RemoteRegistry.poll_now(:reg_slow_live)
      :ok = RemoteRegistry.poll_now(:reg_slow_live)
      :ok = RemoteRegistry.poll_now(:reg_slow_live)
      [{"ssh", _check_args}, {"ssh", args}] = MockRunner.calls()
      script = List.last(args)

      bin = Path.join(dir, ".local/bin")
      File.mkdir_p!(bin)
      launcher = Path.join(bin, "shuttle-launch")
      File.write!(launcher, "#!/bin/sh\nRECOVERY=1\ntouch \"$HOME/launched\"\n")
      File.chmod!(launcher, 0o755)

      assert {"daemon=responding\n", 0} =
               System.cmd(
                 "/bin/sh",
                 ["-c", "id() { echo test; }; ps() { echo beam.smp; }; " <> script],
                 env: [{"HOME", dir}]
               )

      refute File.exists?(Path.join(dir, "launched"))
    end

    test "escalates through SSH check, remote restart, and backoff" do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:error, :econnrefused}
      )

      MockRunner.set("ssh", [
        {"daemon=dead\n", 0},
        {"restart requested\n", 0}
      ])

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_recovery_backoff,
          remotes: [candide_remote(poll_interval_ms: 1)],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 3,
          restart_wait_ms: 1,
          backoff_schedule_ms: [2]
        )

      Enum.each(1..3, fn _ ->
        :ok = RemoteRegistry.poll_now(:reg_recovery_backoff)
        Process.sleep(2)
      end)

      :ok = RemoteRegistry.poll_now(:reg_recovery_backoff)
      :ok = RemoteRegistry.poll_now(:reg_recovery_backoff)
      Process.sleep(2)
      :ok = RemoteRegistry.poll_now(:reg_recovery_backoff)

      unreachable = RemoteRegistry.snapshot(:reg_recovery_backoff, "candide")
      assert unreachable.recovery.state == :unreachable
      assert unreachable.recovery.attempt == 1
      assert %DateTime{} = unreachable.recovery.next_retry_at
      assert unreachable.recovery.last_action == "probe after remote restart failed"

      calls = MockRunner.calls()
      assert Enum.map(calls, &elem(&1, 0)) == ["ssh", "ssh"]

      assert Enum.any?(calls, fn {command, args} ->
               command == "ssh" and Enum.any?(args, &String.contains?(&1, "ps -u"))
             end)

      # The SSH revive prefers the source checkout's current launcher and
      # falls back to the installed copy for a fetched release. The launcher
      # owns session teardown, so restart_remote ships no tmux kill-session.
      assert Enum.any?(calls, fn {command, args} ->
               command == "ssh" and
                 Enum.any?(args, fn arg ->
                   String.contains?(arg, "head -n 1 \"$HOME/.shuttle/repo\"") and
                     String.contains?(arg, "\"$repo/bin/shuttle-launch\"") and
                     String.contains?(arg, "\"$HOME/.local/bin/shuttle-launch\"") and
                     not String.contains?(arg, "tmux ") and
                     not String.contains?(arg, "kill-session")
                 end)
             end)

      Process.sleep(3)
      :ok = RemoteRegistry.poll_now(:reg_recovery_backoff)

      restarted = RemoteRegistry.snapshot(:reg_recovery_backoff, "candide")
      assert restarted.recovery.state == :degraded
      assert restarted.recovery.attempt == 2
      assert restarted.recovery.last_action == "backoff probe failed; restarting recovery cascade"
    end
  end

  # ── Circuit breaker ──

  describe "circuit breaker" do
    # Drives the registry through one full cascade attempt ending in a
    # failed backoff probe: ssh check → restart → probe → unreachable →
    # backoff probe.
    defp run_failed_cascade(reg) do
      # ssh check (daemon dead -> restart)
      :ok = RemoteRegistry.poll_now(reg)
      # restart remote
      :ok = RemoteRegistry.poll_now(reg)
      Process.sleep(2)
      # probe after restart fails -> unreachable
      :ok = RemoteRegistry.poll_now(reg)
      Process.sleep(3)
      # backoff probe fails -> next attempt or trip
      :ok = RemoteRegistry.poll_now(reg)
    end

    defp start_breaker_registry(name, opts \\ []) do
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:error, :econnrefused}
      )

      MockRunner.set("ssh", List.duplicate({"daemon=dead\n", 0}, 100))

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: name,
          # Every poll_now probes; a poll's answer stays fresh for a minute.
          remotes: [candide_remote(poll_interval_ms: 1, stale_multiplier: 60_000)],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 3,
          trip_threshold: 2,
          restart_wait_ms: 1,
          backoff_schedule_ms: [2],
          # Most breaker tests keep driving the tripped remote with rapid
          # poll_now calls; the production floor (60s) would freeze them.
          tripped_poll_floor_ms: Keyword.get(opts, :tripped_poll_floor_ms, 1),
          # Production waits 30min before re-arming; most breaker tests want
          # the tripped state to hold still, so only the re-arm tests shorten
          # it.
          trip_cooldown_schedule_ms: Keyword.get(opts, :trip_cooldown_schedule_ms, [1_800_000])
        )
    end

    defp trip_breaker(reg) do
      # Three consecutive failures start the cascade (attempt 1).
      Enum.each(1..3, fn _ ->
        :ok = RemoteRegistry.poll_now(reg)
        Process.sleep(2)
      end)

      # Attempt 1 fails (-> attempt 2), attempt 2 fails (-> tripped).
      run_failed_cascade(reg)
      run_failed_cascade(reg)
    end

    test "trips after trip_threshold full cascade attempts" do
      start_breaker_registry(:reg_trip)
      trip_breaker(:reg_trip)

      tripped = RemoteRegistry.snapshot(:reg_trip, "candide")
      assert tripped.recovery.state == :tripped
      assert tripped.recovery.attempt == 2
      assert tripped.recovery.trip_count == 1

      # The trip schedules its own re-arm rather than parking forever.
      assert %DateTime{} = tripped.recovery.next_retry_at
      assert DateTime.compare(tripped.recovery.next_retry_at, DateTime.utc_now()) == :gt

      assert tripped.recovery.last_error =~
               "circuit tripped after 2 revive attempts; passive polling until "
    end

    test "re-arms and re-runs the cascade once the trip cooldown elapses" do
      # A one-millisecond cooldown: the very next poll finds it elapsed.
      start_breaker_registry(:reg_trip_rearm, trip_cooldown_schedule_ms: [1])
      trip_breaker(:reg_trip_rearm)
      calls_at_trip = length(MockRunner.calls())

      Process.sleep(5)
      :ok = RemoteRegistry.poll_now(:reg_trip_rearm)

      rearmed = RemoteRegistry.snapshot(:reg_trip_rearm, "candide")
      assert rearmed.recovery.state == :degraded
      assert rearmed.recovery.next_retry_at == nil
      # The attempt counter resets, so the re-armed breaker gets a full
      # cascade rather than re-tripping on its first failed rung.
      assert rearmed.recovery.attempt == 0
      assert rearmed.recovery.last_action == "trip cooldown elapsed; re-running recovery cascade"

      # And it really climbs the ladder again — launchctl/ssh actions fire.
      run_failed_cascade(:reg_trip_rearm)
      assert length(MockRunner.calls()) > calls_at_trip
    end

    test "each successive trip waits longer, and the schedule's last entry is the floor" do
      start_breaker_registry(:reg_trip_backoff, trip_cooldown_schedule_ms: [1, 1, 1_800_000])
      trip_breaker(:reg_trip_backoff)
      assert RemoteRegistry.snapshot(:reg_trip_backoff, "candide").recovery.trip_count == 1

      # Cooldown 1 elapses -> re-arm (attempt back to 0) -> the re-armed
      # cascade burns its full trip_threshold of attempts -> trip 2, which
      # draws the second cooldown.
      rearm_and_fail = fn ->
        Process.sleep(5)
        :ok = RemoteRegistry.poll_now(:reg_trip_backoff)
        Enum.each(1..3, fn _ -> run_failed_cascade(:reg_trip_backoff) end)
      end

      rearm_and_fail.()
      assert RemoteRegistry.snapshot(:reg_trip_backoff, "candide").recovery.trip_count == 2

      # Cooldown 2 elapses the same way; trip 3 runs off the end of the
      # schedule and takes the last (widest) entry — never a give-up.
      rearm_and_fail.()

      third = RemoteRegistry.snapshot(:reg_trip_backoff, "candide")
      assert third.recovery.state == :tripped
      assert third.recovery.trip_count == 3
      assert DateTime.diff(third.recovery.next_retry_at, DateTime.utc_now()) > 1_000
    end

    test "takes no recovery actions while tripped but keeps passive polling" do
      start_breaker_registry(:reg_trip_passive)
      trip_breaker(:reg_trip_passive)

      calls_at_trip = length(MockRunner.calls())

      Enum.each(1..5, fn _ ->
        Process.sleep(2)
        :ok = RemoteRegistry.poll_now(:reg_trip_passive)
      end)

      candide = RemoteRegistry.snapshot(:reg_trip_passive, "candide")
      # Still tripped, still observing the remote (passive probe ran and
      # recorded its failure) — but no launchctl / ssh actions fired.
      assert candide.recovery.state == :tripped
      assert candide.last_error == :econnrefused
      assert length(MockRunner.calls()) == calls_at_trip
    end

    test "auto-heals when a passive probe succeeds" do
      start_breaker_registry(:reg_trip_heal)
      trip_breaker(:reg_trip_heal)

      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:ok, snapshot_with_running(["work/back"])}
      )

      Process.sleep(2)
      :ok = RemoteRegistry.poll_now(:reg_trip_heal)

      healed = RemoteRegistry.snapshot(:reg_trip_heal, "candide")
      refute healed.stale
      assert healed.recovery.state == :healthy
      assert healed.recovery.attempt == 0
      assert healed.recovery.trip_count == 0
      assert healed.recovery.last_error == nil
    end

    test "tripped polling is decimated to the tripped_poll_floor_ms" do
      start_breaker_registry(:reg_trip_decimate, tripped_poll_floor_ms: 60_000)
      trip_breaker(:reg_trip_decimate)

      # The remote comes back up — but the last (failed) passive attempt was
      # moments ago, so the decimated cadence skips the probe entirely: the
      # remote stays tripped and stale instead of healing on the next tick.
      MockClient.set(
        "http://localhost:4001/api/v1/state",
        {:ok, snapshot_with_running(["work/back"])}
      )

      Process.sleep(2)
      :ok = RemoteRegistry.poll_now(:reg_trip_decimate)

      still_tripped = RemoteRegistry.snapshot(:reg_trip_decimate, "candide")
      assert still_tripped.recovery.state == :tripped
      assert still_tripped.stale
    end

    test "reset_breaker/2 re-runs the cascade once, then re-trips" do
      start_breaker_registry(:reg_trip_reset)

      assert RemoteRegistry.reset_breaker(:reg_trip_reset, "nope") == {:error, :unknown_remote}
      assert RemoteRegistry.reset_breaker(:reg_trip_reset, "candide") == {:error, :not_tripped}

      trip_breaker(:reg_trip_reset)
      calls_at_trip = length(MockRunner.calls())

      assert RemoteRegistry.reset_breaker(:reg_trip_reset, "candide") == :ok

      reset = RemoteRegistry.snapshot(:reg_trip_reset, "candide")
      assert reset.recovery.state == :degraded

      assert reset.recovery.last_action ==
               "recovery manually reset; re-running cascade"

      # The re-run cascade fires real actions again, and — attempt count
      # preserved — a single failed cascade trips the breaker anew.
      run_failed_cascade(:reg_trip_reset)

      retripped = RemoteRegistry.snapshot(:reg_trip_reset, "candide")
      assert retripped.recovery.state == :tripped
      assert length(MockRunner.calls()) > calls_at_trip
    end

    test "reset_breaker/2 restarts recovery from unreachable" do
      recovery_at_ssh_check(:reg_reset_unreachable, [{"daemon=unknown\n", 0}],
        backoff_schedule_ms: [60_000]
      )

      assert RemoteRegistry.snapshot(:reg_reset_unreachable, "candide").recovery.state ==
               :unreachable

      assert RemoteRegistry.reset_breaker(:reg_reset_unreachable, "candide") == :ok

      reset = RemoteRegistry.snapshot(:reg_reset_unreachable, "candide")
      assert reset.recovery.state == :degraded
      assert reset.recovery.last_action == "recovery manually reset; re-running cascade"
    end

    test "a successful passive probe clears unreachable before its backoff expires" do
      recovery_at_ssh_check(:reg_unreachable_passive, [{"daemon=unknown\n", 0}],
        backoff_schedule_ms: [60_000]
      )

      assert RemoteRegistry.snapshot(:reg_unreachable_passive, "candide").recovery.state ==
               :unreachable

      MockClient.set("http://localhost:4001/api/v1/state", {:ok, snapshot_with_running([])})
      Process.sleep(2)
      :ok = RemoteRegistry.poll_now(:reg_unreachable_passive)

      healed = RemoteRegistry.snapshot(:reg_unreachable_passive, "candide")
      assert healed.recovery.state == :healthy
      refute healed.stale
    end
  end

  # ── Module fallback when registry isn't running ──

  describe "graceful absence" do
    test "snapshot/2 returns nil when registry is not started" do
      # Use a name we know isn't registered.
      assert RemoteRegistry.snapshot(:reg_does_not_exist, "candide") == nil
    end
  end

  # ── Fleet identity: ssh destination and remote addressing ──

  describe "remote addressing" do
    test "ssh commands target the explicit `ssh` destination rather than `name`" do
      MockClient.set("http://localhost:4001/api/v1/state", {:error, :econnrefused})
      MockRunner.set("ssh", [{"daemon=alive\n", 0}])

      remote = %Remote{
        candide_remote(poll_interval_ms: 1)
        | ssh: "candide-login"
      }

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_ssh_alias,
          remotes: [remote],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1
        )

      Enum.each(1..2, fn _ ->
        :ok = RemoteRegistry.poll_now(:reg_ssh_alias)
        Process.sleep(2)
      end)

      calls = MockRunner.calls()
      refute Enum.any?(calls, fn {cmd, _} -> cmd == "launchctl" end)

      assert Enum.any?(calls, fn {cmd, args} -> cmd == "ssh" and "candide-login" in args end),
             "ssh must target the ssh destination, got #{inspect(calls)}"
    end

    test "restarting a remote at its own address revives the far-side transport too" do
      # A daemon that is alive behind a dead mesh-VPN agent is exactly as
      # unreachable as a dead one. A loopback-forwarded remote must NOT get one
      # started as a side effect — see the sibling assertion below.
      MockClient.set("https://hub-a.example.ts.net/api/v1/state", {:error, :econnrefused})
      MockRunner.set("ssh", [{"daemon=dead\n", 0}])

      remote = %Remote{
        name: "hub-a",
        url: "https://hub-a.example.ts.net",
        ssh: "hub-a-login",
        poll_interval_ms: 1,
        request_timeout_ms: 100,
        stale_multiplier: 2
      }

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_revive_transport,
          remotes: [remote],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1,
          restart_wait_ms: 1
        )

      Enum.each(1..3, fn _ ->
        :ok = RemoteRegistry.poll_now(:reg_revive_transport)
        Process.sleep(2)
      end)

      scripts = for {"ssh", args} <- MockRunner.calls(), do: List.last(args)

      assert Enum.any?(scripts, &String.contains?(&1, "tailscaled-launch")),
             "the restart must revive the far-side transport, got #{inspect(scripts)}"

      assert Enum.any?(scripts, &String.contains?(&1, "shuttle-launch")),
             "and still revive the daemon, got #{inspect(scripts)}"
    end

    test "a live daemon behind a dead far-side transport gets the transport revived" do
      MockClient.set("https://hub-a.example.ts.net/api/v1/state", {:error, :econnrefused})
      MockRunner.set("ssh", [{"daemon=alive\n", 0}])

      remote = %Remote{
        name: "hub-a",
        url: "https://hub-a.example.ts.net",
        ssh: "hub-a-login",
        poll_interval_ms: 1,
        request_timeout_ms: 100,
        stale_multiplier: 2
      }

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_alive_dead_transport,
          remotes: [remote],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1,
          restart_wait_ms: 60_000
        )

      Enum.each(1..3, fn _ ->
        :ok = RemoteRegistry.poll_now(:reg_alive_dead_transport)
        Process.sleep(2)
      end)

      scripts = for {"ssh", args} <- MockRunner.calls(), do: List.last(args)

      assert Enum.any?(scripts, &String.contains?(&1, "tailscaled-launch")),
             "ssh finding the daemon alive must still revive the far-side transport, got #{inspect(scripts)}"

      refute Enum.any?(scripts, &String.contains?(&1, "shuttle-launch")),
             "a live daemon is never restarted"

      assert RemoteRegistry.snapshot(:reg_alive_dead_transport, "hub-a").recovery.last_action ==
               "remote daemon alive; waiting for route"
    end

    test "restarting a loopback-forwarded remote touches only the daemon" do
      MockClient.set("http://localhost:4001/api/v1/state", {:error, :econnrefused})
      MockRunner.set("ssh", [{"daemon=dead\n", 0}])

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_revive_loopback,
          remotes: [candide_remote(poll_interval_ms: 1)],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1,
          restart_wait_ms: 1
        )

      Enum.each(1..3, fn _ ->
        :ok = RemoteRegistry.poll_now(:reg_revive_loopback)
        Process.sleep(2)
      end)

      scripts = for {"ssh", args} <- MockRunner.calls(), do: List.last(args)

      assert length(scripts) >= 2,
             "the cascade should have reached both ssh_check and restart_remote"

      refute Enum.any?(scripts, &String.contains?(&1, "tailscaled-launch")),
             "a loopback-forwarded remote must not revive a far-side VPN agent"
    end

    test "the ssh health check asks a socket remote's daemon over its socket" do
      MockClient.set("http://127.0.0.1:4001/api/v1/state", {:error, :econnrefused})
      MockRunner.set("ssh", [{"daemon=alive\n", 0}])

      remote = %Remote{
        name: "hub-a",
        url: "http://127.0.0.1:4001",
        port: 4001,
        remote_port: 0,
        remote_socket: "/srv/shuttle/sock/daemon.sock",
        poll_interval_ms: 1,
        request_timeout_ms: 100,
        stale_multiplier: 2
      }

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_socket_ssh_check,
          remotes: [remote],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1,
          restart_wait_ms: 1,
          backoff_schedule_ms: [2]
        )

      Enum.each(1..2, fn _ ->
        :ok = RemoteRegistry.poll_now(:reg_socket_ssh_check)
        Process.sleep(2)
      end)

      scripts = for {"ssh", args} <- MockRunner.calls(), do: List.last(args)
      assert [script | _] = scripts

      assert script =~ "ps -u"

      refute script =~ "127.0.0.1:0"
    end

    test "a url remote with no ssh just reports stale" do
      # The mesh-VPN shape: reached over https and the fleet named no ssh
      # destination. Every step of the cascade is a shell command this host has
      # no standing to run, so it must run none of them — guessing that the
      # routing name resolves as an ssh host would fail on every backoff and
      # bury the real reason under ssh errors.
      MockClient.set("https://hub-a.example.ts.net/api/v1/state", {:error, :econnrefused})

      remote = %Remote{
        name: "hub-a",
        url: "https://hub-a.example.ts.net",
        poll_interval_ms: 1,
        request_timeout_ms: 100,
        stale_multiplier: 2
      }

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_no_recovery_path,
          remotes: [remote],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 1
        )

      Enum.each(1..3, fn _ ->
        :ok = RemoteRegistry.poll_now(:reg_no_recovery_path)
        Process.sleep(2)
      end)

      assert MockRunner.calls() == [],
             "nothing to shell for a remote with no ssh path"

      entry = RemoteRegistry.snapshot(:reg_no_recovery_path, "hub-a")
      assert entry.stale
      assert entry.recovery.state == :unreachable
      assert entry.recovery.last_action == "no ssh path to this remote; reporting stale"
    end
  end

  # ── Live fleet reload ──

  describe "fleet reload" do
    setup do
      dir = Path.join(System.tmp_dir!(), "reg-fleet-#{System.unique_integer([:positive])}")
      File.mkdir_p!(dir)
      path = Path.join(dir, "remotes.json")

      Shuttle.Test.Env.put_env("SHUTTLE_REMOTES_FILE", path)
      Shuttle.Test.Env.delete_app_env(:remotes)
      on_exit(fn -> File.rm_rf(dir) end)

      {:ok, path: path}
    end

    # Through the daemon's own document writer, which drops the snapshot the
    # registry caches for a second, so the next reload reads the new fleet.
    defp write_fleet(path, entries) do
      Shuttle.RuntimeDocuments.change(path, fn ->
        File.write!(path, Jason.encode!(%{"version" => 1, "remotes" => entries}))
      end)
    end

    test "an empty boot keeps ticking and discovers a later fleet-file peer", %{path: path} do
      write_fleet(path, [])
      url = "http://127.0.0.1:4002/api/v1/state"

      MockClient.set(
        url,
        {:ok,
         Jason.encode!(%{
           "host" => "cineca",
           "eligible" => [%{"fiber_id" => "late-peer"}],
           "blocked" => [],
           "retrying" => []
         })}
      )

      {:ok, pid} =
        RemoteRegistry.start_link(
          name: :reg_empty_boot_discovery,
          client: MockClient,
          runner: MockRunner,
          auto_poll: true,
          tick_interval_ms: 5
        )

      write_fleet(path, [%{"name" => "cineca", "port" => 4002, "poll_interval_ms" => 60_000}])

      # The probe's answer lands after the call that fetched it.
      wait_until(fn -> match?(%{"cineca" => %{stale: false}}, RemoteRegistry.snapshots(pid)) end)

      assert %{"cineca" => %{snapshot: %{"host" => "cineca"}, stale: false}} =
               RemoteRegistry.snapshots(pid)

      assert MockClient.calls(url) == 1
    end

    test "an added remote is initialized and an existing one keeps its recovery state",
         %{path: path} do
      # A long poll interval freezes the existing origin after its first failed
      # probe: it is not due again, so anything that changes about it across the
      # reload is the reload's doing.
      write_fleet(path, [%{"name" => "candide", "port" => 4001, "poll_interval_ms" => 60_000}])
      MockClient.set("http://127.0.0.1:4001/api/v1/state", {:error, :econnrefused})

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_fleet_add,
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000,
          failure_threshold: 5
        )

      :ok = RemoteRegistry.poll_now(:reg_fleet_add)
      before = RemoteRegistry.snapshot(:reg_fleet_add, "candide")
      assert before.last_error == :econnrefused

      write_fleet(path, [
        %{"name" => "candide", "port" => 4001, "poll_interval_ms" => 60_000},
        %{"name" => "cineca", "port" => 4002, "poll_interval_ms" => 60_000}
      ])

      MockClient.set("http://127.0.0.1:4002/api/v1/state", {:ok, snapshot_with_running(["b"])})
      :ok = RemoteRegistry.poll_now(:reg_fleet_add)

      snapshots = RemoteRegistry.snapshots(:reg_fleet_add)

      # The added remote was initialized and polled on the same cycle.
      assert Map.has_key?(snapshots, "cineca")
      refute snapshots["cineca"].stale

      # The pre-existing origin kept its accumulated state — a re-initialized
      # entry would have last_error: nil, so this is the reload proving it did
      # not throw the origin's history away.
      assert snapshots["candide"].last_error == :econnrefused
      assert snapshots["candide"].recovery == before.recovery
    end

    test "a removed remote is dropped without disturbing the rest", %{path: path} do
      write_fleet(path, [
        %{"name" => "candide", "port" => 4001, "poll_interval_ms" => 1},
        %{"name" => "cineca", "port" => 4002, "poll_interval_ms" => 1}
      ])

      MockClient.set("http://127.0.0.1:4001/api/v1/state", {:ok, snapshot_with_running(["a"])})
      MockClient.set("http://127.0.0.1:4002/api/v1/state", {:ok, snapshot_with_running(["b"])})

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_fleet_rm,
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000
        )

      :ok = RemoteRegistry.poll_now(:reg_fleet_rm)
      assert map_size(RemoteRegistry.snapshots(:reg_fleet_rm)) == 2

      write_fleet(path, [
        %{
          "name" => "candide",
          "port" => 4001,
          "poll_interval_ms" => 1,
          "stale_multiplier" => 60_000
        }
      ])

      :ok = RemoteRegistry.poll_now(:reg_fleet_rm)

      snapshots = RemoteRegistry.snapshots(:reg_fleet_rm)
      assert Map.keys(snapshots) == ["candide"]
      refute snapshots["candide"].stale
    end

    test "an explicit :remotes opt pins the list against the file", %{path: path} do
      write_fleet(path, [%{"name" => "from-file", "port" => 4001}])

      MockClient.set("http://localhost:4001/api/v1/state", {:ok, snapshot_with_running(["a"])})

      {:ok, _pid} =
        RemoteRegistry.start_link(
          name: :reg_fleet_pinned,
          remotes: [candide_remote()],
          client: MockClient,
          runner: MockRunner,
          auto_poll: false,
          tick_interval_ms: 60_000
        )

      write_fleet(path, [
        %{"name" => "from-file", "port" => 4001},
        %{"name" => "another", "port" => 4002}
      ])

      :ok = RemoteRegistry.poll_now(:reg_fleet_pinned)
      assert Map.keys(RemoteRegistry.snapshots(:reg_fleet_pinned)) == ["candide"]
    end
  end
end
