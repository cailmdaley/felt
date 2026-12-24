defmodule Shuttle.Poller.Migration do
  @moduledoc """
  Journaled worker-migration execution, rollback, and boot recovery for
  `Shuttle.Poller`.
  """

  require Logger

  alias Shuttle.{Poller, WorkerWatcher}

  def migrate_worker(state, plan) do
    plan = put_in(plan.worker[:context_harness], Poller.worker_cli(plan.worker, plan.from))

    with :ok <- Shuttle.LifecycleStore.apply_migration(plan.documents, "check", state.runner),
         {:ok, entry} <- Shuttle.MigrationJournal.create(plan, state.own_host_id) do
      case complete_migration(state, entry, plan.worker) do
        {:ok, new} ->
          state = publish_migration(state, plan, new) |> refresh_migration_documents(plan)
          {{:ok, Shuttle.Migration.reply(plan.from, plan.to, plan.uuid)}, state}

        error ->
          reverse_migration(state, plan, entry, error)
      end
    else
      {:error, _} = error -> {error, state}
    end
  end

  def recover_migrations(state) do
    result =
      with {:ok, entries} <- Shuttle.MigrationJournal.pending(state.own_host_id) do
        Enum.reduce_while(entries, :ok, fn entry, :ok ->
          case complete_migration(state, entry) do
            {:ok, _} -> {:cont, :ok}
            error -> {:halt, error}
          end
        end)
      end

    case result do
      :ok ->
        %{state | reconciliation_hold: nil}

      error ->
        Logger.error("Migration reconciliation holds every launch: #{inspect(error)}")
        %{state | reconciliation_hold: inspect(error)}
    end
  end

  defp reverse_migration(state, plan, entry, cause) do
    # Direction is durable before the first compensating operation. A crash
    # during rollback resumes rollback, never the abandoned forward operation.
    result =
      with {:ok, reverse} <- Shuttle.MigrationJournal.reverse(entry),
           {:ok, restored} <- complete_migration(state, reverse, plan.worker),
           do: {:ok, restored}

    case result do
      {:ok, restored} ->
        state = publish_migration(state, plan, restored) |> refresh_migration_documents(plan)
        {{:error, {:migration_failed, cause}}, state}

      failure ->
        {{:error, {:rollback_failed, failure}}, %{state | reconciliation_hold: inspect(failure)}}
    end
  end

  defp publish_migration(state, plan, worker) do
    keys = [Poller.runtime_key_for_fiber(plan.from), Poller.runtime_key_for_fiber(plan.to)]
    key = worker.uid || worker.fiber_id

    %{
      state
      | running: state.running |> Map.drop(keys) |> Map.put(key, worker),
        dispatch_failures: Map.drop(state.dispatch_failures, keys),
        resume_loop: Map.drop(state.resume_loop, keys)
    }
    |> Poller.note_running(key)
  end

  defp migration_metadata(entry, fiber, session) do
    captured =
      Map.new(~w(context_harness agent_id role)a, &{&1, entry["worker"][Atom.to_string(&1)]})

    Map.merge(captured, %{
      fiber_id: fiber["id"],
      uid: fiber["uid"],
      felt_store: fiber["store"],
      session: session,
      session_uuid: entry["uuid"],
      identity_captured: true,
      started_at: DateTime.utc_now(),
      last_activity_at: DateTime.utc_now()
    })
  end

  defp complete_migration(state, entry, live_worker \\ nil) do
    forward? = entry["direction"] == "forward"

    {vacated, target, vacated_session, target_session} =
      if forward? do
        {entry["from"], entry["to"], entry["worker"]["session"], entry["session"]}
      else
        {entry["to"], entry["from"], entry["session"], entry["worker"]["session"]}
      end

    old = migration_metadata(entry, vacated, vacated_session)
    new = migration_metadata(entry, target, target_session)

    new =
      if live_worker do
        new
        |> Map.put(:pid, live_worker.pid)
        |> Map.put(:quiet_resume, Map.get(live_worker, :quiet_resume, false))
        |> then(fn meta ->
          case Map.get(live_worker, :transcript_seen) do
            seen when is_binary(seen) -> Map.put(meta, :transcript_seen, seen)
            _ -> meta
          end
        end)
      else
        new
      end

    with true <- entry["host"] == state.own_host_id,
         :ok <- Shuttle.Migration.reconcile_backend(state, entry),
         :ok <-
           Shuttle.LifecycleStore.apply_migration(
             entry["documents"],
             entry["direction"],
             state.runner
           ),
         # The conversation lives on at its new fiber, so the vacated one keeps a
         # worker identity without a conversation: with none, its unread lines
         # would be carried to the vacated fiber's next worker.
         {:ok, _, _, _} <-
           Poller.persist_context_receiver(state, old, Map.put(old, :session_uuid, nil)),
         {:ok, epoch, harness, address} <- Poller.persist_context_receiver(state, new, new),
         :ok <- rebind_migration_watcher(new),
         :ok <-
           Shuttle.SessionLedger.record_checked(
             fiber: new.fiber_id,
             uid: new.uid,
             session: entry["uuid"],
             fiber_path: target["path"],
             tmux: new.session,
             kind: if(forward?, do: :migrate, else: :resume),
             host: state.own_host_id,
             harness: harness,
             agent: new[:agent_id],
             role: new[:role]
           ),
         :ok <- Shuttle.MigrationJournal.clear(entry) do
      terminal = if get_in(entry, ["backend", "type"]) == "rex", do: new.session

      with true <- is_binary(terminal),
           {:ok, %{"bindings" => %{^terminal => _}}} <- Shuttle.Terminal.RexBindings.read(),
           :ok <- Shuttle.Terminal.RexBindings.put_fiber(terminal, new.fiber_id) do
        Shuttle.Terminal.RexTree.refresh(state.runner)
      end

      {:ok,
       Map.merge(new, %{context_epoch: epoch, context_harness: harness, context_address: address})}
    else
      false -> {:error, :journal_other_host}
      error -> {:error, {:reconciliation_required, error}}
    end
  end

  defp rebind_migration_watcher(%{pid: pid} = meta) when is_pid(pid) do
    WorkerWatcher.migrate(pid, meta.fiber_id, meta.session, meta.uid, meta.felt_store)
  catch
    :exit, _ -> {:error, :watcher_unavailable}
  end

  defp rebind_migration_watcher(_), do: :ok

  defp refresh_migration_documents(state, plan) do
    Enum.reduce([plan.from, plan.to], state, fn fiber, state ->
      state = Poller.refresh_document_entry(state, fiber["id"])
      # Degraded listings are still dispatch inputs. Replace their old runtime
      # too, so a failed next read cannot resurrect the source's moved UUID.
      case Poller.fetch_fiber_full(fiber["id"], state) do
        {:ok, fresh} ->
          listings =
            Map.new(state.last_known_listings, fn {store, rows} ->
              {store,
               Enum.map(rows, fn row -> if row["uid"] == fiber["uid"], do: fresh, else: row end)}
            end)

          %{state | last_known_listings: listings}

        _ ->
          listings =
            Map.new(state.last_known_listings, fn {store, rows} ->
              {store, Enum.reject(rows, &(&1["uid"] == fiber["uid"]))}
            end)

          %{state | last_known_listings: listings}
      end
    end)
  end
end
