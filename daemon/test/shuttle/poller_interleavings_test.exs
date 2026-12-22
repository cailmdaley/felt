defmodule Shuttle.PollerInterleavingsTest do
  # Launches, stops, exits and polls in random orders, against a terminal whose
  # commands take a random time: whatever order they finish in, a fiber has at
  # most one worker, the poll starts none past the limit, and the Poller ends up
  # tracking exactly the workers that are there.
  use Shuttle.Test.PollerCase, async: true
  use ExUnitProperties

  alias Shuttle.Poller.Operations

  @limit 2
  @fibers for n <- 1..4, do: "tests/interleaved-#{n}"

  # A terminal that notes what a launch must never do. Its own account of the
  # live sessions changes in one step with each launch and stop, in the process
  # that keeps it: a Poller that dies takes its operations with it at any point.
  defmodule Terminal do
    alias Shuttle.Test.FeltStoreRunner, as: MockRunner

    @refused 10

    def start!(limit), do: Shuttle.Env.app(:terminal_notes) |> reset(limit)

    def reset(notes, limit),
      do: Agent.update(notes, fn _ -> %{live: MapSet.new(), limit: limit, wrong: []} end)

    def cmd("tmux", ["new-session" | _] = args, opts) do
      Process.sleep(:rand.uniform(12) - 1)

      if :rand.uniform(100) <= @refused do
        {"launch refused", 1}
      else
        noting(&launched(&1, Enum.at(args, 3)), fn -> MockRunner.cmd("tmux", args, opts) end)
      end
    end

    def cmd("tmux", ["kill-session" | _] = args, opts) do
      Process.sleep(:rand.uniform(12) - 1)
      session = args |> Enum.at(2) |> String.trim_leading("=")
      noting(&gone(&1, session), fn -> MockRunner.cmd("tmux", args, opts) end)
    end

    def cmd(command, args, opts) do
      if :rand.uniform(4) == 1, do: Process.sleep(1)
      MockRunner.cmd(command, args, opts)
    end

    # A worker ends by itself.
    def end_session(session),
      do: noting(&gone(&1, session), fn -> MockRunner.remove_tmux_session(session) end)

    def live, do: Agent.get(notes(), & &1.live)
    def wrong, do: Agent.get(notes(), & &1.wrong)

    defp noting(note, change) do
      callers = Shuttle.Env.callers()

      Agent.get_and_update(notes(), fn notes ->
        Shuttle.Env.adopt_callers(callers)
        {change.(), note.(notes)}
      end)
    end

    defp launched(notes, session) do
      live = MapSet.put(notes.live, session)

      wrong =
        cond do
          session in notes.live -> ["a second worker in #{session}"]
          MapSet.size(live) > notes.limit -> ["#{MapSet.size(live)} workers"]
          true -> []
        end

      %{notes | live: live, wrong: wrong ++ notes.wrong}
    end

    defp gone(notes, session), do: %{notes | live: MapSet.delete(notes.live, session)}

    defp notes, do: Shuttle.Env.app(:terminal_notes)
  end

  # Holds the launch or stop of one session until the test lets it go.
  defmodule HeldRunner do
    alias Shuttle.Test.FeltStoreRunner, as: MockRunner

    def cmd("tmux", [verb | _] = args, opts) when verb in ["new-session", "kill-session"] do
      {held, test} = Shuttle.Env.app(:held)

      if Enum.any?(args, &(String.trim_leading(&1, "=") == held)) do
        send(test, {:held, verb, self()})
        receive(do: (:go -> :ok))
      end

      MockRunner.cmd("tmux", args, opts)
    end

    def cmd(command, args, opts), do: MockRunner.cmd(command, args, opts)
  end

  # Fails to launch one session: tmux says no, or the launch crashes.
  defmodule RefusingRunner do
    alias Shuttle.Test.FeltStoreRunner, as: MockRunner

    def cmd("tmux", ["new-session" | _] = args, opts) do
      {session, how} = Shuttle.Env.app(:refused)

      case {session in args, how} do
        {true, :fails} -> {"no", 1}
        {true, :crashes} -> exit(:launch_broke)
        _ -> MockRunner.cmd("tmux", args, opts)
      end
    end

    def cmd(command, args, opts), do: MockRunner.cmd(command, args, opts)
  end

  setup do
    Env.put_app_env(:terminal_notes, start_supervised!({Agent, fn -> nil end}))
    :ok
  end

  defp steps(kinds) do
    list_of(
      tuple({frequency(kinds), member_of(@fibers), member_of([0, 0, 1, 5, 20])}),
      min_length: 30,
      max_length: 50
    )
  end

  defp acts, do: [{6, constant(:dispatch)} | unasked()]

  defp unasked do
    [
      {3, constant(:kill)},
      {2, constant(:close)},
      {2, constant(:reopen)},
      {1, constant(:rest)},
      {1, constant(:resume)},
      {3, constant(:exit)},
      {2, constant(:vanish)},
      {4, constant(:poll)}
    ]
  end

  defp open_poller! do
    start_poller!(
      name: nil,
      runner: Terminal,
      poll_interval_ms: 60_000,
      max_concurrent_workers: @limit,
      felt_stores: [MockRunner.felt_root()]
    )
    |> elem(1)
  end

  defp prepare!(limit) do
    MockRunner.reset()
    Terminal.start!(limit)
    rm_rf_settled!(Shuttle.Env.get("SHUTTLE_DATA_DIR"))
    File.mkdir_p!(Shuttle.Env.get("SHUTTLE_DATA_DIR"))

    for id <- @fibers do
      MockRunner.set_fiber(id, make_fiber(id))
      MockRunner.set_shuttle(id, oneshot_shuttle())
    end
  end

  # What a step asks for runs beside the steps that follow it.
  defp step({act, fiber, wait}, poller) do
    if wait > 0, do: Process.sleep(wait)

    case act do
      :dispatch -> [ask(fn -> Poller.dispatch_fiber(poller, fiber, []) end)]
      :kill -> [ask(fn -> Poller.kill_session(poller, fiber) end)]
      :rest -> [ask(fn -> Poller.lifecycle_transition(poller, :rest, fiber) end)]
      :resume -> [ask(fn -> Poller.lifecycle_transition(poller, :resume, fiber) end)]
      :close -> noted(MockRunner.set_shuttle(fiber, oneshot_shuttle(), "closed"))
      :reopen -> noted(MockRunner.set_shuttle(fiber, oneshot_shuttle()))
      :vanish -> noted(Terminal.end_session(FiberUid.session(fiber)))
      :exit -> [ask(fn -> end_worker(poller, fiber) end)]
      :poll -> noted(send(poller, :run_poll_cycle))
      :restart -> []
    end
  end

  defp noted(_), do: []

  defp ask(fun) do
    Task.async(fn ->
      try do
        fun.()
      catch
        # The Poller this asked was stopped under it.
        :exit, _ -> :poller_gone
      end
    end)
  end

  defp end_worker(poller, fiber) do
    with %{pid: watcher, session: session} <- Poller.worker_status(poller, fiber) do
      Terminal.end_session(session)
      send(poller, {:worker_exited, fiber, watcher, session, :normal_exit})
    end

    :ok
  end

  defp tracked(poller),
    do:
      MapSet.new(:sys.get_state(poller, @state_timeout).running, fn {_, meta} -> meta.session end)

  defp check_end!(poller, answers) do
    for answer <- answers,
        do: refute(match?({:error, {:operation_crashed, _}}, answer), inspect(answer))

    for _ <- 1..2, do: sync_poll_cycle!(poller)
    assert Terminal.wrong() == []
    assert tracked(poller) == Terminal.live()
    assert MapSet.new(MockRunner.tmux_sessions()) == Terminal.live()

    # Every worker still there can be stopped, and none comes back.
    for id <- @fibers, do: MockRunner.set_shuttle(id, oneshot_shuttle(), "closed")
    for _ <- 1..2, do: sync_poll_cycle!(poller)
    assert Terminal.live() == MapSet.new()
    assert tracked(poller) == MapSet.new()
    assert Terminal.wrong() == []
  end

  property "one worker per fiber, whatever order things finish in" do
    check all(steps <- steps(acts()), max_runs: 8, max_shrinking_steps: 5) do
      prepare!(:infinity)
      poller = open_poller!()
      asked = Enum.flat_map(steps, &step(&1, poller))
      check_end!(poller, Task.await_many(asked, 60_000))
      GenServer.stop(poller)
    end
  end

  # A person's own launch may pass the limit; the poll's may not.
  property "the poll keeps to the limit while workers end, stop and close around it" do
    check all(
            steps <- steps(unasked()),
            max_runs: 6,
            max_shrinking_steps: 5
          ) do
      prepare!(@limit)
      poller = open_poller!()
      asked = Enum.flat_map(steps, &step(&1, poller))
      check_end!(poller, Task.await_many(asked, 60_000))
      GenServer.stop(poller)
    end
  end

  property "a Poller that dies among launches leaves no worker its successor cannot find" do
    check all(
            before <- steps(acts()),
            later <- steps(acts()),
            max_runs: 6,
            max_shrinking_steps: 5
          ) do
      prepare!(:infinity)
      first = open_poller!()
      asked = Enum.flat_map(before, &step(&1, first))
      ref = Process.monitor(first)
      Process.exit(first, :kill)
      assert_receive {:DOWN, ^ref, _, _, _}, 5_000

      second = open_poller!()
      asked = asked ++ Enum.flat_map(later, &step(&1, second))
      check_end!(second, Task.await_many(asked, 60_000))
      GenServer.stop(second)
    end
  end

  test "a launch or a stop that hangs holds up its own fiber and nothing else" do
    [stuck, other | rest] = @fibers
    for id <- rest, do: MockRunner.set_shuttle(id, oneshot_shuttle(), "closed")

    for id <- [stuck, other] do
      MockRunner.set_fiber(id, make_fiber(id))
      MockRunner.set_shuttle(id, oneshot_shuttle(), "open")
    end

    Env.put_app_env(:held, {FiberUid.session(stuck), self()})

    {:ok, poller} =
      start_poller!(
        name: nil,
        runner: HeldRunner,
        poll_interval_ms: 60_000,
        felt_stores: [MockRunner.felt_root()]
      )

    settle_poller!(poller)
    launching = ask(fn -> Poller.dispatch_fiber(poller, stuck, force: true) end)
    assert_receive {:held, "new-session", launch}, 5_000
    everything_else_works!(poller, other)

    # A stop of the stuck fiber waits for its launch, then stops what it made.
    stopping = ask(fn -> Poller.kill_session(poller, stuck) end)
    refute_receive {:held, "kill-session", _}, 50
    send(launch, :go)
    assert {:ok, _} = Task.await(launching, 10_000)
    assert_receive {:held, "kill-session", stop}, 5_000
    everything_else_works!(poller, other)

    send(stop, :go)
    assert {:ok, _} = Task.await(stopping, 10_000)
    await_operations!(poller)
    assert tracked(poller) == MapSet.new()
    assert MockRunner.tmux_sessions() == []
  end

  for how <- [:fails, :crashes] do
    test "a launch that #{how} gives its slot to the next fiber in the same poll" do
      prepare!(1)
      [first, second | _] = @fibers
      for id <- @fibers, do: MockRunner.set_shuttle(id, oneshot_shuttle(), "closed")
      Env.put_app_env(:refused, {FiberUid.session(first), unquote(how)})

      {:ok, poller} =
        start_poller!(
          name: nil,
          runner: RefusingRunner,
          poll_interval_ms: 60_000,
          max_concurrent_workers: 1,
          felt_stores: [MockRunner.felt_root()]
        )

      settle_poller!(poller)
      for id <- [first, second], do: MockRunner.set_shuttle(id, oneshot_shuttle())
      poll!(poller)
      # The second launch is asked for as the first one ends.
      for _ <- 1..2, do: await_operations!(poller)
      assert tracked(poller) == MapSet.new([FiberUid.session(second)])
      assert %{attempts: 1} = :sys.get_state(poller).dispatch_failures |> Map.values() |> hd()
    end
  end

  describe "work the poll chose, still waiting for its turn" do
    setup do
      prepare!(:infinity)
      [chosen, other | rest] = @fibers
      for id <- [other | rest], do: MockRunner.set_shuttle(id, oneshot_shuttle(), "closed")
      MockRunner.set_shuttle(chosen, oneshot_shuttle(), "closed")

      {:ok, poller} =
        start_poller!(
          name: nil,
          runner: MockRunner,
          poll_interval_ms: 60_000,
          max_concurrent_workers: 1,
          felt_stores: [MockRunner.felt_root()]
        )

      settle_poller!(poller)
      sync_poll_cycle!(poller)
      %{poller: poller, chosen: chosen, other: other}
    end

    test "starts nothing once a skew or a hold has begun", c do
      for begun <- [
            &put_in(&1.contract_check[:ok], false),
            &%{&1 | reconciliation_hold: "migration"}
          ] do
        before = :sys.get_state(c.poller)
        MockRunner.set_shuttle(c.chosen, oneshot_shuttle())
        release = fill_background!(c.poller)
        poll!(c.poller)
        assert queued(c.poller) == ["launch"]

        :sys.replace_state(c.poller, begun)
        release.()
        await_operations!(c.poller)
        assert MockRunner.tmux_sessions() == []

        MockRunner.set_shuttle(c.chosen, oneshot_shuttle(), "closed")

        :sys.replace_state(c.poller, fn state ->
          Map.merge(state, Map.take(before, [:contract_check, :reconciliation_hold]))
        end)

        sync_poll_cycle!(c.poller)
      end
    end

    test "counts a live worker about to be adopted against the limit", c do
      for id <- [c.chosen, c.other], do: MockRunner.set_shuttle(id, oneshot_shuttle())
      MockRunner.add_tmux_session(FiberUid.session(c.other))
      release = fill_background!(c.poller)
      poll!(c.poller)
      assert queued(c.poller) == ["adoption"]

      release.()
      await_operations!(c.poller)
      sync_poll_cycle!(c.poller)
      assert tracked(c.poller) == MapSet.new([FiberUid.session(c.other)])
      assert MockRunner.tmux_sessions() == [FiberUid.session(c.other)]
    end

    test "does not put off the end of boot adoption while it only looks", c do
      :sys.replace_state(c.poller, &%{&1 | adopted?: false})
      release = fill_background!(c.poller, look: true)
      poll!(c.poller)
      assert :sys.get_state(c.poller).adopted?
      release.()
    end
  end

  # Takes every background place until the returned function is called.
  defp fill_background!(poller, opts \\ []) do
    test = self()

    held = fn state ->
      send(test, {:holding, self()})
      receive(do: (:go -> {nil, state}))
    end

    :sys.replace_state(poller, fn state ->
      Enum.reduce(1..4, state, fn n, state ->
        opts = [label: "held #{n}", keys: [], run: held, background: true] ++ opts
        Operations.enqueue(state, opts)
      end)
    end)

    holding = for _ <- 1..4, do: assert_receive({:holding, _}, 5_000)
    fn -> for {:holding, pid} <- holding, do: send(pid, :go) end
  end

  defp poll!(poller) do
    cycles = :sys.get_state(poller).poll_cycles
    send(poller, :run_poll_cycle)
    assert wait_until(fn -> :sys.get_state(poller).poll_cycles > cycles end)
  end

  defp queued(poller),
    do: for(op <- :sys.get_state(poller).operations.queue, do: op.label |> String.split() |> hd())

  defp everything_else_works!(poller, other) do
    cycles = :sys.get_state(poller).poll_cycles
    assert {:ok, _} = Poller.dispatch_fiber(poller, other, force: true)
    assert %{session: _} = Poller.worker_status(poller, other)
    send(poller, :run_poll_cycle)
    assert wait_until(fn -> :sys.get_state(poller).poll_cycles > cycles end)
    assert {:ok, _} = Poller.kill_session(poller, other)
    assert Poller.worker_status(poller, other) == nil
    assert is_map(Poller.snapshot(poller))
  end
end
