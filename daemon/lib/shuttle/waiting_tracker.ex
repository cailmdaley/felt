defmodule Shuttle.WaitingTracker do
  @moduledoc """
  A pure per-harness-session state machine over the host's hook-event stream.

  Sessions are keyed by nonempty `sessionId`, independently of tmux naming.
  Each record tracks turn state, outstanding Claude background work, Codex
  children, a pending human request, its last activity time, and its harness.
  `phases/2` derives attention, working, or waiting, with the instant the
  session entered that phase: the time of the event that changed it, which
  events inside the phase leave alone, and, in attention, the turn's latest
  tool call, which is what its prompt is about. An `interrupted` line,
  which the daemon writes from a transcript, closes the turn. Outstanding background
  work or children keep a session working for as long as the tracker holds it,
  since each harness reports their completion with a new event.

  Event timestamps are activity timestamps, not an ordering authority. Events
  fold in stream order, while `at` never moves backward when timestamps arrive
  out of order. Event identities and their ingestion order distinguish a
  retained prefix from unread suffixes during replay, within a 48-hour window.
  """

  @max_age_ms 48 * 60 * 60 * 1_000
  @unknown_session "unknown"

  @doc "How long a session's activity is kept without a new event (ms)."
  def max_age_ms, do: @max_age_ms

  defmodule Session do
    @moduledoc false
    defstruct turn: :unstarted,
              cut_off: false,
              bg: 0,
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
  that phase, at `now`. A session whose turn stopped for attention at a tool
  call also carries that `call`, on one line: the tool and its command, path or
  question.
  """
  @spec phases(sessions(), integer()) ::
          %{
            optional(String.t()) => %{
              required(:last_event_at) => integer(),
              required(:phase) => String.t(),
              required(:since) => integer(),
              optional(:call) => String.t()
            }
          }
  def phases(sessions, _now) do
    sessions
    |> Map.new(fn {id, session} ->
      activity = %{last_event_at: session.at, phase: phase(session), since: session.since}

      if activity.phase == "attention" and session.call,
        do: {id, Map.put(activity, :call, session.call)},
        else: {id, activity}
    end)
    |> Map.reject(fn {_id, activity} -> is_nil(activity.phase) end)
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

  @doc """
  True when the session's process ended inside an open turn. A closed terminal
  still fires the harness's session-end hook, so this keeps the evidence that
  `session_end` would otherwise erase until the conversation next opens.
  """
  @spec cut_off?(sessions(), String.t()) :: boolean()
  def cut_off?(sessions, id), do: match?(%{^id => %Session{cut_off: true}}, sessions)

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

  @doc "Removes sessions whose last activity is older than 48 hours at `now`."
  @spec prune(sessions(), integer()) :: sessions()
  def prune(sessions, now) do
    cutoff = now - @max_age_ms

    :maps.fold(
      fn id, session, acc ->
        if session.at < cutoff do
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

    oldest =
      cond do
        is_integer(session.oldest_event_at) -> min(session.oldest_event_at, at)
        map_size(session.events) == 0 and map_size(session.child_events) == 0 -> at
        true -> nil
      end

    %{session | events: events, sequence: sequence, oldest_event_at: oldest}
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
      cut_off: session.cut_off or session.turn == :open,
      bg: 0,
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
      do: touch(session, event, now, turn: :closed, bg: 0, kids: 0, pending: false, call: nil),
      else: :ignore
  end

  # A message queued behind a prompt fires this hook with the prompt still up.
  defp do_transition(%{pending: true}, "user_prompt_submit", %{"machine" => true}, _now),
    do: :ignore

  defp do_transition(session, "user_prompt_submit", event, now) do
    touch(session, event, now, turn: :open, bg: 0, pending: false)
  end

  defp do_transition(session, "stop", event, now) do
    touch(session, event, now,
      turn: :closed,
      bg: background_tasks(event),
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

    touch(session, event, now, turn: :closed, pending: pending)
  end

  defp do_transition(session, type, event, now) when type in ["pre_tool_use", "post_tool_use"] do
    session = child_started(session, type, event, now)
    keep_closed = session.turn == :closed and session.harness == "codex" and session.kids > 0

    touch(session, event, now,
      turn: if(keep_closed, do: :closed, else: :open),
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

  defp background_tasks(%{"backgroundTasks" => count}) when is_integer(count) and count > 0,
    do: count

  defp background_tasks(_event), do: 0

  defp event_at(%{"timestamp" => at}, _now) when is_integer(at), do: at
  defp event_at(_event, now), do: now
end
