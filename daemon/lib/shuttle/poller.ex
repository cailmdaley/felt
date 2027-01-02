defmodule Shuttle.Poller do
  @moduledoc """
  Polls the felt fiber tree and dispatches workers for eligible constitutions.

  A single GenServer owns the dispatch tick, the eligibility predicate, and
  reconciliation; there is no retry queue — a oneshot whose worker exited
  while its fiber is still active is simply eligible again on the next tick. It starts `Shuttle.WorkerWatcher` processes
  under a `DynamicSupervisor` to track each worker's tmux session from outside.

  ## Felt stores

  The Poller manages one or more felt stores on the same machine, as
  `Shuttle.FeltStores` resolves them and re-read every poll cycle:

      # env var (comma-separated, takes precedence over the persisted file):
      SHUTTLE_STORES=~/some-store,~/other-project
      # or persisted registration written through the HTTP API:
      ~/.config/shuttle/stores.json

  The registry is the source of truth: with `SHUTTLE_STORES` unset, the list
  comes straight from the registry (empty if none registered). A
  `:felt_stores` start option pins the list instead (tests).

  Each fiber resolves to exactly one store: the one whose `.felt/` physically
  roots the fiber file. The resolution is cached in `State.fiber_store_cache`
  for the daemon's lifetime.
  """

  use GenServer
  require Logger
  require Shuttle.Dispatcher

  alias Shuttle.{
    DaemonHeartbeat,
    Dispatcher,
    LifecycleService,
    StandingRole,
    WorkerWatcher
  }

  alias Shuttle.Poller.{
    Breakers,
    Claim,
    Discovery,
    Eligibility,
    Launch,
    Migration,
    Operations,
    Publisher,
    Pulse,
    SessionReconciliation,
    Snapshot,
    StandingRoles
  }

  @default_poll_interval_ms 30_000
  # Within the 5 s a supervisor gives a stopping child.
  # How soon to look again for a moment when no operation runs.
  @busy_retry_ms 500
  # A stuck felt/SSH read must not permanently stop reconciliation. The
  # watchdog reaps the tracked task before advancing the poller's clock; the
  # cycle token fences results and a phase reference fences stale watchdogs.
  @default_poll_stall_timeout_ms 300_000
  @default_full_scan_budget_ms 10_000
  @default_full_scan_min_interval_ms 600_000
  @default_full_scan_timeout_ms 900_000
  @poll_stall_margin_ms 1_000
  @default_heartbeat_interval_ms 5_000
  # Boot quarantine holds fresh autonomous dispatch on restart; restoration
  # and due cron work retain their authorization. The heartbeat verdict on a
  # healthy previous incarnation, or a human release, releases fresh work.
  # Single source of truth; config (`:boot_quarantine`) and the
  # start_link opt override it (config/test.exs sets false so dispatch tests
  # exercise the tick directly; quarantine tests opt back in per-poller).
  @default_boot_quarantine true
  # How long a caller waits on a Poller call that may spawn or stop a worker
  # (dispatch, claim, kill, capture, lifecycle transitions): well past
  # GenServer's 5 s default, since a spawn on a loaded host can take seconds.
  # `config :shuttle, :dispatch_call_timeout_ms` overrides it.
  @dispatch_call_timeout_ms 30_000
  @captures_kept 100
  @orchestrator_state_call_timeout_ms 30_000
  # How long a change waits to be published, so a burst of transitions
  # encodes the state once. The `:publish_debounce_ms` option overrides it.
  @published_state_debounce_ms 1_000

  # How long a live worker may go without reporting its session before its run
  # is concluded.
  @session_capture_give_up_ms 1_800_000
  # How long a launched worker may go without writing its transcript before
  # its card says it is stopped at a startup prompt.
  @start_stall_ms 300_000
  @start_stall_message "The worker has written no transcript since launch, so it never began " <>
                         "its first turn: its harness is likely stopped at a startup prompt " <>
                         "Shuttle could not answer. Look at the worker's terminal and answer " <>
                         "it there; the daemon's log has what its screen showed."

  @poll_plan_task_inputs [
    :auto_discover_felt_stores,
    :felt_stores,
    :discovery,
    :change_health,
    :full_scan_budget_ms,
    :full_scan_min_interval_ms
  ]
  @poll_read_task_inputs [
    :felt_stores,
    :discovery,
    :change_health,
    :full_scan_timeout_ms,
    :full_scan_budget_ms,
    :full_scan_min_interval_ms,
    :last_known_listings,
    :last_full_ids,
    :announced_ids,
    :runner,
    :document_cache,
    :running,
    :task_reads
  ]

  defmodule State do
    @moduledoc false
    defstruct [
      # Stable reference for cross-process messaging (e.g. WorkerWatcher →
      # Poller exit notifications). Captured from the Poller's registered
      # name in init/1, falling back to self()'s pid if unnamed (test
      # scenarios). Watchers store this as `:poller` and `send/2` resolves
      # the registered atom at delivery time, which survives a Poller
      # supervisor restart — pids do not (the old pid is dead, sends are
      # silently dropped, and `state.running` ghosts forever).
      :self_ref,
      :poll_interval_ms,
      :max_concurrent_workers,
      :heartbeat_interval_ms,
      :publish_debounce_ms,
      :tick_timer_ref,
      :tick_token,
      :stall_timeout_ms,
      :stall_timeout_base_ms,
      :full_scan_budget_ms,
      :full_scan_min_interval_ms,
      :full_scan_timeout_ms,
      :poll_stall_timer_ref,
      :poll_stall_phase_ref,
      :poll_token,
      :poll_task_pid,
      # List of felt store directories, in resolution-priority order.
      :felt_stores,
      # Machine identity used by shuttle.host dispatch affinity.
      :own_host_id,
      # When true, felt_stores is re-read from env + persisted registration on
      # each poll cycle. Set true when :felt_stores opt isn't passed to
      # start_link; false when the caller passed an explicit list (tests,
      # manual overrides — respect them).
      :auto_discover_felt_stores,
      :runner,
      boot_hold: nil,
      reconciliation_hold: nil,
      poll_check_in_progress: false,
      poll_stalls: 0,
      last_poll_stalled_at: nil,
      # Monotonic count of poll cycles APPLIED (a cycle whose reads came back
      # and were folded into state — success or logged read failure alike).
      # Per-cycle observations (`orphans`, rebuilt from scratch by every
      # `reconcile/1`) are only meaningful relative to the cycle that produced
      # them, so an observer needs to know a cycle boundary was crossed rather
      # than infer it from wall-clock. Never reset.
      poll_cycles: 0,
      change_interval_ms: 5_000,
      change_timer: nil,
      change_task: nil,
      change_indexes: %{},
      change_write_ids: MapSet.new(),
      change_health: %{},
      discovery_overrides: %{},
      # In-memory watcher registry, keyed by intrinsic UID when known; metadata
      # carries :fiber_id as the felt address used for CLI shell-outs and public
      # API payloads. NOT persisted — tmux is the
      # source of truth for liveness, so a restart re-derives `running` by
      # adopting live shuttle sessions (`adopt_orphans`) and every poll
      # reconciles entries whose tmux session has died.
      running: %{},
      # Failed closed-worker stops retry at most once a minute per session.
      closed_session_retries: %{},
      # `{message_id, launched}` of the latest captures sent under an id, newest
      # first: a repeat, sent because the first answer was lost, starts nothing.
      captures: [],
      standing_roles: [],
      pulses: %{},
      pulse_jobs: %{},
      orphans: [],
      # %{fiber_id => felt_store} — populated by `Discovery.discover/2` on each
      # poll cycle. Entries are never evicted.
      fiber_store_cache: %{},
      # `[{store, row}]`: the listed rows whose store may not start work, held
      # for display alone (`notes_only_entries/1`).
      notes_only_rows: [],
      # %{uid => slug} — boundary uid→slug RESOLUTION index, rebuilt each poll
      # from the candidate rows (every row carries both `id` and `uid`). It lets
      # a uid-shaped public call (the kanban action-menu hot path — the UI posts
      # uid, and most cards aren't running) resolve to felt's slug address with
      # an O(1) map hit instead of a synchronous cross-store `felt ls` walk
      # inside the GenServer. This serves felt I/O ONLY; runtime state stays
      # keyed by uid, and a cold miss falls through to felt.
      uid_slug_index: %{},
      # %{uid_or_fiber_id => %{modified_at: String.t() | nil, entry: map()}} —
      # daemon-local document cache for the kanban feed. Each poll builds
      # entries from the widened Shuttle listing projection and reuses unchanged
      # entries by modified_at.
      document_cache: %{},
      document_fiber_index: %{},
      document_cache_ref: nil,
      document_index_ref: nil,
      # Collisions still present in the installed cache; absent signatures clear
      # so a later recurrence is logged again.
      document_slug_collisions: MapSet.new(),
      document_cache_stats: %{hits: 0, misses: 0, evictions: 0, entries: 0},
      task_reads: %{},
      document_cache_ready: false,
      # %{uid_or_id => count} of what waits for each owned constitution's next
      # worker (`Shuttle.Threads.pending_results/2`), reported by each poll's
      # delivery task. The owner feed and the thread roster draw it on a
      # constitution with no live worker. Empty until the first report.
      pending_results: %{},
      scheduled_messages: %{},
      # The monitor of the delivery task in flight, and the latest poll's
      # request that arrived behind it. One pass at a time: two would hand the
      # same result over twice, and stack up behind a slow peer.
      delivery_task: nil,
      delivery_waiting: nil,
      # Ids of the wakes stored for idle workers (`Shuttle.IdleWake`), so a
      # poll does not ask the inbox about one again.
      idle_wakes: MapSet.new(),
      # Memoized owner-feed filter+sort: `{document_cache_it_was_built_from,
      # base_rows}`, `nil` until first computed. `owner_feed_base/1` recomputes
      # iff `state.document_cache` is no longer the SAME term this was built
      # from — self-healing against every mutation path (`apply_poll_cycle/2`,
      # `refresh_document_entry/2`, and any test harness that pokes
      # `document_cache` directly via `:sys.replace_state`) without each one
      # having to remember to also touch a derived field. Under login-node CPU
      # contention, redoing the filter+sort (an O(entries) Enum pass) on every
      # hit of the 5s-polled owner feed is enough on its own to push a "pure
      # state read" past callers' timeouts (see felt fiber
      # felt/debug/fibers-endpoint-login-node-contention).
      # `stamp_runtime/3` (cheap; a no-op when nothing is running) still runs
      # per-request over the memoized base so live worker status stays
      # request-fresh.
      owner_feed_cache: nil,
      # The owner feed's base rows remembered from `Shuttle.Poller.LocalFeed`
      # at boot, served to the board until the first successful listing
      # (`document_cache_refreshed_at`) replaces them. Never dispatched from.
      local_feed: [],
      # When the document cache was last rebuilt (nil until the first poll warms
      # it) and how long that rebuild took. Surfaced in the owner-feed envelope's
      # `cache` metadata (state/refreshed_at/entries/last_refresh_ms) so a viewer
      # renders "stale as of T" instead of "down", and in the poller snapshot's
      # `document_cache` stats for observability.
      document_cache_refreshed_at: nil,
      document_cache_last_refresh_ms: 0,
      # `true` when this tick's cache was built while at least one store's felt
      # listing FAILED (its rows served from `last_known_listings`). The feed's
      # `cache.state` reports "partial" instead of "fresh" so a viewer knows the
      # world is stale for some store, and `refreshed_at` is NOT advanced on a
      # partial tick (staleness stays honest).
      document_cache_partial: false,
      # One-shot guard so the "served from a cold cache" log fires once per cold
      # PERIOD, not once per request (a remote viewer polls every 5s). Reset to
      # false when the first poll flips `document_cache_ready` true.
      # %{runtime_key => %{reason: term, attempted_at: DateTime.t, attempts:
      # pos_integer, fiber_id: slug, uid: String.t() | nil}} — fibers the
      # dispatcher rejected with an error other than :already_running. Keyed by
      # runtime key (uid when present, else slug), matching `running`; the entry
      # carries the slug + uid so the snapshot's `blocked` rows expose both.
      # Surfaced in the snapshot's `blocked` list so the kanban shows *why* a
      # fiber isn't progressing instead of leaving the poll-cycle warning to
      # scroll unread in the daemon log. Entries clear on successful dispatch or
      # when the fiber's eligibility changes (frontmatter edit, pause, close).
      dispatch_failures: %{},
      worker_observation_seq: 0,
      # %{runtime_key => %{count: pos_integer, opened_at: DateTime.t | nil,
      # fiber_id: slug, uid: String.t | nil}} — the resume-loop circuit breaker's
      # per-fiber state. `count` is consecutive rapid worker exits (lived <
      # @resume_loop_rapid_exit_threshold_ms); `opened_at` is set once count
      # crosses @resume_loop_max_rapid_exits, pausing autonomous dispatch for
      # @resume_loop_cooldown_ms. Cleared by a healthy run, a force-dispatch, or
      # the fiber leaving the active candidate set. NOT persisted — a restart is a
      # clean slate (and re-adopts live workers rather than re-dispatching).
      resume_loop: %{},
      # Boot quarantine holds fresh autonomous work after restart. Durable
      # interrupted-worker markers authorize restoration on every boot.
      # Due standing runs and observed workers also pass through. Human force
      # bypasses the hold; contract and reconciliation holds stay independent.
      # `boot_verdict` lifts it after a healthy, released previous incarnation;
      # a crash loop or a missing heartbeat keeps fresh work held.
      boot_quarantine: false,
      # Where this daemon records its own liveness, how often, when THIS
      # incarnation booted (epoch ms), and the ring of recent boot times carried
      # forward from the previous incarnation's file. All four exist only to
      # serve the next boot's verdict; see `Shuttle.DaemonHeartbeat`.
      daemon_heartbeat_file: nil,
      daemon_heartbeat_interval_ms: nil,
      # `Shuttle.DaemonHeartbeat.verdict/2` on the previous incarnation's
      # record, judged at boot and applied once adoption has established the
      # live workers (`apply_boot_verdict/1`); nil once applied.
      boot_verdict: nil,
      # The heartbeat writer currently in flight, if any (see
      # `write_daemon_heartbeat/1`).
      daemon_heartbeat_writer: nil,
      daemon_booted_at: nil,
      daemon_incarnation: nil,
      daemon_boots: [],
      # True once adoption has a confirmed session scan and healthy document
      # listings, rebuilt `running` and reconciled durable receiver authority.
      # Unknown boot observations defer completion to a healthy poll. The
      # boot verdict applies only after this boundary.
      adopted?: false,
      # The `Shuttle.Contract` reading: the daemon shells `shuttle contract` at
      # boot, looks for a changed binary every `contract_check_interval_ms`
      # after, and compares its level to
      # `Shuttle.Contract.expected_level/0`. `ok: false` means a CLI that ran
      # reported a different level, so every shelled write this daemon makes
      # is suspect. Gates the autonomous dispatch tick the same way
      # `boot_quarantine` does (park fresh, let already-observed work resume),
      # see `apply_poll_cycle/2`'s cond, until a later check matches. A check
      # that could not run keeps the previous verdict and records why in
      # `error`.
      contract_check: Shuttle.Contract.unchecked(),
      contract_check_interval_ms: 30_000,
      # Runtime keys this daemon has OBSERVED with a live worker under its own
      # uptime — the union of every key that ever entered `state.running` (boot
      # adoption, per-poll adoption, dispatch, claim). Durable for the daemon's
      # lifetime: NEVER removed on worker exit, so "was running" outlives "is
      # running". Sole consumer is the boot-quarantine gate
      # (`park_autonomous_launches/2`): members pass alongside durable
      # restorations and due standing runs. Not persisted — a restart re-seeds it from `adopt_orphans`.
      was_running: MapSet.new(),
      # %{runtime_key => %{fiber_id: slug, uid: String.t() | nil, parked_at:
      # DateTime.t}} — every genuinely-fresh autonomous launch the boot
      # quarantine is withholding, surfaced in the snapshot as `pending_launch`
      # rows (first-class, not `blocked`: nothing failed — the daemon is
      # withholding launch authority until a human releases it) and as the
      # board's per-fiber `held` indicator. Rebuilt each poll cycle from the
      # current fresh-candidate set (a fiber that closes, pauses, or reclassifies
      # as was-running simply drops out); `parked_at` is preserved across cycles.
      # Emptied on release. `park_autonomous_launches/2` splits the dispatchable
      # set by `was_running` — members re-dispatch, only non-members land here
      # (runtime-observation, never stale on-disk markers).
      parked_launches: %{},
      # Rows the last cycle would have launched but had no slot for, in order.
      unlaunched: [],
      # %{store => rows} — the last SUCCESSFUL `shuttle ls` listing per
      # store, retained VERBATIM (no reshape: `created_at`, `tempered`, `slug`,
      # … survive exactly as Shuttle emitted them). Refreshed on every successful
      # listing; served by `Discovery.discover/2` when a store's listing fails
      # (timeout, transient exec error), so an outage degrades to yesterday's
      # truth instead of blanking the store or serving a lossy six-key shadow.
      # The retention is OUTAGE-LONG, not one-tick: rows persist until the
      # store's next successful listing replaces them (only a successful
      # listing that omits a fiber is deletion evidence). Safe because these
      # rows only nominate candidates — `Dispatcher.dispatch` re-fetches the
      # fiber and re-verifies status before any launch.
      last_known_listings: %{},
      # The immutable id source for hot scans: only a successful full listing
      # replaces this map; successful hot rows never widen the hot set.
      last_full_ids: %{},
      # %{store => %{id => announced_at_ms}} — fibers this daemon wrote or
      # re-read (`refresh_document/2`) that a hot scan must list although its
      # full-listing baseline predates them: a constitution created through
      # `POST /fiber/create` dispatches on the next tick, not the next full
      # scan. A full scan that started after an id's announcement retires it.
      announced_ids: %{},
      # The acts running beside the Poller (`Shuttle.Poller.Operations`), and
      # in one's copy of this state the Poller it reports to and the worker
      # slots that other launches held as it started.
      operations: %{next: 1, queue: [], active: %{}, answers: []},
      owner: nil,
      launching: 0,
      # A finished act asked for a fresh poll while one was reading.
      poll_again: false,
      # Per-store full-scan cadence.
      discovery: %{},
      published_table: nil,
      published_generation: 0,
      published_signature: nil,
      published_reader_signature: nil,
      published_incarnation: nil,
      published_timer_ref: nil,
      published_count: 0,
      published_encode_us: 0,
      published_publish_us: 0
    ]
  end

  # ── Client ──

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts \\ []) do
    # `name: nil` starts an unnamed instance (tests address theirs through
    # `Shuttle.Env.server/1`).
    case Keyword.get(opts, :name, __MODULE__) do
      nil -> GenServer.start_link(__MODULE__, opts)
      name -> GenServer.start_link(__MODULE__, opts, name: name)
    end
  end

  @spec snapshot() :: map()
  def snapshot, do: snapshot(Shuttle.Env.server(__MODULE__))

  @spec snapshot(GenServer.server()) :: map()
  def snapshot(server) do
    published_lookup(server, :snapshot, %{})
  end

  @spec snapshot(GenServer.server(), non_neg_integer()) :: map()
  def snapshot(server, timeout_ms) when is_integer(timeout_ms) and timeout_ms >= 0 do
    snapshot(server)
  end

  @doc false
  def cpu_memory_measurements(server \\ Shuttle.Env.server(__MODULE__)) do
    GenServer.call(server, :cpu_memory_measurements, 1_000)
  end

  @doc """
  The owner feed from the published document cache: `{:ok, envelope}`, with
  `cache.state` "cold" until the first poll warms it. Options:

    * `:felt_stores` — the envelope's store list (defaults to the Poller's).
    * `:last_known` — until a listing has succeeded, serve the rows of the
      last observed feed (`Shuttle.Poller.LocalFeed`). For display surfaces only.
    * `:notes_only` — add this host's rows in stores that may not start work,
      marked `notes_only`. For display surfaces only.
  """
  @spec cached_fiber_documents(keyword() | GenServer.server()) :: {:ok, map()} | {:error, term()}
  def cached_fiber_documents(opts) when is_list(opts),
    do: cached_fiber_documents(Shuttle.Env.server(__MODULE__), opts)

  def cached_fiber_documents(server), do: cached_fiber_documents(server, [])

  @spec cached_fiber_documents(GenServer.server(), keyword()) :: {:ok, map()} | {:error, term()}
  def cached_fiber_documents(server, opts) do
    case published_lookup(server, :feed_inputs, nil) do
      nil ->
        {:error, :cold}

      %{
        entries: base_entries,
        last_known: last_known,
        cache: inputs_cache,
        felt_stores: default_stores,
        running: running,
        dispatch_failures: failures,
        pending_results: pending,
        scheduled_messages: scheduled,
        pulses: pulses
      } = inputs ->
        cache = published_lookup(server, :feed_cache, nil) || inputs_cache
        # `last_known: true` asks for the remembered feed until a listing has
        # succeeded (`last_known` is empty after). Remembered rows are not
        # observed, so they are served as "cold" even when a failed listing
        # left the cache "partial": an owner feed carrying them has no etag and
        # a viewer holds them stale.
        {base_entries, cache} =
          if Keyword.get(opts, :last_known, false) and last_known != [],
            do: {last_known, %{cache | state: "cold"}},
            else: {base_entries, cache}

        entries =
          base_entries
          |> Shuttle.Pulse.stamp(pulses)
          |> stamp_runtime(running)
          |> Snapshot.put_dispatch_errors(failures)
          |> stamp_pending_results(%State{
            pending_results: pending,
            running: running,
            scheduled_messages: scheduled
          })

        # Unstamped: a notes-only row has no worker, clock or result of ours,
        # whatever uid or id it claims.
        entries =
          if Keyword.get(opts, :notes_only, false) do
            own = own_host_id(server)

            entries ++
              Enum.filter(
                notes_only_rows_entries(inputs.notes_only_rows),
                &Shuttle.FiberDocuments.owned_kanban_fiber?(&1.fiber, own)
              )
          else
            entries
          end

        log_cold_feed_once(server, cache)
        stores = Keyword.get(opts, :felt_stores) || default_stores
        unreadable = Map.get(inputs, :unreadable, [])
        {:ok, Shuttle.FiberDocuments.envelope(stores, entries, cache, unreadable)}
    end
  end

  @doc """
  The entries of the listed Shuttle fibers whose store may not start work, for
  display alone, each with its orchestrator among them. A row without a valid
  uid is left out: it could be addressed only by its slug, which may be that of
  a fiber whose store may start work.
  """
  @spec notes_only_entries(GenServer.server()) :: [map()]
  def notes_only_entries(server \\ Shuttle.Env.server(__MODULE__)) do
    case published_lookup(server, :feed_inputs, nil) do
      %{notes_only_rows: rows} -> notes_only_rows_entries(rows)
      _ -> []
    end
  end

  defp notes_only_rows_entries(rows) do
    rows
    |> Enum.filter(fn {_store, row} -> Shuttle.ULID.valid?(row["uid"]) end)
    |> Enum.flat_map(fn {store, row} -> Shuttle.FiberDocuments.entries_for_fiber(store, row) end)
    |> Shuttle.Threads.put_orchestrators()
  end

  @doc "Unreadable fiber files currently observed in this host's configured stores."
  @spec unreadable_fibers(GenServer.server()) :: [map()]
  def unreadable_fibers(server \\ Shuttle.Env.server(__MODULE__)) do
    case published_lookup(server, :feed_inputs, nil) do
      %{unreadable: list} when is_list(list) -> list
      _ -> []
    end
  end

  @doc """
  Returns the serve-time held overlay for boot-quarantine-parked launches.

  The parked-launch analog of the runtime overlay (`Snapshot.runtime_index/2`,
  applied by `stamp_runtime/3`): keyed by fiber_id/uid so the
  owning host's per-fiber feed can stamp a `held` marker onto a card WITHOUT any
  board-side lookup of the daemon-global `pending_launch`. A parked (fresh,
  awaiting-release) launch reads as `held` on its card; released or reclassified
  work carries no entry and the marker clears.
  """
  @spec parked_index(GenServer.server()) :: map()
  def parked_index(server \\ Shuttle.Env.server(__MODULE__)) do
    published_lookup(server, :parked_index, %{})
  catch
    :exit, _ -> %{}
  end

  @doc """
  The inputs of `Shuttle.Threads.tree/5`: `{:ok, {entries, live, reachable}}`,
  owner-authoritative constitutions reconciled from the local cache and cached
  owner feeds, the running workers' runtime keys across the fleet and the hosts
  those cover (`Shuttle.Threads.with_fleet/4`), or
  `{:error, :cold}` before the first poll has warmed the cache.
  """
  def thread_inputs(server \\ Shuttle.Env.server(__MODULE__)) do
    case published_lookup(server, :thread_inputs, :unavailable) do
      :unavailable ->
        {:error, :unavailable}

      {:error, :cold} = result ->
        result

      %{entries: entries, local_live: local_live, own_host_id: own_host_id} ->
        entries =
          Shuttle.Threads.reconcile_owner_feeds(
            entries,
            own_host_id,
            fiber_stores(server),
            thread_owner_feeds()
          )

        {live, reachable} =
          Shuttle.Threads.with_fleet(local_live, own_host_id, Shuttle.RemoteRegistry.fleet())

        {:ok, {entries, live, reachable}}
    end
  end

  @doc """
  Every Shuttle fiber physically in this host's configured stores, whichever
  host owns it, as the last poll listed it: `{:ok, entries}` (each
  `%{fiber: map, felt_store: path}`), or `{:error, :cold}` before the first poll
  and `{:error, :unavailable}` without a Poller. A pure read of published state.
  """
  @spec shuttle_fibers(GenServer.server()) :: {:ok, [map()]} | {:error, :cold | :unavailable}
  def shuttle_fibers(server \\ Shuttle.Env.server(__MODULE__)) do
    case published_lookup(server, :thread_inputs, :unavailable) do
      %{entries: entries} -> {:ok, entries}
      {:error, :cold} = cold -> cold
      :unavailable -> {:error, :unavailable}
    end
  end

  defp thread_owner_feeds(demand \\ :reader) do
    case demand do
      :reader -> Shuttle.RemoteFiberRegistry.feeds()
      :background -> Shuttle.RemoteFiberRegistry.cached_feeds()
    end
  catch
    :exit, _ -> %{}
  end

  @doc """
  The store each fiber in the document cache roots in, as `%{uid => felt_store}`.

  The cache holds every shuttle fiber in the configured stores, including those
  another host owns, so this is how a composite reader recognizes a remote
  feed's store as one of ours. Empty when the poller is unavailable.
  """
  @spec fiber_stores(GenServer.server()) :: %{String.t() => String.t()}
  def fiber_stores(server \\ Shuttle.Env.server(__MODULE__)) do
    published_lookup(server, :fiber_stores, %{})
  end

  @doc """
  Re-read one fiber from disk and replace (or evict) its entry in the document
  cache — the single post-mutation seam.

  The kanban serves card state (status, tempered, outcome, tags, …) from this
  cache, refreshed on the poll. Any action that mutates a fiber document
  (transition pause/reopen/close, force-dispatch re-arm, set-outcome,
  set-model) must call this immediately after the write so the UI's
  post-mutation refetch sees the new state instead of snapping back to stale
  cached state until the next poll tick. A re-read (not a field patch) keeps the
  cache a faithful mirror of disk for every field, with no per-verb drift. A
  fiber that no longer resolves (uninstalled / deleted) is evicted. Always
  `:ok` — a refresh failure logs and leaves the stale entry for the poll to
  reconcile rather than failing the mutation the user already committed.
  """
  @spec refresh_document(GenServer.server(), String.t()) :: :ok
  def refresh_document(server \\ Shuttle.Env.server(__MODULE__), fiber_id)
      when is_binary(fiber_id) do
    GenServer.call(server, {:refresh_document, fiber_id}, @orchestrator_state_call_timeout_ms)
  catch
    # Best-effort by contract: if the Poller is unavailable (not started, e.g. a
    # controller unit test, or restarting), the mutation the caller already
    # committed must still succeed — the next poll reconciles the cache. Never
    # let a cache refresh fail the write.
    :exit, _ -> :ok
  end

  @doc "Refresh a newly created document from its physical store by intrinsic UID."
  def refresh_created_document(store, uid, server \\ Shuttle.Env.server(__MODULE__)) do
    GenServer.call(
      server,
      {:refresh_created_document, store, uid},
      @orchestrator_state_call_timeout_ms
    )
  catch
    :exit, _ -> :ok
  end

  # ── Agent-API Client ──

  @spec worker_status(String.t()) :: map() | nil
  def worker_status(fiber_id), do: worker_status(Shuttle.Env.server(__MODULE__), fiber_id)

  @spec worker_status(GenServer.server(), String.t()) :: map() | nil
  def worker_status(server, fiber_id) do
    case published_worker_view(server, fiber_id) do
      %{worker: worker} -> worker
      _ -> nil
    end
  end

  @doc """
  The harness session UUID currently stamped on `fiber_id`'s
  `shuttle.runtime.session_uuid`, read from the document cache, or `nil`.

  What the dispatch endpoint answers with so a client knows WHICH session its
  dispatch just started — the tmux session name is `<leaf>-<uid>-shuttle` and
  is the same string before and after a fresh dispatch, so it cannot tell the
  new session from the one it replaced. Read after `refresh_document/2`, this
  is the new UUID for a Claude worker (pre-specified at launch) and `nil` for a
  Pi worker, whose UUID is scraped and backfilled seconds later.

  `nil` (not an error) when the Poller is unavailable or the fiber is not in
  the cache — the caller degrades to comparing against the previous value.
  """
  @spec session_uuid(String.t()) :: String.t() | nil
  def session_uuid(fiber_id), do: session_uuid(Shuttle.Env.server(__MODULE__), fiber_id)

  @spec session_uuid(GenServer.server(), String.t()) :: String.t() | nil
  def session_uuid(server, fiber_id) when is_binary(fiber_id) do
    case published_worker_view(server, fiber_id) do
      %{worker: worker, fiber: fiber} -> worker_session_uuid(worker, fiber)
      _ -> worker_session_uuid(nil, published_lookup(server, {:fiber_view, fiber_id}, nil))
    end
  end

  @doc """
  The messaging identity of `fiber_id`'s live worker: its session, the harness
  conversation id (`session_uuid`, `nil` until known) and the agent's `cli`, or
  `nil` when no worker is running.
  """
  @spec live_worker(String.t()) ::
          %{session: String.t(), session_uuid: String.t() | nil, cli: String.t() | nil} | nil
  def live_worker(fiber_id), do: live_worker(Shuttle.Env.server(__MODULE__), fiber_id)

  @spec live_worker(GenServer.server(), String.t()) :: map() | nil
  def live_worker(server, fiber_id) when is_binary(fiber_id) do
    case published_worker_view(server, fiber_id) do
      nil ->
        nil

      %{worker: worker, fiber: fiber} ->
        %{
          session: worker.session,
          session_uuid: worker_session_uuid(worker, fiber),
          cli: worker_cli(worker, fiber)
        }
    end
  end

  @doc """
  The turn state of `fiber_id`'s live worker: `:busy` while a turn or human
  request is running, `:idle` when its turn ended and no task of its own is
  pending or in progress, and `:unknown` when its turn ended with a task still
  open or no hook has reported a phase the harness can be judged at rest by.
  `nil` without a live, addressed worker.
  """
  @spec worker_turn(GenServer.server(), String.t()) :: :idle | :busy | :unknown | nil
  def worker_turn(server \\ Shuttle.Env.server(__MODULE__), fiber_id) do
    case published_worker_view(server, fiber_id) do
      %{worker: worker, fiber: fiber} ->
        uuid = worker_session_uuid(worker, fiber)
        cli = worker_cli(worker, fiber)

        if is_binary(uuid),
          do: turn_state(uuid, cli, elem(Shuttle.Harness.read_tasks(cli, uuid), 0))

      _ ->
        nil
    end
  end

  @doc """
  When `fiber`'s orchestrator was last active (unix ms) alongside any live
  session UUID it would replace, or `:busy` while a live worker works, holds
  an open task, has an uncaptured identity, or has no reported turn within the
  activity window.
  """
  @spec orchestrator_idle_at(GenServer.server(), map(), integer()) ::
          {:idle, integer(), String.t() | nil} | :busy
  def orchestrator_idle_at(
        server \\ Shuttle.Env.server(__MODULE__),
        fiber,
        now_ms \\ System.system_time(:millisecond)
      ) do
    case published_worker_view(server, runtime_key_for_fiber(fiber)) do
      %{worker: worker, fiber: live_fiber} = view ->
        orchestrator_idle_state(worker, live_fiber, Map.get(view, :tasks, []), now_ms)

      _ ->
        orchestrator_idle_state(nil, fiber, [], now_ms)
    end
  end

  @doc """
  Whether a session may start now for `fiber_id`'s inbox: `:ok`, or
  `{:error, :running}` while a worker is tracked, `{:error, :held}` while the
  boot quarantine or a contract skew holds fresh launches (the fiber is then
  parked and drawn as held until the hold comes off), `{:error, :full}` while
  the host runs as many workers as it allows, `{:error, :resume_loop}`,
  `{:error, :preflight_cooldown}` or `{:error, :dispatch_cooldown}` while the
  resume-loop breaker or a launch-refusal cooldown holds autonomous dispatch,
  `{:error, :reconciliation_required}`, or `{:error, :busy}` when the Poller
  does not answer in time. In memory only; the launch itself is
  `dispatch_fiber/3` with `inbox: true`, which checks again against a fresh
  read of the fiber (`Shuttle.Delivery.inbox_gate/2`).
  """
  @spec admit_inbox_launch(GenServer.server(), String.t()) :: :ok | {:error, atom()}
  def admit_inbox_launch(
        server \\ Shuttle.Env.server(__MODULE__),
        fiber_id,
        timeout \\ dispatch_call_timeout_ms()
      ) do
    GenServer.call(server, {:admit_inbox_launch, fiber_id}, timeout)
  catch
    :exit, {:timeout, _} -> {:error, :busy}
  end

  @spec dispatch_fiber(String.t(), keyword()) :: {:ok, String.t()} | {:error, atom()}
  def dispatch_fiber(fiber_id, opts \\ []),
    do: dispatch_fiber(Shuttle.Env.server(__MODULE__), fiber_id, opts)

  # A call that outlives `dispatch_call_timeout_ms/0` (or the caller's
  # `:call_timeout_ms`) answers `{:error, :poller_busy}` instead of exiting
  # the caller. The request stays in
  # the Poller's mailbox and may still launch, so the answer is "unconfirmed",
  # never "refused".
  @spec dispatch_fiber(GenServer.server(), String.t(), keyword()) ::
          {:ok, String.t()} | {:error, atom()}
  def dispatch_fiber(server, fiber_id, opts) do
    {timeout, opts} = Keyword.pop(opts, :call_timeout_ms, dispatch_call_timeout_ms())
    GenServer.call(server, {:dispatch, fiber_id, opts}, timeout)
  catch
    :exit, {:timeout, _} -> {:error, :poller_busy}
  end

  @doc "The timeout of the Poller's worker-changing calls, in milliseconds."
  @spec dispatch_call_timeout_ms() :: timeout()
  def dispatch_call_timeout_ms,
    do: Shuttle.Env.app(:dispatch_call_timeout_ms, @dispatch_call_timeout_ms)

  @doc """
  First-class claim: register an already-live tmux session as the running
  worker for `fiber_id`, exactly as if the daemon had dispatched it.

  The write-and-claim path for capture sessions (a session that authored its
  own fiber claims itself), and generally any externally-spawned worker.
  Validates the fiber (exists, not closed, no live worker) and the tmux
  session, renames the session to the canonical `<leaf>-<uid>-shuttle` name
  (so restart re-adoption, liveness, and the kanban treat it
  identically to a dispatched worker), starts a watcher, and writes the same
  per-host dispatch marker the dispatcher writes at spawn (when `:session_uuid`
  is provided) so resume works.

  Options: `:agent` (optional execution agent asserted by the claimant; the
  fiber's shuttle.agent remains the display fallback),
  `:session_uuid` (the harness transcript UUID, for the dispatch marker).
  """
  @spec claim_session(String.t(), String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def migrate(from, to, opts \\ []), do: migrate(Shuttle.Env.server(__MODULE__), from, to, opts)

  def migrate(server, from, to, opts),
    do: GenServer.call(server, {:migrate, from, to, opts}, dispatch_call_timeout_ms())

  def claim_session(fiber_id, tmux_session, opts \\ []),
    do: claim_session(Shuttle.Env.server(__MODULE__), fiber_id, tmux_session, opts)

  @spec claim_session(GenServer.server(), String.t(), String.t(), keyword()) ::
          {:ok, map()} | {:error, term()}
  def claim_session(server, fiber_id, tmux_session, opts) do
    GenServer.call(
      server,
      {:claim_session, fiber_id, tmux_session, opts},
      dispatch_call_timeout_ms()
    )
  end

  @doc """
  Hard-kill a fiber's live worker and tear down its runtime state synchronously.

  The user-gesture twin of a natural worker exit: the kanban fires this when a
  card is dragged off the in-flight column. The worker is stopped
  (`Shuttle.WorkerBackend.stop/2`), the liveness watcher is stopped, and the running entry + claim are
  dropped NOW (not on the watcher's next 5s poll) so the very next composite
  feed reads the card as not-running. Crucially this does NOT write a lifecycle
  verdict — unlike `handle_worker_exit`, which marks a cyclical role
  awaiting-review on a natural exit. A user kill-and-drag means the drag *target*
  is the verdict, so the frontend's subsequent column write is the sole status
  authority; the kill only stops the process. Idempotent: `{:ok, :no_session}`
  when nothing is running for the fiber.

  The stop succeeds once the worker's processes are gone, whether or not tmux
  could still see its session (`Shuttle.Terminal.stop/2`). A failed stop means a
  worker may have survived it; tracking is left in place — no `{:ok, ...}`
  reply and no runtime teardown — so the board doesn't show a stopped card
  while a worker keeps mutating the fiber.
  """
  @spec kill_session(String.t()) :: {:ok, String.t() | :no_session} | {:error, String.t()}
  def kill_session(fiber_id), do: kill_session(Shuttle.Env.server(__MODULE__), fiber_id)

  @spec kill_session(GenServer.server(), String.t()) ::
          {:ok, String.t() | :no_session} | {:error, String.t()}
  def kill_session(server, fiber_id) do
    GenServer.call(server, {:kill_session, fiber_id}, dispatch_call_timeout_ms())
  end

  @doc """
  Stop a live worker terminal by its name, for a worker that may have no fiber
  (a capture that never claimed one, a resumed session). A name a tracked
  worker runs under goes through `kill_session/2`'s teardown; any other name
  is stopped through the terminal backend when it is a live terminal Shuttle
  launched (`Shuttle.Terminal.list_launched/1`), so a human's own terminal is
  never touched. `{:ok, :no_session}` when no such terminal is live.
  """
  @spec kill_terminal(GenServer.server(), String.t()) ::
          {:ok, String.t() | :no_session} | {:error, String.t()}
  def kill_terminal(server \\ Shuttle.Env.server(__MODULE__), name) do
    GenServer.call(server, {:kill_terminal, name}, dispatch_call_timeout_ms())
  end

  @doc """
  Spawn-without-constitution: launch a capture session (free-text prompt, no
  pre-existing fiber) in `work_dir`. See `Shuttle.Dispatcher.capture/2`.

  Options: `:agent`, `:work_dir` (required), `:felt_store` (defaults to the
  daemon's primary store), and `:message_id`, which makes sending it again
  safe: an id a capture already launched under starts nothing and answers that
  launch, marked `duplicate`. A refused one starts when it is sent again. The
  latest #{@captures_kept} ids are remembered, until the daemon restarts.
  """
  @spec capture(String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def capture(yap, opts \\ []), do: capture(Shuttle.Env.server(__MODULE__), yap, opts)

  @spec capture(GenServer.server(), String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def capture(server, yap, opts) do
    GenServer.call(server, {:capture, yap, opts}, dispatch_call_timeout_ms())
  catch
    # Still in the Poller's mailbox, as for `dispatch_fiber/3`.
    :exit, {:timeout, _} -> {:error, :poller_busy}
  end

  @doc """
  Run one of Shuttle's lifecycle writers (`Shuttle.LifecycleService.write/3`)
  inside the Poller, serialized with its state changes, then refresh the
  fiber's document-cache entry so the board reads the transition at once. A
  poll read in flight sees the old document or the new one, whose status and
  `handed_off_at` land in one atomic write. A call that outlives
  `dispatch_call_timeout_ms/0` or a Poller exit leaves the outcome unknown.
  A queued write can be lost if the Poller stops.
  """
  @spec lifecycle_transition(
          GenServer.server(),
          Shuttle.LifecycleService.verb(),
          Shuttle.FeltStores.resolved_fiber() | String.t(),
          [
            String.t()
          ]
        ) ::
          Shuttle.Felt.result() | {:error, :timeout, String.t()}
  def lifecycle_transition(server \\ Shuttle.Env.server(__MODULE__), verb, fiber_id, args \\ []) do
    GenServer.call(
      server,
      {:lifecycle_transition, verb, fiber_id, args},
      dispatch_call_timeout_ms()
    )
  catch
    :exit, _reason ->
      lifecycle_uncertain(verb, fiber_id)
  end

  defp lifecycle_uncertain(verb, %{fiber_id: id}), do: lifecycle_uncertain(verb, id)

  defp lifecycle_uncertain(verb, fiber_id) do
    {:error, :timeout,
     "The outcome of `#{verb}` on #{fiber_id} is unknown: the poller did not answer. " <>
       "A pending write can be lost on restart or applied later. " <>
       "Check the fiber after the poller settles or restarts before retrying."}
  end

  @doc false
  defdelegate published_state(server), to: Publisher

  @doc false
  defdelegate published_state_response(
                server \\ Shuttle.Env.server(__MODULE__),
                if_none_match \\ nil
              ),
              to: Publisher

  @doc false
  defdelegate published_state_metrics(server \\ Shuttle.Env.server(__MODULE__)), to: Publisher

  @doc false
  defdelegate record_state_request(server \\ Shuttle.Env.server(__MODULE__)), to: Publisher

  # The address and epoch the receiver record committed. Delivery uses that
  # address rather than re-resolving one from the registry, so a registry
  # entry vanishing under a live worker cannot make its own epoch superseded.
  @doc false
  def context_receiver(server \\ Shuttle.Env.server(__MODULE__), fiber_id)
      when is_binary(fiber_id) do
    case published_worker_view(server, fiber_id) do
      %{receiver: receiver} -> receiver
      _ -> {:error, :no_worker}
    end
  end

  @doc """
  Releases the boot quarantine — the human "go" that restores autonomous
  dispatch authority to a restarted daemon. While quarantined, the daemon
  holds fresh autonomous launches; restoration and due standing runs retain
  their authorization. Explicit force-dispatch bypasses the hold.

  Idempotent. On release the parked set is dropped and a poll tick is
  scheduled immediately, so parked fibers dispatch without waiting out the
  poll interval. Served over HTTP as `POST /api/v1/quarantine/release`.
  """
  @spec release_boot_quarantine() :: :ok
  def release_boot_quarantine, do: release_boot_quarantine(Shuttle.Env.server(__MODULE__))

  @spec release_boot_quarantine(GenServer.server()) :: :ok
  def release_boot_quarantine(server) do
    release_boot_quarantine(server, nil)
  end

  def release_boot_quarantine(server, expected) do
    GenServer.call(server, {:release_boot_quarantine, expected})
  end

  # ── Server ──

  @impl true
  def init(opts) do
    self_ref =
      case Process.info(self(), :registered_name) do
        {:registered_name, name} when is_atom(name) -> name
        _ -> self()
      end

    host =
      to_string(Keyword.get(opts, :own_host_id, Shuttle.Poller.HostIdentity.cached_daemon_host()))

    Shuttle.Poller.HostIdentity.put_server_host(self_ref, host)

    hold = %{
      stage: "initializing",
      reason: "booting",
      attempt: 1,
      started_ms: System.monotonic_time(:millisecond)
    }

    Shuttle.Readiness.poller_boot(hold)

    state = %State{
      self_ref: self_ref,
      own_host_id: host,
      felt_stores: [],
      max_concurrent_workers: :infinity,
      boot_quarantine: true,
      boot_hold: hold
    }

    {:ok, state, {:continue, {:boot, opts}}}
  end

  @impl true
  def handle_continue({:boot, opts}, initial) do
    step = &boot_step/2

    with {:ok, _} <- step.("thread_baseline", &Shuttle.Inbox.boot_baseline/0),
         {:ok, {stores, auto}} <-
           step.("store_inventory", fn ->
             case Keyword.fetch(opts, :felt_stores) do
               {:ok, stores} -> {stores, false}
               :error -> {Shuttle.FeltStores.configured_stores(), true}
             end
           end),
         {:ok, state} <-
           step.("configuration", fn -> boot_state(opts, initial.self_ref, stores, auto) end),
         {:ok, contract} <-
           step.("contract_check", fn ->
             Shuttle.Contract.recheck(Shuttle.Contract.unchecked(), state.runner)
           end),
         state = %{state | contract_check: contract},
         {:ok, _} <- step.("inbox_rekey", fn -> Shuttle.Inbox.rekey(stores) end),
         {:ok, previous} <-
           step.("heartbeat", fn -> DaemonHeartbeat.read(state.daemon_heartbeat_file) end),
         state = %{state | daemon_boots: boot_ring(state, previous)},
         {:ok, recorded} <- step.("heartbeat_boot", fn -> record_boot(state) end),
         {:ok, state} <- step.("migration_recovery", fn -> recover_migrations(state) end),
         state = %{state | boot_verdict: judge_previous_incarnation(state, previous, recorded)},
         {:ok, state} <-
           step.("orphan_adoption", fn ->
             if state.reconciliation_hold,
               do: state,
               else: adopt_boot_orphans(state)
           end) do
      state = write_daemon_heartbeat(state)

      state =
        state
        |> Map.put(:change_interval_ms, Keyword.get(opts, :change_interval_ms, 5_000))
        |> Map.put(
          :contract_check_interval_ms,
          Keyword.get(opts, :contract_check_interval_ms, state.contract_check_interval_ms)
        )
        |> schedule_change_scan()
        |> schedule_contract_check()
        |> schedule_tick(0)
        |> initialize_publication()

      Shuttle.Readiness.poller_boot(nil)
      {:noreply, state}
    else
      {:error, hold} ->
        Logger.error("Poller boot held: #{inspect(hold)}")
        state = initialize_publication(%{initial | boot_hold: hold})
        Shuttle.Readiness.poller_boot(hold)
        {:noreply, state}
    end
  end

  defp boot_step(stage, fun, attempt \\ 1, started \\ System.monotonic_time(:millisecond)) do
    progress = %{stage: stage, reason: "booting", attempt: attempt, started_ms: started}
    Shuttle.Readiness.poller_boot(progress)

    try do
      {:ok, fun.()}
    rescue
      reason ->
        message = Exception.format(:error, reason, __STACKTRACE__)

        if is_struct(reason, Shuttle.Inbox.Corrupt) do
          {:error, %{progress | reason: message}}
        else
          retry_boot_step(stage, fun, progress, message)
        end
    catch
      kind, reason ->
        retry_boot_step(stage, fun, progress, Exception.format(kind, reason, __STACKTRACE__))
    end
  end

  # An adoption exception discards its partial state. Roll back only the new
  # observers before retrying; their backend workers remain untouched.
  defp adopt_boot_orphans(state) do
    Process.put({__MODULE__, :boot_watchers}, [])

    try do
      {state, procs} = SessionReconciliation.adopt_orphans_with_procs(state)
      persist_session_bindings(state, procs)
    catch
      kind, reason ->
        for pid <- Process.get({__MODULE__, :boot_watchers}) do
          DynamicSupervisor.terminate_child(Shuttle.WatcherSupervisor, pid)
        end

        :erlang.raise(kind, reason, __STACKTRACE__)
    after
      Process.delete({__MODULE__, :boot_watchers})
    end
  end

  defp retry_boot_step(stage, fun, progress, message) do
    delay = min(30_000, 1_000 * Integer.pow(2, min(progress.attempt - 1, 5)))
    Logger.warning("Poller boot #{stage} failed; retrying in #{delay}ms: #{message}")

    Shuttle.Readiness.poller_boot(
      Map.merge(progress, %{
        reason: "retrying",
        error: message,
        retry_at_ms: System.monotonic_time(:millisecond) + delay
      })
    )

    Process.sleep(delay)
    boot_step(stage, fun, progress.attempt + 1, progress.started_ms)
  end

  defp boot_state(opts, self_ref, felt_stores, auto_discover) do
    Discovery.sweep_stale_ids_dirs()
    runner = Keyword.get(opts, :runner, Shuttle.Runner.Default)

    own_host_id =
      Keyword.get_lazy(opts, :own_host_id, fn ->
        Shuttle.Poller.HostIdentity.resolve_own_host_id(runner: runner)
      end)

    own_host_id = to_string(own_host_id)
    remembered = Shuttle.Poller.LocalFeed.load(own_host_id)

    Shuttle.Poller.HostIdentity.put_server_host(self_ref, own_host_id)

    %State{
      self_ref: self_ref,
      poll_interval_ms: Keyword.get(opts, :poll_interval_ms, @default_poll_interval_ms),
      publish_debounce_ms: Keyword.get(opts, :publish_debounce_ms, @published_state_debounce_ms),
      max_concurrent_workers:
        Keyword.get_lazy(opts, :max_concurrent_workers, fn ->
          Shuttle.Host.max_concurrent_workers(:infinity)
        end),
      heartbeat_interval_ms:
        Keyword.get(opts, :heartbeat_interval_ms, @default_heartbeat_interval_ms),
      tick_timer_ref: nil,
      tick_token: nil,
      felt_stores: felt_stores,
      own_host_id: own_host_id,
      auto_discover_felt_stores: auto_discover,
      runner: runner,
      pulses: Shuttle.Pulse.load(),
      local_feed: remembered,
      full_scan_budget_ms:
        Keyword.get_lazy(opts, :full_scan_budget_ms, fn ->
          Shuttle.Env.app(:full_scan_budget_ms, @default_full_scan_budget_ms)
          |> Shuttle.Host.full_scan_budget_ms()
        end),
      full_scan_min_interval_ms:
        Keyword.get(
          opts,
          :full_scan_min_interval_ms,
          Shuttle.Env.app(:full_scan_min_interval_ms, @default_full_scan_min_interval_ms)
        ),
      full_scan_timeout_ms:
        Keyword.get(
          opts,
          :full_scan_timeout_ms,
          Shuttle.Env.app(:full_scan_timeout_ms, @default_full_scan_timeout_ms)
        ),
      stall_timeout_ms:
        Keyword.get(
          opts,
          :stall_timeout_ms,
          Shuttle.Env.app(:stall_timeout_ms, @default_poll_stall_timeout_ms)
        ),
      stall_timeout_base_ms:
        Keyword.get(
          opts,
          :stall_timeout_ms,
          Shuttle.Env.app(:stall_timeout_ms, @default_poll_stall_timeout_ms)
        ),
      # Quarantine fresh autonomous dispatch after restart (see the State field
      # comment). Opt wins over app config so tests can exercise the
      # quarantine per-poller; the default lives in @default_boot_quarantine.
      boot_quarantine:
        Keyword.get(
          opts,
          :boot_quarantine,
          Shuttle.Env.app(:boot_quarantine, @default_boot_quarantine)
        ),
      # Where this daemon records its OWN liveness, and how often — the evidence
      # the next boot reads to tell a healthy previous run from a crash loop.
      # Nothing to do with `heartbeat_interval_ms` above, which is
      # WorkerWatcher's per-worker backend probe; `Shuttle.DaemonHeartbeat` owns
      # this cadence. Both opts are test injection points.
      daemon_heartbeat_file:
        Keyword.get(opts, :daemon_heartbeat_file, DaemonHeartbeat.default_path()),
      daemon_heartbeat_interval_ms:
        Keyword.get(
          opts,
          :daemon_heartbeat_interval_ms,
          DaemonHeartbeat.default_write_interval_ms()
        ),
      daemon_booted_at: System.system_time(:millisecond),
      daemon_incarnation: Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
    }
  end

  defp boot_ring(state, previous), do: Shuttle.Poller.Boot.boot_ring(state, previous)
  defp record_boot(state), do: Shuttle.Poller.Boot.record_boot(state)

  defp judge_previous_incarnation(state, previous, recorded),
    do: Shuttle.Poller.Boot.judge_previous_incarnation(state, previous, recorded)

  @doc false
  defdelegate apply_boot_verdict(state), to: Shuttle.Poller.Boot

  defp write_daemon_heartbeat(state), do: Shuttle.Poller.Boot.write_daemon_heartbeat(state)
  defp record_daemon_heartbeat(state), do: Shuttle.Poller.Boot.record_daemon_heartbeat(state)

  @impl true
  def terminate(_reason, %State{} = state) do
    stop_poll_task(state.poll_task_pid)
    if state.change_task, do: Task.shutdown(state.change_task, :brutal_kill)
    if state.change_timer, do: Process.cancel_timer(state.change_timer)
    :ok
  end

  @impl true
  def handle_call(_request, _from, %State{boot_hold: hold} = state) when not is_nil(hold),
    do: {:reply, {:error, {:boot_hold, hold}}, state}

  def handle_call(request, from, state) do
    case operation(request, state) do
      nil ->
        transition_call(request, from, state)

      opts ->
        {:noreply,
         start_operation(state, request, &transition_call(request, nil, &1), [from: from] ++ opts)}
    end
    |> publish_after_transition(request)
    |> send_answers()
  end

  @impl true
  def handle_cast({:document_changed, _id}, %State{boot_hold: hold} = state)
      when not is_nil(hold), do: {:noreply, state}

  def handle_cast({:document_changed, id}, state) do
    state =
      if state.document_cache_ready,
        do: refresh_document_entry(state, id),
        else: announce_document(state, id)

    {:noreply, state} |> publish_after_transition({:refresh_document, id})
  end

  @impl true
  def handle_info(_message, %State{boot_hold: hold} = state) when not is_nil(hold),
    do: {:noreply, state}

  def handle_info(message, state) do
    with :unknown <- Operations.handle(message, state),
         nil <- operation(message, state) do
      transition_info(message, state)
    else
      {:ok, state} ->
        {:noreply, state}

      opts ->
        {:noreply,
         start_operation(
           state,
           message,
           &transition_info(message, &1),
           [background: true] ++ opts
         )}
    end
    |> publish_after_transition(message)
    |> send_answers()
  end

  # What a request or message holds when it runs beside the Poller
  # (`Shuttle.Poller.Operations`), or nil for one the Poller handles itself.
  # The transition of the same message does the work, on the operation's copy.
  defp operation({:dispatch, id, opts}, state) do
    keys = operation_keys(state, id, conversation_keys(state, id, opts[:resume_session]))
    [keys: keys, launch: true]
  end

  defp operation({:claim_session, id, session, opts}, state) do
    keys = [:identity, session | conversation_keys(state, id, opts[:session_uuid])]
    [keys: operation_keys(state, id, keys)]
  end

  defp operation({:kill_session, id}, state), do: [keys: operation_keys(state, id)]

  defp operation({:kill_terminal, name}, state) do
    case Enum.find(state.running, fn {_key, meta} -> meta.session == name end) do
      {key, meta} -> [keys: [name | worker_names(key, meta)]]
      nil -> [keys: [name, Shuttle.ULID.from_tmux(name)]]
    end
  end

  # A repeat of a capture under way waits for it, and answers its launch.
  defp operation({:capture, _, opts}, _state) do
    id = opts[:message_id]
    [keys: if(is_binary(id), do: [{:capture, id}], else: [])]
  end

  # An admission is a read of memory once the fiber is known.
  defp operation({:admit_inbox_launch, id}, state) do
    known? = running_key(state, id) != nil or is_map_key(state.uid_slug_index, id)
    [keys: operation_keys(state, id), inline: known?]
  end

  defp operation({:lifecycle_transition, _, %{fiber_id: slug, uid: uid}, _}, state),
    do: [keys: [slug, uid | known_names(state, uid || slug)]]

  defp operation({:lifecycle_transition, _, id, _}, state),
    do: [keys: operation_keys(state, id)]

  defp operation({:migrate, _, _, _}, _state), do: [keys: [], inline: true, exclusive: true]
  defp operation(:sync, _state), do: [keys: [], inline: true, barrier: true]

  defp operation({:captured_session, id, _, _, _}, state),
    do: [keys: operation_keys(state, id, [:identity])]

  defp operation({kind, id, _, _}, state)
       when kind in [:fallback_started, :identity_capture_failed],
       do: [keys: operation_keys(state, id)]

  defp operation({kind, id, _}, state) when kind in [:retry_identity, :retry_prepared_dispatch],
    do: [keys: operation_keys(state, id)]

  defp operation({:worker_exited, id, _, _, _}, state), do: [keys: operation_keys(state, id)]
  defp operation(_message, _state), do: nil

  defp start_operation(state, message, act, opts) do
    run = fn copy ->
      case act.(copy) do
        {:reply, reply, next} -> {reply, next}
        {:noreply, next} -> {nil, next}
      end
    end

    Operations.enqueue(state, [label: operation_label(message), run: run] ++ opts)
  end

  defp operation_label(message) when is_tuple(message) do
    kind = elem(message, 0)
    if is_binary(elem(message, 1)), do: "#{kind} #{elem(message, 1)}", else: "#{kind}"
  end

  defp operation_label(message), do: to_string(message)

  # Every name a fiber goes by, so that two acts on it share one however each
  # was addressed.
  defp operation_keys(state, id, more \\ []) do
    case known_names(state, id) do
      [] -> {:resolve, id, more}
      names -> [id | names ++ more]
    end
  end

  defp known_names(state, id) do
    tracked = running_key(state, id)
    cached = cached_fiber(state, id)

    if(tracked, do: worker_names(tracked, state.running[tracked]), else: []) ++
      if(cached, do: [cached["id"], cached["uid"], cached["slug"]], else: []) ++
      Enum.filter([state.uid_slug_index[id]], & &1)
  end

  defp worker_names(key, meta), do: [key, fiber_address(meta), metadata_uid(meta)]

  # A launch may resume its fiber's last conversation, or one it is given. No
  # claim may bind that conversation to another fiber meanwhile.
  defp conversation_keys(state, id, given) do
    last = get_in(cached_fiber(state, id) || %{}, ["shuttle", "runtime", "session_uuid"])
    for uuid <- [last, given], is_binary(uuid), uuid != "", do: {:conversation, uuid}
  end

  defp send_answers({:noreply, state}), do: {:noreply, Operations.send_answers(state)}
  defp send_answers({:reply, reply, state}), do: {:reply, reply, Operations.send_answers(state)}

  defp initialize_publication(%State{} = state), do: Publisher.initialize_publication(state)

  defp published_lookup(server, key, default),
    do: Publisher.published_lookup(server, key, default)

  defp publish_after_transition(result, message),
    do: Publisher.publish_after_transition(result, message)

  defp publication_signature(state), do: Publisher.publication_signature(state)
  defp publish_projection(%State{} = state), do: Publisher.publish_projection(state)
  defp offer_local_feed(state), do: Publisher.offer_local_feed(state)
  defp log_cold_feed_once(server, cache), do: Publisher.log_cold_feed_once(server, cache)

  defp published_worker_view(server, fiber_id),
    do: Publisher.published_worker_view(server, fiber_id)

  defp transition_info(
         {:deliver_thread_results, _, _, _} = request,
         %{delivery_task: task} = state
       )
       when is_reference(task),
       do: {:noreply, %{state | delivery_waiting: request}}

  defp transition_info({:deliver_thread_results, entries, own_host, callers}, state) do
    poller = self()
    sent = state.idle_wakes
    runner = state.runner

    deliver = fn ->
      Shuttle.Env.adopt_callers(callers)
      routing = Shuttle.Threads.deliver_results(entries, own_host)
      {counts, scheduled} = Shuttle.Threads.pending_results(entries, own_host, routing)
      send(poller, {:pending_results, counts, scheduled})
      send(poller, {:idle_wakes, Shuttle.IdleWake.run(entries, own_host, scheduled, sent)})
      send(poller, {:idle_wakes, Shuttle.QuotaResume.run(entries, own_host, sent, runner)})
    end

    {:ok, pid} = Task.Supervisor.start_child(Shuttle.TaskSupervisor, deliver)
    {:noreply, %{state | delivery_task: Process.monitor(pid), delivery_waiting: nil}}
  end

  defp transition_info({:DOWN, ref, :process, _pid, _reason}, %{delivery_task: ref} = state) do
    if state.delivery_waiting, do: send(self(), state.delivery_waiting)
    {:noreply, %{state | delivery_task: nil}}
  end

  defp transition_info(:publish_state, state) do
    state = %{state | published_timer_ref: nil} |> Publisher.sync_document_refs()

    if publication_signature(state) === state.published_signature do
      {:noreply, state}
    else
      {:noreply, publish_projection(state)}
    end
  end

  defp transition_info({:fallback_started, fiber_id, token, opts}, state) do
    worker = running_worker(state, fiber_id)
    store = Keyword.get(opts, :felt_store)

    if is_binary(store) and store != "" and worker != nil and token != nil and
         Map.get(worker, :identity_token) == token and
         not Map.get(worker, :identity_captured, false) do
      {:noreply, invalidate_fallback_identity(state, fiber_id, store)}
    else
      {:noreply, state}
    end
  end

  # Capture is retried until the worker has run unattributed for
  # `session_capture_give_up_ms` since its launch (`started_at`, which an
  # adopted worker takes from its durable dispatch boundary); then the run is
  # concluded like an exit and the reason is recorded on the card. A stop that
  # fails leaves the worker tracked, and the next retry tries again. A harness
  # whose processes show its conversation is stopped only when they show none
  # begun (`:never_began`), however long it goes unattributed.
  defp transition_info({:identity_capture_failed, fiber_id, token, reason}, state) do
    case running_worker(state, fiber_id) do
      %{identity_token: ^token, session_uuid: nil} = worker when not is_nil(token) ->
        give_up_ms = Shuttle.Env.app(:session_capture_give_up_ms, @session_capture_give_up_ms)
        cli = worker_cli(worker, cached_fiber(state, fiber_id))

        cond do
          reason == :never_began ->
            {:noreply, retry_unbegun_worker(state, fiber_id, worker, token)}

          not Shuttle.Harness.shows_conversation?(cli) and
              DateTime.diff(DateTime.utc_now(), worker.started_at, :millisecond) >= give_up_ms ->
            {:noreply, abandon_unattributed_worker(state, fiber_id, worker, token, reason)}

          true ->
            {:noreply, retry_identity_later(state, fiber_id, worker, token, reason)}
        end

      _ ->
        {:noreply, state}
    end
  end

  defp transition_info({:retry_prepared_dispatch, fiber_id, session}, state) do
    case running_worker(state, fiber_id) do
      %{session: ^session} = worker ->
        case fetch_fiber_full(fiber_id, state) do
          {:ok, fiber} ->
            key = running_key(state, fiber_id)
            worker = Map.delete(worker, :dispatch_mirror_pending)
            state = %{state | running: Map.put(state.running, key, worker)}
            {:noreply, acquire_worker_identity(state, fiber_id, fiber)}

          {:error, _} ->
            retry_prepared_dispatch(state, fiber_id, worker)
            {:noreply, state}
        end

      _ ->
        {:noreply, state}
    end
  end

  defp transition_info({:retry_identity, fiber_id, token}, state) do
    case running_worker(state, fiber_id) do
      %{identity_token: ^token, session_uuid: nil} when not is_nil(token) ->
        case fetch_fiber_full(fiber_id, state) do
          {:ok, fiber} ->
            {:noreply, acquire_worker_identity(state, fiber_id, fiber)}

          {:error, reason} ->
            send(state.self_ref, {:identity_capture_failed, fiber_id, token, inspect(reason)})
            {:noreply, state}
        end

      _ ->
        {:noreply, state}
    end
  end

  defp transition_info({:captured_session, fiber_id, token, uuid, opts}, state) do
    worker = running_worker(state, fiber_id)
    store = Keyword.get(opts, :felt_store)

    if is_binary(store) and store != "" and worker != nil and
         Map.get(worker, :identity_token) == token and token != nil and
         not Map.get(worker, :identity_captured, false) do
      # A capture initializes identity once. Succession is folded before the
      # write so a /clear observed while capture was pending is not lost.
      binding = session_bindings()
      current = Shuttle.SessionBinding.current(binding, uuid)
      key = running_key(state, fiber_id)
      exclude = other_worker_sessions(state, binding, key)

      if MapSet.member?(exclude, uuid) or MapSet.member?(exclude, current) do
        Logger.warning(
          "Refusing to bind captured session #{current} to #{fiber_id}: already owned by another running worker"
        )

        send(
          state.self_ref,
          {:identity_capture_failed, fiber_id, token,
           "captured session #{current} already owned by another running worker"}
        )

        {:noreply, state}
      else
        case Shuttle.Continuation.backfill_session_uuid(
               state.runner,
               Keyword.get(opts, :felt_store),
               fiber_id,
               current
             ) do
          :ok ->
            Dispatcher.complete_resume_fallback(Keyword.get(opts, :fallback_signal), current)

            Shuttle.SessionLedger.record(
              Keyword.merge(opts, fiber: fiber_id, session: current, kind: :dispatch)
            )

            worker =
              state.running[key]
              |> Map.put(:identity_captured, true)
              |> Map.put(:session_uuid, current)
              |> Map.delete(:identity_error)

            state = put_running(state, key, worker)

            {:noreply, refresh_worker_document(state, fiber_id)}

          {:error, reason} ->
            send(state.self_ref, {:identity_capture_failed, fiber_id, token, inspect(reason)})
            {:noreply, state}
        end
      end
    else
      {:noreply, state}
    end
  end

  defp transition_info({:tick, tick_token}, %{tick_token: tick_token} = state)
       when is_reference(tick_token) do
    state = %{
      state
      | tick_timer_ref: nil,
        tick_token: nil
    }

    :ok = schedule_poll_cycle()
    {:noreply, state}
  end

  defp transition_info({:tick, _}, state), do: {:noreply, state}

  # The daemon's own liveness tick. Deliberately its own timer rather than a
  # rider on the poll cycle: a poll can stall for minutes behind a wedged felt
  # read (the read runs in a Task, so this GenServer stays responsive), and what
  # the next boot needs to know is that THIS process was alive and serving, which
  # is exactly what handling this message proves.
  defp transition_info(:write_daemon_heartbeat, state) do
    {:noreply, write_daemon_heartbeat(state)}
  end

  # In a Task: a wedged CLI must not hold every launch and delivery behind it.
  # A Task that dies leaves the reading as it was.
  defp transition_info(:check_contract, state) do
    poller = self()
    %{contract_check: reading, runner: runner} = state

    Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
      send(poller, {:contract_checked, Shuttle.Contract.recheck(reading, runner)})
    end)

    {:noreply, schedule_contract_check(state)}
  end

  defp transition_info({:contract_checked, contract}, state) do
    next = %{state | contract_check: contract}

    # The heartbeat's `held` covers a skew: record a change in it at once.
    if contract.ok == state.contract_check.ok,
      do: {:noreply, next},
      else: {:noreply, record_daemon_heartbeat(next)}
  end

  defp transition_info(:scan_changes, %{change_task: nil, reconciliation_hold: nil} = state) do
    if state.change_timer, do: Process.cancel_timer(state.change_timer)
    inputs = Map.take(state, [:felt_stores, :runner])
    indexes = state.change_indexes
    owner = self()

    task =
      Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
        Shuttle.Poller.ChangeDiscovery.read(inputs, indexes, owner)
      end)

    {:noreply, %{state | change_task: task, change_timer: nil, change_write_ids: MapSet.new()}}
  end

  defp transition_info(:scan_changes, %{change_task: nil} = state),
    do: {:noreply, schedule_change_scan(state)}

  defp transition_info(:scan_changes, state), do: {:noreply, state}

  defp transition_info({ref, results}, %{change_task: %Task{ref: ref}} = state) do
    Process.demonitor(ref, [:flush])
    state = Enum.reduce(results, state, &apply_change_scan/2)
    complete? = Enum.all?(state.felt_stores, &Map.has_key?(state.change_indexes, &1))
    successful? = Enum.all?(results, fn {_store, result} -> match?({:ok, _}, result) end)

    changed? =
      Enum.any?(results, fn
        {_store, {:ok, %{ids: [_ | _]}}} -> true
        _ -> false
      end)

    state =
      if complete? and successful? and (changed? or not state.document_cache_ready) do
        %{
          state
          | document_cache_ready: true,
            document_cache_partial: false,
            document_cache_refreshed_at: DateTime.utc_now()
        }
      else
        state
      end

    {:noreply, schedule_change_scan(%{state | change_task: nil})}
  end

  defp transition_info(
         {:DOWN, ref, :process, _pid, reason},
         %{change_task: %Task{ref: ref}} = state
       ) do
    Logger.warning("Incremental discovery failed: #{inspect(reason)}")
    {:noreply, schedule_change_scan(%{state | change_task: nil})}
  end

  defp transition_info(:run_poll_cycle, %{reconciliation_hold: hold} = state)
       when not is_nil(hold) do
    # A reconciliation hold is stronger than boot quarantine. No discovery,
    # adoption, cron, was-running exemption or force launch runs through it.
    state = if Operations.idle?(state), do: recover_migrations(state), else: state

    if state.reconciliation_hold do
      delay = if Operations.idle?(state), do: state.poll_interval_ms, else: @busy_retry_ms
      {:noreply, schedule_tick(state, delay)}
    else
      Enum.each(state.running, fn {_, meta} -> stop_watcher(meta) end)
      state = SessionReconciliation.readopt(%{state | running: %{}})
      send(self(), :run_poll_cycle)
      {:noreply, state}
    end
  end

  defp transition_info(:run_poll_cycle, %{poll_check_in_progress: true} = state),
    do: {:noreply, state}

  defp transition_info(:run_poll_cycle, state) do
    parent = self()
    poll_token = make_ref()
    state = %{state | stall_timeout_ms: state.stall_timeout_base_ms, discovery_overrides: %{}}

    # The planning Task refreshes the store list and fixes one immutable
    # full/hot plan. The read Task performs the slow, READ-ONLY work and returns
    # plain data — never a `%State{}`, mutation, or armed timer. Both stay off
    # the GenServer thread; only `apply_poll_cycle/2` mutates Poller state.
    phase_ref = make_ref()

    case start_poll_plan_task(parent, poll_token, state) do
      {:ok, task_pid} ->
        stall_timer_ref =
          Process.send_after(
            self(),
            {:poll_stalled, poll_token, phase_ref},
            state.stall_timeout_ms
          )

        {:noreply,
         %{
           state
           | poll_check_in_progress: true,
             poll_token: poll_token,
             poll_task_pid: task_pid,
             poll_stall_timer_ref: stall_timer_ref,
             poll_stall_phase_ref: phase_ref
         }}

      {:error, reason} ->
        Logger.error("Could not start poll task: #{inspect(reason)}")
        {:noreply, schedule_tick(state, state.poll_interval_ms)}
    end
  end

  defp transition_info(
         {:poll_plan, poll_token, result},
         %{poll_check_in_progress: true, poll_token: poll_token} = state
       ) do
    case result do
      {:ok, %{stores: stores, discovery_plan: discovery_plan}} ->
        if stores != state.felt_stores do
          Logger.info(
            "felt_stores updated from env/config: #{inspect(state.felt_stores)} → #{inspect(stores)}"
          )
        end

        read_state = %{state | felt_stores: stores}
        stall_timeout_ms = poll_stall_timeout(read_state, discovery_plan)
        read_state = %{read_state | stall_timeout_ms: stall_timeout_ms}
        state = cancel_poll_stall_timer(state)
        phase_ref = make_ref()

        case start_poll_read_task(self(), poll_token, read_state, discovery_plan) do
          {:ok, task_pid} ->
            timer_ref =
              Process.send_after(
                self(),
                {:poll_stalled, poll_token, phase_ref},
                stall_timeout_ms
              )

            {:noreply,
             %{
               state
               | poll_task_pid: task_pid,
                 stall_timeout_ms: stall_timeout_ms,
                 poll_stall_timer_ref: timer_ref,
                 poll_stall_phase_ref: phase_ref
             }}

          {:error, reason} ->
            Logger.error("Could not start poll task: #{inspect(reason)}")

            state =
              state
              |> Map.put(:poll_check_in_progress, false)
              |> Map.put(:poll_token, nil)
              |> Map.put(:poll_task_pid, nil)
              |> schedule_tick(state.poll_interval_ms)

            {:noreply, state}
        end

      {:error, reason} ->
        Logger.error("Could not prepare poll cycle: #{inspect(reason)}")

        state =
          state
          |> cancel_poll_stall_timer()
          |> Map.put(:poll_check_in_progress, false)
          |> Map.put(:poll_token, nil)
          |> Map.put(:poll_task_pid, nil)
          |> schedule_tick(state.poll_interval_ms)

        {:noreply, state}
    end
  end

  # The poll Task finished its reads. Apply the world it observed to the
  # GenServer's CURRENT state — anything that changed during the Task (a sync
  # :dispatch, a claim, a :worker_exited) is already reflected
  # and is simply respected by the re-validating apply, never clobbered by a
  # stale snapshot.
  defp transition_info(
         {:poll_world, poll_token, result},
         %{poll_check_in_progress: true, poll_token: poll_token} = state
       ) do
    {applied, procs} =
      case result do
        {:ok, world} ->
          state |> cancel_poll_stall_timer() |> apply_poll_cycle(world)

        {:error, reason} ->
          Logger.error("Poll cycle failed: #{reason}")
          {cancel_poll_stall_timer(state), nil}
      end

    state =
      applied
      |> Map.put(:poll_check_in_progress, false)
      |> Map.put(:poll_token, nil)
      |> Map.put(:poll_task_pid, nil)
      |> persist_session_bindings(procs)
      |> note_start_stalls()
      |> offer_local_feed()
      |> Map.update!(:poll_cycles, &(&1 + 1))
      |> Map.put(:poll_again, false)
      |> schedule_tick(if state.poll_again, do: 0, else: state.poll_interval_ms)

    {:noreply, state}
  end

  # A slow read never owns the poller's clock. Reap its supervised,
  # unlinked task first, then advance with a fresh cycle token. The phase
  # reference keeps an already-queued timeout from an earlier phase inert.
  defp transition_info(
         {:poll_stalled, poll_token, phase_ref},
         %{
           poll_check_in_progress: true,
           poll_token: poll_token,
           poll_stall_phase_ref: phase_ref
         } = state
       ) do
    Logger.error("Poll cycle stalled after #{state.stall_timeout_ms}ms; advancing poller")

    state =
      state
      |> stop_poll_task()
      |> Map.put(:poll_check_in_progress, false)
      |> Map.put(:poll_token, nil)
      |> Map.put(:poll_stall_timer_ref, nil)
      |> Map.put(:poll_stall_phase_ref, nil)
      |> Map.update!(:poll_stalls, &(&1 + 1))
      |> Map.put(:last_poll_stalled_at, DateTime.utc_now())
      |> schedule_tick(state.poll_interval_ms)

    {:noreply, state}
  end

  # Replies from an abandoned cycle (including a timer or task message racing
  # the next cycle) are inert. Matching the token is the single-flight fence;
  # without it, a late world could overwrite current state and re-arm the tick.
  defp transition_info({:poll_plan, _poll_token, _result}, state), do: {:noreply, state}
  defp transition_info({:poll_world, _poll_token, _result}, state), do: {:noreply, state}
  defp transition_info({:poll_stalled, _poll_token, _phase_ref}, state), do: {:noreply, state}
  defp transition_info({:poll_stalled, _poll_token}, state), do: {:noreply, state}

  defp transition_info({:worker_exited, _, _, _, _}, %{reconciliation_hold: hold} = state)
       when not is_nil(hold), do: {:noreply, state}

  defp transition_info({:worker_exited, fiber_id, watcher, session, _reason}, state) do
    case running_worker(state, fiber_id) do
      %{pid: ^watcher, session: ^session} -> {:noreply, handle_worker_exit(state, fiber_id)}
      _ -> {:noreply, state}
    end
  end

  defp transition_info({:pending_results, counts, scheduled}, state),
    do: {:noreply, %{state | pending_results: counts, scheduled_messages: scheduled || %{}}}

  defp transition_info({:idle_wakes, sent}, state),
    do: {:noreply, %{state | idle_wakes: MapSet.union(state.idle_wakes, sent)}}

  defp transition_info({ref, result}, state) when is_map_key(state.pulse_jobs, ref) do
    Process.demonitor(ref, [:flush])
    {{key, at}, jobs} = Map.pop(state.pulse_jobs, ref)

    pulses =
      if pulse_delivered?(result),
        do: Shuttle.Pulse.delivered(state.pulses, key, at),
        else:
          if(pulse_rejected?(result),
            do: Shuttle.Pulse.release(state.pulses, key),
            else: state.pulses
          )

    {:noreply, persist_pulses(%{state | pulse_jobs: jobs}, pulses)}
  end

  defp transition_info({:DOWN, ref, :process, _pid, _reason}, state)
       when is_map_key(state.pulse_jobs, ref) do
    {:noreply, %{state | pulse_jobs: Map.delete(state.pulse_jobs, ref)}}
  end

  defp transition_info(msg, state) do
    Logger.debug("Poller ignored message: #{inspect(msg)}")
    {:noreply, state}
  end

  # A no-op: its reply means every earlier transition has been handled, the acts
  # they started have finished, and the reader projections are published.
  defp transition_call(:sync, _from, state), do: {:reply, :ok, state}

  defp transition_call(:cpu_memory_measurements, _from, %State{} = state) do
    measurement_started_at = System.monotonic_time(:microsecond)
    word_size_bytes = :erlang.system_info(:wordsize)
    state_words = :erts_debug.flat_size(state)
    parent = self()
    poll_token = make_ref()
    stores = state.felt_stores
    plan = Discovery.plan(state, stores, System.system_time(:millisecond))

    plan_fun = poll_plan_task_fun(state, parent, poll_token)
    {:env, plan_environment} = :erlang.fun_info(plan_fun, :env)
    plan_environment_words = :erts_debug.flat_size(plan_environment)
    plan_inputs = captured_poll_inputs!(plan_environment)
    plan_input_keys = plan_inputs |> Map.keys() |> Enum.sort()
    plan_input_fields = poll_input_field_measurements(plan_inputs, word_size_bytes)

    read_fun =
      poll_read_task_fun(state, parent, poll_token, plan)

    {:env, read_environment} = :erlang.fun_info(read_fun, :env)
    read_environment_words = :erts_debug.flat_size(read_environment)
    read_inputs = captured_poll_inputs!(read_environment)
    read_input_keys = read_inputs |> Map.keys() |> Enum.sort()
    read_input_fields = poll_input_field_measurements(read_inputs, word_size_bytes)
    measurement_microseconds = System.monotonic_time(:microsecond) - measurement_started_at

    measurements = %{
      available: true,
      measurement_microseconds: measurement_microseconds,
      word_size_bytes: word_size_bytes,
      state: %{words: state_words, bytes: state_words * word_size_bytes},
      semantics:
        "flat_size estimates flattened message and spawn term copy size; input_fields measure each input-map value separately and exclude map/environment overhead and other captured terms; ref-counted off-heap binary payloads stay shared and are excluded, this is not RSS",
      poll_plan_task_environment: %{
        input_keys: plan_input_keys,
        input_fields: plan_input_fields,
        words: plan_environment_words,
        bytes: plan_environment_words * word_size_bytes
      },
      poll_read_task_environment: %{
        input_keys: read_input_keys,
        input_fields: read_input_fields,
        words: read_environment_words,
        bytes: read_environment_words * word_size_bytes
      }
    }

    {:reply, measurements, state}
  end

  defp transition_call({:refresh_created_document, store, uid}, _from, state) do
    if store in state.felt_stores do
      state =
        if state.document_cache_ready,
          do: refresh_document_entry(state, uid, [store]),
          else: announce_document(state, uid, [store])

      {:reply, :ok, state}
    else
      {:reply, :ok, state}
    end
  end

  # An operation's change to the pulses, which this process alone keeps.
  defp transition_call({:save_pulses, changed, gone}, _from, state) do
    pulses = state.pulses |> Map.drop(gone) |> Map.merge(changed)
    state = persist_pulses(state, pulses)
    {:reply, if(state.pulses == pulses, do: :ok, else: :error), state}
  end

  defp transition_call({:refresh_document, fiber_id}, _from, state) do
    # A cold cache means no poll has populated it yet, so there is nothing to
    # patch; the document is still announced, because a boot-seeded store's
    # first polls are hot. Once warm, re-read this one fiber.
    if state.document_cache_ready do
      {:reply, :ok, refresh_document_entry(state, fiber_id)}
    else
      {:reply, :ok, announce_document(state, fiber_id)}
    end
  end

  defp transition_call({:migrate, _, _, _}, _from, %{reconciliation_hold: hold} = state)
       when not is_nil(hold),
       do: {:reply, {:error, :reconciliation_required}, state}

  defp transition_call({:migrate, from_id, to_id, opts}, _from, state) do
    case Shuttle.Migration.prepare(state, from_id, to_id, opts) do
      {:retry, reply} ->
        {:reply, {:ok, reply}, state}

      {:error, _} = error ->
        {:reply, error, state}

      {:ok, plan} ->
        # A task can have read one document before and the other after the
        # transition. Its token, even if already queued, must never be applied.
        state =
          state
          |> stop_poll_task()
          |> cancel_poll_stall_timer()
          |> Map.put(:poll_check_in_progress, false)
          |> Map.put(:poll_token, nil)

        {result, state} = migrate_worker(state, plan)
        {:reply, result, schedule_tick(state, state.poll_interval_ms)}
    end
  end

  defp transition_call({:claim_session, _, _, _}, _from, %{reconciliation_hold: hold} = state)
       when not is_nil(hold),
       do: {:reply, {:error, :reconciliation_required}, state}

  defp transition_call({:claim_session, fiber_id, tmux_session, opts}, _from, state) do
    {runtime_key, slug} = resolve_identity(state, fiber_id)
    uid = resolved_uid(state, slug, runtime_key)

    {state, reply} = do_claim_session(state, slug, uid, tmux_session, opts)
    {:reply, reply, state}
  end

  defp transition_call({:kill_session, fiber_id}, _from, state) do
    {reply, state} = kill_worker(state, fiber_id, running_key(state, fiber_id))
    {:reply, reply, state}
  end

  defp transition_call({:kill_terminal, name}, _from, state) do
    case Enum.find(state.running, fn {_key, meta} -> meta.session == name end) do
      {key, meta} ->
        {reply, state} = kill_worker(state, fiber_address(meta), key)
        {:reply, reply, state}

      nil ->
        reply =
          case Shuttle.Terminal.list_launched(state.runner) do
            {:ok, names} ->
              if name in names, do: stop_live_session(state, name, name), else: {:ok, :no_session}

            {:error, :unknown} ->
              {:error, "worker terminals could not be listed; #{name} was not stopped"}
          end

        {:reply, reply, state}
    end
  end

  defp transition_call({:capture, _, _}, _from, %{reconciliation_hold: hold} = state)
       when not is_nil(hold),
       do: {:reply, {:error, :reconciliation_required}, state}

  defp transition_call({:capture, yap, opts}, _from, state) do
    id = Keyword.get(opts, :message_id)

    case is_binary(id) and List.keyfind(state.captures, id, 0) do
      {^id, launched} ->
        {:reply, {:ok, Map.put(launched, :duplicate, true)}, state}

      _ ->
        result = launch_capture(yap, opts, state)
        {:reply, result, remember_capture(state, id, result)}
    end
  end

  defp transition_call({:dispatch, _, _}, _from, %{reconciliation_hold: hold} = state)
       when not is_nil(hold),
       do: {:reply, {:error, :reconciliation_required}, state}

  defp transition_call({:admit_inbox_launch, fiber_id}, _from, state) do
    {runtime_key, fiber_id} = resolve_identity(state, fiber_id)

    case inbox_admission(state, fiber_id, runtime_key) do
      {:ok, state} -> {:reply, :ok, state}
      {:error, reason, state} -> {:reply, {:error, reason}, state}
    end
  end

  defp transition_call({:dispatch, fiber_id, opts}, _from, state) do
    case fetch_request_fiber(fiber_id, state) do
      {:ok, _} -> dispatch_request(state, fiber_id, opts)
      {:error, reason} -> {:reply, {:error, reason}, state}
    end
  end

  defp transition_call({:lifecycle_transition, verb, target, args}, _from, state) do
    {store, slug, uid} =
      case target do
        %{store: store, fiber_id: slug, uid: uid} ->
          {store, slug, uid}

        # Internal runtime callers can address a tracked worker. HTTP requests
        # carry the resolved target and never re-enter interactive resolution.
        identifier when is_binary(identifier) ->
          {_key, slug} = resolve_identity(state, identifier)
          {owning_store(slug, state), slug, nil}
      end

    address = uid || slug

    result =
      LifecycleService.write(verb, address,
        runner: state.runner,
        felt_store: store,
        args: args ++ if(is_map(target), do: LifecycleService.hint_args(target), else: [])
      )

    if match?({:ok, _}, result) and verb in [:close, :rest, :pause, :reopen, :resume, :set_host] do
      Logger.info("Lifecycle #{verb} #{slug} (#{address}): args=#{inspect(args)}")
    end

    # A rest, pause, close, or outgoing set_host writes first (the document is at
    # rest, closed, standing-concluded, or owned by another host before any stop),
    # then stops the worker, so its exit cannot be read as a reason to relaunch.
    # A failed stop is reported; the document has already moved.
    releasing_host? = verb == :set_host and List.first(args) != state.own_host_id

    stops_worker? =
      verb == :rest or ((verb == :pause or verb == :close) and "--no-kill" not in args) or
        releasing_host?

    {result, state} =
      case {stops_worker?, result} do
        {true, {:ok, output}} ->
          case stop_worker(state, address) do
            {{:ok, :no_session}, state} ->
              if verb in [:rest, :close] or releasing_host?,
                do: close_rex_place(state.runner, address)

              {{:ok, output}, state}

            {{:ok, session}, state} ->
              if verb in [:rest, :close] or releasing_host?,
                do: close_rex_place(state.runner, address)

              {{:ok, output <> "  worker: stopped #{session}\n"}, state}

            {{:error, reason}, state} ->
              {{:error, reason}, state}
          end

        _ ->
          {result, state}
      end

    state =
      case result do
        {:ok, _} when state.document_cache_ready ->
          refresh_document_entry(state, slug, [store])

        _ ->
          state
      end

    {:reply, result, state}
  end

  defp transition_call({:release_boot_quarantine, expected}, from, state) do
    identity = %{
      "incarnation" => state.daemon_incarnation,
      "release_path" => Shuttle.BuildStamp.stamp().release_path
    }

    if is_nil(expected) or expected == identity do
      transition_call(:release_boot_quarantine, from, state)
    else
      {:reply, {:error, :incarnation_mismatch}, state}
    end
  end

  defp transition_call(:release_boot_quarantine, _from, %{boot_quarantine: false} = state) do
    {:reply, :ok, state}
  end

  defp transition_call(:release_boot_quarantine, _from, state) do
    Logger.info("boot quarantine released; fresh dispatch resumes on the next tick")
    state = record_daemon_heartbeat(%{state | boot_quarantine: false, parked_launches: %{}})

    # Tick now so parked fibers dispatch immediately, not a poll interval later.
    {:reply, :ok, schedule_tick(state, 0)}
  end

  defp close_rex_place(runner, address) do
    if Shuttle.Terminal.primary() == Shuttle.Terminal.Rex do
      _ = Shuttle.Terminal.RexLayout.close_place(runner, address)
    end

    :ok
  end

  # ── Snapshot ──

  @doc false
  def runtime_key_for_fiber(fiber) when is_map(fiber) do
    fiber_id = fiber_address(fiber)
    metadata_uid(fiber) || fiber_id
  end

  @doc false
  # Record `runtime_key` as "observed running under this daemon's uptime." The
  # single seam that maintains `state.was_running`; called at every insertion
  # into `state.running` (boot adoption, per-poll adoption, dispatch, claim).
  # Membership is durable — never removed on exit — so the boot-quarantine gate
  # auto-resumes in-flight work while still parking genuinely-fresh launches.
  #
  # Also drops any `parked_launches` entry for the key: a fiber that just entered
  # `running` (force-dispatch or claim, not only the poll's own re-dispatch) is
  # no longer held, so the board's `held` indicator clears the instant the worker
  # exists rather than lingering — co-rendered with the "aloft" pill — until the
  # next poll rebuilds the parked map. Same key-space (`parked_launches` is keyed
  # by `runtime_key`), so this keeps held ⟺ not-running synchronous.
  def note_running(%State{} = state, runtime_key) do
    %{
      state
      | was_running: MapSet.put(state.was_running, runtime_key),
        parked_launches: Map.delete(state.parked_launches, runtime_key)
    }
  end

  # Resolve any public identifier (a uid from the UI, a slug from the CLI) to
  # `{runtime_key, slug}`: the runtime key is what `running`/`claimed`/
  # `dispatch_failures` are keyed by (uid when the fiber has one, else slug),
  # and the slug is felt's address for I/O. Resolution order, each step cheaper
  # than a felt shell-out before it:
  #   1. the running registry (`running_key`'s scan) — a live fiber answers from
  #      its own metadata;
  #   2. the poll-refreshed `uid_slug_index` — a uid-shaped input maps to its
  #      slug with an O(1) hit (the kanban hot path), no felt walk;
  #   3. `FeltStores.resolve_fiber/2` — the cold-miss fallback only (a uid not
  #      seen since the last poll, or a slug input). Falls back to
  #      `{identifier, identifier}` — the input as-is — when felt can't resolve.
  # A note in a store that may not start work also keeps the input as-is: its
  # slug alone may be the address of a fiber in a store that may.
  # This is the single uid↔slug seam; felt stays slug-addressed throughout.
  @doc false
  def resolve_identity(%State{} = state, identifier) when is_binary(identifier) do
    case running_key(state, identifier) do
      nil ->
        case Map.get(state.uid_slug_index, identifier) do
          slug when is_binary(slug) ->
            {identifier, slug}

          _ ->
            case Shuttle.FeltStores.resolve_fiber(identifier, state.felt_stores) do
              {:ok, %{fiber_id: slug} = resolved} ->
                cond do
                  Shuttle.FeltStores.check_starts_work(%{"path" => resolved.path}) != :ok ->
                    {identifier, identifier}

                  resolved.uid in [nil, ""] ->
                    {slug, slug}

                  true ->
                    {resolved.uid, slug}
                end

              _ ->
                {identifier, identifier}
            end
        end

      runtime_key ->
        meta = Map.get(state.running, runtime_key)

        slug =
          get_in(cached_fiber(state, runtime_key) || %{}, ["slug"]) ||
            Map.get(state.uid_slug_index, runtime_key) ||
            fiber_address(meta)

        {runtime_key, slug}
    end
  end

  # Builds the boundary uid→slug resolution index from the poll's candidates.
  # Every candidate row carries both its slug `id` and intrinsic `uid`. A
  # felt-I/O resolution aid ONLY — runtime state stays keyed by uid.
  defp build_uid_slug_index(candidates) do
    Enum.reduce(candidates, %{}, fn fiber, acc ->
      case {Map.get(fiber, "uid"), Map.get(fiber, "id")} do
        {uid, slug} when is_binary(uid) and uid != "" and is_binary(slug) and slug != "" ->
          Map.put(acc, uid, slug)

        _ ->
          acc
      end
    end)
  end

  # `listed` joins the store cache. A cached id keeps its store for as long as
  # that store may start work.
  defp merge_fiber_stores(cache, listed) do
    starting =
      cache
      |> Map.values()
      |> Enum.uniq()
      |> Enum.filter(&Shuttle.FeltStores.starts_work?/1)

    Map.merge(listed, Map.filter(cache, fn {_id, store} -> store in starting end))
  end

  # Where felt reads each polled UID: its listing store and traversal id.
  defp polled_addresses(candidates, store_map) do
    for %{"uid" => uid, "id" => id} <- candidates,
        is_binary(uid) and uid != "" and is_binary(id),
        store = Map.get(store_map, id),
        is_binary(store),
        into: %{},
        do: {uid, {store, id}}
  end

  @doc false
  def fiber_address(metadata) when is_map(metadata) do
    case Map.get(metadata, :fiber_id) || Map.get(metadata, "fiber_id") ||
           Map.get(metadata, "id") || Map.get(metadata, :id) do
      fiber_id when is_binary(fiber_id) and fiber_id != "" -> fiber_id
      _ -> ""
    end
  end

  @doc false
  def running_key(%State{running: running} = state, fiber_id) when is_binary(fiber_id) do
    if Map.has_key?(running, fiber_id) do
      fiber_id
    else
      case Map.get(state.document_fiber_index, fiber_id) do
        %{"uid" => uid} when is_binary(uid) and is_map_key(running, uid) ->
          uid

        _ ->
          Enum.find_value(running, fn {key, metadata} ->
            if fiber_id in [fiber_address(metadata), metadata_uid(metadata)], do: key
          end)
      end
    end
  end

  def running_key(_, _), do: nil

  # Read the harness from the worker or its resolved agent recipe.
  @doc false
  def worker_cli(worker, fiber) do
    Map.get(worker || %{}, :context_harness) ||
      (fiber && get_in(fiber, ["shuttle", "resolved", "agent", "cli"]))
  end

  @doc false
  def worker_session_uuid(worker, fiber) do
    worker = worker || %{}

    value =
      if Map.has_key?(worker, :session_uuid),
        do: Map.get(worker, :session_uuid),
        else: fiber && get_in(fiber, ["shuttle", "runtime", "session_uuid"])

    case value do
      value when is_binary(value) and value not in ["", "unknown"] -> value
      _ -> nil
    end
  end

  @doc false
  def cached_fiber(%{document_fiber_index: index}, fiber_id), do: Map.get(index, fiber_id)

  @doc false
  def running_worker(%State{} = state, fiber_id) do
    case running_key(state, fiber_id) do
      nil -> nil
      key -> Map.get(state.running, key)
    end
  end

  @doc false
  def metadata_uid(metadata) when is_map(metadata) do
    case {Map.get(metadata, :uid), Map.get(metadata, "uid")} do
      {uid, _} when is_binary(uid) and uid != "" -> uid
      {_, uid} when is_binary(uid) and uid != "" -> uid
      _ -> nil
    end
  end

  def metadata_uid(_), do: nil

  # ── Dispatch ──

  # READ-ONLY poll work, run inside the poll Task. Walks felt stores (local +
  # remote over SSH) to discover candidate fibers; returns plain data. It never
  # mutates state, runs an effect, or arms a timer — so there is nothing to
  # merge back when it completes (`apply_poll_cycle/2` does the mutating work on
  # the live GenServer). The rescue/catch turns a felt/SSH explosion into a
  # logged `{:error, _}` rather than a crash that would take the linked poller
  # down with the Task.
  defp poll_reads(state, discovery_plan) do
    {candidates, store_map, store_listings, full_ids, discovery} =
      Discovery.discover(state, discovery_plan)

    # The poll-cycle document cache lives in `Shuttle.Poller.DocumentCache`; the
    # cache itself stays on `State`. Entries are built directly from the candidate
    # rows the poll already discovered — one `shuttle ls` per store, no per-miss
    # `felt show` and no filesystem stat.
    {refresh_us, {document_cache, document_cache_stats}} =
      :timer.tc(fn -> Shuttle.Poller.DocumentCache.refresh(state, candidates, store_map) end)

    {:ok,
     %{
       felt_stores: state.felt_stores,
       candidates: candidates,
       store_map: store_map,
       store_listings: store_listings,
       full_ids: full_ids,
       discovery: discovery,
       document_cache: document_cache,
       document_cache_stats: document_cache_stats,
       document_cache_refresh_ms: div(refresh_us, 1000),
       task_reads: read_worker_tasks(state)
     }}
  rescue
    error ->
      {:error, Exception.format(:error, error, __STACKTRACE__)}
  catch
    kind, reason ->
      {:error, Exception.format(kind, reason, __STACKTRACE__)}
  end

  # Apply an observed `world` (from `poll_reads/1`) to the GenServer's CURRENT
  # state. This is the only place the poll cycle reconciles and dispatches, and
  # it runs on the live GenServer process — so anything that changed during the
  # Task's read is reflected in `state` and respected here, never overwritten
  # from a stale snapshot. Reconcile runs against the current `running`, not
  # the Task's snapshot.
  defp apply_poll_cycle(
         %State{} = state,
         %{
           felt_stores: felt_stores,
           candidates: candidates,
           store_map: new_store_map,
           store_listings: store_listings,
           full_ids: full_ids,
           discovery: discovery,
           document_cache: document_cache,
           document_cache_stats: document_cache_stats,
           document_cache_refresh_ms: document_cache_refresh_ms
         } = world
       ) do
    {candidates, new_store_map, store_listings, full_ids, document_cache} =
      overlay_discovery(
        state,
        candidates,
        new_store_map,
        store_listings,
        full_ids,
        document_cache
      )

    Discovery.log_mode_changes(state.discovery, discovery)
    log_document_cache_refresh(state, document_cache_stats, document_cache_refresh_ms)

    # The Task built `document_cache` from a PRE-mutation snapshot. A
    # `{:refresh_document, …}` patch that landed on the live cache mid-poll must
    # NOT be reverted by installing the Task build wholesale: merge per key,
    # preferring the live entry when its `modified_at` is strictly newer. Only
    # keys the Task build carries survive — a fiber the Task evicted (deleted /
    # uninstalled) is not resurrected.
    document_cache = Shuttle.Poller.DocumentCache.merge(state.document_cache, document_cache)

    # A partial tick — at least one store's listing FAILED (its rows came from
    # `last_known_listings`) — reports `cache.state == "partial"` and does NOT
    # advance `refreshed_at`, so staleness stays honest for the failed store.
    listings_ok? = map_size(store_listings) == length(felt_stores)

    refreshed_at =
      if listings_ok?, do: DateTime.utc_now(), else: state.document_cache_refreshed_at

    # One tmux + process scan per cycle, shared by orphan adoption, the
    # dead-standing-role pass below, and session-binding PID reconciliation.
    {sessions, procs} = Shuttle.Terminal.list_workers_with_procs(state.runner)

    previous_state = state

    state = %{
      state
      | felt_stores: felt_stores,
        last_known_listings:
          state.last_known_listings |> Map.merge(store_listings) |> Map.take(felt_stores),
        last_full_ids:
          state.last_full_ids |> Map.merge(full_ids) |> Map.take(felt_stores),
        announced_ids:
          state.announced_ids
          |> Discovery.retire_announced_ids(full_ids, discovery)
          |> Map.take(felt_stores),
        discovery: discovery
    }

    log_unreadable(previous_state, state)
    # Rows a listing gave this cycle; a failed store's are last known.
    listed = Enum.filter(candidates, &is_map_key(store_listings, new_store_map[&1["id"]]))
    state = reconcile(state, sessions, listings_ok?, listed, document_cache)

    standing_roles = StandingRoles.standing_roles_from_candidates(candidates)
    Shuttle.FiberAddresses.put_polled(polled_addresses(candidates, new_store_map))

    state = install_document_cache(state, document_cache)

    state = %{
      state
      | fiber_store_cache: merge_fiber_stores(state.fiber_store_cache, new_store_map),
        notes_only_rows: Discovery.notes_only(state.last_known_listings, felt_stores),
        # Rebuilt (not merged) each poll from the merged cache + candidates so
        # a rename or mid-poll move never leaves a stale uid→slug entry.
        uid_slug_index:
          Map.merge(build_uid_slug_index(candidates), build_cache_uid_slug_index(document_cache)),
        document_cache_stats: document_cache_stats,
        document_cache_ready: true,
        document_cache_refreshed_at: refreshed_at,
        document_cache_last_refresh_ms: document_cache_refresh_ms,
        document_cache_partial: not listings_ok?,
        task_reads: Map.get(world, :task_reads, state.task_reads),
        standing_roles: standing_roles,
        dispatch_failures: evict_stale_by_candidates(state.dispatch_failures, candidates),
        resume_loop: evict_stale_by_candidates(state.resume_loop, candidates)
    }

    state = reconcile_pulses(state, candidates)
    state = deliver_thread_results(state)

    # Downtime recovery: a standing constitution whose tmux session is gone but
    # whose run is unconcluded never fired `handle_worker_exit` (the daemon was
    # down across the exit). Conclude such runs at their dispatch instant; the
    # role stays armed. Oneshots need no analog: a status:active oneshot with no
    # live session is simply eligible again on the next tick — retries
    # collapsed into the poll loop.
    state = StandingRoles.reconcile_dead_standing_roles(state, candidates, sessions)

    # A live worker serves the occurrences that fall due while it runs, unless
    # it is an ad-hoc or inbox run left idle with no ask open: that run is
    # concluded and stopped here, so the dispatch below starts the scheduled one.
    state = StandingRoles.conclude_idle_unscheduled_runs(state, candidates)

    # Parking is dispatch-authority bookkeeping, not capacity accounting: while
    # quarantined, the parked map is rebuilt from the current dispatchable set
    # on EVERY cycle (a closed fiber drops out, a newly-active one appears)
    # even when the slots are full — only actual dispatching is slot-gated.
    # The eligibility sweep runs only when its result is consumed: to park
    # (quarantine) or to dispatch (free slots).
    {dispatchable, state} =
      cond do
        state.boot_quarantine or not state.contract_check.ok ->
          # Splits the dispatchable set by `was_running`: in-flight work this
          # daemon observed running (adopted at boot / dispatched since)
          # re-dispatches through the reduce below, while genuinely-fresh
          # launches are parked. A just-restarted daemon grants NO fresh
          # autonomous dispatch until a human releases the hold, but never
          # strands work that was demonstrably alive moments ago. A CLI/daemon
          # contract skew rides the SAME gate: every shelled write is
          # suspect, so fresh launches are held the same way, but read-only
          # polling and already-observed resumes stay alive. Unlike boot
          # quarantine, skew has no release endpoint: it clears when the
          # periodic contract check matches again.
          candidates
          |> filter_eligible(state)
          |> sort_candidates()
          |> park_autonomous_launches(state)

        available_slots(state) > 0 ->
          {candidates |> filter_eligible(state) |> sort_candidates(),
           %{state | parked_launches: %{}}}

        true ->
          # Slots full, no quarantine: nothing to park, nothing to dispatch. What
          # waited for a slot still does: a launch under way may give one back.
          {state.unlaunched, %{state | parked_launches: %{}}}
      end

    # Two fibers sharing a project_dir both survive the eligibility sweep (it is
    # pure — it never looks at the filesystem), so the project_dir check runs
    # inside `do_dispatch_fiber/3`, once per fiber actually being dispatched.
    # Both may take the same checkout: workers sharing a project_dir is
    # allowed, and shuttle has no opinion about it.
    state =
      %{state | unlaunched: dispatchable}
      |> launch_next()
      |> deliver_pulses(candidates)

    {state, procs}
  end

  @doc false
  # Start what the last cycle chose, in its order, while there are slots. Called
  # again when a launch ends with no worker, so that its slot goes to the next.
  def launch_next(%State{unlaunched: [row | later]} = state) do
    if available_slots(state) > 0 do
      %{state | unlaunched: later}
      |> start_chosen(launch_names(state, row), "launch", &launch_chosen(&1, row),
        launch: true,
        crashed: &(&1 |> record_dispatch_failure(row, :launch_crashed) |> launch_next())
      )
      |> launch_next()
    else
      state
    end
  end

  def launch_next(state), do: state

  # The listing chose this fiber a moment ago; its document says whether it
  # still should start.
  defp launch_chosen(state, row) do
    fiber =
      case fetch_fiber_full(runtime_key_for_fiber(row), state) do
        {:ok, fiber} -> fiber
        {:error, _} -> row
      end

    state =
      if available_slots(state) > 0 and released?(fiber, state),
        do: dispatch_pulse_or_work(state, fiber),
        else: state

    {unless(is_map_key(state.running, runtime_key_for_fiber(row)), do: :slot_unused), state}
  end

  # A contract skew may have begun since the poll chose it.
  defp released?(fiber, state) do
    eligible = filter_eligible([fiber], state)

    if state.boot_quarantine or not state.contract_check.ok,
      do: match?({[_], _}, park_autonomous_launches(eligible, state)),
      else: eligible != []
  end

  @doc false
  def fiber_names(fiber), do: [runtime_key_for_fiber(fiber), fiber["id"], fiber["uid"]]

  @doc false
  # A launch also holds the conversation it may resume.
  def launch_names(state, fiber),
    do: fiber_names(fiber) ++ conversation_keys(state, fiber["id"], nil)

  # A due pulse tick, like a due standing occurrence, is a schedule the human
  # installed: the boot quarantine does not hold it. A contract skew or a
  # reconciliation hold does.
  @doc false
  defdelegate pulse_rows(state), to: Pulse

  @doc false
  defdelegate idle_since(state, fiber), to: Pulse

  defp persist_pulses(state, pulses), do: Pulse.persist_pulses(state, pulses)
  defp reconcile_pulses(state, candidates), do: Pulse.reconcile_pulses(state, candidates)
  defp dispatch_pulse_or_work(state, fiber), do: Pulse.dispatch_pulse_or_work(state, fiber)
  defp deliver_pulses(state, candidates), do: Pulse.deliver_pulses(state, candidates)

  defp orchestrator_idle_state(worker, fiber, tasks, now_ms),
    do: Pulse.orchestrator_idle_state(worker, fiber, tasks, now_ms)

  defp turn_state(uuid, cli, tasks), do: Pulse.turn_state(uuid, cli, tasks)
  defp pulse_delivered?(result), do: Pulse.pulse_delivered?(result)
  defp pulse_rejected?(result), do: Pulse.pulse_rejected?(result)

  # ── Orphan Resurrection ──

  # Drops dispatch_failures / resume_loop entries for fibers shuttle no longer
  # intends to dispatch — verdicts, non-standing closes, shuttle
  # block removed, or absent from the felt store entirely. Without this, the
  # `blocked` snapshot would carry stale entries the user has no remaining
  # handle on, and a config fix or pause would not clear a paused resume loop
  # without waiting out the cooldown. Active fibers with persistent failures
  # keep their entry across cycles so the kanban can show the failure count.
  #
  # Entries are keyed by runtime key and kept only under the candidate's
  # CURRENT key, so an entry recorded under a fiber's slug is dropped once the
  # fiber gains a uid (a `:uid_missing` refusal cleared by `felt backfill-ids`).
  defp evict_stale_by_candidates(map, candidates) do
    by_key = Map.new(candidates, &{runtime_key_for_fiber(&1), &1})

    Map.filter(map, fn {key, _entry} ->
      case Map.get(by_key, key) do
        nil ->
          false

        fiber ->
          Map.get(fiber, "status") in ["open", "active"]
      end
    end)
  end

  defp poll_stall_timeout(state, discovery_plan) do
    cmd_timeout_ms = Shuttle.Env.app(:cmd_timeout_ms, 60_000)

    planned_ms =
      Enum.reduce(state.felt_stores, 0, fn store, total ->
        case Map.fetch!(discovery_plan, store) do
          :full -> total + cmd_timeout_ms
          :full_slow -> total + state.full_scan_timeout_ms
          :hot -> total + cmd_timeout_ms
        end
      end)

    max(state.stall_timeout_base_ms, planned_ms + @poll_stall_margin_ms)
  end

  defp announce_id(%State{} = state, store, id) when is_binary(store) and is_binary(id) do
    if store in state.felt_stores do
      now = System.system_time(:millisecond)
      ids = state.announced_ids |> Map.get(store, %{}) |> Map.put(id, now)
      %{state | announced_ids: Map.put(state.announced_ids, store, ids)}
    else
      state
    end
  end

  defp announce_id(state, _store, _id), do: state

  defp announce_document(%State{} = state, fiber_id, stores \\ nil) do
    case Shuttle.FiberDocuments.get_shuttle(fiber_id, felt_stores: stores || state.felt_stores) do
      {:ok, %{fibers: [entry | _]}} ->
        announce_id(state, Map.get(entry, :felt_store), get_in(entry, [:fiber, "slug"]))

      _ ->
        state
    end
  end

  # The owner-feed's filter+sort, memoized against `document_cache`'s identity.
  # A cache hit (`document_cache` unchanged since the last call) is a plain
  # equality check against the stored term — cheap, and BEAM short-circuits it
  # on pointer equality before ever attempting a structural comparison, so an
  # unchanged multi-hundred-entry cache costs this check nothing close to
  # re-deriving it. A miss (poll cycle landed, `refresh_document/2` patched one
  # fiber, or anything else replaced `document_cache`) recomputes once and
  # re-memoizes — there is no separate derived field for a mutation path to
  # forget to update.
  @doc false
  def owner_feed_base(%State{owner_feed_cache: {cache, base}, document_cache: cache} = state) do
    {base, state}
  end

  def owner_feed_base(%State{document_cache: document_cache, own_host_id: own_host_id} = state) do
    base =
      document_cache
      |> Map.values()
      |> Enum.map(& &1.entry)
      |> Shuttle.Threads.put_orchestrators()
      |> Enum.filter(&Shuttle.FiberDocuments.owned_kanban_fiber?(&1.fiber, own_host_id))
      |> Enum.sort_by(&get_in(&1, [:fiber, "id"]))

    {base, %{state | owner_feed_cache: {document_cache, base}}}
  end

  # The owner-feed envelope's `cache` metadata block: the freshness signal a
  # viewer renders instead of a binary up/down. `state` is "cold" until the
  # first poll warms the cache, then "fresh" — or "partial" when this tick built
  # the cache with at least one store served from last-known rows (a listing
  # failure). `refreshed_at` reflects the last ALL-stores-fresh tick. The
  # snapshot's `document_cache` block carries the same fields.
  @doc false
  def document_cache_meta(%State{} = state) do
    %{
      state: document_cache_state(state),
      refreshed_at: iso8601_or_nil(state.document_cache_refreshed_at),
      entries: map_size(state.document_cache),
      last_refresh_ms: state.document_cache_last_refresh_ms
    }
  end

  defp document_cache_state(%State{document_cache_ready: false}), do: "cold"
  defp document_cache_state(%State{document_cache_partial: true}), do: "partial"
  defp document_cache_state(_state), do: "fresh"

  defp iso8601_or_nil(%DateTime{} = dt), do: DateTime.to_iso8601(dt)
  defp iso8601_or_nil(_), do: nil

  @doc false
  def install_document_cache(%State{document_cache: same, document_cache_ref: ref} = state, same)
      when is_reference(ref),
      do: state

  def install_document_cache(%State{} = state, document_cache) do
    {document_fiber_index, collisions} =
      Shuttle.Poller.DocumentCache.index_with_collisions(document_cache)

    {document_slug_collisions, newly_observed} =
      Shuttle.Poller.DocumentCache.collision_transition(
        state.document_slug_collisions,
        collisions
      )

    Enum.each(newly_observed, fn {slug, candidates} ->
      ids = Enum.map(candidates, fn {id, _uid, _key} -> id end)
      winner = Map.get(document_fiber_index, slug)

      Logger.warning(
        "document slug collision #{inspect(slug)} among fiber ids #{inspect(ids)}; " <>
          "resolves to fiber id #{inspect(Map.get(winner, "id"))}"
      )
    end)

    %{
      state
      | document_cache: document_cache,
        document_fiber_index: document_fiber_index,
        document_cache_ref: make_ref(),
        document_index_ref: make_ref(),
        document_slug_collisions: document_slug_collisions
    }
    |> sync_running_addresses(document_cache)
  end

  defp build_cache_uid_slug_index(document_cache) do
    Enum.reduce(document_cache, %{}, fn {_key, %{entry: %{fiber: fiber}}}, acc ->
      uid = Map.get(fiber, "uid")
      slug = Map.get(fiber, "slug") || Map.get(fiber, "id")

      if is_binary(uid) and uid != "" and is_binary(slug) and slug != "",
        do: Map.put(acc, uid, slug),
        else: acc
    end)
  end

  # Stamp serve-time tmux liveness onto each owned feed row. The owner is the
  # only daemon that knows its own running workers (`state.running`), so it
  # carries that truth on the same `/api/v1/fibers` rows a viewer already reads
  # — closing the cross-host read plane: a remote viewer renders `▸ aloft` for
  # this fiber exactly when we run a live worker for it.
  #
  # This is COMPUTED at serve time from the in-memory watcher registry, never
  # persisted to the document (the no-daemon-state-on-the-fiber invariant holds:
  # `:runtime` is a wire field on the served envelope row, not frontmatter). The
  # join keys by `uid` (rename-safe) — `state.running` is keyed by the fiber's
  # runtime_key (uid when present), and we also index by the meta's address so a
  # uid-less fiber still matches. A row with no live worker carries no `:runtime`.
  # An owned row's `pending_results`, present only while something waits for
  # its next worker and none is live, a number on the wire the board draws
  # muted; and its `scheduled_messages`, the pending entries with a delivery
  # time, present while there are any. Every other row is served exactly as
  # cached.
  defp stamp_pending_results(entries, %State{
         pending_results: pending,
         scheduled_messages: scheduled
       })
       when map_size(pending) == 0 and map_size(scheduled) == 0,
       do: entries

  defp stamp_pending_results(entries, %State{
         pending_results: pending,
         running: running,
         scheduled_messages: scheduled
       }) do
    Enum.map(entries, fn entry ->
      key = entry.fiber["uid"] || entry.fiber["id"]
      live? = Map.has_key?(running, key) or Map.has_key?(running, entry.fiber["slug"])

      entry =
        case Map.get(scheduled, key, []) do
          [] -> entry
          entries -> Map.put(entry, :scheduled_messages, entries)
        end

      case Shuttle.Threads.waiting(pending_entry(entry, pending), live?) do
        0 -> entry
        n -> Map.put(entry, :pending_results, n)
      end
    end)
  end

  @doc false
  def pending_entry(entry, pending),
    do:
      Map.put(
        entry,
        :pending_results,
        Map.get(pending, entry.fiber["uid"] || entry.fiber["id"], 0)
      )

  @doc false
  def stamp_runtime(entries, running) when map_size(running) == 0, do: entries

  def stamp_runtime(entries, running) do
    # `activity` is the `session => %{last_event_at, phase, since}` map derived
    # from this host's events.jsonl: each tracked session's phase category
    # ("attention" / "waiting" / "working"), when it entered it, and its latest
    # event.
    # Only running workers get stamped, so a session that signals and then dies
    # never leaves a stale runtime — it's already gone from `running`.
    activity = session_activity()
    index = Snapshot.runtime_index(running, activity)
    binding = session_bindings()
    Enum.map(entries, &Snapshot.put_runtime(&1, index, activity, binding))
  end

  # The activity source. Defaults to the host-local event stream; overridable
  # via app env so tests inject a deterministic `session => %{last_event_at,
  # phase, since}` map without writing to the real events.jsonl.
  @doc false
  def session_activity do
    case Shuttle.Env.app(:waiting_phases_source) do
      fun when is_function(fun, 0) -> fun.()
      _ -> Shuttle.EventStream.session_activity()
    end
  end

  @doc false
  def session_bindings do
    case Shuttle.Env.app(:session_bindings_source) do
      fun when is_function(fun, 0) -> fun.()
      _ -> Shuttle.EventStream.session_bindings()
    end
  end

  defp invalidate_fallback_identity(state, fiber_id, store) do
    key = running_key(state, fiber_id)

    worker =
      state.running[key] |> Map.put(:session_uuid, nil) |> Map.put(:identity_captured, false)

    state = put_running(state, key, worker)

    # A failed durable write cannot make the live fresh process its predecessor again.
    case Shuttle.Continuation.backfill_session_uuid(state.runner, store, fiber_id, "") do
      :ok ->
        refresh_worker_document(state, fiber_id)

      {:error, reason} ->
        running = Map.update!(state.running, key, &Map.put(&1, :identity_error, inspect(reason)))
        %{state | running: running}
    end
  end

  @doc false
  def recover_prepared_worker(state, fiber_id, fiber, worker) do
    case Dispatcher.recover_prepared_dispatch(
           fiber_id,
           fiber,
           worker.session,
           state.runner,
           owning_store(fiber_id, state)
         ) do
      {:ok, fiber, facts} ->
        worker =
          prepared_worker_identity(worker, facts)
          |> Map.put(:run_observation, fiber)
          |> Map.delete(:identity_error)
          |> Map.delete(:dispatch_mirror_pending)

        {fiber, worker}

      {:pending, fiber, facts, reason} ->
        unless worker[:dispatch_mirror_pending],
          do: retry_prepared_dispatch(state, fiber_id, worker)

        worker =
          prepared_worker_identity(worker, facts)
          |> Map.put(:run_observation, fiber)
          |> Map.put(:identity_error, inspect(reason))
          |> Map.put(:dispatch_mirror_pending, true)

        {fiber, worker}

      {:error, reason} ->
        unless worker[:dispatch_mirror_pending],
          do: retry_prepared_dispatch(state, fiber_id, worker)

        {fiber,
         worker
         |> Map.put(:session_uuid, nil)
         |> Map.put(:identity_error, inspect(reason))
         |> Map.put(:dispatch_mirror_pending, true)}

      :none ->
        {fiber, worker}
    end
  end

  defp prepared_worker_identity(worker, facts) do
    worker
    |> Map.put(:session_uuid, present_string(facts["session_uuid"]))
    |> with_launched_agent(facts)
  end

  # What the launch itself recorded, which stands even while the fiber's
  # runtime mirror still names an earlier agent.
  @doc false
  def with_launched_agent(worker, facts) do
    worker =
      case facts["harness"] do
        harness when is_binary(harness) ->
          Map.put(worker, :context_harness, Shuttle.Harness.normalize(harness))

        _ ->
          worker
      end

    if is_binary(facts["agent"]), do: Map.put(worker, :agent_id, facts["agent"]), else: worker
  end

  defp retry_prepared_dispatch(state, fiber_id, worker) do
    Process.send_after(
      state.self_ref,
      {:retry_prepared_dispatch, fiber_id, worker.session},
      Shuttle.Env.app(:session_capture_retry_ms, 30_000)
    )
  end

  @doc false
  def acquire_worker_identity(state, fiber_id, fiber) do
    worker = running_worker(state, fiber_id)

    {fiber, worker} =
      if worker,
        do: recover_prepared_worker(state, fiber_id, fiber, worker),
        else: {fiber, worker}

    state = if worker, do: put_running(state, running_key(state, fiber_id), worker), else: state
    cli = worker_cli(worker, fiber)
    uuid = worker_session_uuid(worker, fiber)
    boundary = get_in(fiber, ["shuttle", "runtime", "dispatched_at"]) || ""
    signal = worker && Dispatcher.pending_resume_fallback(worker.session, boundary)

    if worker && !worker[:dispatch_mirror_pending] && (uuid == nil || signal != nil) do
      token = make_ref()
      key = running_key(state, fiber_id)
      worker = worker |> Map.put(:session_uuid, uuid) |> Map.put(:identity_token, token)
      state = put_running(state, key, worker)
      store = owning_store(fiber_id, state)
      work_dir = declared_project_dir(Map.get(fiber, "shuttle")) || store

      opts = [
        poller: state.self_ref,
        identity_token: token,
        felt_store: store,
        tmux: worker.session,
        uid: metadata_uid(worker),
        harness: Shuttle.SessionLedger.harness_for_cli(cli),
        role: Map.get(worker, :role),
        fallback_signal: signal,
        exclude: other_worker_sessions(state, session_bindings(), key)
      ]

      with true <- Shuttle.Harness.call(cli, :identity, [], nil) == "reported",
           {:ok, dispatched_at, _} <- DateTime.from_iso8601(boundary) do
        cond do
          signal != nil and not Shuttle.FS.exists?(signal) ->
            Dispatcher.monitor_resume_fallback(
              fiber_id,
              cli,
              work_dir,
              dispatched_at,
              state.runner,
              signal,
              opts
            )

            state

          true ->
            state =
              if signal, do: invalidate_fallback_identity(state, fiber_id, store), else: state

            Dispatcher.retry_session_capture(
              fiber_id,
              cli,
              work_dir,
              dispatched_at,
              state.runner,
              opts
            )

            state
        end
      else
        _ ->
          send(
            state.self_ref,
            {:identity_capture_failed, fiber_id, token,
             "Session identity unavailable; claim this worker with its session UUID"}
          )

          state
      end
    else
      state
    end
  end

  # A harness with neither a fresh transcript nor ledger turn activity for its
  # session since launch has not begun its first turn. Until it does, each poll
  # reads its screen and answers a startup prompt its harness recognizes (Claude
  # Code asking whether to trust the folder). Minutes later with still no sign
  # of a turn, it is stopped at a prompt nobody answered, and its card says so
  # until a transcript or turn event appears; the log gets the screen once, as
  # the stall is first noted.
  defp note_start_stalls(state) do
    now = DateTime.utc_now()
    activity = session_activity()

    Enum.reduce(Map.to_list(state.running), state, fn {key, _meta}, state ->
      case Map.get(state.running, key) do
        nil ->
          state

        meta ->
          fiber =
            cached_fiber(state, metadata_uid(meta)) || cached_fiber(state, fiber_address(meta)) ||
              Map.get(meta, :run_observation)

          uuid = worker_session_uuid(meta, fiber)
          cli = worker_cli(meta, fiber)
          checks_first_turn? = is_binary(uuid) and Shuttle.Harness.checks_first_turn?(cli)
          first_turn_done? = not checks_first_turn? or Map.get(meta, :first_turn_verified) == uuid

          cond do
            not is_binary(uuid) or Operations.busy?(state, worker_names(key, meta)) or
              Map.get(meta, :quiet_resume, false) or
                (Map.get(meta, :transcript_seen) == uuid and first_turn_done?) ->
              state

            true ->
              first_turn =
                if checks_first_turn? and Map.get(meta, :first_turn_verified) != uuid,
                  do: Shuttle.Harness.first_turn_status(cli, uuid, meta.started_at),
                  else: :unknown

              case first_turn do
                {:failed, error_msg} ->
                  retry_unbegun_worker(
                    state,
                    metadata_uid(meta) || fiber_address(meta),
                    meta,
                    Map.get(meta, :identity_token),
                    error_msg
                  )

                :begun ->
                  Shuttle.Threads.Results.withdraw_unbegun(metadata_uid(meta))

                  updated =
                    meta
                    |> Map.put(:transcript_seen, uuid)
                    |> Map.put(:first_turn_verified, uuid)
                    |> Map.delete(:start_stall)

                  %{state | running: Map.put(state.running, key, updated)}

                :unknown ->
                  cond do
                    Map.get(meta, :transcript_seen) == uuid ->
                      state

                    worker_began?(uuid, cli, meta, activity) ->
                      if not checks_first_turn?,
                        do: Shuttle.Threads.Results.withdraw_unbegun(metadata_uid(meta))

                      updated =
                        meta |> Map.put(:transcript_seen, uuid) |> Map.delete(:start_stall)

                      %{state | running: Map.put(state.running, key, updated)}

                    true ->
                      stalled? =
                        DateTime.diff(now, meta.started_at, :millisecond) >=
                          Shuttle.Env.app(:start_stall_ms, @start_stall_ms)

                      answer_startup_prompt(
                        state.runner,
                        meta.session,
                        Shuttle.Harness.module(cli),
                        stalled? and not Map.has_key?(meta, :start_stall)
                      )

                      if stalled?,
                        do: %{
                          state
                          | running:
                              Map.put(state.running, key, Map.put(meta, :start_stall, @start_stall_message))
                        },
                        else: state
                  end
              end
          end
      end
    end)
  end

  defp requeue_failed_start_messages(state, meta, fiber, uuid, cli) do
    key = context_receiver_key(state, meta, fiber)
    harness = Shuttle.Harness.normalize(cli || "")

    if is_binary(key) and key != "" and harness != "" and is_binary(uuid) and uuid != "" do
      conversation = Shuttle.Messaging.address(state.own_host_id, harness, uuid)

      case Shuttle.CLI.run(["inbox", "requeue", key, conversation]) do
        {:ok, _} ->
          :ok

        error ->
          Logger.warning(
            "#{fiber_address(meta)}: requeuing inbox messages from failed start #{conversation} failed: #{inspect(error)}"
          )
      end
    end
  end

  # Keep running worker metadata's fiber_id and felt_store aligned with the
  # latest document cache when a fiber moves while its worker stays live.
  defp sync_running_addresses(%State{running: running} = state, document_cache)
       when map_size(running) == 0 or map_size(document_cache) == 0,
       do: state

  defp sync_running_addresses(%State{running: running} = state, document_cache) do
    {updated, changed?} =
      Enum.reduce(running, {running, false}, fn {key, meta}, {acc, changed?} ->
        uid = metadata_uid(meta) || key

        case Map.get(document_cache, uid) do
          %{entry: %{fiber: fiber} = entry} ->
            next_id = Shuttle.Threads.address(fiber)
            next_store = Map.get(entry, :felt_store)

            meta_next =
              meta
              |> then(fn m ->
                if is_binary(next_id) and next_id != "" and next_id != Map.get(m, :fiber_id),
                  do: Map.put(m, :fiber_id, next_id),
                  else: m
              end)
              |> then(fn m ->
                if is_binary(next_store) and next_store != "" and
                     next_store != Map.get(m, :felt_store),
                   do: Map.put(m, :felt_store, next_store),
                   else: m
              end)

            if meta_next === meta,
              do: {acc, changed?},
              else: {Map.put(acc, key, meta_next), true}

          _ ->
            {acc, changed?}
        end
      end)

    if changed?, do: %{state | running: updated}, else: state
  end

  defp answer_startup_prompt(_runner, _session, nil, _log_screen?), do: :ok

  defp answer_startup_prompt(runner, session, harness, log_screen?) do
    Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
      case Shuttle.Terminal.answer_startup(runner, session, harness) do
        :answered ->
          Logger.info("Answered #{harness.name()}'s startup prompt in #{session}")

        {:none, screen} ->
          if log_screen? do
            tail = screen |> Shuttle.Terminal.screen_tail() |> Enum.join("\n")

            Logger.warning(
              "#{harness.name()} has not begun its first turn in #{session}; its screen shows:\n#{tail}"
            )
          end

        error ->
          Logger.warning("Startup prompt in #{session} unanswered: #{inspect(error)}")
      end
    end)
  end

  # Whether the worker's own harness has written to the session's transcript
  # since `started`: a resumed conversation's old transcript does not count.
  defp began_since?(uuid, cli, started) do
    case Shuttle.Harness.module(cli) do
      nil ->
        false

      harness ->
        uuid
        |> harness.transcript_globs([])
        |> Enum.flat_map(&Shuttle.FS.wildcard/1)
        |> Enum.any?(fn path ->
          case Shuttle.FS.stat(path, time: :posix) do
            {:ok, %{type: :regular, mtime: mtime}} -> mtime >= DateTime.to_unix(started)
            _ -> false
          end
        end)
    end
  end

  defp worker_began?(uuid, cli, meta, activity) do
    Map.get(meta, :transcript_seen) == uuid or
      began_since?(uuid, cli, meta.started_at) or
      ledger_began_since?(uuid, meta, activity)
  end

  defp ledger_began_since?(uuid, meta, activity) do
    since_ms = DateTime.to_unix(meta.started_at, :millisecond)
    session_active_since?(activity, uuid, since_ms)
  end

  defp session_active_since?(activity, uuid, since_ms) when is_binary(uuid) do
    case Map.get(activity, uuid) do
      %{last_event_at: at} when is_integer(at) -> at >= since_ms
      _ -> false
    end
  end

  defp session_active_since?(_activity, _uuid, _since_ms), do: false

  defp persist_session_bindings(state, procs) do
    binding = session_bindings()
    activity = session_activity()

    {state, _locked_cache} =
      Enum.reduce(state.running, {state, %{}}, fn {key, meta}, {state, locked_cache} ->
        # A binding settles against every other one, so it waits for any being made.
        if Map.get(meta, :dispatch_mirror_pending) ||
             Operations.busy?(state, [:identity | worker_names(key, meta)]) do
          {state, locked_cache}
        else
          fiber_id = fiber_address(meta)

          fiber =
            cached_fiber(state, metadata_uid(meta)) || cached_fiber(state, fiber_id) ||
              Map.get(meta, :run_observation)

          anchor = worker_session_uuid(meta, fiber)
          cli = worker_cli(meta, fiber)
          exclude = other_worker_sessions(state, binding, key)

          {open_id, locked_cache} =
            open_conversation(state, meta, anchor, cli, exclude, procs, locked_cache)

          current =
            open_id ||
              reconcile_worker_session(binding, activity, meta, anchor, cli, exclude, procs)

          mirror = fiber && Shuttle.Continuation.resumable_session_id(fiber)

          next_state =
            if current != nil and (current != anchor or mirror != current) and
                 is_binary(Map.get(meta, :felt_store)) and Map.get(meta, :felt_store) != "" do
              case Shuttle.Continuation.backfill_session_uuid(
                     state.runner,
                     Map.get(meta, :felt_store),
                     fiber_id,
                     current
                   ) do
                :ok ->
                  if current != anchor do
                    Shuttle.SessionLedger.record(
                      fiber: fiber_id,
                      uid: metadata_uid(meta),
                      session: current,
                      tmux: meta.session,
                      harness: Shuttle.SessionLedger.harness_for_cli(cli),
                      kind: :resume,
                      agent: Map.get(meta, :agent_id),
                      role: Map.get(meta, :role)
                    )
                  end

                  worker =
                    state.running[key]
                    |> Map.put(:session_uuid, current)
                    |> Map.put(:identity_captured, true)
                    |> Map.delete(:identity_error)

                  worker =
                    if current != anchor, do: Map.delete(worker, :start_stall), else: worker

                  state = put_running(state, key, worker)

                  refresh_worker_document(state, fiber_id)

                {:error, reason} ->
                  worker = Map.put(state.running[key], :identity_error, inspect(reason))
                  %{state | running: Map.put(state.running, key, worker)}
              end
            else
              state
            end

          {next_state, locked_cache}
        end
      end)

    state
  end

  @doc false
  def other_worker_sessions(state, binding, self_key) do
    Enum.reduce(state.running, MapSet.new(), fn
      {^self_key, _meta}, acc ->
        acc

      {_other_key, other_meta}, acc ->
        other_fiber =
          cached_fiber(state, metadata_uid(other_meta)) ||
            cached_fiber(state, fiber_address(other_meta)) ||
            Map.get(other_meta, :run_observation)

        case worker_session_uuid(other_meta, other_fiber) do
          uuid when is_binary(uuid) and uuid != "" ->
            acc = MapSet.put(acc, uuid)

            case Shuttle.SessionBinding.current(binding, uuid) do
              curr when is_binary(curr) and curr != "" -> MapSet.put(acc, curr)
              _ -> acc
            end

          _ ->
            acc
        end
    end)
  end

  defp can_reconcile_launch?(cli, anchor) do
    Shuttle.Harness.call(cli, :receiver_succession?, [], false) and
      not (is_nil(anchor) and Shuttle.Harness.call(cli, :identity, [], "assigned") == "reported")
  end

  # The conversation on a worker's screen, when its processes show one: /clear
  # or /resume there moves the worker to it. The poll waits for no `lsof`.
  # Locked conversations are scanned once per harness per poll and reused across
  # every running worker on that harness.
  defp open_conversation(state, meta, anchor, cli, exclude, {:ok, list}, locked_cache)
       when is_binary(anchor) do
    if Shuttle.Harness.shows_conversation?(cli) and Shuttle.WorkerProcess.proc?() do
      harness = Shuttle.Harness.normalize(cli)

      {locked_opt, locked_cache} =
        case Map.fetch(locked_cache, harness) do
          {:ok, cached} ->
            {cached, locked_cache}

          :error ->
            cached =
              Shuttle.Harness.call(cli, :locked_conversations, [list, state.runner], :uncached)

            {cached, Map.put(locked_cache, harness, cached)}
        end

      opts = [
        session: meta.session,
        fiber_id: fiber_address(meta),
        runner: state.runner,
        procs: {:ok, list},
        known: anchor
      ]

      opts = if locked_opt == :uncached, do: opts, else: Keyword.put(opts, :locked, locked_opt)

      result =
        with {:ok, id} <- Shuttle.Harness.open_conversation(cli, opts),
             false <- MapSet.member?(exclude, id) do
          id
        else
          _ -> nil
        end

      {result, locked_cache}
    else
      {nil, locked_cache}
    end
  end

  defp open_conversation(_state, _meta, _anchor, _cli, _exclude, _procs, locked_cache),
    do: {nil, locked_cache}

  defp reconcile_worker_session(binding, activity, meta, anchor, cli, exclude, procs) do
    succeeded = Shuttle.SessionBinding.current(binding, anchor)

    cond do
      is_binary(succeeded) and worker_began?(succeeded, cli, meta, activity) ->
        succeeded

      can_reconcile_launch?(cli, anchor) ->
        since_ms = DateTime.to_unix(meta.started_at, :millisecond)
        harness = if is_binary(cli) and cli != "", do: Shuttle.Harness.normalize(cli)

        matched =
          Shuttle.SessionBinding.latest_launch(binding, since_ms,
            session: meta.session,
            uid: metadata_uid(meta),
            harness: harness,
            exclude: exclude
          ) ||
            reconcile_launch_by_pid(binding, meta, since_ms, harness, exclude, procs)

        matched || succeeded

      can_reconcile_reported_resume?(cli, anchor, meta) ->
        reconcile_reported_resume(binding, meta, anchor, cli, exclude, procs) || succeeded

      true ->
        succeeded
    end
  end

  defp can_reconcile_reported_resume?(cli, anchor, meta) do
    is_binary(anchor) and not Map.get(meta, :quiet_resume, false) and
      Shuttle.Harness.call(cli, :identity, [], "assigned") == "reported" and
      not Shuttle.Harness.call(cli, :receiver_succession?, [], false)
  end

  # When a prompted resume on a reported-identity harness without receiver
  # succession (e.g. Antigravity's `--conversation <id> -i`) starts a fresh
  # conversation instead of continuing `anchor`, locate that conversation from
  # the in-memory `SessionBinding` launches for this worker's terminal or live
  # descendant PIDs, then verify its initial user prompt carries `Fiber: <id>`
  # so subagents sharing the receiver cannot hijack identity.
  defp reconcile_reported_resume(binding, meta, anchor, cli, exclude, procs) do
    fiber_id = fiber_address(meta)
    since_ms = DateTime.to_unix(meta.started_at, :millisecond)
    harness = if is_binary(cli) and cli != "", do: Shuttle.Harness.normalize(cli)
    excluded = MapSet.put(exclude, anchor)

    candidates =
      Shuttle.SessionBinding.matching_launches(binding, since_ms,
        session: meta.session,
        uid: metadata_uid(meta),
        harness: harness,
        exclude: excluded
      ) ++
        reconcile_reported_launches_by_pid(binding, meta, since_ms, harness, excluded, procs)

    candidates
    |> Enum.uniq()
    |> Enum.find(&Shuttle.Harness.initial_prompt_names_fiber?(cli, &1, fiber_id))
  end

  defp reconcile_reported_launches_by_pid(binding, meta, since_ms, harness, exclude, {:ok, list}) do
    if Shuttle.SessionBinding.has_pid_launch_since?(binding, since_ms,
         harness: harness,
         exclude: exclude
       ) do
      pids = Shuttle.WorkerProcess.descendant_pids(list, meta.session)

      if MapSet.size(pids) > 0 do
        Shuttle.SessionBinding.matching_launches(binding, since_ms,
          pids: pids,
          harness: harness,
          exclude: exclude
        )
      else
        []
      end
    else
      []
    end
  end

  defp reconcile_reported_launches_by_pid(_binding, _meta, _since_ms, _harness, _exclude, _procs),
    do: []

  defp reconcile_launch_by_pid(binding, meta, since_ms, harness, exclude, {:ok, list}) do
    if Shuttle.SessionBinding.has_pid_launch_since?(binding, since_ms,
         harness: harness,
         exclude: exclude
       ) do
      pids = Shuttle.WorkerProcess.descendant_pids(list, meta.session)

      if MapSet.size(pids) > 0 do
        Shuttle.SessionBinding.latest_launch(binding, since_ms,
          pids: pids,
          harness: harness,
          exclude: exclude
        )
      end
    end
  end

  defp reconcile_launch_by_pid(_binding, _meta, _since_ms, _harness, _exclude, _procs), do: nil

  @doc false
  def refresh_worker_document(state, fiber_id) do
    state = protect_change_read(state, fiber_id)

    read =
      with {:ok, fiber} <- fetch_fiber_full(fiber_id, state),
           :ok <- Shuttle.FeltStores.check_starts_work(fiber),
           do: {:ok, fiber}

    case read do
      {:ok, fiber} ->
        {cache, found?} =
          Enum.reduce(state.document_cache, {%{}, false}, fn {key, cached}, {cache, found?} ->
            previous = cached.entry.fiber

            if fiber_id in [previous["id"], previous["uid"], previous["slug"]] do
              case Shuttle.FiberDocuments.entries_for_fiber(cached.entry.felt_store, fiber) do
                [entry | _] ->
                  {Map.put(cache, key, %{
                     cached
                     | entry: entry,
                       modified_at: entry.fiber["modified_at"]
                   }), true}

                [] ->
                  {Map.put(cache, key, cached), found?}
              end
            else
              {Map.put(cache, key, cached), found?}
            end
          end)

        cache =
          if found? do
            cache
          else
            store = owning_store(fiber_id, state)

            case Shuttle.FiberDocuments.entries_for_fiber(store, fiber) do
              [entry | _] ->
                key = Shuttle.Poller.DocumentCache.cache_key(entry.fiber)
                Map.put(cache, key, %{modified_at: entry.fiber["modified_at"], entry: entry})

              [] ->
                cache
            end
          end

        install_document_cache(state, cache)

      {:error, _} ->
        state
    end
  end

  # The dispatcher names the session it assigned to the process that dispatched.
  @doc false
  def consume_dispatched_identity(state, fiber_id, identity_token) do
    receive do
      {:dispatched_identity, ^fiber_id, ^identity_token, uuid} ->
        key = running_key(state, fiber_id)
        put_running(state, key, Map.put(state.running[key], :session_uuid, uuid))
    after
      0 -> state
    end
  end

  defp read_worker_tasks(state) do
    binding = session_bindings()
    fiber_index = Shuttle.Poller.DocumentCache.index(state.document_cache)

    Enum.reduce(state.running, %{}, fn {_key, meta}, reads ->
      fiber =
        Map.get(fiber_index, metadata_uid(meta)) || Map.get(fiber_index, fiber_address(meta))
      cli = worker_cli(meta, fiber)

      session = Shuttle.SessionBinding.current(binding, worker_session_uuid(meta, fiber))

      if is_binary(session) do
        previous = Map.get(state.task_reads, session, %{cursor: %{}})
        {tasks, cursor} = Shuttle.Harness.read_tasks(cli, session, previous.cursor)
        Map.put(reads, session, %{tasks: tasks, cursor: cursor})
      else
        reads
      end
    end)
  end

  # Capture, routing and delivery shell the CLI, so they run on a task, never
  # in the Poller: a failed capture is retried by the next poll's.
  defp deliver_thread_results(state) do
    {entries, _live, _reachable} = cached_thread_inputs(state)
    send(self(), {:deliver_thread_results, entries, state.own_host_id, Shuttle.Env.callers()})
    state
  end

  @doc false
  def refresh_document_entry(%State{} = state, fiber_id, stores \\ nil) do
    state = protect_change_read(state, fiber_id)
    # A document's `id` is the fiber's uid, so a slug-addressed refresh matches
    # on the carried `slug` too.
    without_fiber =
      :maps.filter(
        fn _key, %{entry: entry} ->
          fiber = Map.get(entry, :fiber, %{})
          fiber_id not in [Map.get(fiber, "id"), Map.get(fiber, "uid"), Map.get(fiber, "slug")]
        end,
        state.document_cache
      )

    case Shuttle.FiberDocuments.get_shuttle(fiber_id, felt_stores: stores || state.felt_stores) do
      # The next listing carries it to the board.
      {:ok, %{fibers: [%{notes_only: true} = entry | _]}} ->
        announce_id(state, entry.felt_store, entry.fiber["slug"])

      {:ok, %{fibers: [entry | _]}} ->
        fiber = Map.get(entry, :fiber, %{})
        key = Shuttle.Poller.DocumentCache.cache_key(fiber)
        cached = %{modified_at: Map.get(fiber, "modified_at"), entry: entry}

        state
        |> announce_id(Map.get(entry, :felt_store), Map.get(fiber, "slug"))
        |> install_document_cache(Map.put(without_fiber, key, cached))

      {:ok, %{fibers: []}} ->
        # Fiber no longer resolves (uninstalled / deleted): drop it from the feed.
        install_document_cache(state, without_fiber)

      {:error, reason} ->
        Logger.warning("refresh_document #{fiber_id} skipped: #{inspect(reason)}")
        state
    end
  end

  # Store count, entry/hit/miss counts, rebuild duration, and the cold→fresh
  # transition (the pre-update `state` still reads cold on the warming tick). A
  # quick refresh that found nothing changed is :debug: it comes every half
  # minute, and `/api/v1/state` carries the same numbers.
  defp log_document_cache_refresh(%State{} = state, stats, refresh_ms) do
    transition = if state.document_cache_ready, do: "", else: " cold→fresh"

    unchanged? =
      state.document_cache_ready and Map.get(stats, :misses, 0) == 0 and refresh_ms < 1_000

    Logger.log(
      if(unchanged?, do: :debug, else: :info),
      "document cache refresh#{transition}: stores=#{length(state.felt_stores)} " <>
        "entries=#{Map.get(stats, :entries, 0)} hits=#{Map.get(stats, :hits, 0)} " <>
        "misses=#{Map.get(stats, :misses, 0)} refresh_ms=#{refresh_ms}"
    )
  end

  defp filter_eligible(candidates, state), do: Eligibility.filter_eligible(candidates, state)

  defp park_autonomous_launches(dispatchable, %State{} = state),
    do: Eligibility.park_autonomous_launches(dispatchable, state)

  defp standing?(fiber), do: Eligibility.standing?(fiber)

  @doc false
  defdelegate host_owned?(shuttle, own_host_id), to: Eligibility

  defp declared_project_dir(shuttle), do: Eligibility.declared_project_dir(shuttle)

  @doc """
  This daemon's `own_host_id` — the identity it advertises for the
  `shuttle.host` dispatch filter.
  """
  defdelegate own_host_id(), to: Shuttle.Poller.HostIdentity
  defdelegate own_host_id(server), to: Shuttle.Poller.HostIdentity
  defdelegate freeze_daemon_host_id!(cli_opts \\ []), to: Shuttle.Poller.HostIdentity
  defdelegate daemon_host_id(), to: Shuttle.Poller.HostIdentity

  defp store_for_fiber(fiber_id, state) do
    case Map.get(state.fiber_store_cache, Map.get(state.uid_slug_index, fiber_id, fiber_id)) do
      store when is_binary(store) -> {:ok, store}
      nil -> Shuttle.FeltStores.store_for_fiber(fiber_id, state.felt_stores)
    end
  end

  @doc false
  def owning_store(fiber_id, state) do
    case store_for_fiber(fiber_id, state) do
      {:ok, store} ->
        Shuttle.FeltStores.namespace_store(store)

      {:error, _} ->
        case List.first(state.felt_stores) do
          nil -> nil
          store -> Shuttle.FeltStores.namespace_store(store)
        end
    end
  end

  @doc false
  defdelegate agent_id_from_fiber(fiber), to: Eligibility

  @doc false
  defdelegate sort_candidates(candidates), to: Eligibility

  # Serialized question clearing refreshes the cached document after writing.
  @doc false
  def write_lifecycle(state, verb, slug, args \\ []) do
    result =
      LifecycleService.write(verb, slug,
        runner: state.runner,
        felt_store: owning_store(slug, state),
        args: args
      )

    state =
      case result do
        {:ok, _} when state.document_cache_ready -> refresh_document_entry(state, slug)
        _ -> state
      end

    if verb == :clear_ask and not match?({:ok, _}, result) do
      Logger.warning("Clearing worker question for #{slug} failed: #{inspect(result)}")
    end

    {result, state}
  end

  defp launch_capture(yap, opts, state) do
    felt_store = Keyword.get(opts, :felt_store) || List.first(state.felt_stores)

    # Guard rather than fetch!: a malformed call (or no configured store) must
    # fail the request, not crash the Poller (and its in-memory running map).
    work_dir = Keyword.get(opts, :work_dir)

    cond do
      not (is_binary(work_dir) and work_dir != "") ->
        {:error, :work_dir_required}

      not is_binary(felt_store) ->
        {:error, :no_felt_stores}

      true ->
        Dispatcher.capture(yap,
          runner: state.runner,
          work_dir: work_dir,
          felt_store: felt_store,
          agent: Keyword.get(opts, :agent),
          effort: Keyword.get(opts, :effort),
          chrome: Keyword.get(opts, :chrome) == true,
          ultracode: Keyword.get(opts, :ultracode) == true,
          host: state.own_host_id
        )
    end
  end

  defp remember_capture(state, id, {:ok, launched}) when is_binary(id),
    do: remember_captures(state, [{id, launched}])

  defp remember_capture(state, _id, _result), do: state

  @doc false
  def remember_captures(state, latest),
    do: %{state | captures: Enum.take(latest ++ state.captures, @captures_kept)}

  defp dispatch_request(state, fiber_id, opts),
    do: Launch.dispatch_request(state, fiber_id, opts)

  defp inbox_admission(state, fiber_id, runtime_key),
    do: Launch.inbox_admission(state, fiber_id, runtime_key)

  @doc false
  def cached_thread_inputs(state) do
    {live, reachable} =
      Shuttle.Threads.with_fleet(
        MapSet.new(Map.keys(state.running)),
        state.own_host_id,
        Shuttle.RemoteRegistry.fleet()
      )

    entries =
      Enum.map(state.document_cache, fn {_key, cached} ->
        pending_entry(cached.entry, state.pending_results)
      end)
      |> Shuttle.Pulse.stamp(pulse_rows(state))
      |> stamp_runtime(state.running)
      |> Snapshot.put_dispatch_errors(state.dispatch_failures)

    local_store_by_uid =
      for %{fiber: %{"uid" => uid}, felt_store: store} <- entries,
          is_binary(uid),
          into: %{},
          do: {uid, store}

    entries =
      Shuttle.Threads.reconcile_owner_feeds(
        entries,
        state.own_host_id,
        local_store_by_uid,
        thread_owner_feeds(:background)
      )

    {entries, live, reachable}
  end

  defp do_claim_session(%State{} = state, fiber_id, uid, tmux_session, opts),
    do: Claim.do_claim_session(state, fiber_id, uid, tmux_session, opts)

  defp present_string(value) when is_binary(value) and value != "", do: value
  defp present_string(_value), do: nil

  defp record_dispatch_failure(%State{} = state, fiber, reason),
    do: Breakers.record_dispatch_failure(state, fiber, reason)

  # ── Reconciliation ──

  # Orphan adoption maps sessions through a FRESH store walk, not this poll's
  # candidates: the candidates were read before `reconcile_worker_exits/1`'s
  # fresh reads, so a worker that closed its fiber mid-poll would still look
  # active in them, be re-adopted, and be killed during its own final act.
  # `sessions` is this cycle's `list_shuttle_sessions/1` scan.
  defp reconcile(%State{} = state, sessions, listings_ok?, listed, document_cache) do
    # A missing worker stays reported for one poll interval.
    shown_since = System.system_time(:millisecond) - state.poll_interval_ms
    state = %{state | orphans: Enum.filter(state.orphans, &(&1.detected_at > shown_since))}

    state =
      case sessions do
        {:ok, _names} -> reconcile_worker_exits(state, listed, document_cache)
        _incomplete -> state
      end

    state
    |> reconcile_missing_running_sessions(sessions)
    |> SessionReconciliation.reconcile_orphaned_sessions(sessions, listings_ok?)
  end

  @doc false
  # Do on a worker or fiber, beside the poller, what the poll chose for it. A
  # fiber that already has an act in flight is left to the next poll; one that is
  # only being looked at gets its act after the look.
  def start_chosen(%State{} = state, names, label, run, opts \\ []) do
    if Operations.acting?(state, names),
      do: state,
      else: enqueue_chosen(state, names, "#{label} #{hd(names)}", run, opts)
  end

  # A look at a tracked worker, once, after whatever its fiber has in flight:
  # it finds the worker as that left it.
  defp look_at(%State{} = state, names, label, run) do
    label = "#{label} #{hd(names)}"

    if Operations.open?(state, label),
      do: state,
      else: enqueue_chosen(state, names, label, run, look: true)
  end

  # Nothing the poll chose runs through a reconciliation hold that began since.
  defp enqueue_chosen(state, names, label, run, opts) do
    run = fn state -> if state.reconciliation_hold, do: {nil, state}, else: run.(state) end
    Operations.enqueue(state, [label: label, keys: names, run: run, background: true] ++ opts)
  end

  defp reconcile_worker_exits(%State{} = state, listed, document_cache) do
    rows = Enum.group_by(listed, &runtime_key_for_fiber/1)

    Enum.reduce(state.running, state, fn {key, meta}, state ->
      names = worker_names(key, meta)
      reap = &reap_exited(&1, key, meta)
      cached = with %{entry: %{fiber: fiber}} <- document_cache[key], do: fiber

      case listed_exit(rows[key] || [], cached, meta) do
        :working -> state
        :exited -> start_chosen(state, names, "exit of", reap)
        :unclear -> look_at(state, names, "document of", reap)
      end
    end)
  end

  defp reap_exited(state, runtime_key, %{session: session}) do
    with %{session: ^session} = meta <- state.running[runtime_key],
         {:ok, fiber} <- fetch_fiber_full(runtime_key, state),
         fiber = with_run_launch(fiber, meta),
         true <- Shuttle.Lifecycle.exit_ends_worker?(fiber) do
      state =
        SessionReconciliation.reap_exited_session(
          state,
          fiber_address(meta),
          fiber,
          session,
          runtime_key
        )

      {unless(is_map_key(state.running, runtime_key), do: :poll_again), state}
    else
      _ -> {nil, state}
    end
  end

  # A worker's only row in this cycle's listing, showing no exit, is as good as
  # reading its document again. An exit is read afresh before it ends anything,
  # as is a missing or unreadable row, a uid that two rows share, and a document
  # the daemon read again since the listing began.
  defp listed_exit(rows, cached, meta) do
    seen = Enum.filter([cached | rows], &is_map/1)

    cond do
      Enum.any?(seen, &Shuttle.Lifecycle.exit_ends_worker?(with_run_launch(&1, meta))) ->
        :exited

      match?([%{}], rows) and is_map(cached) and hd(rows)["unreadable"] in [nil, false] ->
        :working

      true ->
        :unclear
    end
  end

  # The tracked worker's own launch time stands over a document whose
  # `dispatched_at` lags it (a launch whose runtime marker failed to write), so
  # the closure check judges the worker that is actually running.
  defp with_run_launch(fiber, meta),
    do:
      with_launch(fiber, get_in(meta, [:run_observation, "shuttle", "runtime", "dispatched_at"]))

  @doc false
  # `fiber` with `launched` as its `dispatched_at` (and optionally `session_uuid`
  # as its `session_uuid`) when `launched` is the later stamp.
  def with_launch(fiber, launched), do: with_launch(fiber, launched, :keep)

  def with_launch(fiber, launched, session_uuid) do
    recorded = get_in(fiber, ["shuttle", "runtime", "dispatched_at"])

    if (iso_to_unix_ms(launched) || 0) > (iso_to_unix_ms(recorded) || 0) do
      shuttle = fiber["shuttle"] || %{}
      runtime = Map.put(shuttle["runtime"] || %{}, "dispatched_at", launched)

      runtime =
        case session_uuid do
          :keep -> runtime
          uuid -> Map.put(runtime, "session_uuid", uuid)
        end

      Map.put(fiber, "shuttle", Map.put(shuttle, "runtime", runtime))
    else
      fiber
    end
  end

  # A fiber flipping to `status: closed` while its worker is still running IS
  # the worker's deliberate exit — a crash never changes status, so closed is
  # deliberate by construction. Every reap path that catches a closed fiber
  # with a live worker (the per-poll reaper above, and orphan/boot adoption in
  # `Shuttle.Poller.SessionReconciliation`) calls this to stamp
  # `shuttle.runtime.handed_off_at` exactly as `shuttle handoff` would, so
  # `Continuation.clean_handoff_since_dispatch?/1` reads the exit as clean
  # (fresh redispatch) rather than a dirty death (resume). Skipped when
  # `handed_off_at` is already present and not older than `dispatched_at` — a
  # worker (or a prior reap) already stamped its own clean exit, and this must
  # never clobber that stamp with a later `now`.
  def stamp_handoff_if_stale(%State{} = state, fiber_id, fiber) do
    dispatched_at = Shuttle.Continuation.dispatched_at(fiber)
    handed_off_at = Shuttle.Continuation.handed_off_at(fiber)

    stale? =
      is_nil(handed_off_at) or
        (not is_nil(dispatched_at) and DateTime.compare(handed_off_at, dispatched_at) == :lt)

    if stale? do
      Shuttle.Continuation.mark_handed_off(state.runner, owning_store(fiber_id, state), fiber_id)
    end

    :ok
  end

  # A worker in this cycle's inventory is there. One that is not is looked for
  # by name before its absence ends anything.
  defp reconcile_missing_running_sessions(%State{} = state, sessions) do
    seen =
      case sessions do
        {complete, names} when complete in [:ok, :partial] -> MapSet.new(names)
        _unknown -> MapSet.new()
      end

    Enum.reduce(state.running, state, fn {key, meta}, state ->
      if meta.session in seen,
        do: state,
        else:
          look_at(state, worker_names(key, meta), "absence of", &record_missing(&1, key, meta))
    end)
  end

  defp record_missing(state, runtime_key, %{session: session}) do
    with %{session: ^session} = meta <- state.running[runtime_key],
         false <- already_running_session?(state, session) do
      fiber_id = fiber_address(meta)
      Logger.info("Detected missing worker session: #{fiber_id} session=#{session}")
      stop_watcher(meta)
      {:poll_again, record_orphaned_running_worker(state, fiber_id, meta)}
    else
      _ -> {nil, state}
    end
  end

  defp record_orphaned_running_worker(%State{} = state, fiber_id, meta) do
    # Positive absence and watcher notifications consume the same running row,
    # including its lifetime accounting. A later notification finds no row.
    state = handle_worker_exit(state, fiber_id)

    orphan = %{
      fiber_id: fiber_id,
      tmux_session: Map.get(meta, :session),
      agent: Map.get(meta, :agent_id),
      reason: "missing_tmux_session",
      detected_at: DateTime.utc_now() |> DateTime.to_unix(:millisecond)
    }

    %{state | orphans: [orphan | state.orphans]}
  end

  # A shuttle block's dispatch kind: `kind:`, else "oneshot".
  @doc false
  def block_kind(shuttle) do
    Map.get(shuttle, "kind", "oneshot")
  end

  # A fiber's dispatch kind; "oneshot" when it carries no shuttle block.
  @doc false
  def fiber_kind(fiber) do
    case Map.get(fiber, "shuttle") do
      shuttle when is_map(shuttle) -> block_kind(shuttle)
      _ -> "oneshot"
    end
  end

  # A worker nothing tracks — its watcher failed to start, or a restart has
  # not adopted it yet — is still a worker. Look for it where a launch would
  # have put it and stop whatever is live there: the app conversation whose
  # durable record carries this fiber's uid, or the tmux session named for its
  # canonical slug and uid.
  #
  # Identity first, and fail closed. The identifier (slug or uid) is resolved
  # to the canonical slug, then the fiber is read; a read that fails stops
  # nothing, because a lookup by slug alone could reach another fiber's worker
  # (an app record that kept a renamed fiber's old slug). A fiber with no uid
  # was never dispatchable, so nothing of its own can be live.
  defp stop_untracked_worker(state, identifier) do
    {_runtime_key, slug} = resolve_identity(state, identifier)

    case fetch_fiber_full(slug, state) do
      {:ok, fiber} ->
        case Map.get(fiber, "uid") do
          uid when is_binary(uid) and uid != "" ->
            stop_live_session(state, slug, untracked_session(state, slug, uid))

          _ ->
            {:ok, :no_session}
        end

      _ ->
        {:error,
         "could not verify the identity of #{identifier}; no untracked worker was stopped"}
    end
  end

  defp untracked_session(state, slug, uid) do
    session = Dispatcher.session_name(slug, uid)
    session = session && Shuttle.Terminal.worker_name(state.runner, session)
    if session && already_running_session?(state, session), do: session
  end

  defp stop_live_session(_state, _slug, nil), do: {:ok, :no_session}

  defp stop_live_session(state, slug, session) do
    case Shuttle.WorkerBackend.stop(state.runner, session) do
      {_output, 0} ->
        Logger.info("Stopped worker #{slug}: session=#{session}")
        {:ok, session}

      {output, status} ->
        Logger.error("stopping untracked #{slug}: stop exited #{inspect(status)}: #{output}")
        {:error, "stopping the worker failed (exit #{inspect(status)}): #{output}"}
    end
  end

  # Someone stopping a standing run's worker ends that run. Left unconcluded, a
  # run stopped inside a turn would read as cut off and reopen.
  defp kill_worker(state, fiber_id, runtime_key) do
    {reply, state} = stop_worker(state, fiber_id, nil, runtime_key)

    with {:ok, _} <- reply,
         {:ok, %{"status" => "active"} = fiber} <- fetch_fiber_full(fiber_id, state),
         true <- standing?(fiber) and host_owned?(fiber["shuttle"], state.own_host_id) do
      StandingRoles.conclude_standing_run(fiber_id,
        observed: fiber,
        recovery: true,
        runner: state.runner,
        own_host_id: state.own_host_id
      )
    end

    {reply, state}
  end

  # Stop through the terminal backend and remove tracking only after a
  # confirmed stop. Shared by explicit stop, rest and closed-fiber reaping.
  # An observed session comes from a positive inventory matched to its fiber.
  @doc false
  def stop_worker(state, fiber_id, observed_session \\ nil),
    do: stop_worker(state, fiber_id, observed_session, running_key(state, fiber_id))

  @doc false
  def stop_worker(state, fiber_id, observed_session, runtime_key) do
    case Map.get(state.running, runtime_key) do
      nil ->
        reply =
          if observed_session,
            do: stop_live_session(state, fiber_id, observed_session),
            else: stop_untracked_worker(state, fiber_id)

        {reply, state}

      meta ->
        session = meta.session
        # Stop the watcher BEFORE the kill so its has-session poll doesn't also
        # report the exit and double-handle through handle_worker_exit.
        stop_watcher(meta)

        case Shuttle.WorkerBackend.stop(state.runner, session) do
          {_output, 0} ->
            Logger.info("Stopped worker #{fiber_id}: session=#{session}")
            # Pure runtime teardown — drop running entry + claim, no status write.
            state = remove_running(state, runtime_key)
            {{:ok, session}, state}

          {output, status} ->
            # A real failure: the worker is (or may still be) alive. Leave
            # tracking in place — no teardown — so the board doesn't show a
            # stopped card while a ghost worker keeps mutating the fiber.
            # But the watcher we stopped above is now gone too, and nothing
            # else will restart it — without re-arming it, a live session
            # nobody observes is a second ghost-worker flavor, invisible
            # until this daemon restarts. Re-start it against the same
            # session so the exit still gets handled eventually.
            Logger.error("kill_session #{fiber_id}: stop exited #{inspect(status)}: #{output}")

            state = restart_watcher_after_failed_kill(state, fiber_id, runtime_key, meta)

            {{:error, "stopping the worker failed (exit #{inspect(status)}): #{output}"}, state}
        end
    end
  end

  # ── Worker Exit Handling ──

  defp handle_worker_exit(%State{} = state, fiber_id) do
    case running_key(state, fiber_id) do
      nil ->
        state

      runtime_key ->
        meta = Map.fetch!(state.running, runtime_key)

        state
        |> remove_running(runtime_key)
        |> conclude_worker_exit(runtime_key, meta)
    end
  end

  # A worker that never reported its session cannot be watched, resumed or
  # attributed. Stop it, conclude its run as an exit (a standing constitution
  # re-arms for its next tick) and leave the reason on the card.
  defp abandon_unattributed_worker(state, fiber_id, worker, token, reason) do
    runtime_key = running_key(state, fiber_id)

    case stop_worker(state, fiber_id) do
      {{:ok, _session}, state} ->
        message = "stopped without its session, which never reported: #{reason}"
        Logger.warning("#{fiber_address(worker)}: #{message}")

        state
        |> record_dispatch_failure(worker, message)
        |> conclude_worker_exit(runtime_key, worker)

      {{:error, stop_error}, state} ->
        Logger.error("#{fiber_address(worker)}: unattributed worker not stopped: #{stop_error}")
        retry_identity_later(state, fiber_id, running_worker(state, fiber_id), token, reason)
    end
  end

  # The harness came up and began no conversation, so nothing is lost by
  # stopping it: it gets one second try with the same launch message. When that
  # one does not begin either, the card says so, whoever answers for the work is
  # told, and the poll tries again after the preflight cooldown: a schedule's
  # occurrence is due again, and only an ad-hoc run waits for whoever started it.
  defp retry_unbegun_worker(state, fiber_id, worker, token, detail \\ nil) do
    runtime_key = running_key(state, fiber_id)
    fiber_before = cached_fiber(state, metadata_uid(worker)) || cached_fiber(state, fiber_id)
    cli = Map.get(worker, :context_harness) || worker_cli(worker, fiber_before)
    name = Map.get(worker, :agent_id) || cli || "worker"
    failed_uuid = worker_session_uuid(worker, fiber_before)
    log_unbegun_screen(state, fiber_id, worker)

    case {stop_worker(state, fiber_id), get_in(worker, [:relaunch, :second_try])} do
      {{{:error, stop_error}, state}, _} ->
        Logger.error("#{fiber_id}: worker that never began not stopped: #{stop_error}")
        retry_identity_later(state, fiber_id, running_worker(state, fiber_id), token, stop_error)

      {{{:ok, _}, state}, true} ->
        if is_binary(detail) and detail != "" do
          requeue_failed_start_messages(state, worker, fiber_before, failed_uuid, cli)
        end

        cause =
          cond do
            is_binary(detail) and detail != "" ->
              "and its first turn failed with zero tokens (#{detail}). "

            cli == "antigravity" ->
              "and never began a conversation. Google's service may be down, or agy may be signed out on this host. "

            true ->
              "and never began a conversation. #{name} may be signed out or unreachable on this host. "
          end

        text =
          "#{unbegun_names(name, worker)} #{cause}" <>
            if(StandingRole.ad_hoc_run?(worker[:run_id]),
              do: "Start it again once that is settled.",
              else: "Shuttle tries again in a few minutes."
            )

        Logger.warning("#{fiber_address(worker)}: #{text}")
        state = record_dispatch_failure(state, worker, {:never_began, text})
        {entries, _live, _reachable} = cached_thread_inputs(state)
        Shuttle.Threads.Results.report_unbegun(worker, text, entries)
        conclude_worker_exit(state, runtime_key, Map.put(worker, :unbegun, true))

      {{{:ok, _}, state}, _} ->
        if is_binary(detail) and detail != "" do
          requeue_failed_start_messages(state, worker, fiber_before, failed_uuid, cli)
        end

        lookup_id = metadata_uid(worker) || fiber_id

        case fetch_fiber_full(lookup_id, state) do
          {:ok, %{"status" => "active"} = fiber} ->
            reason_note = if is_binary(detail) and detail != "", do: " (#{detail})", else: ""

            Logger.warning(
              "#{fiber_address(worker)}: #{name} began no conversation#{reason_note}; second try"
            )

            fresh_opt =
              if is_binary(detail) and detail != "", do: [resume_mode: "fresh"], else: []

            opts =
              (worker[:relaunch] || [])
              |> Keyword.merge(fresh_opt)
              |> Keyword.merge(
                second_try: true,
                avoid_agent: Map.get(worker, :agent_id)
              )

            elem(Launch.do_dispatch_fiber(state, fiber, opts), 0)

          _ ->
            conclude_worker_exit(state, runtime_key, Map.put(worker, :unbegun, true))
        end
    end
  end

  # The second try of a launch whose agent Shuttle chose is another agent's.
  defp unbegun_names(name, worker) do
    case get_in(worker, [:relaunch, :avoid_agent]) do
      first when is_binary(first) and first != name -> "#{first} opened, then #{name},"
      _ -> "#{name} opened twice"
    end
  end

  defp log_unbegun_screen(state, fiber_id, worker) do
    harness = Shuttle.Harness.module(worker_cli(worker, cached_fiber(state, fiber_id)))

    with {:none, screen} <-
           Shuttle.Terminal.answer_startup(state.runner, worker.session, harness) do
      tail = screen |> Shuttle.Terminal.screen_tail() |> Enum.join("\n")
      Logger.warning("#{fiber_id} began no conversation; its screen shows:\n#{tail}")
    end
  end

  defp retry_identity_later(state, fiber_id, worker, token, reason) do
    Process.send_after(
      state.self_ref,
      {:retry_identity, fiber_id, token},
      Shuttle.Env.app(:session_capture_retry_ms, 30_000)
    )

    key = running_key(state, fiber_id)
    worker = Map.put(worker, :identity_error, to_string(reason))
    %{state | running: Map.put(state.running, key, worker)}
  end

  defp conclude_worker_exit(%State{} = state, runtime_key, meta) do
    fiber_id = fiber_address(meta)
    lookup_id = metadata_uid(meta) || fiber_id

    case fetch_fiber_full(lookup_id, state) do
      {:ok, fiber} ->
        # The daemon does NOT write the handoff marker — the WORKER does,
        # via `shuttle handoff`, as its second-to-last act. A worker
        # that dies without handing off leaves no handoff marker, so the
        # next dispatch resumes its local transcript when it belongs to
        # that dispatch (`Dispatcher.check_resume_intent/2`). The clean/dirty
        # distinction lives entirely in the presence (and timestamp) of
        # the worker-written handoff marker; this exit path only drives
        # the document state machine below.
        status = Map.get(fiber, "status", "")

        cond do
          status != "active" or
              not host_owned?(Map.get(fiber, "shuttle", %{}), state.own_host_id) ->
            state

          # Cut off inside a turn: the next poll reopens the conversation, or
          # concludes the run when it keeps dying or an occurrence is due
          # (`StandingRoles.reopens?/2`).
          standing?(fiber) and not Map.get(meta, :unbegun, false) and
              StandingRoles.cut_off?(fiber) ->
            note_worker_lifetime(state, runtime_key, fiber, meta)

          standing?(fiber) ->
            StandingRoles.conclude_standing_run(
              fiber_id,
              [
                observed: Map.get(meta, :run_observation, fiber),
                runner: state.runner,
                own_host_id: state.own_host_id
              ] ++ if(meta[:unbegun], do: StandingRoles.unserved(fiber, meta), else: [])
            )

            if StandingRole.inbox_run?(Map.get(meta, :run_id)),
              do: note_inbox_run_exit(state, runtime_key, fiber, meta),
              else: state

          true ->
            # A still-active ONESHOT continuation: the next poll re-picks
            # it (status:active + no live session → eligible) and
            # `Dispatcher.check_resume_intent/2` decides resume-vs-fresh.
            # Feed the worker's lifetime to the resume-loop breaker: a
            # rapid death (lived < threshold) increments the count and may
            # open the circuit; a healthy run clears it.
            note_worker_lifetime(state, runtime_key, fiber, meta)
        end

      {:error, _} ->
        # Can't read fiber — the next poll re-reads it.
        state
    end
  end

  defp note_worker_lifetime(state, runtime_key, fiber, meta),
    do: Breakers.note_worker_lifetime(state, runtime_key, fiber, meta)

  defp note_inbox_run_exit(state, runtime_key, fiber, meta),
    do: Breakers.note_inbox_run_exit(state, runtime_key, fiber, meta)

  # ── Stale running entries ──

  @doc false
  def reconcile_running_fiber(%State{} = state, fiber_id) do
    case running_key(state, fiber_id) do
      nil ->
        state

      runtime_key ->
        %{session: session} = meta = Map.fetch!(state.running, runtime_key)
        fiber_id = fiber_address(meta)

        if already_running_session?(state, session) do
          state
        else
          Logger.info("Clearing stale running worker: #{fiber_id} session=#{session}")
          stop_watcher(meta)
          remove_running(state, runtime_key)
        end
    end
  end

  # ── Helpers ──

  # The fiber's uid: the running entry's when one exists, else the caller's
  # runtime key when that key IS a uid (`resolve_identity/2` returns a ULID
  # runtime key only for a uid-addressed call).
  @doc false
  def resolved_uid(state, fiber_id, runtime_key) do
    metadata_uid(running_worker(state, fiber_id)) ||
      if(Shuttle.ULID.valid?(runtime_key), do: runtime_key)
  end

  # Is a worker present in this tmux session? `present?` treats an inconclusive
  # `has-session` as present, so reconcile won't drop a live worker's running
  # entry (nor free its name for a resume) on a transient tmux failure — only a
  # confirmed `:gone` does. The reconcile/liveness twin of dispatch's
  # check_worker.
  @doc false
  def already_running_session?(%State{} = state, session) do
    Shuttle.WorkerBackend.present?(state.runner, session)
  end

  # Does this daemon track a worker for the fiber? Matched by slug and by
  # runtime key: a fiber renamed mid-flight has the OLD slug in its running
  # meta, so only the uid-shaped runtime key finds it.
  @doc false
  def tracked?(%State{} = state, fiber_id, runtime_key) do
    running_key(state, fiber_id) != nil or Map.has_key?(state.running, runtime_key)
  end

  # Tracked assignments retain ownership on uncertainty. For an untracked
  # fiber, use the dispatcher's gate against its current durable evidence.
  @doc false
  def open_session?(%State{} = state, fiber_id, runtime_key) do
    open_worker_check(state, fiber_id, runtime_key) != :ok
  end

  @doc false
  def open_worker_check(state, fiber_id, runtime_key) do
    if tracked?(state, fiber_id, runtime_key) do
      {:error, :already_running}
    else
      case fetch_fiber_full(fiber_id, state) do
        {:ok, fiber} -> Dispatcher.check_worker(fiber, state.runner)
        {:error, _} -> :ok
      end
    end
  end

  # The fiber's live terminal worker session, else nil.
  @doc false
  def live_session_for_fiber(%State{} = state, fiber_id, uid \\ nil) do
    session =
      Dispatcher.session_name(fiber_id, uid || metadata_uid(running_worker(state, fiber_id)))

    session = session && Shuttle.Terminal.worker_name(state.runner, session)
    if session && Shuttle.Terminal.status(state.runner, session) == :alive, do: session
  end

  # A host runs as many workers as its fibers ask for unless host.json caps
  # it; `:infinity` orders above every integer, so the slot checks hold as is.
  @doc false
  def available_slots(%State{max_concurrent_workers: :infinity}), do: :infinity

  def available_slots(%State{} = state) do
    max(
      state.max_concurrent_workers - map_size(state.running) - Operations.launching(state),
      0
    )
  end

  # A worker leaving the registry gives a claimed terminal back to the human
  # once the harness in it has exited.
  @doc false
  def remove_running(%State{} = state, runtime_key) do
    if meta = state.running[runtime_key] do
      persist_context_receiver(state, meta, nil)

      :ok = Shuttle.Terminal.release_exited(state.runner, meta.session)
    end

    %{state | running: Map.delete(state.running, runtime_key)}
  end

  # Every worker registration, recovery, removal and conversation rotation
  # crosses this synchronous boundary before the Poller publishes its state.
  # A failed authority write fails closed for that worker alone: it stays
  # tracked with `context_epoch: nil`, so nothing is delivered to it until a
  # later transition commits an epoch.
  @doc false
  def put_running(state, key, meta) do
    worker =
      case persist_context_receiver(state, meta, meta) do
        {:ok, epoch, harness, address} ->
          unless meta[:dispatch_mirror_pending] do
            Shuttle.Terminal.LaunchAttempts.finish_dispatch(
              meta.session,
              Map.get(meta, :session_uuid)
            )
          end

          meta
          |> Map.put(:context_epoch, epoch)
          |> Map.put(:context_harness, harness)
          |> Map.put(:context_address, address)

        :error ->
          meta |> Map.put(:context_epoch, nil) |> Map.put(:context_address, nil)
      end

    %{state | running: Map.put(state.running, key, worker)}
  end

  # Fences every host-owned fiber the daemon is not tracking, in at most two
  # CLI calls. An active fiber is revoked durably even without a mailbox, so a
  # stale runtime mirror can never be recovered for it; any other fiber is
  # revoked only if it already has a mailbox, so no state is created for it.
  @doc false
  def revoke_untracked_receivers(state) do
    {active, inactive} =
      for fiber <- working_rows(state),
          host_owned?(fiber["shuttle"] || %{}, state.own_host_id),
          is_nil(running_key(state, fiber["id"])),
          uniq: true do
        meta = %{
          fiber_id: fiber["id"],
          uid: fiber["uid"],
          felt_store: owning_store(fiber["id"], state)
        }

        {fiber["status"] == "active", context_receiver_key(state, meta, fiber)}
      end
      |> Enum.split_with(&elem(&1, 0))

    revoke_receivers(state, Enum.map(active, &elem(&1, 1)), [])
    revoke_receivers(state, Enum.map(inactive, &elem(&1, 1)), ["--existing"])
    state
  end

  defp revoke_receivers(_state, [], _flags), do: :ok

  defp revoke_receivers(state, keys, flags) do
    case Shuttle.CLI.run(["context-mailbox", "revoke" | flags] ++ keys,
           env: [{"SHUTTLE_HOST", state.own_host_id}],
           timeout_ms: 32_000
         ) do
      {:ok, _} ->
        :ok

      result ->
        Logger.warning("receiver revocation incomplete: #{inspect(result)}")
    end
  end

  # Restores a recovered worker's conversation from its durable receiver. Only
  # a missing record defers to the frontmatter runtime mirror; a record for
  # another identity, or one that cannot be read, leaves it unknown.
  @doc false
  def recover_context_receiver(state, meta, fiber) do
    key = context_receiver_key(state, meta, fiber)

    case receiver_cli(state, meta, ["get", key], &Jason.decode/1) do
      {:ok, nil} ->
        meta

      {:ok, receiver} when is_map(receiver) ->
        uuid = present_string(receiver["ID"])
        identity = meta.session <> ":" <> (uuid || "-")

        if receiver["Host"] == state.own_host_id and receiver["identity"] == identity do
          meta
          |> Map.put(:session_uuid, successor_in_session(meta.session, uuid, fiber))
          |> Map.put(:context_harness, present_string(receiver["Harness"]))
        else
          Map.put(meta, :session_uuid, nil)
        end

      _ ->
        Map.put(meta, :session_uuid, nil)
    end
  end

  # A worker name outlives a handoff, so a receiver record that names this
  # session may still be the predecessor's when the successor's publish
  # failed. The runtime mirror's UUID replaces it only when hook evidence shows
  # both starting in this tmux session and the mirror's starting later.
  defp successor_in_session(session, recorded, fiber) do
    mirrored =
      present_string(fiber && get_in(fiber, ["shuttle", "runtime", "session_uuid"]))

    binding = session_bindings()

    with true <- mirrored not in [nil, recorded],
         recorded_at when is_integer(recorded_at) <-
           Shuttle.SessionBinding.started_in(binding, recorded, session),
         mirrored_at when is_integer(mirrored_at) and mirrored_at > recorded_at <-
           Shuttle.SessionBinding.started_in(binding, mirrored, session) do
      mirrored
    else
      _ -> recorded
    end
  end

  @doc false
  def context_receiver_key(state, meta, fiber) do
    fiber_id = fiber_address(meta)
    store = Map.get(meta, :felt_store) || owning_store(fiber_id, state)
    uid = metadata_uid(meta) || (fiber && fiber["uid"])
    Shuttle.Delivery.fiber_key(store, uid, (fiber && fiber["id"]) || fiber_id)
  end

  @doc false
  def persist_context_receiver(state, meta, worker) do
    fiber_id = fiber_address(meta)
    lookup_id = metadata_uid(meta) || fiber_id

    fiber =
      case fetch_fiber_full(lookup_id, state) do
        {:ok, fiber} -> fiber
        _ -> cached_fiber(state, lookup_id) || cached_fiber(state, fiber_id)
      end

    key = context_receiver_key(state, meta, fiber)
    uuid = if worker, do: worker_session_uuid(worker, fiber)

    cli =
      present_string(Map.get(meta, :context_harness)) ||
        present_string(fiber && get_in(fiber, ["shuttle", "resolved", "agent", "cli"]))

    address =
      if uuid && cli,
        do: Shuttle.Messaging.address(state.own_host_id, Shuttle.Harness.normalize(cli), uuid),
        else: "-"

    identity = if worker, do: worker.session <> ":" <> (uuid || "-"), else: ""

    case receiver_cli(state, meta, ["receiver", key, identity, address], &parse_epoch/1) do
      {:ok, epoch} -> {:ok, epoch, cli, address}
      :error -> :error
    end
  end

  # Shells one `context-mailbox` verb and parses the last line of its merged
  # output, which is the verb's stdout. Any failure is logged with the fiber
  # and the CLI's output and reported as `:error`; it never raises.
  defp receiver_cli(state, meta, args, parse) do
    result =
      Shuttle.CLI.run(["context-mailbox" | args],
        env: [{"SHUTTLE_HOST", state.own_host_id}],
        timeout_ms: 32_000
      )

    with {:ok, output} <- result,
         {:ok, value} <- output |> String.split("\n", trim: true) |> List.last("") |> parse.() do
      {:ok, value}
    else
      _ ->
        Logger.warning(
          "receiver authority unknown for #{fiber_address(meta)}: " <>
            "context-mailbox #{hd(args)} failed: #{inspect(result)}"
        )

        :error
    end
  end

  defp parse_epoch(line) do
    case Integer.parse(String.trim(line)) do
      {epoch, ""} when epoch > 0 -> {:ok, epoch}
      _ -> :error
    end
  end

  # "New session" on a fiber that still holds an OPEN tmux session is a CUT, not
  # a refusal. A forced fresh dispatch (`force` + `resume_mode:"fresh"` — the
  # kanban New-session button and drag-launch both send these) stops the live
  # worker, waiting until its processes are gone (`Shuttle.Terminal.stop/2`),
  # since the fresh session reuses its name, then stamps the clean-exit marker
  # and drops the runtime entry. The caller's `cond` can then fall through to a
  # fresh dispatch instead of returning `:already_running`. Without this,
  # starting fresh on an open session meant the costly resume →
  # reload-stale-transcript → handoff dance.
  #
  # Manual replacement requires `force` + `resume_mode:"fresh"`.
  # Windowed pulses use the same teardown after checking that the worker is idle.
  # A non-fresh force-dispatch resumes the in-flight transcript.
  @doc false
  def cut_open_session_for_fresh(%State{} = state, fiber_id, runtime_key, uid, opts) do
    forced_fresh? =
      (Keyword.get(opts, :force, false) or Keyword.get(opts, :inbox_replace, false)) and
        Keyword.get(opts, :resume_mode) == "fresh"

    if forced_fresh? and open_session?(state, fiber_id, runtime_key) do
      cut_open_session(state, fiber_id, uid)
    else
      {:ok, state}
    end
  end

  # A cut stamps a clean exit only after the backend confirms the worker is
  # gone. Failed stops retain both ownership and the existing marker.
  @doc false
  def cut_open_session(%State{} = state, fiber_id, uid) do
    key = running_key(state, fiber_id)
    meta = if key, do: Map.get(state.running, key)
    session = if meta, do: meta.session, else: live_session_for_fiber(state, fiber_id, uid)

    cond do
      # A worker nothing can observe would be let go by the stop, but the
      # launch after it still refuses; refuse first, keeping it held and its
      # marker untouched.
      session && Shuttle.Terminal.status(state.runner, session) == :unknown ->
        {:error, :already_running, state}

      session ->
        cut_stopping(state, fiber_id, key, meta, session)

      true ->
        {:ok, state}
    end
  end

  defp cut_stopping(state, fiber_id, key, meta, session) do
    case Shuttle.WorkerBackend.stop(state.runner, session) do
      {_, 0} ->
        result =
          Shuttle.Continuation.mark_handed_off(
            state.runner,
            owning_store(fiber_id, state),
            fiber_id
          )

        if meta, do: stop_watcher(meta)
        state = if key, do: remove_running(state, key), else: state

        case result do
          :ok ->
            {:ok, state}

          {:error, reason} ->
            Logger.warning(
              "Could not mark stopped worker #{fiber_id} handed off: #{inspect(reason)}; fresh dispatch refused"
            )

            {:error, {:handoff_failed, reason}, state}
        end

      {output, _} ->
        Logger.warning("Could not stop #{fiber_id} for a fresh dispatch: #{output}")
        {:ok, state}
    end
  end

  @doc false
  def new_running_meta(fiber_id, fiber, session, agent_id, felt_store) do
    now = DateTime.utc_now()

    %{
      fiber_id: fiber_id,
      session: session,
      agent_id: agent_id,
      context_harness: worker_cli(nil, fiber),
      run_observation: fiber,
      # Keep the office snapshot with the worker across identity retries and
      # session succession; document edits do not change this run's provenance.
      role: get_in(fiber, ["shuttle", "role"]),
      uid: Map.get(fiber, "uid"),
      felt_store: felt_store,
      started_at: now,
      last_activity_at: now
    }
  end

  defp migrate_worker(state, plan), do: Migration.migrate_worker(state, plan)
  defp recover_migrations(state), do: Migration.recover_migrations(state)

  @doc false
  def register_running(%State{} = state, fiber_id, runtime_key, meta) do
    case start_watcher(state, fiber_id, meta) do
      {:ok, meta} ->
        state =
          %{
            state
            | dispatch_failures: Map.delete(state.dispatch_failures, runtime_key)
          }
          |> put_running(runtime_key, meta)
          |> note_running(runtime_key)

        {:ok, state}

      {:error, reason} ->
        {:error, reason}
    end
  end

  @doc false
  def start_watcher(%State{} = state, fiber_id, metadata) do
    watcher_opts = [
      fiber_id: fiber_id,
      session: Map.fetch!(metadata, :session),
      poller: state.self_ref,
      runner: state.runner,
      heartbeat_interval_ms: state.heartbeat_interval_ms,
      callers: Shuttle.Env.callers()
    ]

    case DynamicSupervisor.start_child(Shuttle.WatcherSupervisor, {WorkerWatcher, watcher_opts}) do
      {:ok, watcher_pid} ->
        if watchers = Process.get({__MODULE__, :boot_watchers}),
          do: Process.put({__MODULE__, :boot_watchers}, [watcher_pid | watchers])

        {:ok, Map.put(metadata, :pid, watcher_pid)}

      {:error, reason} ->
        {:error, reason}
    end
  end

  @doc false
  def stop_watcher(meta) do
    if is_pid(meta.pid), do: WorkerWatcher.stop(meta.pid)
  end

  # `kill_session` stops the watcher before attempting the kill (see its own
  # comment); when the kill then genuinely fails, the session survives but
  # nothing is watching it anymore. Re-arm a watcher against the still-live
  # session so its eventual exit is still handled, rather than silently
  # ghosting until this daemon restarts. Best-effort: a failure to restart is
  # logged, not raised — the kill_session caller already has an error to
  # surface, and the next poll cycle's reconciliation is the backstop.
  defp restart_watcher_after_failed_kill(%State{} = state, fiber_id, runtime_key, meta) do
    case start_watcher(state, fiber_id, meta) do
      {:ok, new_meta} ->
        %{state | running: Map.put(state.running, runtime_key, new_meta)}

      {:error, reason} ->
        Logger.error(
          "kill_session #{fiber_id}: failed to restart watcher after failed kill: #{inspect(reason)}"
        )

        state
    end
  end

  # Runtime reads stay local.
  @doc false
  def fetch_fiber_full(fiber_id, state) do
    host = owning_store(fiber_id, state)
    args = ["show", fiber_id, "--json" | slug_hint(fiber_id, host, state)]

    with {:ok, output} <- Discovery.run_shuttle(host, state.runner, args) do
      case Shuttle.FiberDocuments.decode(output) do
        {:ok, fiber} -> {:ok, fiber}
        {:error, _} -> {:error, :invalid_json}
      end
    end
  end

  # A polled UID is read at its slug, which Shuttle verifies against the UID
  # before it would walk the whole store for it.
  defp slug_hint(fiber_id, host, state) do
    with slug when is_binary(slug) <- Map.get(state.uid_slug_index, fiber_id),
         ^host <- Map.get(state.fiber_store_cache, slug) do
      ["--exact", "--path-hint", slug]
    else
      _ -> []
    end
  end

  defp fetch_request_fiber(fiber_id, state) do
    case fetch_fiber_full(fiber_id, state) do
      {:ok, fiber} ->
        {:ok, fiber}

      {:error, reason} ->
        case Launch.find_unreadable_row(state, fiber_id) do
          %{} = row ->
            {:ok, row}

          nil ->
            case Shuttle.FeltStores.resolve_fiber(fiber_id, state.felt_stores) do
              {:ok, %{store: store, fiber_id: address}} ->
                with {:ok, output} <-
                       Discovery.run_shuttle(store, state.runner, ["show", address, "--json"]),
                     {:ok, fiber} <- Shuttle.FiberDocuments.decode(output),
                     do: {:ok, fiber}

              {:error, :not_found} ->
                {:error,
                 {:fiber_not_found, "fiber not found on #{state.own_host_id}: #{fiber_id}"}}

              _ ->
                {:error, reason}
            end
        end
    end
  end

  @doc false
  defdelegate iso_to_unix_ms(iso), to: Eligibility

  @doc false
  def dispatch_prompt_context(fiber, opts) do
    case StandingRoles.standing_role_from_fiber(fiber) do
      {:ok, role} ->
        if StandingRole.standing?(role) do
          now = DateTime.utc_now()
          run_id = Shuttle.Continuation.run_id(fiber)

          cond do
            # A reopened run is the same run, under its own id.
            Keyword.get(opts, :restoration, false) and StandingRole.unscheduled_run?(run_id) ->
              {:standing_run, run_id, :ad_hoc}

            Keyword.get(opts, :restoration, false) and is_binary(run_id) ->
              {:standing_run, run_id}

            Keyword.get(opts, :inbox, false) ->
              {:standing_run, StandingRole.inbox_run_id(now), :ad_hoc}

            Keyword.get(opts, :ad_hoc, false) ->
              {:standing_run, StandingRole.ad_hoc_run_id(now), :ad_hoc}

            true ->
              # The run id flows into the dispatch marker. See
              # StandingRole.dispatch_run_id.
              {:standing_run, StandingRole.dispatch_run_id(role, now)}
          end
        else
          :constitution
        end

      _ ->
        :constitution
    end
  end

  @doc false
  def running_prompt_metadata({:standing_run, run_id}), do: %{state: "running", run_id: run_id}

  def running_prompt_metadata({:standing_run, run_id, :ad_hoc}),
    do: %{state: "running", run_id: run_id, run_kind: "ad_hoc"}

  def running_prompt_metadata(_), do: %{}

  # Uncertainty is not an empty host: reconciling callers must skip that pass.
  @doc false
  def list_shuttle_sessions(state), do: Shuttle.Terminal.list_workers(state.runner)

  defp schedule_contract_check(%{contract_check_interval_ms: :infinity} = state), do: state

  defp schedule_contract_check(state) do
    Process.send_after(self(), :check_contract, state.contract_check_interval_ms)
    state
  end

  defp schedule_change_scan(%{change_interval_ms: :infinity} = state), do: state

  defp schedule_change_scan(state) do
    %{state | change_timer: Process.send_after(self(), :scan_changes, state.change_interval_ms)}
  end

  @doc false
  def protect_change_read(%{change_task: nil} = state, _id), do: state

  def protect_change_read(state, id) do
    aliases =
      Enum.flat_map(state.document_cache, fn {_key, cached} ->
        addresses = Map.take(cached.entry.fiber, ["id", "uid", "slug"]) |> Map.values()
        if id in addresses, do: addresses, else: []
      end)

    %{
      state
      | change_write_ids: Enum.reduce([id | aliases], state.change_write_ids, &MapSet.put(&2, &1))
    }
  end

  defp apply_change_scan({store, {:error, reason}}, state) do
    if get_in(state.change_health, [store, :error]) != reason do
      Logger.warning("Incremental discovery for #{store}: #{reason}")
    end

    %{state | change_health: Map.put(state.change_health, store, %{ok: false, error: reason})}
  end

  defp apply_change_scan({store, {:ok, result}}, state) do
    if store not in state.felt_stores do
      state
    else
      state = %{
        state
        | change_health:
            Map.put(state.change_health, store, %{
              ok: true,
              duration_ms: result.duration_ms,
              indexed_paths: result.indexed_paths,
              changed_addresses: length(result.ids),
              completed_at: DateTime.to_iso8601(DateTime.utc_now())
            })
      }

      protected = state.change_write_ids

      protected =
        Enum.reduce(result.rows, protected, fn row, ids ->
          if MapSet.member?(ids, row["uid"]), do: MapSet.put(ids, row["id"]), else: ids
        end)

      ids = Enum.reject(result.ids, &MapSet.member?(protected, &1))
      rows = Enum.reject(result.rows, &MapSet.member?(protected, &1["id"]))
      # A serialized write supersedes this task's read. Keep its old index so
      # the next pass retries that store rather than accepting a stale stamp.
      state =
        if ids == result.ids do
          %{state | change_indexes: Map.put(state.change_indexes, store, result.index)}
        else
          state
        end

      rows = Discovery.carry_unreadable(rows, Map.get(state.last_known_listings, store, []))
      result = %{result | ids: ids, rows: rows}

      if result.ids == [] do
        state
      else
        changes =
          Map.new(result.ids, &{&1, nil}) |> Map.merge(Map.new(result.rows, &{&1["id"], &1}))

        retained = Map.get(state.last_known_listings, store, [])
        rows = overlay_rows(retained, changes)
        listings = Map.put(state.last_known_listings, store, rows)
        {candidates, stores} = Discovery.candidates(listings, state.felt_stores)
        # Rebuild touched entries even if a filesystem timestamp was restored.
        prior =
          Map.reject(state.document_cache, fn {_key, cached} ->
            cached.entry[:felt_store] == store and
              Map.has_key?(changes, cached.entry.fiber["slug"] || cached.entry.fiber["id"])
          end)

        {cache, stats} =
          Shuttle.Poller.DocumentCache.refresh(
            %{state | document_cache: prior},
            candidates,
            stores
          )

        state =
          Enum.reduce(result.rows, state, fn row, acc -> announce_id(acc, store, row["id"]) end)

        overrides =
          if state.poll_check_in_progress do
            Map.update(state.discovery_overrides, store, changes, &Map.merge(&1, changes))
          else
            state.discovery_overrides
          end

        Shuttle.FiberAddresses.put_polled(polled_addresses(candidates, stores))

        next_state =
          state
          |> install_document_cache(cache)
          |> Map.put(:last_known_listings, listings)
          |> Map.put(:notes_only_rows, Discovery.notes_only(listings, state.felt_stores))
          |> Map.put(:uid_slug_index, build_uid_slug_index(candidates))
          |> Map.put(:fiber_store_cache, merge_fiber_stores(state.fiber_store_cache, stores))
          |> Map.put(:document_cache_stats, stats)
          |> Map.put(:discovery_overrides, overrides)

        log_unreadable(state, next_state)
        next_state
      end
    end
  end

  @doc false
  def unreadable_entries(state) do
    state.felt_stores
    |> Enum.flat_map(&Map.get(state.last_known_listings, &1, []))
    |> Enum.filter(&Discovery.unreadable?/1)
    |> Enum.map(fn row ->
      base = %{id: row["id"], path: row["path"], error: row["unreadable"]}

      if is_binary(row["uid"]) and row["uid"] != "",
        do: Map.put(base, :uid, row["uid"]),
        else: base
    end)
    |> Enum.uniq_by(&{&1.path, &1.error})
    |> Enum.sort_by(&{&1.path || "", &1.id || ""})
  end

  @doc false
  def log_unreadable(previous_state, state) do
    previous =
      previous_state.felt_stores
      |> Enum.flat_map(&Map.get(previous_state.last_known_listings, &1, []))
      |> Enum.filter(&Discovery.unreadable?/1)
      |> MapSet.new(&{&1["path"], &1["unreadable"]})

    state.felt_stores
    |> Enum.flat_map(&Map.get(state.last_known_listings, &1, []))
    |> Enum.filter(&Discovery.unreadable?/1)
    |> Enum.uniq_by(&{&1["path"], &1["unreadable"]})
    |> Enum.each(fn row ->
      key = {row["path"], row["unreadable"]}

      if not MapSet.member?(previous, key) do
        armed_here? =
          host_owned?(Map.get(row, "shuttle"), state.own_host_id) and
            Map.get(row, "status") == "active"

        standing =
          if armed_here?,
            do: "armed on #{state.own_host_id}; dispatch paused until fixed",
            else: "not armed on #{state.own_host_id}"

        Logger.warning(
          "Unreadable fiber #{row["path"] || row["id"]} (#{standing}): #{row["unreadable"]}"
        )
      end
    end)
  end

  @doc "The last listed rows whose store may start work."
  def working_rows(state),
    do: state.last_known_listings |> Discovery.candidates(state.felt_stores) |> elem(0)

  defp overlay_rows(rows, changes) do
    Enum.reject(rows, &Map.has_key?(changes, &1["id"])) ++
      Enum.reject(Map.values(changes), &is_nil/1)
  end

  defp overlay_ids(ids, changes) do
    kept = Enum.reject(ids, &Map.has_key?(changes, &1))

    added =
      for {_id, row} <- changes,
          is_map(row),
          row_id = row["id"],
          is_binary(row_id),
          do: row_id

    Enum.uniq(kept ++ added)
  end

  # Incremental reads can finish while an older full/hot read is in flight.
  # Overlay every address they touched, including tombstones, before installing
  # that world's candidates and cache. A slow scan cannot resurrect old paths.
  defp overlay_discovery(state, candidates, stores, listings, fulls, cache) do
    if map_size(state.discovery_overrides) == 0 do
      {candidates, stores, listings, fulls, cache}
    else
      successful_stores = Map.keys(listings)
      combined = Map.merge(state.last_known_listings, listings)

      combined =
        Enum.reduce(state.discovery_overrides, combined, fn {store, changes}, acc ->
          Map.update(
            acc,
            store,
            overlay_rows(Map.get(state.last_known_listings, store, []), changes),
            &overlay_rows(&1, changes)
          )
        end)

      listings = Map.take(combined, successful_stores)

      fulls =
        Enum.reduce(state.discovery_overrides, fulls, fn {store, changes}, acc ->
          if Map.has_key?(acc, store),
            do: Map.update!(acc, store, &overlay_ids(&1, changes)),
            else: acc
        end)

      {candidates, stores} = Discovery.candidates(combined, state.felt_stores)

      {cache, _stats} =
        Shuttle.Poller.DocumentCache.refresh(%{state | document_cache: %{}}, candidates, stores)

      {candidates, stores, listings, fulls, cache}
    end
  end

  defp schedule_tick(%State{} = state, delay_ms) when is_integer(delay_ms) and delay_ms >= 0 do
    if is_reference(state.tick_timer_ref) do
      Process.cancel_timer(state.tick_timer_ref)
    end

    tick_token = make_ref()
    timer_ref = Process.send_after(self(), {:tick, tick_token}, delay_ms)

    %{
      state
      | tick_timer_ref: timer_ref,
        tick_token: tick_token
    }
  end

  # An act the last poll chose has ended a run: look for its successor now.
  @doc false
  def poll_again(%State{poll_check_in_progress: true} = state), do: %{state | poll_again: true}
  def poll_again(%State{} = state), do: schedule_tick(state, 0)

  @doc false
  # New watchers for the workers a crashed operation held, whose own it stopped.
  def rewatch(%State{} = state, keys) do
    Enum.reduce(state.running, state, fn {key, meta}, state ->
      if Enum.any?(worker_names(key, meta), &(&1 in keys)) and not Process.alive?(meta.pid),
        do: restart_watcher_after_failed_kill(state, fiber_address(meta), key, meta),
        else: state
    end)
  end

  defp cancel_poll_stall_timer(%State{poll_stall_timer_ref: timer_ref} = state)
       when is_reference(timer_ref) do
    Process.cancel_timer(timer_ref)
    %{state | poll_stall_timer_ref: nil, poll_stall_phase_ref: nil}
  end

  defp cancel_poll_stall_timer(%State{} = state), do: %{state | poll_stall_phase_ref: nil}

  # The store-plan task refreshes the configured list before discovery. The
  # Poller sizes the read watchdog against the returned set and each store's
  # next full/hot mode before starting the potentially long scan phase.
  defp start_poll_plan_task(parent, poll_token, %State{} = state) do
    Task.Supervisor.start_child(
      Shuttle.TaskSupervisor,
      poll_plan_task_fun(state, parent, poll_token)
    )
  catch
    :exit, reason -> {:error, reason}
  end

  # Poll reads are supervised but intentionally not linked to this GenServer:
  # the watchdog must be able to kill one wedged read without taking the
  # Poller down with it. Both the watchdog and terminate/2 reap the current phase.
  defp start_poll_read_task(parent, poll_token, %State{} = state, discovery_plan) do
    Task.Supervisor.start_child(
      Shuttle.TaskSupervisor,
      poll_read_task_fun(state, parent, poll_token, discovery_plan)
    )
  catch
    :exit, reason -> {:error, reason}
  end

  defp poll_plan_task_fun(%State{} = state, parent, poll_token) do
    inputs = Map.take(state, @poll_plan_task_inputs)

    fn ->
      result =
        try do
          stores = refreshed_felt_stores(inputs)
          plan = Discovery.plan(inputs, stores, System.system_time(:millisecond))
          {:ok, %{stores: stores, discovery_plan: plan}}
        rescue
          error -> {:error, Exception.format(:error, error, __STACKTRACE__)}
        catch
          kind, reason -> {:error, Exception.format(kind, reason, __STACKTRACE__)}
        end

      send(parent, {:poll_plan, poll_token, result})
    end
  end

  defp captured_poll_inputs!(environment) do
    case Enum.filter(environment, &match?(%{felt_stores: _}, &1)) do
      [%{felt_stores: _} = inputs] -> inputs
      [] -> raise ArgumentError, "poll task environment is missing its captured inputs"
      _ -> raise ArgumentError, "poll task environment has ambiguous captured inputs"
    end
  end

  defp poll_input_field_measurements(inputs, word_size_bytes) do
    Map.new(inputs, fn {field, value} ->
      words = :erts_debug.flat_size(value)
      {field, %{words: words, bytes: words * word_size_bytes}}
    end)
  end

  defp poll_read_task_fun(%State{} = state, parent, poll_token, discovery_plan) do
    inputs = Map.take(state, @poll_read_task_inputs)

    fn -> send(parent, {:poll_world, poll_token, poll_reads(inputs, discovery_plan)}) end
  end

  defp stop_poll_task(nil), do: :ok

  defp stop_poll_task(task_pid) when is_pid(task_pid) do
    if Process.alive?(task_pid), do: Process.exit(task_pid, :kill)
    :ok
  end

  defp stop_poll_task(%State{} = state) do
    stop_poll_task(state.poll_task_pid)
    %{state | poll_task_pid: nil}
  end

  defp schedule_poll_cycle do
    # Small delay to let any pending messages settle
    :timer.send_after(20, self(), :run_poll_cycle)
    :ok
  end

  @doc false
  def runtime_seconds(%DateTime{} = started_at, %DateTime{} = now) do
    max(0, DateTime.diff(now, started_at, :second))
  end

  def runtime_seconds(_, _), do: 0

  # Re-reads the configured host list each poll cycle, so registry or env changes
  # are picked up without a daemon restart. Runs inside the poll Task, which is
  # why the symlinked-substore walk belongs here too: `refresh_expanded_stores/0`
  # re-walks it on its own multi-minute cadence and publishes the result, leaving
  # `configured_stores/0` a pure cache read for the board's request path. No-op
  # when the caller passed an explicit :felt_stores opt.
  defp refreshed_felt_stores(%{auto_discover_felt_stores: false} = state),
    do: state.felt_stores

  defp refreshed_felt_stores(_state), do: Shuttle.FeltStores.refresh_expanded_stores()
end
