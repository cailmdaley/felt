defmodule Shuttle.ForwardHold do
  @moduledoc """
  Durable outbox on a forwarding daemon for `POST /api/v1/deliver` messages
  whose owning host is unreachable.

  Each held message is stored as one JSON file under
  `$SHUTTLE_DATA_DIR/forward-hold/<sha256(message_id)>.json`, written
  atomically so held messages survive daemon restarts.

  A periodic sweep and `notify_reachable/2` (called by `Shuttle.RemoteRegistry`
  when a remote answers again) forward held messages per origin in FIFO order
  until the owning daemon accepts them (2xx) or permanently refuses them (4xx).
  Transient failures (connection errors, timeouts, 5xx) keep the message held
  for the next sweep; preserving `message_id` end-to-end makes retries
  idempotent on the owner's inbox and human records.
  """

  use GenServer
  require Logger

  alias Shuttle.{FS, OriginRouter, RemoteRegistry}

  @default_sweep_interval_ms 30_000
  @away_probe_interval_ms 300_000
  @retention_seconds 14 * 86_400

  defmodule State do
    @moduledoc false
    defstruct [
      :dir,
      :sweep_interval_ms,
      :auto_sweep,
      :clock,
      entries: %{},
      in_flight: %{},
      flush_waiters: []
    ]
  end

  # ── Client ──

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts \\ []) do
    case Keyword.get(opts, :name, __MODULE__) do
      nil -> GenServer.start_link(__MODULE__, opts)
      name -> GenServer.start_link(__MODULE__, opts, name: name)
    end
  end

  @doc "True when the ForwardHold process is alive in the caller's scope."
  @spec running?(GenServer.server()) :: boolean()
  def running?(server \\ Shuttle.Env.server(__MODULE__)) do
    case server do
      pid when is_pid(pid) -> Process.alive?(pid)
      name when is_atom(name) -> is_pid(Process.whereis(name))
      _ -> false
    end
  end

  @doc """
  Looks up a held entry by `message_id`. Returns `{:ok, entry}` or `:not_found`.
  """
  @spec lookup(String.t(), GenServer.server()) :: {:ok, map()} | :not_found
  def lookup(message_id, server \\ Shuttle.Env.server(__MODULE__))
      when is_binary(message_id) do
    if running?(server) do
      GenServer.call(server, {:lookup, message_id})
    else
      :not_found
    end
  end

  @doc """
  Stores a message for `origin` durably on disk.

  Returns `{:ok, entry, duplicate?}` when stored or matched idempotently,
  `{:error, :conflict}` when `message_id` is already held for a different
  message, or `{:error, reason}` on a storage failure.
  """
  @spec hold(String.t(), map(), term(), GenServer.server()) ::
          {:ok, map(), boolean()} | {:error, term()}
  def hold(origin, payload, reason, server \\ Shuttle.Env.server(__MODULE__))
      when is_binary(origin) and is_map(payload) do
    if running?(server) do
      GenServer.call(server, {:hold, origin, payload, reason})
    else
      {:error, :not_running}
    end
  end

  @doc """
  Lists held entries oldest first, optionally filtered by `origin` and/or
  `fiber_id`.
  """
  @spec list(keyword(), GenServer.server()) :: [map()]
  def list(opts \\ [], server \\ Shuttle.Env.server(__MODULE__)) do
    if running?(server) do
      GenServer.call(server, {:list, opts})
    else
      []
    end
  end

  @doc """
  Cancels a held message by `message_id`, removing it from disk so it is never
  forwarded.
  """
  @spec cancel(String.t(), GenServer.server()) :: :ok | {:error, :not_found}
  def cancel(message_id, server \\ Shuttle.Env.server(__MODULE__))
      when is_binary(message_id) do
    if running?(server) do
      GenServer.call(server, {:cancel, message_id})
    else
      {:error, :not_found}
    end
  end

  @doc """
  Pokes the queue to flush held messages for `origin` now (non-blocking).
  Called by `Shuttle.RemoteRegistry` when a remote answers again.
  """
  @spec notify_reachable(String.t(), GenServer.server()) :: :ok
  def notify_reachable(origin, server \\ Shuttle.Env.server(__MODULE__))
      when is_binary(origin) do
    if running?(server) do
      GenServer.cast(server, {:reachable, origin})
    end

    :ok
  end

  @doc """
  Runs a flush pass across all origins with held entries and waits until every
  started delivery attempt finishes. Intended for tests and diagnostics.
  """
  @spec flush_now(GenServer.server(), timeout()) :: :ok
  def flush_now(server \\ Shuttle.Env.server(__MODULE__), timeout \\ 30_000) do
    GenServer.call(server, :flush_now, timeout)
  end

  @doc "True when `entry` matches the same delivery target and content."
  @spec same_request?(map(), String.t(), map()) :: boolean()
  def same_request?(entry, origin, payload) do
    entry["origin"] == origin and
      entry["fiber_id"] == payload["fiber_id"] and
      get_in(entry, ["payload", "text"]) == payload["text"] and
      get_in(entry, ["payload", "from"]) == payload["from"]
  end

  @doc "Public summary view of a held entry (for API and CLI listing)."
  @spec public_view(map()) :: map()
  def public_view(entry) do
    %{
      "message_id" => entry["message_id"],
      "origin" => entry["origin"],
      "fiber_id" => entry["fiber_id"],
      "from" => get_in(entry, ["payload", "from"]) || "shuttle",
      "text" => get_in(entry, ["payload", "text"]) || "",
      "held_at" => entry["held_at"],
      "attempts" => entry["attempts"],
      "last_attempt_at" => entry["last_attempt_at"],
      "last_error" => entry["last_error"]
    }
  end

  # ── Server ──

  @impl true
  def init(opts) do
    dir = Keyword.get_lazy(opts, :dir, fn -> Path.join(Shuttle.data_dir(), "forward-hold") end)
    sweep_interval_ms = Keyword.get(opts, :sweep_interval_ms, @default_sweep_interval_ms)
    auto_sweep = Keyword.get(opts, :auto_sweep, true)
    clock = Keyword.get(opts, :clock, &DateTime.utc_now/0)

    entries = load_entries(dir)

    if map_size(entries) > 0 do
      Logger.info("ForwardHold: loaded #{map_size(entries)} held message(s) from #{dir}")
    end

    if auto_sweep do
      Process.send_after(self(), :sweep, sweep_interval_ms)
    end

    {:ok,
     %State{
       dir: dir,
       sweep_interval_ms: sweep_interval_ms,
       auto_sweep: auto_sweep,
       clock: clock,
       entries: entries
     }}
  end

  @impl true
  def handle_call({:lookup, message_id}, _from, state) do
    case Map.fetch(state.entries, message_id) do
      {:ok, entry} -> {:reply, {:ok, entry}, state}
      :error -> {:reply, :not_found, state}
    end
  end

  def handle_call({:hold, origin, payload, reason}, _from, state) do
    message_id = payload["message_id"]

    case Map.fetch(state.entries, message_id) do
      {:ok, existing} ->
        if same_request?(existing, origin, payload) do
          {:reply, {:ok, existing, true}, state}
        else
          {:reply, {:error, :conflict}, state}
        end

      :error ->
        now_iso = DateTime.to_iso8601(state.clock.())

        entry = %{
          "message_id" => message_id,
          "origin" => origin,
          "fiber_id" => payload["fiber_id"],
          "payload" => Map.delete(payload, "origin"),
          "held_at" => now_iso,
          "attempts" => 1,
          "last_attempt_at" => now_iso,
          "last_error" => format_reason(reason)
        }

        case persist_entry(state.dir, entry) do
          :ok ->
            Logger.info(
              "ForwardHold: held message #{message_id} for #{origin} (#{payload["fiber_id"]}): #{entry["last_error"]}"
            )

            {:reply, {:ok, entry, false},
             %{state | entries: Map.put(state.entries, message_id, entry)}}

          {:error, err} ->
            Logger.warning("ForwardHold: failed to persist #{message_id}: #{inspect(err)}")
            {:reply, {:error, err}, state}
        end
    end
  end

  def handle_call({:list, opts}, _from, state) do
    origin_filter = Keyword.get(opts, :origin)
    fiber_filter = Keyword.get(opts, :fiber_id)

    entries =
      state.entries
      |> Map.values()
      |> Enum.filter(fn e ->
        (is_nil(origin_filter) or origin_filter == "" or e["origin"] == origin_filter) and
          (is_nil(fiber_filter) or fiber_filter == "" or e["fiber_id"] == fiber_filter)
      end)
      |> Enum.sort_by(&{&1["held_at"], &1["message_id"]})
      |> Enum.map(&public_view/1)

    {:reply, entries, state}
  end

  def handle_call({:cancel, message_id}, _from, state) do
    case Map.pop(state.entries, message_id) do
      {nil, _} ->
        {:reply, {:error, :not_found}, state}

      {entry, rest} ->
        delete_entry(state.dir, message_id)
        Logger.info("ForwardHold: cancelled held message #{message_id} for #{entry["origin"]}")
        {:reply, :ok, %{state | entries: rest}}
    end
  end

  def handle_call(:flush_now, from, state) do
    state = state |> expire_old() |> start_flush(:all, true)

    if map_size(state.in_flight) == 0 do
      {:reply, :ok, state}
    else
      {:noreply, %{state | flush_waiters: [from | state.flush_waiters]}}
    end
  end

  @impl true
  def handle_cast({:reachable, origin}, state) do
    state = state |> expire_old() |> start_flush({:origin, origin}, true)
    {:noreply, state}
  end

  @impl true
  def handle_info(:sweep, state) do
    state = state |> expire_old() |> start_flush(:all, false)

    if state.auto_sweep do
      Process.send_after(self(), :sweep, state.sweep_interval_ms)
    end

    {:noreply, state}
  end

  def handle_info({ref, {:deliver_result, origin, message_id, outcome}}, state)
      when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    state = %{state | in_flight: Map.delete(state.in_flight, origin)}

    state = handle_deliver_result(state, origin, message_id, outcome)
    {:noreply, maybe_reply_waiters(state)}
  end

  def handle_info({:DOWN, ref, :process, _pid, reason}, state) do
    case Enum.find(state.in_flight, fn {_origin, {r, _id}} -> r == ref end) do
      {origin, {_r, message_id}} ->
        Logger.warning(
          "ForwardHold: delivery task crashed for #{origin} (#{message_id}): #{inspect(reason)}"
        )

        state = %{state | in_flight: Map.delete(state.in_flight, origin)}
        {:noreply, maybe_reply_waiters(state)}

      nil ->
        {:noreply, state}
    end
  end

  def handle_info(_msg, state), do: {:noreply, state}

  # ── Flushing ──

  defp start_flush(%State{} = state, target, force?) do
    origins =
      case target do
        :all ->
          state.entries |> Map.values() |> Enum.map(& &1["origin"]) |> Enum.uniq()

        {:origin, origin} ->
          [origin]
      end

    Enum.reduce(origins, state, fn origin, acc ->
      maybe_start_origin(acc, origin, force?)
    end)
  end

  defp maybe_start_origin(%State{} = state, origin, force?) do
    if Map.has_key?(state.in_flight, origin) do
      state
    else
      case next_entry_for(state.entries, origin) do
        nil ->
          state

        entry ->
          now = state.clock.()

          if not force? and skip_away?(origin, entry, now) do
            state
          else
            case OriginRouter.route(origin) do
              {:remote, remote} ->
                task =
                  Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
                    result = OriginRouter.forward(remote, "/api/v1/deliver", entry["payload"])
                    {:deliver_result, origin, entry["message_id"], result}
                  end)

                %{
                  state
                  | in_flight: Map.put(state.in_flight, origin, {task.ref, entry["message_id"]})
                }

              {:error, {:unknown_origin, _}} ->
                # Discovery may still be populating after boot; keep held.
                state

              :local ->
                state
            end
          end
      end
    end
  end

  defp handle_deliver_result(%State{} = state, origin, message_id, outcome) do
    case Map.fetch(state.entries, message_id) do
      :error ->
        # Cancelled while in flight; continue flushing remaining entries for origin.
        maybe_start_origin(state, origin, true)

      {:ok, entry} ->
        case outcome do
          {:forwarded, status, _body} when status in 200..299 ->
            Logger.info(
              "ForwardHold: delivered held message #{message_id} to #{origin} (#{entry["fiber_id"]}, HTTP #{status})"
            )

            delete_entry(state.dir, message_id)
            state = %{state | entries: Map.delete(state.entries, message_id)}
            maybe_start_origin(state, origin, true)

          {:forwarded, status, body} when status in 400..499 ->
            Logger.warning(
              "ForwardHold: owner #{origin} permanently refused #{message_id} (HTTP #{status}): #{String.slice(to_string(body), 0, 200)}"
            )

            delete_entry(state.dir, message_id)
            state = %{state | entries: Map.delete(state.entries, message_id)}
            maybe_start_origin(state, origin, true)

          {:forwarded, status, body} ->
            record_retry_failure(
              state,
              entry,
              "HTTP #{status}: #{String.slice(to_string(body), 0, 120)}"
            )

          {:error, {:forward_failed, _name, reason}} ->
            record_retry_failure(state, entry, format_reason(reason))
        end
    end
  end

  defp record_retry_failure(%State{} = state, entry, error_text) do
    updated = %{
      entry
      | "attempts" => (entry["attempts"] || 0) + 1,
        "last_attempt_at" => DateTime.to_iso8601(state.clock.()),
        "last_error" => error_text
    }

    _ = persist_entry(state.dir, updated)
    %{state | entries: Map.put(state.entries, updated["message_id"], updated)}
  end

  defp maybe_reply_waiters(%State{in_flight: in_flight, flush_waiters: waiters} = state)
       when map_size(in_flight) == 0 and waiters != [] do
    Enum.each(waiters, &GenServer.reply(&1, :ok))
    %{state | flush_waiters: []}
  end

  defp maybe_reply_waiters(state), do: state

  defp next_entry_for(entries, origin) do
    entries
    |> Map.values()
    |> Enum.filter(&(&1["origin"] == origin))
    |> Enum.sort_by(&{&1["held_at"], &1["message_id"]})
    |> List.first()
  end

  defp skip_away?(origin, entry, now) do
    RemoteRegistry.away?(origin) and not probe_overdue?(entry["last_attempt_at"], now)
  end

  defp probe_overdue?(nil, _now), do: true

  defp probe_overdue?(iso, now) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, tried, _} -> DateTime.diff(now, tried, :millisecond) >= @away_probe_interval_ms
      _ -> true
    end
  end

  defp expire_old(%State{} = state) do
    now = state.clock.()

    {kept, expired} =
      Enum.split_with(state.entries, fn {_id, entry} ->
        case DateTime.from_iso8601(entry["held_at"] || "") do
          {:ok, held_at, _} -> DateTime.diff(now, held_at, :second) < @retention_seconds
          _ -> true
        end
      end)

    Enum.each(expired, fn {id, entry} ->
      Logger.warning(
        "ForwardHold: expiring held message #{id} for #{entry["origin"]} after 14 days"
      )

      delete_entry(state.dir, id)
    end)

    %{state | entries: Map.new(kept)}
  end

  # ── Persistence ──

  defp entry_path(dir, message_id) do
    hash = :crypto.hash(:sha256, message_id) |> Base.encode16(case: :lower)
    Path.join(dir, "#{hash}.json")
  end

  defp persist_entry(dir, entry) do
    with :ok <- FS.mkdir_p(dir) do
      FS.write_atomic(entry_path(dir, entry["message_id"]), Jason.encode!(entry))
    end
  end

  defp delete_entry(dir, message_id) do
    _ = FS.rm(entry_path(dir, message_id))
    :ok
  end

  defp load_entries(dir) do
    case FS.ls(dir) do
      {:ok, names} ->
        names
        |> Enum.filter(&String.ends_with?(&1, ".json"))
        |> Enum.reduce(%{}, fn name, acc ->
          path = Path.join(dir, name)

          with {:ok, raw} <- FS.read(path),
               {:ok, %{"message_id" => id, "origin" => origin, "payload" => payload} = entry}
               when is_binary(id) and is_binary(origin) and is_map(payload) <-
                 Jason.decode(raw) do
            Map.put(acc, id, entry)
          else
            err ->
              Logger.warning("ForwardHold: skipping unreadable file #{path}: #{inspect(err)}")
              acc
          end
        end)

      {:error, :enoent} ->
        %{}

      {:error, reason} ->
        Logger.warning("ForwardHold: could not list #{dir}: #{inspect(reason)}")
        %{}
    end
  end

  defp format_reason(reason) when is_binary(reason), do: reason
  defp format_reason(reason), do: inspect(reason)
end
