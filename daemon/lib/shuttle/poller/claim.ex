defmodule Shuttle.Poller.Claim do
  @moduledoc """
  Session claim flow (`POST /api/v1/claim`): validates a live external or
  capture terminal against a fiber, renames it to the canonical worker name,
  records its receipt and ledger entry, and registers it with `Shuttle.Poller`.
  """

  require Logger

  alias Shuttle.{Dispatcher, Poller}
  alias Shuttle.Poller.{Eligibility, State}

  def do_claim_session(%State{} = state, fiber_id, uid, tmux_session, opts) do
    state = Poller.reconcile_running_fiber(state, fiber_id)
    canonical = Dispatcher.session_name(fiber_id, uid)
    interrupted = interrupted_claim?(state.runner, tmux_session, canonical, opts)

    state =
      if interrupted and Poller.running_worker(state, fiber_id) do
        Poller.stop_watcher(Poller.running_worker(state, fiber_id))
        Poller.remove_running(state, Poller.running_key(state, fiber_id))
      else
        state
      end

    running = Poller.running_worker(state, fiber_id)

    live_session =
      case Poller.fetch_fiber_full(fiber_id, state) do
        {:ok, fiber} ->
          if not interrupted and Dispatcher.worker_present?(fiber, state.runner),
            do:
              Shuttle.Terminal.worker_name(
                state.runner,
                Dispatcher.session_name(fiber["id"], fiber["uid"])
              )

        {:error, _} ->
          nil
      end

    cond do
      running != nil and Shuttle.Terminal.native_ref?(tmux_session) ->
        with true <- Shuttle.ULID.from_tmux(running.session) == uid,
             Shuttle.Terminal.Rex <- Shuttle.Terminal.locate(state.runner, running.session),
             {:ok, source} <- claim_terminal_source(state.runner, tmux_session, opts),
             :ok <- Shuttle.Terminal.rename(state.runner, source, running.session) do
          repair_claim_identity(state, fiber_id, running, opts)
        else
          _ -> {state, {:error, :already_running}}
        end

      running != nil and
          (running.session == tmux_session or
             claim_retry?(state.runner, running, tmux_session, opts)) ->
        repair_claim_identity(state, fiber_id, running, opts)

      running != nil ->
        {state, {:error, :already_running}}

      live_session != nil and live_session != tmux_session and
          (not Shuttle.Terminal.native_ref?(tmux_session) or
             Shuttle.Terminal.locate(state.runner, live_session) != Shuttle.Terminal.Rex) ->
        {state, {:error, :already_running}}

      not Poller.already_running_session?(state, tmux_session) ->
        {state, {:error, :session_not_found}}

      true ->
        case Poller.fetch_fiber_full(fiber_id, state) do
          {:error, _} ->
            {state, {:error, :not_found}}

          {:ok, fiber} ->
            cond do
              Map.get(fiber, "status") == "closed" ->
                {state, {:error, :closed}}

              not is_map(Map.get(fiber, "shuttle")) ->
                {state, {:error, :not_installed}}

              Dispatcher.session_name(fiber_id, Map.get(fiber, "uid")) == nil ->
                {state, {:error, :uid_missing}}

              not Eligibility.host_owned?(Map.get(fiber, "shuttle", %{}), state.own_host_id) ->
                {state, {:error, :foreign_host}}

              true ->
                register_claimed_session(state, fiber_id, fiber, tmux_session, opts)
            end
        end
    end
  end

  defp interrupted_claim?(_runner, source, source, _opts), do: false
  defp interrupted_claim?(_runner, _source, nil, _opts), do: false

  defp interrupted_claim?(runner, session, canonical, opts) do
    with {:ok, source} <- claim_terminal_source(runner, session, opts),
         backend when not is_nil(backend) <- Shuttle.Terminal.locate(runner, source),
         true <- Enum.all?(Shuttle.Terminal.backends(), &(&1.probe(runner, canonical) == :absent)) do
      Shuttle.WorkerProcess.interrupted_claim?(runner, claim_script_source(source), canonical)
    else
      _ -> false
    end
  end

  defp claim_retry?(runner, worker, source, opts) do
    with %{source: ^source, identity: identity, uuid: uuid} when not is_nil(identity) <-
           Map.get(worker, :claim),
         true <- uuid == present_string(opts[:session_uuid]),
         false <- Shuttle.Terminal.present?(runner, source, launch_evidence: false),
         {:ok, ^identity} <- Shuttle.Terminal.identity(runner, worker.session) do
      true
    else
      _ -> false
    end
  end

  defp repair_claim_identity(state, fiber_id, worker, opts) do
    uuid = present_string(Keyword.get(opts, :session_uuid))
    current = Poller.worker_session_uuid(worker, Poller.cached_fiber(state, fiber_id))
    result = {:ok, %{session: worker.session, agent_id: Map.get(worker, :agent_id)}}

    if current == nil and uuid != nil do
      store = Poller.owning_store(fiber_id, state)

      case Shuttle.Continuation.backfill_session_uuid(state.runner, store, fiber_id, uuid) do
        :ok ->
          key = Poller.running_key(state, fiber_id)

          boundary =
            get_in(Poller.cached_fiber(state, fiber_id) || %{}, [
              "shuttle",
              "runtime",
              "dispatched_at"
            ])

          signal = Dispatcher.pending_resume_fallback(worker.session, boundary)

          if signal && Shuttle.FS.exists?(signal),
            do: Dispatcher.complete_resume_fallback(signal, uuid)

          worker =
            worker
            |> Map.put(:session_uuid, uuid)
            |> Map.put(:identity_captured, true)
            |> Map.delete(:identity_error)

          Shuttle.SessionLedger.record(
            fiber: fiber_id,
            uid: Poller.metadata_uid(worker),
            session: uuid,
            tmux: worker.session,
            kind: :claim,
            agent: explicit_claim_agent(opts),
            role: Map.get(worker, :role)
          )

          state = Poller.put_running(state, key, worker)
          {Poller.refresh_worker_document(state, fiber_id), result}

        {:error, reason} ->
          {state, {:error, reason}}
      end
    else
      {state, result}
    end
  end

  defp register_claimed_session(%State{} = state, fiber_id, fiber, tmux_session, opts) do
    agent_id = Keyword.get(opts, :agent) || Eligibility.agent_id_from_fiber(fiber)
    canonical = Dispatcher.session_name(fiber_id, Map.get(fiber, "uid"))

    identity =
      with {:ok, source} <- claim_terminal_source(state.runner, tmux_session, opts),
           {:ok, identity} <- Shuttle.Terminal.identity(state.runner, source) do
        identity
      else
        _ -> nil
      end

    rename_result =
      case rename_claim_terminal(
             state.runner,
             tmux_session,
             canonical,
             Keyword.put(opts, :fiber, fiber_id)
           ) do
        :ok ->
          {:ok, canonical}

        {:error, reason} ->
          Logger.warning("claim: rename #{tmux_session} → #{canonical} failed: #{reason}")
          {:error, :rename_failed}
      end

    case rename_result do
      {:error, _} = error ->
        {state, error}

      {:ok, session} ->
        record_claimed_process(state.runner, fiber_id, session, tmux_session, opts[:harness_pid])

        claim = %{
          source: tmux_session,
          identity: identity,
          uuid: present_string(opts[:session_uuid])
        }

        register_renamed_session(
          state,
          fiber_id,
          fiber,
          session,
          agent_id,
          Keyword.put(opts, :claim, claim)
        )
    end
  end

  defp record_claimed_process(runner, fiber_id, canonical, source, pid)
       when is_integer(pid) and pid > 0 do
    released_as =
      if Shuttle.Terminal.native_ref?(source),
        do: fiber_id |> String.split("/") |> List.last(),
        else: source

    case Shuttle.Terminal.Receipts.claim(runner, canonical, pid, released_as) do
      :ok ->
        :ok

      {:error, reason} ->
        Logger.warning(
          "claim #{fiber_id}: harness pid #{pid} not recorded (#{inspect(reason)}); " <>
            "its exit will be seen only through the terminal"
        )
    end
  end

  defp record_claimed_process(_runner, _fiber_id, _canonical, _source, _pid), do: :ok

  defp rename_claim_terminal(runner, session, canonical, opts) do
    with {:ok, source} <- claim_terminal_source(runner, session, opts) do
      script_source = claim_script_source(source)
      aliases = Shuttle.WorkerProcess.claim_aliases(runner, script_source, canonical)

      with :ok <- Shuttle.WorkerProcess.write_migration_aliases(aliases) do
        case Shuttle.Terminal.rename(runner, source, canonical, fiber: opts[:fiber]) do
          :ok ->
            :ok

          error ->
            Shuttle.WorkerProcess.restore_migration_aliases(aliases)
            error
        end
      end
    end
  end

  defp claim_script_source(source) do
    if Shuttle.Terminal.native_ref?(source) do
      with {:ok, %{"bindings" => bindings}} <- Shuttle.Terminal.RexBindings.read(),
           [{name, _}] <-
             Enum.filter(bindings, fn {_name, binding} ->
               source in [binding["session_id"], binding["block_id"]]
             end) do
        name
      else
        _ -> source
      end
    else
      source
    end
  end

  defp claim_terminal_source(runner, "session:" <> _ = session, opts) do
    case opts[:tmux_pane] do
      nil ->
        {:ok, session}

      "" ->
        {:ok, session}

      "block:" <> _ = block ->
        if Shuttle.Terminal.owns_pane?(runner, session, block),
          do: {:ok, block},
          else: {:error, :rename_failed}

      _ ->
        {:error, :rename_failed}
    end
  end

  defp claim_terminal_source(_runner, session, _opts), do: {:ok, session}

  defp register_renamed_session(%State{} = state, fiber_id, fiber, session, agent_id, opts) do
    running_meta =
      Poller.new_running_meta(
        fiber_id,
        fiber,
        session,
        agent_id,
        Poller.owning_store(fiber_id, state)
      )
      |> Map.put(:session_uuid, present_string(Keyword.get(opts, :session_uuid)))
      |> Map.put(:claim, opts[:claim])
      |> Map.update!(
        :run_observation,
        &Poller.with_launch(&1, DateTime.to_iso8601(DateTime.utc_now()))
      )

    case Poller.register_running(
           state,
           fiber_id,
           Poller.runtime_key_for_fiber(fiber),
           running_meta
         ) do
      {:ok, state} ->
        {state, fiber} =
          case log_worker_claim(state, fiber_id, opts) do
            :ok ->
              case Poller.fetch_fiber_full(fiber_id, state) do
                {:ok, current} ->
                  key = Poller.running_key(state, fiber_id)

                  # Now that the document names the claiming agent, its harness is known.
                  running =
                    Map.update!(
                      state.running,
                      key,
                      &Map.merge(&1, %{
                        run_observation: current,
                        context_harness: Poller.worker_cli(nil, current)
                      })
                    )

                  {%{state | running: running}, current}

                {:error, _} ->
                  {state, fiber}
              end

            {:error, reason} ->
              Logger.warning(
                "Claim #{fiber_id}: runtime mirror failed; durable receiver retained: #{inspect(reason)}"
              )

              key = Poller.running_key(state, fiber_id)
              worker = Map.put(state.running[key], :identity_error, inspect(reason))
              {%{state | running: Map.put(state.running, key, worker)}, fiber}
          end

        Shuttle.SessionLedger.record(
          fiber: fiber_id,
          uid: Map.get(fiber, "uid"),
          session: Keyword.get(opts, :session_uuid),
          tmux: session,
          harness:
            Shuttle.SessionLedger.harness_for_cli(
              get_in(fiber, ["shuttle", "resolved", "agent", "cli"])
            ),
          kind: :claim,
          agent: explicit_claim_agent(opts),
          role: get_in(fiber, ["shuttle", "role"])
        )

        state = Poller.refresh_document_entry(state, fiber_id)
        Logger.info("Claimed session #{session} for #{fiber_id} (agent=#{agent_id})")
        {state, {:ok, %{session: session, agent_id: agent_id}}}

      {:error, reason} ->
        Logger.error("Failed to start watcher for claimed #{fiber_id}: #{inspect(reason)}")
        {state, {:error, :watcher_start_failed}}
    end
  end

  defp log_worker_claim(%State{} = state, fiber_id, opts) do
    felt_store = Poller.owning_store(fiber_id, state)

    Shuttle.Continuation.write_dispatch(state.runner, felt_store, fiber_id, %{
      session_uuid: present_string(Keyword.get(opts, :session_uuid)),
      agent: explicit_claim_agent(opts)
    })
  end

  defp explicit_claim_agent(opts) do
    case Keyword.get(opts, :agent) do
      agent when is_binary(agent) -> if String.trim(agent) == "", do: nil, else: agent
      _ -> nil
    end
  end

  defp present_string(value) when is_binary(value) and value != "", do: value
  defp present_string(_value), do: nil
end
