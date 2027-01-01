defmodule Shuttle.IdleWake do
  @moduledoc """
  Wakes a live worker that nothing else will move: one whose latest message met
  only silence, or an armed oneshot that stopped with work left.

  A message that started a turn and drew nothing for seven minutes, no tool
  call and no end of turn (`Shuttle.WaitingTracker.unanswered/2`), is put to the
  worker again, words included, since a harness that dropped it may have taken it
  out of the conversation too. That holds for every kind of constitution,
  whatever it waits on, and stays in the same conversation however large and
  cold, because someone is waiting there. Its id names the worker's session and
  the instant of the message, so one message is put again once; after that the
  card says it went unanswered (`Shuttle.Lifecycle.turn/5`). Shuttle's own
  reminders are messages too, and none is put again: an unanswered repeat goes
  to the card, and an unanswered wake is left to the next day's. The card waits
  for seven minutes in which the host was awake, since a worker on a sleeping
  laptop has had no time to answer.

  The rest is about the armed oneshot whose worker stopped with nothing left to
  start its next turn: one that ended on "checking again in five minutes" and
  set no timer, or whose background command never returned.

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

  alias Shuttle.{
    Continuation,
    Delivery,
    EventStream,
    Harness,
    Poller,
    SessionBinding,
    Threads,
    WaitingTracker
  }

  require Logger

  @stalled_ms 90 * 60 * 1_000
  @silent_ms 6 * 60 * 60 * 1_000
  @max_message 4_000
  # A session reopened with a prompt shows its old turn until the new one starts.
  @settling_sec 5 * 60
  # Passes run every 30 seconds or so; a longer gap means the host slept.
  @asleep_ms 3 * 60 * 1_000
  @repeat_opening "A message sent to you at"
  @wake_opening "The last turn on"
  @wake_closing "Shuttle sends this at most once a day."
  # Both as a session's hook keeps them, behind what a harness or a second
  # delivery puts before the words.
  @from_shuttle "(?:Another Claude session sent a message:\\n)?(?:\\[from shuttle\\]\\n)?(?:Possible repeat: [^\\n]*\\n\\n)?"
  @repeat Regex.compile!("\\A" <> @from_shuttle <> @repeat_opening)
  @wake Regex.compile!(
          @from_shuttle <> @wake_opening <> ".*?" <> Regex.escape(@wake_closing),
          "s"
        )

  @doc """
  Wake each stalled fiber among `entries` that `own_host` owns. `scheduled` is
  `Threads.pending_results/3`'s, the pending entries with a delivery time, or
  nil when the inboxes could not be read, which wakes no stalled worker. `sent`
  holds the ids of wakes already stored; answers it with this pass's.
  """
  def run(entries, own_host, scheduled, sent, now_ms \\ System.system_time(:millisecond))

  def run(entries, own_host, nil, sent, now_ms), do: ask_again(entries, own_host, sent, now_ms)

  def run(entries, own_host, scheduled, sent, now_ms) do
    sent = ask_again(entries, own_host, sent, now_ms)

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

  defp ask_again(entries, own_host, sent, now_ms) do
    asked =
      for {uuid, activity} <- Poller.session_activity(),
          asked = WaitingTracker.unanswered(activity, now_ms),
          into: %{},
          do: {uuid, asked}

    Enum.each(asked, fn {uuid, at} -> count_awake(uuid, at, now_ms) end)

    for entry <- if(asked == %{}, do: [], else: entries),
        get_in(entry.fiber, ["shuttle", "host"]) == own_host,
        %{session_uuid: uuid, cli: cli} when is_binary(uuid) <-
          [Poller.live_worker(Threads.address(entry.fiber))],
        uuid = SessionBinding.current(Poller.session_bindings(), uuid),
        at = asked[uuid],
        id = "unanswered-#{uuid}-#{at}",
        id not in sent,
        ask_again_once(entry, id, kept_words(cli, uuid), {uuid, at}, now_ms),
        into: sent,
        do: id
  end

  # Whether this message needs nothing more. A wake is looked at again on the
  # next pass, since a message may join it.
  defp ask_again_once(entry, id, words, {uuid, at}, now_ms) do
    case reminder(words) do
      :wake ->
        false

      :repeat ->
        asked_again(uuid, at, now_ms)
        true

      nil ->
        put(entry, id, unanswered_text(words, at), turn: "force") and
          asked_again(uuid, at, now_ms) != nil
    end
  end

  # Which of Shuttle's own reminders went unanswered, if nothing else did: the
  # words kept are every message since the session last answered, so what the
  # human typed after a wake stands behind it.
  defp reminder(words) do
    cond do
      words =~ @repeat -> :repeat
      words != "" and String.trim(Regex.replace(@wake, words, "")) == "" -> :wake
      true -> nil
    end
  end

  # The seven minutes start over when the host slept through part of them.
  defp count_awake(uuid, at, now_ms) do
    case Shuttle.RuntimeCache.peek({__MODULE__, uuid, at}) do
      {:ok, {_put, seen}} when now_ms - seen > @asleep_ms -> asked_again(uuid, at, now_ms)
      {:ok, {put, _seen}} -> asked_again(uuid, at, put, now_ms)
      :miss -> nil
    end
  end

  @doc """
  When the message was sent that a session still meets with silence, seven
  minutes or more after it was put again with the host awake; nil before that.
  """
  @spec unanswered_since(String.t(), map() | nil, integer()) :: integer() | nil
  def unanswered_since(uuid, activity, now_ms) do
    with asked when is_integer(asked) <- WaitingTracker.unanswered(activity, now_ms),
         {:ok, {put, seen}} <- Shuttle.RuntimeCache.peek({__MODULE__, uuid, asked}),
         true <- now_ms - put >= WaitingTracker.unanswered_ms(),
         true <- now_ms - seen <= @asleep_ms do
      asked
    else
      _ -> nil
    end
  end

  @doc false
  # When a message was put again, and the last pass that saw the host awake since.
  # A daemon that lost these puts the message again, which its id makes a no-op.
  def asked_again(uuid, asked, put, seen \\ System.system_time(:millisecond)) do
    Shuttle.RuntimeCache.put(
      {__MODULE__, uuid, asked},
      {put, seen},
      WaitingTracker.max_age_ms()
    )
  end

  # The words come from the session's mailbox, where its hook kept them: Claude
  # Code may never have written a message it dropped to the transcript.
  defp kept_words(cli, uuid) do
    case Shuttle.CLI.run(["context-mailbox", "prompt", Harness.normalize(cli), uuid]) do
      {:ok, text} -> text
      _ -> ""
    end
  end

  defp unanswered_text(words, at) do
    message =
      if words == "",
        do: "Its words were not kept. ",
        else: "It read:\n\n#{String.slice(words, 0, @max_message)}\n\n"

    "#{@repeat_opening} #{clock(at)} got no reply: nothing has come from this session " <>
      "since, and it may be missing from your conversation. #{message}Answer it now, here, " <>
      "unless you already have. Escape pressed before a reply begins looks the same from " <>
      "outside, so if it asks for something that can't be undone, check first that it is still wanted."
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

  defp wake(entry, id, stall),
    do: put(entry, id, text(entry, stall), turn: "ask", if_costly: "fresh")

  defp put(entry, id, text, opts) do
    # `derived`: an id an earlier daemon stored is a no-op, whatever its text.
    case Delivery.context(entry, text, id, [derived: true] ++ opts) do
      {:ok, _} ->
        true

      error ->
        Logger.warning("Waking #{id} failed: #{inspect(error)}")
        false
    end
  end

  defp text(entry, {:silent, at}) do
    "#{@wake_opening} #{Threads.address(entry.fiber)} left background work running, and " <>
      "nothing has been heard from it since #{clock(at)}. Look at that work's output: a " <>
      "command waiting for input, or a loop around one that fails, never returns. Stop it if it " <>
      "is stuck and carry on; if it is a real wait, leave it and schedule your next look, " <>
      "`shuttle message \"<what to check>\" --in 3h`. #{@wake_closing}"
  end

  defp text(entry, {:ended, at}) do
    "#{@wake_opening} #{Threads.address(entry.fiber)} ended at " <>
      "#{clock(at)} and left nothing running and no " <>
      "check-in scheduled, so nothing was going to start another. If the work waits on " <>
      "something, check it now, then schedule the next look before you stop: " <>
      "`shuttle message \"<what to check>\" --in 30m`. Otherwise carry on, or leave by " <>
      "`shuttle ask`, `close`, `handoff` or `rest`. #{@wake_closing}"
  end

  defp clock(ms), do: Calendar.strftime(at(ms), "%H:%M UTC on %-d %B")
  defp key(fiber), do: fiber["uid"] || fiber["id"]
  defp at(ms), do: DateTime.from_unix!(ms, :millisecond)
end
