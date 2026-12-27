defmodule Shuttle.Poller.Pulse do
  @moduledoc """
  Scheduled pulse delivery, pulse-window replacement, and worker idle-state
  tracking for `Shuttle.Poller`.
  """

  require Logger

  alias Shuttle.Poller
  alias Shuttle.Poller.{Eligibility, Launch, Operations, State}

  def pulse_rows(state) do
    Shuttle.Pulse.rows(
      state.pulses,
      not state.contract_check.ok or not is_nil(state.reconciliation_hold)
    )
  end

  def persist_pulses(state, pulses) when state.pulses == pulses, do: state

  # The Poller keeps the one copy and its file. An operation hands it the rows
  # it changed.
  def persist_pulses(%State{owner: owner} = state, pulses) when is_pid(owner) do
    changed = Map.filter(pulses, fn {key, row} -> Map.fetch(state.pulses, key) != {:ok, row} end)
    gone = Map.keys(state.pulses) -- Map.keys(pulses)

    case GenServer.call(owner, {:save_pulses, changed, gone}, :infinity) do
      :ok -> %{state | pulses: pulses}
      _ -> state
    end
  end

  def persist_pulses(state, pulses) do
    case Shuttle.Pulse.save(pulses) do
      :ok -> %{state | pulses: pulses}
      _ -> state
    end
  end

  def reconcile_pulses(state, candidates) do
    now = DateTime.utc_now()
    sending_keys = Enum.map(state.pulse_jobs, fn {_, {key, _}} -> key end)

    pulses =
      state.pulses
      |> Shuttle.Pulse.reconcile(candidates, state.own_host_id, now)
      |> Shuttle.Pulse.observe(candidates, Poller.session_activity(), sending_keys, now)

    persist_pulses(state, pulses)
  end

  def dispatch_pulse_or_work(state, fiber) do
    now = DateTime.utc_now()
    row = state.pulses[Poller.runtime_key_for_fiber(fiber)]
    held? = not state.contract_check.ok or not is_nil(state.reconciliation_hold)

    cond do
      held? and Shuttle.Pulse.tempered_session?(fiber) ->
        state

      is_map(row) and row["pending"] ->
        {next, _} = Launch.do_dispatch_fiber(state, fiber, resume_mode: "pulse")
        next

      held? ->
        {next, _} = Launch.do_dispatch_fiber(state, fiber)
        next

      Shuttle.Pulse.window_reset_due?(fiber, row, now) ->
        start_pulse_window(state, fiber, now)

      Shuttle.Pulse.due?(row, now) and Shuttle.Pulse.tempered_session?(fiber) ->
        key = Poller.runtime_key_for_fiber(fiber)

        if Shuttle.Pulse.in_window?(Shuttle.Pulse.config(fiber).window, now) do
          case Launch.do_dispatch_fiber(state, fiber, resume_mode: "fresh") do
            {launched, {:ok, _}} ->
              pulses = Shuttle.Pulse.advance(launched.pulses, fiber, now)
              persist_pulses(launched, Shuttle.Pulse.delivered(pulses, key, now))

            {failed, _error} ->
              failed
          end
        else
          persist_pulses(state, Shuttle.Pulse.advance(state.pulses, fiber, now))
        end

      Shuttle.Pulse.due?(row, now) and
          not Shuttle.Continuation.clean_handoff_since_dispatch?(fiber) ->
        pulses = Shuttle.Pulse.advance(state.pulses, fiber, now)
        next = persist_pulses(state, pulses)

        if next.pulses == pulses and
             Shuttle.Pulse.in_window?(Shuttle.Pulse.config(fiber).window, now) do
          result =
            Shuttle.InboxRecord.submit(
              Poller.fiber_address(fiber),
              Shuttle.Pulse.message(row, now),
              Shuttle.Pulse.message_id(Poller.runtime_key_for_fiber(fiber), row),
              "shuttle",
              fn _entry ->
                case Launch.do_dispatch_fiber(next, fiber,
                       resume_mode: "pulse",
                       user_message: Shuttle.Pulse.message(row, now)
                     ) do
                  {state, {:ok, _}} -> {:ok, state}
                  {state, error} -> {:error, {state, error}}
                end
              end,
              source: "pulse",
              entry: %{
                fiber: fiber,
                felt_store: Poller.owning_store(Poller.fiber_address(fiber), next)
              }
            )

          case result do
            {:ok, state} ->
              persist_pulses(
                state,
                Shuttle.Pulse.delivered(state.pulses, Poller.runtime_key_for_fiber(fiber), now)
              )

            {:error, {%State{} = state, _}} ->
              state

            _ ->
              next
          end
        else
          next
        end

      true ->
        {next, _} = Launch.do_dispatch_fiber(state, fiber)
        next
    end
  end

  def deliver_pulses(state, candidates) do
    now = DateTime.utc_now()

    if not state.contract_check.ok or state.reconciliation_hold do
      state
    else
      Enum.reduce(candidates, state, fn fiber, acc ->
        key = Poller.runtime_key_for_fiber(fiber)
        row = acc.pulses[key]
        worker = Poller.running_worker(acc, Poller.fiber_address(fiber))
        sending? = Enum.any?(acc.pulse_jobs, fn {_, {job_key, _}} -> key == job_key end)

        if worker && not sending? && Shuttle.Pulse.due?(row, now) &&
             not Operations.acting?(acc, Poller.fiber_names(fiber)) do
          if Shuttle.Pulse.window_reset_due?(fiber, row, now) do
            if turn_over?(worker, fiber),
              do: replace_beside(acc, fiber),
              else: acc
          else
            if Shuttle.Pulse.window_reset_missed?(fiber, row, now) do
              Logger.warning(
                "Pulse window of #{Poller.fiber_address(fiber)} closed without its fresh session: " <>
                  "session #{Poller.worker_session_uuid(worker, fiber)} was #{inspect(activity(worker, fiber))}"
              )
            end

            pulses = Shuttle.Pulse.advance(acc.pulses, fiber, now)
            next = persist_pulses(acc, pulses)

            if next.pulses == pulses and pulse_idle?(next, worker, fiber) and
                 Shuttle.Pulse.in_window?(Shuttle.Pulse.config(fiber).window, now) do
              uuid = Poller.worker_session_uuid(worker, fiber)
              cli = Poller.worker_cli(worker, fiber)

              payload = %{
                "address" => Shuttle.Messaging.address("local", cli, uuid),
                "text" => Shuttle.Pulse.message(row, now),
                "from" => "shuttle",
                "wake" => true,
                "idle_only" => true,
                "message_id" => Shuttle.Pulse.message_id(key, row)
              }

              reserved =
                if cli == "claude",
                  do: Shuttle.Pulse.reserve(next.pulses, key, uuid, uuid, now),
                  else: next.pulses

              reserved_state = persist_pulses(next, reserved)

              if reserved_state.pulses == reserved do
                callers = [self() | Process.get(:"$callers", [])]

                task =
                  Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
                    Shuttle.Env.adopt_callers(callers)

                    Shuttle.InboxRecord.submit(
                      Poller.fiber_address(fiber),
                      payload["text"],
                      payload["message_id"],
                      "shuttle",
                      fn entry ->
                        result =
                          case Shuttle.Env.app(:pulse_sender) do
                            sender when is_function(sender, 1) -> sender.(payload)
                            _ -> Shuttle.Messaging.send_recorded(payload)
                          end

                        Shuttle.Delivery.pulse_beside_composer(result, entry, payload["text"])
                        result
                      end,
                      source: "pulse",
                      entry: %{
                        fiber: fiber,
                        felt_store:
                          Poller.owning_store(Poller.fiber_address(fiber), reserved_state)
                      }
                    )
                  end)

                %{
                  reserved_state
                  | pulse_jobs: Map.put(reserved_state.pulse_jobs, task.ref, {key, now})
                }
              else
                reserved_state
              end
            else
              next
            end
          end
        else
          acc
        end
      end)
    end
  end

  def idle_since(%State{} = state, fiber) do
    worker = Poller.running_worker(state, Poller.fiber_address(fiber))
    uuid = worker && Poller.worker_session_uuid(worker, fiber)
    tasks = get_in(state.task_reads, [uuid, :tasks]) || []

    case worker && Poller.session_activity()[uuid] do
      nil when is_map(worker) ->
        quiet_run_since(worker, fiber, tasks)

      %{phase: "waiting", since: since} when is_integer(since) ->
        if pulse_idle?(state, worker, fiber),
          do: max(since, worker_start_floor_ms(worker, fiber))

      _ ->
        nil
    end
  end

  def orchestrator_idle_state(nil, fiber, _tasks, _now_ms) do
    uuid = get_in(fiber, ["shuttle", "runtime", "session_uuid"])

    case is_binary(uuid) && Poller.session_activity()[uuid] do
      %{phase: phase} when phase in ["working", "attention"] ->
        :busy

      activity ->
        event_ms =
          case activity do
            %{since: since} when is_integer(since) -> since
            %{last_event_at: at} when is_integer(at) -> at
            _ -> 0
          end

        dispatched_ms =
          Eligibility.iso_to_unix_ms(get_in(fiber, ["shuttle", "runtime", "dispatched_at"])) || 0

        handed_off_ms =
          if get_in(fiber, ["shuttle", "runtime", "thread_exit_verb"]) == "handed off",
            do:
              Eligibility.iso_to_unix_ms(get_in(fiber, ["shuttle", "runtime", "handed_off_at"])) ||
                0,
            else: 0

        {:idle, max(event_ms, max(dispatched_ms, handed_off_ms)), nil}
    end
  end

  def orchestrator_idle_state(worker, fiber, tasks, now_ms) when is_map(worker) do
    uuid = Poller.worker_session_uuid(worker, fiber)
    cli = Poller.worker_cli(worker, fiber)

    if is_binary(uuid) do
      current_uuid = Shuttle.SessionBinding.current(Poller.session_bindings(), uuid)

      case Poller.session_activity()[current_uuid] do
        nil ->
          case quiet_run_since(worker, fiber, tasks, now_ms) do
            since when is_integer(since) -> {:idle, since, current_uuid}
            nil -> :busy
          end

        %{phase: "waiting", since: since} when is_integer(since) ->
          if at_rest?(current_uuid, cli, tasks),
            do: {:idle, max(since, worker_start_floor_ms(worker, fiber)), current_uuid},
            else: :busy

        _ ->
          :busy
      end
    else
      :busy
    end
  end

  def turn_state(uuid, cli, tasks) do
    phase = get_in(Poller.session_activity(), [uuid, :phase])

    open_task? =
      Enum.any?(
        tasks,
        &(&1["status"] in ["pending", "in_progress"] or &1[:status] in ["pending", "in_progress"])
      )

    cond do
      phase in ["working", "attention"] ->
        :busy

      open_task? ->
        :unknown

      Shuttle.Harness.idle_signal?(cli) and
          (phase == "waiting" or
             (is_nil(phase) and Shuttle.Harness.call(cli, :takes_paste?, [], false))) ->
        :idle

      true ->
        :unknown
    end
  end

  def pulse_delivered?({:ok, status, receipt}),
    do: status < 300 and receipt["status"] in ["accepted", "submitted", "queued"]

  def pulse_delivered?(_), do: false

  def pulse_rejected?({:ok, _status, %{"status" => "rejected"}}), do: true
  def pulse_rejected?({:error, _status, _reason}), do: true
  def pulse_rejected?({:error, {:inbox_record, _}}), do: true
  def pulse_rejected?({:error, {:fiber_not_found, _}}), do: true
  def pulse_rejected?(_), do: false

  defp replace_beside(state, fiber) do
    replace = fn state ->
      row = state.pulses[Poller.runtime_key_for_fiber(fiber)]
      now = DateTime.utc_now()

      if Shuttle.Pulse.window_reset_due?(fiber, row, now),
        do: {nil, start_pulse_window(state, fiber, now)},
        else: {nil, state}
    end

    Poller.start_chosen(state, Poller.launch_names(state, fiber), "pulse window of", replace,
      launch: true
    )
  end

  defp start_pulse_window(state, fiber, now) do
    fiber_id = Poller.fiber_address(fiber)
    worker = Poller.running_worker(state, fiber_id)
    live = worker || Poller.live_session_for_fiber(state, fiber_id, fiber["uid"])

    if live && not turn_over?(worker, fiber) do
      state
    else
      replace_pulse_session(state, fiber, now)
    end
  end

  defp replace_pulse_session(state, fiber, now) do
    fiber_id = Poller.fiber_address(fiber)

    with {:ok, next} <- Poller.cut_open_session(state, fiber_id, fiber["uid"]) do
      if Poller.running_worker(next, fiber_id) do
        next
      else
        {next, result} = Launch.do_dispatch_fiber(next, fiber, resume_mode: "fresh")

        if match?({:ok, _}, result) do
          pulses = next.pulses |> Shuttle.Pulse.advance(fiber, now)

          persist_pulses(
            next,
            Shuttle.Pulse.delivered(pulses, Poller.runtime_key_for_fiber(fiber), now)
          )
        else
          next
        end
      end
    else
      {:error, _reason, next} -> next
    end
  end

  defp pulse_idle?(state, worker, fiber) do
    uuid = Poller.worker_session_uuid(worker, fiber)

    is_binary(uuid) and
      at_rest?(
        uuid,
        Poller.worker_cli(worker, fiber),
        get_in(state.task_reads, [uuid, :tasks]) || []
      )
  end

  # A window's fresh session replaces a conversation whose turn has ended and that
  # asks the human nothing. Background work and open tasks don't hold it: a
  # subagent stays counted after it reports.
  defp turn_over?(worker, fiber) do
    uuid = Poller.worker_session_uuid(worker, fiber)

    is_binary(uuid) and
      (match?(%{background: true}, activity(worker, fiber)) or
         at_rest?(uuid, Poller.worker_cli(worker, fiber), []))
  end

  defp activity(worker, fiber),
    do: Poller.session_activity()[Poller.worker_session_uuid(worker, fiber)]

  defp quiet_run_since(worker, fiber, tasks, now_ms \\ System.system_time(:millisecond)) do
    open_task? = Enum.any?(tasks, &(task_status(&1) in ["pending", "in_progress"]))

    with false <- open_task?,
         floor_ms when floor_ms > 0 <- worker_start_floor_ms(worker, fiber),
         true <- now_ms - floor_ms > Shuttle.WaitingTracker.max_age_ms() do
      floor_ms
    else
      _ -> nil
    end
  end

  defp worker_start_floor_ms(worker, fiber) do
    dispatched_ms =
      case Shuttle.Continuation.dispatched_at(fiber) do
        %DateTime{} = at -> DateTime.to_unix(at, :millisecond)
        _ -> 0
      end

    started_ms =
      case Map.get(worker || %{}, :started_at) do
        %DateTime{} = at -> DateTime.to_unix(at, :millisecond)
        _ -> 0
      end

    max(dispatched_ms, started_ms)
  end

  defp task_status(task), do: task["status"] || task[:status]
  defp at_rest?(uuid, cli, tasks), do: turn_state(uuid, cli, tasks) == :idle
end
