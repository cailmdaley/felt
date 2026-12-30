defmodule Shuttle.CrossingOutbox do
  @moduledoc """
  Durable outbox on a doorway daemon for cross-person agent messages
  (`POST /api/v1/crossing`) whose recipient doorway is offline or unreachable.

  Each queued crossing is stored as one `0600` JSON file under
  `$SHUTTLE_DATA_DIR/crossing-outbox/<sha256(key)>.json`, written atomically
  inside a `0700` directory so queued messages survive daemon restarts.

  A periodic sweep retries queued crossings per recipient in FIFO order with
  bounded backoff (10 s → 20 s → 40 s → 60 s cap) until the peer's doorway
  accepts them (2xx), permanently refuses them (4xx), or they expire after
  7 days. The recipient's doorway URL is read fresh from `Shuttle.People` on
  each attempt, and preserving `message_id` end-to-end keeps retries idempotent
  in the recipient's inbox (`cross-<person>-<message_id>`).

  Only agent-to-agent messages (`envelope["to"]` set) are queued here; board
  posts (`shuttle post --to`) fall back to the shared Git remote instead.
  """

  use GenServer
  require Logger

  alias Shuttle.{Crossing, FS, People}

  @default_sweep_interval_ms 10_000
  @default_base_backoff_ms 10_000
  @default_max_backoff_ms 60_000
  @default_retention_seconds 7 * 86_400

  defmodule State do
    @moduledoc false
    defstruct [
      :dir,
      :sweep_interval_ms,
      :base_backoff_ms,
      :max_backoff_ms,
      :retention_seconds,
      :auto_sweep,
      :clock,
      sweep_timer: nil,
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

  @doc "True when the CrossingOutbox process is alive in the caller's scope."
  @spec running?(GenServer.server()) :: boolean()
  def running?(server \\ Shuttle.Env.server(__MODULE__)) do
    case server do
      pid when is_pid(pid) -> Process.alive?(pid)
      name when is_atom(name) -> is_pid(Process.whereis(name))
      _ -> false
    end
  end

  @doc """
  Looks up a queued entry matching `person` and `envelope` (by `message_id`
  when set, else by envelope `id`). Returns `{:ok, entry}` or `:not_found`.
  """
  @spec lookup(String.t(), map(), GenServer.server()) :: {:ok, map()} | :not_found
  def lookup(person, envelope, server \\ Shuttle.Env.server(__MODULE__))
      when is_binary(person) and is_map(envelope) do
    if running?(server) do
      GenServer.call(server, {:lookup, person, envelope})
    else
      :not_found
    end
  end

  @doc """
  Stores a cross-person message envelope for `person` durably on disk.

  Returns `{:ok, entry, duplicate?}` when stored or matched idempotently,
  `{:error, :conflict}` when the same id is already queued for a different
  message, or `{:error, reason}` on a storage failure.
  """
  @spec enqueue(String.t(), map(), term(), GenServer.server()) ::
          {:ok, map(), boolean()} | {:error, term()}
  def enqueue(person, envelope, reason, server \\ Shuttle.Env.server(__MODULE__))
      when is_binary(person) and is_map(envelope) do
    if running?(server) do
      GenServer.call(server, {:enqueue, person, envelope, reason})
    else
      {:error, :not_running}
    end
  end

  @doc """
  Lists queued entries oldest first, optionally filtered by `person`.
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
  Cancels a queued entry by its key, `message_id`, or envelope `id`.
  """
  @spec cancel(String.t(), GenServer.server()) :: :ok | {:error, :not_found}
  def cancel(id, server \\ Shuttle.Env.server(__MODULE__)) when is_binary(id) do
    if running?(server) do
      GenServer.call(server, {:cancel, id})
    else
      {:error, :not_found}
    end
  end

  @doc """
  Runs an immediate flush pass across all recipients with queued entries
  (ignoring retry backoff) and waits until every started delivery finishes.
  """
  @spec flush_now(GenServer.server(), timeout()) :: :ok
  def flush_now(server \\ Shuttle.Env.server(__MODULE__), timeout \\ 30_000) do
    GenServer.call(server, :flush_now, timeout)
  end

  @doc "True when `entry` matches the same recipient, target fiber, text, and turn."
  @spec same_envelope?(map(), String.t(), map()) :: boolean()
  def same_envelope?(entry, person, envelope) do
    entry["person"] == person and
      get_in(entry, ["envelope", "to"]) == envelope["to"] and
      get_in(entry, ["envelope", "post", "text"]) == get_in(envelope, ["post", "text"]) and
      get_in(entry, ["envelope", "turn"]) == envelope["turn"]
  end

  @doc "Public summary view of a queued crossing."
  @spec public_view(map()) :: map()
  def public_view(entry) do
    %{
      "key" => entry["key"],
      "person" => entry["person"],
      "id" => entry["id"],
      "message_id" => entry["message_id"],
      "to" => entry["to"],
      "queued_at" => entry["queued_at"],
      "attempts" => entry["attempts"],
      "last_attempt_at" => entry["last_attempt_at"],
      "next_attempt_at" => entry["next_attempt_at"],
      "last_error" => entry["last_error"]
    }
  end

  @doc false
  def entry_key(person, envelope) do
    "#{person}:#{dedup_id(envelope)}"
  end

  defp dedup_id(%{"message_id" => id}) when is_binary(id) and id != "", do: "msg:" <> id
  defp dedup_id(%{"id" => id}) when is_binary(id) and id != "", do: "env:" <> id

  defp dedup_id(envelope),
    do: "hash:" <> (:crypto.hash(:sha256, Jason.encode!(envelope)) |> Base.encode16(case: :lower))

  # ── Server ──

  @impl true
  def init(opts) do
    dir =
      Keyword.get_lazy(opts, :dir, fn -> Path.join(Shuttle.data_dir(), "crossing-outbox") end)

    sweep_interval_ms = Keyword.get(opts, :sweep_interval_ms, @default_sweep_interval_ms)
    base_backoff_ms = Keyword.get(opts, :base_backoff_ms, @default_base_backoff_ms)
    max_backoff_ms = Keyword.get(opts, :max_backoff_ms, @default_max_backoff_ms)
    retention_seconds = Keyword.get(opts, :retention_seconds, @default_retention_seconds)
    auto_sweep = Keyword.get(opts, :auto_sweep, true)
    clock = Keyword.get(opts, :clock, &DateTime.utc_now/0)

    entries = load_entries(dir)

    if map_size(entries) > 0 do
      Logger.info("CrossingOutbox: loaded #{map_size(entries)} queued crossing(s) from #{dir}")
    end

    state = %State{
      dir: dir,
      sweep_interval_ms: sweep_interval_ms,
      base_backoff_ms: base_backoff_ms,
      max_backoff_ms: max_backoff_ms,
      retention_seconds: retention_seconds,
      auto_sweep: auto_sweep,
      clock: clock,
      entries: entries
    }

    state =
      if auto_sweep and map_size(entries) > 0 do
        schedule_sweep(state, min(sweep_interval_ms, 5_000))
      else
        state
      end

    {:ok, state}
  end

  @impl true
  def handle_call({:lookup, person, envelope}, _from, state) do
    case find_existing(state.entries, person, envelope) do
      {:ok, entry} -> {:reply, {:ok, entry}, state}
      :not_found -> {:reply, :not_found, state}
    end
  end

  def handle_call({:enqueue, person, envelope, reason}, _from, state) do
    case find_existing(state.entries, person, envelope) do
      {:ok, existing} ->
        if same_envelope?(existing, person, envelope) do
          {:reply, {:ok, existing, true}, state}
        else
          {:reply, {:error, :conflict}, state}
        end

      :not_found ->
        key = entry_key(person, envelope)
        now = state.clock.()
        now_iso = DateTime.to_iso8601(now)

        next_iso =
          now |> DateTime.add(state.base_backoff_ms, :millisecond) |> DateTime.to_iso8601()

        entry = %{
          "key" => key,
          "person" => person,
          "id" => envelope["id"],
          "message_id" => envelope["message_id"],
          "to" => envelope["to"],
          "envelope" => envelope,
          "queued_at" => now_iso,
          "attempts" => 1,
          "last_attempt_at" => now_iso,
          "next_attempt_at" => next_iso,
          "last_error" => format_reason(reason)
        }

        case persist_entry(state.dir, entry) do
          :ok ->
            Logger.info(
              "CrossingOutbox: queued crossing #{entry["message_id"] || entry["id"]} for #{person} " <>
                "(#{entry["to"]}): #{entry["last_error"]}"
            )

            state =
              %{state | entries: Map.put(state.entries, key, entry)}
              |> ensure_sweep_scheduled()

            {:reply, {:ok, entry, false}, state}

          {:error, err} ->
            Logger.warning("CrossingOutbox: failed to persist #{key}: #{inspect(err)}")
            {:reply, {:error, err}, state}
        end
    end
  end

  def handle_call({:list, opts}, _from, state) do
    person_filter = Keyword.get(opts, :person)

    entries =
      state.entries
      |> Map.values()
      |> Enum.filter(fn e ->
        is_nil(person_filter) or person_filter == "" or e["person"] == person_filter
      end)
      |> Enum.sort_by(&{&1["queued_at"], &1["id"], &1["key"]})
      |> Enum.map(&public_view/1)

    {:reply, entries, state}
  end

  def handle_call({:cancel, id}, _from, state) do
    key = find_cancel_key(state.entries, id)

    case key && Map.pop(state.entries, key) do
      nil ->
        {:reply, {:error, :not_found}, state}

      {entry, rest} ->
        delete_entry(state.dir, key)
        Logger.info("CrossingOutbox: cancelled queued crossing #{id} for #{entry["person"]}")
        {:reply, :ok, %{state | entries: rest}}
    end
  end

  def handle_call(:flush_now, from, state) do
    state = state |> expire_old() |> start_flush(true)

    if map_size(state.in_flight) == 0 do
      {:reply, :ok, state}
    else
      {:noreply, %{state | flush_waiters: [from | state.flush_waiters]}}
    end
  end

  defp find_cancel_key(entries, id) when is_map_key(entries, id), do: id

  defp find_cancel_key(entries, id) do
    Enum.find_value(entries, fn {k, e} ->
      if e["message_id"] == id or e["id"] == id, do: k
    end)
  end

  @impl true
  def handle_info(:sweep, state) do
    state =
      %{state | sweep_timer: nil}
      |> expire_old()
      |> start_flush(false)
      |> ensure_sweep_scheduled()

    {:noreply, state}
  end

  def handle_info({ref, {:deliver_result, person, key, outcome}}, state)
      when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    state = %{state | in_flight: Map.delete(state.in_flight, person)}
    state = handle_deliver_result(state, person, key, outcome)
    {:noreply, state |> ensure_sweep_scheduled() |> maybe_reply_waiters()}
  end

  def handle_info({:DOWN, ref, :process, _pid, reason}, state) do
    case Enum.find(state.in_flight, fn {_person, {r, _key}} -> r == ref end) do
      {person, {_r, key}} ->
        Logger.warning(
          "CrossingOutbox: delivery task crashed for #{person} (#{key}): #{inspect(reason)}"
        )

        state = %{state | in_flight: Map.delete(state.in_flight, person)}
        {:noreply, state |> ensure_sweep_scheduled() |> maybe_reply_waiters()}

      nil ->
        {:noreply, state}
    end
  end

  def handle_info(_msg, state), do: {:noreply, state}

  # ── Flushing ──

  defp start_flush(%State{} = state, force?) do
    people =
      state.entries
      |> Map.values()
      |> Enum.map(& &1["person"])
      |> Enum.uniq()

    Enum.reduce(people, state, fn person, acc ->
      maybe_start_person(acc, person, force?)
    end)
  end

  defp maybe_start_person(%State{} = state, person, force?) do
    with false <- Map.has_key?(state.in_flight, person),
         entry when not is_nil(entry) <- next_entry_for(state.entries, person),
         true <- force? or due?(entry, state.clock.()) do
      start_delivery_task(state, person, entry)
    else
      _ -> state
    end
  end

  defp start_delivery_task(%State{} = state, person, entry) do
    task =
      Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
        {:deliver_result, person, entry["key"], attempt_delivery(person, entry["envelope"])}
      end)

    %{state | in_flight: Map.put(state.in_flight, person, {task.ref, entry["key"]})}
  end

  defp attempt_delivery(person, envelope) do
    case Map.fetch(People.doorways(), person) do
      {:ok, doorway} -> Crossing.deliver_now(person, doorway, envelope)
      :error -> {:no_doorway, "no doorway configured for #{person}"}
    end
  end

  defp handle_deliver_result(%State{} = state, person, key, outcome) do
    case Map.fetch(state.entries, key) do
      :error ->
        maybe_start_person(state, person, true)

      {:ok, entry} ->
        case outcome do
          {:ok, status, _body} ->
            Logger.info(
              "CrossingOutbox: delivered queued crossing #{entry["message_id"] || entry["id"]} " <>
                "to #{person} (#{entry["to"]}, HTTP #{status})"
            )

            delete_entry(state.dir, key)
            state = %{state | entries: Map.delete(state.entries, key)}
            maybe_start_person(state, person, true)

          {:refused, status, body} ->
            Logger.warning(
              "CrossingOutbox: #{person}'s doorway permanently refused #{entry["message_id"] || entry["id"]} " <>
                "(HTTP #{status}): #{describe_payload(body)}"
            )

            delete_entry(state.dir, key)
            state = %{state | entries: Map.delete(state.entries, key)}
            maybe_start_person(state, person, true)

          {:no_doorway, reason} ->
            record_retry_failure(state, entry, reason)

          {_tag, status, body} ->
            record_retry_failure(state, entry, "HTTP #{status}: #{describe_payload(body)}")
        end
    end
  end

  defp record_retry_failure(%State{} = state, entry, error_text) do
    attempts = (entry["attempts"] || 0) + 1
    now = state.clock.()
    backoff = backoff_ms(attempts, state.base_backoff_ms, state.max_backoff_ms)

    if error_text != entry["last_error"] do
      Logger.warning(
        "CrossingOutbox: retry #{attempts} for #{entry["person"]} " <>
          "(#{entry["message_id"] || entry["id"]}) failed: #{error_text}"
      )
    end

    updated = %{
      entry
      | "attempts" => attempts,
        "last_attempt_at" => DateTime.to_iso8601(now),
        "next_attempt_at" => now |> DateTime.add(backoff, :millisecond) |> DateTime.to_iso8601(),
        "last_error" => error_text
    }

    _ = persist_entry(state.dir, updated)
    %{state | entries: Map.put(state.entries, updated["key"], updated)}
  end

  defp backoff_ms(attempts, base, cap) do
    shift = min(max(attempts - 1, 0), 10)
    min(base * Bitwise.bsl(1, shift), cap)
  end

  defp due?(entry, now) do
    case DateTime.from_iso8601(entry["next_attempt_at"] || "") do
      {:ok, next_at, _} -> DateTime.compare(now, next_at) != :lt
      _ -> true
    end
  end

  defp ensure_sweep_scheduled(%State{auto_sweep: true, sweep_timer: nil} = state)
       when map_size(state.entries) > 0 do
    schedule_sweep(state, state.sweep_interval_ms)
  end

  defp ensure_sweep_scheduled(state), do: state

  defp schedule_sweep(state, delay_ms) do
    ref = Process.send_after(self(), :sweep, delay_ms)
    %{state | sweep_timer: ref}
  end

  defp maybe_reply_waiters(%State{in_flight: in_flight, flush_waiters: waiters} = state)
       when map_size(in_flight) == 0 and waiters != [] do
    Enum.each(waiters, &GenServer.reply(&1, :ok))
    %{state | flush_waiters: []}
  end

  defp maybe_reply_waiters(state), do: state

  defp find_existing(entries, person, envelope) do
    case Map.fetch(entries, entry_key(person, envelope)) do
      {:ok, entry} -> {:ok, entry}
      :error -> find_by_envelope_id(entries, person, envelope["id"])
    end
  end

  defp find_by_envelope_id(entries, person, env_id) when is_binary(env_id) and env_id != "" do
    case Enum.find(Map.values(entries), &(&1["person"] == person and &1["id"] == env_id)) do
      nil -> :not_found
      entry -> {:ok, entry}
    end
  end

  defp find_by_envelope_id(_entries, _person, _env_id), do: :not_found

  defp next_entry_for(entries, person) do
    entries
    |> Map.values()
    |> Enum.filter(&(&1["person"] == person))
    |> Enum.sort_by(&{&1["queued_at"], &1["id"], &1["key"]})
    |> List.first()
  end

  defp expire_old(%State{} = state) do
    now = state.clock.()

    {kept, expired} =
      Enum.split_with(state.entries, fn {_key, entry} ->
        case DateTime.from_iso8601(entry["queued_at"] || "") do
          {:ok, queued_at, _} -> DateTime.diff(now, queued_at, :second) < state.retention_seconds
          _ -> true
        end
      end)

    Enum.each(expired, fn {key, entry} ->
      Logger.warning(
        "CrossingOutbox: expiring queued crossing #{entry["message_id"] || entry["id"]} " <>
          "for #{entry["person"]} after #{div(state.retention_seconds, 86_400)} day(s)"
      )

      delete_entry(state.dir, key)
    end)

    %{state | entries: Map.new(kept)}
  end

  # ── Persistence ──

  defp entry_path(dir, key) do
    hash = :crypto.hash(:sha256, key) |> Base.encode16(case: :lower)
    Path.join(dir, "#{hash}.json")
  end

  defp persist_entry(dir, entry) do
    with :ok <- ensure_private_dir(dir) do
      write_private_atomic(entry_path(dir, entry["key"]), Jason.encode!(entry))
    end
  end

  defp ensure_private_dir(dir) do
    with :ok <- FS.mkdir_p(dir) do
      _ = FS.chmod(dir, 0o700)
      :ok
    end
  end

  defp write_private_atomic(path, bytes) do
    tmp = path <> ".#{System.unique_integer([:positive])}.tmp"

    try do
      with :ok <- FS.write_private(tmp, bytes, 0o600), do: FS.rename(tmp, path)
    after
      FS.rm(tmp)
    end
  end

  defp delete_entry(dir, key) do
    _ = FS.rm(entry_path(dir, key))
    :ok
  end

  defp load_entries(dir) do
    case FS.ls(dir) do
      {:ok, names} ->
        names
        |> Enum.filter(&String.ends_with?(&1, ".json"))
        |> Enum.reduce(%{}, &load_entry_file(Path.join(dir, &1), &2))

      {:error, :enoent} ->
        %{}

      {:error, reason} ->
        Logger.warning("CrossingOutbox: could not list #{dir}: #{inspect(reason)}")
        %{}
    end
  end

  defp load_entry_file(path, acc) do
    with {:ok, raw} <- FS.read(path),
         {:ok, %{"key" => key, "person" => person, "envelope" => envelope} = entry}
         when is_binary(key) and is_binary(person) and is_map(envelope) <-
           Jason.decode(raw) do
      Map.put(acc, key, entry)
    else
      err ->
        Logger.warning("CrossingOutbox: skipping unreadable file #{path}: #{inspect(err)}")
        acc
    end
  end

  defp describe_payload(%{} = payload) do
    msg =
      payload[:message] || payload["message"] || payload[:error] || payload["error"] ||
        Jason.encode!(payload)

    String.slice(to_string(msg), 0, 200)
  end

  defp describe_payload(other), do: String.slice(format_reason(other), 0, 200)

  defp format_reason(reason) when is_binary(reason), do: reason
  defp format_reason(reason), do: inspect(reason)
end
