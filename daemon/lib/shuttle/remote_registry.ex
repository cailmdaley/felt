defmodule Shuttle.RemoteRegistry do
  @moduledoc """
  Polls each configured remote Shuttle daemon's `GET /api/v1/state`
  endpoint, caches the snapshot per origin, and owns the cross-host
  recovery cascade when a remote stops answering.

  Each host's Shuttle daemon uses this registry to:

    * **Composite snapshot** — `ShuttleWeb.StateController` returns
      the local snapshot plus per-origin remote snapshots so the
      kanban frontend has cross-host visibility.

    * **Self-healing** — after N consecutive snapshot failures, the
      registry treats the origin as degraded and runs the recovery
      cascade: SSH-check the remote daemon, restart it or revive its
      transport when needed, then exponential backoff.

  Snapshot reads use conditional HTTP requests over reusable transport
  connections. Public reads request the configured polling cadence for 45
  seconds; otherwise polling uses a 60-second floor. Recovery actions retain
  their own deadlines. Failures mark the origin as stale or recovering.

  Probes and recovery steps run inline, one remote after another, so readers
  never call the registry: it publishes each remote's entry to an ETS table
  when it changes, and `snapshots/1`, `snapshot/2` and `fleet/1` build their
  views from that table while a slow remote holds the registry's process.

  ## Configuration

  The fleet comes from `Shuttle.Remotes` — `~/.config/shuttle/remotes.json`, or
  `config :shuttle, :remotes, [...]` when set:

      config :shuttle, :remotes, [
        %{name: "hub-a", url: "http://localhost:4001", poll_interval_ms: 5000}
      ]

  See `Shuttle.Remote` for the entry shape.

  ## Test injection

  The HTTP transport is a behaviour (`Shuttle.RemoteRegistry.Client`)
  so tests can substitute a deterministic stub without spinning up a
  real Bandit endpoint or stubbing `:httpc`. Shell commands for SSH
  checks and remote restarts route through `Shuttle.Runner` for the
  same reason.
  """

  use GenServer
  require Logger

  alias Shuttle.Remote
  alias Shuttle.RegistryCommon
  alias Shuttle.Runner

  @default_failure_threshold 3
  @away_evidence_ms 30_000
  @default_trip_threshold 3
  @default_restart_wait_ms 10_000
  @default_backoff_schedule_ms [30_000, 120_000, 600_000, 1_800_000]
  @ssh_connect_timeout_s 8

  # Recovery's ssh runs in the sweep, so a login node that accepts the connection
  # and then hangs holds up every other remote's poll for this long at most.
  @ssh_timeout_ms 20_000

  # These states have no recovery step in flight; their probes use the normal
  # cadence. The other states also keep this cadence between recovery actions.
  @cascade_inactive [:healthy, :tripped]

  # A tripped remote is known-dead; probing it at the healthy cadence
  # (default 5s, each up to a blocking request-timeout) wastes most of the
  # registry's duty cycle. Decimate to at most once a minute — plenty for
  # the auto-heal path (one successful probe resets the breaker).
  @default_tripped_poll_floor_ms 60_000

  # A tripped breaker is a pause, never a verdict. Expiring SSH credentials
  # are ordinary weather on this fleet: the hub cannot fix them, and the
  # remote cannot recover on its own, because the daemon that a passive probe
  # would reach is exactly what the cascade's `restart_remote` step exists to
  # revive. So a breaker that only un-trips on a successful passive probe is
  # a permanent give-up wearing a retry's clothes. After each cooldown the
  # breaker re-arms and climbs the ladder once more, spacing the attempts out
  # as repeated trips make a quick recovery less likely.
  @default_trip_cooldown_schedule_ms [900_000, 1_800_000, 3_600_000]

  defmodule Recovery do
    @moduledoc false
    defstruct state: :healthy,
              step: nil,
              consecutive_failures: 0,
              attempt: 0,
              backoff_index: 0,
              trip_count: 0,
              last_error: nil,
              last_action: nil,
              next_retry_at: nil,
              action_due_at: nil
  end

  defmodule State do
    @moduledoc false
    defstruct [
      :remotes,
      :client,
      :runner,
      :tick_timer_ref,
      :tick_interval_ms,
      :failure_threshold,
      :trip_threshold,
      :restart_wait_ms,
      :backoff_schedule_ms,
      :tripped_poll_floor_ms,
      :trip_cooldown_schedule_ms,
      :remotes_token,
      :table,
      clock: &DateTime.utc_now/0,
      last_read_at: nil,
      reload_from_file?: false,
      snapshots: %{}
    ]
  end

  # ── Client ──

  @doc """
  Starts the registry. Accepts:

    * `:remotes` — list of `%Shuttle.Remote{}` (or maps/keyword lists
      that `Shuttle.Remote.from_config/1` understands). Omit it and the
      fleet resolves through `Shuttle.Remotes.configured/0`, and the
      registry then follows the fleet file: a change to it is picked up on
      the next tick. Passing this opt pins the list for the registry's
      lifetime.
    * `:client` — module implementing `Shuttle.RemoteRegistry.Client`.
      Defaults to `Shuttle.RemoteRegistry.Client.Default` (`:httpc`).
    * `:runner` — module implementing `Shuttle.Runner`. Defaults to
      `Shuttle.Runner.Default`.
    * `:tick_interval_ms` — how often the registry tick runs. Each
      tick polls every remote whose `last_attempt_at` is older than
      its `poll_interval_ms`, unless that origin is in the recovery
      state machine. Defaults to 1_000.
    * `:failure_threshold` — consecutive snapshot failures before the
      recovery cascade starts. Defaults to 3.
    * `:trip_threshold` — full cascade attempts that may fail before
      the circuit breaker trips. Once tripped the registry keeps the
      cheap passive HTTP polling and takes no recovery actions until a
      probe succeeds, the trip cooldown elapses, or `reset_breaker/2`
      is called. Defaults to 3.
    * `:restart_wait_ms` — wait after restarting the remote daemon
      before the probe. Defaults to 10_000.
    * `:backoff_schedule_ms` — retry schedule used in `:unreachable`.
      Defaults to `[30_000, 120_000, 600_000, 1_800_000]`.
    * `:tripped_poll_floor_ms` — minimum passive-poll interval once the
      breaker has tripped (the remote's own `poll_interval_ms` still
      wins when larger). Defaults to 60_000; tests set it low to keep
      driving tripped remotes deterministically.
    * `:trip_cooldown_schedule_ms` — how long a tripped breaker waits
      before re-arming itself and running one more full cascade,
      indexed by how many times it has already tripped. Defaults to
      `[900_000, 1_800_000, 3_600_000]` (15min, 30min, then hourly for
      every trip after that). The cap is deliberately short: the fleet's
      most common outage is an expired SSH credential, which the human
      fixes on their own schedule, and the hub should notice within the
      hour rather than waiting for someone to remember it exists. There
      is no terminal state — the breaker paces recovery attempts, it
      never abandons a remote.
    * `:clock` — zero-arity fun returning the current `DateTime`, read for
      every poll, recovery deadline and staleness view. Defaults to
      `&DateTime.utc_now/0`; tests pass a fake clock they advance.
    * `:auto_poll` — whether to schedule the registry's background
      polling tick. Defaults to `true`; tests can set `false` and drive
      the registry deterministically with `poll_now/1`.
    * `:name` — GenServer name. Defaults to `__MODULE__`.
  """
  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts \\ []) do
    # `name: nil` starts an unnamed instance (tests address theirs through
    # `Shuttle.Env.server/1`).
    case Keyword.get(opts, :name, __MODULE__) do
      nil -> GenServer.start_link(__MODULE__, opts)
      name -> GenServer.start_link(__MODULE__, opts, name: name)
    end
  end

  @doc """
  Returns the cached snapshot map for every configured remote, keyed
  by remote name. Each value carries `:snapshot`, `:last_polled_at`,
  `:stale`, `:last_error`, and `:recovery`.

  An empty map means no remotes are configured (or the registry isn't
  running — callers tolerate this for graceful degradation).
  """
  @spec snapshots(GenServer.server()) :: %{String.t() => map()}
  def snapshots(server) do
    view =
      RegistryCommon.read_published(__MODULE__, server, %{}, fn table ->
        demand = RegistryCommon.demand(table)

        for {name, entry} <-
              :ets.select(table, [{{:"$1", :_, :_, :_, :"$2"}, [], [{{:"$1", :"$2"}}]}]),
            into: %{},
            do: {name, view_entry(entry, demand)}
      end)

    GenServer.cast(server, :read)
    view
  end

  @doc """
  Returns one cached snapshot or `nil` when the remote isn't
  configured.
  """
  @spec snapshot(GenServer.server(), String.t()) :: map() | nil
  def snapshot(server, name) do
    view =
      RegistryCommon.read_published(__MODULE__, server, nil, fn table ->
        case :ets.lookup(table, name) do
          [{_, _, _, _, entry}] -> view_entry(entry, RegistryCommon.demand(table))
          [] -> nil
        end
      end)

    GenServer.cast(server, :read)
    view
  end

  @doc """
  Each remote's last poll and running workers, as
  `%{name => %{remote, last_polled_at, running}}`, for filing a thread by
  whether its worker runs anywhere in the fleet
  (`Shuttle.Threads.with_fleet/4`). `nil` before the first sweep has finished
  and when no registry runs. Reading it asks for no faster polling.
  """
  @spec fleet(GenServer.server()) :: %{String.t() => map()} | nil
  def fleet(server \\ Shuttle.Env.server(__MODULE__)) do
    RegistryCommon.read_published(__MODULE__, server, nil, fn table ->
      if :ets.member(table, :swept) do
        demand = RegistryCommon.demand(table)

        # The snapshots, which are most of the table, stay in it.
        for {name, remote, last_polled_at, running} <-
              :ets.select(table, [
                {{:"$1", :"$2", :"$3", :"$4", :_}, [], [{{:"$1", :"$2", :"$3", :"$4"}}]}
              ]),
            into: %{} do
          {name,
           %{
             remote: RegistryCommon.polling_remote(demand, remote),
             last_polled_at: last_polled_at,
             running: running
           }}
        end
      end
    end)
  end

  @doc """
  Whether a call to `name` can be spared: its last poll, no older than
  #{@away_evidence_ms} ms, could not connect, and none has succeeded for long
  enough to call the remote stale. A host that connects and answers slowly is
  not away. With polling idle the evidence is too old and the answer is
  `false`; asking counts as a read, so the next answer rests on a fresh poll.
  """
  @spec away?(String.t(), GenServer.server()) :: boolean()
  def away?(name, server \\ Shuttle.Env.server(__MODULE__)) do
    away? =
      RegistryCommon.read_published(__MODULE__, server, false, fn table ->
        case :ets.lookup(table, name) do
          [{_, _, _, _, entry}] -> away_entry?(entry, RegistryCommon.demand(table).clock.())
          [] -> false
        end
      end)

    GenServer.cast(server, :read)
    away?
  end

  defp away_entry?(%{last_attempt_at: %DateTime{} = tried} = entry, now) do
    connection_failure?(entry.last_error) and
      DateTime.diff(now, tried, :millisecond) <= @away_evidence_ms and
      Remote.stale?(entry.remote, entry.last_polled_at, now)
  end

  defp away_entry?(_entry, _now), do: false

  # No connection was made, so the remote never saw the request. `:relay` is
  # the private dial's one stage after connecting.
  defp connection_failure?({:failed_connect, _details}), do: true
  defp connection_failure?({:tailnet_dial, stage, _details}), do: stage != :relay
  defp connection_failure?(_reason), do: false

  @doc """
  Forces a synchronous poll cycle. Returns when every remote has
  been handled once. Used by tests to deterministically drive the
  registry.
  """
  @spec poll_now() :: :ok
  def poll_now, do: poll_now(Shuttle.Env.server(__MODULE__))

  @spec poll_now(GenServer.server()) :: :ok
  def poll_now(server) do
    GenServer.call(server, :poll_now)
  end

  @doc """
  Restarts recovery for a tripped, degraded or unreachable remote. The
  attempt counter is preserved, so a failed cascade can trip the breaker
  immediately; one reset buys one new attempt.

  Operators reach this through `shuttle reset <remote>` (see
  the `shuttle daemon` shim), which POSTs `/api/v1/remotes/:name/reset`
  (`ShuttleWeb.RemoteController`) on the running daemon — the release runs
  with RELEASE_DISTRIBUTION=none (rel/env.sh.eex), so there is no remote
  console to call this from directly.

  Returns `{:error, :not_tripped}` when recovery is not waiting for an operator and
  `{:error, :unknown_remote}` when the name isn't configured.
  """
  @spec reset_breaker(String.t()) :: :ok | {:error, :not_tripped | :unknown_remote}
  def reset_breaker(name), do: reset_breaker(Shuttle.Env.server(__MODULE__), name)

  @spec reset_breaker(GenServer.server(), String.t()) ::
          :ok | {:error, :not_tripped | :unknown_remote}
  def reset_breaker(server, name) do
    GenServer.call(server, {:reset_breaker, name})
  end

  # ── Server ──

  @impl true
  def init(opts) do
    remotes = RegistryCommon.configured_remotes(opts)

    # Only a registry whose fleet came from the file follows the file. One given
    # an explicit `:remotes` opt keeps that list for its lifetime.
    reload_from_file? = not Keyword.has_key?(opts, :remotes)

    client = Keyword.get(opts, :client, Shuttle.RemoteRegistry.Client.Default)
    runner = Keyword.get(opts, :runner, Runner.Default)
    tick_interval_ms = Keyword.get(opts, :tick_interval_ms, 1_000)
    failure_threshold = Keyword.get(opts, :failure_threshold, @default_failure_threshold)
    trip_threshold = Keyword.get(opts, :trip_threshold, @default_trip_threshold)
    restart_wait_ms = Keyword.get(opts, :restart_wait_ms, @default_restart_wait_ms)

    tripped_poll_floor_ms =
      Keyword.get(opts, :tripped_poll_floor_ms, @default_tripped_poll_floor_ms)

    trip_cooldown_schedule_ms =
      Keyword.get(opts, :trip_cooldown_schedule_ms, @default_trip_cooldown_schedule_ms)

    backoff_schedule_ms =
      Keyword.get(opts, :backoff_schedule_ms, @default_backoff_schedule_ms)

    auto_poll = Keyword.get(opts, :auto_poll, true)

    Logger.info(
      "RemoteRegistry: configured #{length(remotes)} remote(s): " <>
        inspect(Enum.map(remotes, & &1.name))
    )

    clock = Keyword.get(opts, :clock, &DateTime.utc_now/0)

    state = %State{
      remotes: remotes,
      client: client,
      runner: runner,
      tick_interval_ms: tick_interval_ms,
      failure_threshold: failure_threshold,
      trip_threshold: trip_threshold,
      restart_wait_ms: restart_wait_ms,
      backoff_schedule_ms: backoff_schedule_ms,
      tripped_poll_floor_ms: tripped_poll_floor_ms,
      trip_cooldown_schedule_ms: trip_cooldown_schedule_ms,
      reload_from_file?: reload_from_file?,
      remotes_token: Shuttle.Remotes.config_token(),
      clock: clock,
      table: RegistryCommon.publish_table(__MODULE__, clock)
    }

    state = Enum.reduce(remotes, state, &put_entry(&2, &1.name, initial_entry(&1)))

    state =
      if not auto_poll do
        state
      else
        RegistryCommon.schedule_tick(state, 0)
      end

    {:ok, state}
  end

  @impl true
  def handle_cast(:read, state) do
    {:noreply, RegistryCommon.mark_read(state)}
  end

  @impl true
  def handle_call({:reset_breaker, name}, _from, state) do
    case Map.get(state.snapshots, name) do
      nil ->
        {:reply, {:error, :unknown_remote}, state}

      %{recovery: %Recovery{state: recovery_state} = recovery} = entry
      when recovery_state in [:tripped, :degraded, :unreachable] ->
        Logger.info("RemoteRegistry: #{name} recovery manually reset; re-running cascade")

        entry =
          with_recovery(entry, %{
            recovery
            | state: :degraded,
              step: :ssh_check,
              action_due_at: state.clock.(),
              next_retry_at: nil,
              last_action: "recovery manually reset; re-running cascade"
          })

        {:reply, :ok, put_entry(state, name, entry)}

      _entry ->
        {:reply, {:error, :not_tripped}, state}
    end
  end

  def handle_call(:poll_now, _from, state) do
    {:reply, :ok, state |> RegistryCommon.mark_read() |> poll_all()}
  end

  @impl true
  def handle_info({:tick, _token}, state) do
    state = poll_all(state)
    state = RegistryCommon.schedule_tick(state, state.tick_interval_ms)
    {:noreply, state}
  end

  def handle_info(_msg, state), do: {:noreply, state}

  # ── Fleet reload ──

  # Stat the fleet file each tick; on a change, re-read it and re-key the
  # snapshot map. A stat per second is free, and it removes the whole
  # "I added a remote and nothing happened" class of confusion — `shuttle
  # remotes add` is live without a daemon bounce. Existing entries keep their
  # recovery state (see `RegistryCommon.reconcile/3`), so a reload never
  # restarts a cascade in flight.
  defp reload_remotes(%State{} = state) do
    next = RegistryCommon.reload_fleet(state, :snapshots, &initial_entry/1)
    added = remote_names(next) -- remote_names(state)
    removed = remote_names(state) -- remote_names(next)

    if added != [] or removed != [] do
      Logger.info(
        "RemoteRegistry: fleet reloaded (added: #{inspect(added)}, removed: #{inspect(removed)})"
      )
    end

    Enum.each(removed, &:ets.delete(state.table, &1))
    kept = Map.drop(state.snapshots, removed)

    # Over the entries as last published, so each one that moved is published.
    Enum.reduce(next.snapshots, %{next | snapshots: kept}, fn {name, entry}, acc ->
      put_entry(acc, name, entry)
    end)
  end

  defp remote_names(%State{remotes: remotes}), do: Enum.map(remotes, & &1.name)

  # ── Polling ──

  # Every poll cycle — tick or the synchronous `poll_now/1` — starts by picking
  # up a fleet edit, so the two paths can never disagree about the fleet.
  defp poll_all(%State{} = state) do
    state = state |> reload_remotes() |> poll_configured()
    :ets.insert(state.table, {:swept, true})
    state
  end

  # Readers see a remote's entry as soon as its probe lands, not after the whole
  # sweep. An unchanged entry is the same term, so an idle tick writes nothing.
  # The row carries beside the entry what `fleet/1` reads, so that it need not
  # copy the entry's whole snapshot out.
  defp put_entry(%State{} = state, name, entry) do
    if Map.get(state.snapshots, name) == entry do
      state
    else
      row = {name, entry.remote, entry.last_polled_at, running_keys(entry.snapshot), entry}
      :ets.insert(state.table, row)
      %{state | snapshots: Map.put(state.snapshots, name, entry)}
    end
  end

  # A remote's running workers, by every key its roster can name them with.
  defp running_keys(%{} = snapshot) do
    for worker <- List.wrap(snapshot["eligible"]) ++ List.wrap(snapshot["running_detail"]),
        is_map(worker),
        key <- [worker["uid"], worker["fiber_id"], worker["runtime_key"]],
        is_binary(key),
        into: MapSet.new(),
        do: key
  end

  defp running_keys(_), do: MapSet.new()

  defp poll_configured(%State{remotes: remotes} = state) do
    Enum.reduce(remotes, state, fn remote, acc ->
      prev = Map.get(acc.snapshots, remote.name, initial_entry(remote))
      # Read per remote: the ones before it may have taken many seconds.
      now = state.clock.()
      put_entry(acc, remote.name, poll_remote(prev, state, now))
    end)
  end

  defp poll_remote(%{recovery: %Recovery{} = recovery} = entry, state, now) do
    cond do
      trip_cooldown_elapsed?(recovery, now) ->
        rearm_breaker(entry, now)

      recovery_action_due?(recovery, now) ->
        run_recovery_step(entry, state, now)

      should_poll?(entry, state, now) and recovery.state not in @cascade_inactive ->
        passive_probe(entry, state.client, now)

      should_poll?(entry, state, now) ->
        normal_probe(entry, state.client, state, now)

      true ->
        entry
    end
  end

  # `should_poll?` gates the next attempt on `last_attempt_at` (we tried
  # recently — back off) rather than `last_polled_at` (last *success*).
  # That way a permanently-down remote is retried at the configured
  # cadence without burning every tick.
  # `:tripped` keeps the cheap passive polling — decimated to the
  # tripped-poll floor — so the registry still observes the remote and
  # auto-heals on a successful probe; only recovery *actions* stop.
  defp should_poll?(
         %{
           recovery: %Recovery{state: recovery_state},
           remote: %Remote{} = remote,
           last_attempt_at: %DateTime{} = last
         },
         %State{} = state,
         now
       ) do
    interval_ms =
      case recovery_state do
        :tripped -> max(RegistryCommon.poll_interval(state, remote), state.tripped_poll_floor_ms)
        _ -> RegistryCommon.poll_interval(state, remote)
      end

    DateTime.diff(now, last, :millisecond) >= interval_ms
  end

  defp should_poll?(_, _state, _now), do: true

  defp normal_probe(%{remote: %Remote{} = remote} = entry, client, state, now) do
    case fetch_snapshot(remote, client, entry) do
      {:ok, snapshot, etag} ->
        success_entry(entry, snapshot, now, etag)

      {:not_modified, etag} ->
        not_modified_entry(entry, etag, now)

      {:busy, reason} ->
        busy_entry(entry, reason, now)

      {:error, reason} ->
        Logger.debug("RemoteRegistry: poll failed for #{remote.name}: #{inspect(reason)}")
        normal_failure_entry(entry, reason, state.failure_threshold, now)
    end
  end

  # Recovery actions are bounded and often wait several seconds between SSH,
  # restart and route checks. Keep observing the remote during those waits;
  # a successful request ends the cascade immediately, while a failed request
  # refreshes staleness without changing the scheduled recovery action.
  defp passive_probe(%{remote: %Remote{} = remote} = entry, client, now) do
    case fetch_snapshot(remote, client, entry) do
      {:ok, snapshot, etag} ->
        success_entry(entry, snapshot, now, etag)

      {:not_modified, etag} ->
        not_modified_entry(entry, etag, now)

      {:busy, reason} ->
        busy_entry(entry, reason, now)

      {:error, reason} ->
        Logger.debug("RemoteRegistry: passive poll failed for #{remote.name}: #{inspect(reason)}")
        failure_entry(entry, reason, now)
    end
  end

  defp run_recovery_step(
         %{remote: %Remote{} = remote, recovery: %Recovery{} = recovery} = entry,
         state,
         now
       ) do
    no_ssh_path = is_nil(Remote.ssh_host(remote))

    case recovery.step do
      # The fleet gave this host no ssh path to that daemon (a bare `url` remote
      # on a mesh VPN, say). Both remaining steps shell `ssh <destination>`, and
      # there is no destination to shell — the routing name is not a promise
      # that ssh resolves it. Anything here would be a guess that fails on every
      # backoff and buries the real reason in ssh errors.
      step when step in [:ssh_check, :restart_remote] and no_ssh_path ->
        with_recovery(
          failure_entry(entry, :no_ssh_path, now),
          enter_unreachable(
            recovery,
            "no ssh path to this remote; reporting stale",
            :no_ssh_path,
            state.backoff_schedule_ms,
            now
          )
        )

      :ssh_check ->
        checked = ssh_check(remote, state.runner)
        now = state.clock.()

        case checked do
          {:ok, %{daemon: :alive}} ->
            Logger.info(
              "RemoteRegistry: #{remote.name} remote daemon is alive over SSH; waiting for route"
            )

            if remote_addressed?(remote) do
              with_recovery(entry, %{
                recovery
                | state: :reviving,
                  step: :revive_transport,
                  action_due_at: now,
                  last_action: "remote daemon alive; checking its transport"
              })
            else
              with_recovery(entry, %{
                recovery
                | state: :reviving,
                  step: :probe_after_restart,
                  action_due_at: add_ms(now, state.restart_wait_ms),
                  last_action: "remote daemon alive; waiting for route"
              })
            end

          {:ok, %{daemon: :not_running}} ->
            Logger.info(
              "RemoteRegistry: #{remote.name} remote daemon is not running over SSH; restarting"
            )

            with_recovery(entry, %{
              recovery
              | state: :reviving,
                step: :restart_remote,
                action_due_at: now,
                last_action: "remote daemon not running; restarting"
            })

          {:ok, %{daemon: :unknown}} ->
            with_recovery(
              failure_entry(entry, :daemon_liveness_uncertain, now),
              enter_unreachable(
                recovery,
                "daemon liveness uncertain; refusing restart",
                :daemon_liveness_uncertain,
                state.backoff_schedule_ms,
                now
              )
            )

          {:error, reason} ->
            Logger.warning(
              "RemoteRegistry: #{remote.name} SSH health check failed: #{format_error(reason)}"
            )

            with_recovery(
              failure_entry(entry, reason, now),
              enter_unreachable(
                recovery,
                "ssh check failed",
                reason,
                state.backoff_schedule_ms,
                now
              )
            )
        end

      :revive_transport ->
        revived = revive_transport(remote, state.runner)
        now = state.clock.()

        case revived do
          {:error, reason} ->
            Logger.warning(
              "RemoteRegistry: #{remote.name} transport revive failed: #{format_error(reason)}"
            )

          _ ->
            :ok
        end

        with_recovery(entry, %{
          recovery
          | state: :reviving,
            step: :probe_after_restart,
            action_due_at: add_ms(now, state.restart_wait_ms),
            last_action: "remote daemon alive; waiting for route"
        })

      :restart_remote ->
        restarted = restart_remote(remote, state.runner)
        now = state.clock.()

        case restarted do
          result when result in [:ok, :responding] ->
            Logger.info("RemoteRegistry: #{remote.name} remote recovery: #{result}")

            with_recovery(entry, %{
              recovery
              | state: :reviving,
                step: :probe_after_restart,
                action_due_at: add_ms(now, state.restart_wait_ms),
                last_action:
                  if(result == :responding,
                    do: "remote daemon responding; waiting",
                    else: "restarted remote daemon"
                  ),
                next_retry_at: nil
            })

          {:error, {:ssh_restart_failed, :timeout, _output} = reason} ->
            Logger.warning(
              "RemoteRegistry: #{remote.name} SSH restart timed out; probing before declaring unreachable"
            )

            with_recovery(entry, %{
              recovery
              | state: :reviving,
                step: :probe_after_restart,
                action_due_at: now,
                last_error: reason,
                last_action: "SSH restart timed out; re-probing route",
                next_retry_at: nil
            })

          {:error, reason} ->
            Logger.warning(
              "RemoteRegistry: #{remote.name} remote restart failed: #{format_error(reason)}"
            )

            with_recovery(
              failure_entry(entry, reason, now),
              enter_unreachable(
                recovery,
                "remote restart failed",
                reason,
                state.backoff_schedule_ms,
                now
              )
            )
        end

      :probe_after_restart ->
        case fetch_snapshot(remote, state.client, entry) do
          {:ok, snapshot, etag} ->
            Logger.info("RemoteRegistry: #{remote.name} recovered after remote restart")
            success_entry(entry, snapshot, now, etag)

          {:not_modified, etag} ->
            not_modified_entry(entry, etag, now)

          {:busy, reason} ->
            busy_entry(entry, reason, now)

          {:error, reason} ->
            Logger.warning(
              "RemoteRegistry: #{remote.name} still unhealthy after remote restart: #{format_error(reason)}"
            )

            with_recovery(
              failure_entry(entry, reason, now),
              enter_unreachable(
                recovery,
                "probe after remote restart failed",
                reason,
                state.backoff_schedule_ms,
                now
              )
            )
        end

      :backoff_probe ->
        case fetch_snapshot(remote, state.client, entry) do
          {:ok, snapshot, etag} ->
            Logger.info("RemoteRegistry: #{remote.name} recovered during backoff probe")
            success_entry(entry, snapshot, now, etag)

          {:not_modified, etag} ->
            not_modified_entry(entry, etag, now)

          {:busy, reason} ->
            busy_entry(entry, reason, now)

          {:error, reason} when recovery.attempt >= state.trip_threshold ->
            # N full cascade attempts have failed: trip the breaker.
            # Reviving a chronically-unhealthy remote (tmux kill +
            # shuttle-launch over SSH) only adds load — fall back to
            # passive polling until a probe succeeds or an operator
            # calls `reset_breaker/2`.
            trip_count = recovery.trip_count + 1
            cooldown_ms = trip_cooldown_ms(trip_count, state.trip_cooldown_schedule_ms)
            retry_at = add_ms(now, cooldown_ms)

            Logger.warning(
              "RemoteRegistry: #{remote.name} circuit tripped after #{recovery.attempt} revive attempts; " <>
                "passive polling only, retrying the cascade at #{DateTime.to_iso8601(retry_at)}"
            )

            with_recovery(
              failure_entry(entry, reason, now),
              %{
                recovery
                | state: :tripped,
                  step: nil,
                  action_due_at: nil,
                  next_retry_at: retry_at,
                  trip_count: trip_count,
                  last_error:
                    "circuit tripped after #{recovery.attempt} revive attempts; passive polling until #{DateTime.to_iso8601(retry_at)}",
                  last_action: "circuit breaker tripped"
              }
            )

          {:error, reason} ->
            Logger.warning(
              "RemoteRegistry: #{remote.name} backoff probe failed; restarting recovery cascade: #{format_error(reason)}"
            )

            with_recovery(
              failure_entry(entry, reason, now),
              %{
                recovery
                | state: :degraded,
                  step: :ssh_check,
                  action_due_at: now,
                  attempt: recovery.attempt + 1,
                  consecutive_failures: state.failure_threshold,
                  last_error: reason,
                  last_action: "backoff probe failed; restarting recovery cascade",
                  next_retry_at: nil
              }
            )
        end

      _ ->
        entry
    end
  end

  defp recovery_action_due?(%Recovery{state: state}, _now) when state in @cascade_inactive,
    do: false

  defp recovery_action_due?(
         %Recovery{step: :backoff_probe, next_retry_at: %DateTime{} = next},
         now
       ) do
    DateTime.compare(now, next) != :lt
  end

  defp recovery_action_due?(%Recovery{action_due_at: %DateTime{} = due}, now) do
    DateTime.compare(now, due) != :lt
  end

  defp recovery_action_due?(%Recovery{step: step, action_due_at: nil}, _now)
       when step in [:ssh_check, :restart_remote],
       do: true

  defp recovery_action_due?(_, _now), do: false

  defp fetch_snapshot(%Remote{} = remote, client, entry) do
    etag = entry.etag
    url = Remote.state_url(remote)

    case RegistryCommon.conditional_get(client, url, etag, remote.request_timeout_ms) do
      {:ok, 200, headers, body} ->
        decode_snapshot(remote, body, RegistryCommon.header_value(headers, "etag"))

      {:ok, 304, headers, _body} when is_binary(etag) and not is_nil(entry.snapshot) ->
        if RegistryCommon.header_value(headers, "etag") in [nil, etag],
          do: {:not_modified, etag},
          else: {:error, :validator_mismatch}

      {:ok, 304, _headers, _body} ->
        {:error, :not_modified_without_snapshot}

      {:ok, 503, _headers, body} ->
        unavailable(body)

      {:ok, status, _headers, _body} ->
        {:error, {:http_status, status}}

      {:error, {:http_status, 503, body}} ->
        unavailable(body)

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp decode_snapshot(remote, body, etag) do
    case Jason.decode(body) do
      {:ok, snapshot} when is_map(snapshot) ->
        {:ok, snapshot, etag}

      _ ->
        Logger.debug("RemoteRegistry: malformed JSON from #{remote.name}")
        {:error, :malformed_json}
    end
  end

  # A daemon that answers 503 for one of these reasons is up, so it needs no
  # recovery.
  defp unavailable(body) do
    case Jason.decode(body) do
      {:ok, %{"error" => error} = payload} when error in ["poller_unavailable", "booting"] ->
        detail = payload["reason"]
        {:busy, if(is_binary(detail), do: "#{error}: #{detail}", else: error)}

      _ ->
        {:error, {:http_status, 503}}
    end
  end

  defp busy_entry(entry, reason, now) do
    if entry.last_error != reason do
      Logger.warning("RemoteRegistry: #{entry.remote.name} answered while unavailable: #{reason}")
    else
      Logger.debug("RemoteRegistry: #{entry.remote.name} remains unavailable: #{reason}")
    end

    %{entry | last_attempt_at: now, last_error: reason, recovery: %Recovery{}}
  end

  defp success_entry(entry, snapshot, now, etag) do
    remote = entry.remote
    maybe_notify_forward_hold(entry)

    %{
      snapshot: snapshot,
      last_polled_at: now,
      last_attempt_at: now,
      last_error: nil,
      etag: etag,
      remote: remote,
      recovery: %Recovery{}
    }
  end

  defp not_modified_entry(%{snapshot: snapshot} = entry, etag, now) when not is_nil(snapshot) do
    maybe_notify_forward_hold(entry)

    %{
      entry
      | last_polled_at: now,
        last_attempt_at: now,
        last_error: nil,
        etag: etag,
        recovery: %Recovery{}
    }
  end

  defp maybe_notify_forward_hold(%{remote: %Remote{name: name}} = entry) do
    if entry.last_error != nil or entry.recovery.state != :healthy or is_nil(entry.last_polled_at) do
      Shuttle.ForwardHold.notify_reachable(name)
    end
  end

  # While tripped, passive probe failures just refresh the entry — the
  # breaker's message stays put and no cascade restarts. (A successful
  # probe goes through `success_entry/3`, which resets the breaker.)
  defp normal_failure_entry(
         %{recovery: %Recovery{state: :tripped}} = entry,
         reason,
         _threshold,
         now
       ) do
    failure_entry(entry, reason, now)
  end

  defp normal_failure_entry(%{recovery: %Recovery{} = recovery} = entry, reason, threshold, now) do
    failures = recovery.consecutive_failures + 1

    recovery =
      if failures >= threshold do
        Logger.warning(
          "RemoteRegistry: #{entry.remote.name} degraded after #{failures} consecutive failures " <>
            "(last error: #{inspect(reason)}); starting recovery"
        )

        %{
          recovery
          | state: :degraded,
            step: :ssh_check,
            action_due_at: now,
            next_retry_at: nil,
            attempt: recovery.attempt + 1,
            consecutive_failures: failures,
            last_error: reason,
            last_action: "failure threshold reached; starting recovery cascade"
        }
      else
        %{recovery | consecutive_failures: failures, last_error: reason}
      end

    with_recovery(failure_entry(entry, reason, now), recovery)
  end

  defp failure_entry(
         %{remote: remote, snapshot: snapshot, last_polled_at: last_polled_at} = entry,
         reason,
         now
       ) do
    %{
      snapshot: snapshot,
      last_polled_at: last_polled_at,
      last_attempt_at: now,
      last_error: reason,
      etag: Map.get(entry, :etag),
      remote: remote,
      recovery: entry.recovery
    }
  end

  defp enter_unreachable(%Recovery{} = recovery, action, reason, backoff_schedule_ms, now) do
    wait_ms = next_backoff_ms(recovery, backoff_schedule_ms)

    %{
      recovery
      | state: :unreachable,
        step: :backoff_probe,
        action_due_at: nil,
        next_retry_at: add_ms(now, wait_ms),
        backoff_index: recovery.backoff_index + 1,
        last_error: reason,
        last_action: action
    }
  end

  defp next_backoff_ms(%Recovery{backoff_index: index}, schedule)
       when is_list(schedule) and schedule != [] do
    Enum.at(schedule, index, List.last(schedule))
  end

  defp next_backoff_ms(_recovery, _schedule), do: List.last(@default_backoff_schedule_ms)

  # The tripped breaker's one exit that needs no human and no lucky passive
  # probe: the cooldown runs out and the cascade gets another full run.
  defp trip_cooldown_elapsed?(%Recovery{state: :tripped, next_retry_at: %DateTime{} = at}, now) do
    DateTime.compare(now, at) != :lt
  end

  defp trip_cooldown_elapsed?(_recovery, _now), do: false

  defp rearm_breaker(%{remote: remote, recovery: recovery} = entry, now) do
    Logger.info(
      "RemoteRegistry: #{remote.name} trip cooldown elapsed (trip #{recovery.trip_count}); re-running recovery cascade"
    )

    with_recovery(entry, %{
      recovery
      | state: :degraded,
        step: :ssh_check,
        action_due_at: now,
        next_retry_at: nil,
        attempt: 0,
        backoff_index: 0,
        last_action: "trip cooldown elapsed; re-running recovery cascade"
    })
  end

  # Trip 1 waits the first entry, trip 2 the second, and every trip after
  # that the last — a remote nobody can reach settles at the widest spacing
  # instead of being abandoned.
  defp trip_cooldown_ms(trip_count, schedule) when is_list(schedule) and schedule != [] do
    Enum.at(schedule, trip_count - 1, List.last(schedule))
  end

  defp trip_cooldown_ms(_trip_count, _schedule),
    do: List.last(@default_trip_cooldown_schedule_ms)

  defp with_recovery(entry, %Recovery{} = recovery), do: Map.put(entry, :recovery, recovery)

  defp add_ms(%DateTime{} = dt, ms) when is_integer(ms) do
    DateTime.add(dt, ms, :millisecond)
  end

  # ── Recovery commands ──

  # A failed HTTP request is ambiguous on loaded hosts. Inspect the remote user's
  # process table instead: any live BEAM is enough to refuse a restart, and a
  # successful same-user scan with no BEAM proves the daemon is absent. If the
  # process scan itself fails, the result is uncertain and never authorizes a
  # restart. This avoids depending on a heartbeat path that may be overridden
  # in the daemon's service environment.
  defp daemon_liveness_script do
    """
    daemon_state() {
      uid=$(id -un) || return 2
      processes=$(ps -u "$uid" -o comm= 2>/dev/null) || return 2
      if printf '%s' "$processes" | grep -Eq '(^|/)beam.smp$'; then
        printf alive
      else
        printf dead
      fi
    }
    """
    |> String.trim()
  end

  defp ssh_check(%Remote{} = remote, runner) do
    script =
      daemon_liveness_script() <>
        "\nstate=$(daemon_state) || { echo daemon=unknown; exit 0; }; echo daemon=$state"

    case ssh(remote, script, runner) do
      {out, 0} ->
        daemon =
          cond do
            String.contains?(out, "daemon=alive") -> :alive
            String.contains?(out, "daemon=dead") -> :not_running
            true -> :unknown
          end

        {:ok, %{daemon: daemon}}

      {out, code} ->
        {:error, {:ssh_check_failed, code, trim_output(out)}}
    end
  end

  # Prefer the launcher in the deployed checkout named by ~/.shuttle/repo so
  # SSH revival runs current loop logic, not a stale installed copy. Fetched
  # releases without a checkout use the installed launcher. Either path owns
  # default-socket session teardown and the second-socket sweep (see the
  # socket cleanup in bin/shuttle-launch).
  #
  # Each revive here resets the respawn loop's own backoff (kill + recreate
  # starts a fresh `--loop` process, so its in-shell `backoff` var restarts
  # at 2s) — that's fine because `trip_threshold` bounds how many times this
  # cascade may fire before the breaker trips, so the two rate-limiters
  # compose: the loop absorbs fast local crashes, the breaker caps how many
  # cascades an unreachable remote gets before we stop hammering it.
  defp restart_remote(%Remote{} = remote, runner) do
    case ssh(remote, restart_script(remote), runner) do
      {out, 0} ->
        cond do
          String.contains?(out, "daemon=responding") -> :responding
          String.contains?(out, "daemon=uncertain") -> {:error, :daemon_liveness_uncertain}
          true -> :ok
        end

      {out, code} ->
        {:error, {:ssh_restart_failed, code, trim_output(out)}}
    end
  end

  # For a remote reached on loopback (e.g. manual `ssh -L`), reviving the daemon
  # is the whole job.
  #
  # For a remote reached at its own address, the transport lives on the FAR
  # side — a mesh-VPN agent there is what makes the address resolve — and a
  # healthy daemon behind a dead agent is exactly as unreachable as a dead one.
  # So revive that too, when the host has the tracked keep-alive installed.
  # Guarded on a non-loopback URL: a loopback-forwarded remote must not have a
  # VPN agent started on it as a side effect of a daemon restart.
  defp restart_script(%Remote{} = remote) do
    daemon =
      daemon_liveness_script() <>
        "\ncase $(daemon_state) in\n" <>
        "  alive) echo daemon=responding ;;\n" <>
        "  dead) repo=$(head -n 1 \"$HOME/.shuttle/repo\" 2>/dev/null || true); launcher=\"$HOME/.local/bin/shuttle-launch\"; if [ -n \"$repo\" ] && [ -x \"$repo/bin/shuttle-launch\" ]; then launcher=\"$repo/bin/shuttle-launch\"; fi; if grep -q 'RECOVERY=1' \"$launcher\" 2>/dev/null; then SHUTTLE_DIR=\"$repo\" \"$launcher\" --recover; else echo daemon=uncertain; exit 0; fi ;;\n" <>
        "  *) echo daemon=uncertain ;;\n" <>
        "esac"

    if remote_addressed?(remote) do
      # The gate is the far side's own state file, not the script being
      # present: `scripts/bootstrap.sh` installs the keep-alive on every host
      # it touches, and a host that never joined a tailnet has no business
      # acquiring a running VPN agent because a hub's recovery cascade decided
      # it might help.
      #
      # Precisely, the file proves that `tailscaled` has RUN here at least
      # once — it is written on first start, before and independent of
      # `tailscale up`. That is weaker than "a human approved this device", and
      # the difference is a host where someone ran the launcher by hand and
      # never joined; it is still the difference between "somebody deliberately
      # started this" and "bootstrap copied a file in".
      #
      # It also assumes the default statedir. An operator who sets
      # `$TAILSCALED_STATE` on the far side (the launcher documents the
      # override) leaves this gate permanently false, and the transport-revive
      # step quietly never fires — the remote just reports stale, which is the
      # safe direction but not an obvious one.
      "#{transport_script()}; #{daemon}"
    else
      daemon
    end
  end

  # Starts the far side's keep-alive tailscaled when it has run before and its
  # tmux session is gone. A live session is left alone.
  defp transport_script do
    ~s(if [ -s "$HOME/.local/state/tailscale/tailscaled.state" ] && ) <>
      ~s([ -x "$HOME/.local/bin/tailscaled-launch" ] && ) <>
      ~s(! tmux has-session -t tailscaled 2>/dev/null; then ) <>
      ~s("$HOME/.local/bin/tailscaled-launch"; fi)
  end

  # The daemon answers over ssh but not at its address, so the far side's
  # mesh-VPN agent is the suspect; revive it without touching the daemon.
  defp revive_transport(%Remote{} = remote, runner) do
    case ssh(remote, transport_script(), runner) do
      {_out, 0} -> :ok
      {out, code} -> {:error, {:ssh_transport_failed, code, trim_output(out)}}
    end
  end

  # True when the URL names the remote itself rather than a local tunnel mouth.
  defp remote_addressed?(%Remote{url: url}) do
    case URI.parse(url) do
      %URI{host: host} when is_binary(host) -> host not in ["127.0.0.1", "localhost", "::1"]
      _ -> false
    end
  end

  defp ssh(remote, script, runner) do
    args = [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=#{@ssh_connect_timeout_s}",
      Remote.ssh_host(remote),
      script
    ]

    runner.cmd("ssh", args, stderr_to_stdout: true, timeout_ms: @ssh_timeout_ms)
  end

  defp trim_output(output) when is_binary(output) do
    output
    |> String.trim()
    |> case do
      "" -> nil
      value -> value
    end
  end

  defp format_error(nil), do: "unknown"
  defp format_error(reason) when is_binary(reason), do: reason
  defp format_error(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp format_error(reason), do: inspect(reason)

  # ── Views ──

  # Runs in the reader's process.
  defp view_entry(entry, demand) do
    remote = RegistryCommon.polling_remote(demand, entry.remote)

    %{
      snapshot: entry.snapshot,
      last_polled_at: entry.last_polled_at,
      stale: Remote.stale?(remote, entry.last_polled_at, demand.clock.()),
      last_error: entry.last_error,
      recovery: recovery_view(entry.recovery)
    }
  end

  defp recovery_view(%Recovery{} = recovery) do
    %{
      state: recovery.state,
      attempt: recovery.attempt,
      trip_count: recovery.trip_count,
      last_error: recovery.last_error,
      last_action: recovery.last_action,
      next_retry_at: recovery.next_retry_at
    }
  end

  # ── Config normalization ──

  defp initial_entry(%Remote{} = remote) do
    %{
      snapshot: nil,
      last_polled_at: nil,
      last_attempt_at: nil,
      last_error: nil,
      etag: nil,
      remote: remote,
      recovery: %Recovery{}
    }
  end
end
