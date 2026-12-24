defmodule Shuttle.RegistryCommon do
  @moduledoc """
  Plumbing shared by the remote registries (`Shuttle.RemoteRegistry`,
  `Shuttle.RemoteFiberRegistry`, `Shuttle.RemoteTemporalRegistry`). Each reads
  the same `:remotes` config and exposes a read call guarded by liveness; the
  first two poll on a self-rescheduling tick, the third fetches on demand. So
  the config normalization, tick scheduling, liveness check, conditional fetch,
  disk cache and read timeout live here once rather than verbatim in each.
  `configured_remotes/1` is additionally the fleet chokepoint for
  `Shuttle.OriginRouter` and the felt-stores controller.
  """

  alias Shuttle.Remote

  require Logger

  # Read timeout for the synchronous snapshot/feed calls. Generous because a
  # cold first walk on the owning daemon can take seconds.
  @registry_read_timeout_ms 30_000

  @doc "Default timeout (ms) for the registries' synchronous read calls."
  @spec read_timeout_ms() :: pos_integer()
  def read_timeout_ms, do: @registry_read_timeout_ms

  @doc """
  Coerce the configured `:remotes` entries into `%Shuttle.Remote{}` structs,
  accepting structs, maps, or keyword lists.
  """
  @spec normalize_remotes(list()) :: [Remote.t()]
  def normalize_remotes(entries) do
    Enum.flat_map(entries, &List.wrap(Remote.from_config(&1)))
  end

  @doc """
  The one place the fleet is resolved for a consumer.

  An explicit `:remotes` opt wins (tests, callers with their own list);
  otherwise `Shuttle.Remotes.configured/0` applies the full precedence
  (application config when set, else the fleet file, else none).

  One source, so no two consumers can disagree about where the fleet comes from
  even while agreeing on how to parse it.
  """
  @spec configured_remotes(keyword()) :: [Remote.t()]
  def configured_remotes(opts \\ []) do
    case Keyword.fetch(opts, :remotes) do
      {:ok, entries} -> normalize_remotes(entries)
      :error -> Shuttle.Remotes.configured()
    end
  end

  @doc """
  Re-key a registry's per-remote entry map onto a new fleet.

  Existing entries are kept — with their `:remote` refreshed, so a changed port
  or timeout takes effect — because they carry state the registry must not lose
  on a config reload: the recovery cascade's position, failure counts, the ETag
  cache. Added remotes get `init_fun.(remote)`. Removed remotes are dropped.
  """
  @spec reconcile(map(), [Remote.t()], (Remote.t() -> map())) :: map()
  def reconcile(entries, remotes, init_fun) when is_map(entries) and is_function(init_fun, 1) do
    Map.new(remotes, fn %Remote{name: name} = remote ->
      case Map.get(entries, name) do
        nil -> {name, init_fun.(remote)}
        existing -> {name, Map.put(existing, :remote, remote)}
      end
    end)
  end

  # True iff `server` resolves to a live process.
  @spec registry_alive?(GenServer.server()) :: boolean()
  defp registry_alive?(server) do
    case GenServer.whereis(server) do
      nil -> false
      pid when is_pid(pid) -> Process.alive?(pid)
      _ -> false
    end
  end

  @doc """
  A read call against a registry that may not be running: `GenServer.call` when
  it is alive, `fallback` when it is not.

  Every registry read is graceful-degradation shaped — a caller asking a
  registry that never started (or is mid-restart) gets the empty answer rather
  than an exit, so a dashboard renders without the cross-host half.
  """
  @spec read(GenServer.server(), term(), term(), non_neg_integer()) :: term()
  def read(server, request, fallback, timeout_ms \\ @registry_read_timeout_ms) do
    if registry_alive?(server) do
      GenServer.call(server, request, timeout_ms)
    else
      fallback
    end
  end

  # ── Published reads ──
  #
  # A registry that readers must not wait on publishes what it holds to an ETS
  # table it owns, and they build their views from that.

  @doc "Create the calling registry's published table, readable by any process."
  @spec publish_table(module(), (-> DateTime.t())) :: :ets.table()
  def publish_table(module, clock) do
    table = :ets.new(module, [:set, :protected, read_concurrency: true])
    :ets.insert(table, {:demand, %{last_read_at: nil, clock: clock}})
    :persistent_term.put({module, self()}, table)
    table
  end

  @doc "The clock and last read `poll_interval/2` needs, for a view built by a reader."
  @spec demand(:ets.table()) :: %{last_read_at: DateTime.t() | nil, clock: (-> DateTime.t())}
  def demand(table), do: :ets.lookup_element(table, :demand, 2)

  @doc """
  `view.(table)` over the registry's published table, or `fallback` when no
  registry runs. The table goes with its owner, so a registry that stops
  mid-read also answers `fallback`.
  """
  @spec read_published(module(), GenServer.server(), term(), (:ets.table() -> term())) :: term()
  def read_published(module, server, fallback, view) do
    with pid when is_pid(pid) <- GenServer.whereis(server),
         table when not is_nil(table) <- :persistent_term.get({module, pid}, nil) do
      view.(table)
    else
      _ -> fallback
    end
  rescue
    ArgumentError -> fallback
  end

  @doc """
  (Re)arm the self-rescheduling tick. Cancels any pending timer, then sends a
  fresh `{:tick, token}` after `delay_ms` and stores its ref in `state`'s
  `:tick_timer_ref` field. Works for any state struct carrying that field.
  """
  @spec schedule_tick(struct(), non_neg_integer()) :: struct()
  def schedule_tick(state, delay_ms) do
    if is_reference(state.tick_timer_ref) do
      Process.cancel_timer(state.tick_timer_ref)
    end

    token = make_ref()
    timer_ref = Process.send_after(self(), {:tick, token}, delay_ms)
    %{state | tick_timer_ref: timer_ref}
  end

  @doc "Mark a registry read as demand for its configured polling cadence."
  def mark_read(state) do
    state = %{state | last_read_at: state.clock.()}
    :ets.insert(state.table, {:demand, Map.take(state, [:last_read_at, :clock])})
    state
  end

  @doc "Poll at the configured cadence for 45s after a read, otherwise at least 60s."
  def poll_interval(state, remote) do
    case state.last_read_at do
      %DateTime{} = at ->
        if DateTime.diff(state.clock.(), at, :millisecond) < 45_000,
          do: remote.poll_interval_ms,
          else: max(remote.poll_interval_ms, 60_000)

      nil ->
        max(remote.poll_interval_ms, 60_000)
    end
  end

  @doc "Use the current polling cadence when deciding whether cached data is stale."
  def polling_remote(state, remote),
    do: %{remote | poll_interval_ms: poll_interval(state, remote)}

  # ── Conditional feed fetch ──

  @doc """
  `GET url` with `If-None-Match: etag` when the client implements the optional
  `get/3`, normalized to `{:ok, status, headers, body}`. The body is asked for
  gzipped: a feed is megabytes, and a hub may hang on a phone's hotspot.
  """
  @spec conditional_get(module(), String.t(), String.t() | nil, non_neg_integer()) ::
          {:ok, non_neg_integer(), list(), binary()} | {:error, term()}
  def conditional_get(client, url, etag, timeout_ms) do
    Code.ensure_loaded?(client)

    if function_exported?(client, :get, 3) do
      headers = if is_binary(etag), do: [{"if-none-match", etag}], else: []

      with {:ok, status, headers, body} <-
             client.get(url, [{"accept-encoding", "gzip"} | headers], timeout_ms),
           {:ok, body} <- unzip(header_value(headers, "content-encoding"), body),
           do: {:ok, status, headers, body}
    else
      # get/2 has no status/headers: normalize its {:ok, body} to a 200 tuple.
      case client.get(url, timeout_ms) do
        {:ok, body} -> {:ok, 200, [], body}
        {:error, reason} -> {:error, reason}
      end
    end
  end

  defp unzip("gzip", body) when body != "" do
    {:ok, :zlib.gunzip(body)}
  rescue
    ErlangError -> {:error, :malformed_gzip}
  end

  defp unzip(_encoding, body), do: {:ok, body}

  @doc "First value for `key` in a response header list, or `nil`."
  @spec header_value(list(), String.t()) :: String.t() | nil
  def header_value(headers, key) do
    Enum.find_value(headers, fn {k, v} -> if k == key, do: v end)
  end

  # ── Per-remote entry disk cache ──
  #
  # `$SHUTTLE_DATA_DIR/<registry dir>/<name>.json`, one file per remote, written
  # atomically through a `.tmp` rename. The caller supplies the already-encoded
  # map, so each registry keeps its own on-disk shape; only the mechanics are
  # shared. Persistence is best-effort: a write failure is logged and returned,
  # never raised, because a cold cache costs one poll, while a crash here would
  # take the registry down. A caller that retries reads the result.

  @doc """
  Atomically write a map as `<dir>/<name>.json`. `nil` dir → no-op.
  Returns `{:error, reason}` when the write fails.
  """
  @spec persist(String.t() | nil, String.t(), map(), String.t()) ::
          :ok | {:error, term()}
  def persist(nil, _name, _encoded, _label), do: :ok

  def persist(dir, name, encoded, label) do
    path = Path.join(dir, "#{safe_name(name)}.json")
    tmp = "#{path}.tmp.#{System.unique_integer([:positive])}"
    data = Jason.encode_to_iodata!(encoded)

    try do
      # No ancestry walk on steady-state writes. Recreate a missing cache
      # directory on demand, including after an operator deletes it at runtime.
      case Shuttle.FS.write(tmp, data) do
        :ok ->
          :ok

        {:error, :enoent} ->
          Shuttle.FS.mkdir_p!(dir)
          Shuttle.FS.write!(tmp, data)

        {:error, reason} ->
          raise File.Error, reason: reason, action: "write file", path: tmp
      end

      Shuttle.FS.rename!(tmp, path)
      :ok
    rescue
      error ->
        _ = Shuttle.FS.rm(tmp)
        Logger.debug("#{label}: persist for #{name} failed — #{inspect(error)}")
        {:error, error}
    end
  end

  @doc """
  The filename a remote's cache is stored under. A remote name is a routing key
  and a hostname, but it reaches a path here, so anything that is not a plain
  filename character is flattened.
  """
  @spec safe_name(String.t()) :: String.t()
  def safe_name(name), do: String.replace(name, ~r/[^A-Za-z0-9_.-]/, "_")

  @doc """
  What `persist/4` last wrote for the remote `name` under `dir`. A missing,
  unreadable or malformed file is `nil`: no cache for that remote.
  """
  @spec load(String.t() | nil, String.t()) :: map() | nil
  def load(nil, _name), do: nil

  def load(dir, name) do
    with {:ok, raw} <- Shuttle.FS.read(Path.join(dir, "#{safe_name(name)}.json")),
         {:ok, %{} = decoded} <- Jason.decode(raw) do
      decoded
    else
      _ -> nil
    end
  end

  @doc "ISO8601 for a `DateTime`, `nil` for anything else."
  @spec encode_dt(term()) :: String.t() | nil
  def encode_dt(%DateTime{} = dt), do: DateTime.to_iso8601(dt)
  def encode_dt(_), do: nil

  @doc "Inverse of `encode_dt/1`; `nil` for anything that does not parse."
  @spec decode_dt(term()) :: DateTime.t() | nil
  def decode_dt(value) when is_binary(value) do
    case DateTime.from_iso8601(value) do
      {:ok, dt, _offset} -> dt
      _ -> nil
    end
  end

  def decode_dt(_), do: nil

  @doc """
  Re-resolve the fleet from the file when its change token has moved, and
  re-key `state`'s per-remote entry map (held under `key` — `:snapshots`,
  `:feeds` or `:entries`) onto it, so a fleet edit lands without a daemon bounce. A no-op
  while the token is unchanged, so the ordinary tick never re-parses the file,
  and a no-op entirely when the state was started with an explicit remote list
  (`reload_from_file?: false`). Kept entries retain their ETag and cache
  metadata, so a reload never forces a full refetch.
  """
  @spec reload_fleet(struct(), :snapshots | :feeds | :entries, (Remote.t() -> map())) :: struct()
  def reload_fleet(%{reload_from_file?: false} = state, _key, _init_fun), do: state

  def reload_fleet(state, key, init_fun) do
    case Shuttle.Remotes.config_token() do
      token when token == state.remotes_token ->
        state

      token ->
        remotes = configured_remotes()
        entries = reconcile(Map.fetch!(state, key), remotes, init_fun)

        state
        |> struct!(remotes: remotes, remotes_token: token)
        |> struct!([{key, entries}])
    end
  end
end
