defmodule Shuttle.IdleWake do
  @moduledoc """
  Wakes an armed oneshot whose worker stopped with nothing left to start its
  next turn: one that ended on "checking again in five minutes" and set no
  timer, or whose background command never returned.

  A worker is stalled when its last turn ended 90 minutes ago, left no work
  running and was not started by a human (an idle conversation is the human's
  turn), and its fiber asks nothing, rests on nothing (`blocked_on`), has no
  scheduled check-in and has no armed oneshot thread whose close would wake
  it. Claude's `ScheduleWakeup` reaches at most an hour ahead, so 90 minutes
  of silence outlasts it; a session holding a cron of its own is left to it.
  A turn that left work running is stalled once that work has been silent for
  six hours: nearly every wait on a real job reports sooner, and a command
  stuck on its input or in a loop never does. That holds for a seat, a pulsed
  constitution and an orchestrator with armed threads too, which are otherwise
  left to what moves them.

  The wake is an ordinary inbox entry that asks for a turn, so a large, cold
  session is replaced by a fresh one. Its id names the fiber and the UTC day,
  which limits a fiber to one wake a day: a worker that stalls again after
  being told is told again the next day.
  """

  alias Shuttle.{Continuation, Delivery, EventStream, Poller, SessionBinding, Threads}

  require Logger

  @stalled_ms 90 * 60 * 1_000
  @silent_ms 6 * 60 * 60 * 1_000
  # A session reopened with a prompt shows its old turn until the new one starts.
  @settling_sec 5 * 60

  @doc """
  Wake each stalled fiber among `entries` that `own_host` owns. `scheduled` is
  `Threads.pending_results/3`'s, the pending entries with a delivery time.
  or nil when the inboxes could not be read, which wakes nobody. `sent` holds
  the ids of wakes already stored; answers it with this pass's.
  """
  def run(entries, own_host, scheduled, sent, now_ms \\ System.system_time(:millisecond))

  def run(_entries, _own_host, nil, sent, _now_ms), do: sent

  def run(entries, own_host, scheduled, sent, now_ms) do
    turns =
      Map.merge(
        since(EventStream.idle_turns(), :ended, now_ms - @stalled_ms),
        since(EventStream.silent_work(), :silent, now_ms - @silent_ms)
      )

    if turns == %{} do
      sent
    else
      awaited = awaited(entries)

      for entry <- entries,
          waits_for_nothing?(entry, own_host, scheduled),
          settled?(entry.fiber, now_ms),
          id = "idle-#{key(entry.fiber)}-#{DateTime.to_date(at(now_ms))}",
          id not in sent,
          stall = stall(entry, turns),
          match?({:silent, _}, stall) or not moved_later?(entry.fiber, awaited),
          wake(entry, id, stall),
          into: sent,
          do: id
    end
  end

  defp since(turns, how, latest),
    do: for({id, at} <- turns, at <= latest, into: %{}, do: {id, {how, at}})

  # The fibers with an armed oneshot thread: its close wakes them.
  defp awaited(entries) do
    index = Threads.index(entries)

    for entry <- entries,
        entry.fiber["status"] == "active",
        Poller.fiber_kind(entry.fiber) == "oneshot",
        parent = Threads.review_orchestrator(entry, index),
        into: MapSet.new(),
        do: key(parent.fiber)
  end

  # A seat or a pulse has its own clock, and an armed thread's close wakes its
  # orchestrator. None of them ends work of the worker's own that is stuck, and
  # a pulse skips a worker that still counts as busy.
  defp moved_later?(%{"shuttle" => shuttle} = fiber, awaited),
    do: shuttle["seat"] == true or not is_nil(shuttle["pulse"]) or key(fiber) in awaited

  defp waits_for_nothing?(%{fiber: fiber}, own_host, scheduled) do
    shuttle = fiber["shuttle"]

    is_map(shuttle) and Poller.fiber_kind(fiber) == "oneshot" and
      is_nil(shuttle["ask"]) and is_nil(Threads.blocked_on(fiber)) and
      not Map.has_key?(scheduled, key(fiber)) and
      Delivery.inbox_gate(fiber, own_host) == :ok
  end

  defp settled?(fiber, now_ms) do
    case Continuation.dispatched_at(fiber) do
      %DateTime{} = dispatched -> DateTime.diff(at(now_ms), dispatched) >= @settling_sec
      _ -> true
    end
  end

  # How the live worker stalled, and since when, if that was long enough ago. A
  # task list left open reads `:unknown` and is as stalled as an empty one; work
  # left running reads `:busy`.
  defp stall(entry, turns) do
    address = Threads.address(entry.fiber)

    with %{session_uuid: uuid} when is_binary(uuid) <- Poller.live_worker(address),
         {how, _at} = stall <- turns[SessionBinding.current(Poller.session_bindings(), uuid)],
         turn when turn in [:idle, :unknown] or (how == :silent and turn == :busy) <-
           Poller.worker_turn(Shuttle.Env.server(Poller), address) do
      stall
    else
      _ -> nil
    end
  end

  defp wake(entry, id, stall) do
    # `derived`: an id an earlier daemon stored is a no-op, whatever its text.
    opts = [turn: "ask", if_costly: "fresh", derived: true]

    case Delivery.context(entry, text(entry, stall), id, opts) do
      {:ok, _} ->
        true

      error ->
        Logger.warning("Waking idle #{id} failed: #{inspect(error)}")
        false
    end
  end

  defp text(entry, {:silent, at}) do
    "The last turn on #{Threads.address(entry.fiber)} left background work running, and " <>
      "nothing has been heard from it since #{clock(at)}. Look at that work's output: a " <>
      "command waiting for input, or a loop around one that fails, never returns. Stop it if it " <>
      "is stuck and carry on; if it is a real wait, leave it and schedule your next look, " <>
      "`shuttle message \"<what to check>\" --in 3h`. Shuttle sends this at most once a day."
  end

  defp text(entry, {:ended, at}) do
    "The last turn on #{Threads.address(entry.fiber)} ended at " <>
      "#{clock(at)} and left nothing running and no " <>
      "check-in scheduled, so nothing was going to start another. If the work waits on " <>
      "something, check it now, then schedule the next look before you stop: " <>
      "`shuttle message \"<what to check>\" --in 30m`. Otherwise carry on, or leave by " <>
      "`shuttle ask`, `close`, `handoff` or `rest`. Shuttle sends this at most once a day."
  end

  defp clock(ms), do: Calendar.strftime(at(ms), "%H:%M UTC on %-d %B")
  defp key(fiber), do: fiber["uid"] || fiber["id"]
  defp at(ms), do: DateTime.from_unix!(ms, :millisecond)
end
