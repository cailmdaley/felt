defmodule Shuttle.RemoteFiberRegistry do
  @moduledoc """
  Polls each configured remote Shuttle daemon's owner-only kanban feed
  (`GET /api/v1/fibers?shuttle=true`), caches the latest feed per origin, and
  exposes it to the local daemon's composite board endpoint.

  This is the fiber-feed sibling of `Shuttle.RemoteRegistry`. Both consume the
  same `:remotes` config and the same HTTP-transport behaviour
  (`Shuttle.RemoteRegistry.Client`), but they own deliberately separate
  concerns:

    * **`RemoteRegistry`** polls `/state` as a fast health probe and drives the
      self-healing recovery cascade (SSH check / daemon restart). Its loop must
      stay responsive.

    * **`RemoteFiberRegistry`** (this module) polls the heavier `/fibers` feed
      for the cross-host board and thread reconciliation. A fetch failure must
      NOT perturb recovery — it only marks the origin's feed stale.

  Keeping them apart matters for two reasons: a slow or failing fiber feed never
  triggers an SSH recovery, and the two endpoints have different latency
  profiles (a busy remote's `/state` answers in milliseconds while its `/fibers`
  is genuinely ~7-8s). Because a healthy feed fetch can take seconds, no fetch
  runs in the GenServer: each is a supervised `Task` (`async_nolink`), and a
  caller that asked for one is parked until it lands.

  Readers never call the registry. It publishes each feed to an ETS table as it
  changes, and `feeds/0` and `cached_feeds/0` build their views from that table.
  The rows live only there: they are megabytes on a busy fleet, and a copy in
  the registry's own heap would be walked by every collection.

  ## Composition

  The local daemon's `GET /api/v1/fibers/composite` concatenates this registry's
  cached remote feeds with the local owner feed (from
  `Shuttle.Poller.cached_fiber_documents/1`). Each feed row is the same
  owner-served entry shape (`felt_store` / `path` / `fiber` / `runtime`), so the
  composite is a flat per-fiber list with reconciled liveness: each host stamps
  its own workers' tmux liveness at serve time, so there is exactly one observer
  per fiber and no cross-observer disagreement to produce a column bounce.

  ## Disk persistence

  Since a fiber that names a `host` is served ONLY by that host's daemon, a
  remote-owned card reaches this board through this cache and nowhere else — the
  file is on every machine's loom, but only the owner is allowed to speak for
  it. Memory-only caching therefore meant two real holes: a daemon restart
  during an outage made every remote-owned card *vanish* rather than read
  "waiting on <host>", and every boot had a warming gap where remote columns
  blinked out.

  So each remote's feed is written as JSON under
  `$SHUTTLE_DATA_DIR/remote-fibers/<name>.json` when its rows change and read back when
  the remote joins the fleet, exactly as `Shuttle.RemoteTemporalRegistry` does for the temporal
  feeds. Two deliberate differences from that sibling:

    * **Restored rows are stale by construction.** Temporal restores
      `last_polled_at` and lets time do the work: its staleness bound is
      minutes wide and measures the age of the data, which a restore does not
      change. This registry's window is `stale_multiplier × poll_interval`
      at the current reader-driven cadence and claims the owner was just observed, so a quick
      daemon bounce would serve restored rows as *fresh*.
      An entry read from disk is last-known-good, not observed, so it carries
      `remembered?: true`, which forces `stale?/2` regardless of the clock; a
      cold 200 sets it too, and only a warm success clears it.
      `last_polled_at` is restored unfaked. A run of 304s rewrites the file only
      every ten minutes, so for a host still away after a restart "last seen at
      T" can read up to ten minutes early, never late.

    * **Only a warm success is written.** A cold 200 holds remembered rows
      (ours, or the owner's remembered feed when we hold none) and adopts the
      cold feed's etag; persisting that pair would let a restart restore rows
      behind a cold etag, whose first conditional fetch 304s and would then
      mark those rows fresh. Writing only on results
      that advance `last_polled_at` (a warm 200 and a 304) keeps the invariant
      that a persisted etag always describes the persisted rows.

  A live 200 replaces the restored rows wholesale, so disk can never resurrect a
  fiber the owner has since dropped, closed, or reassigned. Read or write
  failures are warm-start misses, never crashes and never a wipe of good
  in-memory data.

  ## Test injection

  Like `RemoteRegistry`, the HTTP transport is the `Shuttle.RemoteRegistry.Client`
  behaviour so tests substitute a deterministic stub. Tests start the registry
  with `auto_poll: false` and drive it with `refresh_now/1`, which returns once
  every remote's fetch has landed, and point `:store_dir` at a tmp dir.
  """

  use GenServer
  require Logger

  alias Shuttle.RegistryCommon
  alias Shuttle.Remote

  @default_tick_interval_ms 1_000
  @default_request_timeout_ms 20_000

  # How far the file's `last_polled_at` may fall behind while the rows stand.
  @resave_ms 600_000

  defmodule State do
    @moduledoc false
    defstruct [
      :remotes,
      :client,
      :task_supervisor,
      :tick_timer_ref,
      :tick_interval_ms,
      :request_timeout_ms,
      :remotes_token,
      :store_dir,
      :clock,
      :table,
      last_read_at: nil,
      reload_from_file?: false,
      # name => everything known about the feed but its rows, which are in :table
      feeds: %{},
      # ref => remote name, for the in-flight fetch guard
      tasks: %{},
      # [{from, names}]: refresh callers and the fetches each still waits for
      waiters: []
    ]
  end

  # ── Client ──

  @doc """
  Starts the registry. Accepts:

    * `:remotes` — list of `%Shuttle.Remote{}` (or maps/keyword lists). Omit it
      and the fleet resolves through `Shuttle.Remotes.configured/0`, and the
      registry follows the fleet file on each tick. Passing this opt pins the
      list for the registry's lifetime.
    * `:client` — module implementing `Shuttle.RemoteRegistry.Client`. Defaults
      to `Shuttle.RemoteRegistry.Client.Default`.
    * `:task_supervisor` — `Task.Supervisor` name for the async fetches.
      Defaults to `Shuttle.TaskSupervisor`.
    * `:tick_interval_ms` — registry tick cadence. Defaults to 1_000.
    * `:request_timeout_ms` — per-fetch HTTP timeout. Defaults to 20_000
      (a loaded remote's healthy `/fibers` latency is ~7-8s).
    * `:auto_poll` — schedule the background tick. Defaults to `true`; tests set
      `false` and drive deterministically with `refresh_now/1`.
    * `:store_dir` — directory the per-remote JSON caches live in. Defaults to
      `$SHUTTLE_DATA_DIR/remote-fibers` (`~/.shuttle/remote-fibers`); `nil`
      disables persistence entirely.
    * `:clock` — zero-arity fun returning the current `DateTime`, read for every
      attempt, success and staleness decision. Defaults to
      `&DateTime.utc_now/0`; tests pass a fake clock they advance.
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

  # The default on-disk home for the per-remote caches, honoring the same env
  # the rest of the daemon's host-local state does.
  defp default_store_dir, do: Path.join(Shuttle.data_dir(), "remote-fibers")

  @doc """
  Returns the cached feed map keyed by remote name. Each value carries
  `:fibers` (the list of owner-served entry maps), `:stores` (that host's
  store-registry origin block, which `/api/v1/felt-stores` serves),
  `:last_polled_at`, `:stale`, and `:last_error`.

  An empty map means no remotes are configured (or the registry isn't running —
  callers tolerate this for graceful degradation).
  """
  @spec feeds() :: %{String.t() => map()}
  def feeds, do: feeds(Shuttle.Env.server(__MODULE__))

  @spec feeds(GenServer.server()) :: %{String.t() => map()}
  def feeds(server), do: read_demanding(server, &rows/2)

  @doc """
  `feeds/1` with each feed's rows replaced by a term that moves when they do, for
  a reader that asks only whether anything changed.
  """
  def feed_versions(server \\ Shuttle.Env.server(__MODULE__)),
    do: read_demanding(server, &rows_version/2)

  @doc "Read cached feeds for background reconciliation without requesting faster polling."
  def cached_feeds(server \\ Shuttle.Env.server(__MODULE__)),
    do: read_feeds(server, &rows/2)

  # A read by someone watching, which keeps the polling at its full cadence.
  defp read_demanding(server, rows) do
    view = read_feeds(server, rows)
    GenServer.cast(server, :read)
    view
  end

  defp read_feeds(server, rows),
    do: RegistryCommon.read_published(__MODULE__, server, %{}, &build_feeds_view(&1, rows))

  @doc """
  Fetches every remote's feed once and returns when all have been handled. Used
  by tests to drive the registry deterministically against a stub client.
  """
  @spec refresh_now() :: :ok
  def refresh_now, do: refresh_now(Shuttle.Env.server(__MODULE__))

  @spec refresh_now(GenServer.server()) :: :ok
  def refresh_now(server),
    do: GenServer.call(server, :refresh_now, RegistryCommon.read_timeout_ms())

  @doc """
  Refreshes one remote's owner feed and returns once the fetch has landed.

  Write endpoints use this after a forwarded remote mutation so the local
  composite board's trailing refetch sees owner truth immediately instead of the
  previous scheduled-poll snapshot.
  """
  @spec refresh(String.t()) :: :ok | {:error, term()}
  def refresh(name), do: refresh(Shuttle.Env.server(__MODULE__), name)

  @doc """
  Best-effort feed invalidation after a forwarded remote mutation: refresh the
  origin's owner feed so the composite board reflects the write before the next
  scheduled poll, but only on a 2xx — a failed forward changed nothing — and
  never fail the request if the registry is down or slow.

  Accepts either call shape the write plane forwards with: a controller's
  `{:forwarded, status, body}` tuple or `Shuttle.Transition`'s raw status int.
  """
  @spec refresh_after_forward(String.t(), {:forwarded, non_neg_integer(), term()} | integer()) ::
          :ok
  def refresh_after_forward(name, {:forwarded, status, _body}),
    do: refresh_after_forward(name, status)

  def refresh_after_forward(name, status) when is_integer(status) and status in 200..299 do
    refresh(name)
    :ok
  catch
    :exit, _reason -> :ok
  end

  def refresh_after_forward(_name, _result), do: :ok

  @spec refresh(GenServer.server(), String.t()) :: :ok | {:error, term()}
  def refresh(server, name) when is_binary(name) do
    RegistryCommon.read(server, {:refresh, name}, {:error, :not_running})
  end

  # ── Server ──

  @impl true
  def init(opts) do
    remotes = RegistryCommon.configured_remotes(opts)
    store_dir = Keyword.get(opts, :store_dir, default_store_dir())
    clock = Keyword.get(opts, :clock, &DateTime.utc_now/0)

    state = %State{
      remotes: remotes,
      # Only a registry whose fleet came from the file follows the file. One
      # given an explicit `:remotes` opt keeps that list for its lifetime.
      reload_from_file?: not Keyword.has_key?(opts, :remotes),
      remotes_token: Shuttle.Remotes.config_token(),
      client: Keyword.get(opts, :client, Shuttle.RemoteRegistry.Client.Default),
      task_supervisor: Keyword.get(opts, :task_supervisor, Shuttle.TaskSupervisor),
      tick_interval_ms: Keyword.get(opts, :tick_interval_ms, @default_tick_interval_ms),
      request_timeout_ms: Keyword.get(opts, :request_timeout_ms, @default_request_timeout_ms),
      store_dir: store_dir,
      clock: clock,
      table: RegistryCommon.publish_table(__MODULE__, clock)
    }

    state = Enum.reduce(remotes, state, &add_remote(&2, &1))

    auto_poll = Keyword.get(opts, :auto_poll, true)

    Logger.info(
      "RemoteFiberRegistry: configured #{length(remotes)} remote(s): " <>
        inspect(Enum.map(remotes, & &1.name))
    )

    state =
      if not auto_poll do
        state
      else
        RegistryCommon.schedule_tick(state, 0)
      end

    {:ok, state}
  end

  @impl true
  def handle_cast(:read, state), do: {:noreply, RegistryCommon.mark_read(state)}

  @impl true
  def handle_call(:refresh_now, from, state) do
    state = state |> RegistryCommon.mark_read() |> reload_remotes()
    refresh_and_park(state, from, state.remotes)
  end

  def handle_call({:refresh, name}, from, state) do
    case Enum.find(state.remotes, &(&1.name == name)) do
      %Remote{} = remote -> refresh_and_park(state, from, [remote])
      nil -> {:reply, {:error, :not_configured}, state}
    end
  end

  # A fetch started before the call may predate the write the caller wants to
  # see, so it is superseded rather than joined. A caller already parked on the
  # superseded fetch is answered by its replacement.
  defp refresh_and_park(state, _from, []), do: {:reply, :ok, state}

  defp refresh_and_park(state, from, remotes) do
    state =
      Enum.reduce(remotes, state, fn remote, acc ->
        acc |> revoke_fetch(remote.name) |> start_fetch(remote)
      end)

    {:noreply, %{state | waiters: [{from, Enum.map(remotes, & &1.name)} | state.waiters]}}
  end

  @impl true
  def handle_info({:tick, _token}, state) do
    state = start_due_fetches(state)
    state = RegistryCommon.schedule_tick(state, state.tick_interval_ms)
    {:noreply, state}
  end

  # A fetch Task completed normally. Demonitor+flush drops the trailing :DOWN.
  def handle_info({ref, {name, result}}, state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    {:noreply, finish_fetch(state, ref, name, result)}
  end

  # A fetch Task crashed before sending a result (the Default client rescues, so
  # this is rare). Record the failure (without flipping the badge) and clear the
  # in-flight guard.
  def handle_info({:DOWN, ref, :process, _pid, reason}, state) when is_reference(ref) do
    case state.tasks do
      %{^ref => name} ->
        Logger.warning("RemoteFiberRegistry: #{name} fiber fetch crashed: #{inspect(reason)}")
        {:noreply, finish_fetch(state, ref, name, {:error, reason})}

      _ ->
        {:noreply, state}
    end
  end

  def handle_info(_msg, state), do: {:noreply, state}

  defp now(%State{clock: clock}), do: clock.()

  # ── Published feeds ──

  # `rows` is nil when the feed's rows have not changed: they are then left in
  # the table rather than copied into it again, under the version they had.
  # Rows without the owner's etag cannot be told apart, so each fetch is a version.
  defp put_feed(%State{} = state, name, entry, rows) do
    published = {{:feed, name}, Map.drop(entry, [:saved_at, :etag, :last_attempt_at])}

    :ets.insert(state.table, [
      published | if(rows, do: [{{:rows, name}, rows, entry.etag || make_ref()}], else: [])
    ])

    %{state | feeds: Map.put(state.feeds, name, entry)}
  end

  defp rows(table, name) do
    case :ets.lookup(table, {:rows, name}) do
      [{_key, rows, _version}] -> rows
      [] -> []
    end
  end

  defp rows_version(table, name) do
    if :ets.member(table, {:rows, name}),
      do: :ets.lookup_element(table, {:rows, name}, 3)
  end

  # ── Fleet reload ──

  # Same mtime-gated reload as `Shuttle.RemoteRegistry`: one stat per tick.
  defp reload_remotes(%State{} = state) do
    next = RegistryCommon.reload_fleet(state, :feeds, &initial_entry/1)

    if next.feeds == state.feeds do
      next
    else
      for name <- Map.keys(state.feeds), not is_map_key(next.feeds, name) do
        :ets.delete(state.table, {:feed, name})
        :ets.delete(state.table, {:rows, name})
      end

      Enum.reduce(next.feeds, next, fn {name, entry}, acc ->
        if is_map_key(state.feeds, name),
          do: put_feed(acc, name, entry, nil),
          else: add_remote(acc, entry.remote)
      end)
    end
  end

  # A remote joins with what the disk remembers of it, whether it was there at
  # boot or came later: a discovered peer is never in the fleet at boot.
  defp add_remote(%State{} = state, remote) do
    {entry, rows} = state.store_dir |> RegistryCommon.load(remote.name) |> restore(remote)
    put_feed(state, remote.name, entry, rows)
  end

  # ── Fetch orchestration ──

  # Every fetch cycle — tick or `refresh_now/1` — starts by picking up a fleet
  # edit, so the two paths can never disagree about the fleet.
  defp start_due_fetches(%State{} = state) do
    state |> reload_remotes() |> start_due_fetches_for_fleet()
  end

  defp start_due_fetches_for_fleet(%State{} = state) do
    now_ms = DateTime.to_unix(now(state), :millisecond)
    in_flight = MapSet.new(Map.values(state.tasks))

    Enum.reduce(state.remotes, state, fn remote, acc ->
      entry = Map.get(acc.feeds, remote.name, initial_entry(remote))

      if MapSet.member?(in_flight, remote.name) or
           not due?(entry, RegistryCommon.polling_remote(state, remote), now_ms) do
        acc
      else
        start_fetch(acc, remote)
      end
    end)
  end

  # Gate the next attempt on `last_attempt_at` (not `last_polled_at`) so a
  # permanently-slow origin retries at its configured cadence rather than every
  # tick.
  defp due?(%{last_attempt_at: %DateTime{} = last}, %Remote{} = remote, now_ms) do
    now_ms - DateTime.to_unix(last, :millisecond) >= remote.poll_interval_ms
  end

  defp due?(_entry, _remote, _now_ms), do: true

  defp start_fetch(%State{} = state, %Remote{} = remote) do
    client = state.client
    timeout = state.request_timeout_ms
    name = remote.name
    etag = get_in(state.feeds, [name, :etag])

    task =
      Task.Supervisor.async_nolink(state.task_supervisor, fn ->
        {name, fetch_fibers(remote, client, timeout, etag)}
      end)

    feeds = Map.update!(state.feeds, name, &%{&1 | last_attempt_at: now(state)})
    %{state | tasks: Map.put(state.tasks, task.ref, name), feeds: feeds}
  end

  # A revoked task may finish, but its unregistered reference cannot publish.
  defp revoke_fetch(state, name) do
    {revoked, tasks} = Enum.split_with(state.tasks, fn {_ref, origin} -> origin == name end)
    Enum.each(revoked, fn {ref, _origin} -> Process.demonitor(ref, [:flush]) end)
    %{state | tasks: Map.new(tasks)}
  end

  defp finish_fetch(%State{} = state, ref, name, result) do
    case Map.pop(state.tasks, ref) do
      {nil, _tasks} ->
        state

      {_name, tasks} ->
        %{state | tasks: tasks} |> record_result(name, result) |> settle_waiters(name)
    end
  end

  # A vanished entry means a fleet reload dropped the remote while its fetch was
  # in flight. Drop the late result rather than resurrecting an entry the
  # reconcile decided is gone — nothing would ever evict it, and it would read to
  # the composite's origins block as a permanently-stale host that does not exist.
  defp record_result(%State{} = state, name, result) do
    case state.feeds do
      %{^name => entry} ->
        {updated, rows} = apply_result(entry, result, now(state))
        put_feed(state, name, maybe_persist(state, name, updated, rows), rows)

      _ ->
        state
    end
  end

  # Answer every refresh caller whose last awaited fetch this was.
  defp settle_waiters(%State{} = state, name) do
    waiters =
      Enum.flat_map(state.waiters, fn {from, names} ->
        case List.delete(names, name) do
          [] ->
            GenServer.reply(from, :ok)
            []

          waiting ->
            [{from, waiting}]
        end
      end)

    %{state | waiters: waiters}
  end

  # Conditional fetch: send the last etag as `If-None-Match`. A 304 is SUCCESS
  # with an unchanged feed (`{:ok, :not_modified}`) — the cached fibers stay put
  # and only `last_polled_at` advances, so the stale badge clears without moving
  # a byte of feed. A 200 carries the new fibers, the fresh etag, and the
  # server's `cache` staleness metadata.
  #
  # Clients that implement only the unconditional get/2 (test stubs, older
  # transports) fall back to it: no etag is sent, every response is a full 200,
  # and the etag stays nil — correct, just without the 304 optimization.
  defp fetch_fibers(%Remote{} = remote, client, timeout_ms, etag) do
    url = Remote.fibers_url(remote)

    case RegistryCommon.conditional_get(client, url, etag, timeout_ms) do
      {:ok, 304, headers, _body} ->
        # The 304 has no body, so the fresh cache metadata rides the
        # `x-shuttle-cache` header — carry it so `refreshed_at`/`state` don't
        # freeze across a run of 304s.
        {:ok, {:not_modified, cache_from_header(headers)}}

      {:ok, status, headers, body} when status in 200..299 ->
        decode_feed(body, RegistryCommon.header_value(headers, "etag"))

      {:ok, status, _headers, _body} ->
        {:error, {:http_status, status}}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp decode_feed(body, etag) do
    case Jason.decode(body) do
      {:ok, %{"fibers" => fibers} = env} when is_list(fibers) ->
        {:ok,
         {fibers, etag, Map.get(env, "cache"), Map.get(env, "stores"),
          list_or_empty(Map.get(env, "unreadable"))}}

      # Well-formed envelope without a fibers list (e.g. an error envelope):
      # treat as zero owned fibers rather than a transport failure.
      {:ok, %{} = env} ->
        {:ok,
         {[], etag, Map.get(env, "cache"), Map.get(env, "stores"),
          list_or_empty(Map.get(env, "unreadable"))}}

      _ ->
        {:error, :malformed_json}
    end
  end

  defp cache_from_header(headers) do
    case RegistryCommon.header_value(headers, "x-shuttle-cache") do
      value when is_binary(value) ->
        case Jason.decode(value) do
          {:ok, %{} = cache} -> cache
          _ -> nil
        end

      _ ->
        nil
    end
  end

  # ── Feed entries ──

  defp initial_entry(%Remote{} = remote) do
    %{
      # `last_polled_at` as the file on disk has it.
      saved_at: nil,
      # The owner's store-registry origin block (felt stores, picker projects,
      # native-folder-picker flag), carried on the same feed so the local
      # `/api/v1/felt-stores` never has to fetch a loaded remote live.
      stores: nil,
      unreadable: [],
      last_polled_at: nil,
      last_attempt_at: nil,
      last_error: nil,
      # Last etag seen from this remote's feed (sent as If-None-Match) and the
      # server's `cache` staleness metadata (state/refreshed_at/…), surfaced so
      # the board renders "stale as of T" instead of "down".
      etag: nil,
      cache: nil,
      # True while the rows are remembered rather than observed — read off disk
      # at boot, or held across the owner's cold restart — so they are stale
      # until a warm poll succeeds no matter what the clock says.
      remembered?: false,
      remote: remote
    }
  end

  # `{entry, rows}` after one fetch, `rows` nil when the held ones stand.
  #
  # 304 Not Modified: the feed is unchanged. Keep last-good rows and etag,
  # refresh the cache metadata from the header (so `refreshed_at`/`state` track),
  # and advance the success timestamps so staleness clears.
  #
  # A 304 also settles a remembered entry: only a warm success is ever written
  # to disk and a cold feed carries no etag, so a matching etag means the
  # owner's warm feed still equals the rows we hold — now observed.
  defp apply_result(entry, {:ok, {:not_modified, cache}}, now) do
    {%{
       entry
       | cache: cache || entry.cache,
         last_polled_at: now,
         last_attempt_at: now,
         last_error: nil,
         remembered?: false
     }, nil}
  end

  # A COLD 200 (owner just restarted; its first Lustre poll hasn't warmed the
  # cache) carries the owner's remembered feed from before its restart, or no
  # rows at all. The viewer keeps the rows it already holds, which may be newer
  # than the owner's disk copy, and only a viewer holding none takes the
  # owner's, so every owner restart neither blanks nor rewinds the board. Either
  # way the rows are remembered, not observed: they are stale until a warm feed
  # arrives (`remembered?`), `last_polled_at` does not advance, and nothing is
  # persisted. Refresh etag/cache and clear the error.
  # The store block rides every owner feed, cold or warm — the picker wants it
  # from the first successful poll, not the first warm one.
  defp apply_result(
         entry,
         {:ok, {fibers, etag, %{"state" => "cold"} = cache, stores, _unreadable}},
         now
       ) do
    # With no warm poll behind it, any row held came from an earlier cold feed.
    rows = if entry.last_polled_at == nil and fibers != [], do: fibers

    {%{
       entry
       | etag: etag,
         cache: cache,
         stores: stores,
         last_attempt_at: now,
         last_error: nil,
         remembered?: true
     }, rows}
  end

  # A warm 200 REPLACES the rows wholesale — restored or not — so nothing on
  # disk can resurrect a fiber the owner has since dropped, closed, or handed to
  # another host.
  defp apply_result(entry, {:ok, {fibers, etag, cache, stores, unreadable}}, now) do
    {%{
       entry
       | stores: stores,
         unreadable: unreadable,
         etag: etag,
         cache: cache,
         last_polled_at: now,
         last_attempt_at: now,
         last_error: nil,
         remembered?: false
     }, fibers}
  end

  defp apply_result(entry, {:error, reason}, now) do
    Logger.debug("RemoteFiberRegistry: fiber fetch failed: #{inspect(reason)}")
    # A failed poll records THAT it failed but does not itself declare the feed
    # stale: last-good rows and the last-success `last_polled_at` are left
    # untouched, so a single blip only lets time accrue toward the grace window.
    # Staleness is decided purely by `stale?/2` (time since last success) — a
    # genuine outage crosses stale_multiplier × poll_interval; one 8s-timeout
    # does not.
    {%{entry | last_attempt_at: now, last_error: reason}, nil}
  end

  # ── Views ──

  # Runs in the reader's process.
  defp build_feeds_view(table, rows) do
    demand = RegistryCommon.demand(table)
    now = demand.clock.()

    for {name, entry} <- :ets.select(table, [{{{:feed, :"$1"}, :"$2"}, [], [{{:"$1", :"$2"}}]}]),
        {entry, fibers} <- read_together(table, name, entry, rows),
        into: %{} do
      {name,
       %{
         fibers: fibers,
         stores: entry.stores,
         unreadable: entry.unreadable,
         last_polled_at: entry.last_polled_at,
         stale:
           stale?(%{entry | remote: RegistryCommon.polling_remote(demand, entry.remote)}, now),
         last_error: entry.last_error,
         # The owning host's own cache-freshness signal, carried through so the
         # board can render "stale as of T" from the server's view (nil until
         # the remote serves the cache metadata block).
         cache: entry.cache
       }}
    end
  end

  # A feed's entry and its rows are published in one insert but read in two
  # steps, so a poll that lands between them would show new rows under the old
  # entry, a feed just fetched that reads as stale. The entry is read again after
  # the rows, until both are of one publish. Empty when the remote has left.
  defp read_together(table, name, entry, rows) do
    fibers = rows.(table, name)

    case :ets.lookup(table, {:feed, name}) do
      [{_key, ^entry}] -> [{entry, fibers}]
      [{_key, newer}] -> read_together(table, name, newer, rows)
      [] -> []
    end
  end

  # Staleness is purely "no successful poll within the grace window": a feed is
  # stale iff its last SUCCESS (`last_polled_at`) is older than
  # stale_multiplier × poll_interval (a `nil` last-success is always stale). A
  # failed fetch never sets a flag — it only withholds a fresh `last_polled_at`,
  # letting time accrue. This is the hysteresis: a success flips `stale?` to
  # false INSTANTLY (fast recovery), while a failure only slowly ages toward the
  # alarm.
  #
  # One clause comes before the clock: remembered rows (read off disk at boot,
  # or held across the owner's cold restart) were never observed, so they are
  # stale until a warm poll lands however recently they were written or last
  # seen. That is what makes the board say "waiting on <host>" over a
  # remembered column instead of implying it just checked.
  defp stale?(%{remembered?: true}, _now), do: true

  defp stale?(%{remote: %Remote{} = remote, last_polled_at: last}, now) do
    Remote.stale?(remote, last, now)
  end

  # ── Disk persistence ──
  #
  # One JSON file per remote, written atomically (tmp + rename) so a crash
  # mid-write cannot leave a half-file that poisons the next boot. Same shape of
  # discipline as `Shuttle.RemoteTemporalRegistry`: every read and every write is
  # best-effort, and a failure at either end is a warm-start miss, never a crash
  # and never a wipe of good in-memory data.
  #
  # The `:remote` struct is deliberately NOT persisted: it is fleet config, and
  # config is authoritative at boot. Restoring a month-old port would be exactly
  # the bug this avoids.

  # Only a result that advanced `last_polled_at` is worth remembering — see the
  # moduledoc on why a cold 200's etag must never reach disk. Of those, new rows
  # (a warm 200) are written at once. A 304 moves nothing but the poll's instant,
  # and rewriting the whole feed for that on every poll is most of this
  # registry's disk traffic, so it waits until the file is `@resave_ms` behind.
  defp maybe_persist(%State{store_dir: nil}, _name, entry, _rows), do: entry

  defp maybe_persist(%State{} = state, name, entry, rows) do
    with true <- entry.last_polled_at != nil and not entry.remembered?,
         true <- rows != nil or resave_due?(entry),
         :ok <- persist(state.store_dir, name, entry, rows || rows(state.table, name)) do
      %{entry | saved_at: entry.last_polled_at}
    else
      _ -> entry
    end
  end

  defp resave_due?(%{saved_at: nil}), do: true

  defp resave_due?(%{saved_at: saved, last_polled_at: last}),
    do: DateTime.diff(last, saved, :millisecond) >= @resave_ms

  defp persist(dir, name, entry, rows) do
    RegistryCommon.persist(
      dir,
      name,
      %{
        "fibers" => rows,
        "stores" => entry.stores,
        "unreadable" => entry.unreadable,
        "etag" => entry.etag,
        "cache" => entry.cache,
        "last_polled_at" => RegistryCommon.encode_dt(entry.last_polled_at)
      },
      "RemoteFiberRegistry"
    )
  end

  # A restored entry carries its rows, its etag (so the first poll can 304
  # against the very feed it remembers), the owner's last cache block, and the
  # instant of the poll that produced them — unfaked, so the board reports "last
  # seen at T". `remembered?` keeps it stale until a live poll lands, and
  # `last_attempt_at` stays nil so that poll goes out on the first tick.
  defp restore(%{"fibers" => rows} = persisted, remote) when is_list(rows) do
    polled_at = RegistryCommon.decode_dt(persisted["last_polled_at"])

    {%{
       initial_entry(remote)
       | stores: map_or_nil(persisted["stores"]),
         unreadable: list_or_empty(persisted["unreadable"]),
         etag: string_or_nil(persisted["etag"]),
         cache: map_or_nil(persisted["cache"]),
         last_polled_at: polled_at,
         saved_at: polled_at,
         remembered?: true
     }, rows}
  end

  defp restore(_persisted, remote), do: {initial_entry(remote), nil}

  defp list_or_empty(value) when is_list(value), do: value
  defp list_or_empty(_), do: []

  defp string_or_nil(value) when is_binary(value), do: value
  defp string_or_nil(_), do: nil

  defp map_or_nil(%{} = value), do: value
  defp map_or_nil(_), do: nil
end
