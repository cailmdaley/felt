defmodule Shuttle.RemoteTemporalRegistry do
  @moduledoc """
  Holds each configured remote Shuttle daemon's five **temporal** feeds —
  `/sessions`, `/commits`, `/sent-files/all`, `/board`, `/steps` — fetching them on
  demand, and persists each to disk so the hub's memory of a remote survives
  both a disconnect and a daemon restart.

  This is the third registry, sibling to `Shuttle.RemoteRegistry` (liveness
  probe + recovery cascade) and `Shuttle.RemoteFiberRegistry` (the kanban
  feed). It shares their client behaviour, their conditional fetch and their
  "an error never clears data" rule, and differs from them in three ways:

    * **No background polling.** Nothing here drives recovery or a badge that
      must flip in seconds, and a fleet's worth of 14-day windows is real
      bandwidth. So nothing is fetched until a composite asks: `entries/2`
      names one feed, and only that feed is refreshed, only for the remotes
      whose last attempt at it is older than the freshness gate. A board
      nobody is looking at costs its remotes nothing.

    * **Per-feed state.** Each `{remote, feed}` pair carries its own items,
      etag, `last_polled_at`, `last_attempt_at` and `last_error`, and is
      fetched by its own supervised task. A slow `/board` never holds up
      `/sessions`, and the `origins` block a composite serves describes the
      feed it served.

    * **Disk persistence.** Every 200 is written as JSON under
      `$SHUTTLE_DATA_DIR/remote-temporal/<feed>/<name>.json` and read back
      when the remote joins the fleet. The point of the feature is a temporal view that still shows a
      remote's last two weeks while that host is unreachable — memory that
      evaporates on a daemon bounce would not deliver that.

  ## A request's life

  A composite calls `entries(feed)`. For each remote whose attempt at `feed` is
  older than `@freshness_ms` and not already in flight, the registry starts a
  conditional GET (the stored etag as `If-None-Match`) in a task under
  `Shuttle.TaskSupervisor` — remotes in parallel. The caller is parked, not the
  GenServer: it is answered once every fetch it is waiting on has landed, or
  after `@wait_ms`, whichever comes first, with whatever the registry then
  holds. A fetch that outlives the wait keeps running and lands for the next
  request. A remote whose last attempt at the feed failed is fetched but not
  waited for: one unreachable host would otherwise hold every request for the
  whole wait, while its retry still lands for the next request. Concurrent requests for the same feed share the one in-flight
  fetch; within the gate, requests are answered from memory at once.

  `entries_nowait/1` starts the same gated refresh but immediately returns the
  cached view, including while a fetch is in flight.

  The gate is on the last ATTEMPT, not the last success, so an unreachable
  remote is retried at most once per gate however often the board asks.

  ## Staleness

  A feed is `stale` iff its last success is more than `@stale_after_ms` ago
  (or it has never succeeded). That bound is ten freshness gates — ten minutes
  — because it has to clear the consumer's own cadence (the board refetches
  every five minutes) plus one fetch that outlived the wait: a remote that
  answered the previous request and is slow on this one has not gone stale.
  A failure never sets the flag on its own; it withholds a fresh timestamp and
  records `last_error`. Restored data inherits its persisted `last_polled_at`,
  so it ages from when it was actually fetched.

  ## Feed windows

  Every feed holds the owner's whole ledger; the composite applies the
  request's window. Commits, sent files, board and steps are fetched whole
  (`since_ms=0`): a line added now may be dated long ago, as an amended commit
  keeps its author date, or an old one may have changed.

  A session line is stamped when it is written, so sessions are fetched whole
  once a day, and in between only from a day before that fetch, over the older
  lines held. The bound stays put until the next whole fetch, so an unchanged
  window is a 304 like any other, and that fetch drops what the owner rotated
  away.

  ## Test injection

  The HTTP transport is the `Shuttle.RemoteRegistry.Client` behaviour.
  `refresh_now/1` fetches every feed of every remote inline, ignoring the gate,
  for tests that want the cache primed deterministically; `:freshness_ms` and
  `:wait_ms` shrink the gate and the wait for tests of the demand path.
  """

  use GenServer
  require Logger

  alias Shuttle.RegistryCommon
  alias Shuttle.Remote

  @default_request_timeout_ms 20_000

  # A feed attempted this recently is served from memory without a fetch.
  @freshness_ms 60_000

  # The longest a composite request waits for the fetches it triggered.
  @wait_ms 5_000

  # See the moduledoc's staleness note.
  @stale_after_gates 10

  @feeds [:sessions, :commits, :sent_files, :board, :steps]

  # See the moduledoc's note on feed windows.
  @whole_every_ms 86_400_000
  @overlap_ms 86_400_000

  @typedoc "The feeds a composite can ask for."
  @type feed :: :sessions | :commits | :sent_files | :board | :steps

  @typedoc """
  One remote's view of one feed, as `entries/2` returns it.
  `etag` is the remote's validator for `items`, `nil` when it sent none.
  """
  @type view :: %{
          items: [map()],
          etag: String.t() | nil,
          last_polled_at: DateTime.t() | nil,
          last_error: term(),
          stale: boolean()
        }

  defmodule State do
    @moduledoc false
    defstruct [
      :remotes,
      :client,
      :task_supervisor,
      :request_timeout_ms,
      :remotes_token,
      :store_dir,
      :freshness_ms,
      :wait_ms,
      :clock,
      reload_from_file?: false,
      # name => %{remote: %Remote{}, feeds: %{feed => feed_state}}
      entries: %{},
      # task ref => {name, feed}
      tasks: %{},
      # {name, feed} => task ref, the in-flight guard
      in_flight: %{},
      # waiter ref => %{from:, feed:, keys: [{name, feed}], timer:}
      waiters: %{}
    ]
  end

  # ── Client ──

  @doc """
  Starts the registry. Opts:

    * `:name`, `:remotes`, `:client`, `:task_supervisor`, `:request_timeout_ms`
      — as `Shuttle.RemoteFiberRegistry.start_link/1`.
    * `:store_dir` — directory the per-feed JSON caches live under. Defaults to
      `$SHUTTLE_DATA_DIR/remote-temporal` (`~/.shuttle/remote-temporal`).
    * `:freshness_ms` — the freshness gate. Defaults to #{@freshness_ms} ms.
    * `:wait_ms` — how long a request waits for its fetches. Defaults to
      #{@wait_ms} ms.
    * `:clock` — zero-arity fun returning the current `DateTime`, read for every
      attempt, success and staleness decision. Defaults to
      `&DateTime.utc_now/0`; tests pass a fake clock they advance.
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

  # The default on-disk home for the per-feed caches, honoring the same env
  # the rest of the daemon's host-local state does.
  defp default_store_dir, do: Path.join(Shuttle.data_dir(), "remote-temporal")

  @doc """
  Every remote's view of `feed`, keyed by remote name, after refreshing the
  remotes whose attempt at it is older than the freshness gate (see the
  moduledoc). Blocks for at most the registry's wait bound plus a margin.

  An empty map means no remotes are configured, or the registry isn't running
  — callers tolerate this for graceful degradation.
  """
  @spec entries(feed()) :: %{String.t() => view()}
  def entries(feed), do: entries(Shuttle.Env.server(__MODULE__), feed)

  @spec entries(GenServer.server(), feed()) :: %{String.t() => view()}
  def entries(server, feed) when feed in @feeds do
    RegistryCommon.read(server, {:entries, feed}, %{}, RegistryCommon.read_timeout_ms())
  end

  @doc "Start due refreshes and return the cached feed without waiting for them."
  def entries_nowait(feed), do: entries_nowait(Shuttle.Env.server(__MODULE__), feed)

  def entries_nowait(server, feed) when feed in @feeds do
    RegistryCommon.read(server, {:entries_nowait, feed}, %{}, RegistryCommon.read_timeout_ms())
  end

  @doc """
  A term per remote that moves when the items of `entries_nowait/1` do, and when
  a fetch falls due: it starts none, so a reader that holds the last term must be
  sent back to `entries_nowait/1` for that. An owner that sends no etag answers
  every fetch whole, so the time of its last one stands in.
  """
  def versions(server \\ Shuttle.Env.server(__MODULE__), feed) when feed in @feeds,
    do: RegistryCommon.read(server, {:versions, feed}, %{}, RegistryCommon.read_timeout_ms())

  @doc """
  The board records of `entries_nowait/1` that `Shuttle.Board.from_person?/1`
  picks, as `[{remote, record}]`. They are picked in this process: the board's
  polled feed asks, and a fleet's whole board is megabytes to copy out.
  """
  def person_posts_nowait,
    do:
      RegistryCommon.read(
        Shuttle.Env.server(__MODULE__),
        :person_posts_nowait,
        [],
        RegistryCommon.read_timeout_ms()
      )

  @doc """
  Synchronously fetches every feed of every remote once, ignoring the gate,
  and returns when all have been handled. Inline (no `Task`) — used by tests to
  prime the registry deterministically against a stub client.
  """
  @spec refresh_now() :: :ok
  def refresh_now, do: refresh_now(Shuttle.Env.server(__MODULE__))

  @spec refresh_now(GenServer.server()) :: :ok
  def refresh_now(server),
    do: GenServer.call(server, :refresh_now, RegistryCommon.read_timeout_ms())

  # ── Server ──

  @impl true
  def init(opts) do
    remotes = RegistryCommon.configured_remotes(opts)
    store_dir = Keyword.get(opts, :store_dir, default_store_dir())

    state = %State{
      remotes: remotes,
      reload_from_file?: not Keyword.has_key?(opts, :remotes),
      remotes_token: Shuttle.Remotes.config_token(),
      client: Keyword.get(opts, :client, Shuttle.RemoteRegistry.Client.Default),
      task_supervisor: Keyword.get(opts, :task_supervisor, Shuttle.TaskSupervisor),
      request_timeout_ms: Keyword.get(opts, :request_timeout_ms, @default_request_timeout_ms),
      store_dir: store_dir,
      freshness_ms: Keyword.get(opts, :freshness_ms, @freshness_ms),
      wait_ms: Keyword.get(opts, :wait_ms, @wait_ms),
      clock: Keyword.get(opts, :clock, &DateTime.utc_now/0),
      entries: Map.new(remotes, &{&1.name, restore(&1, store_dir)})
    }

    Logger.info(
      "RemoteTemporalRegistry: configured #{length(remotes)} remote(s): " <>
        inspect(Enum.map(remotes, & &1.name))
    )

    {:ok, state}
  end

  @impl true
  def handle_call({:entries_nowait, feed}, _from, state) do
    state = state |> reload_remotes() |> start_due_fetches(feed)
    {:reply, build_view(state, feed), state}
  end

  def handle_call({:versions, feed}, _from, state) do
    now_ms = DateTime.to_unix(now(state), :millisecond)

    versions =
      Map.new(state.entries, fn {name, %{feeds: %{^feed => held}}} ->
        {name, {held.etag || held.last_polled_at, due?(held, now_ms, state.freshness_ms)}}
      end)

    {:reply, versions, state}
  end

  def handle_call(:person_posts_nowait, _from, state) do
    state = state |> reload_remotes() |> start_due_fetches(:board)

    posts =
      for {name, entry} <- state.entries,
          record <- entry.feeds[:board].items,
          Shuttle.Board.from_person?(record),
          do: {name, record}

    {:reply, posts, state}
  end

  def handle_call({:entries, feed}, from, state) do
    state = state |> reload_remotes() |> start_due_fetches(feed)

    keys =
      for {name, entry} <- state.entries,
          Map.has_key?(state.in_flight, {name, feed}),
          is_nil(entry.feeds[feed].last_error),
          do: {name, feed}

    if keys == [] do
      {:reply, build_view(state, feed), state}
    else
      ref = make_ref()
      timer = Process.send_after(self(), {:wait_elapsed, ref}, state.wait_ms)
      waiter = %{from: from, feed: feed, keys: keys, timer: timer}
      {:noreply, %{state | waiters: Map.put(state.waiters, ref, waiter)}}
    end
  end

  def handle_call(:refresh_now, _from, state) do
    state = reload_remotes(state)

    state =
      for {name, entry} <- state.entries, feed <- @feeds, reduce: state do
        acc ->
          held = entry.feeds[feed]
          since = since_ms(feed, held, now(acc))
          result = fetch(acc.client, entry.remote, feed, held.etag, since, acc.request_timeout_ms)

          acc
          |> stamp_attempt(name, feed)
          |> apply_result(name, feed, result, now(acc))
      end

    {:reply, :ok, state}
  end

  @impl true
  def handle_info({ref, {name, feed, result}}, state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])

    if Map.has_key?(state.tasks, ref) do
      state
      |> finish_task(ref)
      |> apply_result(name, feed, result, now(state))
      |> settle_waiters()
      |> then(&{:noreply, &1})
    else
      {:noreply, state}
    end
  end

  def handle_info({:DOWN, ref, :process, _pid, reason}, state) when is_reference(ref) do
    case Map.get(state.tasks, ref) do
      nil ->
        {:noreply, state}

      {name, feed} ->
        Logger.warning(
          "RemoteTemporalRegistry: #{name} #{feed} fetch crashed: #{inspect(reason)}"
        )

        state
        |> finish_task(ref)
        |> apply_result(name, feed, {:error, reason}, now(state))
        |> settle_waiters()
        |> then(&{:noreply, &1})
    end
  end

  def handle_info({:wait_elapsed, ref}, state) do
    case Map.pop(state.waiters, ref) do
      {nil, _waiters} ->
        {:noreply, state}

      {waiter, waiters} ->
        state = %{state | waiters: waiters}
        GenServer.reply(waiter.from, build_view(state, waiter.feed))
        {:noreply, state}
    end
  end

  def handle_info(_msg, state), do: {:noreply, state}

  defp now(%State{clock: clock}), do: clock.()

  # ── Fleet reload ──

  # An added remote is restored from disk too: a discovered peer is never in the
  # fleet at boot.
  defp reload_remotes(%State{} = state),
    do: RegistryCommon.reload_fleet(state, :entries, &restore(&1, state.store_dir))

  # ── Fetch orchestration ──

  defp start_due_fetches(%State{} = state, feed) do
    now_ms = DateTime.to_unix(now(state), :millisecond)

    Enum.reduce(state.entries, state, fn {name, entry}, acc ->
      if Map.has_key?(acc.in_flight, {name, feed}) or
           not due?(entry.feeds[feed], now_ms, acc.freshness_ms) do
        acc
      else
        start_fetch(acc, name, entry, feed)
      end
    end)
  end

  defp due?(%{last_attempt_at: %DateTime{} = last}, now_ms, freshness_ms),
    do: now_ms - DateTime.to_unix(last, :millisecond) >= freshness_ms

  defp due?(_feed_state, _now_ms, _freshness_ms), do: true

  defp start_fetch(%State{} = state, name, entry, feed) do
    %{client: client, request_timeout_ms: timeout} = state
    # Bound before the closure: the task must not capture the whole state.
    remote = entry.remote
    etag = entry.feeds[feed].etag
    since = since_ms(feed, entry.feeds[feed], now(state))

    task =
      Task.Supervisor.async_nolink(state.task_supervisor, fn ->
        {name, feed, fetch(client, remote, feed, etag, since, timeout)}
      end)

    state = stamp_attempt(state, name, feed)

    %{
      state
      | tasks: Map.put(state.tasks, task.ref, {name, feed}),
        in_flight: Map.put(state.in_flight, {name, feed}, task.ref)
    }
  end

  defp stamp_attempt(%State{} = state, name, feed) do
    now = now(state)
    entry = put_feed(state.entries[name], feed, &%{&1 | last_attempt_at: now})
    %{state | entries: Map.put(state.entries, name, entry)}
  end

  defp finish_task(%State{} = state, ref) do
    case Map.pop(state.tasks, ref) do
      {nil, _tasks} ->
        state

      {key, tasks} ->
        %{state | tasks: tasks, in_flight: Map.delete(state.in_flight, key)}
    end
  end

  # Answer every waiter none of whose fetches is still in flight.
  defp settle_waiters(%State{} = state) do
    {done, waiting} =
      Enum.split_with(state.waiters, fn {_ref, waiter} ->
        not Enum.any?(waiter.keys, &Map.has_key?(state.in_flight, &1))
      end)

    state = %{state | waiters: Map.new(waiting)}

    Enum.each(done, fn {_ref, waiter} ->
      Process.cancel_timer(waiter.timer)
      GenServer.reply(waiter.from, build_view(state, waiter.feed))
    end)

    state
  end

  # ── Fetching ──

  defp url(remote, :sessions, since), do: Remote.sessions_url(remote, since)
  defp url(remote, :commits, _since), do: Remote.commits_url(remote)
  defp url(remote, :sent_files, _since), do: Remote.sent_files_all_url(remote)
  defp url(remote, :board, _since), do: Remote.board_url(remote)
  defp url(remote, :steps, _since), do: Remote.steps_url(remote)

  # 0 asks for the whole ledger.
  defp since_ms(:sessions, %{whole_at: %DateTime{} = whole_at}, now) do
    if DateTime.diff(now, whole_at, :millisecond) < @whole_every_ms,
      do: DateTime.to_unix(whole_at, :millisecond) - @overlap_ms,
      else: 0
  end

  defp since_ms(_feed, _held, _now), do: 0

  defp list_key(:sessions), do: "records"
  defp list_key(:commits), do: "records"
  defp list_key(:sent_files), do: "files"
  defp list_key(:board), do: "records"
  defp list_key(:steps), do: "weeks"

  # Conditional fetch, same contract as the fiber registry's: a 304 is SUCCESS
  # with unchanged data, a 200 carries the list and a fresh etag, anything else
  # is an error that leaves last-good data untouched. A client implementing only
  # the unconditional `get/2` falls back to it — correct, just without the 304.
  defp fetch(client, remote, feed, etag, since, timeout_ms) do
    case RegistryCommon.conditional_get(client, url(remote, feed, since), etag, timeout_ms) do
      {:ok, 304, _headers, _body} ->
        {:ok, :not_modified}

      {:ok, status, headers, body} when status in 200..299 ->
        decode(body, list_key(feed), RegistryCommon.header_value(headers, "etag"), since)

      {:ok, status, _headers, _body} ->
        {:error, {:http_status, status}}

      {:error, reason} ->
        {:error, reason}
    end
  end

  # A well-formed envelope missing the list key is zero items, not a transport
  # failure — a host that has never run a worker serves exactly that.
  defp decode(body, key, etag, since) do
    case Jason.decode(body) do
      {:ok, %{} = envelope} -> {:ok, {list_or_empty(Map.get(envelope, key)), etag, since}}
      _ -> {:error, :malformed_json}
    end
  end

  # ── Entries ──

  defp initial_entry(%Remote{} = remote),
    do: %{remote: remote, feeds: Map.new(@feeds, &{&1, initial_feed()})}

  defp initial_feed do
    %{
      items: [],
      etag: nil,
      # When `items` was last fetched whole.
      whole_at: nil,
      last_polled_at: nil,
      last_attempt_at: nil,
      last_error: nil
    }
  end

  defp put_feed(entry, feed, fun), do: %{entry | feeds: Map.update!(entry.feeds, feed, fun)}

  # Fold one fetch result into its feed:
  #   * 200 → take the items, over the held ones older than its window, and the
  #     fresh etag; persist.
  #   * 304 → keep the items and the etag; nothing moved.
  #   * error → keep everything; only `last_error` records it.
  # Both successes advance `last_polled_at` and clear `last_error`. A result
  # for a remote a fleet reload dropped mid-fetch is discarded rather than
  # resurrecting an entry nothing would evict.
  defp apply_result(%State{} = state, name, feed, result, now) do
    case Map.get(state.entries, name) do
      nil ->
        state

      entry ->
        entry = put_feed(entry, feed, &fold(&1, result, now, feed))

        if match?({:ok, {_items, _etag, _since}}, result),
          do: persist(state.store_dir, feed, name, entry.feeds[feed])

        %{state | entries: Map.put(state.entries, name, entry)}
    end
  end

  defp fold(feed_state, {:ok, :not_modified}, now, _feed),
    do: %{feed_state | last_polled_at: now, last_error: nil}

  defp fold(feed_state, {:error, reason}, _now, _feed),
    do: %{feed_state | last_error: reason}

  defp fold(feed_state, {:ok, {items, etag, since}}, now, feed) do
    older = if since > 0, do: Enum.filter(feed_state.items, &older?(&1, since)), else: []
    items = older ++ board_received_times(items, feed_state.items, now, feed)

    %{
      feed_state
      | items: items,
        etag: etag,
        whole_at: if(since > 0, do: feed_state.whole_at, else: now),
        last_polled_at: now,
        last_error: nil
    }
  end

  defp older?(%{"at" => at}, since) when is_integer(at), do: at < since
  defp older?(_item, _since), do: false

  defp board_received_times(items, previous_items, now, :board) do
    received_at = DateTime.to_unix(now, :millisecond)

    previous =
      Enum.reduce(previous_items, %{}, fn
        %{"id" => id, "received_at" => at}, acc
        when is_binary(id) and id != "" and is_integer(at) ->
          Map.put(acc, id, at)

        _item, acc ->
          acc
      end)

    Enum.map(items, &board_received_time(&1, previous, received_at))
  end

  defp board_received_times(items, _previous_items, _now, _feed), do: items

  defp board_received_time(%{"id" => id} = item, previous, received_at)
       when is_binary(id) and id != "" do
    Map.put(item, "received_at", Map.get(previous, id, received_at))
  end

  defp board_received_time(%{} = item, _previous, _received_at),
    do: Map.delete(item, "received_at")

  defp board_received_time(item, _previous, _received_at), do: item

  # ── Views ──

  defp build_view(%State{} = state, feed) do
    now = now(state)
    stale_after_ms = state.freshness_ms * @stale_after_gates

    Map.new(state.entries, fn {name, entry} ->
      feed_state = entry.feeds[feed]

      {name,
       %{
         items: feed_state.items,
         etag: feed_state.etag,
         last_polled_at: feed_state.last_polled_at,
         last_error: feed_state.last_error,
         stale: stale?(feed_state.last_polled_at, now, stale_after_ms)
       }}
    end)
  end

  defp stale?(nil, _now, _stale_after_ms), do: true

  defp stale?(%DateTime{} = last, now, stale_after_ms),
    do: DateTime.diff(now, last, :millisecond) > stale_after_ms

  # ── Disk persistence ──
  #
  # The feature's whole claim is that the hub remembers a remote it cannot
  # reach. A daemon restart is indistinguishable from a disconnect at the UI, so
  # the cache has to outlive the process. One JSON file per feed per remote,
  # written atomically (tmp + rename) so a crash mid-write cannot leave a
  # half-file that poisons the next boot.
  #
  # Only a 200 is written: it is the only result that changes the data, and
  # the etag written beside the items always describes them. The persisted
  # `last_polled_at` is therefore the last 200, which is never later than the
  # last success — a restored feed can read older than it was, never fresher.
  #
  # The `:remote` struct is deliberately NOT persisted: it is fleet config, and
  # config is authoritative at boot. Restoring a stale port from a month-old
  # cache is exactly the bug this avoids.

  defp feed_dir(store_dir, feed), do: Path.join(store_dir, Atom.to_string(feed))

  defp persist(dir, feed, name, feed_state) do
    RegistryCommon.persist(
      feed_dir(dir, feed),
      name,
      %{
        "items" => feed_state.items,
        "etag" => feed_state.etag,
        "whole_at" => RegistryCommon.encode_dt(feed_state.whole_at),
        "last_polled_at" => RegistryCommon.encode_dt(feed_state.last_polled_at)
      },
      "RemoteTemporalRegistry"
    )
  end

  # A restored feed keeps `last_attempt_at` nil, so the first request after
  # it joins fetches it at once.
  defp restore(%Remote{} = remote, store_dir) do
    Enum.reduce(@feeds, initial_entry(remote), fn feed, acc ->
      case RegistryCommon.load(feed_dir(store_dir, feed), remote.name) do
        %{} = saved -> put_feed(acc, feed, &restore_feed(&1, saved, feed))
        nil -> acc
      end
    end)
  end

  defp restore_feed(feed_state, saved, feed) do
    %{
      feed_state
      | items:
          if(feed == :board,
            do: restore_items(list_or_empty(saved["items"]), saved["last_polled_at"]),
            else: list_or_empty(saved["items"])
          ),
        etag: if(is_binary(saved["etag"]), do: saved["etag"]),
        whole_at: RegistryCommon.decode_dt(saved["whole_at"]),
        last_polled_at: RegistryCommon.decode_dt(saved["last_polled_at"])
    }
  end

  defp restore_items(items, last_polled_at) do
    received_at =
      case RegistryCommon.decode_dt(last_polled_at) do
        %DateTime{} = date -> DateTime.to_unix(date, :millisecond)
        _ -> nil
      end

    Enum.map(items, fn
      %{"id" => id} = item when is_binary(id) and is_integer(received_at) ->
        Map.put_new(item, "received_at", received_at)

      item ->
        item
    end)
  end

  defp list_or_empty(value) when is_list(value), do: value
  defp list_or_empty(_), do: []
end
