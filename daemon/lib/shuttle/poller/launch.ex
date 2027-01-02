defmodule Shuttle.Poller.Launch do
  @moduledoc """
  Explicit dispatch request handling, forced-start directory/arming preparation,
  inbox launch admission, and worker spawn orchestration for `Shuttle.Poller`.
  """

  require Logger

  alias Shuttle.{Dispatcher, Poller}
  alias Shuttle.Poller.{Breakers, Discovery, Eligibility, Pulse, SessionReconciliation, State}

  # What a second try of a launch that never began keeps of the first.
  @relaunch_opts [
    :user_message,
    :user_message_from,
    :resume_mode,
    :inbox,
    :ad_hoc,
    :swarm,
    :second_try,
    :avoid_agent
  ]

  def dispatch_request(state, fiber_id, opts) do
    {runtime_key, fiber_id} = Poller.resolve_identity(state, fiber_id)
    state = Poller.reconcile_running_fiber(state, fiber_id)
    uid = Poller.resolved_uid(state, fiber_id, runtime_key)

    preparation =
      cond do
        Keyword.get(opts, :existing_only, false) ->
          if Keyword.get(opts, :resume_mode) == "previous" and
               is_binary(Keyword.get(opts, :user_message)) and
               is_binary(Poller.live_session_for_fiber(state, fiber_id, uid)),
             do: {:ok, state},
             else: {:error, :no_live_worker, state}

        Keyword.get(opts, :inbox, false) ->
          replacing = Keyword.get(opts, :inbox_replace, false)

          with {:ok, fiber} <- fetch_fiber_for_dispatch(fiber_id, state, uid),
               :ok <-
                 if(Discovery.unreadable?(fiber),
                   do:
                     {:error,
                      {:not_eligible, {:unreadable, Map.get(fiber, "path"), fiber["unreadable"]}}},
                   else: Shuttle.Delivery.inbox_gate(fiber, state.own_host_id)
                 ),
               :ok <-
                 check_idle_before(
                   state,
                   fiber,
                   runtime_key,
                   Keyword.get(opts, :idle_before_ms)
                 ) do
            inbox_admission(state, fiber_id, runtime_key, replacing)
          else
            {:error, reason} -> {:error, reason, state}
          end

        true ->
          prepare_dispatch_start(state, fiber_id, runtime_key, opts)
      end

    case preparation do
      {:ok, state} ->
        case dispatch_prepared(state, fiber_id, runtime_key, uid, opts) do
          {:pasted, result, state} ->
            state =
              if Keyword.get(opts, :clear_ask, true) == false do
                state
              else
                case Keyword.get(opts, :answered_by) do
                  nil ->
                    state

                  from ->
                    elem(
                      Poller.write_lifecycle(
                        state,
                        :clear_ask,
                        fiber_id,
                        clear_ask_args(from, opts)
                      ),
                      1
                    )
                end
              end

            {:reply, result, state}

          {:reply, {:ok, _} = result, state} ->
            {_, state} =
              cond do
                Keyword.get(opts, :clear_ask, true) == false ->
                  {:ok, state}

                Keyword.get(opts, :inbox, false) ->
                  {:ok, state}

                Keyword.get(opts, :answered_by) ->
                  Poller.write_lifecycle(
                    state,
                    :clear_ask,
                    fiber_id,
                    clear_ask_args(Keyword.get(opts, :answered_by), opts)
                  )

                Keyword.get(opts, :line_recorded, false) ->
                  Poller.write_lifecycle(state, :clear_ask, fiber_id, ["--no-board"])

                true ->
                  Poller.write_lifecycle(state, :clear_ask, fiber_id)
              end

            {:reply, result, state}

          other ->
            other
        end

      {:error, reason, state} ->
        {:reply, {:error, reason}, state}
    end
  end

  def inbox_admission(state, fiber_id, runtime_key, replacing \\ false) do
    cond do
      Poller.tracked?(state, fiber_id, runtime_key) and not replacing ->
        {:error, :running, state}

      not is_nil(state.reconciliation_hold) ->
        {:error, :reconciliation_required, state}

      state.boot_quarantine or not state.contract_check.ok ->
        {:error, :held, park_inbox_launch(state, fiber_id, runtime_key)}

      Poller.available_slots(state) <= 0 and
          not (replacing and Poller.tracked?(state, fiber_id, runtime_key)) ->
        {:error, :full, state}

      Breakers.resume_loop_open?(state, runtime_key) ->
        {:error, :resume_loop, state}

      Breakers.preflight_cooldown_open?(state, runtime_key) ->
        {:error, :preflight_cooldown, state}

      Breakers.dispatch_failure_cooldown_open?(state, runtime_key) ->
        {:error, :dispatch_cooldown, state}

      true ->
        {:ok, state}
    end
  end

  def do_dispatch_fiber(%State{} = state, fiber, opts \\ []) do
    fiber_id = Map.get(fiber, "id", "")

    project_dir =
      if is_binary(Keyword.get(opts, :work_dir)),
        do: {:ok, nil},
        else: Eligibility.project_dir_for_dispatch(fiber)

    case project_dir do
      {:error, reason} ->
        {Breakers.record_dispatch_failure(state, fiber, reason),
         {:error, {:not_eligible, reason}}}

      {:ok, project_dir} ->
        runtime_key = Poller.runtime_key_for_fiber(fiber)

        state =
          if Keyword.get(opts, :force, false),
            do: Breakers.clear_resume_loop(state, runtime_key),
            else: state

        felt_store = Poller.owning_store(fiber_id, state)
        work_dir = Keyword.get(opts, :work_dir) || project_dir || felt_store
        spawn_worker(state, fiber, fiber_id, runtime_key, felt_store, work_dir, opts)
    end
  end

  defp check_idle_before(_state, _fiber, _runtime_key, nil), do: :ok

  defp check_idle_before(state, fiber, runtime_key, cutoff_ms) when is_integer(cutoff_ms) do
    pulse_sending? =
      Enum.any?(state.pulse_jobs, fn {_, {job_key, _}} -> job_key == runtime_key end)

    if pulse_sending? do
      {:error, :worker_in_use}
    else
      worker =
        Map.get(state.running, runtime_key) ||
          Poller.running_worker(state, Poller.fiber_address(fiber))

      uuid = worker && Poller.worker_session_uuid(worker, fiber)

      current_uuid =
        if is_binary(uuid), do: Shuttle.SessionBinding.current(Poller.session_bindings(), uuid)

      tasks = get_in(state.task_reads, [current_uuid, :tasks]) || []

      case Pulse.orchestrator_idle_state(worker, fiber, tasks, System.system_time(:millisecond)) do
        {:idle, since, _prev} when since <= cutoff_ms -> :ok
        _ -> {:error, :worker_in_use}
      end
    end
  end

  defp clear_ask_args(from, opts) do
    case Keyword.get(opts, :answered_reply_to) do
      reply_to when is_binary(reply_to) and reply_to != "" ->
        ["--answered-by", from, "--reply-to", reply_to]

      _ ->
        ["--answered-by", from]
    end
  end

  defp park_inbox_launch(state, fiber_id, runtime_key) do
    parked =
      Map.put_new(state.parked_launches, runtime_key, %{
        fiber_id: fiber_id,
        uid: if(runtime_key != fiber_id, do: runtime_key),
        parked_at: DateTime.utc_now(),
        inbox: true
      })

    %{state | parked_launches: parked}
  end

  defp prepare_dispatch_start(state, fiber_id, runtime_key, opts) do
    if Keyword.get(opts, :force, false), do: release_gone_reservation(state, fiber_id, opts)
    prepare_forced_start(state, fiber_id, runtime_key, opts)
  end

  defp release_gone_reservation(state, fiber_id, opts) do
    with {:ok, fiber} <- fetch_fiber_for_dispatch(fiber_id, state),
         true <- Eligibility.dispatch_eligible?(fiber, state, opts),
         session when is_binary(session) <- Dispatcher.session_name(fiber["id"], fiber["uid"]) do
      Shuttle.Terminal.release_gone_reservation(
        state.runner,
        Shuttle.Terminal.worker_name(state.runner, session)
      )
    end
  end

  defp dispatch_prepared(state, fiber_id, runtime_key, uid, opts) do
    case Poller.cut_open_session_for_fresh(state, fiber_id, runtime_key, uid, opts) do
      {:ok, state} -> dispatch_after_cut(state, fiber_id, runtime_key, uid, opts)
      {:error, reason, state} -> {:reply, {:error, reason}, state}
    end
  end

  defp labeled(message, opts) do
    case Keyword.get(opts, :user_message_from) do
      nil -> message
      from -> "[from #{from}]\n" <> message
    end
  end

  defp dispatch_after_cut(state, fiber_id, runtime_key, uid, opts) do
    message = Keyword.get(opts, :user_message)

    paste_into =
      if Keyword.get(opts, :resume_mode) == "previous" and is_binary(message),
        do: Poller.live_session_for_fiber(state, fiber_id, uid)

    worker_check =
      if is_binary(paste_into),
        do: :ok,
        else: Poller.open_worker_check(state, fiber_id, runtime_key)

    cond do
      is_binary(paste_into) ->
        case Shuttle.Terminal.paste(state.runner, paste_into, labeled(message, opts)) do
          :ok -> {:pasted, {:ok, paste_into}, state}
          {:error, reason} -> {:reply, {:error, {:paste_failed, reason}}, state}
        end

      Keyword.get(opts, :existing_only, false) ->
        {:reply, {:error, :no_live_worker}, state}

      worker_check != :ok ->
        state =
          case {worker_check, Poller.fetch_fiber_full(fiber_id, state)} do
            {{:error, {:launch_reserved, _} = reason}, {:ok, fiber}} ->
              Breakers.record_dispatch_failure(state, fiber, reason)

            _ ->
              state
          end

        {:reply, worker_check, state}

      true ->
        case fetch_fiber_for_dispatch(fiber_id, state, uid) do
          {:ok, fiber} ->
            if Eligibility.dispatch_eligible?(fiber, state, opts) do
              {new_state, result} = do_dispatch_fiber(state, fiber, opts)
              {:reply, result, new_state}
            else
              {:reply, {:error, Eligibility.dispatch_ineligible_reason(fiber, state, opts)},
               state}
            end

          {:error, reason} ->
            {:reply, {:error, reason}, state}
        end
    end
  end

  defp fetch_fiber_for_dispatch(fiber_id, state, uid \\ nil) do
    with {:error, reason} <- Poller.fetch_fiber_full(fiber_id, state),
         {:error, _} <- fetch_fiber_by_uid(uid, fiber_id, state) do
      case find_unreadable_row(state, fiber_id) || find_unreadable_row(state, uid) do
        %{} = row -> {:ok, row}
        nil -> {:error, reason}
      end
    end
  end

  defp fetch_fiber_by_uid(uid, fiber_id, state)
       when is_binary(uid) and uid != "" and uid != fiber_id do
    Poller.fetch_fiber_full(uid, state)
  end

  defp fetch_fiber_by_uid(_uid, _fiber_id, _state), do: {:error, :no_uid_fallback}

  def find_unreadable_row(state, fiber_id) when is_binary(fiber_id) and fiber_id != "" do
    upper = String.upcase(fiber_id)

    state.felt_stores
    |> Enum.flat_map(&Map.get(state.last_known_listings, &1, []))
    |> Enum.find(fn row ->
      Discovery.unreadable?(row) and
        (row["id"] == fiber_id or row["path"] == fiber_id or
           (is_binary(row["uid"]) and String.upcase(row["uid"]) == upper))
    end)
  end

  def find_unreadable_row(_state, _fiber_id), do: nil

  defp prepare_forced_start(%State{} = state, fiber_id, runtime_key, opts) do
    launches? =
      Keyword.get(opts, :force, false) and
        (Keyword.get(opts, :resume_mode) == "fresh" or
           not Poller.open_session?(state, fiber_id, runtime_key))

    if launches? do
      case fetch_fiber_for_dispatch(fiber_id, state) do
        {:ok, fiber} ->
          result =
            with :ok <- forced_eligibility(fiber, state, opts),
                 {:ok, directory} <- check_start_directory(state, fiber, opts) do
              if resumes_session?(opts), do: :ok, else: arm_start(state, fiber, directory)
            end

          case result do
            :ok ->
              {:ok, state}

            {:error, {:arm_refused, _} = reason} ->
              {:error, reason, Breakers.record_dispatch_failure(state, fiber, reason)}

            {:error, reason} ->
              {:error, reason, state}
          end

        {:error, reason} ->
          {:error, reason, state}
      end
    else
      {:ok, state}
    end
  end

  defp resumes_session?(opts), do: is_binary(Keyword.get(opts, :resume_session))

  defp forced_eligibility(fiber, state, opts) do
    if Eligibility.dispatch_eligible?(fiber, state, opts),
      do: :ok,
      else: {:error, Eligibility.dispatch_ineligible_reason(fiber, state, opts)}
  end

  defp check_start_directory(state, fiber, opts) do
    fiber_id = Map.get(fiber, "id", "")

    case {Keyword.get(opts, :project_dir), Keyword.get(opts, :work_dir)} do
      {nil, work_dir} when is_binary(work_dir) ->
        if Shuttle.FS.dir?(work_dir),
          do: {:ok, :declared},
          else: arm_refused(fiber_id, "#{work_dir} is not a directory on this host.", nil)

      {raw, _} when is_binary(raw) ->
        case Shuttle.CLI.run(["resolve-dir", raw], runner: state.runner) do
          {:ok, _resolved} ->
            {:ok, {:confirmed, raw}}

          {:command_error, code, output} ->
            arm_refused(
              fiber_id,
              cli_text(output, "`shuttle resolve-dir` exited #{code}"),
              "project_dir"
            )

          {:error, reason} ->
            arm_refused(fiber_id, "`shuttle resolve-dir` could not run: #{inspect(reason)}", nil)
        end

      {nil, nil} ->
        case Eligibility.declared_project_dir(Map.get(fiber, "shuttle")) do
          nil ->
            {:ok, :declared}

          dir ->
            if Shuttle.FS.dir?(dir),
              do: {:ok, :declared},
              else:
                arm_refused(
                  fiber_id,
                  "#{fiber_id}'s project_dir #{dir} is not a directory on this host.",
                  "project_dir"
                )
        end
    end
  end

  defp arm_start(state, fiber, {:confirmed, raw}),
    do: cli_reopen(state, Map.get(fiber, "id", ""), ["--project-dir", raw])

  defp arm_start(state, fiber, :declared) do
    fiber_id = Map.get(fiber, "id", "")
    status = Map.get(fiber, "status")

    cond do
      status == "active" ->
        :ok

      status == "closed" or Poller.fiber_kind(fiber) == "standing" ->
        cli_reopen(state, fiber_id, [])

      true ->
        :ok
    end
  end

  defp cli_reopen(state, fiber_id, args) do
    case Shuttle.CLI.run_lifecycle("reopen", fiber_id, args,
           runner: state.runner,
           felt_store: Poller.owning_store(fiber_id, state)
         ) do
      {:ok, output} ->
        Logger.info("Force-dispatch armed #{fiber_id}: #{String.trim(output)}")
        :ok

      {:command_error, code, output} ->
        arm_refused(fiber_id, cli_text(output, "`shuttle reopen` exited #{code}"), nil)

      {:error, reason} ->
        arm_refused(fiber_id, "`shuttle reopen` could not run: #{inspect(reason)}", nil)
    end
  end

  defp cli_text(output, fallback) do
    case String.trim(to_string(output)) do
      "" -> fallback
      text -> text
    end
  end

  defp arm_refused(fiber_id, message, needs) do
    Logger.error("Force-dispatch of #{fiber_id} refused before anything changed: #{message}")
    {:error, {:arm_refused, %{message: message, needs: needs}}}
  end

  defp spawn_worker(state, fiber, fiber_id, runtime_key, felt_store, work_dir, opts) do
    # A run started for the inbox is a new one, whatever the last run left.
    restoration =
      not Keyword.get(opts, :force, false) and
        not (Keyword.get(opts, :inbox, false) and Eligibility.standing?(fiber)) and
        is_nil(Keyword.get(opts, :user_message)) and
        is_nil(Keyword.get(opts, :resume_mode)) and
        Eligibility.restores?(fiber, state)

    prompt_context =
      Poller.dispatch_prompt_context(fiber, Keyword.put(opts, :restoration, restoration))

    identity_token = make_ref()

    case Dispatcher.dispatch(
           fiber_id,
           poller: state.self_ref,
           identity_to: self(),
           identity_token: identity_token,
           own_host_id: state.own_host_id,
           runner: state.runner,
           work_dir: work_dir,
           prompt_context: prompt_context,
           felt_store: felt_store,
           force: Keyword.get(opts, :force, false),
           inbox: Keyword.get(opts, :inbox, false),
           swarm: Keyword.get(opts, :swarm, false),
           user_message: Keyword.get(opts, :user_message),
           user_message_from: Keyword.get(opts, :user_message_from),
           resume_mode: Keyword.get(opts, :resume_mode),
           resume_session: Keyword.get(opts, :resume_session),
           restoration: restoration,
           session_agent: Keyword.get(opts, :session_agent),
           avoid_agent: Keyword.get(opts, :avoid_agent),
           threads: Poller.cached_thread_inputs(state),
           exclude: Poller.other_worker_sessions(state, Poller.session_bindings(), runtime_key)
         ) do
      {:ok, session} ->
        dispatched_fiber =
          case Poller.fetch_fiber_full(fiber_id, state) do
            {:ok, current} -> current
            {:error, _} -> fiber
          end

        launch_attempt = Shuttle.Terminal.LaunchAttempts.get(session)
        quiet_resume = match?({:ok, %{"quiet" => true}}, launch_attempt)

        prepared_started_at =
          case launch_attempt do
            {:ok, %{"dispatch" => %{"dispatched_at" => stamp}}} when is_binary(stamp) ->
              case DateTime.from_iso8601(stamp) do
                {:ok, ts, _} -> ts
                _ -> nil
              end

            _ ->
              nil
          end

        facts =
          case launch_attempt do
            {:ok, %{"dispatch" => %{} = facts}} -> facts
            _ -> %{}
          end

        dispatched_fiber =
          if facts == %{} do
            dispatched_fiber
          else
            recorded = Map.take(facts, ["dispatched_at", "run_id", "session_uuid", "agent"])
            runtime = get_in(dispatched_fiber, ["shuttle", "runtime"]) || %{}
            put_in(dispatched_fiber, ["shuttle", "runtime"], Map.merge(runtime, recorded))
          end

        running_meta =
          fiber_id
          |> Poller.new_running_meta(
            dispatched_fiber,
            session,
            Eligibility.agent_id_from_fiber(dispatched_fiber),
            felt_store
          )
          |> Poller.with_launched_agent(facts)
          |> Map.merge(Poller.running_prompt_metadata(prompt_context))
          |> Map.put(:identity_token, identity_token)
          |> Map.put(:session_uuid, nil)
          |> Map.put(:quiet_resume, quiet_resume)
          |> Map.put(:relaunch, Keyword.take(opts, @relaunch_opts))
          |> then(fn meta ->
            if prepared_started_at,
              do: Map.put(meta, :started_at, prepared_started_at),
              else: meta
          end)

        case Poller.register_running(state, fiber_id, runtime_key, running_meta) do
          {:ok, state} ->
            state =
              state
              |> Poller.refresh_worker_document(fiber_id)
              |> Poller.consume_dispatched_identity(fiber_id, identity_token)

            {state, {:ok, session}}

          {:error, reason} ->
            Logger.error("Failed to start watcher for #{fiber_id}: #{inspect(reason)}")
            state = Breakers.record_dispatch_failure(state, fiber, :watcher_start_failed)
            {state, {:error, :watcher_start_failed}}
        end

      {:error, :already_running} ->
        state = SessionReconciliation.adopt_session(state, fiber_id)
        state = %{state | dispatch_failures: Map.delete(state.dispatch_failures, runtime_key)}
        {state, {:error, :already_running}}

      {:error, {:backend_not_ready, message} = reason} ->
        Logger.debug("Dispatch waiting for #{fiber_id}: #{message}")
        {Breakers.record_dispatch_failure(state, fiber, reason), {:error, reason}}

      {:error, reason} ->
        if Keyword.get(opts, :inbox, false) and Shuttle.Delivery.gate_refusal?(reason),
          do: {state, {:error, reason}},
          else: {failed_dispatch(state, fiber, fiber_id, reason), {:error, reason}}
    end
  end

  defp failed_dispatch(state, fiber, fiber_id, reason) do
    previous = Map.get(state.dispatch_failures, Poller.runtime_key_for_fiber(fiber))

    if previous &&
         Breakers.dispatch_failure_key(previous.reason) == Breakers.dispatch_failure_key(reason),
       do: Logger.debug("Dispatch still failing for #{fiber_id}: #{inspect(reason)}"),
       else: Logger.warning("Dispatch failed for #{fiber_id}: #{inspect(reason)}")

    Breakers.record_dispatch_failure(state, fiber, reason)
  end
end
