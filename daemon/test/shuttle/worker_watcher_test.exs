defmodule Shuttle.WorkerWatcherTest do
  use ExUnit.Case, async: true

  alias Shuttle.WorkerWatcher
  alias Shuttle.Test.FiberUid

  # ── Mock Runner ──

  defmodule MockRunner do
    import Shuttle.Test.TmuxSessions

    @behaviour Shuttle.Runner

    use Agent

    def start_link(_ \\ []) do
      Agent.start_link(fn -> %{sessions: MapSet.new(), checks: 0} end, name: __MODULE__)
    end

    def reset, do: Agent.update(__MODULE__, fn _ -> %{sessions: MapSet.new(), checks: 0} end)

    def checks, do: Agent.get(__MODULE__, & &1.checks)

    def add_session(s),
      do: Agent.update(__MODULE__, &%{&1 | sessions: MapSet.put(&1.sessions, s)})

    def remove_session(s),
      do: Agent.update(__MODULE__, &%{&1 | sessions: MapSet.delete(&1.sessions, s)})

    @impl true
    def cmd("tmux", ["has-session", "-t", session], _opts) do
      sessions = Agent.get_and_update(__MODULE__, &{&1.sessions, %{&1 | checks: &1.checks + 1}})

      if tmux_session_exists?(sessions, session) do
        {"", 0}
      else
        {"can't find session", 1}
      end
    end

    def cmd(_, _, _), do: {"", 0}
  end

  # ── Held Runner ──
  # The session is there at the first check. Each later check reports itself,
  # waits for `:answer`, and finds the session gone.

  defmodule HeldRunner do
    @behaviour Shuttle.Runner

    use Agent

    def start_link(checking), do: Agent.start_link(fn -> {0, checking} end, name: __MODULE__)

    @impl true
    def cmd("tmux", ["has-session", "-t", _session], _opts) do
      case Agent.get_and_update(__MODULE__, fn {n, checking} ->
             {{n, checking}, {n + 1, checking}}
           end) do
        {0, _} ->
          {"", 0}

        {_, checking} ->
          checking.()

          receive do
            :answer -> {"can't find session", 1}
          end
      end
    end

    def cmd(_, _, _), do: {"", 0}
  end

  # ── Flakey Runner ──
  # Like MockRunner but supports injecting N transient failures: the next N
  # `tmux has-session` calls return non-zero even if the session is alive.
  # Used to test that the watcher tolerates transient check failures without
  # prematurely declaring the worker dead.

  defmodule FlakeyRunner do
    import Shuttle.Test.TmuxSessions

    @behaviour Shuttle.Runner

    use Agent

    def start_link(_ \\ []) do
      Agent.start_link(
        fn -> %{sessions: MapSet.new(), inject_failures: 0, checks: 0} end,
        name: __MODULE__
      )
    end

    def reset,
      do:
        Agent.update(__MODULE__, fn _ ->
          %{sessions: MapSet.new(), inject_failures: 0, checks: 0}
        end)

    def checks, do: Agent.get(__MODULE__, & &1.checks)
    def pending_failures, do: Agent.get(__MODULE__, & &1.inject_failures)

    def add_session(s),
      do: Agent.update(__MODULE__, &%{&1 | sessions: MapSet.put(&1.sessions, s)})

    def remove_session(s),
      do: Agent.update(__MODULE__, &%{&1 | sessions: MapSet.delete(&1.sessions, s)})

    # Make the next `n` tmux has-session calls return non-zero regardless
    # of session state. Once the counter is exhausted, normal behaviour resumes.
    def inject_failures(n),
      do: Agent.update(__MODULE__, &%{&1 | inject_failures: n})

    @impl true
    def cmd("tmux", ["has-session", "-t", session], _opts) do
      Agent.get_and_update(__MODULE__, fn state ->
        state = %{state | checks: state.checks + 1}

        cond do
          state.inject_failures > 0 ->
            # Transient failure: return non-zero even if the session is alive.
            {{"transient tmux error", 1}, %{state | inject_failures: state.inject_failures - 1}}

          tmux_session_exists?(state.sessions, session) ->
            {{"", 0}, state}

          true ->
            {{"can't find session", 1}, state}
        end
      end)
    end

    def cmd(_, _, _), do: {"", 0}
  end

  # ── Setup ──

  setup do
    start_supervised!(MockRunner)
    start_supervised!(FlakeyRunner)
    MockRunner.reset()
    FlakeyRunner.reset()
    :ok
  end

  # Poll a condition until it holds (or the attempts run out), so assertions
  # wait for the observable event (the watcher dying, a log line landing)
  # rather than guessing how long heartbeat detection takes. A ceiling of
  # ~30 s, reached only when the condition never holds: a passing test returns
  # as soon as it does, however loaded the machine.
  defp wait_until(fun, attempts \\ 1_200)
  defp wait_until(fun, 0), do: fun.()

  defp wait_until(fun, attempts) do
    if fun.() do
      true
    else
      Process.sleep(25)
      wait_until(fun, attempts - 1)
    end
  end

  # Wait until the watcher has run `n` more liveness checks than it had when
  # called. Checks are serial, so once check k+1 has started, everything check
  # k decided (an exit notice included) is already in the test's mailbox: a
  # `refute_received` after this speaks for every check before the last.
  defp await_checks(runner, n) do
    target = runner.checks() + n
    assert wait_until(fn -> runner.checks() >= target end)
  end

  # Wait until every injected failure has been consumed, then for one more
  # check, so the watcher has fully acted on the last injected failure.
  defp await_injected_consumed do
    assert wait_until(fn -> FlakeyRunner.pending_failures() == 0 end)
    await_checks(FlakeyRunner, 2)
  end

  # ── Tests ──

  test "watcher children are temporary" do
    assert WorkerWatcher.child_spec([]).restart == :temporary
  end

  test "watcher detects session death and notifies poller" do
    session = FiberUid.session("tests/haiku")
    MockRunner.add_session(session)

    {:ok, watcher} =
      WorkerWatcher.start_link(
        fiber_id: "tests/haiku",
        session: session,
        poller: self(),
        runner: MockRunner,
        heartbeat_interval_ms: 50
      )

    # A few heartbeats with the session alive: no exit message.
    await_checks(MockRunner, 3)
    refute_received {:worker_exited, _, _, _, _}

    # Kill the session
    MockRunner.remove_session(session)

    # Should receive exit notification
    assert_receive {:worker_exited, "tests/haiku", _, _, :normal_exit}

    # Watcher should have stopped
    assert wait_until(fn -> not Process.alive?(watcher) end)
  end

  test "watcher exits immediately if session does not exist on init" do
    assert {:error, :normal} =
             WorkerWatcher.start_link(
               fiber_id: "tests/missing",
               session: FiberUid.session("tests/missing"),
               poller: self(),
               runner: MockRunner,
               heartbeat_interval_ms: 50
             )

    assert_receive {:worker_exited, "tests/missing", _, _, :session_not_found}
  end

  test "stopping a watcher that is just ending by itself is a stop" do
    session = FiberUid.session("tests/ending")
    test = self()

    # The session is there when the watcher starts and gone at its first
    # heartbeat, whose check is held until the stop is waiting behind it.
    start_supervised!({HeldRunner, fn -> send(test, {:checking, self()}) end})

    {:ok, watcher} =
      WorkerWatcher.start_link(
        fiber_id: "tests/ending",
        session: session,
        poller: self(),
        runner: HeldRunner,
        heartbeat_interval_ms: 1,
        max_consecutive_failures: 1
      )

    assert_receive {:checking, ^watcher}, 5_000

    stop = Task.async(fn -> WorkerWatcher.stop(watcher) end)

    assert wait_until(fn ->
             {:message_queue_len, waiting} = Process.info(watcher, :message_queue_len)
             waiting > 0
           end)

    send(watcher, :answer)

    assert Task.await(stop) == :ok
    assert_receive {:worker_exited, "tests/ending", ^watcher, ^session, :normal_exit}
    assert WorkerWatcher.stop(watcher) == :ok
  end

  test "watcher can be stopped gracefully" do
    session = FiberUid.session("tests/haiku")
    MockRunner.add_session(session)

    {:ok, watcher} =
      WorkerWatcher.start_link(
        fiber_id: "tests/haiku",
        session: session,
        poller: self(),
        runner: MockRunner,
        heartbeat_interval_ms: 50
      )

    assert Process.alive?(watcher)
    WorkerWatcher.stop(watcher)
    assert wait_until(fn -> not Process.alive?(watcher) end)
  end

  # ── Flake robustness tests ─────────────────────────────────────────────────
  # Liveness is classified three ways by Shuttle.Terminal (see terminal_test.exs): exit 0
  # is :alive, tmux's own absence message ("can't find session") is :gone, and any
  # OTHER non-zero is :unknown. Only :gone counts toward death; :unknown is an
  # inconclusive read (server hiccup, PATH, fork-under-load) that must NEVER kill
  # a live worker — the false-kill that re-dispatches a healthy fiber and drives
  # the resume storm. FlakeyRunner's injected "transient tmux error" is :unknown;
  # removing the session yields "can't find session" → :gone.

  test "watcher survives transient tmux failures without declaring worker dead" do
    session = FiberUid.session("tests/flaky")
    FlakeyRunner.add_session(session)

    {:ok, watcher} =
      WorkerWatcher.start_link(
        fiber_id: "tests/flaky",
        session: session,
        poller: self(),
        runner: FlakeyRunner,
        heartbeat_interval_ms: 50,
        # 3 consecutive failures required to declare the worker dead.
        max_consecutive_failures: 3
      )

    # Inject 2 transient failures — below the threshold of 3.
    # The session is still alive in FlakeyRunner.sessions.
    FlakeyRunner.inject_failures(2)

    await_injected_consumed()

    # Watcher should NOT have exited: 2 < max_consecutive_failures.
    refute_received {:worker_exited, _, _, _, _}
    assert Process.alive?(watcher)

    # Now truly remove the session (sustained failure).
    FlakeyRunner.remove_session(session)

    # Now the watcher should declare the worker dead.
    assert_receive {:worker_exited, "tests/flaky", _, _, :normal_exit}
    assert wait_until(fn -> not Process.alive?(watcher) end)
  end

  test "inconclusive (:unknown) checks never declare death, even well past the threshold" do
    # The stronger guarantee: an inconclusive read is not a death signal AT ALL,
    # so far more than max_consecutive_failures of them in a row still can't kill
    # a live worker. Removing Shuttle.Terminal's :unknown carve-out (treating any
    # non-zero as death) re-arms the false-kill-then-resume storm.
    session = FiberUid.session("tests/inconclusive")
    FlakeyRunner.add_session(session)

    {:ok, watcher} =
      WorkerWatcher.start_link(
        fiber_id: "tests/inconclusive",
        session: session,
        poller: self(),
        runner: FlakeyRunner,
        heartbeat_interval_ms: 20,
        max_consecutive_failures: 3
      )

    # 12 inconclusive checks in a row — 4× the death threshold.
    FlakeyRunner.inject_failures(12)
    await_injected_consumed()

    refute_received {:worker_exited, _, _, _, _}
    assert Process.alive?(watcher)

    # A confirmed absence still kills it, proving death detection is intact.
    FlakeyRunner.remove_session(session)
    assert_receive {:worker_exited, "tests/inconclusive", _, _, :normal_exit}
    assert wait_until(fn -> not Process.alive?(watcher) end)
  end

  test "watcher resets failure counter after recovery" do
    session = FiberUid.session("tests/recover")
    FlakeyRunner.add_session(session)

    {:ok, watcher} =
      WorkerWatcher.start_link(
        fiber_id: "tests/recover",
        session: session,
        poller: self(),
        runner: FlakeyRunner,
        heartbeat_interval_ms: 50,
        max_consecutive_failures: 3
      )

    # Inject 2 transient failures, then let it recover.
    FlakeyRunner.inject_failures(2)
    await_injected_consumed()

    # Still alive after 2 failures and recovery.
    refute_received {:worker_exited, _, _, _, _}
    assert Process.alive?(watcher)

    # Now inject 2 more failures — the counter must have reset to 0 after
    # the recovery, so 2 < 3 is still safe.
    FlakeyRunner.inject_failures(2)
    await_injected_consumed()

    refute_received {:worker_exited, _, _, _, _}
    assert Process.alive?(watcher)

    # Sustained failure: remove session so all future checks fail.
    FlakeyRunner.remove_session(session)

    assert_receive {:worker_exited, "tests/recover", _, _, :normal_exit}
    assert wait_until(fn -> not Process.alive?(watcher) end)
  end

  # Regression: WorkerWatcher used to capture self() (a pid) at start time
  # via Poller.start_watcher's `poller: self()` opt. If the Poller's
  # supervisor restarted that process, the watcher's stored pid went stale,
  # `send/2` to a dead pid was silently dropped, and `state.running` ghosted
  # forever. The fix in Poller.init/1 captures the registered name (atom)
  # into State.self_ref and passes that as `:poller`; `send/2` resolves the
  # atom at delivery time.
  # See [[ai-futures/shuttle/finding-ghost-workers-stuck-running]].
  test "watcher accepts a registered atom as :poller and delivers via name" do
    session = FiberUid.session("tests/named-poller")
    MockRunner.add_session(session)

    # Register the test process under a unique name so send/2 can resolve it
    # by atom — mirroring how production passes Shuttle.Poller (the registered
    # name of the running daemon) rather than its pid.
    name = :"watcher_named_poller_#{System.unique_integer([:positive])}"
    Process.register(self(), name)

    {:ok, watcher} =
      WorkerWatcher.start_link(
        fiber_id: "tests/named-poller",
        session: session,
        poller: name,
        runner: MockRunner,
        heartbeat_interval_ms: 50
      )

    MockRunner.remove_session(session)

    assert_receive {:worker_exited, "tests/named-poller", _, _, :normal_exit}
    assert wait_until(fn -> not Process.alive?(watcher) end)
  end

  test "a watcher ends with its Poller instead of probing beside its successor's" do
    session = FiberUid.session("tests/dead-poller")
    MockRunner.add_session(session)
    poller = spawn(fn -> Process.sleep(:infinity) end)

    {:ok, watcher} =
      WorkerWatcher.start_link(
        fiber_id: "tests/dead-poller",
        session: session,
        poller: poller,
        runner: MockRunner
      )

    ref = Process.monitor(watcher)
    Process.exit(poller, :kill)
    assert_receive {:DOWN, ^ref, :process, ^watcher, :normal}, 1_000
  end
end
