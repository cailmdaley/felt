defmodule Shuttle.Pulse do
  @moduledoc "Interval turns in an existing conversation, with a host-owned durable clock."

  alias Shuttle.{Continuation, FS, Poller}
  require Logger

  defp configured?(fiber), do: not is_nil(get_in(fiber, ["shuttle", "pulse"]))

  def config(fiber) do
    block = fiber["shuttle"] || %{}
    pulse = block["pulse"]
    interval = get_in(block, ["resolved", "pulse_interval_ms"])
    agent = get_in(block, ["resolved", "agent"]) || %{}

    idle_signal? =
      case get_in(agent, ["harness", "idle_signal"]) do
        nil -> Shuttle.Harness.idle_signal?(agent["cli"])
        signal -> signal == true
      end

    if Poller.block_kind(block) == "oneshot" and is_integer(interval) and
         interval >= 60_000 and interval <= 86_400_000 and idle_signal? do
      case pulse do
        every when is_binary(every) -> %{every: every, interval: interval, window: nil}
        %{"every" => every} -> %{every: every, interval: interval, window: pulse["window"]}
        _ -> nil
      end
    end
  end

  def key(fiber), do: fiber["uid"] || fiber["id"]

  def reconcile(pulses, fibers, host, now) do
    for fiber <- fibers,
        get_in(fiber, ["shuttle", "host"]) == host,
        configured?(fiber),
        into: %{} do
      config = config(fiber)
      old = pulses[key(fiber)]
      active = fiber["status"] == "active" and not is_nil(config)
      same = not is_nil(old) and old["config"] == config_token(config)
      pending = if active and same, do: old["pending"]

      pending =
        if pending &&
             (pending["session"] != Continuation.resumable_session_id(fiber) or
                Continuation.clean_handoff_since_dispatch?(fiber)),
           do: nil,
           else: pending

      next =
        cond do
          not active -> nil
          same and is_binary(old["next_tick"]) -> old["next_tick"]
          true -> next_tick(config, DateTime.add(now, config.interval, :millisecond))
        end

      {key(fiber),
       %{
         "fiber_id" => Poller.fiber_address(fiber),
         "uid" => fiber["uid"],
         "config" => config_token(config),
         "every" => config && config.every,
         "window" => config && config.window,
         "next_tick" => next,
         "last_tick" => old && old["last_tick"],
         "pending" => pending,
         "state" =>
           if(is_nil(config),
             do: "unsupported",
             else: if(active, do: if(pending, do: "sending", else: "scheduled"), else: "paused")
           )
       }}
    end
  end

  defp config_token(nil), do: nil
  defp config_token(config), do: Jason.encode!(config)

  def due?(nil, _now), do: false

  def due?(%{"state" => "scheduled", "next_tick" => iso}, now) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, at, _} -> DateTime.compare(at, now) != :gt
      _ -> false
    end
  end

  def due?(_, _), do: false

  def message_id(key, row) do
    "pulse-" <> key <> "-" <> row["next_tick"]
  end

  def advance(pulses, fiber, now) do
    update_in(pulses[key(fiber)], fn row ->
      %{
        row
        | "next_tick" =>
            next_tick(config(fiber), DateTime.add(now, config(fiber).interval, :millisecond))
      }
    end)
  end

  def delivered(pulses, key, now) do
    case pulses[key] do
      nil -> pulses
      row -> Map.put(pulses, key, Map.put(row, "last_tick", DateTime.to_iso8601(now)))
    end
  end

  def reserve(pulses, key, session, activity_session, now) do
    update_in(pulses[key], fn row ->
      row
      |> Map.put("state", "sending")
      |> Map.put("pending", %{
        "session" => session,
        "activity_session" => activity_session,
        "at" => DateTime.to_unix(now, :millisecond)
      })
    end)
  end

  def release(pulses, key) do
    case pulses[key] do
      nil ->
        pulses

      row ->
        Map.put(
          pulses,
          key,
          row
          |> Map.put("pending", nil)
          |> Map.put("state", if(row["state"] == "sending", do: "scheduled", else: row["state"]))
        )
    end
  end

  @doc """
  Ends a reservation once its worker is seen idle after the tick was sent, or
  once a full interval has passed without that sign: an idle worker whose
  tick was lost emits no further hook event, and a missed tick is cheaper
  than a pulse that never fires again. A send still running in this daemon
  keeps its reservation until its outcome arrives.
  """
  def observe(pulses, fibers, activity, sending_keys, now) do
    now_ms = DateTime.to_unix(now, :millisecond)

    Enum.reduce(fibers, pulses, fn fiber, acc ->
      pulse_key = key(fiber)

      with %{"pending" => %{} = pending} <- acc[pulse_key],
           false <- pulse_key in sending_keys,
           true <- pending_done?(pending, activity, config(fiber).interval, now_ms) do
        released = release(acc, pulse_key)

        if window_reset_due?(fiber, released[pulse_key], now),
          do: released,
          else: advance(released, fiber, now)
      else
        _ -> acc
      end
    end)
  end

  defp pending_done?(%{"activity_session" => session, "at" => sent}, activity, interval, now_ms)
       when is_integer(sent) do
    idle_since?(activity[session], sent) or now_ms - sent >= interval
  end

  defp pending_done?(_malformed, _activity, _interval, _now_ms), do: true

  defp idle_since?(%{phase: "waiting", last_event_at: at}, sent) when is_integer(at), do: at > sent
  defp idle_since?(_, _), do: false

  def next_tick(%{window: nil}, at), do: DateTime.to_iso8601(at)

  def next_tick(%{window: window}, at) do
    if in_window?(window, at) do
      DateTime.to_iso8601(at)
    else
      # Search UTC minutes so gaps and repeated wall-clock hours follow IANA rules.
      start = at |> DateTime.truncate(:second) |> DateTime.add(60 - at.second, :second)

      Enum.find_value(0..(48 * 60), fn minute ->
        candidate = DateTime.add(start, minute * 60, :second)
        if in_window?(window, candidate), do: DateTime.to_iso8601(candidate)
      end)
    end
  end

  def in_window?(nil, _now), do: true

  def in_window?(%{"start" => first, "end" => last, "tz" => zone}, now) do
    with {:ok, local} <- DateTime.shift_zone(now, zone),
         {:ok, first} <- Time.from_iso8601(first <> ":00"),
         {:ok, last} <- Time.from_iso8601(last <> ":00") do
      time = DateTime.to_time(local)
      after_start = Time.compare(time, first) != :lt
      before_end = Time.compare(time, last) == :lt

      if Time.compare(first, last) == :lt,
        do: after_start and before_end,
        else: after_start or before_end
    else
      _ -> false
    end
  end

  def in_window?(_, _now), do: false

  @doc "The first due tick in a new window replaces the previous window's conversation."
  def window_reset_due?(fiber, row, now) do
    with %{window: window} when is_map(window) <- config(fiber),
         true <- due?(row, now),
         true <- in_window?(window, now),
         %DateTime{} = dispatched <- Continuation.dispatched_at(fiber) do
      window_date(window, dispatched) != window_date(window, now)
    else
      _ -> false
    end
  end

  @doc "Whether the window of a due tick closed with the previous window's conversation still in place."
  def window_reset_missed?(fiber, row, now) do
    with %{window: window} when is_map(window) <- config(fiber),
         true <- due?(row, now),
         false <- in_window?(window, now),
         {:ok, tick, _} <- DateTime.from_iso8601(row["next_tick"]) do
      window_reset_due?(fiber, row, tick)
    else
      _ -> false
    end
  end

  # An overnight window belongs to the date on which it opens, including
  # both occurrences of a repeated wall-clock hour at the autumn DST change.
  defp window_date(window, at) do
    if in_window?(window, at) do
      local = DateTime.shift_zone!(at, window["tz"])
      date = DateTime.to_date(local)
      time = local |> DateTime.to_time() |> Time.to_iso8601()

      if window["start"] >= window["end"] and time < window["end"],
        do: Date.add(date, -1),
        else: date
    end
  end

  @doc """
  Whether the human tempered the seat's current session (`shuttle close
  --temper` on a pulsed seat) and nothing has launched since: its next
  pulse tick starts a fresh session.
  """
  def tempered_session?(fiber) do
    Continuation.clean_handoff_since_dispatch?(fiber) and
      get_in(fiber, ["shuttle", "runtime", "thread_exit_verb"]) == "tempered"
  end

  @doc """
  Whether a pulsed seat waits for its next tick rather than launching now: a
  session that ended without a handoff resumes on its tick, and a tempered
  session is succeeded by a fresh one on its tick.
  """
  def dormant_wait?(fiber, row, now) do
    not is_nil(config(fiber)) and is_map(row) and row["state"] == "scheduled" and
      not due?(row, now) and
      (tempered_session?(fiber) or
         (is_binary(Continuation.resumable_session_id(fiber)) and
            not Continuation.clean_handoff_since_dispatch?(fiber)))
  end

  def message(row, now) do
    previous = row["last_tick"] || "none (first pulse)"

    "Shuttle pulse.\nTime: #{DateTime.to_iso8601(now)}\nPrevious pulse: #{previous}\n" <>
      "Check what changed since the previous pulse. A quiet check needs no post, notification, close or review; end the turn quietly."
  end

  def rows(pulses, held \\ false) do
    pulses
    |> Map.values()
    |> Enum.map(fn row ->
      row = Map.drop(row, ["config", "pending"])

      if held and row["state"] in ["scheduled", "sending"],
        do: %{row | "state" => "held", "next_tick" => nil},
        else: row
    end)
  end

  def stamp(entries, rows) do
    by_key = Map.new(rows, &{&1["uid"] || &1["fiber_id"], &1})

    Enum.map(entries, fn entry ->
      case by_key[key(entry.fiber)] do
        nil -> entry
        row -> Map.put(entry, :pulse, Map.take(row, ["next_tick", "last_tick", "state"]))
      end
    end)
  end

  def load do
    case FS.read(path()) do
      {:ok, bytes} ->
        case Jason.decode(bytes) do
          {:ok, rows} when is_map(rows) -> rows
          _ -> %{}
        end

      {:error, :enoent} ->
        %{}

      {:error, reason} ->
        Logger.warning("Pulse clock unavailable: #{inspect(reason)}")
        %{}
    end
  end

  def save(pulses) do
    with :ok <- FS.mkdir_p(Path.dirname(path())),
         :ok <- FS.write_atomic(path(), Jason.encode!(pulses)) do
      :ok
    else
      error ->
        Logger.warning("Could not persist pulse clock: #{inspect(error)}")
        error
    end
  end

  defp path, do: Path.join(Shuttle.data_dir(), "pulses.json")
end
