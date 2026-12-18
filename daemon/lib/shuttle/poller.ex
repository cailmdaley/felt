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

  alias Shuttle.Poller.Discovery
  alias Shuttle.Poller.Snapshot
  alias Shuttle.Poller.SessionReconciliation
  alias Shuttle.Poller.StandingRoles

  @default_poll_interval_ms 30_000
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
  # The persistent_term namespace `own_host_id/1` freezes each Poller
  # instance's identity under (keyed further by that instance's self_ref —
  # see init/1). A plain atom tag, not `__MODULE__`, so it reads unambiguously
  # in `:persistent_term.info/0` dumps.
  @own_host_pt_namespace :shuttle_own_host_id
  # The daemon-wide identity `freeze_daemon_host_id!/1` resolves once at
  # application start; per-Poller slots fall back to it.
  @daemon_host_key {@own_host_pt_namespace, :daemon}
  # How long a caller waits on a Poller call that may spawn or stop a worker
  # (dispatch, claim, kill, capture, lifecycle transitions): well past
  # GenServer's 5 s default, since a spawn on a loaded host can take seconds.
  # `config :shuttle, :dispatch_call_timeout_ms` overrides it.
  @dispatch_call_timeout_ms 30_000
  @orchestrator_state_call_timeout_ms 30_000
  @published_state_key :shuttle_poller_published_state
  # How long a change waits to be published, so a burst of transitions
  # encodes the state once. The `:publish_debounce_ms` option overrides it.
  @published_state_debounce_ms 1_000

  # Resume-loop circuit breaker. A still-active oneshot whose worker exits is
  # re-dispatched on the next poll (resuming the prior transcript on a dirty
  # death). When a worker dies almost immediately — a stale/unresumable session,
  # a wrong project_dir, a TCC-blocked cwd — that re-dispatch produces another
  # near-instant death, and the fiber churns ~every poll forever (observed: one
  # fiber resumed 125× in a day). The breaker counts CONSECUTIVE rapid exits
  # (worker lived < threshold) per fiber; after `max` it pauses autonomous
  # dispatch for a cooldown and surfaces the fiber as `blocked` so a human looks.
  # A healthy run (lived ≥ threshold) or a human force-dispatch clears the count.
  # Lifetime-based on purpose: it needs no handoff signal from the worker.
  @resume_loop_rapid_exit_threshold_ms 90_000
  @resume_loop_max_rapid_exits 5
  @resume_loop_cooldown_ms 600_000

  # The dispatch preflight (`Shuttle.Dispatcher`) refuses before anything spawns
  # when the agent's wrapper does not resolve in a login bash, or the work
  # directory is not on this host. Both are HOST CONFIG facts: re-testing them 30
  # seconds later cannot change the answer, and each retry spawns a fresh
  # `bash -l` synchronously inside this GenServer — seconds per tick on a host
  # with a heavy login profile.
  #
  # They also fall through the resume-loop breaker above, which is why they need
  # their own. That breaker counts worker EXITS, and a refused dispatch never
  # spawns a worker to exit.
  #
  # So a refusal parks the fiber, same shape as the breaker: it already surfaces
  # as `blocked`, a human force-dispatch bypasses `eligible?/2` entirely, and a
  # successful dispatch drops the entry. Shorter window than the resume loop —
  # the fix is usually a one-line config edit, and re-testing costs one probe.
  @preflight_cooldown_ms 300_000
  # How long a live worker may go without reporting its session before its run
  # is concluded.
  @session_capture_give_up_ms 1_800_000
  # How long a launched worker may go without writing its transcript before
  # its card says it is stopped at a startup prompt.
  @start_stall_ms 300_000
  @start_stall_message "The worker has written no transcript since launch, so it never began " <>
                         "its first turn: its harness is likely stopped at a startup prompt " <>
                         "Shuttle could not answer. Look at the worker's terminal and answer " <>
                         "it there."
  @dispatch_failure_cooldown_ms 300_000

  @poll_plan_task_inputs [
    :auto_discover_felt_stores,
    :felt_stores,
    :discovery,
    :full_scan_budget_ms
  ]
  @poll_read_task_inputs [
    :felt_stores,
    :discovery,
    :full_scan_timeout_ms,
    :full_scan_budget_ms,
    :full_scan_min_interval_ms,
    :last_known_listings,
    :last_full_listings,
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
      # Collisions still present in the installed cache; absent signatures clear
      # so a later recurrence is logged again.
      document_slug_collisions: MapSet.new(),
      document_cache_stats: %{hits: 0, misses: 0, evictions: 0, entries: 0},
      task_reads: %{},
      document_cache_ready: false,
      # The remote registry's last report of the fleet (`{:fleet, view}`):
      # each remote's last poll and running workers, so the thread roster can
      # tell a worker on another host from none without calling a registry
      # whose polls hold its mailbox. nil until its first report.
      fleet: nil,
      # %{uid_or_id => count} of what waits for each owned constitution's next
      # worker (`Shuttle.Threads.pending_results/2`), reported by each poll's
      # delivery task. The owner feed and the thread roster draw it on a
      # constitution with no live worker. Empty until the first report.
      pending_results: %{},
      scheduled_messages: %{},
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
      # boot and every `contract_check_interval_ms` after, and compares it to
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
      last_full_listings: %{},
      # %{store => %{id => announced_at_ms}} — fibers this daemon wrote or
      # re-read (`refresh_document/2`) that a hot scan must list although its
      # full-listing baseline predates them: a constitution created through
      # `POST /fiber/create` dispatches on the next tick, not the next full
      # scan. A full scan that started after an id's announcement retires it.
      announced_ids: %{},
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
        cache: cache,
        felt_stores: default_stores,
        running: running,
        dispatch_failures: failures,
        pending_results: pending,
        scheduled_messages: scheduled,
        pulses: pulses
      } = inputs ->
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
                notes_only_entries(server),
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
      %{notes_only_rows: rows} ->
        rows
        |> Enum.filter(fn {_store, row} -> Shuttle.ULID.valid?(row["uid"]) end)
        |> Enum.flat_map(fn {store, row} ->
          Shuttle.FiberDocuments.entries_for_fiber(store, row)
        end)
        |> Shuttle.Threads.put_orchestrators()

      _ ->
        []
    end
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

      %{entries: entries, local_live: local_live, own_host_id: own_host_id, fleet: fleet} ->
        entries =
          Shuttle.Threads.reconcile_owner_feeds(
            entries,
            own_host_id,
            fiber_stores(server),
            thread_owner_feeds()
          )

        {live, reachable} =
          Shuttle.Threads.with_fleet(local_live, own_host_id, fleet, DateTime.utc_now())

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
  daemon's primary store).
  """
  @spec capture(String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def capture(yap, opts \\ []), do: capture(Shuttle.Env.server(__MODULE__), yap, opts)

  @spec capture(GenServer.server(), String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def capture(server, yap, opts) do
    GenServer.call(server, {:capture, yap, opts}, dispatch_call_timeout_ms())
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
  @spec published_state(GenServer.server()) :: map()
  def published_state(server), do: published_lookup(server, :state_map, %{})

  @doc false
  def published_state_response(server \\ Shuttle.Env.server(__MODULE__), if_none_match \\ nil) do
    case published_lookup(server, :state_response, nil) do
      nil ->
        {:error, :unavailable}

      response ->
        age_ms = max(System.monotonic_time(:millisecond) - response.published_at_ms, 0)

        if validator_matches?(if_none_match, response.etag) do
          {:not_modified, Map.put(response, :age_ms, age_ms)}
        else
          {:ok, Map.put(response, :age_ms, age_ms)}
        end
    end
  end

  defp validator_matches?(validators, etag) do
    validators
    |> List.wrap()
    |> Enum.flat_map(&String.split(&1, ","))
    |> Enum.any?(fn validator ->
      validator = String.trim(validator)
      validator == "*" or weak_etag(validator) == weak_etag(etag)
    end)
  end

  defp weak_etag("W/" <> etag), do: etag
  defp weak_etag(etag), do: etag

  @doc false
  def published_state_metrics(server \\ Shuttle.Env.server(__MODULE__)) do
    metrics =
      published_lookup(server, :metrics, %{
        publish_count: 0,
        encode_us: 0,
        total_publish_us: 0,
        last_encode_us: 0,
        generation: 0,
        incarnation: nil,
        age_ms: nil
      })

    requests = published_lookup(server, :state_request_count, nil)
    request_count = if requests, do: :atomics.get(requests, 1), else: 0

    metrics
    |> Map.put(:state_request_count, request_count)
    |> maybe_put_publication_age()
  end

  @doc false
  def record_state_request(server \\ Shuttle.Env.server(__MODULE__)) do
    case published_lookup(server, :state_request_count, nil) do
      nil -> :ok
      requests -> :atomics.add(requests, 1, 1)
    end

    :ok
  end

  defp maybe_put_publication_age(%{published_at_monotonic_ms: at} = metrics)
       when is_integer(at) do
    Map.put(metrics, :age_ms, max(System.monotonic_time(:millisecond) - at, 0))
  end

  defp maybe_put_publication_age(metrics), do: metrics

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
      to_string(
        Keyword.get(opts, :own_host_id, :persistent_term.get(@daemon_host_key, "unresolved"))
      )

    :persistent_term.put({@own_host_pt_namespace, self_ref}, host)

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
             Shuttle.Contract.refresh(Shuttle.Contract.unchecked(), state.runner)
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
      Keyword.get_lazy(opts, :own_host_id, fn -> resolve_own_host_id(runner: runner) end)

    own_host_id = to_string(own_host_id)
    remembered = Shuttle.Poller.LocalFeed.load(own_host_id)

    # Freeze this instance's own_host_id into a persistent_term keyed by
    # its self_ref, so `own_host_id/1`'s public accessor never re-resolves
    # the identity per call — see that function's doc. Keyed
    # per-instance (not one global slot) so distinct named Pollers in the same
    # BEAM (multi-host tests) never stomp on each other's frozen identity.
    :persistent_term.put({@own_host_pt_namespace, self_ref}, own_host_id)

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

  defp boot_ring(state, {:ok, hb}),
    do: DaemonHeartbeat.push_boot(hb["boots"] || [], state.daemon_booted_at)

  defp boot_ring(state, {:error, _}), do: [state.daemon_booted_at]

  # This boot's own record, written before anything is judged: the crash-loop
  # brake counts boots from the ring on disk, so a boot that cannot record
  # itself cannot be counted, and holds.
  defp record_boot(state) do
    DaemonHeartbeat.write(state.daemon_heartbeat_file,
      booted_at: state.daemon_booted_at,
      listen: Shuttle.listen(),
      host: state.own_host_id,
      node: DaemonHeartbeat.node_name(),
      held: state.boot_quarantine,
      boots: state.daemon_boots
    )
  end

  # The boot verdict: was the incarnation before this one healthy and released?
  # Judged once, at boot, from what this daemon observes of itself (see
  # `Shuttle.DaemonHeartbeat`).
  defp judge_previous_incarnation(%State{boot_quarantine: false}, _previous, _recorded),
    do: nil

  defp judge_previous_incarnation(_state, _previous, {:error, reason}),
    do: {:hold, "could not record this boot in the daemon heartbeat (#{inspect(reason)})"}

  defp judge_previous_incarnation(%State{} = state, previous, :ok) do
    DaemonHeartbeat.verdict(previous, %{
      now_ms: state.daemon_booted_at,
      listen: Shuttle.listen(),
      host: state.own_host_id,
      node: DaemonHeartbeat.node_name()
    })
  end

  @doc false
  # Applies the boot verdict once adoption has established the live workers:
  # at boot, or at the healthy poll that completes a deferred adoption
  # (`Shuttle.Poller.SessionReconciliation`). A contract skew or a
  # reconciliation hold keeps parking fresh work on its own whatever the
  # verdict, and clears by its own route.
  def apply_boot_verdict(%State{boot_verdict: nil} = state), do: state
  def apply_boot_verdict(%State{adopted?: false} = state), do: state

  def apply_boot_verdict(%State{boot_quarantine: false} = state),
    do: %{state | boot_verdict: nil}

  def apply_boot_verdict(%State{boot_verdict: {:release, reason}} = state) do
    Logger.info("boot quarantine auto-released (#{reason}); fresh dispatch resumes")
    %{state | boot_quarantine: false, parked_launches: %{}, boot_verdict: nil}
  end

  def apply_boot_verdict(%State{boot_verdict: {:hold, reason}} = state) do
    Logger.info("boot quarantine held (#{reason}); awaiting `shuttle daemon release`")
    %{state | boot_verdict: nil}
  end

  # Record this incarnation's liveness. Best-effort by contract — the write runs
  # in a linked writer and never raises, so a misbehaving filesystem costs the
  # next boot its evidence (holding the quarantine, the safe direction) and
  # never stalls the Poller. A tick whose previous writer is still alive skips,
  # so writers never pile up behind a stalled filesystem.
  defp write_daemon_heartbeat(%State{daemon_heartbeat_writer: pid} = state)
       when is_pid(pid) do
    if Process.alive?(pid),
      do: schedule_daemon_heartbeat(state),
      else: write_daemon_heartbeat(%{state | daemon_heartbeat_writer: nil})
  end

  defp write_daemon_heartbeat(%State{} = state) do
    state |> record_daemon_heartbeat() |> schedule_daemon_heartbeat()
  end

  # One write, no rescheduling — for the tick above and for the moment a hold
  # comes off, so a restart seconds after a human release is not judged by a
  # record that still says "held".
  defp record_daemon_heartbeat(%State{} = state) do
    pid =
      DaemonHeartbeat.write_async(state.daemon_heartbeat_file,
        booted_at: state.daemon_booted_at,
        listen: Shuttle.listen(),
        host: state.own_host_id,
        node: DaemonHeartbeat.node_name(),
        held: state.boot_quarantine,
        boots: state.daemon_boots
      )

    %{state | daemon_heartbeat_writer: pid}
  end

  defp schedule_daemon_heartbeat(%State{daemon_heartbeat_interval_ms: interval} = state)
       when is_integer(interval) and interval > 0 do
    Process.send_after(self(), :write_daemon_heartbeat, interval)
    state
  end

  defp schedule_daemon_heartbeat(state), do: state

  @impl true
  # Zombie-watcher prevention: `Shuttle.WatcherSupervisor` is a GLOBAL,
  # application-scoped `DynamicSupervisor` — a watcher this Poller instance
  # started under it is NOT automatically stopped when this Poller stops (a
  # test's `start_supervised!`, `restart: :temporary`, ExUnit's on_exit
  # teardown; equally a production restart). Left running, it keeps firing
  # its heartbeat timer against a `poller:` name that's no longer registered
  # (the "poller ... not registered" warning) and keeps shelling its Runner
  # every interval — in tests, that Runner is the shared per-file MockRunner
  # Agent, so a zombie watcher from an EARLIER test competes for that Agent's
  # mailbox with whatever test is CURRENTLY running, occasionally pushing a
  # `wait_until`/`assert_eventually` ceiling past its bound under load. Stop
  # every watcher this instance tracked in `running` — same cleanup
  # `handle_worker_exit`/`remove_running` do per-entry, just for all of them
  # at once on the way out.
  def terminate(_reason, %State{} = state) do
    stop_poll_task(state.poll_task_pid)
    if state.change_task, do: Task.shutdown(state.change_task, :brutal_kill)
    if state.change_timer, do: Process.cancel_timer(state.change_timer)
    Enum.each(state.running, fn {_runtime_key, meta} -> stop_watcher(meta) end)
    :ok
  end

  @impl true
  def handle_call(_request, _from, %State{boot_hold: hold} = state) when not is_nil(hold),
    do: {:reply, {:error, {:boot_hold, hold}}, state}

  def handle_call(request, from, state) do
    transition_call(request, from, state)
    |> publish_after_transition(request)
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
    transition_info(message, state)
    |> publish_after_transition(message)
  end

  defp initialize_publication(%State{} = state) do
    table = :ets.new(:shuttle_poller_publication, [:set, :protected, read_concurrency: true])
    requests = :atomics.new(1, signed: false)
    cold_feed_logged = :atomics.new(1, signed: false)
    :ets.insert(table, [{:state_request_count, requests}, {:cold_feed_logged, cold_feed_logged}])
    incarnation = Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)
    :persistent_term.put({@published_state_key, state.self_ref}, table)
    :persistent_term.put({@published_state_key, self()}, table)

    state =
      publish_projection(%{state | published_table: table, published_incarnation: incarnation})

    %{state | published_signature: publication_signature(state)}
  end

  defp published_lookup(server, key, default) do
    ref = server_ref(server)

    try do
      table = :persistent_term.get({@published_state_key, ref})

      case :ets.lookup(table, key) do
        [{^key, value}] -> value
        _ -> default
      end
    rescue
      ArgumentError -> default
    catch
      :error, :badarg -> default
    end
  end

  defp server_ref(server) when is_pid(server), do: server
  defp server_ref(server) when is_atom(server), do: Process.whereis(server) || server
  defp server_ref(server), do: GenServer.whereis(server) || server

  defp publish_after_transition({:noreply, state}, message),
    do: {:noreply, schedule_or_publish(state, message)}

  defp publish_after_transition({:reply, reply, state}, message),
    do: {:reply, reply, schedule_or_publish(state, message)}

  defp publish_after_transition({:stop, reason, state}, _message),
    do: {:stop, reason, state}

  defp publish_after_transition({:stop, reason, reply, state}, _message),
    do: {:stop, reason, reply, state}

  defp schedule_or_publish(%State{published_table: nil} = state, _message), do: state

  defp schedule_or_publish(%State{} = state, message) do
    signature = publication_signature(state)
    reader_signature = reader_projection_signature(state)

    state =
      if reader_signature === state.published_reader_signature do
        state
      else
        state = publish_reader_projections(state)
        %{state | published_reader_signature: reader_signature}
      end

    if signature === state.published_signature do
      state
    else
      if immediate_publication?(message) do
        if state.published_timer_ref, do: Process.cancel_timer(state.published_timer_ref)
        publish_projection(%{state | published_timer_ref: nil})
      else
        if is_nil(state.published_timer_ref) do
          ref = Process.send_after(self(), :publish_state, state.publish_debounce_ms)
          %{state | published_timer_ref: ref}
        else
          state
        end
      end
    end
  end

  defp immediate_publication?(message) do
    case message do
      {:refresh_document, _} -> true
      {:refresh_created_document, _, _} -> true
      {:lifecycle_transition, _, _, _} -> true
      {:dispatch, _, _} -> true
      {:admit_inbox_launch, _} -> true
      {:claim_session, _, _, _} -> true
      {:migrate, _, _, _} -> true
      {:kill_session, _} -> true
      {:kill_terminal, _} -> true
      {:capture, _, _} -> true
      :release_boot_quarantine -> true
      {:release_boot_quarantine, _} -> true
      {:dispatched_identity, _, _, _} -> true
      {:captured_session, _, _, _, _} -> true
      {:fallback_started, _, _, _} -> true
      {:identity_capture_failed, _, _, _} -> true
      {:retry_identity, _, _} -> true
      {:retry_prepared_dispatch, _, _} -> true
      _ -> false
    end
  end

  defp publication_signature(state) do
    Map.take(state, [
      :running,
      :standing_roles,
      :scheduled_messages,
      :pulses,
      :pulse_jobs,
      :orphans,
      :fiber_store_cache,
      :document_cache,
      :notes_only_rows,
      :document_fiber_index,
      :document_cache_stats,
      :document_cache_ready,
      :document_cache_partial,
      :document_cache_refreshed_at,
      :document_cache_last_refresh_ms,
      :task_reads,
      :dispatch_failures,
      :worker_observation_seq,
      :resume_loop,
      :boot_quarantine,
      :contract_check,
      :parked_launches,
      :own_host_id,
      :felt_stores,
      :max_concurrent_workers,
      :reconciliation_hold,
      :poll_check_in_progress,
      :poll_stalls,
      :last_poll_stalled_at,
      :stall_timeout_ms,
      :full_scan_budget_ms,
      :discovery
    ])
    # Read from the runtime cache rather than the state, like the snapshot.
    |> Map.put(:rex_endpoint, Shuttle.RexEndpoint.report())
  end

  defp publish_projection(%State{} = state) do
    table = state.published_table
    generation = state.published_generation + 1
    started = System.monotonic_time(:microsecond)
    snapshot = add_poll_health(Snapshot.build_snapshot(state), state)
    state_map = Map.put(snapshot, :running_detail, Snapshot.running_detail(state))
    encode_started = System.monotonic_time(:microsecond)
    state_body = Jason.encode!(state_map)
    encoded_us = System.monotonic_time(:microsecond) - encode_started
    state = publish_reader_projections(state)
    published_at_ms = System.monotonic_time(:millisecond)
    etag = ~s(W/"#{state.published_incarnation}-#{generation}")
    publish_us = System.monotonic_time(:microsecond) - started

    metrics = %{
      incarnation: state.published_incarnation,
      generation: generation,
      publish_count: state.published_count + 1,
      encode_us: state.published_encode_us + encoded_us,
      last_encode_us: encoded_us,
      publish_us: publish_us,
      total_publish_us: state.published_publish_us + publish_us,
      published_at_monotonic_ms: published_at_ms
    }

    response = %{
      body: state_body,
      etag: etag,
      generation: generation,
      published_at_ms: published_at_ms
    }

    :ets.insert(table, [
      {:snapshot, snapshot},
      {:state_map, state_map},
      {:state_body, state_body},
      {:state_response, response},
      {:metrics, metrics}
    ])

    %{
      state
      | published_generation: generation,
        published_count: metrics.publish_count,
        published_encode_us: metrics.encode_us,
        published_publish_us: metrics.total_publish_us,
        published_signature: publication_signature(state),
        published_reader_signature: reader_projection_signature(state)
    }
  end

  defp publish_reader_projections(state) do
    table = state.published_table

    {base_entries, state} =
      if state.document_cache_ready, do: owner_feed_base(state), else: {[], state}

    state = write_local_feed(state, base_entries)
    cache_meta = document_cache_meta(state)

    previous_ready = published_lookup(self(), :feed_ready, nil)

    if state.document_cache_ready or previous_ready == true do
      case published_lookup(self(), :cold_feed_logged, nil) do
        nil -> :ok
        logged -> :atomics.put(logged, 1, 0)
      end
    end

    feed_inputs = %{
      entries: base_entries,
      notes_only_rows: state.notes_only_rows,
      last_known: state.local_feed,
      cache: cache_meta,
      felt_stores: state.felt_stores,
      running: state.running,
      dispatch_failures: state.dispatch_failures,
      pending_results: state.pending_results,
      scheduled_messages: state.scheduled_messages,
      pulses: pulse_rows(state),
      unreadable: unreadable_entries(state)
    }

    binding = session_bindings()

    worker_entries =
      Enum.map(state.running, fn {runtime_key, worker} ->
        uid = metadata_uid(worker)
        fiber_id = fiber_address(worker)
        fiber_document = cached_fiber(state, fiber_id) || cached_fiber(state, uid) || %{}
        fiber = Map.take(fiber_document, ["shuttle"])
        uuid = worker_session_uuid(worker, fiber_document)
        current_uuid = if is_binary(uuid), do: Shuttle.SessionBinding.current(binding, uuid)
        tasks = get_in(state.task_reads, [current_uuid, :tasks]) || []

        receiver =
          case {worker[:context_epoch], worker[:context_address]} do
            {epoch, address} when is_integer(epoch) and is_binary(address) ->
              {:ok, address, epoch}

            _ ->
              {:error, :authority_unknown}
          end

        projection = %{worker: worker, fiber: fiber, receiver: receiver, tasks: tasks}
        canonical_aliases = [fiber_id, uid, fiber_document["id"]]
        fallback_aliases = [fiber_document["slug"]]
        {runtime_key, projection, canonical_aliases, fallback_aliases}
      end)

    # A runtime key always wins when one worker's slug happens to equal another
    # worker's key. Fiber identifiers then win over slug fallbacks.
    worker_views =
      Map.new(worker_entries, fn {runtime_key, projection, _, _} -> {runtime_key, projection} end)

    worker_views =
      Enum.reduce(worker_entries, worker_views, fn {_key, projection, canonical_aliases, _},
                                                   views ->
        Enum.reduce(canonical_aliases, views, fn alias_id, aliases ->
          if is_binary(alias_id) and alias_id != "" do
            Map.put_new(aliases, alias_id, projection)
          else
            aliases
          end
        end)
      end)

    worker_views =
      Enum.reduce(worker_entries, worker_views, fn {_key, projection, _, fallback_aliases},
                                                   views ->
        Enum.reduce(fallback_aliases, views, fn alias_id, aliases ->
          if is_binary(alias_id) and alias_id != "" do
            Map.put_new(aliases, alias_id, projection)
          else
            aliases
          end
        end)
      end)

    fiber_view_objects =
      Enum.map(state.document_fiber_index, fn {fiber_id, fiber} ->
        {{:fiber_view, fiber_id}, Map.take(fiber, ["shuttle"])}
      end)

    old_fiber_keys =
      Enum.map(:ets.match_object(table, {{:fiber_view, :_}, :_}), &elem(&1, 0))

    new_fiber_keys = MapSet.new(Enum.map(fiber_view_objects, &elem(&1, 0)))

    :ets.insert(
      table,
      [
        {:feed_inputs, feed_inputs},
        {:feed_ready, state.document_cache_ready},
        {:thread_inputs, published_thread_inputs(state)},
        {:fiber_stores, published_fiber_stores(state)},
        {:parked_index, Snapshot.parked_index(state.parked_launches)},
        {:worker_views, worker_views}
      ] ++ fiber_view_objects
    )

    Enum.each(old_fiber_keys, fn key ->
      if not MapSet.member?(new_fiber_keys, key), do: :ets.delete(table, key)
    end)

    state
  end

  # The local feed on disk follows the owner feed once a listing has succeeded
  # (`document_cache_refreshed_at`, set only by a complete successful listing);
  # until then the remembered rows stay served and the file keeps them, so a
  # failed first listing cannot erase them. Writes run off the Poller in a
  # task, one at a time, coalesced by `Shuttle.Poller.LocalFeed.offer/2`. The
  # feed is offered on every reader publication and every poll, so a failed
  # write is retried by the next poll even when nothing it shows has changed.
  defp offer_local_feed(%State{document_cache_ready: true} = state) do
    {base, state} = owner_feed_base(state)
    write_local_feed(state, base)
  end

  defp offer_local_feed(state), do: state

  defp write_local_feed(%State{document_cache_refreshed_at: nil} = state, _base), do: state

  defp write_local_feed(%State{own_host_id: host} = state, base) do
    Shuttle.Poller.LocalFeed.submit(host, base)
    %{state | local_feed: []}
  end

  defp published_fiber_stores(state) do
    for {_key, %{entry: %{fiber: %{"uid" => uid}, felt_store: store}}} <- state.document_cache,
        is_binary(uid),
        into: %{},
        do: {uid, store}
  end

  defp published_thread_inputs(%State{document_cache_ready: false}), do: {:error, :cold}

  defp published_thread_inputs(state) do
    entries =
      Enum.map(state.document_cache, fn {_key, cached} ->
        pending_entry(cached.entry, state.pending_results)
      end)
      |> Shuttle.Pulse.stamp(pulse_rows(state))
      |> stamp_runtime(state.running)
      |> Snapshot.put_dispatch_errors(state.dispatch_failures)

    %{
      entries: entries,
      local_live: MapSet.new(Map.keys(state.running)),
      own_host_id: state.own_host_id,
      fleet: state.fleet
    }
  end

  defp log_cold_feed_once(server, %{state: "cold"}) do
    case published_lookup(server, :cold_feed_logged, nil) do
      nil ->
        :ok

      logged ->
        if :atomics.compare_exchange(logged, 1, 0, 1) == :ok do
          Logger.info("owner feed served from COLD document cache (poll not yet warmed)")
        end
    end
  end

  defp log_cold_feed_once(_server, _cache), do: :ok

  defp published_worker_view(server, fiber_id) do
    server
    |> published_lookup(:worker_views, %{})
    |> Map.get(fiber_id)
  end

  defp reader_projection_signature(state) do
    state
    |> Map.take([
      :running,
      :document_cache,
      :notes_only_rows,
      :document_fiber_index,
      :document_cache_ready,
      :document_cache_partial,
      :document_cache_refreshed_at,
      :document_cache_last_refresh_ms,
      :document_cache_stats,
      :task_reads,
      :pending_results,
      :scheduled_messages,
      :pulses,
      :pulse_jobs,
      :fleet,
      :parked_launches,
      :felt_stores,
      :own_host_id
    ])
    |> Map.put(:unreadable, unreadable_entries(state))
  end

  defp transition_info({:deliver_thread_results, entries, own_host, callers}, state) do
    poller = self()

    Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
      Shuttle.Env.adopt_callers(callers)
      routing = Shuttle.Threads.deliver_results(entries, own_host)
      {counts, scheduled} = Shuttle.Threads.pending_results(entries, own_host, routing)
      send(poller, {:pending_results, counts, scheduled})
    end)

    {:noreply, state}
  end

  defp transition_info(:publish_state, state) do
    state = %{state | published_timer_ref: nil}

    if publication_signature(state) === state.published_signature do
      {:noreply, state}
    else
      {:noreply, publish_projection(state)}
    end
  end

  defp transition_info({:dispatched_identity, fiber_id, token, uuid}, state) do
    case running_worker(state, fiber_id) do
      %{identity_token: ^token} when not is_nil(token) ->
        key = running_key(state, fiber_id)

        {:noreply, put_running(state, key, Map.put(state.running[key], :session_uuid, uuid))}

      _ ->
        {:noreply, state}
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
  # fails leaves the worker tracked, and the next retry tries again.
  defp transition_info({:identity_capture_failed, fiber_id, token, reason}, state) do
    case running_worker(state, fiber_id) do
      %{identity_token: ^token, session_uuid: nil} = worker when not is_nil(token) ->
        give_up_ms = Shuttle.Env.app(:session_capture_give_up_ms, @session_capture_give_up_ms)

        if DateTime.diff(DateTime.utc_now(), worker.started_at, :millisecond) >= give_up_ms do
          {:noreply, abandon_unattributed_worker(state, fiber_id, worker, token, reason)}
        else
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

  defp transition_info(:check_contract, state) do
    contract = Shuttle.Contract.refresh(state.contract_check, state.runner)
    next = schedule_contract_check(%{state | contract_check: contract})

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
    state = recover_migrations(state)

    if state.reconciliation_hold do
      {:noreply, schedule_tick(state, state.poll_interval_ms)}
    else
      Enum.each(state.running, fn {_, meta} -> stop_watcher(meta) end)
      state = SessionReconciliation.adopt_orphans(%{state | running: %{}})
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
      |> schedule_tick(state.poll_interval_ms)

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
    do: {:noreply, %{state | pending_results: counts, scheduled_messages: scheduled}}

  defp transition_info({:fleet, fleet}, state) when is_map(fleet),
    do: {:noreply, %{state | fleet: fleet}}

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

  # A no-op: its reply means every earlier transition has been handled and its
  # reader projections published.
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

  defp transition_call({:cached_fiber_documents, opts}, _from, state) do
    # Serve-from-cache-ALWAYS: this reply is a pure read of GenServer state, so
    # it never blocks on the filesystem. A cold cache (before the first poll
    # warms it) returns an empty feed with `cache.state == "cold"` rather than an
    # error — the request path stays microsecond-fast on a slow filesystem and
    # the viewer renders "warming" from the metadata instead of falling through
    # to a live `felt ls` that could stall 5-12s on an overloaded login node.
    #
    # Owner-only kanban feed: the document cache holds every shuttle fiber
    # PHYSICALLY ROOTED in a configured store, which includes fibers pinned to
    # another host's `shuttle.host:`. The feed serves strictly this daemon's
    # owned rows (the same predicate the direct FiberDocuments path applies), so
    # a viewer reading us as a remote origin gets only what we own — no
    # peer-mirror rows to merge or elect.
    #
    # `owner_feed_base/1` memoizes the filter+sort against `document_cache`'s own
    # identity, so a request reuses it in O(1) whenever `document_cache` hasn't
    # changed since the last request. Only the cheap runtime overlay
    # (`stamp_runtime/3`, a no-op when nothing is running) runs fresh every time.
    {entries, state} =
      if state.document_cache_ready do
        {base, state} = owner_feed_base(state)

        {base
         |> Shuttle.Pulse.stamp(pulse_rows(state))
         |> stamp_runtime(state.running)
         |> Snapshot.put_dispatch_errors(state.dispatch_failures)
         |> stamp_pending_results(state), state}
      else
        {[], state}
      end

    stores = Keyword.get(opts, :felt_stores, state.felt_stores)
    cache_meta = document_cache_meta(state)

    {:reply,
     {:ok,
      Shuttle.FiberDocuments.envelope(stores, entries, cache_meta, unreadable_entries(state))},
     state}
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

  defp transition_call({:session_uuid, fiber_id}, _from, state) do
    worker = running_worker(state, fiber_id)
    {:reply, worker_session_uuid(worker, cached_fiber(state, fiber_id)), state}
  end

  # The address and epoch the receiver record committed. Delivery uses that
  # address rather than re-resolving one from the registry, so a registry
  # entry vanishing under a live worker cannot make its own epoch superseded.
  defp transition_call({:context_receiver, fiber_id}, _from, state) do
    reply =
      case running_worker(state, fiber_id) do
        nil ->
          {:error, :no_worker}

        %{context_epoch: epoch, context_address: address}
        when is_integer(epoch) and is_binary(address) ->
          {:ok, address, epoch}

        _ ->
          {:error, :authority_unknown}
      end

    {:reply, reply, state}
  end

  defp transition_call({:live_worker, fiber_id}, _from, state) do
    reply =
      case running_worker(state, fiber_id) do
        nil ->
          nil

        worker ->
          id = Map.get(worker, :fiber_id) || fiber_id

          fiber =
            case fetch_fiber_full(id, state) do
              {:ok, fiber} -> fiber
              {:error, _} -> cached_fiber(state, id)
            end

          %{
            session: worker.session,
            session_uuid: worker_session_uuid(worker, fiber),
            cli: worker_cli(worker, fiber)
          }
      end

    {:reply, reply, state}
  end

  defp transition_call({:worker_status, fiber_id}, _from, state) do
    # `running_worker` resolves a uid or slug input through `running_key`'s scan.
    {:reply, running_worker(state, fiber_id), state}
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
    {reply, state} = stop_worker(state, fiber_id)
    {:reply, reply, state}
  end

  defp transition_call({:kill_terminal, name}, _from, state) do
    case Enum.find(state.running, fn {_key, meta} -> meta.session == name end) do
      {key, meta} ->
        {reply, state} = stop_worker(state, fiber_address(meta), nil, key)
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
    felt_store = Keyword.get(opts, :felt_store) || List.first(state.felt_stores)

    # Guard rather than fetch!: a malformed call (or no configured store) must
    # fail the request, not crash the Poller (and its in-memory running map).
    work_dir = Keyword.get(opts, :work_dir)

    cond do
      not (is_binary(work_dir) and work_dir != "") ->
        {:reply, {:error, :work_dir_required}, state}

      not is_binary(felt_store) ->
        {:reply, {:error, :no_felt_stores}, state}

      true ->
        result =
          Dispatcher.capture(yap,
            runner: state.runner,
            work_dir: work_dir,
            felt_store: felt_store,
            agent: Keyword.get(opts, :agent),
            effort: Keyword.get(opts, :effort),
            chrome: Keyword.get(opts, :chrome) == true,
            host: state.own_host_id
          )

        {:reply, result, state}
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
  defp resolve_identity(%State{} = state, identifier) when is_binary(identifier) do
    case running_key(state, identifier) do
      nil ->
        case Map.get(state.uid_slug_index, identifier) do
          slug when is_binary(slug) ->
            {identifier, slug}

          _ ->
            case Shuttle.FeltStores.resolve_fiber(identifier, state.felt_stores) do
              {:ok, %{fiber_id: slug} = resolved} ->
                cond do
                  Shuttle.FeltStores.notes_only_store(resolved.path) -> {identifier, identifier}
                  resolved.uid in [nil, ""] -> {slug, slug}
                  true -> {resolved.uid, slug}
                end

              _ ->
                {identifier, identifier}
            end
        end

      runtime_key ->
        {runtime_key, fiber_address(Map.get(state.running, runtime_key))}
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
  def running_key(%State{} = state, fiber_id) when is_binary(fiber_id) do
    if Map.has_key?(state.running, fiber_id) do
      fiber_id
    else
      Enum.find_value(state.running, fn {key, metadata} ->
        if fiber_id in [fiber_address(metadata), metadata_uid(metadata)], do: key
      end)
    end
  end

  def running_key(_, _), do: nil

  # Read the harness from the worker or its resolved agent recipe.
  defp worker_cli(worker, fiber) do
    Map.get(worker || %{}, :context_harness) ||
      (fiber && get_in(fiber, ["shuttle", "resolved", "agent", "cli"]))
  end

  defp worker_session_uuid(worker, fiber) do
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

  defp running_worker(%State{} = state, fiber_id) do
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
    {candidates, store_map, store_listings, full_listings, discovery} =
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
       full_listings: full_listings,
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
           full_listings: full_listings,
           discovery: discovery,
           document_cache: document_cache,
           document_cache_stats: document_cache_stats,
           document_cache_refresh_ms: document_cache_refresh_ms
         } = world
       ) do
    {candidates, new_store_map, store_listings, full_listings, document_cache} =
      overlay_discovery(
        state,
        candidates,
        new_store_map,
        store_listings,
        full_listings,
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
        last_full_listings:
          state.last_full_listings |> Map.merge(full_listings) |> Map.take(felt_stores),
        announced_ids:
          state.announced_ids
          |> Discovery.retire_announced_ids(full_listings, discovery)
          |> Map.take(felt_stores),
        discovery: discovery
    }

    log_unreadable(previous_state, state)
    state = reconcile(state, sessions, listings_ok?)

    standing_roles = StandingRoles.standing_roles_from_candidates(candidates)
    Shuttle.FiberAddresses.put_polled(polled_addresses(candidates, new_store_map))

    state = install_document_cache(state, document_cache)

    state = %{
      state
      | fiber_store_cache: merge_fiber_stores(state.fiber_store_cache, new_store_map),
        notes_only_rows: Discovery.notes_only(state.last_known_listings, felt_stores),
        # Rebuilt (not merged) each poll so a rename or delete can't leave a
        # stale uid→slug entry; an as-yet-unseen uid falls through to felt.
        uid_slug_index: build_uid_slug_index(candidates),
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
          # Slots full, no quarantine: nothing to park, nothing to dispatch.
          {[], %{state | parked_launches: %{}}}
      end

    # Two fibers sharing a project_dir both survive the eligibility sweep (it is
    # pure — it never looks at the filesystem), so the project_dir check runs
    # inside `do_dispatch_fiber/3`, once per fiber actually being dispatched.
    # Both may take the same checkout: workers sharing a project_dir is
    # allowed, and shuttle has no opinion about it.
    state =
      Enum.reduce(dispatchable, state, fn fiber, state_acc ->
        if available_slots(state_acc) <= 0 do
          state_acc
        else
          dispatch_pulse_or_work(state_acc, fiber)
        end
      end)
      |> deliver_pulses(candidates)

    {state, procs}
  end

  # A due pulse tick, like a due standing occurrence, is a schedule the human
  # installed: the boot quarantine does not hold it. A contract skew or a
  # reconciliation hold does.
  @doc false
  def pulse_rows(state),
    do:
      Shuttle.Pulse.rows(
        state.pulses,
        not state.contract_check.ok or not is_nil(state.reconciliation_hold)
      )

  defp persist_pulses(state, pulses) when state.pulses == pulses, do: state

  defp persist_pulses(state, pulses) do
    case Shuttle.Pulse.save(pulses) do
      :ok -> %{state | pulses: pulses}
      _ -> state
    end
  end

  defp reconcile_pulses(state, candidates) do
    now = DateTime.utc_now()
    sending_keys = Enum.map(state.pulse_jobs, fn {_, {key, _}} -> key end)

    pulses =
      state.pulses
      |> Shuttle.Pulse.reconcile(candidates, state.own_host_id, now)
      |> Shuttle.Pulse.observe(candidates, session_activity(), sending_keys, now)

    persist_pulses(state, pulses)
  end

  defp dispatch_pulse_or_work(state, fiber) do
    now = DateTime.utc_now()
    row = state.pulses[runtime_key_for_fiber(fiber)]

    held? = not state.contract_check.ok or not is_nil(state.reconciliation_hold)

    cond do
      # A tempered session's successor is fresh work, which a hold never starts.
      held? and Shuttle.Pulse.tempered_session?(fiber) ->
        state

      is_map(row) and row["pending"] ->
        # Restore the conversation containing an already delivered or queued tick quietly.
        {next, _} = do_dispatch_fiber(state, fiber, resume_mode: "pulse")
        next

      held? ->
        # The eligibility/quarantine gates have authorized this quiet restoration.
        {next, _} = do_dispatch_fiber(state, fiber)
        next

      Shuttle.Pulse.window_reset_due?(fiber, row, now) ->
        start_pulse_window(state, fiber, now)

      # The tick after a tempered session starts the next session fresh. The
      # tick is consumed only by a launch, so a failed one retries; a tick due
      # outside its window is skipped.
      Shuttle.Pulse.due?(row, now) and Shuttle.Pulse.tempered_session?(fiber) ->
        key = runtime_key_for_fiber(fiber)

        if Shuttle.Pulse.in_window?(Shuttle.Pulse.config(fiber).window, now) do
          case do_dispatch_fiber(state, fiber, resume_mode: "fresh") do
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
              fiber_address(fiber),
              Shuttle.Pulse.message(row, now),
              Shuttle.Pulse.message_id(runtime_key_for_fiber(fiber), row),
              "shuttle",
              fn _entry ->
                case do_dispatch_fiber(next, fiber,
                       resume_mode: "pulse",
                       user_message: Shuttle.Pulse.message(row, now)
                     ) do
                  {state, {:ok, _}} -> {:ok, state}
                  {state, error} -> {:error, {state, error}}
                end
              end,
              source: "pulse",
              entry: %{fiber: fiber, felt_store: owning_store(fiber_address(fiber), next)}
            )

          case result do
            {:ok, state} ->
              persist_pulses(
                state,
                Shuttle.Pulse.delivered(state.pulses, runtime_key_for_fiber(fiber), now)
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
        {next, _} = do_dispatch_fiber(state, fiber)
        next
    end
  end

  defp deliver_pulses(state, candidates) do
    now = DateTime.utc_now()

    if not state.contract_check.ok or state.reconciliation_hold do
      state
    else
      Enum.reduce(candidates, state, fn fiber, acc ->
        key = runtime_key_for_fiber(fiber)
        row = acc.pulses[key]
        worker = running_worker(acc, fiber_address(fiber))
        sending? = Enum.any?(acc.pulse_jobs, fn {_, {job_key, _}} -> key == job_key end)

        if worker && not sending? && Shuttle.Pulse.due?(row, now) do
          if Shuttle.Pulse.window_reset_due?(fiber, row, now) do
            if pulse_idle?(acc, worker, fiber),
              do: start_pulse_window(acc, fiber, now),
              else: acc
          else
            pulses = Shuttle.Pulse.advance(acc.pulses, fiber, now)
            next = persist_pulses(acc, pulses)

            if next.pulses == pulses and pulse_idle?(next, worker, fiber) and
                 Shuttle.Pulse.in_window?(Shuttle.Pulse.config(fiber).window, now) do
              uuid = worker_session_uuid(worker, fiber)
              cli = worker_cli(worker, fiber)

              payload = %{
                "address" => Shuttle.Messaging.address("local", cli, uuid),
                "text" => Shuttle.Pulse.message(row, now),
                "from" => "shuttle",
                "wake" => true,
                "idle_only" => true,
                "message_id" => Shuttle.Pulse.message_id(key, row)
              }

              # Claude's native inbox defers a race with a new turn. Keep one durable
              # reservation until a later idle event, including across daemon restarts.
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
                      fiber_address(fiber),
                      payload["text"],
                      payload["message_id"],
                      "shuttle",
                      fn _entry ->
                        case Shuttle.Env.app(:pulse_sender) do
                          sender when is_function(sender, 1) -> sender.(payload)
                          _ -> Shuttle.Messaging.send_recorded(payload)
                        end
                      end,
                      source: "pulse",
                      entry: %{
                        fiber: fiber,
                        felt_store: owning_store(fiber_address(fiber), reserved_state)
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

  defp start_pulse_window(state, fiber, now) do
    fiber_id = fiber_address(fiber)
    worker = running_worker(state, fiber_id)
    live = worker || live_session_for_fiber(state, fiber_id, fiber["uid"])

    if live && not pulse_idle?(state, worker, fiber) do
      state
    else
      replace_pulse_session(state, fiber, now)
    end
  end

  defp replace_pulse_session(state, fiber, now) do
    fiber_id = fiber_address(fiber)

    with {:ok, next} <- cut_open_session(state, fiber_id, fiber["uid"]) do
      if running_worker(next, fiber_id) do
        next
      else
        {next, result} = do_dispatch_fiber(next, fiber, resume_mode: "fresh")

        if match?({:ok, _}, result) do
          pulses = next.pulses |> Shuttle.Pulse.advance(fiber, now)
          persist_pulses(next, Shuttle.Pulse.delivered(pulses, runtime_key_for_fiber(fiber), now))
        else
          next
        end
      end
    else
      {:error, _reason, next} -> next
    end
  end

  defp pulse_idle?(state, worker, fiber) do
    uuid = worker_session_uuid(worker, fiber)

    is_binary(uuid) and
      at_rest?(uuid, worker_cli(worker, fiber), get_in(state.task_reads, [uuid, :tasks]) || [])
  end

  # When the fiber's tracked worker ended the turn it rests in (unix ms), or
  # nil while it works, holds an open task, or has no worker or reported turn.
  # A live worker whose run began longer ago than the activity window
  # (`Shuttle.WaitingTracker.max_age_ms/0`) and that has no turn on record has
  # reported nothing in that window: it rests, since at least its dispatch.
  @doc false
  def idle_since(%State{} = state, fiber) do
    worker = running_worker(state, fiber_address(fiber))
    uuid = worker && worker_session_uuid(worker, fiber)
    tasks = get_in(state.task_reads, [uuid, :tasks]) || []

    case worker && session_activity()[uuid] do
      nil when is_map(worker) ->
        quiet_run_since(worker, fiber, tasks)

      %{phase: "waiting", since: since} when is_integer(since) ->
        if pulse_idle?(state, worker, fiber),
          do: max(since, worker_start_floor_ms(worker, fiber))

      _ ->
        nil
    end
  end

  defp orchestrator_idle_state(nil, fiber, _tasks, _now_ms) do
    uuid = get_in(fiber, ["shuttle", "runtime", "session_uuid"])

    case is_binary(uuid) && session_activity()[uuid] do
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
          iso_to_unix_ms(get_in(fiber, ["shuttle", "runtime", "dispatched_at"])) || 0

        handed_off_ms =
          if get_in(fiber, ["shuttle", "runtime", "thread_exit_verb"]) == "handed off",
            do: iso_to_unix_ms(get_in(fiber, ["shuttle", "runtime", "handed_off_at"])) || 0,
            else: 0

        {:idle, max(event_ms, max(dispatched_ms, handed_off_ms)), nil}
    end
  end

  defp orchestrator_idle_state(worker, fiber, tasks, now_ms) when is_map(worker) do
    uuid = worker_session_uuid(worker, fiber)
    cli = worker_cli(worker, fiber)

    if is_binary(uuid) do
      current_uuid = Shuttle.SessionBinding.current(session_bindings(), uuid)

      case session_activity()[current_uuid] do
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

  defp turn_state(uuid, cli, tasks) do
    phase = get_in(session_activity(), [uuid, :phase])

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

      # A turn no hook has reported counts as idle where a message is typed
      # into the terminal, since typed input queues behind a running turn.
      Shuttle.Harness.idle_signal?(cli) and
          (phase == "waiting" or
             (is_nil(phase) and Shuttle.Harness.call(cli, :takes_paste?, [], false))) ->
        :idle

      true ->
        :unknown
    end
  end

  defp pulse_delivered?({:ok, status, receipt}),
    do: status < 300 and receipt["status"] in ["accepted", "submitted", "queued"]

  defp pulse_delivered?(_), do: false

  defp pulse_rejected?({:ok, _status, %{"status" => "rejected"}}), do: true
  defp pulse_rejected?({:error, _status, _reason}), do: true
  defp pulse_rejected?({:error, {:inbox_record, _}}), do: true
  defp pulse_rejected?({:error, {:fiber_not_found, _}}), do: true
  defp pulse_rejected?(_), do: false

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
  defp owner_feed_base(%State{owner_feed_cache: {cache, base}, document_cache: cache} = state) do
    {base, state}
  end

  defp owner_feed_base(%State{document_cache: document_cache, own_host_id: own_host_id} = state) do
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
        document_slug_collisions: document_slug_collisions
    }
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

  defp pending_entry(entry, pending),
    do:
      Map.put(
        entry,
        :pending_results,
        Map.get(pending, entry.fiber["uid"] || entry.fiber["id"], 0)
      )

  defp stamp_runtime(entries, running) when map_size(running) == 0, do: entries

  defp stamp_runtime(entries, running) do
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
    worker = Map.put(worker, :session_uuid, present_string(facts["session_uuid"]))

    case facts["harness"] do
      harness when is_binary(harness) ->
        Map.put(worker, :context_harness, Shuttle.Harness.normalize(harness))

      _ ->
        worker
    end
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
  # until a transcript or turn event appears.
  defp note_start_stalls(state) do
    now = DateTime.utc_now()
    activity = session_activity()

    running =
      Map.new(state.running, fn {key, meta} ->
        fiber = cached_fiber(state, fiber_address(meta)) || Map.get(meta, :run_observation)
        uuid = worker_session_uuid(meta, fiber)
        cli = worker_cli(meta, fiber)

        cond do
          not is_binary(uuid) or Map.get(meta, :transcript_seen) == uuid or
              Map.get(meta, :quiet_resume, false) ->
            {key, meta}

          worker_began?(uuid, cli, meta, activity) ->
            {key, meta |> Map.put(:transcript_seen, uuid) |> Map.delete(:start_stall)}

          true ->
            answer_startup_prompt(state.runner, meta.session, Shuttle.Harness.module(cli))

            if DateTime.diff(now, meta.started_at, :millisecond) >=
                 Shuttle.Env.app(:start_stall_ms, @start_stall_ms),
               do: {key, Map.put(meta, :start_stall, @start_stall_message)},
               else: {key, meta}
        end
      end)

    %{state | running: running}
  end

  defp answer_startup_prompt(runner, session, harness) do
    if harness && function_exported?(harness, :startup_answer, 1) do
      Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
        case Shuttle.Terminal.answer_startup(runner, session, harness) do
          :answered -> Logger.info("Answered #{harness.name()}'s startup prompt in #{session}")
          :none -> :ok
          error -> Logger.warning("Startup prompt in #{session} unanswered: #{inspect(error)}")
        end
      end)
    end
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

    Enum.reduce(state.running, state, fn {key, meta}, state ->
      if Map.get(meta, :dispatch_mirror_pending) do
        state
      else
        fiber_id = fiber_address(meta)
        fiber = cached_fiber(state, fiber_id) || Map.get(meta, :run_observation)
        anchor = worker_session_uuid(meta, fiber)
        cli = worker_cli(meta, fiber)
        exclude = other_worker_sessions(state, binding, key)

        current =
          reconcile_worker_session(binding, activity, meta, anchor, cli, exclude, procs)

        mirror = fiber && Shuttle.Continuation.resumable_session_id(fiber)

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
      end
    end)
  end

  defp other_worker_sessions(state, binding, self_key) do
    Enum.reduce(state.running, MapSet.new(), fn
      {^self_key, _meta}, acc ->
        acc

      {_other_key, other_meta}, acc ->
        other_fiber =
          cached_fiber(state, fiber_address(other_meta)) || Map.get(other_meta, :run_observation)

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

  defp refresh_worker_document(state, fiber_id) do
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

  defp consume_dispatched_identity(state, fiber_id, identity_token) do
    receive do
      {:dispatched_identity, ^fiber_id, ^identity_token, uuid} ->
        {:noreply, state} =
          transition_info({:dispatched_identity, fiber_id, identity_token, uuid}, state)

        state
    after
      0 -> state
    end
  end

  defp read_worker_tasks(state) do
    binding = session_bindings()
    fiber_index = Shuttle.Poller.DocumentCache.index(state.document_cache)

    Enum.reduce(state.running, %{}, fn {_key, meta}, reads ->
      fiber = Map.get(fiber_index, fiber_address(meta))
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

  defp refresh_document_entry(%State{} = state, fiber_id, stores \\ nil) do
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

  # One :info line per refresh: store count, entry/hit/miss counts, rebuild
  # duration, and the cold→fresh transition (the pre-update `state` still reads
  # cold on the warming tick). This is the operator's window into the owner-feed
  # cache without shelling into the daemon.
  defp log_document_cache_refresh(%State{} = state, stats, refresh_ms) do
    transition = if state.document_cache_ready, do: "", else: " cold→fresh"

    Logger.info(
      "document cache refresh#{transition}: stores=#{length(state.felt_stores)} " <>
        "entries=#{Map.get(stats, :entries, 0)} hits=#{Map.get(stats, :hits, 0)} " <>
        "misses=#{Map.get(stats, :misses, 0)} refresh_ms=#{refresh_ms}"
    )
  end

  # The autonomous-tick eligibility filter: the shared `eligible?` predicate,
  # uniform across kinds. Force-dispatch bypasses it entirely.
  defp filter_eligible(candidates, state) do
    Enum.filter(candidates, &eligible?(&1, state))
  end

  # Durable interrupted-worker markers authorize restoration across daemon
  # restarts when the conversation's transcript is present on this host;
  # otherwise (e.g. a re-homed constitution) it parks as fresh work.
  # Dispatcher re-fetches the fiber before restoring its conversation.
  # Fresh work stays parked; due standing runs and due pulse ticks carry
  # scheduled authorization.
  defp park_autonomous_launches(dispatchable, %State{} = state) do
    now = DateTime.utc_now()

    # A due standing constitution also flows through the boot quarantine: its cron
    # occurrence is a fixed-time authorization the human already gave, and a
    # restart that happens to straddle 09:00 must not silently eat the run
    # (the schedule is bounded — one occurrence, never a stale backlog). A due
    # pulse tick is the same kind of authorization and flows through too.
    # Contract skew is the exception: there every shelled write is suspect,
    # so the role holds like everything else until a contract check matches.
    # A tempered seat it saw running has no conversation to restore: its next
    # session is fresh work, authorized only by its due tick.
    {resume, fresh} =
      Enum.split_with(dispatchable, fn fiber ->
        key = runtime_key_for_fiber(fiber)

        (MapSet.member?(state.was_running, key) and not Shuttle.Pulse.tempered_session?(fiber)) or
          (state.contract_check.ok and
             ((not standing?(fiber) and Shuttle.Continuation.restoration?(fiber)) or
                StandingRoles.standing_role_due?(fiber) or
                Shuttle.Pulse.due?(state.pulses[key], now)))
      end)

    inbox =
      for {key, %{inbox: true} = entry} <- state.parked_launches,
          not Map.has_key?(state.running, key),
          into: %{},
          do: {key, entry}

    parked =
      Map.new(fresh, fn fiber ->
        key = runtime_key_for_fiber(fiber)

        {key,
         Map.get(state.parked_launches, key) ||
           %{fiber_id: fiber_address(fiber), uid: metadata_uid(fiber), parked_at: now}}
      end)

    {resume, %{state | parked_launches: Map.merge(inbox, parked)}}
  end

  # A STANDING (cron-driven) constitution's exit concludes its run and leaves it
  # armed for the next tick; a oneshot's exit leaves it to the poll loop.
  defp standing?(fiber), do: fiber_kind(fiber) == "standing"

  # PURE — fiber frontmatter and in-memory runtime maps only. Every gate that
  # needs the filesystem (only one: does the project_dir exist) lives in
  # `do_dispatch_fiber/3`, which runs only for a fiber that is actually being
  # dispatched. That is the whole TCC story: a project_dir
  # hosted in a macOS file provider (iCloud Drive, `~/Library/CloudStorage`)
  # raises an un-grantable "access data from other apps" prompt on every touch,
  # so a fiber the poller merely LOOKS at each tick must never be touched at
  # all — however many ticks it sits there, parked, closed, or refused.
  defp eligible?(fiber, state) do
    shuttle = Map.get(fiber, "shuttle")
    status = Map.get(fiber, "status", "")
    fiber_id = Map.get(fiber, "id", "")

    cond do
      # Must target this daemon. Exactly `block.host == own_host_id`; an
      # absent host is unowned and ineligible everywhere (no wildcard, no
      # "local" default).
      not host_owned?(shuttle, state.own_host_id) ->
        false

      # The file no longer parses: this row is the last one read
      # (`Discovery.carry_unreadable/2`), and a launch would work from it.
      Discovery.unreadable?(fiber) ->
        false

      # `status: active` is the SOLE dispatch gate. A fiber is shuttle-managed
      # iff it carries a shuttle: block;
      # it dispatches iff status is active. `open` is a draft/paused (not
      # dispatched); `closed` is awaiting review or a verdict. A standing
      # constitution stays active between runs; paused (`open`) or retired
      # (`closed`), it does not dispatch. An existing tempered verdict is never
      # automatically cleared.
      status != "active" ->
        false

      # A live worker serves a standing constitution's due occurrence; an idle
      # unscheduled run was already ended this poll
      # (`StandingRoles.conclude_idle_unscheduled_runs/2`).
      tracked?(state, fiber_id, runtime_key_for_fiber(fiber)) ->
        false

      Shuttle.Pulse.dormant_wait?(
        fiber,
        state.pulses[runtime_key_for_fiber(fiber)],
        DateTime.utc_now()
      ) ->
        false

      # Resume-loop circuit breaker is open: this fiber's workers keep dying
      # almost immediately, so autonomous re-dispatch is paused for a cooldown
      # (it surfaces as `blocked`). A human force-dispatch bypasses eligible?
      # entirely and clears the breaker; a healthy run clears it on exit.
      resume_loop_open?(state, runtime_key_for_fiber(fiber)) ->
        false

      # A dispatch preflight refused this fiber recently — its agent's wrapper
      # does not resolve in a login bash, or its work directory is not on this
      # host. Neither changes between ticks, and re-probing costs a fresh
      # `bash -l` every time, so the fiber is parked for a cooldown (it surfaces
      # as `blocked`, carrying the message that names the fix). A force-dispatch
      # bypasses eligible? entirely; a successful dispatch drops the entry.
      preflight_cooldown_open?(state, runtime_key_for_fiber(fiber)) or
          dispatch_failure_cooldown_open?(state, runtime_key_for_fiber(fiber)) ->
        false

      # Standing constitutions have additional preconditions; a oneshot that reaches
      # here has passed every gate.
      block_kind(shuttle) == "standing" ->
        StandingRoles.standing_role_due?(fiber)

      true ->
        true
    end
  end

  # Eligibility for an explicit dispatch call (POST /api/v1/dispatch).
  #
  # No mode starts a fiber whose store may not start work. Three modes, in
  # priority order:
  #
  #   1. `force: true` — manual human-triggered dispatch from the kanban
  #      "New session" / "Resume" buttons. Bypasses every condition except
  #      the one intent *can't* override: the shuttle block must be owned by
  #      this host (no block, or one homed elsewhere, cannot spawn here).
  #      Status, kind, schedule and the breaker cooldowns are all overridden:
  #      closed, draft and not-yet-due fibers dispatch on force.
  #
  #   2. `inbox: true` — a session for messages in the fiber's inbox
  #      (`Shuttle.Delivery.start_for_inbox/1`): the document must pass
  #      `Shuttle.Delivery.inbox_gate/2` as it stands, since such a launch
  #      never arms or reopens it. The Poller's own holds were checked by
  #      `inbox_admission/3` in the same call.
  #
  #   3. Default — the full `eligible?` check (host, status, liveness,
  #      breakers, standing schedule).
  #
  # `ad_hoc` alone selects no mode: every caller that sets it also sets `force`
  # or `inbox` (the controller folds `force: force or ad_hoc`,
  # `Shuttle.Transition` passes both), and the autonomous tick reaches
  # `do_dispatch_fiber/2` directly without ever entering this call.
  defp dispatch_eligible?(fiber, state, opts) do
    cond do
      Shuttle.FeltStores.check_starts_work(fiber) != :ok ->
        false

      Keyword.get(opts, :force, false) ->
        force_dispatch_eligible?(fiber, state)

      Keyword.get(opts, :inbox, false) ->
        not Discovery.unreadable?(fiber) and
          Shuttle.Delivery.inbox_gate(fiber, state.own_host_id) == :ok

      true ->
        eligible?(fiber, state)
    end
  end

  # Force-dispatch predicate: only the irreducible requirements. The user
  # explicitly clicked dispatch; honor the intent.
  defp force_dispatch_eligible?(fiber, state) do
    host_owned?(Map.get(fiber, "shuttle"), state.own_host_id) and not Discovery.unreadable?(fiber)
  end

  # Names WHY a dispatch was refused so the kanban can say something true
  # instead of the catch-all "disabled, not yet due, or closed". The most
  # common confusing case is a remote-homed fiber dispatched against the wrong
  # daemon: a force-dispatch of a `host: <remote>` fiber that reaches any daemon
  # whose `own_host_id` differs fails `host_owned?` and is reported as
  # `:homed_elsewhere`. The reason atoms (`:homed_elsewhere`, `:project_dir_missing`,
  # `:disabled`, `:closed`, `:no_shuttle_block`,
  # `:not_due_or_blocked`) are surfaced to the UI as accurate copy.
  #
  # A fiber parked by a preflight refusal is the other case worth naming: the
  # refusal already knows exactly what is wrong and how to fix it, and reporting
  # "not yet due" instead would send the human to the clock for the length of
  # the cooldown. `remembered_preflight_refusal/2` hands the recorded refusal
  # back verbatim, so an explicit dispatch during the cooldown produces the same
  # 422 (same tag, same message) the autonomous refusal did.
  #
  # Only called on the ineligible branch, so the eligible (dispatch-now) path is
  # untouched. For a force/ad_hoc dispatch the irreducible gate is `force_*`'s;
  # for a plain dispatch the fuller `eligible?` rules apply, so the reason is
  # computed against the same `force` intent the caller passed.
  defp dispatch_ineligible_reason(fiber, state, opts) do
    if Keyword.get(opts, :inbox, false) and not Keyword.get(opts, :force, false) do
      if Discovery.unreadable?(fiber) do
        {:not_eligible, {:unreadable, Map.get(fiber, "path"), fiber["unreadable"]}}
      else
        {:error, reason} = Shuttle.Delivery.inbox_gate(fiber, state.own_host_id)
        reason
      end
    else
      forced_or_plain_ineligible_reason(fiber, state, opts)
    end
  end

  defp forced_or_plain_ineligible_reason(fiber, state, opts) do
    shuttle = Map.get(fiber, "shuttle")
    status = Map.get(fiber, "status", "")
    forced? = Keyword.get(opts, :force, false)

    # Only for a non-forced dispatch: a force bypasses the cooldown outright
    # (`force_dispatch_eligible?/2`), so it can never be what blocks one.
    remembered = if forced?, do: nil, else: remembered_preflight_refusal(state, fiber)
    starts_work = Shuttle.FeltStores.check_starts_work(fiber)

    cond do
      Discovery.unreadable?(fiber) and
          (not is_map(shuttle) or host_owned?(shuttle, state.own_host_id)) ->
        {:not_eligible, {:unreadable, Map.get(fiber, "path"), fiber["unreadable"]}}

      not is_map(shuttle) ->
        {:not_eligible, :no_shuttle_block}

      not host_owned?(shuttle, state.own_host_id) ->
        {:not_eligible, {:homed_elsewhere, Map.get(shuttle, "host"), state.own_host_id}}

      starts_work != :ok ->
        {:error, refusal} = starts_work
        refusal

      # These two only gate a NON-forced dispatch (force overrides status): a
      # draft (status: open) or a closed/awaiting fiber is reported so a plain
      # dispatch failure is legible. The one filesystem refusal
      # (`:project_dir_missing`) is not computed here at all — it comes back
      # from the dispatch attempt itself, in this same
      # `{:not_eligible, reason}` shape.
      not forced? and status == "closed" ->
        {:not_eligible, :closed}

      not forced? and status != "active" ->
        {:not_eligible, :disabled}

      remembered != nil ->
        remembered

      true ->
        {:not_eligible, :not_due_or_blocked}
    end
  end

  # The refusal `preflight_cooldown_open?/2` is parking this fiber on, in the
  # shape its own surface already renders:
  #
  #   * the three message-carrying refusals come back as `{tag, message}` —
  #     exactly what `Dispatcher.dispatch/2` returned when it refused, so the
  #     dispatch controller's preflight clause renders the 422 with the tag and
  #     the operator message rather than a flat `not_eligible`
  #   * `:project_dir_missing` carries a path, not a message, and the controller
  #     already renders it as an ineligibility detail, so it keeps that shape
  #
  # `nil` when no cooldown is open, or when the recorded reason is something
  # else (a bare atom like `:watcher_start_failed`) — the caller then falls
  # through to its own reasons.
  defp remembered_preflight_refusal(%State{} = state, fiber) do
    runtime_key = runtime_key_for_fiber(fiber)

    if preflight_cooldown_open?(state, runtime_key) do
      case Map.get(state.dispatch_failures, runtime_key) do
        %{reason: {tag, message}} when Dispatcher.refusal?(tag, message) ->
          {tag, message}

        %{reason: {:project_dir_missing, _dir} = reason} ->
          {:not_eligible, reason}

        _ ->
          nil
      end
    end
  end

  # THE single host-ownership predicate. A fiber is owned by this daemon when
  # its shuttle block carries an explicit `host:` equal to this daemon's
  # `own_host_id`. There is no `nil`-as-wildcard and no `"local"` default: an
  # absent or empty `host:` is unowned everywhere and therefore ineligible on
  # every daemon — loud (the fiber simply never dispatches and the absence is
  # visible in its frontmatter), never silently mis-dispatched on the wrong
  # machine. Every dispatch path (poll, force, standing, orphan-resurrection)
  # routes through this one function. Strict equality: a block is owned by
  # exactly one named host — no `"local"` default, no `nil`-pin wildcard.
  @doc false
  def host_owned?(shuttle, own_host_id) when is_map(shuttle) do
    case Map.get(shuttle, "host") do
      host when is_binary(host) and host != "" -> host == own_host_id
      _ -> false
    end
  end

  def host_owned?(_, _), do: false

  # The declared `project_dir`, expanded. PURE — `Path.expand/1` and nothing
  # else, so it costs nothing to call for any fiber on any tick. Whether the
  # directory EXISTS is `project_dir_for_dispatch/1`'s question, asked once, at
  # the dispatch. An absent/empty project_dir is nil: the worker starts in the
  # fiber's owning felt store.
  defp declared_project_dir(shuttle) when is_map(shuttle) do
    case Map.get(shuttle, "project_dir") do
      dir when is_binary(dir) and dir != "" -> Shuttle.Env.expand(dir)
      _ -> nil
    end
  end

  defp declared_project_dir(_), do: nil

  # ── The project_dir touch ──
  #
  # The place the poller touches `shuttle.project_dir` on disk (with its twin
  # for a human's start, `check_start_directory/3`), and it runs for a fiber
  # that has passed every pure gate and is about to have a worker spawned into
  # that directory. Everything upstream — eligibility,
  # parking, the snapshot — reads frontmatter and runtime maps alone, so a
  # fiber the poller merely LOOKS at each tick is never stat'd, however long it
  # sits there.
  #
  # That is a TCC rule, not an optimization: a project_dir in a macOS file
  # provider (iCloud Drive, `~/Library/CloudStorage`) answers every touch with
  # an "access data from other apps" prompt that cannot be granted to a
  # launchd-run daemon, so the cost of a touch is a dialog on someone's screen,
  # not a syscall. Here the spawn would raise it anyway.
  #
  # Returns `{:ok, work_dir}` — the declared `project_dir` when it exists here,
  # else `nil` for a block that declares none, meaning the worker starts in the
  # fiber's owning felt store. A declared `project_dir` must exist on THIS host:
  # present-but-missing means the checkout lives on another machine, and the
  # dispatch refuses with `:project_dir_missing` rather than downgrading the
  # worker's cwd to a felt store.
  #
  # There is deliberately NO exclusion between workers sharing a checkout: two
  # (or ten) workers may run in one project_dir.
  defp project_dir_for_dispatch(fiber) do
    declared = declared_project_dir(Map.get(fiber, "shuttle"))

    cond do
      is_nil(declared) -> {:ok, nil}
      Shuttle.FS.dir?(declared) -> {:ok, declared}
      true -> {:error, {:project_dir_missing, declared}}
    end
  end

  @doc """
  This daemon's `own_host_id` — the identity it advertises for the
  `shuttle.host` dispatch filter. Public so other callers (e.g.
  `ShuttleWeb.FiberController` when stamping a `host:` on a new fiber) share
  the exact same resolution.

  This is the daemon's one source of its host identity. Every surface that
  stamps or matches `shuttle.host` — the dispatch filter, the
  `/api/v1/fibers` owned feed, the `host:` stamp on new fibers, the
  state/snapshot endpoints — goes through here, so a daemon's advertised
  identity is single-valued by construction. Do not derive a hostname
  anywhere else in the daemon: the identity comes from `SHUTTLE_HOST` or from
  `shuttle host --json`, the same resolver the CLI stamps with.

  A pure `:persistent_term` read, never a shell. `server`'s own slot (the
  value its `init/1` froze) wins; otherwise this reads the daemon identity
  `freeze_daemon_host_id!/1` resolved once at application start, before the
  endpoint bound. Post-launch drift (an operator editing `~/.shuttle/host`
  while the daemon runs, a respawn exporting a different `SHUTTLE_HOST`)
  therefore cannot split routing from ownership mid-run.

  `own_host_id/0` targets the default-named `#{inspect(__MODULE__)}` — the
  production singleton every external consumer (controllers,
  `Shuttle.FiberDocuments`, `Shuttle.OriginRouter`) means by
  "this daemon's identity". `own_host_id/1` targets a specific `server` for
  a test poller started under a different name.
  """
  @spec own_host_id() :: String.t()
  def own_host_id, do: own_host_id(Shuttle.Env.server(__MODULE__))

  @spec own_host_id(GenServer.server()) :: String.t()
  def own_host_id(server) do
    case :persistent_term.get({@own_host_pt_namespace, server}, nil) do
      nil -> daemon_host_id()
      frozen -> frozen
    end
  end

  @doc """
  Resolves this daemon's identity and freezes it for the daemon's life.

  `Shuttle.Application.start/2` calls this once, before any child starts, so
  no request, poll read or per-row feed filter ever shells Shuttle for it; the
  production Poller receives the frozen value as its `:own_host_id`. Raises
  when Shuttle cannot answer: a daemon with no identity would match no
  `shuttle.host` and dispatch nothing, silently, so it does not boot.
  `cli_opts` go to `Shuttle.CLI.run/2`.
  """
  @spec freeze_daemon_host_id!(keyword()) :: String.t()
  def freeze_daemon_host_id!(cli_opts \\ []) do
    id = resolve_own_host_id(cli_opts)
    :persistent_term.put(@daemon_host_key, id)
    id
  end

  @doc """
  The daemon identity frozen at application start. Code running with no
  application (a bare script, a unit test that stopped it) resolves and
  freezes it on first use, so even there Shuttle is asked at most once.
  """
  @spec daemon_host_id() :: String.t()
  def daemon_host_id do
    case :persistent_term.get(@daemon_host_key, nil) do
      nil -> freeze_daemon_host_id!()
      frozen -> frozen
    end
  end

  # `SHUTTLE_HOST` (trimmed) when set — the explicit override and the test
  # seam — else the answer from `shuttle host --json`. Shuttle resolves the host
  # identity and OS-hostname fallback, so the CLI's `host:` stamp and this
  # daemon's dispatch predicate cannot disagree about which machine this is.
  # Runs once per daemon (`freeze_daemon_host_id!/1`) and once per Poller
  # started without an `:own_host_id` opt (test pollers; boot passes its
  # `:runner`).
  #
  # Raises when Shuttle cannot answer: a daemon with no identity would match no
  # `shuttle.host` and dispatch nothing, silently.
  @spec resolve_own_host_id(keyword()) :: String.t()
  defp resolve_own_host_id(cli_opts) do
    case String.trim(Shuttle.Env.get("SHUTTLE_HOST", "")) do
      "" -> shuttle_host_id(cli_opts)
      env -> env
    end
  end

  defp shuttle_host_id(cli_opts) do
    with {:ok, output} <- Shuttle.CLI.run(["host", "--json"], cli_opts),
         {:ok, %{"id" => id}} when is_binary(id) and id != "" <- Jason.decode(output) do
      id
    else
      other ->
        raise "Shuttle.Poller could not resolve own_host_id from `shuttle host --json`: " <>
                "#{inspect(other)}. Set SHUTTLE_HOST=<name> or run `shuttle host seed`."
    end
  end

  # Resolves which configured felt store owns `fiber_id` — the store root used
  # to shell subsequent felt commands.
  #
  # Resolution order:
  # 1. State cache (fast; populated by `Discovery.discover/2` each poll cycle)
  # 2. Ask felt: `FeltStores.store_for_fiber/2` (against THIS daemon's
  #    `state.felt_stores`) shells `felt show -j` (or a uid scan) and reports the
  #    owning store directly, reading felt's carried path rather than
  #    reconstructing or globbing candidate files.
  #
  # Returns {:ok, store} for the store that owns the fiber, or {:error,
  # :not_found | :timeout} when no configured store claims it.
  #
  # The poll cycle fills the cache from `Discovery.discover/2`'s store map; a
  # resolution here is not cached.
  defp store_for_fiber(fiber_id, state) do
    case Map.get(state.fiber_store_cache, Map.get(state.uid_slug_index, fiber_id, fiber_id)) do
      store when is_binary(store) -> {:ok, store}
      nil -> Shuttle.FeltStores.store_for_fiber(fiber_id, state.felt_stores)
    end
  end

  # The fiber's owning felt store, falling back to the first configured store
  # when resolution fails (callers need some store to shell Shuttle against).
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

  # The agent id for snapshot metadata, read off Shuttle's resolved record.
  # Prefers the effective `shuttle.resolved.agent.id`, falls back to the raw
  # `shuttle.agent` name, then `"unknown"` — this is a display/metadata label,
  # never a dispatch decision, so a best-effort label is correct when Shuttle
  # emitted no resolution.
  @doc false
  def agent_id_from_fiber(fiber) when is_map(fiber) do
    get_in(fiber, ["shuttle", "resolved", "agent", "id"]) ||
      get_in(fiber, ["shuttle", "agent"]) || "unknown"
  end

  # A fiber's configured agent is an execution recipe. It makes a useful
  # running-card label, but it cannot prove what an external claimant was
  # actually running. Ledger provenance therefore carries only an explicit
  # claimant assertion, or an agent id already persisted in the ledger.
  defp explicit_claim_agent(opts) do
    agent_presence(Keyword.get(opts, :agent))
  end

  defp agent_presence(agent) when is_binary(agent) do
    if String.trim(agent) == "", do: nil, else: agent
  end

  defp agent_presence(_), do: nil

  # `created_at` is an INSTANT, and the store legitimately holds mixed offsets —
  # a fiber created in Paris reads `+02:00`, the same second in Berkeley reads
  # `-07:00`. String order resolves inside the time field long before it reaches
  # the offset suffix, so comparing the raw strings orders by local wall clock
  # rather than by instant: "2026-07-27T09:00:00-07:00" sorts BELOW
  # "2026-07-27T18:00:00+02:00" though both are 16:00Z. Parse to a comparable
  # instant and compare numerically. This is a comparator fix only — the mixed
  # offsets are correct data that was being read wrongly, so nothing migrates.
  # A missing or unparseable value keeps its previous position (first), then
  # ties break on id, so ordering stays total and deterministic.
  @doc false
  def sort_candidates(candidates) do
    Enum.sort_by(candidates, fn fiber ->
      {created_at_key(Map.get(fiber, "created_at")), Map.get(fiber, "id", "")}
    end)
  end

  defp created_at_key(value) do
    case iso_to_unix_ms(value) do
      ms when is_integer(ms) -> {1, ms}
      _ -> {0, 0}
    end
  end

  # Serialized question clearing refreshes the cached document after writing.
  defp write_lifecycle(state, verb, slug, args \\ []) do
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

  # The dispatch once a forced start is prepared: a fresh start cuts any open
  # session, then the worker launches (or a live app turn resumes).
  defp dispatch_request(state, fiber_id, opts) do
    {runtime_key, fiber_id} = resolve_identity(state, fiber_id)
    state = reconcile_running_fiber(state, fiber_id)
    uid = resolved_uid(state, fiber_id, runtime_key)

    preparation =
      cond do
        Keyword.get(opts, :existing_only, false) ->
          if Keyword.get(opts, :resume_mode) == "previous" and
               is_binary(Keyword.get(opts, :user_message)) and
               is_binary(live_tmux_session(state, fiber_id, uid)),
             do: {:ok, state},
             else: {:error, :no_live_worker, state}

        # An inbox launch prepares nothing: it arms no document, so it
        # needs no forced-start preparation (`dispatch_eligible?/3`).
        Keyword.get(opts, :inbox, false) ->
          replacing = Keyword.get(opts, :inbox_replace, false)

          with {:ok, fiber} <- fetch_fiber_for_dispatch(fiber_id, state),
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
          prepare_dispatch_start(state, fiber_id, runtime_key, uid, opts)
      end

    case preparation do
      {:ok, state} ->
        case dispatch_prepared(state, fiber_id, runtime_key, uid, opts) do
          # Typed input answers the question through the worker's prompt
          # hook, which records it as one "answered" row with the line. An
          # agent's line is headed as a message, which the hook passes over,
          # so it answers here, and only a question addressed to that agent.
          {:pasted, result, state} ->
            state =
              case Keyword.get(opts, :answered_by) do
                nil ->
                  state

                from ->
                  elem(
                    write_lifecycle(state, :clear_ask, fiber_id, clear_ask_args(from, opts)),
                    1
                  )
              end

            {:reply, result, state}

          # A human's start answers the worker's question; a launch for the
          # inbox leaves it for the human. A recorded human line has already
          # written its board row, so the clear writes none.
          {:reply, {:ok, _} = result, state} ->
            {_, state} =
              cond do
                Keyword.get(opts, :inbox, false) ->
                  {:ok, state}

                Keyword.get(opts, :answered_by) ->
                  write_lifecycle(
                    state,
                    :clear_ask,
                    fiber_id,
                    clear_ask_args(Keyword.get(opts, :answered_by), opts)
                  )

                Keyword.get(opts, :line_recorded, false) ->
                  write_lifecycle(state, :clear_ask, fiber_id, ["--no-board"])

                true ->
                  write_lifecycle(state, :clear_ask, fiber_id)
              end

            {:reply, result, state}

          other ->
            other
        end

      {:error, reason, state} ->
        {:reply, {:error, reason}, state}
    end
  end

  defp check_idle_before(_state, _fiber, _runtime_key, nil), do: :ok

  defp check_idle_before(state, fiber, runtime_key, cutoff_ms) when is_integer(cutoff_ms) do
    pulse_sending? =
      Enum.any?(state.pulse_jobs, fn {_, {job_key, _}} -> job_key == runtime_key end)

    if pulse_sending? do
      {:error, :worker_in_use}
    else
      worker = Map.get(state.running, runtime_key) || running_worker(state, fiber_address(fiber))
      uuid = worker && worker_session_uuid(worker, fiber)

      current_uuid =
        if is_binary(uuid), do: Shuttle.SessionBinding.current(session_bindings(), uuid)

      tasks = get_in(state.task_reads, [current_uuid, :tasks]) || []

      case orchestrator_idle_state(worker, fiber, tasks, System.system_time(:millisecond)) do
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

  # Whether this host may start a session for a fiber's inbox now, from its
  # own state alone: nothing is tracked, no hold is on, a worker slot is free,
  # and no breaker or cooldown holds the fiber. The document's own gate
  # (`Shuttle.Delivery.inbox_gate/2`) is checked on the final read
  # (`dispatch_eligible?/3`) and again by the dispatcher.
  defp inbox_admission(state, fiber_id, runtime_key, replacing \\ false) do
    cond do
      tracked?(state, fiber_id, runtime_key) and not replacing ->
        {:error, :running, state}

      not is_nil(state.reconciliation_hold) ->
        {:error, :reconciliation_required, state}

      state.boot_quarantine or not state.contract_check.ok ->
        {:error, :held, park_inbox_launch(state, fiber_id, runtime_key)}

      # A replacement frees the slot of the worker it cuts.
      available_slots(state) <= 0 and not (replacing and tracked?(state, fiber_id, runtime_key)) ->
        {:error, :full, state}

      # A message must not keep relaunching a worker that dies on start or
      # whose launch keeps being refused: the breaker and cooldowns that hold
      # autonomous dispatch hold it too.
      resume_loop_open?(state, runtime_key) ->
        {:error, :resume_loop, state}

      preflight_cooldown_open?(state, runtime_key) ->
        {:error, :preflight_cooldown, state}

      dispatch_failure_cooldown_open?(state, runtime_key) ->
        {:error, :dispatch_cooldown, state}

      true ->
        {:ok, state}
    end
  end

  # A held inbox launch is drawn as parked, like the fresh autonomous work the
  # same hold keeps back, and stays parked across polls until the hold comes
  # off or a worker starts (`note_running/2`).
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

  defp prepare_dispatch_start(state, fiber_id, runtime_key, uid, opts) do
    if Keyword.get(opts, :force, false), do: release_gone_reservation(state, fiber_id, opts)
    prepare_forced_start(state, fiber_id, runtime_key, uid, opts)
  end

  # A human's forced start clears the reservation an unresolved launch attempt
  # left once its worker is observed gone, accepting that the attempt's work
  # may run again (`Shuttle.Terminal.release_gone_reservation/2`). Autonomous
  # dispatch never clears one. The release runs first, so the preparation below
  # sees the fiber as it will launch.
  defp release_gone_reservation(state, fiber_id, opts) do
    with {:ok, fiber} <- fetch_fiber_for_dispatch(fiber_id, state),
         true <- dispatch_eligible?(fiber, state, opts),
         session when is_binary(session) <- Dispatcher.session_name(fiber["id"], fiber["uid"]) do
      Shuttle.Terminal.release_gone_reservation(
        state.runner,
        Shuttle.Terminal.worker_name(state.runner, session)
      )
    end
  end

  defp dispatch_prepared(state, fiber_id, runtime_key, uid, opts) do
    # A forced fresh dispatch confirms the open worker has stopped, then
    # writes the clean-exit marker and removes runtime tracking. A failed
    # marker write refuses replacement; failed stops preserve the live worker.
    # See cut_open_session_for_fresh/5.
    case cut_open_session_for_fresh(state, fiber_id, runtime_key, uid, opts) do
      {:ok, state} -> dispatch_after_cut(state, fiber_id, runtime_key, uid, opts)
      {:error, reason, state} -> {:reply, {:error, reason}, state}
    end
  end

  # An agent's line typed into a worker carries the header every message
  # between sessions does (`messaging.Labeled`), so the receiver, and its
  # prompt hook, read it as that agent's and not the human's.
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
        do: live_tmux_session(state, fiber_id, uid)

    worker_check =
      if is_binary(paste_into),
        do: :ok,
        else: open_worker_check(state, fiber_id, runtime_key)

    cond do
      is_binary(paste_into) ->
        # Resume with a message on a live terminal worker: the message is the
        # human's next turn, typed into the conversation as they would type it.
        case Shuttle.Terminal.paste(state.runner, paste_into, labeled(message, opts)) do
          :ok -> {:pasted, {:ok, paste_into}, state}
          {:error, reason} -> {:reply, {:error, {:paste_failed, reason}}, state}
        end

      Keyword.get(opts, :existing_only, false) ->
        {:reply, {:error, :no_live_worker}, state}

      worker_check != :ok ->
        state =
          case {worker_check, fetch_fiber_full(fiber_id, state)} do
            {{:error, {:launch_reserved, _} = reason}, {:ok, fiber}} ->
              record_dispatch_failure(state, fiber, reason)

            _ ->
              state
          end

        {:reply, worker_check, state}

      true ->
        case fetch_fiber_for_dispatch(fiber_id, state) do
          {:ok, fiber} ->
            if dispatch_eligible?(fiber, state, opts) do
              {new_state, result} = do_dispatch_fiber(state, fiber, opts)
              {:reply, result, new_state}
            else
              {:reply, {:error, dispatch_ineligible_reason(fiber, state, opts)}, state}
            end

          {:error, reason} ->
            {:reply, {:error, reason}, state}
        end
    end
  end

  defp fetch_fiber_for_dispatch(fiber_id, state) do
    case fetch_fiber_full(fiber_id, state) do
      {:ok, fiber} ->
        {:ok, fiber}

      {:error, reason} ->
        case find_unreadable_row(state, fiber_id) do
          %{} = row -> {:ok, row}
          nil -> {:error, reason}
        end
    end
  end

  defp find_unreadable_row(state, fiber_id) when is_binary(fiber_id) and fiber_id != "" do
    upper = String.upcase(fiber_id)

    state.felt_stores
    |> Enum.flat_map(&Map.get(state.last_known_listings, &1, []))
    |> Enum.find(fn row ->
      Discovery.unreadable?(row) and
        (row["id"] == fiber_id or row["path"] == fiber_id or
           (is_binary(row["uid"]) and String.upcase(row["uid"]) == upper))
    end)
  end

  defp find_unreadable_row(_state, _fiber_id), do: nil

  # ── A forced start: checked, then armed, before anything else happens ──
  #
  # A human's start that will launch a worker (a fresh one, or any start with
  # no live session to resume) runs every check before any session is cut or
  # any document is written, then arms the fiber in a single write:
  #
  #   1. eligibility (host ownership);
  #   2. the directory:
  #        * a directory the human confirmed is resolved by
  #          `shuttle resolve-dir`, which expands `$VARS` and `~` as
  #          `--project-dir` does and writes nothing;
  #        * otherwise a `project_dir` the block declares must be a directory
  #          on this host; a block that declares none starts its worker in the
  #          fiber's owning felt store, as an autonomous dispatch does;
  #   3. the arm: a confirmed directory rides `shuttle reopen --project-dir` —
  #      the same raw input `resolve-dir` checked, so the CLI expands it to the
  #      same path — which saves it and arms the fiber in one write. Without
  #      one, a closed fiber or a paused standing constitution is reopened
  #      (`shuttle reopen`). Arming a standing constitution concludes its run,
  #      so a start refused after the write leaves it armed for its next tick.
  #      A human resuming one of the card's past sessions (`:resume_session`,
  #      `Shuttle.SessionResume`) arms nothing: the card keeps its lifecycle
  #      while that worker runs and after it ends.
  #
  # A refusal is `{:arm_refused, %{message, needs}}`. `needs: "project_dir"` is
  # set only from the directory checks in step 2 (a confirmed directory
  # `resolve-dir` refuses, or a declared one missing here), which the daemon
  # made itself; a refused arm write carries the CLI's own words and asks for
  # nothing.
  #
  # The fiber the dispatch then reads is fetched afresh, so the worker's cwd is
  # the `project_dir` the CLI saved.
  defp prepare_forced_start(%State{} = state, fiber_id, runtime_key, uid, opts) do
    launches? =
      Keyword.get(opts, :force, false) and
        (Keyword.get(opts, :resume_mode) == "fresh" or
           not open_session?(state, fiber_id, runtime_key, uid))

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
              {:error, reason, record_dispatch_failure(state, fiber, reason)}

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
    if dispatch_eligible?(fiber, state, opts),
      do: :ok,
      else: {:error, dispatch_ineligible_reason(fiber, state, opts)}
  end

  defp check_start_directory(state, fiber, opts) do
    fiber_id = Map.get(fiber, "id", "")

    case {Keyword.get(opts, :project_dir), Keyword.get(opts, :work_dir)} do
      # A resumed conversation runs where its transcript was filed, whatever
      # the block declares; the block is left as it is.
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
        case declared_project_dir(Map.get(fiber, "shuttle")) do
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

  # The raw input, not `resolve-dir`'s answer: the CLI expands it the same way
  # both times, so the directory checked is the directory saved.
  defp arm_start(state, fiber, {:confirmed, raw}),
    do: cli_reopen(state, Map.get(fiber, "id", ""), ["--project-dir", raw])

  defp arm_start(state, fiber, :declared) do
    fiber_id = Map.get(fiber, "id", "")
    status = Map.get(fiber, "status")

    cond do
      status == "active" ->
        :ok

      status == "closed" or fiber_kind(fiber) == "standing" ->
        cli_reopen(state, fiber_id, [])

      # A oneshot draft: the dispatcher's best-effort reopen moves its card.
      true ->
        :ok
    end
  end

  defp cli_reopen(state, fiber_id, args) do
    case Shuttle.CLI.run_lifecycle("reopen", fiber_id, args,
           runner: state.runner,
           felt_store: owning_store(fiber_id, state)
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

  defp do_dispatch_fiber(%State{} = state, fiber, opts \\ []) do
    fiber_id = Map.get(fiber, "id", "")

    project_dir =
      if is_binary(Keyword.get(opts, :work_dir)),
        do: {:ok, nil},
        else: project_dir_for_dispatch(fiber)

    case project_dir do
      {:error, reason} ->
        {record_dispatch_failure(state, fiber, reason), {:error, {:not_eligible, reason}}}

      {:ok, project_dir} ->
        # The runtime key (uid when the fiber carries one, else slug) keys every
        # runtime map — running, dispatch_failures. felt I/O below stays
        # addressed by the slug `fiber_id`.
        runtime_key = runtime_key_for_fiber(fiber)

        # A human force-dispatch ("New session" / "Resume" / drag-to-inFlight)
        # is an explicit "go" — clear any open resume-loop breaker so the worker
        # spawns now rather than sitting out the cooldown. A launch for the
        # inbox is not forced: it keeps the breaker's count, so a retry after
        # its cooldown that dies at once reopens it.
        state =
          if Keyword.get(opts, :force, false),
            do: clear_resume_loop(state, runtime_key),
            else: state

        # The project_dir is the worker's cwd, so it loads that project's
        # CLAUDE.md; a worker whose block declares none starts in its felt
        # store.
        # A resumed conversation runs where its transcript was filed (`:work_dir`),
        # the only directory its harness finds it from.
        felt_store = owning_store(fiber_id, state)
        work_dir = Keyword.get(opts, :work_dir) || project_dir || felt_store
        spawn_worker(state, fiber, fiber_id, runtime_key, felt_store, work_dir, opts)
    end
  end

  # The spawn itself, once the work directory has been vouched for.
  defp spawn_worker(state, fiber, fiber_id, runtime_key, felt_store, work_dir, opts) do
    prompt_context = dispatch_prompt_context(fiber, opts)

    identity_token = make_ref()

    case Dispatcher.dispatch(
           fiber_id,
           poller: state.self_ref,
           identity_token: identity_token,
           own_host_id: state.own_host_id,
           runner: state.runner,
           work_dir: work_dir,
           prompt_context: prompt_context,
           felt_store: felt_store,
           force: Keyword.get(opts, :force, false),
           inbox: Keyword.get(opts, :inbox, false),
           # The user's directive + continuation mode ride the dispatch
           # call (no persisted review-comment). The dispatcher inlines the
           # message into the prompt at launch and honors resume_mode.
           user_message: Keyword.get(opts, :user_message),
           user_message_from: Keyword.get(opts, :user_message_from),
           resume_mode: Keyword.get(opts, :resume_mode),
           resume_session: Keyword.get(opts, :resume_session),
           restoration:
             not Keyword.get(opts, :force, false) and
               is_nil(Keyword.get(opts, :user_message)) and
               is_nil(Keyword.get(opts, :resume_mode)) and
               not standing?(fiber) and Shuttle.Continuation.restoration?(fiber),
           threads: cached_thread_inputs(state),
           exclude: other_worker_sessions(state, session_bindings(), runtime_key)
         ) do
      {:ok, session} ->
        dispatched_fiber =
          case fetch_fiber_full(fiber_id, state) do
            {:ok, current} -> current
            {:error, _} -> fiber
          end

        # The successful launch identifies this run even when its document mirror
        # failed. Keep those prepared facts in the observation used on exit.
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

        dispatched_fiber =
          case launch_attempt do
            {:ok, %{"dispatch" => facts}} ->
              runtime = get_in(dispatched_fiber, ["shuttle", "runtime"]) || %{}

              put_in(
                dispatched_fiber,
                ["shuttle", "runtime"],
                Map.merge(runtime, Map.take(facts, ["dispatched_at", "run_id", "session_uuid"]))
              )

            _ ->
              dispatched_fiber
          end

        running_meta =
          fiber_id
          |> new_running_meta(dispatched_fiber, session, agent_id_from_fiber(fiber), felt_store)
          |> Map.merge(running_prompt_metadata(prompt_context))
          |> Map.put(:identity_token, identity_token)
          |> Map.put(:session_uuid, nil)
          |> Map.put(:quiet_resume, quiet_resume)
          |> then(fn meta ->
            if prepared_started_at, do: Map.put(meta, :started_at, prepared_started_at), else: meta
          end)

        case register_running(state, fiber_id, runtime_key, running_meta) do
          {:ok, state} ->
            state =
              state
              |> refresh_worker_document(fiber_id)
              |> consume_dispatched_identity(fiber_id, identity_token)

            {state, {:ok, session}}

          {:error, reason} ->
            # Watcher start failed: the worker may be alive in tmux. Record the
            # failure for the `blocked` snapshot; the next poll re-evaluates the
            # fiber (status:active + no watcher → eligible / adopted again).
            Logger.error("Failed to start watcher for #{fiber_id}: #{inspect(reason)}")
            state = record_dispatch_failure(state, fiber, :watcher_start_failed)
            {state, {:error, :watcher_start_failed}}
        end

      {:error, :already_running} ->
        # A refusal can be uncertainty about a prior launch. Adopt only when
        # a fresh observation positively identifies the worker.
        state = SessionReconciliation.adopt_session(state, fiber_id)
        state = %{state | dispatch_failures: Map.delete(state.dispatch_failures, runtime_key)}
        {state, {:error, :already_running}}

      {:error, {:backend_not_ready, message} = reason} ->
        Logger.debug("Dispatch waiting for #{fiber_id}: #{message}")
        {record_dispatch_failure(state, fiber, reason), {:error, reason}}

      # The dispatcher's own read refused an inbox launch on the document's
      # policy (closed, at rest, unarmed, a scheduled run due): the entries
      # wait for it to change, as when the Poller's read refused it. No launch
      # failed, so nothing is recorded toward a cooldown.
      {:error, reason} ->
        if Keyword.get(opts, :inbox, false) and Shuttle.Delivery.gate_refusal?(reason),
          do: {state, {:error, reason}},
          else: {failed_dispatch(state, fiber, fiber_id, reason), {:error, reason}}
    end
  end

  # Each retry of an unchanged refusal is the same news; it is logged once.
  defp failed_dispatch(state, fiber, fiber_id, reason) do
    previous = Map.get(state.dispatch_failures, runtime_key_for_fiber(fiber))

    if previous && dispatch_failure_key(previous.reason) == dispatch_failure_key(reason),
      do: Logger.debug("Dispatch still failing for #{fiber_id}: #{inspect(reason)}"),
      else: Logger.warning("Dispatch failed for #{fiber_id}: #{inspect(reason)}")

    record_dispatch_failure(state, fiber, reason)
  end

  # What an orchestrator's roster is computed from: the cached constitutions,
  # owner-reconciled rows and the running workers' runtime keys.
  defp cached_thread_inputs(state) do
    {live, reachable} =
      Shuttle.Threads.with_fleet(
        MapSet.new(Map.keys(state.running)),
        state.own_host_id,
        state.fleet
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

  # The claim verb's local branch: validate fiber + live session, rename the
  # session to the canonical worker name, register it in `running` with a
  # watcher, log the dispatch-shaped history event, and refresh the document
  # cache so the board reflects the claim immediately.
  defp do_claim_session(%State{} = state, fiber_id, uid, tmux_session, opts) do
    state = reconcile_running_fiber(state, fiber_id)
    canonical = Dispatcher.session_name(fiber_id, uid)
    interrupted = interrupted_claim?(state.runner, tmux_session, canonical, opts)

    state =
      if interrupted and running_worker(state, fiber_id) do
        stop_watcher(running_worker(state, fiber_id))
        remove_running(state, running_key(state, fiber_id))
      else
        state
      end

    running = running_worker(state, fiber_id)

    # Pass the resolved uid so the pre-check sees the fiber's
    # `<leaf>-<uid>-shuttle` name — a live session under it for a
    # not-yet-running fiber is then refused with :already_running instead of
    # degrading to a rename collision.
    live_session =
      case fetch_fiber_full(fiber_id, state) do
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
        # Native addresses survive a claim's rename. Let the backend prove
        # that the canonical binding still belongs to this exact claimant.
        with true <- Shuttle.ULID.from_tmux(running.session) == uid,
             Shuttle.Terminal.Rex <- Shuttle.Terminal.locate(state.runner, running.session),
             {:ok, source} <- claim_terminal_source(state.runner, tmux_session, opts),
             :ok <- Shuttle.Terminal.rename(state.runner, source, running.session) do
          repair_claim_identity(state, fiber_id, running, opts)
        else
          _ -> {state, {:error, :already_running}}
        end

      # A renamed-away source is retryable only with the recorded execution
      # and UUID. Absence of a source name does not identify its successor.
      running != nil and
          (running.session == tmux_session or
             claim_retry?(state.runner, running, tmux_session, opts)) ->
        repair_claim_identity(state, fiber_id, running, opts)

      running != nil ->
        {state, {:error, :already_running}}

      # A live canonical-name session that is NOT the claimer means another
      # worker is already on the fiber. When the claimer *is* the canonical
      # session (a prior claim renamed it but the watcher failed to start),
      # fall through — registration is the recovery path.
      live_session != nil and live_session != tmux_session and
          (not Shuttle.Terminal.native_ref?(tmux_session) or
             Shuttle.Terminal.locate(state.runner, live_session) != Shuttle.Terminal.Rex) ->
        {state, {:error, :already_running}}

      not already_running_session?(state, tmux_session) ->
        {state, {:error, :session_not_found}}

      true ->
        case fetch_fiber_full(fiber_id, state) do
          {:error, _} ->
            {state, {:error, :not_found}}

          {:ok, fiber} ->
            cond do
              Map.get(fiber, "status") == "closed" ->
                {state, {:error, :closed}}

              # The claim stamps `shuttle.runtime` (dispatched_at, session_uuid)
              # through `shuttle mark-runtime`, which needs an installed
              # block to nest under. Claiming an uninstalled fiber would
              # register a worker whose runtime never lands — no Resume
              # previous — so install comes first.
              not is_map(Map.get(fiber, "shuttle")) ->
                {state, {:error, :not_installed}}

              # The claimed session is renamed to the worker name, which is
              # keyed by the fiber's uid; without one there is no name to take.
              Dispatcher.session_name(fiber_id, Map.get(fiber, "uid")) == nil ->
                {state, {:error, :uid_missing}}

              not host_owned?(Map.get(fiber, "shuttle", %{}), state.own_host_id) ->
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
    current = worker_session_uuid(worker, cached_fiber(state, fiber_id))
    result = {:ok, %{session: worker.session, agent_id: Map.get(worker, :agent_id)}}

    if current == nil and uuid != nil do
      store = owning_store(fiber_id, state)

      case Shuttle.Continuation.backfill_session_uuid(state.runner, store, fiber_id, uuid) do
        :ok ->
          key = running_key(state, fiber_id)

          boundary =
            get_in(cached_fiber(state, fiber_id) || %{}, ["shuttle", "runtime", "dispatched_at"])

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
            uid: metadata_uid(worker),
            session: uuid,
            tmux: worker.session,
            kind: :claim,
            agent: explicit_claim_agent(opts),
            role: Map.get(worker, :role)
          )

          state = put_running(state, key, worker)
          {refresh_worker_document(state, fiber_id), result}

        {:error, reason} ->
          {state, {:error, reason}}
      end
    else
      {state, result}
    end
  end

  defp register_claimed_session(%State{} = state, fiber_id, fiber, tmux_session, opts) do
    # The session is already live; we only need a label for the running-state
    # entry. Prefer the claim's explicit `:agent` (the worker names itself),
    # else Shuttle's resolved id, else the raw name / "unknown" — a best-effort
    # display label, never a dispatch decision.
    agent_id = Keyword.get(opts, :agent) || agent_id_from_fiber(fiber)

    # Rename to the worker name `<leaf>-<uid>-shuttle` so everything
    # downstream — restart re-adoption, liveness, the kanban's runtime stamp —
    # treats the claimed session exactly like a dispatched one.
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
          # Register only the canonical name so restart adoption can find it.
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

  # The claimed terminal is the human's and outlives the harness: its receipt
  # names that process, so the worker ends with it, and the terminal goes
  # back under its own name (tmux) or the fiber's leaf as its Rex label.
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
      new_running_meta(fiber_id, fiber, session, agent_id, owning_store(fiber_id, state))
      # The claim's conversation is authoritative before registration, not
      # the predecessor's runtime stamp that log_worker_claim replaces.
      |> Map.put(:session_uuid, present_string(Keyword.get(opts, :session_uuid)))
      |> Map.put(:claim, opts[:claim])
      # The claim launches this run now, whether or not its runtime mirror
      # lands, so a predecessor's handoff never reads as this worker's exit.
      |> Map.update!(:run_observation, &with_launch(&1, DateTime.to_iso8601(DateTime.utc_now())))

    case register_running(state, fiber_id, runtime_key_for_fiber(fiber), running_meta) do
      {:ok, state} ->
        state =
          case log_worker_claim(state, fiber_id, opts) do
            :ok ->
              case fetch_fiber_full(fiber_id, state) do
                {:ok, current} ->
                  key = running_key(state, fiber_id)

                  running =
                    Map.update!(state.running, key, &Map.put(&1, :run_observation, current))

                  %{state | running: running}

                {:error, _} ->
                  state
              end

            {:error, reason} ->
              # Receiver authority is already durable and owns live recovery.
              # Expose a failed frontmatter mirror and retry it during polling.
              Logger.warning(
                "Claim #{fiber_id}: runtime mirror failed; durable receiver retained: #{inspect(reason)}"
              )

              key = running_key(state, fiber_id)
              worker = Map.put(state.running[key], :identity_error, inspect(reason))
              %{state | running: Map.put(state.running, key, worker)}
          end

        # The structural half: the claim is the moment this host learns that
        # this externally-spawned session belongs to this fiber. `record/1`
        # drops a claim that carried no session UUID — there is no pairing to
        # record then, only the runtime mirror's run window. Receiver authority
        # remains durable even when that mirror needs a retry.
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

        state = refresh_document_entry(state, fiber_id)
        Logger.info("Claimed session #{session} for #{fiber_id} (agent=#{agent_id})")
        {state, {:ok, %{session: session, agent_id: agent_id}}}

      {:error, reason} ->
        Logger.error("Failed to start watcher for claimed #{fiber_id}: #{inspect(reason)}")
        {state, {:error, :watcher_start_failed}}
    end
  end

  # The claim-time analog of the dispatcher's dispatch write: a self-claimed /
  # chat-captured session stamps (refreshes) the fiber's `shuttle.runtime`
  # dispatch fields so the continuation heuristic and "Resume previous" can
  # recover its session UUID. Routes through `shuttle mark-runtime`. The store/scoped-id pair mirrors the dispatch
  # path: `store_for_fiber` (the same owning-store the poll enumerated this fiber
  # from), falling back to the primary configured store. A claim with no captured
  # session_uuid still stamps `dispatched_at` (the run-window anchor) so a clean
  # handoff can later be compared against it.
  defp log_worker_claim(%State{} = state, fiber_id, opts) do
    felt_store = owning_store(fiber_id, state)

    Shuttle.Continuation.write_dispatch(state.runner, felt_store, fiber_id, %{
      session_uuid: present_string(Keyword.get(opts, :session_uuid))
    })
  end

  defp present_string(value) when is_binary(value) and value != "", do: value
  defp present_string(_value), do: nil

  # Records (or refreshes the attempt count on) a dispatch failure. The map
  # entry is surfaced in `build_snapshot/1` under `blocked` so the kanban can
  # show why a fiber is stuck — replacing the silent-warning-log failure mode
  # where a `:missing_session_id` block could persist for days unnoticed.
  defp record_dispatch_failure(%State{} = state, fiber, reason) do
    now = DateTime.utc_now()
    runtime_key = runtime_key_for_fiber(fiber)
    slug = fiber_address(fiber)
    uid = metadata_uid(fiber)

    previous = Map.get(state.dispatch_failures, runtime_key)

    entry =
      if previous && dispatch_failure_key(previous.reason) == dispatch_failure_key(reason) do
        %{previous | reason: reason, attempts: previous.attempts + 1, attempted_at: now}
      else
        %{
          reason: reason,
          attempts: 1,
          attempted_at: now,
          first_attempted_at: now,
          fiber_id: slug,
          uid: uid
        }
      end

    # Dependency readiness is a retryable wait, not a failed launch. It is
    # deliberately absent from preflight_cooldown_open?/2's refusal list.
    entry =
      case reason do
        {:backend_not_ready, _} ->
          Map.merge(entry, %{attempts: 0, waiting: true, retryable: true})

        _ ->
          entry
      end

    %{state | dispatch_failures: Map.put(state.dispatch_failures, runtime_key, entry)}
  end

  # Display age changes between polls; durable reservation facts identify the hold.
  defp dispatch_failure_key({:launch_reserved, info}),
    do: {:launch_reserved, Map.delete(info, "age_seconds")}

  defp dispatch_failure_key(reason), do: reason

  # ── Reconciliation ──

  # Orphan adoption maps sessions through a FRESH store walk, not this poll's
  # candidates: the candidates were read before `reconcile_worker_exits/1`'s
  # fresh reads, so a worker that closed its fiber mid-poll would still look
  # active in them, be re-adopted, and be killed during its own final act.
  # `sessions` is this cycle's `list_shuttle_sessions/1` scan.
  defp reconcile(%State{} = state, sessions, listings_ok?) do
    state = %{state | orphans: []}
    before = state.running

    state =
      case sessions do
        {:ok, _names} -> reconcile_worker_exits(state)
        _incomplete -> state
      end

    state = reconcile_missing_running_sessions(state)

    # The cycle's inventory predates these confirmed stops. Do not reap or
    # re-adopt the retired worker again from that stale positive observation.
    retired = for {key, meta} <- before, not Map.has_key?(state.running, key), do: meta.session

    sessions =
      case sessions do
        {complete, names} when complete in [:ok, :partial] -> {complete, names -- retired}
        error -> error
      end

    SessionReconciliation.reconcile_orphaned_sessions(state, sessions, listings_ok?)
  end

  defp reconcile_worker_exits(%State{} = state) do
    Enum.reduce(state.running, state, fn {runtime_key, meta}, state_acc ->
      with {:ok, fiber} <- fetch_fiber_full(runtime_key, state_acc),
           fiber = with_run_launch(fiber, meta),
           true <- Shuttle.Lifecycle.exit_ends_worker?(fiber) do
        SessionReconciliation.reap_exited_session(
          state_acc,
          fiber_address(meta),
          fiber,
          meta.session,
          runtime_key
        )
      else
        _ -> state_acc
      end
    end)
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
      fiber =
        put_in(
          fiber,
          [Access.key("shuttle", %{}), Access.key("runtime", %{}), "dispatched_at"],
          launched
        )

      case session_uuid do
        :keep ->
          fiber

        uuid ->
          put_in(
            fiber,
            [Access.key("shuttle", %{}), Access.key("runtime", %{}), "session_uuid"],
            uuid
          )
      end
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

  defp reconcile_missing_running_sessions(%State{running: running} = state)
       when map_size(running) == 0 do
    state
  end

  defp reconcile_missing_running_sessions(%State{} = state) do
    Enum.reduce(state.running, state, fn {_runtime_key, %{session: session} = meta}, state_acc ->
      fiber_id = fiber_address(meta)

      if already_running_session?(state_acc, session) do
        state_acc
      else
        Logger.info("Detected missing worker session: #{fiber_id} session=#{session}")
        stop_watcher(meta)

        record_orphaned_running_worker(state_acc, fiber_id, meta)
      end
    end)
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
            stop_live_session(state, slug, untracked_session(state, fiber, slug, uid))

          _ ->
            {:ok, :no_session}
        end

      _ ->
        {:error,
         "could not verify the identity of #{identifier}; no untracked worker was stopped"}
    end
  end

  defp untracked_session(state, _fiber, slug, uid) do
    session = Dispatcher.session_name(slug, uid)
    session = session && Shuttle.Terminal.worker_name(state.runner, session)
    if session && already_running_session?(state, session), do: session
  end

  defp stop_live_session(_state, _slug, nil), do: {:ok, :no_session}

  defp stop_live_session(state, slug, session) do
    case Shuttle.WorkerBackend.stop(state.runner, session) do
      {_output, 0} ->
        {:ok, session}

      {output, status} ->
        Logger.error("stopping untracked #{slug}: stop exited #{inspect(status)}: #{output}")
        {:error, "stopping the worker failed (exit #{inspect(status)}): #{output}"}
    end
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

    case fetch_fiber_full(fiber_id, state) do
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

          standing?(fiber) ->
            StandingRoles.conclude_standing_run(fiber_id,
              observed: Map.get(meta, :run_observation, fiber),
              runner: state.runner,
              own_host_id: state.own_host_id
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

  # ── Resume-loop circuit breaker ──

  # Record a finished worker's lifetime against the breaker. A healthy run
  # (lived ≥ threshold) clears the fiber's loop count; a rapid death increments
  # it and may open the circuit. Scoped to the exits that can be relaunched
  # without a human: a still-active oneshot's, and a standing run started for
  # messages.
  defp note_worker_lifetime(%State{} = state, runtime_key, fiber, meta) do
    if worker_lifetime_ms(meta) >= @resume_loop_rapid_exit_threshold_ms do
      %{state | resume_loop: Map.delete(state.resume_loop, runtime_key)}
    else
      bump_resume_loop(state, runtime_key, fiber)
    end
  end

  # A standing run started for messages is restarted outside the schedule
  # while its messages wait, so a run that failed them feeds the breaker that
  # holds the next launch for the inbox (and the next scheduled run): one that
  # ended without a clean handoff, or with a turn-asking entry that was due
  # before it started still pending. A run that took its messages and handed off ends
  # the sequence, however short it was.
  defp note_inbox_run_exit(%State{} = state, runtime_key, fiber, meta) do
    if Shuttle.Continuation.clean_handoff_since_dispatch?(fiber) and
         not messages_left_waiting?(state, meta, fiber),
       do: clear_resume_loop(state, runtime_key),
       else: note_worker_lifetime(state, runtime_key, fiber, meta)
  end

  # Whether the fiber's inbox still holds an entry asking for a turn that was
  # queued, and due, before the worker started. An unreadable inbox counts as holding
  # one.
  defp messages_left_waiting?(state, meta, fiber) do
    started = Map.get(meta, :started_at)
    key = context_receiver_key(state, meta, fiber)

    with {:ok, output} <-
           Shuttle.CLI.run(["inbox", "ls", key, "--json"], stderr_to_stdout: false),
         {:ok, entries} when is_list(entries) <- Jason.decode(output) do
      Enum.any?(entries, fn entry ->
        entry["turn"] != "none" and
          (not match?(%DateTime{}, started) or
             (not_after?(entry["queued_at"], started) and
                not_after?(entry["not_before"], started)))
      end)
    else
      _ -> true
    end
  end

  # Whether a stamp is no later than `started`; an absent or unreadable one is.
  defp not_after?(stamp, started) do
    case DateTime.from_iso8601(to_string(stamp)) do
      {:ok, at, _} -> DateTime.compare(at, started) != :gt
      _ -> true
    end
  end

  # Wall-clock lifetime of a worker from its running metadata. Clamped to ≥ 0 so
  # a backward clock step (observed on this host) can't read as a huge lifetime
  # and mask a loop — a non-positive diff counts as a rapid exit. An absent
  # started_at is treated as healthy (don't trip on missing data).
  defp worker_lifetime_ms(meta) do
    case Map.get(meta, :started_at) do
      %DateTime{} = started -> max(0, DateTime.diff(DateTime.utc_now(), started, :millisecond))
      _ -> @resume_loop_rapid_exit_threshold_ms
    end
  end

  defp bump_resume_loop(%State{} = state, runtime_key, fiber) do
    now = DateTime.utc_now()

    entry =
      Map.get(state.resume_loop, runtime_key, %{
        count: 0,
        opened_at: nil,
        fiber_id: fiber_address(fiber),
        uid: metadata_uid(fiber)
      })

    count = entry.count + 1
    tripping? = count >= @resume_loop_max_rapid_exits

    if tripping? do
      Logger.warning(
        "Resume-loop breaker open for #{fiber_address(fiber)}: #{count} consecutive rapid " <>
          "worker exits (each < #{div(@resume_loop_rapid_exit_threshold_ms, 1000)}s) — pausing " <>
          "autonomous dispatch for #{div(@resume_loop_cooldown_ms, 60_000)}m (force-dispatch to override)"
      )
    end

    opened_at = if tripping?, do: now, else: entry.opened_at

    %{
      state
      | resume_loop:
          Map.put(state.resume_loop, runtime_key, %{entry | count: count, opened_at: opened_at})
    }
  end

  # True while the breaker is open AND inside its cooldown window. After the
  # cooldown elapses the fiber is eligible again (one retry); a healthy run then
  # clears the entry, while another rapid death re-opens it immediately (count is
  # already past the threshold), so a persistent loop is bounded to one attempt
  # per cooldown instead of one per poll.
  defp resume_loop_open?(%State{} = state, runtime_key) do
    case Map.get(state.resume_loop, runtime_key) do
      %{opened_at: %DateTime{} = opened} ->
        DateTime.diff(DateTime.utc_now(), opened, :millisecond) < @resume_loop_cooldown_ms

      _ ->
        false
    end
  end

  # Clear the breaker for a fiber — a human force-dispatch is an explicit "go",
  # overriding any paused loop, and the next poll's eviction also drops entries
  # for fibers that left the active candidate set.
  defp clear_resume_loop(%State{} = state, runtime_key) do
    %{state | resume_loop: Map.delete(state.resume_loop, runtime_key)}
  end

  # True while a dispatch-preflight refusal is still inside its cooldown window
  # (see `@preflight_cooldown_ms`). Read straight off `dispatch_failures` — the
  # refusal is already recorded there for the `blocked` snapshot, so the breaker
  # needs no state of its own.
  #
  # `record_dispatch_failure/3` refreshes `attempted_at` on each attempt, so the
  # window restarts from the last *attempt*: the fiber gets one retry per
  # cooldown while the problem persists, and the moment a dispatch succeeds the
  # entry is deleted and the fiber is immediately eligible again.
  #
  # `:project_dir_missing` rides the same breaker, and for the same reason with
  # sharper teeth: a checkout that is absent (or that this daemon is DENIED —
  # the two are one `File.dir?` answer) will not appear between two ticks, and
  # under a macOS file provider each re-stat costs a TCC prompt on someone's
  # screen. One attempt per cooldown, not one per tick.
  #
  # `:tmux_server_unavailable` rides it too: no tmux server on macOS is a state
  # only a human can leave (by starting a tmux server from their terminal).
  #
  # `:uid_missing` rides it so a fiber without an id logs its refusal once per
  # cooldown rather than every tick until someone runs `felt backfill-ids`.
  defp preflight_cooldown_open?(%State{} = state, runtime_key) do
    case Map.get(state.dispatch_failures, runtime_key) do
      %{reason: {tag, _detail}, attempted_at: %DateTime{} = at}
      when tag in [
             :uid_missing,
             :wrapper_unresolved,
             :work_dir_missing,
             :project_dir_missing,
             :tmux_server_unavailable,
             :transcript_held
           ] ->
        DateTime.diff(DateTime.utc_now(), at, :millisecond) < @preflight_cooldown_ms

      _ ->
        false
    end
  end

  # Failed launches do not produce worker exits for the resume-loop breaker.
  # Two identical failures establish a loop; park it for five minutes, while
  # dependency readiness remains a next-poll retry. Force dispatch bypasses
  # eligibility, and success clears dispatch_failures through register_running.
  defp dispatch_failure_cooldown_open?(state, runtime_key) do
    case Map.get(state.dispatch_failures, runtime_key) do
      %{reason: {:backend_not_ready, _}} ->
        false

      %{attempts: attempts, attempted_at: %DateTime{} = at} when attempts >= 2 ->
        DateTime.diff(DateTime.utc_now(), at, :millisecond) < @dispatch_failure_cooldown_ms

      _ ->
        false
    end
  end

  # ── Stale running entries ──

  # Drop `fiber_id`'s running entry when its session is gone, so an explicit
  # dispatch or claim never bounces off a worker that already died.
  defp reconcile_running_fiber(%State{} = state, fiber_id) do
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
  defp resolved_uid(state, fiber_id, runtime_key) do
    metadata_uid(running_worker(state, fiber_id)) ||
      if(Shuttle.ULID.valid?(runtime_key), do: runtime_key)
  end

  # Is a worker present in this tmux session? `present?` treats an inconclusive
  # `has-session` as present, so reconcile won't drop a live worker's running
  # entry (nor free its name for a resume) on a transient tmux failure — only a
  # confirmed `:gone` does. The reconcile/liveness twin of dispatch's
  # check_not_running.
  defp already_running_session?(%State{} = state, session) do
    Shuttle.WorkerBackend.present?(state.runner, session)
  end

  # The fiber's live terminal worker session, else nil.
  defp live_tmux_session(%State{} = state, fiber_id, uid),
    do: live_session_for_fiber(state, fiber_id, uid)

  # Does this daemon track a worker for the fiber? Matched by slug and by
  # runtime key: a fiber renamed mid-flight has the OLD slug in its running
  # meta, so only the uid-shaped runtime key finds it.
  defp tracked?(%State{} = state, fiber_id, runtime_key) do
    running_key(state, fiber_id) != nil or Map.has_key?(state.running, runtime_key)
  end

  # Tracked assignments retain ownership on uncertainty. For an untracked
  # fiber, use the dispatcher's gate against its current durable evidence.
  defp open_session?(%State{} = state, fiber_id, runtime_key, _uid) do
    open_worker_check(state, fiber_id, runtime_key) != :ok
  end

  defp open_worker_check(state, fiber_id, runtime_key) do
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
  defp available_slots(%State{max_concurrent_workers: :infinity}), do: :infinity

  defp available_slots(%State{} = state) do
    max(state.max_concurrent_workers - map_size(state.running), 0)
  end

  # A worker leaving the registry gives a claimed terminal back to the human
  # once the harness in it has exited.
  defp remove_running(%State{} = state, runtime_key) do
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

  defp context_receiver_key(state, meta, fiber) do
    fiber_id = fiber_address(meta)
    store = Map.get(meta, :felt_store) || owning_store(fiber_id, state)
    uid = metadata_uid(meta) || (fiber && fiber["uid"])
    Shuttle.Delivery.fiber_key(store, uid, (fiber && fiber["id"]) || fiber_id)
  end

  defp persist_context_receiver(state, meta, worker) do
    fiber_id = fiber_address(meta)

    fiber =
      case fetch_fiber_full(fiber_id, state) do
        {:ok, fiber} -> fiber
        _ -> cached_fiber(state, fiber_id)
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
  defp cut_open_session_for_fresh(%State{} = state, fiber_id, runtime_key, uid, opts) do
    forced_fresh? =
      (Keyword.get(opts, :force, false) or Keyword.get(opts, :inbox_replace, false)) and
        Keyword.get(opts, :resume_mode) == "fresh"

    if forced_fresh? and open_session?(state, fiber_id, runtime_key, uid) do
      cut_open_session(state, fiber_id, uid)
    else
      {:ok, state}
    end
  end

  # A cut stamps a clean exit only after the backend confirms the worker is
  # gone. Failed stops retain both ownership and the existing marker.
  defp cut_open_session(%State{} = state, fiber_id, uid) do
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

  defp new_running_meta(fiber_id, fiber, session, agent_id, felt_store) do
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

  # The one "a worker just started for this fiber" seam, shared by dispatch and
  # claim: start the liveness watcher and, on success, register the entry.
  # `running` is an in-memory watcher registry, not persisted — tmux is the
  # source of truth; a restart re-adopts live sessions.
  defp migrate_worker(state, plan) do
    plan = put_in(plan.worker[:context_harness], worker_cli(plan.worker, plan.from))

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
    keys = [runtime_key_for_fiber(plan.from), runtime_key_for_fiber(plan.to)]
    key = worker.uid || worker.fiber_id

    %{
      state
      | running: state.running |> Map.drop(keys) |> Map.put(key, worker),
        dispatch_failures: Map.drop(state.dispatch_failures, keys),
        resume_loop: Map.drop(state.resume_loop, keys)
    }
    |> note_running(key)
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
         {:ok, _, _, _} <- persist_context_receiver(state, old, nil),
         {:ok, epoch, harness, address} <- persist_context_receiver(state, new, new),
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

  defp recover_migrations(state) do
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

  defp refresh_migration_documents(state, plan) do
    Enum.reduce([plan.from, plan.to], state, fn fiber, state ->
      state = refresh_document_entry(state, fiber["id"])
      # Degraded listings are still dispatch inputs. Replace their old runtime
      # too, so a failed next read cannot resurrect the source's moved UUID.
      case fetch_fiber_full(fiber["id"], state) do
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

  defp register_running(%State{} = state, fiber_id, runtime_key, meta) do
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

  defp stop_watcher(meta) do
    if is_pid(meta.pid) and Process.alive?(meta.pid) do
      try do
        WorkerWatcher.stop(meta.pid)
      catch
        :exit, {:noproc, _} -> :ok
        :exit, :noproc -> :ok
      end
    end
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
        case find_unreadable_row(state, fiber_id) do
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
  def iso_to_unix_ms(iso) when is_binary(iso) and iso != "" do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> DateTime.to_unix(dt, :millisecond)
      _ -> nil
    end
  end

  def iso_to_unix_ms(_), do: nil

  defp dispatch_prompt_context(fiber, opts) do
    case StandingRoles.standing_role_from_fiber(fiber) do
      {:ok, role} ->
        if StandingRole.standing?(role) do
          now = DateTime.utc_now()

          cond do
            Keyword.get(opts, :inbox, false) ->
              {:standing_run, StandingRole.inbox_run_id(now), :ad_hoc}

            Keyword.get(opts, :ad_hoc, false) ->
              {:standing_run, StandingRole.ad_hoc_run_id(now), :ad_hoc}

            true ->
              # A resumed run keeps the awaiting run's id; only a fresh scheduled
              # run mints a new id. The run id flows into the dispatch
              # marker. See StandingRole.dispatch_run_id.
              {:standing_run, StandingRole.dispatch_run_id(role, now)}
          end
        else
          :constitution
        end

      _ ->
        :constitution
    end
  end

  defp running_prompt_metadata({:standing_run, run_id}), do: %{state: "running", run_id: run_id}

  defp running_prompt_metadata({:standing_run, run_id, :ad_hoc}),
    do: %{state: "running", run_id: run_id, run_kind: "ad_hoc"}

  defp running_prompt_metadata(_), do: %{}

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

  defp protect_change_read(%{change_task: nil} = state, _id), do: state

  defp protect_change_read(state, id) do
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

  defp unreadable_entries(state) do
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
            do: Map.update!(acc, store, &overlay_rows(&1, changes)),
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

  defp add_poll_health(snapshot, %State{} = state) do
    snapshot
    |> Map.put(:incarnation, state.daemon_incarnation)
    |> Map.put(:poll_health, %{
      state:
        if(state.reconciliation_hold,
          do: "reconciliation_required",
          else: if(state.poll_check_in_progress, do: "reading", else: "idle")
        ),
      reconciliation_hold: state.reconciliation_hold,
      boot_hold: state.boot_hold,
      stall_timeout_ms: state.stall_timeout_ms,
      full_scan_budget_ms: state.full_scan_budget_ms,
      discovery: discovery_snapshot(state),
      incremental_discovery: %{
        interval_ms: state.change_interval_ms,
        stores: state.change_health
      },
      stalls: state.poll_stalls,
      last_stalled_at: iso8601_or_nil(state.last_poll_stalled_at)
    })
  end

  defp discovery_snapshot(state) do
    Map.new(state.felt_stores, fn store ->
      info = Map.get(state.discovery, store, %{})

      {store,
       %{
         mode: Map.get(info, :mode, :full),
         last_full_duration_ms: Map.get(info, :last_full_duration_ms),
         last_full_completed_at: epoch_iso(Map.get(info, :last_full_completed_at)),
         next_full_due_at: epoch_iso(Map.get(info, :next_full_due_at)),
         hot_set_size: Map.get(info, :hot_size, 0)
       }}
    end)
  end

  defp epoch_iso(ms) when is_integer(ms) do
    ms |> DateTime.from_unix!(:millisecond) |> DateTime.to_iso8601()
  end

  defp epoch_iso(_), do: nil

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
