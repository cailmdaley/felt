defmodule Shuttle.Poller.Operations do
  @moduledoc """
  Runs the Poller's slow acts beside it: launches, stops, claims, worker exits.

  An operation names what it touches (its *keys*: a fiber's uid and slug,
  `:identity` when it binds a conversation to a worker). It starts once no
  operation that is running or arrived earlier holds one of its keys, so acts
  on one fiber run one at a time in arrival order while other fibers go on.

  An operation runs in its own supervised process on a copy of the Poller's
  state taken as it starts (`state.owner` names the Poller there), and returns a
  reply and the next state. Only the entries it changed travel back; the Poller
  folds them into its live state, publishes, and answers the caller. The live
  state has one writer, the Poller.

  Some differ:

    * `background`: work nobody is waiting for. At most four run at once, except
      one that a request waits behind, which starts at once.
    * `look`: checks on a tracked worker. The poll may queue an act behind one,
      where it leaves a fiber with an act in flight to the next poll.
    * `inline`: runs in the Poller itself when its turn comes, for a short
      in-memory act that must not overtake a slow one on the same fiber.
    * `exclusive`: runs with no other operation beside it.
    * `barrier`: starts once every earlier operation has finished, and holds up
      none that follow.

  Nothing here cancels an operation: every command it runs has its own timeout,
  and one that is stuck holds only its own keys, and any `exclusive` one queued
  behind it, which holds up all that come later. If an operation crashes, its
  caller gets an error and the workers it held get a new watcher. If the Poller
  dies, its operations are stopped, so its successor never races them.
  """

  require Logger

  alias Shuttle.Poller
  alias Shuttle.Poller.{DocumentCache, State}

  @background_limit 4
  @slow_ms 30_000

  # The state an operation may change, by how a change is carried back.
  @entry_fields [
    :running,
    :dispatch_failures,
    :resume_loop,
    :closed_session_retries,
    :parked_launches
  ]
  @special_fields [:was_running, :orphans, :announced_ids, :captures, :document_cache]
  # Follows from a folded field, or means something only in the copy.
  @derived_fields [
    :document_fiber_index,
    :document_slug_collisions,
    :document_cache_ref,
    :document_index_ref,
    :change_write_ids,
    :pulses
  ]

  # What the CLI prints for a file time it did not read.
  @no_time "0001-01-01T00:00:00Z"

  @doc "The state's `operations` before the first one."
  def new, do: %{next: 1, queue: [], active: %{}, answers: []}

  @doc """
  Queue an operation, and start what can start.

  `run` takes the state and returns `{reply, state}`. `keys` lists the names it
  holds, or is `{:resolve, identifier, names}` when nothing in memory knows the
  identifier. Without a `from`, a reply of `:poll_again` asks for the next poll
  now, and `:slot_unused` gives its worker slot to the poll's next choice.
  `crashed` changes the live state when the operation crashes.
  """
  @spec enqueue(%State{}, keyword()) :: %State{}
  def enqueue(%State{operations: operations} = state, opts) do
    op =
      %{
        id: operations.next,
        label: Keyword.fetch!(opts, :label),
        run: Keyword.fetch!(opts, :run),
        keys: opts |> Keyword.fetch!(:keys) |> key_set(),
        from: opts[:from],
        launch: opts[:launch] == true,
        background: opts[:background] == true,
        look: opts[:look] == true,
        inline: opts[:inline] == true,
        exclusive: opts[:exclusive] == true,
        barrier: opts[:barrier] == true,
        crashed: opts[:crashed] || (&Function.identity/1),
        ref: nil,
        pid: nil,
        started_at: nil
      }

    op =
      if match?({:resolve, _, _}, op.keys),
        do: start_resolving(op, state.felt_stores),
        else: op

    pump(%{
      state
      | operations: %{operations | next: op.id + 1, queue: operations.queue ++ [op]}
    })
  end

  defp key_set({:resolve, _, _} = unresolved), do: unresolved

  defp key_set(names),
    do: names |> Enum.reject(&(&1 in [nil, ""])) |> MapSet.new()

  @doc "Whether an operation that has not finished holds one of `names`."
  @spec busy?(%State{}, [term()]) :: boolean()
  def busy?(%State{operations: operations}, names) do
    names = key_set(names)
    Enum.any?(open(operations), &holds?(&1, names))
  end

  @doc """
  Whether an unfinished operation other than a look holds one of `names`. A look
  finds a tracked worker as it is, and usually changes nothing.
  """
  @spec acting?(%State{}, [term()]) :: boolean()
  def acting?(%State{operations: operations}, names) do
    names = key_set(names)
    Enum.any?(open(operations), &(not &1.look and holds?(&1, names)))
  end

  @doc "Whether an operation of this `label` has not finished."
  def open?(%State{operations: operations}, label),
    do: Enum.any?(open(operations), &(&1.label == label))

  @doc "Whether no operation is queued or running."
  def idle?(%State{operations: operations}), do: open(operations) == []

  @doc "Whether every operation queued or running is a look."
  def only_looking?(%State{operations: operations}),
    do: Enum.all?(open(operations), & &1.look)

  @doc """
  Worker slots taken by launches whose worker is not tracked yet.

  In an operation's copy this is what the other running launches held as it
  started.
  """
  def launching(%State{operations: nil, launching: launching}), do: launching

  def launching(%State{operations: operations} = state),
    do: count_launches(state, open(operations))

  defp count_launches(state, ops),
    do:
      Enum.count(
        ops,
        &(&1.launch and not Enum.any?(keys(&1), fn key -> is_map_key(state.running, key) end))
      )

  defp keys(%{keys: %MapSet{} = keys}), do: keys
  defp keys(_unresolved), do: []

  defp open(operations), do: Map.values(operations.active) ++ operations.queue

  defp holds?(%{exclusive: true}, _names), do: true

  defp holds?(%{keys: %MapSet{} = keys}, %MapSet{} = names),
    do: not MapSet.disjoint?(keys, names)

  # One still being looked up holds the name it was asked by.
  defp holds?(%{keys: {:resolve, identifier, more}}, %MapSet{} = names),
    do: Enum.any?([identifier | more], &(&1 in names))

  # Of names still being looked up, nobody knows yet who holds them.
  defp holds?(_op, _unresolved), do: false

  # ── Starting ──

  defp pump(state) do
    case next_startable(state.operations) do
      nil -> state
      op -> state |> start(op) |> pump()
    end
  end

  defp next_startable(%{queue: queue, active: active}) do
    background = Enum.count(active, fn {_, op} -> op.background end)
    find_startable(queue, Map.values(active), background < @background_limit, awaited(queue))
  end

  defp find_startable([], _before, _room?, _awaited), do: nil

  defp find_startable([op | later], before, room?, awaited) do
    if is_struct(op.keys, MapSet) and (room? or op.id in awaited) and
         not Enum.any?(before, &blocks?(&1, op)),
       do: op,
       else: find_startable(later, [op | before], room?, awaited)
  end

  # The queued operations somebody waits for: every request, and the background
  # ones a request waits behind, at any remove.
  defp awaited(queue) do
    queue
    |> Enum.reverse()
    |> Enum.reduce([], fn op, awaited ->
      if not op.background or Enum.any?(awaited, &blocks?(op, &1)),
        do: [op | awaited],
        else: awaited
    end)
    |> MapSet.new(& &1.id)
  end

  # Whether `op`, running or queued earlier, keeps `later` from starting.
  defp blocks?(%{barrier: true}, _later), do: false
  defp blocks?(op, %{barrier: true} = later), do: op.id < later.id
  defp blocks?(%{exclusive: true}, _later), do: true
  defp blocks?(_op, %{exclusive: true}), do: true
  defp blocks?(op, later), do: holds?(op, later.keys)

  defp start(state, %{inline: true} = op) do
    operations = state.operations
    state = %{state | operations: %{operations | queue: List.delete(operations.queue, op)}}

    {reply, next} = op.run.(state)
    answer(next, op, reply)
  end

  defp start(state, op) do
    operations = state.operations
    copy = copy_for(state)
    {id, run} = {op.id, op.run}

    {pid, ref} =
      start_process(fn ->
        copy = restore_copy(copy)
        {reply, next} = run.(copy)
        send(copy.owner, {:operation_settled, id, reply, changes(copy, next)})
      end)

    op = %{op | pid: pid, ref: ref, started_at: System.monotonic_time(:millisecond)}

    %{
      state
      | operations: %{
          operations
          | queue: Enum.reject(operations.queue, &(&1.id == id)),
            active: Map.put(operations.active, id, op)
        }
    }
  end

  defp start_process(fun) do
    owner = self()
    callers = Shuttle.Env.callers()

    {:ok, pid} =
      Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
        Shuttle.Env.adopt_callers(callers)
        die_with(owner, self())
        fun.()
      end)

    {pid, Process.monitor(pid)}
  end

  # A launch must not outlive the Poller that started it: the next one adopts
  # what it finds, and must find it settled.
  defp die_with(owner, worker) do
    spawn(fn ->
      owner_ref = Process.monitor(owner)
      worker_ref = Process.monitor(worker)

      receive do
        {:DOWN, ^owner_ref, _, _, _} -> Process.exit(worker, :kill)
        {:DOWN, ^worker_ref, _, _, _} -> :ok
      end
    end)
  end

  # An identifier no index holds is looked up in the stores beside the Poller.
  # The operation keeps its place in the queue meanwhile.
  defp start_resolving(%{id: id, keys: {:resolve, identifier, _}} = op, stores) do
    owner = self()

    {pid, ref} =
      start_process(fn ->
        found =
          case Shuttle.FeltStores.resolve_fiber(identifier, stores) do
            {:ok, %{fiber_id: slug, uid: uid}} -> [slug, uid]
            _ -> []
          end

        send(owner, {:operation_keys, id, found})
      end)

    %{op | pid: pid, ref: ref}
  end

  # ── The copy an operation works on ──

  # Large state no operation reads stays behind. The fiber index shares every
  # term with the document cache, and a copy between processes would double it.
  defp copy_for(state) do
    active = Map.values(state.operations.active)

    %{
      state
      | owner: self(),
        operations: nil,
        launching: count_launches(state, active),
        change_indexes: %{},
        document_fiber_index: %{},
        last_full_ids: %{},
        unlaunched: [],
        local_feed: [],
        owner_feed_cache: nil,
        published_signature: nil,
        published_reader_signature: nil
    }
  end

  defp restore_copy(copy),
    do: %{copy | document_fiber_index: DocumentCache.index(copy.document_cache)}

  # ── What an operation changed ──

  @doc false
  # The entries of `next` that differ from `base`, both seen by the operation.
  def changes(base, next) do
    check_declared(base, next)

    entries =
      for field <- @entry_fields,
          {puts, gone} = map_changes(Map.get(base, field), Map.get(next, field)),
          puts != %{} or gone != [],
          do: {field, puts, gone}

    {documents, dropped} = map_changes(base.document_cache, next.document_cache)

    %{
      entries: entries,
      was_running: MapSet.difference(next.was_running, base.was_running),
      orphans: next.orphans -- base.orphans,
      captures: next.captures -- base.captures,
      announced:
        for {store, ids} <- next.announced_ids,
            {puts, _} = map_changes(Map.get(base.announced_ids, store, %{}), ids),
            puts != %{} do
          {store, puts}
        end,
      documents: documents,
      replaced: Map.take(base.document_cache, dropped ++ Map.keys(documents))
    }
  end

  defp map_changes(same, same), do: {%{}, []}

  defp map_changes(base, next) do
    {Map.filter(next, fn {key, value} -> Map.fetch(base, key) != {:ok, value} end),
     Enum.reject(Map.keys(base), &is_map_key(next, &1))}
  end

  # A change to any other field would be lost, so it is a bug here.
  defp check_declared(base, next) do
    lost =
      for {field, value} <- Map.from_struct(next),
          field not in @entry_fields and field not in @special_fields and
            field not in @derived_fields,
          value !== Map.get(base, field),
          do: field

    if lost != [] do
      message = "a poller operation changed state that is not carried back: #{inspect(lost)}"
      if Shuttle.Env.scoped?(), do: raise(message), else: Logger.error(message)
    end
  end

  @doc false
  # Fold what an operation changed into the live state.
  def fold(state, changes) do
    state =
      Enum.reduce(changes.entries, state, fn {field, puts, gone}, state ->
        Map.update!(state, field, &(&1 |> Map.drop(gone) |> Map.merge(puts)))
      end)

    state =
      Enum.reduce(changes.announced, state, fn {store, ids}, state ->
        if store in state.felt_stores,
          do: %{
            state
            | announced_ids: Map.update(state.announced_ids, store, ids, &Map.merge(&1, ids))
          },
          else: state
      end)

    %{
      state
      | was_running: MapSet.union(state.was_running, changes.was_running),
        orphans: changes.orphans ++ state.orphans,
        # A poll may have parked the fiber while its launch ran.
        parked_launches: Map.drop(state.parked_launches, launched(changes.entries))
    }
    |> Poller.remember_captures(changes.captures)
    |> fold_documents(changes.documents, changes.replaced)
  end

  defp launched(entries) do
    case List.keyfind(entries, :running, 0) do
      {:running, puts, _gone} -> Map.keys(puts)
      nil -> []
    end
  end

  defp fold_documents(state, documents, replaced)
       when documents == %{} and replaced == %{},
       do: state

  # What the operation read last stands, except over a later version read while
  # it ran. A single read can lack the file's time, which orders nothing.
  defp fold_documents(state, documents, replaced) do
    keys = Enum.uniq(Map.keys(documents) ++ Map.keys(replaced))
    state = Enum.reduce(keys, state, &Poller.protect_change_read(&2, &1))

    cache =
      Enum.reduce(keys, state.document_cache, fn key, cache ->
        live = cache[key]
        unmoved? = live == replaced[key]

        case documents do
          %{^key => read} ->
            if not unmoved? and read_later?(live, read),
              do: cache,
              else: Map.put(cache, key, read)

          _dropped ->
            if unmoved?, do: Map.delete(cache, key), else: cache
        end
      end)

    Poller.install_document_cache(state, cache)
  end

  defp read_later?(_live, %{modified_at: @no_time}), do: false
  defp read_later?(live, read), do: DocumentCache.later?(live, read)

  # ── Finishing ──

  @doc "Handle a message about an operation, or answer `:unknown`."
  def handle({:operation_keys, id, found}, state) do
    {:ok, state |> resolved(id, found) |> pump()}
  end

  def handle({:operation_settled, id, reply, changes}, state) do
    case state.operations.active do
      %{^id => op} ->
        Process.demonitor(op.ref, [:flush])
        log_slow(op)

        {:ok,
         state
         |> remove(id)
         |> fold(changes)
         |> answer(op, reply)
         |> pump()}

      _ ->
        {:ok, state}
    end
  end

  def handle({:DOWN, ref, :process, _pid, reason}, %{operations: operations} = state) do
    cond do
      op = Enum.find(Map.values(operations.active), &(&1.ref == ref)) ->
        Logger.error("#{op.label} crashed: #{Exception.format_exit(reason)}")

        {:ok,
         state
         |> remove(op.id)
         |> Poller.rewatch(op.keys)
         |> op.crashed.()
         |> answer(op, {:error, {:operation_crashed, op.label}})
         |> pump()}

      op = Enum.find(operations.queue, &(&1.ref == ref)) ->
        # A lookup that ended without an answer: the identifier stands for
        # itself, and the operation reports what it cannot find.
        case op.keys do
          {:resolve, _, _} -> {:ok, state |> resolved(op.id, []) |> pump()}
          _ -> {:ok, state}
        end

      true ->
        :unknown
    end
  end

  def handle(_message, _state), do: :unknown

  defp resolved(state, id, found) do
    update_in(state.operations.queue, fn queue ->
      Enum.map(queue, fn
        %{id: ^id, keys: {:resolve, identifier, names}} = op ->
          Process.demonitor(op.ref, [:flush])
          %{op | keys: key_set([identifier | names ++ found])}

        op ->
          op
      end)
    end)
  end

  defp remove(state, id), do: update_in(state.operations.active, &Map.delete(&1, id))

  defp answer(state, %{from: nil}, :poll_again), do: Poller.poll_again(state)
  defp answer(state, %{from: nil}, :slot_unused), do: Poller.launch_next(state)
  defp answer(state, %{from: nil}, _reply), do: state

  defp answer(state, %{from: from}, reply),
    do: update_in(state.operations.answers, &[{from, reply} | &1])

  @doc "Answer the callers whose operations finished. Called once the state is published."
  def send_answers(%State{operations: %{answers: [_ | _] = answers}} = state) do
    answers |> Enum.reverse() |> Enum.each(fn {from, reply} -> GenServer.reply(from, reply) end)
    put_in(state.operations.answers, [])
  end

  def send_answers(state), do: state

  defp log_slow(op) do
    ms = System.monotonic_time(:millisecond) - op.started_at
    if ms >= @slow_ms, do: Logger.warning("#{op.label} took #{div(ms, 1000)}s")
  end
end
