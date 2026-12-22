defmodule Shuttle.PollerLaunchTest do
  # The Poller: what stays answerable, and what waits, while a worker starts.
  use Shuttle.Test.PollerCase, async: true

  # A launch stops at its terminal until the test says how it goes on.
  defmodule GatedRunner do
    def cmd("tmux", ["new-session" | _] = args, opts) do
      session = Enum.at(args, Enum.find_index(args, &(&1 == "-s")) + 1)
      gate = self()
      send(Shuttle.Env.app(:launch_gate_test_pid), {:launching, session, gate})

      receive do
        {^gate, :go} -> MockRunner.cmd("tmux", args, opts)
        {^gate, :crash} -> exit(:launch_task_died)
      after
        60_000 -> raise "the test never released #{session}"
      end
    end

    def cmd(command, args, opts), do: MockRunner.cmd(command, args, opts)
  end

  setup do
    Env.put_app_env(:launch_gate_test_pid, self())
    :ok
  end

  defp start!(opts \\ []) do
    {:ok, poller} =
      start_poller!(
        Keyword.merge(
          [
            runner: GatedRunner,
            poll_interval_ms: 600_000,
            max_concurrent_workers: 0,
            felt_stores: [MockRunner.felt_root()]
          ],
          opts
        )
      )

    poller
  end

  defp fiber!(id) do
    MockRunner.set_fiber(id, make_fiber(id, %{"status" => "active"}))
    MockRunner.set_shuttle(id, "kind: oneshot\nagent: claude-sonnet\n", "active")
    id
  end

  # The launch of `id`, stopped at its terminal.
  defp launching!(id) do
    slug = Path.basename(id)

    assert_receive {:launching, session, gate}
                   when binary_part(session, 0, byte_size(slug)) == slug,
                   30_000

    gate
  end

  defp go(gate), do: send(gate, {gate, :go})

  defp dispatch(poller, id),
    do: Task.async(fn -> Poller.dispatch_fiber(poller, id, force: true) end)

  defp launches(id) do
    Enum.count(MockRunner.commands(), fn {cmd, args} ->
      cmd == "tmux" and hd(args) == "new-session" and Enum.any?(args, &(&1 =~ Path.basename(id)))
    end)
  end

  defp queued(poller), do: length(:sys.get_state(poller).launch_waiting)

  test "while one worker starts, another can be started and each answer is its own" do
    [slow, quick] = Enum.map(["tests/slow", "tests/quick"], &fiber!/1)
    poller = start!()

    first = dispatch(poller, slow)
    slow_gate = launching!(slow)
    second = dispatch(poller, quick)
    go(launching!(quick))

    assert {:ok, "quick-" <> _ = session} = Task.await(second, 30_000)
    assert %{session: ^session} = Poller.worker_status(poller, quick)
    assert Poller.worker_status(poller, slow) == nil
    assert Task.yield(first, 0) == nil

    go(slow_gate)
    assert {:ok, "slow-" <> _} = Task.await(first, 30_000)
    assert %{session: "slow-" <> _} = Poller.worker_status(poller, slow)
  end

  # Catches a second worker, and a stop that finds nobody to stop.
  test "a request for the fiber being launched waits for its worker" do
    id = fiber!("tests/twice")
    poller = start!()

    first = dispatch(poller, id)
    gate = launching!(id)
    second = dispatch(poller, id)
    assert wait_until(fn -> queued(poller) == 1 end)
    kill = Task.async(fn -> Poller.kill_session(poller, id) end)
    assert wait_until(fn -> queued(poller) == 2 end)
    go(gate)

    assert {:ok, session} = Task.await(first, 30_000)
    refute match?({:ok, _}, Task.await(second, 30_000))
    assert {:ok, _} = Task.await(kill, 30_000)
    assert launches(id) == 1
    refute session in MockRunner.tmux_sessions()
  end

  test "a launch that dies answers with why, and the Poller goes on" do
    [doomed, next] = Enum.map(["tests/doomed", "tests/next"], &fiber!/1)
    poller = start!()

    first = dispatch(poller, doomed)
    gate = launching!(doomed)
    send(gate, {gate, :crash})

    assert {:error, {:launch_crashed, why}} = Task.await(first, 30_000)
    assert why =~ "launch_task_died"

    second = dispatch(poller, next)
    go(launching!(next))
    assert {:ok, _} = Task.await(second, 30_000)
    assert poller |> :sys.get_state() |> Map.fetch!(:launches) == %{}
  end

  # Catches a cycle that starts more than its slots allow, or ends (and polls
  # again) while its own workers are still starting.
  test "a poll cycle's launches run side by side within the slots, and end the cycle" do
    ids = for n <- 1..6, do: fiber!("tests/wave#{n}")
    poller = start!(max_concurrent_workers: 5)

    gates =
      for _ <- 1..4 do
        assert_receive {:launching, "wave" <> _, gate}, 30_000
        gate
      end

    # The fifth has a slot and waits its turn; the sixth will have none.
    refute_receive {:launching, _, _}, 100
    state = :sys.get_state(poller)
    assert state.poll_check_in_progress
    cycles = state.poll_cycles

    Enum.each(gates, &go/1)
    assert_receive {:launching, "wave" <> _, last}, 30_000
    assert wait_until(fn -> map_size(:sys.get_state(poller).running) == 4 end)
    assert :sys.get_state(poller).poll_cycles == cycles

    go(last)
    assert wait_until(fn -> :sys.get_state(poller).poll_cycles == cycles + 1 end)
    assert map_size(:sys.get_state(poller).running) == 5
    refute_receive {:launching, _, _}, 100
    assert Enum.count(ids, &(launches(&1) == 1)) == 5
  end

  # Catches a fiber whose launch keeps failing holding a capped host's only slot.
  test "a launch that fails gives its slot to the next fiber of the same cycle" do
    for n <- 1..2, do: fiber!("tests/turn#{n}")
    poller = start!(max_concurrent_workers: 1)

    assert_receive {:launching, <<"turn", first, _::binary>>, gate}, 30_000
    refute_receive {:launching, _, _}, 100
    cycles = :sys.get_state(poller).poll_cycles
    send(gate, {gate, :crash})

    assert_receive {:launching, <<"turn", second, _::binary>>, gate}, 30_000
    assert second != first
    assert :sys.get_state(poller).poll_cycles == cycles
    go(gate)
    assert wait_until(fn -> :sys.get_state(poller).poll_cycles == cycles + 1 end)
  end

  # Catches a paused fiber, or a role that has just rested, started from the row
  # the sweep read before that, and a failure shown for it.
  test "a fiber paused while it waited for a slot is not started" do
    for n <- 1..2, do: fiber!("tests/turn#{n}")
    poller = start!(max_concurrent_workers: 1)

    assert_receive {:launching, <<"turn", n, _::binary>>, gate}, 30_000
    waiting = if n == ?1, do: "tests/turn2", else: "tests/turn1"
    MockRunner.set_fiber(waiting, make_fiber(waiting, %{"status" => "open"}))
    MockRunner.set_shuttle(waiting, "kind: oneshot\nagent: claude-sonnet\n", "open")
    send(gate, {gate, :crash})

    assert wait_until(fn -> :sys.get_state(poller).poll_cycles == 1 end)
    refute_received {:launching, _, _}
    refute Enum.any?(:sys.get_state(poller).dispatch_failures, &(inspect(&1) =~ waiting))
  end

  test "a hold set while a cycle is launching stops the rest of it" do
    for n <- 1..2, do: fiber!("tests/turn#{n}")
    poller = start!(max_concurrent_workers: 1)

    assert_receive {:launching, _, gate}, 30_000
    :sys.replace_state(poller, &%{&1 | reconciliation_hold: "a rollback failed"})
    send(gate, {gate, :crash})

    assert wait_until(fn -> :sys.get_state(poller).poll_cycles == 1 end)
    refute_received {:launching, _, _}
  end

  # Catches a release or a store change waiting a whole poll interval.
  test "a cycle asked for while one is launching follows it at once" do
    fiber!("tests/under-way")
    poller = start!(max_concurrent_workers: 5)
    gate = launching!("tests/under-way")

    cycles = :sys.get_state(poller).poll_cycles
    send(poller, :run_poll_cycle)
    go(gate)
    assert wait_until(fn -> :sys.get_state(poller).poll_cycles >= cycles + 2 end)
  end

  # Catches a claim or a stop kept waiting for ever by launches that overlap.
  test "a request that waits for every launch goes before launches asked for after it" do
    [early, late] = Enum.map(["tests/early", "tests/late"], &fiber!/1)
    poller = start!()

    first = dispatch(poller, early)
    gate = launching!(early)
    stop = Task.async(fn -> Poller.kill_terminal(poller, "nobody") end)
    assert wait_until(fn -> queued(poller) == 1 end)
    second = dispatch(poller, late)
    assert wait_until(fn -> queued(poller) == 2 end)
    refute_receive {:launching, _, _}, 100

    go(gate)
    assert {:ok, _} = Task.await(first, 30_000)
    late_gate = launching!(late)
    assert Task.yield(stop, 30_000)
    go(late_gate)
    assert {:ok, _} = Task.await(second, 30_000)
  end

  test "a capture sent again while its first is starting starts nothing" do
    poller = start!()
    capture = fn -> Poller.capture(poller, "look", work_dir: "/tmp", message_id: "line-1") end

    first = Task.async(capture)
    gate = launching!("capture-")
    second = Task.async(capture)
    assert wait_until(fn -> queued(poller) == 1 end)
    go(gate)

    assert {:ok, launched} = Task.await(first, 30_000)
    assert Task.await(second, 30_000) == {:ok, Map.put(launched, :duplicate, true)}
    refute_receive {:launching, _, _}, 100
  end
end
