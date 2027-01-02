defmodule Shuttle.Poller.SessionReconciliation do
  @moduledoc """
  Orphan adoption / live-session reconciliation for the poller.

  Workers survive daemon restarts in their terminal backend. This module
  re-adopts them at boot (`adopt_orphans/1`) and on every poll
  (`reconcile_orphaned_sessions/3`). Terminal and process inventories map each
  worker back to its fiber by the intrinsic uid in its `<leaf>-<uid>-shuttle`
  name, independent of the launch-time leaf. Open fibers acquire a watcher; a
  worker that already exited by its own verb (`Shuttle.Lifecycle.exit_ends_worker?/1`:
  its fiber closed under it, or it handed off) has its terminal stopped. Failed stops keep a watcher and retry at most
  once a minute. Unknown workers are left alone.

  Functions take the `Shuttle.Poller.State` struct and return updated state;
  the helpers they share with the rest of the poller live in `Shuttle.Poller`.
  """

  require Logger

  alias Shuttle.Poller
  alias Shuttle.Poller.{Operations, State}

  # Re-adopt every live shuttle tmux session at boot. The daemon was down or
  # restarting; the workers kept running. Each live session is mapped back to its
  # fiber and re-watched (or killed if the fiber has since closed).
  def adopt_orphans(%State{} = state) do
    {state, _procs} = adopt_orphans_with_procs(state)
    state
  end

  @doc false
  # Adopt again, before anything else, what a reconciliation hold left alone.
  def readopt(%State{adopted?: adopted?} = state) do
    state = adopt_orphans(%{state | adopted?: false})
    %{state | adopted?: adopted? or state.adopted?}
  end

  @doc false
  def adopt_orphans_with_procs(%State{} = state) do
    # A partial scan (terminals listed, process scan failed) adopts what it
    # positively saw. An {:error, :unknown} scan (wedged tmux, timeout) means the session list
    # is UNCERTAIN, not empty — adopting off an empty read would boot the
    # daemon believing no workers exist. Skip; the per-poll
    # reconcile_orphaned_sessions adopts them as soon as tmux answers.
    {scan, procs} = Shuttle.Terminal.list_workers_with_procs(state.runner)

    state =
      case scan do
        {complete, sessions} when complete in [:ok, :partial] ->
          state = Shuttle.Poller.Discovery.boot_seed(state)

          Poller.log_unreadable(
            %State{felt_stores: state.felt_stores, last_known_listings: %{}},
            state
          )

          lookup = candidate_uid_lookup(state)

          state =
            Enum.reduce(sessions, state, fn session, state_acc ->
              adopt_known_orphan_session(state_acc, lookup, session)
            end)

          listings_ok? = Enum.all?(state.felt_stores, &Map.has_key?(state.last_full_ids, &1))
          if complete == :ok, do: complete_adoption(state, listings_ok?), else: state

        {:error, :unknown} ->
          Logger.warning("tmux session scan unavailable (unknown state); skipping boot adoption")
          state
      end

    {state, procs}
  end

  # Per-poll reconcile: find live tmux sessions that have no watcher and adopt
  # them. Sessions already covered by a running entry are left alone. `scan` is
  # the cycle's `Poller.list_shuttle_sessions/1` result; on an :unknown scan
  # there is nothing safe to reconcile — retry next poll.
  def reconcile_orphaned_sessions(%State{} = state, scan, listings_ok?) do
    case scan do
      {:ok, sessions} -> state |> adopt_unwatched(sessions) |> complete_adoption(listings_ok?)
      {:partial, sessions} -> adopt_orphan_sessions(state, sessions)
      {:error, :unknown} -> state
    end
  end

  # Complete the same authority boundary at boot or after deferred recovery.
  # A successful scan alone cannot prove absence when document discovery is
  # partial. Re-adoption publishes the live identities first; revocation then
  # touches only untracked fibers, preserving unchanged workers' epochs.
  # It revokes what no worker holds, so it waits while a launch is under way. A
  # look only touches a tracked worker.
  defp complete_adoption(%State{adopted?: true} = state, _listings_ok?), do: state

  defp complete_adoption(state, listings_ok?) do
    if listings_ok? and Operations.only_looking?(state) do
      state = Poller.revoke_untracked_receivers(state)
      Poller.apply_boot_verdict(%{state | adopted?: true})
    else
      state
    end
  end

  defp adopt_unwatched(%State{} = state, sessions) do
    state = %{state | closed_session_retries: Map.take(state.closed_session_retries, sessions)}
    adopt_orphan_sessions(state, sessions)
  end

  # A partial inventory adopts what it saw but forgets nothing it missed.
  defp adopt_orphan_sessions(%State{} = state, sessions) do
    running_sessions = Enum.map(state.running, fn {_, meta} -> meta.session end) |> MapSet.new()

    orphan_sessions = Enum.reject(sessions, &MapSet.member?(running_sessions, &1))

    if orphan_sessions == [] do
      state
    else
      lookup = candidate_uid_lookup(state)

      Enum.reduce(orphan_sessions, state, fn session, state_acc ->
        adopt_known_orphan_session(state_acc, lookup, session)
      end)
    end
  end

  # A supplied session comes from a positive inventory observation. A caller
  # with only a fiber identity must prove presence; a dispatch refusal alone
  # can mean uncertainty and cannot authorize adoption.
  def adopt_session(state, fiber_id, session \\ nil) do
    # Fetch first so the uid for the session name comes straight off the fiber.
    # The runtime maps key by the fiber's runtime key; felt I/O stays
    # slug-addressed.
    case Poller.fetch_fiber_full(fiber_id, state) do
      {:ok, fiber} ->
        uid = Map.get(fiber, "uid")

        session = session || Poller.live_session_for_fiber(state, fiber_id, uid)
        # The session's own launch record stands over a lagging document stamp,
        # so the closure check and the adopted worker's observation both judge
        # the worker that is actually running.
        fiber = if session, do: with_session_launch(fiber, session), else: fiber

        cond do
          not Poller.host_owned?(Map.get(fiber, "shuttle", %{}), state.own_host_id) ->
            state

          session == nil ->
            Logger.debug("Skipping adoption for #{fiber_id}: no positive worker evidence")
            state

          not Shuttle.Lifecycle.exit_ends_worker?(fiber) ->
            adopt_live_session(state, fiber_id, fiber, uid, session)

          true ->
            reap_exited_session(state, fiber_id, fiber, session)
        end

      {:error, _} ->
        # Fiber not found — skip, don't kill (could be from another host or test)
        Logger.debug("Skipping orphan session for unknown fiber: #{inspect(session)}")
        state
    end
  end

  defp with_session_launch(fiber, session) do
    case Shuttle.Terminal.LaunchAttempts.get(session) do
      {:ok, %{"dispatch" => %{"dispatched_at" => launched} = dispatch}} ->
        Poller.with_launch(fiber, launched, Map.get(dispatch, "session_uuid"))

      _ ->
        fiber
    end
  end

  defp adopt_live_session(state, fiber_id, fiber, uid, session) do
    state = %{state | closed_session_retries: Map.delete(state.closed_session_retries, session)}
    # Label only — Shuttle owns resolution; read its resolved id off the
    # already-fetched fiber JSON rather than re-resolving.
    agent_id = Poller.agent_id_from_fiber(fiber)

    now = DateTime.utc_now()
    runtime_key = Poller.runtime_key_for_fiber(fiber)

    started_at =
      case get_in(fiber, ["shuttle", "runtime", "dispatched_at"]) do
        stamp when is_binary(stamp) ->
          case DateTime.from_iso8601(stamp) do
            {:ok, timestamp, _} -> timestamp
            _ -> now
          end

        _ ->
          now
      end

    quiet_resume =
      match?({:ok, %{"quiet" => true}}, Shuttle.Terminal.LaunchAttempts.get(session))

    running_meta = %{
      state: "running",
      launch_error: nil,
      fiber_id: fiber_id,
      session: session,
      agent_id: agent_id,
      context_harness: Poller.worker_cli(nil, fiber),
      role: get_in(fiber, ["shuttle", "role"]),
      run_observation: fiber,
      uid: uid,
      felt_store: Poller.owning_store(fiber_id, state),
      started_at: started_at,
      last_activity_at: started_at,
      quiet_resume: quiet_resume
    }

    # Restore the owned receiver only for an assignment we still supervise.
    running_meta = Poller.recover_context_receiver(state, running_meta, fiber)
    {fiber, running_meta} = Poller.recover_prepared_worker(state, fiber_id, fiber, running_meta)
    watch_adopted_session(state, fiber_id, fiber, runtime_key, running_meta)
  end

  defp watch_adopted_session(state, fiber_id, fiber, runtime_key, running_meta) do
    session = running_meta.session

    case Poller.start_watcher(state, fiber_id, running_meta) do
      {:ok, running_meta} ->
        Logger.info("Adopted orphan session: #{session}")

        Poller.put_running(state, runtime_key, running_meta)
        |> Poller.note_running(runtime_key)
        |> Poller.acquire_worker_identity(fiber_id, fiber)

      {:error, reason} ->
        Logger.warning("Failed to adopt session #{session}: #{inspect(reason)}")
        state
    end
  end

  # Maps the intrinsic id of each fiber whose store may start work back to it,
  # independent of the terminal's launch-time leaf. A uid claimed by two fibers means a duplicated id
  # (a copied file): it resolves to `:ambiguous` and is skipped rather than
  # mis-adopted. A candidate without a uid has no worker name and no entry.
  defp candidate_uid_lookup(%State{} = state) do
    state
    |> Poller.working_rows()
    |> Enum.reduce(%{}, fn fiber, acc ->
      fiber_id = Map.get(fiber, "id")

      uid = Map.get(fiber, "uid")

      if is_binary(fiber_id) and fiber_id != "" and Shuttle.ULID.valid?(uid) do
        bucket = if(Map.get(fiber, "status") == "closed", do: :closed, else: :open)

        # The initial bucket already contains fiber_id: Map.update/4 inserts
        # its default verbatim when the uid is absent.
        add_to_bucket = fn grouped ->
          Map.update!(grouped, bucket, &MapSet.put(&1, fiber_id))
        end

        singleton = add_to_bucket.(%{open: MapSet.new(), closed: MapSet.new()})
        Map.update(acc, uid, singleton, add_to_bucket)
      else
        acc
      end
    end)
    |> Enum.into(%{}, fn {uid, grouped} ->
      open_ids = Map.get(grouped, :open, MapSet.new()) |> MapSet.to_list()
      closed_ids = Map.get(grouped, :closed, MapSet.new()) |> MapSet.to_list()

      value =
        cond do
          length(open_ids) == 1 -> {:adopt, hd(open_ids)}
          length(open_ids) > 1 -> :ambiguous
          length(closed_ids) == 1 -> {:closed, hd(closed_ids)}
          length(closed_ids) > 1 -> :ambiguous
          true -> nil
        end

      {uid, value}
    end)
    |> Enum.reject(fn {_uid, value} -> is_nil(value) end)
    |> Map.new()
  end

  defp adopt_known_orphan_session(%State{} = state, lookup, session) do
    case Map.get(lookup, Shuttle.ULID.from_tmux(session)) do
      # A fiber with a tracked worker keeps it. Otherwise the full document
      # decides: an open card's worker is adopted, and so is a closed card's
      # when it launched after the closure; any other is stopped.
      {verb, fiber_id} when verb in [:adopt, :closed] ->
        uid = Shuttle.ULID.from_tmux(session)

        cond do
          Poller.running_key(state, fiber_id) != nil ->
            state

          state.adopted? ->
            # Its worker is live, so it fills a slot already.
            adopt = fn state ->
              if Poller.running_key(state, fiber_id),
                do: {nil, state},
                else: {nil, adopt_session(state, fiber_id, session)}
            end

            Poller.start_chosen(state, [uid, fiber_id], "adoption of", adopt, launch: true)

          # Until every live worker is known, the poll does nothing else first.
          Operations.busy?(state, [uid, fiber_id]) ->
            state

          true ->
            adopt_session(state, fiber_id, session)
        end

      :ambiguous ->
        Logger.warning(
          "Skipping orphan session whose uid two fibers share (a duplicated id): #{session}"
        )

        state

      nil ->
        Logger.debug("Skipping orphan session with no matching fiber: #{session}")
        state
    end
  end

  # A live session whose worker already exited by its own verb: its fiber
  # closed under it (closed implies handoff), or it handed off and its terminal
  # outlived the handoff. Stamp the clean-exit marker when it is missing, then
  # stop the stale session; the exit path dispatches a successor. A worker
  # launched after the closure (`Shuttle.Lifecycle.launched_after_close?/1`) is
  # not one. A notes-only document ends no worker: with the owner's own fiber
  # deleted or moved, a uid can resolve to an outsider's copy of it.
  @doc false
  def reap_exited_session(%State{} = state, fiber_id, fiber, session, runtime_key \\ nil) do
    if is_map(fiber) and Shuttle.Lifecycle.exit_ends_worker?(fiber) and
         Poller.host_owned?(Map.get(fiber, "shuttle", %{}), state.own_host_id) and
         Shuttle.FeltStores.check_starts_work(fiber) == :ok and
         closed_stop_due?(state, session) do
      runtime_key = runtime_key || Poller.runtime_key_for_fiber(fiber)
      Poller.stamp_handoff_if_stale(state, runtime_key, fiber)

      case Poller.stop_worker(state, fiber_id, session, runtime_key) do
        {{:ok, _}, state} ->
          %{state | closed_session_retries: Map.delete(state.closed_session_retries, session)}

        {{:error, reason}, state} ->
          Logger.warning(
            "Could not stop the exited worker of #{fiber_id}: #{reason}; retrying in 60s"
          )

          state =
            if Map.has_key?(state.running, runtime_key),
              do: state,
              else: adopt_live_session(state, fiber_id, fiber, fiber["uid"], session)

          retries =
            Map.put(state.closed_session_retries, session, System.monotonic_time(:millisecond))

          %{state | closed_session_retries: retries}
      end
    else
      state
    end
  end

  defp closed_stop_due?(state, session) do
    case Map.get(state.closed_session_retries, session) do
      nil -> true
      last_attempt -> System.monotonic_time(:millisecond) - last_attempt >= 60_000
    end
  end
end
