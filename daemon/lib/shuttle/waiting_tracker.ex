defmodule Shuttle.WaitingTracker do
  @moduledoc """
  A pure per-harness-session state machine over the host's hook-event stream.

  Sessions are keyed by nonempty `sessionId`, independently of tmux naming.
  Each record tracks turn state, outstanding Claude background work, Codex
  children, a pending human request, its last activity time, and its harness.
  `phases/2` derives attention, working, or waiting, with the instant the
  session entered that phase: the time of the event that changed it, which
  events inside the phase leave alone, and the turn's latest tool call, which
  is what a prompt is about and what a silent turn is waiting on. An `interrupted` line,
  which the daemon writes from a transcript, closes the turn. Outstanding background
  work or children keep a session working for as long as the tracker holds it,
  since each harness reports their completion with a new event.

  A message that started a turn stays `asked` until the session does anything
  with it: a tool call, an end of turn, a prompt of its own. Claude Code reports
  nothing when Escape takes a message back before the first word of a reply, so
  silence is the only sign of it (`unanswered/2`).

  Each record also says who started its last turn (`human`) and whether its
  process ended with work in flight (`cut_off`): inside a turn or, for
  Pi, within a second of one ending, since it reports a turn that its closing
  terminal aborts as stopped just before it exits. Another harness that exits
  right after its turn has finished. A record quiet for 48 hours
  leaves the phases, and is remembered for 30 days more: after a long outage it
  is what says whether a restored worker had a turn to continue
  (`last_phase/2`), when its last turn ended (`idle_turns/1`), and since when
  the work that turn left running has been silent (`silent_work/1`).

  Event timestamps are activity timestamps, not an ordering authority. Events
  fold in stream order, while `at` never moves backward when timestamps arrive
  out of order. Event identities and their ingestion order distinguish a
  retained prefix from unread suffixes during replay, within a 48-hour window.
  """

  @max_age_ms 48 * 60 * 60 * 1_000
  @remember_ms 30 * 24 * 60 * 60 * 1_000
  # Bound retained per-session dedupe keys while keeping the latest frontier
  # sequence and recent suffix available for replacement replays.
  @max_events 64
  @trim_events_at 128
  @unknown_session "unknown"
  # Of 7,756 messages on four hosts, three met a longer silence than this and
  # were answered without help, all during outages. Antigravity retries a stalled
  # request at five minutes, which a shorter wait would interrupt.
  @unanswered_ms 7 * 60 * 1_000

  @doc "How long a session's activity is kept without a new event (ms)."
  def max_age_ms, do: @max_age_ms

  defmodule Session do
    @moduledoc false
    defstruct turn: :unstarted,
              cut_off: false,
              stopped: nil,
              human: true,
              asked: nil,
              bg: 0,
              crons: 0,
              kids: 0,
              pending: false,
              call: nil,
              at: 0,
              since: nil,
              harness: nil,
              child_events: %{},
              events: %{},
              sequence: 0,
              oldest_event_at: nil
  end

  @type sessions :: %{optional(String.t()) => %Session{}}

  @doc """
  Derives each session's last event time, phase, and the instant it entered
  that phase, at `now`. A session inside a turn, or stopped for attention at a
  tool call, also carries the turn's latest `call`, on one line: the tool and
  its command, path or question. One that is working only through what its closed turn left running
  carries `background`, and one whose latest message has met nothing yet carries
  when it was `asked`. A session quiet for 48 hours has no phase.
  """
  @spec phases(sessions(), integer()) ::
          %{
            optional(String.t()) => %{
              required(:last_event_at) => integer(),
              required(:phase) => String.t(),
              required(:since) => integer(),
              optional(:call) => String.t(),
              optional(:background) => true,
              optional(:asked) => integer()
            }
          }
  def phases(sessions, now) do
    for {id, session} <- sessions,
        current?(session, now),
        phase = phase(session),
        into: %{} do
      activity = %{last_event_at: session.at, phase: phase, since: session.since}
      activity = if session.asked, do: Map.put(activity, :asked, session.asked), else: activity

      cond do
        session.call && (phase == "attention" or session.turn == :open) ->
          {id, Map.put(activity, :call, session.call)}

        phase == "working" and session.turn != :open ->
          {id, Map.put(activity, :background, true)}

        true ->
          {id, activity}
      end
    end
  end

  @doc """
  When the message was sent that a session has met with only silence for seven
  minutes, by its `phases/2` record; nil when there is none.
  """
  @spec unanswered(map() | nil, integer()) :: integer() | nil
  def unanswered(%{asked: asked, last_event_at: at}, now) when now - at >= @unanswered_ms,
    do: asked

  def unanswered(_activity, _now), do: nil

  @doc "How long silence lasts before a message counts as unanswered (ms)."
  def unanswered_ms, do: @unanswered_ms

  @doc "Whether the session has reported anything in the last 48 hours."
  def current?(session, now), do: session.at >= now - @max_age_ms

  @doc """
  The phase `id` was last in, however long ago; nil for one never seen. A
  session whose process ended inside an open turn, or while work the turn left
  running had yet to report, is still `working` until it next opens: a closed
  terminal fires the harness's session-end hook, which settles every other
  trace of that work.
  """
  @spec last_phase(sessions(), String.t()) :: String.t() | nil
  def last_phase(sessions, id) do
    case sessions do
      %{^id => %Session{cut_off: true}} -> "working"
      %{^id => session} -> phase(session)
      _ -> nil
    end
  end

  @doc """
  When the last turn ended (ms), for each session at rest whose last turn no
  human started and left no work running and no timer of the harness's own.
  """
  @spec idle_turns(sessions()) :: %{optional(String.t()) => integer()}
  def idle_turns(sessions) do
    for {id, session} <- sessions,
        not session.human and not session.cut_off and session.crons == 0 and
          phase(session) == "waiting",
        into: %{},
        do: {id, session.since}
  end

  @doc "When each session whose turn is over last reported anything (ms), whoever started it."
  @spec ended_turns(sessions()) :: %{optional(String.t()) => integer()}
  def ended_turns(sessions) do
    for {id, session} <- sessions,
        session.turn not in [:open, :unstarted] and not session.pending,
        into: %{},
        do: {id, session.at}
  end

  @doc """
  When each session last reported anything (ms), for a turn no human started
  that ended with work still running and no timer of the harness's own.
  """
  @spec silent_work(sessions()) :: %{optional(String.t()) => integer()}
  def silent_work(sessions) do
    for {id, session} <- sessions,
        session.turn == :closed and session.bg + session.kids > 0,
        not session.human and not session.pending and session.crons == 0,
        into: %{},
        do: {id, session.at}
  end

  defp phase(session) do
    cond do
      session.pending -> "attention"
      session.turn == :open -> "working"
      session.turn != :ended and session.bg + session.kids > 0 -> "working"
      session.turn == :unstarted -> nil
      true -> "waiting"
    end
  end

  @doc "Applies one decoded event to the session map."
  @spec apply_event(sessions(), map(), integer()) :: sessions()
  def apply_event(sessions, %{"type" => "file_sent"}, _now), do: sessions

  def apply_event(sessions, %{"type" => type, "sessionId" => id} = event, now)
      when is_binary(type) and is_binary(id) and id != "" and id != @unknown_session do
    session = Map.get(sessions, id, %Session{harness: event["harness"]})

    case transition(session, type, event, now) do
      :ignore ->
        sessions

      updated ->
        updated =
          if phase(updated) == phase(session), do: updated, else: %{updated | since: updated.at}

        Map.put(sessions, id, remember_event(updated, event, now))
    end
  end

  def apply_event(sessions, _event, _now), do: sessions

  @doc """
  Drops event identities older than 48 hours at `now`, and sessions whose last
  activity is 30 days older than that.
  """
  @spec prune(sessions(), integer()) :: sessions()
  def prune(sessions, now) do
    cutoff = now - @max_age_ms

    :maps.fold(
      fn id, session, acc ->
        if session.at < cutoff - @remember_ms do
          Map.delete(acc, id)
        else
          case trim_events(session, cutoff) do
            :unchanged -> acc
            {:changed, trimmed} -> Map.put(acc, id, trimmed)
          end
        end
      end,
      sessions,
      sessions
    )
  end

  @doc """
  The earliest unix-ms timestamp at which `prune/2` will drop an event or
  session from `sessions`, or `nil` when `sessions` is empty.
  """
  @spec next_prune_at(sessions()) :: integer() | nil
  def next_prune_at(sessions) when map_size(sessions) == 0, do: nil

  def next_prune_at(sessions) do
    :maps.fold(
      fn _id, session, earliest ->
        session_expiry = session.at + @max_age_ms + @remember_ms + 1
        earliest = min_timestamp(earliest, session_expiry)

        case session.oldest_event_at do
          at when is_integer(at) ->
            min_timestamp(earliest, at + @max_age_ms + 1)

          nil when map_size(session.events) > 0 or map_size(session.child_events) > 0 ->
            0

          _ ->
            earliest
        end
      end,
      nil,
      sessions
    )
  end

  @doc "Replays unseen suffix events onto known facts without rewinding retained prefixes."
  @spec replay_events(sessions(), [map()], integer()) :: sessions()
  def replay_events(known, events, now) do
    events
    |> Enum.group_by(& &1["sessionId"])
    |> Enum.reduce(known, fn {id, events}, sessions ->
      case known[id] do
        nil -> Enum.reduce(events, sessions, &apply_event(&2, &1, now))
        session -> replay_session(sessions, session, events, now)
      end
    end)
  end

  defp replay_session(sessions, session, events, now) do
    # Only the last known transition anchors an unread suffix. An earlier
    # known event can belong to an incomplete prefix missing the real tail.
    frontier =
      Enum.find_index(events, fn event ->
        case session.events[event_key(event)] do
          {sequence, _at} -> sequence == session.sequence
          nil -> false
        end
      end)

    events
    |> Enum.with_index()
    |> Enum.reduce(sessions, fn {event, index}, sessions ->
      current = sessions[event["sessionId"]]
      unseen = not Map.has_key?(current.events, event_key(event))

      follows =
        if is_nil(frontier),
          do: event_at(event, now) > session.at,
          else: index > frontier

      recent = event_at(event, now) >= now - @max_age_ms
      if unseen and follows and recent, do: apply_event(sessions, event, now), else: sessions
    end)
  end

  defp event_key(%{"id" => id}) when is_binary(id) and id != "", do: {:id, id}

  defp event_key(event),
    do: {:content, :crypto.hash(:sha256, :erlang.term_to_binary(event, [:deterministic]))}

  defp remember_event(session, event, now) do
    sequence = session.sequence + 1
    at = event_at(event, now)
    events = Map.put(session.events, event_key(event), {sequence, at})

    if map_size(events) > @trim_events_at do
      events = trim_to_recent(events, @max_events)
      oldest = oldest_event_timestamp(events, session.child_events)
      %{session | events: events, sequence: sequence, oldest_event_at: oldest}
    else
      oldest =
        cond do
          is_integer(session.oldest_event_at) -> min(session.oldest_event_at, at)
          map_size(session.events) == 0 and map_size(session.child_events) == 0 -> at
          true -> nil
        end

      %{session | events: events, sequence: sequence, oldest_event_at: oldest}
    end
  end

  defp trim_to_recent(events, keep) do
    events
    |> Enum.sort_by(fn {_key, {seq, _at}} -> seq end, :desc)
    |> Enum.take(keep)
    |> Map.new()
  end

  defp oldest_event_timestamp(events, children) do
    oldest = Enum.reduce(children, nil, fn {_id, at}, acc -> min_timestamp(acc, at) end)
    Enum.reduce(events, oldest, fn {_key, {_seq, at}}, acc -> min_timestamp(acc, at) end)
  end

  defp transition(session, type, event, now) do
    if rejected_child_event?(session, type, event, now) do
      :ignore
    else
      do_transition(session, type, event, now)
    end
  end

  defp do_transition(session, "session_end", event, now) do
    touch(session, event, now,
      turn: :ended,
      cut_off:
        session.cut_off or session.turn == :open or session.bg + session.kids > 0 or
          just_stopped?(session, event_at(event, now)),
      stopped: nil,
      asked: nil,
      bg: 0,
      crons: 0,
      kids: 0,
      pending: false,
      call: nil,
      child_events: %{}
    )
  end

  # A first opening has no turn evidence; a known conversation reopens quietly.
  defp do_transition(session, "session_start", event, now) do
    touch(session, event, now,
      turn: if(session.turn == :unstarted, do: :unstarted, else: :closed),
      cut_off: false,
      asked: nil,
      bg: 0,
      kids: 0,
      pending: false,
      call: nil,
      child_events: %{}
    )
  end

  defp do_transition(%Session{turn: :ended}, _type, _event, _now), do: :ignore

  # No harness hook reports an interrupt; Shuttle.InterruptWatcher reads it from
  # the transcript and writes this line, possibly after later activity has
  # landed. An interrupt older than the session's last activity is stale.
  defp do_transition(session, "interrupted", event, now) do
    if event_at(event, now) >= session.at,
      do:
        touch(session, event, now,
          turn: :closed,
          human: true,
          asked: nil,
          bg: 0,
          kids: 0,
          pending: false,
          call: nil
        ),
      else: :ignore
  end

  # A message queued behind a prompt fires this hook with the prompt still up.
  defp do_transition(%{pending: true}, "user_prompt_submit", %{"machine" => true}, _now),
    do: :ignore

  # A machine's prompt inside a turn a human started leaves the turn theirs. A
  # message queued behind a running turn, or one stopped at a prompt, waits on
  # that turn's work, however long.
  defp do_transition(session, "user_prompt_submit", event, now) do
    touch(session, event, now,
      turn: :open,
      human: event["machine"] != true or (session.turn == :open and session.human),
      asked:
        session.asked ||
          if(session.turn != :open and not session.pending, do: event_at(event, now)),
      bg: 0,
      pending: false
    )
  end

  defp do_transition(session, "stop", event, now) do
    touch(session, event, now,
      turn: :closed,
      stopped: if(session.turn == :open, do: event_at(event, now)),
      human: human?(session),
      asked: nil,
      bg: count(event, "backgroundTasks"),
      crons: count(event, "sessionCrons"),
      pending: false,
      call: nil
    )
  end

  defp do_transition(
         %Session{turn: :unstarted} = session,
         "notification",
         %{"notificationKind" => "idle_prompt"} = event,
         now
       ) do
    touch(session, event, now, [])
  end

  # Notices that ask nothing of anyone.
  defp do_transition(_session, "notification", %{"notificationKind" => kind}, _now)
       when kind in ["push_notification", "auth_success"],
       do: :ignore

  defp do_transition(session, "notification", event, now) do
    pending =
      if Map.get(event, "notificationKind") == "idle_prompt", do: session.pending, else: true

    touch(session, event, now,
      turn: :closed,
      asked: if(pending, do: nil, else: session.asked),
      pending: pending
    )
  end

  defp do_transition(session, type, event, now) when type in ["pre_tool_use", "post_tool_use"] do
    session = child_started(session, type, event, now)
    keep_closed = session.turn == :closed and session.harness == "codex" and session.kids > 0

    touch(session, event, now,
      turn: if(keep_closed, do: :closed, else: :open),
      human: human?(session),
      asked: nil,
      pending: if(keep_closed, do: session.pending, else: false),
      call: if(type == "pre_tool_use", do: call(event), else: session.call)
    )
  end

  defp do_transition(session, "subagent_stop", event, now) do
    if session.harness == "codex" and codex_event?(event, session) and session.kids > 0 do
      session = remember_child_event(session, event, now)
      kids = session.kids - 1

      if kids == 0 and session.turn == :closed do
        %{session | kids: 0, at: max(session.at, event_at(event, now))}
      else
        %{session | kids: kids}
      end
    else
      :ignore
    end
  end

  defp do_transition(_session, _type, _event, _now), do: :ignore

  # Activity after a turn closed with work running, and no prompt between, is the
  # agent going on by itself when that work reported.
  defp human?(session),
    do: session.human and not (session.turn == :closed and session.bg > 0)

  @closing_ms 1_000

  defp just_stopped?(%{harness: "pi", turn: :closed, stopped: at}, ended) when is_integer(at),
    do: ended - at < @closing_ms

  defp just_stopped?(_session, _ended), do: false

  @max_call 200

  defp call(%{"tool" => tool} = event) when is_binary(tool) do
    detail =
      case event["toolInput"] do
        %{"command" => text} -> text
        %{"file_path" => text} -> text
        %{"path" => text} -> text
        %{"url" => text} -> text
        %{"questions" => [%{"question" => text} | _]} -> text
        _ -> nil
      end

    if is_binary(detail) and String.trim(detail) != "" do
      line = detail |> String.replace(~r/\s+/, " ") |> String.trim()
      short = String.slice(line, 0, @max_call)
      "#{tool}: #{short}#{if short != line, do: "…"}"
    else
      tool
    end
  end

  defp call(_event), do: nil

  defp touch(session, event, now, changes) do
    at = max(session.at, event_at(event, now))
    harness = Map.get(event, "harness", session.harness)
    struct(session, Keyword.merge([at: at, harness: harness], changes))
  end

  defp child_started(
         session,
         "post_tool_use",
         %{"harness" => "codex", "tool" => tool} = event,
         now
       )
       when tool in ["collaborationspawn_agent", "collaborationfollowup_task"] do
    case event["id"] do
      id when is_binary(id) and id != "" ->
        session
        |> remember_child_event(event, now)
        |> Map.update!(:kids, &(&1 + 1))

      _ ->
        Map.update!(session, :kids, &(&1 + 1))
    end
  end

  defp child_started(session, _type, _event, _now), do: session

  defp rejected_child_event?(session, type, event, now) do
    if identified_child_event?(type, event) do
      id = event["id"]
      event_at(event, now) < now - @max_age_ms or Map.has_key?(session.child_events, id)
    else
      false
    end
  end

  defp identified_child_event?("post_tool_use", %{
         "harness" => "codex",
         "tool" => tool,
         "id" => id
       })
       when tool in ["collaborationspawn_agent", "collaborationfollowup_task"] and is_binary(id) and
              id != "",
       do: true

  defp identified_child_event?("subagent_stop", %{"harness" => "codex", "id" => id})
       when is_binary(id) and id != "",
       do: true

  defp identified_child_event?(_type, _event), do: false

  defp remember_child_event(session, event, now) do
    case event["id"] do
      id when is_binary(id) and id != "" ->
        cutoff = now - @max_age_ms
        events = Map.put(session.child_events, id, event_at(event, now))
        %{session | child_events: Map.reject(events, fn {_id, at} -> at < cutoff end)}

      _ ->
        session
    end
  end

  defp trim_events(%{events: events, child_events: children}, _cutoff)
       when map_size(events) == 0 and map_size(children) == 0, do: :unchanged

  defp trim_events(%{oldest_event_at: at}, cutoff)
       when is_integer(at) and at >= cutoff, do: :unchanged

  defp trim_events(session, cutoff) do
    children = Map.reject(session.child_events, fn {_id, at} -> at < cutoff end)
    events = Map.reject(session.events, fn {_key, {_sequence, at}} -> at < cutoff end)
    oldest = Enum.reduce(children, nil, fn {_id, at}, oldest -> min_timestamp(oldest, at) end)

    oldest =
      Enum.reduce(events, oldest, fn {_key, {_seq, at}}, oldest -> min_timestamp(oldest, at) end)

    {:changed, %{session | child_events: children, events: events, oldest_event_at: oldest}}
  end

  defp min_timestamp(nil, at), do: at
  defp min_timestamp(oldest, at), do: min(oldest, at)

  defp codex_event?(%{"harness" => "codex"}, _session), do: true
  defp codex_event?(_event, _session), do: false

  defp count(event, field) do
    case event[field] do
      count when is_integer(count) and count > 0 -> count
      _ -> 0
    end
  end

  defp event_at(%{"timestamp" => at}, _now) when is_integer(at), do: at
  defp event_at(_event, now), do: now
end
