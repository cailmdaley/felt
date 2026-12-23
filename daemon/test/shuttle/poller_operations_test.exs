defmodule Shuttle.PollerOperationsTest do
  use ExUnit.Case, async: true
  use ExUnitProperties

  alias Shuttle.Poller.{DocumentCache, Operations, State}

  # The Poller's part in an operation, alone: enqueue it, fold what it changed,
  # answer its caller.
  defmodule Owner do
    use GenServer

    def init(state), do: {:ok, state}

    def handle_call({:enqueue, opts}, from, state),
      do:
        {:noreply, state |> Operations.enqueue([from: from] ++ opts) |> Operations.send_answers()}

    def handle_info(message, state) do
      case Operations.handle(message, state) do
        {:ok, state} -> {:noreply, Operations.send_answers(state)}
        :unknown -> {:noreply, state}
      end
    end
  end

  setup do
    %{log: :ets.new(:operations, [:public, :ordered_set])}
  end

  defp owner! do
    state = %State{operations: Operations.new(), felt_stores: [], dispatch_failures: %{}}

    start_supervised!(%{
      id: make_ref(),
      start: {GenServer, :start_link, [Owner, state]},
      restart: :temporary
    })
  end

  defp operation do
    gen all(
          keys <- uniq_list_of(member_of(~w(a b c d e)), max_length: 2),
          kind <-
            frequency([
              {8, constant(:request)},
              {8, constant(:background)},
              {2, constant(:inline)},
              {1, constant(:exclusive)},
              {1, constant(:barrier)},
              {2, constant(:unresolved)}
            ]),
          ms <- integer(0..3),
          crash? <- frequency([{9, constant(false)}, {1, constant(true)}])
        ) do
      # A barrier waits for the rest and holds nothing itself.
      keys = if kind == :barrier, do: [], else: keys
      %{keys: keys, kind: kind, ms: ms, crash?: crash? and kind in [:request, :background]}
    end
  end

  defp options(op, log, id) do
    run = fn state ->
      note(log, id, :start)
      if op.ms > 0, do: Process.sleep(op.ms)

      counts =
        for key <- op.keys, into: state.dispatch_failures do
          {key, Map.get(state.dispatch_failures, key, 0) + 1}
        end

      note(log, id, :finish)
      if op.crash?, do: exit(:shutdown)
      {{:ok, id}, %{state | dispatch_failures: counts}}
    end

    keys =
      if op.kind == :unresolved,
        do: {:resolve, "nobody-knows-#{id}", op.keys},
        else: op.keys

    [label: "op #{id}", run: run, keys: keys] ++
      case op.kind do
        :background -> [background: true]
        :inline -> [inline: true]
        :exclusive -> [exclusive: true, inline: true]
        :barrier -> [barrier: true, inline: true]
        _ -> []
      end
  end

  defp note(log, id, event),
    do: :ets.insert(log, {System.unique_integer([:monotonic]), id, event})

  # Every operation in order, enqueued without waiting for the one before.
  defp run_all(owner, log, ops) do
    :ets.delete_all_objects(log)

    ops
    |> Enum.with_index()
    |> Enum.map(fn {op, id} ->
      {id, :gen_server.send_request(owner, {:enqueue, options(op, log, id)})}
    end)
    |> Map.new(fn {id, request} ->
      {:reply, reply} = :gen_server.receive_response(request, 10_000)
      {id, reply}
    end)
  end

  defp events(log), do: Enum.map(:ets.tab2list(log), fn {_, id, event} -> {id, event} end)

  defp conflict?(a, b) do
    a.kind == :exclusive or b.kind == :exclusive or a.keys -- b.keys != a.keys
  end

  property "operations that share a key run one at a time, in order, and all are answered",
           %{log: log} do
    check all(ops <- list_of(operation(), min_length: 1, max_length: 25), max_runs: 60) do
      owner = owner!()
      replies = run_all(owner, log, ops)
      ops = ops |> Enum.with_index() |> Map.new(fn {op, id} -> {id, op} end)

      for {id, op} <- ops do
        if op.crash?,
          do: assert(replies[id] == {:error, {:operation_crashed, "op #{id}"}}),
          else: assert(replies[id] == {:ok, id})
      end

      Enum.reduce(events(log), {MapSet.new(), MapSet.new()}, fn
        {id, :finish}, {active, done} ->
          {MapSet.delete(active, id), MapSet.put(done, id)}

        {id, :start}, {active, done} ->
          op = ops[id]

          for other <- active, do: refute(conflict?(op, ops[other]), "#{id} beside #{other}")

          # An identifier looked up first does not hold its place among the names
          # it turns out to share.
          for other <- 0..(id - 1)//1,
              earlier = ops[other],
              op.kind != :unresolved and earlier.kind != :unresolved,
              op.kind == :barrier or (earlier.kind != :barrier and conflict?(op, earlier)),
              do: assert(other in done, "#{id} started before #{other} finished")

          {MapSet.put(active, id), done}
      end)

      # Each one worked on what the one before it left, and nothing was lost.
      expected =
        for({_, %{crash?: false} = op} <- ops, key <- op.keys, do: key) |> Enum.frequencies()

      state = :sys.get_state(owner)
      assert state.dispatch_failures == expected
      assert Operations.idle?(state)
      assert Operations.launching(state) == 0
    end
  end

  property "at most four run in the background, unless a request waits behind one", %{log: log} do
    check all(
            keys <- list_of(member_of(~w(a b c d e f g h)), min_length: 6, max_length: 20),
            max_runs: 30
          ) do
      owner = owner!()
      run_all(owner, log, Enum.map(keys, &%{keys: [&1], kind: :background, ms: 2, crash?: false}))

      Enum.reduce(events(log), 0, fn
        {_, :start}, active ->
          assert active < 4
          active + 1

        {_, :finish}, active ->
          active - 1
      end)
    end
  end

  test "a request never waits for background work on other fibers", %{log: log} do
    owner = owner!()
    test = self()

    held = fn state ->
      send(test, {:held, self()})
      receive(do: (:go -> {:ok, state}))
    end

    stuck =
      for n <- 1..4 do
        options = [label: "stuck #{n}", keys: ["stuck #{n}"], run: held, background: true]
        :gen_server.send_request(owner, {:enqueue, options})
      end

    holders = for _ <- stuck, do: assert_receive({:held, pid}) && pid

    # The request waits behind one background operation, and that one behind
    # another: both start past the limit.
    ops = [
      %{keys: ["a"], kind: :background, ms: 0, crash?: false},
      %{keys: ["a", "b"], kind: :background, ms: 0, crash?: false},
      %{keys: ["b"], kind: :request, ms: 0, crash?: false},
      %{keys: ["c"], kind: :unresolved, ms: 0, crash?: false}
    ]

    assert %{0 => {:ok, 0}, 1 => {:ok, 1}, 2 => {:ok, 2}, 3 => {:ok, 3}} =
             run_all(owner, log, ops)

    Enum.each(holders, &send(&1, :go))
    for request <- stuck, do: assert({:reply, :ok} = :gen_server.receive_response(request, 5_000))
  end

  test "an operation dies with the Poller that started it" do
    owner = owner!()
    test = self()

    :gen_server.send_request(
      owner,
      {:enqueue,
       label: "stuck",
       keys: ["a"],
       run: fn _state ->
         send(test, {:started, self()})
         Process.sleep(:infinity)
       end}
    )

    assert_receive {:started, operation}
    ref = Process.monitor(operation)
    Process.exit(owner, :kill)
    assert_receive {:DOWN, ^ref, :process, ^operation, :killed}
  end

  test "an operation holds the name it was asked by while its fiber is looked up" do
    run = fn state -> {nil, state} end
    state = %State{operations: Operations.new(), felt_stores: []}
    state = Operations.enqueue(state, label: "asked", keys: {:resolve, "x", ["y"]}, run: run)
    assert Operations.acting?(state, ["x"])
    assert Operations.acting?(state, ["y"])
    refute Operations.acting?(state, ["z"])
  end

  test "a background operation that crashes says so in the live state" do
    owner = owner!()

    :gen_server.send_request(
      owner,
      {:enqueue,
       label: "doomed",
       keys: ["a"],
       run: fn _state -> exit(:shutdown) end,
       crashed: &put_in(&1.dispatch_failures["a"], :crashed)}
    )
    |> :gen_server.receive_response(5_000)

    assert %{dispatch_failures: %{"a" => :crashed}} = :sys.get_state(owner)
  end

  test "a fiber the poll parked while its launch ran is not held once it runs" do
    base = %State{operations: Operations.new(), felt_stores: [], parked_launches: %{}}
    changes = Operations.changes(base, %{base | running: %{"a" => %{session: "s"}}})
    live = %{base | parked_launches: %{"a" => %{}, "b" => %{}}}
    assert Map.keys(Operations.fold(live, changes).parked_launches) == ["b"]
  end

  describe "a document an operation read" do
    @zero "0001-01-01T00:00:00Z"

    defp fold(base, read, live) do
      state = %State{operations: Operations.new(), felt_stores: [], dispatch_failures: %{}}
      cache = fn entry -> if entry, do: %{"a" => entry}, else: %{} end
      base = %{state | document_cache: cache.(base)}
      changes = Operations.changes(base, %{base | document_cache: cache.(read)})
      Operations.fold(%{state | document_cache: cache.(live)}, changes).document_cache["a"]
    end

    defp entry(status, at) do
      fiber = %{"uid" => "a", "id" => "a", "status" => status}
      %{felt_store: "/store", modified_at: at, entry: %{fiber: fiber, felt_store: "/store"}}
    end

    test "replaces the one it found, though a single read carries no file time" do
      old = entry("open", "2026-12-22T10:00:00Z")
      read = entry("active", @zero)
      assert fold(old, read, old) == read
    end

    test "gives way to a later one that arrived meanwhile" do
      old = entry("open", "2026-12-22T10:00:00Z")
      read = entry("active", "2026-12-22T10:00:01Z")
      live = entry("closed", "2026-12-22T10:00:02Z")
      assert DocumentCache.later?(live, read)
      assert fold(old, read, live) == live
      assert fold(old, live, read) == live
    end

    test "leaves only when nobody has read it again" do
      old = entry("open", "2026-12-22T10:00:00Z")
      live = entry("closed", "2026-12-22T10:00:02Z")
      assert fold(old, nil, old) == nil
      assert fold(old, nil, live) == live
    end
  end
end
