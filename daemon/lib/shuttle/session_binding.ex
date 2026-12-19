defmodule Shuttle.SessionBinding do
  @moduledoc """
  Receiver succession, for harnesses whose receivers carry one conversation each, inferred from explicit session starts, never from panes.
  A known UUID anchors a worker to its receiver process lifetime.
  A newer explicit session start, or the first newer hook from a receiver never
  seen before, can resume a lineage member in a new receiver and retire its
  predecessor; hooks from known receivers cannot transfer ownership or switch
  the current session. Missing receiver metadata preserves direct UUID joins.
  Evidence survives session ends and is retained for 48 hours of activity.

  Each session start also records its tmux session (when present), normalized
  harness, and receiver pid/birth so a worker name reused across a handoff can
  tell its successor from its predecessor (`started_in/3`) and reconcile a
  worker's launch by terminal or descendant pid (`latest_launch/3`).
  """

  @max_age_ms 48 * 60 * 60 * 1000

  def new, do: %{members: %{}, processes: %{}, launches: %{}}

  defp valid_id?(id), do: is_binary(id) and id not in ["", "unknown"]

  def apply_event(state, event, now) do
    state |> note_launch(event, now) |> apply_receiver_event(event, now)
  end

  defp apply_receiver_event(state, event, now) do
    id = event["sessionId"]
    pid = event["receiverPid"]
    birth = event["receiverBirth"]
    harness = Shuttle.Harness.normalize(event["harness"] || "")
    at = event["timestamp"]

    # A harness whose receivers carry one conversation each succeeds by
    # receiver; the others join their events by UUID alone.
    if valid_id?(id) and is_integer(pid) and pid > 0 and is_binary(birth) and birth != "" and
         Shuttle.Harness.call(harness, :receiver_succession?, [], false) and
         is_integer(at) and at >= now - @max_age_ms do
      key = {harness, pid, birth}
      owner = Map.get(state.members, id)
      process = Map.get(state.processes, key)

      start_key = event["id"] || {id, at}

      next =
        cond do
          event["type"] == "session_start" and process != nil and start_key in process.starts ->
            state

          process != nil and Map.get(process, :retired, false) ->
            state

          owner != nil and owner != key ->
            previous = Map.fetch!(state.processes, owner)

            # A session start resumes the lineage in a new receiver. So does
            # the first evidence from a receiver never seen before: a retired
            # predecessor stays a known key while its evidence is retained, so
            # an unseen one cannot be its straggler.
            if (event["type"] == "session_start" or process == nil) and at > previous.at do
              state = %{
                state
                | processes: Map.put(state.processes, owner, Map.put(previous, :retired, true)),
                  members: Enum.reduce(previous.members, state.members, &Map.put(&2, &1, key))
              }

              members =
                MapSet.union(
                  previous.members,
                  if(process, do: process.members, else: MapSet.new())
                )

              put(state, key, id, at, members)
            else
              state
            end

          process == nil ->
            put(state, key, id, at, MapSet.new([id]))

          at < process.at ->
            state

          event["type"] == "session_start" ->
            put(state, key, id, at, MapSet.put(process.members, id))

          owner == key ->
            put(state, key, process.current, at, process.members)

          true ->
            state
        end

      if event["type"] == "session_start" and next != state do
        update_in(next, [:processes, key, :starts], &Enum.take([start_key | &1], 256))
      else
        next
      end
    else
      state
    end
  end

  @doc """
  Whether receiver-bearing evidence belongs to the current session lifetime. A
  receiver is unknown for an event past the retention window, which is then
  accepted as what its session last reported.
  """
  def accept_event?(state, event, now) do
    pid = event["receiverPid"]
    birth = event["receiverBirth"]
    harness = Shuttle.Harness.normalize(event["harness"] || "")

    if is_integer(pid) and pid > 0 and is_binary(birth) and birth != "" and
         Shuttle.Harness.call(harness, :receiver_succession?, [], false) do
      key = {harness, pid, birth}

      case Map.get(state.processes, key) do
        %{current: id, retired: false} ->
          id == event["sessionId"] and Map.get(state.members, id) == key

        nil ->
          at = event["timestamp"]
          is_integer(at) and at < now - @max_age_ms

        _ ->
          false
      end
    else
      true
    end
  end

  def current(state, anchor) do
    if valid_id?(anchor) do
      with key when not is_nil(key) <- Map.get(state.members, anchor),
           %{current: current} <- Map.get(state.processes, key) do
        current
      else
        _ -> anchor
      end
    end
  end

  @doc """
  When `id` last started inside tmux session `tmux`, in epoch ms, or nil
  when the retained evidence shows no such start.
  """
  def started_in(state, id, tmux) when is_binary(tmux) and tmux != "" do
    case Map.get(Map.get(state, :launches, %{}), id) do
      %{tmux: ^tmux, at: at} -> at
      _ -> nil
    end
  end

  def started_in(_state, _id, _tmux), do: nil

  @doc """
  The earliest non-retired session id that started at or after `since_ms`
  matching this worker's terminal (`:session` or `:uid`) or, when the launch
  has no tmux session, live descendant `:pids`, optionally filtered by
  normalized `:harness` and excluding ids in `:exclude`. Follows receiver
  succession to the session's current id.
  """
  def latest_launch(state, since_ms, opts \\ []) when is_integer(since_ms) do
    state |> matching_launches(since_ms, opts) |> List.first()
  end

  @doc """
  Non-retired session ids that started at or after `since_ms` matching this
  worker's terminal (`:session` or `:uid`) or, when the launch has no tmux
  session, live descendant `:pids`, optionally filtered by normalized
  `:harness` and excluding ids in `:exclude`. Ordered earliest first, each
  resolved through receiver succession.
  """
  def matching_launches(state, since_ms, opts \\ []) when is_integer(since_ms) do
    session = Keyword.get(opts, :session)
    uid = Keyword.get(opts, :uid)
    harness = Keyword.get(opts, :harness)
    pids = Keyword.get(opts, :pids)
    exclude = Keyword.get(opts, :exclude)

    state
    |> Map.get(:launches, %{})
    |> Enum.filter(fn {id, launch} ->
      launch.at >= since_ms and
        not retired_launch?(state, launch) and
        not excluded_launch?(state, exclude, id) and
        harness_matches?(Map.get(launch, :harness), harness) and
        launch_matches?(launch, session, uid, pids)
    end)
    |> Enum.sort_by(fn {_id, launch} -> launch.at end)
    |> Enum.map(fn {id, _launch} -> current(state, id) end)
    |> Enum.uniq()
  end

  @doc """
  Whether any retained non-retired session start at or after `since_ms` has no
  tmux session and carries a receiver pid (optionally filtered by `:harness`
  and `:exclude`).
  """
  def has_pid_launch_since?(state, since_ms, opts \\ []) when is_integer(since_ms) do
    harness = Keyword.get(opts, :harness)
    exclude = Keyword.get(opts, :exclude)

    state
    |> Map.get(:launches, %{})
    |> Enum.any?(fn {id, launch} ->
      launch.at >= since_ms and
        is_nil(Map.get(launch, :tmux)) and
        is_integer(Map.get(launch, :pid)) and
        not retired_launch?(state, launch) and
        not excluded_launch?(state, exclude, id) and
        harness_matches?(Map.get(launch, :harness), harness)
    end)
  end

  def prune(state, now) do
    processes = Map.reject(state.processes, fn {_key, p} -> p.at < now - @max_age_ms end)

    launches =
      Map.reject(Map.get(state, :launches, %{}), fn {_id, l} -> l.at < now - @max_age_ms end)

    processes |> rebuild() |> Map.put(:launches, launches)
  end

  defp note_launch(state, event, now) do
    id = event["sessionId"]
    at = event["timestamp"]
    launches = Map.get(state, :launches, %{})

    if event["type"] == "session_start" and valid_id?(id) and
         is_integer(at) and at >= now - @max_age_ms and
         not match?(%{at: seen} when seen > at, Map.get(launches, id)) do
      tmux =
        case event["tmuxSession"] do
          value when is_binary(value) and value != "" -> value
          _ -> nil
        end

      harness =
        case event["harness"] do
          value when is_binary(value) and value != "" -> Shuttle.Harness.normalize(value)
          _ -> nil
        end

      pid =
        case event["receiverPid"] do
          value when is_integer(value) and value > 0 -> value
          _ -> nil
        end

      birth =
        case event["receiverBirth"] do
          value when is_binary(value) and value != "" -> value
          _ -> nil
        end

      entry = %{at: at, tmux: tmux, harness: harness, pid: pid, birth: birth}
      Map.put(state, :launches, Map.put(launches, id, entry))
    else
      Map.put(state, :launches, launches)
    end
  end

  defp retired_launch?(state, %{harness: harness, pid: pid, birth: birth})
       when is_binary(harness) and is_integer(pid) and is_binary(birth) do
    match?(%{retired: true}, Map.get(state.processes, {harness, pid, birth}))
  end

  defp retired_launch?(_state, _launch), do: false

  defp excluded_launch?(state, %MapSet{} = exclude, id) do
    MapSet.member?(exclude, id) or MapSet.member?(exclude, current(state, id))
  end

  defp excluded_launch?(_state, _exclude, _id), do: false

  defp harness_matches?(_launch_harness, nil), do: true
  defp harness_matches?(_launch_harness, ""), do: true
  defp harness_matches?(nil, _expected), do: true

  defp harness_matches?(launch_harness, expected),
    do: launch_harness == Shuttle.Harness.normalize(expected)

  defp launch_matches?(launch, session, uid, pids) do
    terminal_matches?(Map.get(launch, :tmux), session, uid) or
      (is_nil(Map.get(launch, :tmux)) and pid_matches?(Map.get(launch, :pid), pids))
  end

  defp terminal_matches?(tmux, session, uid) when is_binary(tmux) and tmux != "" do
    (is_binary(session) and session != "" and tmux == session) or
      (is_binary(uid) and uid != "" and Shuttle.ULID.from_tmux(tmux) == uid)
  end

  defp terminal_matches?(_tmux, _session, _uid), do: false

  defp pid_matches?(pid, %MapSet{} = pids) when is_integer(pid), do: MapSet.member?(pids, pid)
  defp pid_matches?(_pid, _pids), do: false

  defp put(state, key, id, at, members) do
    %{
      state
      | members: Enum.reduce(members, state.members, &Map.put_new(&2, &1, key)),
        processes:
          Map.put(state.processes, key, %{
            current: id,
            at: at,
            members: members,
            retired: false,
            starts: get_in(state, [:processes, key, :starts]) || []
          })
    }
  end

  defp rebuild(processes) do
    members =
      Enum.reduce(processes, %{}, fn {key, p}, members ->
        if Map.get(p, :retired, false),
          do: members,
          else: Enum.reduce(p.members, members, &Map.put_new(&2, &1, key))
      end)

    %{members: members, processes: processes}
  end
end
