defmodule Shuttle.Voice.TranscriptRelay.Coordinator do
  @moduledoc false
  use GenServer

  def start_link(opts),
    do: GenServer.start_link(__MODULE__, opts, name: Keyword.fetch!(opts, :name))

  @impl true
  def init(opts) do
    Process.flag(:trap_exit, true)

    state = %{
      directory: Keyword.fetch!(opts, :directory),
      dynamic: Keyword.fetch!(opts, :dynamic),
      options: opts,
      workers: %{},
      errors: %{},
      deliver: Keyword.get(opts, :deliver, &Shuttle.Voice.TranscriptRelay.Worker.deliver/1),
      lanes: %{},
      deliveries: %{}
    }

    {:ok, state, {:continue, :recover}}
  end

  @impl true
  def handle_continue(:recover, state) do
    files =
      case Shuttle.FS.ls(state.directory) do
        {:ok, files} -> files
        _ -> []
      end

    {configs, errors} =
      Enum.reduce(files, {[], %{}}, fn file, {configs, errors} ->
        if String.ends_with?(file, ".json") do
          case Shuttle.Voice.TranscriptRelay.Worker.load(Path.join(state.directory, file)) do
            {:ok, %{"completed" => true}} -> {configs, errors}
            {:ok, config} -> {[config | configs], errors}
            {:error, reason} -> {configs, Map.put(errors, Path.rootname(file), inspect(reason))}
          end
        else
          {configs, errors}
        end
      end)

    state = %{state | errors: errors}
    configs = Enum.sort_by(configs, &(&1["created_at"] || ""))

    # Reserve recovered batches before any worker can submit a new one.
    # Hash filenames and process scheduling don't define conversation order.
    state = Enum.reduce(configs, state, &reserve_batches/2)

    state =
      Enum.reduce(configs, state, fn config, acc ->
        case start_worker(acc, config) do
          {{:error, _}, acc} -> release_reservations(acc, config["outbox"])
          {_, acc} -> acc
        end
      end)

    {:noreply, state}
  end

  @impl true
  def handle_call({:start, row}, _from, state) do
    transcript = value(row, :transcript)

    config = %{
      "launch" => value(row, :launch),
      "transcript" => transcript,
      "created_at" => DateTime.to_iso8601(DateTime.utc_now()),
      "routes_path" => value(row, :routes_path),
      "started_at" => value(row, :started_at),
      "json_offset" => 0,
      "route_offset" => 0,
      "routes" => [],
      "buffers" => [],
      "outbox" => [],
      "ended" => false
    }

    cond do
      not Enum.all?([config["launch"], transcript], &(is_binary(&1) and &1 != "")) ->
        {:reply, {:error, :invalid_recording}, state}

      not valid_start?(config["started_at"]) ->
        {reply, state} = start_error(state, config["launch"], :capture_start_required)
        {:reply, reply, state}

      true ->
        {reply, state} = start_worker(state, config)
        {:reply, if(match?({:ok, _}, reply), do: :ok, else: reply), state}
    end
  end

  def handle_call({:status, launch}, _from, state) do
    reply =
      case state.workers[launch] do
        {pid, _ref} ->
          {:worker, pid}

        nil ->
          {:status,
           %{pending: nil, pending_words: 0, last: nil, error: state.errors[digest(launch)]}}
      end

    {:reply, reply, state}
  end

  def handle_call({:deliver, message}, from, state) do
    key = {message.fiber_id, message.origin}
    queue = Map.get(state.lanes, key, [])

    queue =
      if Enum.any?(queue, fn {_, queued} -> queued.message_id == message.message_id end),
        do:
          Enum.map(queue, fn {owner, queued} ->
            if queued.message_id == message.message_id, do: {from, message}, else: {owner, queued}
          end),
        else: queue ++ [{from, message}]

    state = put_in(state.lanes[key], queue)
    busy = Enum.any?(state.deliveries, fn {_, {target, _}} -> target == key end)
    {:noreply, if(busy, do: state, else: launch_delivery(state, key))}
  end

  @impl true
  def handle_cast(:targets_changed, state) do
    Enum.each(state.workers, fn {_launch, {pid, _ref}} -> send(pid, :poll) end)
    {:noreply, state}
  end

  @impl true
  def handle_info({:EXIT, _source, _reason}, state), do: {:noreply, state}

  def handle_info({ref, result}, state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    {:noreply, finish_delivery(state, ref, result)}
  end

  def handle_info({:DOWN, ref, :process, _pid, reason}, state) do
    if Map.has_key?(state.deliveries, ref) do
      {:noreply, finish_delivery(state, ref, {:task_exit, reason})}
    else
      {:noreply,
       %{state | workers: Map.reject(state.workers, fn {_, {_, monitor}} -> monitor == ref end)}}
    end
  end

  def handle_info({:worker_started, launch, pid}, state) do
    case state.workers[launch] do
      {_, ref} -> Process.demonitor(ref, [:flush])
      nil -> :ok
    end

    {:noreply, put_in(state.workers[launch], {pid, Process.monitor(pid)})}
  end

  def handle_info({:release, outbox}, state) do
    {:noreply, release_reservations(state, outbox)}
  end

  @impl true
  def terminate(_reason, state) do
    Enum.each(state.deliveries, fn {_ref, {_key, task}} -> Task.shutdown(task, :brutal_kill) end)
  end

  # A relay that is quarantined, or gives a batch up, cannot hold a lane with a
  # reservation it will never attach a delivery request to.
  defp release_reservations(state, outbox) do
    ids = MapSet.new(outbox, & &1["message_id"])

    Enum.reduce(state.lanes, state, fn {key, lane}, acc ->
      remaining =
        Enum.reject(lane, fn {owner, message} ->
          is_nil(owner) and MapSet.member?(ids, message.message_id)
        end)

      cond do
        remaining == [] ->
          %{acc | lanes: Map.delete(acc.lanes, key)}

        remaining == lane ->
          acc

        true ->
          acc = put_in(acc.lanes[key], remaining)
          busy = Enum.any?(acc.deliveries, fn {_, {target, _}} -> target == key end)
          if busy, do: acc, else: launch_delivery(acc, key)
      end
    end)
  end

  defp reserve_batches(config, state) do
    Enum.reduce(config["outbox"] || [], state, fn batch, acc ->
      message = Map.new(~w(fiber_id origin text message_id)a, &{&1, batch[Atom.to_string(&1)]})
      key = {message.fiber_id, message.origin}

      Map.update!(
        acc,
        :lanes,
        &Map.update(&1, key, [{nil, message}], fn lane -> lane ++ [{nil, message}] end)
      )
    end)
  end

  defp launch_delivery(state, key) do
    case state.lanes[key] do
      [{nil, _message} | _] ->
        state

      [{_from, message} | _] ->
        deliver = state.deliver

        task =
          Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
            if String.trim(message.text) == "",
              do: {200, %{delivered: true}},
              else: deliver.(message)
          end)

        put_in(state.deliveries[task.ref], {key, task})
    end
  end

  defp finish_delivery(state, ref, result) do
    case Map.pop(state.deliveries, ref) do
      {nil, _} ->
        state

      {{key, _task}, deliveries} ->
        [{from, message} | rest] = state.lanes[key]
        GenServer.reply(from, result)
        state = %{state | deliveries: deliveries, lanes: Map.delete(state.lanes, key)}

        cond do
          # Its relay tries it again or releases it: until then it keeps its
          # place, and the words after it wait.
          Shuttle.Voice.TranscriptRelay.Worker.unreachable?(result) ->
            put_in(state.lanes[key], [{nil, message} | rest])

          rest == [] ->
            state

          true ->
            launch_delivery(put_in(state.lanes[key], rest), key)
        end
    end
  end

  defp start_worker(state, config) do
    do_start_worker(state, config)
  rescue
    error -> start_error(state, config["launch"], Exception.message(error))
  catch
    :exit, reason -> start_error(state, config["launch"], reason)
  end

  defp start_error(state, launch, reason),
    do: {{:error, reason}, put_in(state.errors[digest(launch)], inspect(reason))}

  defp do_start_worker(state, config) do
    launch = config["launch"]

    case state.workers[launch] do
      {pid, _} ->
        {{:ok, pid}, state}

      nil ->
        path = Path.join(state.directory, digest(launch) <> ".json")

        with :ok <- Shuttle.FS.mkdir_p(state.directory),
             :ok <- ensure_config(path, config),
             {:ok, saved} <- Shuttle.Voice.TranscriptRelay.Worker.load(path),
             false <- saved["completed"] == true,
             opts <- Keyword.merge(state.options, file: path, coordinator: self()),
             {:ok, pid} <-
               DynamicSupervisor.start_child(
                 state.dynamic,
                 {Shuttle.Voice.TranscriptRelay.Worker, opts}
               ) do
          state = %{state | errors: Map.delete(state.errors, digest(launch))}
          {{:ok, pid}, put_in(state.workers[launch], {pid, Process.monitor(pid)})}
        else
          true ->
            {{:ok, :completed}, %{state | errors: Map.delete(state.errors, digest(launch))}}

          {:error, reason} ->
            start_error(state, launch, reason)
        end
    end
  end

  defp digest(launch), do: :crypto.hash(:sha256, launch) |> Base.encode16(case: :lower)

  defp ensure_config(path, config) do
    if Shuttle.FS.exists?(path),
      do: :ok,
      else: Shuttle.FS.write_atomic(path, Jason.encode!(config) <> "\n")
  end

  defp valid_start?(value) when is_binary(value),
    do: match?({:ok, _, _}, DateTime.from_iso8601(value))

  defp valid_start?(_), do: false

  defp value(row, key) when is_map(row),
    do: Map.get(row, key) || Map.get(row, Atom.to_string(key))

  defp value(_, _), do: nil
end
