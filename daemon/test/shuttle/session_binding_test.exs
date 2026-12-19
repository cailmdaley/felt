defmodule Shuttle.SessionBindingTest do
  use ExUnit.Case, async: true
  alias Shuttle.{SessionBinding, EventStream, Poller.Snapshot}
  @now 1_800_000_000_000

  defp event(id, type, at, pid \\ 1, birth \\ "birth") do
    %{
      "sessionId" => id,
      "type" => type,
      "timestamp" => at,
      "receiverPid" => pid,
      "receiverBirth" => birth,
      "harness" => "claude-code",
      "tmuxSession" => "same-pane-shuttle"
    }
  end

  defp codex_event(id, type, at, pid, birth \\ "codex-server") do
    event(id, type, at, pid, birth) |> Map.put("harness", "codex")
  end

  defp fold(events),
    do: Enum.reduce(events, SessionBinding.new(), &SessionBinding.apply_event(&2, &1, @now))

  test "a session start records the tmux session it started in, only from starts and kept by prune" do
    state =
      fold([
        event("predecessor", "session_start", @now - 10),
        event("successor", "session_start", @now, 2),
        event("successor", "pre_tool_use", @now + 1, 2) |> Map.put("tmuxSession", "elsewhere"),
        event("hooks-only", "pre_tool_use", @now + 2, 3)
      ])

    assert SessionBinding.started_in(state, "predecessor", "same-pane-shuttle") == @now - 10
    assert SessionBinding.started_in(state, "successor", "same-pane-shuttle") == @now
    assert SessionBinding.started_in(state, "successor", "elsewhere") == nil
    assert SessionBinding.started_in(state, "hooks-only", "same-pane-shuttle") == nil

    pruned = SessionBinding.prune(state, @now + 48 * 60 * 60 * 1000 - 5)
    assert SessionBinding.started_in(pruned, "successor", "same-pane-shuttle") == @now
    assert SessionBinding.started_in(pruned, "predecessor", "same-pane-shuttle") == nil
  end

  test "known UUID anchors succession; panes and ordinary hooks do not" do
    state =
      fold([
        event("anchor", "pre_tool_use", @now),
        event("nested", "session_start", @now + 1, 2),
        event("rogue", "stop", @now + 2),
        event("next", "session_start", @now + 3),
        event("anchor", "session_end", @now + 4),
        event("rogue", "notification", @now + 5, 2)
      ])

    assert SessionBinding.current(state, "anchor") == "next"
    assert SessionBinding.current(state, "next") == "next"
    assert SessionBinding.current(state, "nested") == "nested"
    assert SessionBinding.current(state, "unseen") == "unseen"
    assert SessionBinding.current(state, "unknown") == nil
    assert SessionBinding.current(state, nil) == nil
  end

  test "Codex thread UUIDs never share a receiver lineage" do
    # A shared App Server can emit lifecycle events for several distinct
    # threads from one PID. That process identity cannot merge their UUIDs.
    events = [
      codex_event("root-thread", "session_start", @now, 41),
      codex_event("barcelona-thread", "session_start", @now + 1, 41),
      codex_event("root-thread", "session_end", @now + 2, 41),
      codex_event("root-thread", "session_start", @now + 3, 52, "native-resume"),
      codex_event("barcelona-thread", "session_start", @now + 4, 53, "native-resume")
    ]

    {state, accepted} =
      Enum.reduce(events, {SessionBinding.new(), []}, fn event, {state, accepted} ->
        state = SessionBinding.apply_event(state, event, @now)
        {state, [SessionBinding.accept_event?(state, event, @now) | accepted]}
      end)

    assert Enum.reverse(accepted) == List.duplicate(true, length(events))
    assert SessionBinding.current(state, "root-thread") == "root-thread"
    assert SessionBinding.current(state, "barcelona-thread") == "barcelona-thread"
  end

  test "resume transfers current UUID to a new lifetime and retires the predecessor" do
    state =
      fold([
        event("old", "session_start", @now),
        event("new", "session_start", @now + 1),
        event("new", "session_end", @now + 2),
        event("old", "session_start", @now + 3, 1, "new-birth"),
        event("newest", "session_start", @now + 4, 1, "new-birth"),
        event("stale", "session_start", @now + 5),
        event("new", "session_end", @now + 6)
      ])

    assert SessionBinding.current(state, "old") == "newest"
    assert SessionBinding.current(state, "new") == "newest"
    merged = SessionBinding.apply_event(state, event("old", "session_start", @now), @now)
    assert SessionBinding.current(merged, "old") == "newest"
  end

  test "loading an existing transcript unions receiver lineages across pruning" do
    state =
      fold([
        event("a", "session_start", @now),
        event("b", "session_start", @now + 1, 2),
        event("a", "session_start", @now + 2, 2)
      ])

    assert SessionBinding.current(state, "b") == "a"

    state =
      SessionBinding.prune(state, @now + 3)
      |> SessionBinding.apply_event(event("next", "session_start", @now + 4, 2), @now + 4)

    assert SessionBinding.current(state, "a") == "next"
    assert SessionBinding.current(state, "b") == "next"
  end

  test "an unseen receiver's first hook takes over; a retired one's stays rejected" do
    # A hook that names a transient process instead of the harness reports a
    # fresh receiver on every event; the harness's own pid then arrives
    # without a session start.
    events = [
      event("s", "session_start", @now, 10),
      event("s", "user_prompt_submit", @now + 1, 11),
      event("s", "stop", @now + 2, 12),
      event("s", "notification", @now + 3, 13),
      event("s", "pre_tool_use", @now + 4, 99),
      event("s", "post_tool_use", @now + 5, 99)
    ]

    {state, accepted} =
      Enum.reduce(events, {SessionBinding.new(), []}, fn event, {state, accepted} ->
        state = SessionBinding.apply_event(state, event, @now)
        {state, [SessionBinding.accept_event?(state, event, @now) | accepted]}
      end)

    assert Enum.reverse(accepted) == List.duplicate(true, 6)
    assert SessionBinding.current(state, "s") == "s"

    refute SessionBinding.accept_event?(
             SessionBinding.apply_event(state, event("s", "stop", @now + 6, 12), @now),
             event("s", "stop", @now + 6, 12),
             @now
           )

    older = SessionBinding.apply_event(state, event("s", "stop", @now + 5, 7), @now)
    refute SessionBinding.accept_event?(older, event("s", "stop", @now + 5, 7), @now)
  end

  test "old stream joins directly and first receiver hook seeds succession" do
    state = fold([Map.drop(event("old", "stop", @now), ["receiverPid", "receiverBirth"])])
    assert SessionBinding.current(state, "old") == "old"

    state =
      state
      |> SessionBinding.apply_event(event("old", "stop", @now + 1), @now)
      |> SessionBinding.apply_event(event("new", "session_start", @now + 2), @now)

    assert SessionBinding.current(state, "old") == "new"
    assert SessionBinding.prune(state, @now + 49 * 60 * 60 * 1000) == SessionBinding.new()
  end

  @tag :tmp_dir
  test "stream rotates and reseeds identity without rolling succession back", %{tmp_dir: dir} do
    path = Path.join(dir, "events.jsonl")
    File.write!(path, Jason.encode!(event("old", "stop", @now)) <> "\n")
    name = :binding_rotation_stream

    start_supervised!(
      {EventStream,
       name: name, events_file: path, clock: fn -> @now end, poll_interval_ms: 60_000}
    )

    File.rename!(path, path <> ".1")
    File.write!(path, Jason.encode!(event("new", "session_start", @now + 1)) <> "\n")
    EventStream.sent_events(name)
    assert SessionBinding.current(EventStream.session_bindings(name), "old") == "new"
    File.write!(path, "\n")
    EventStream.sent_events(name)
    assert SessionBinding.current(EventStream.session_bindings(name), "old") == "new"
  end

  @tag :tmp_dir
  test "partial reseed preserves equal-ms succession and accepts a new receiver", %{tmp_dir: dir} do
    path = Path.join(dir, "events.jsonl")
    old = Map.put(event("old", "session_start", @now), "id", "start-old")
    new = Map.put(event("new", "session_start", @now), "id", "start-new")
    File.write!(path, Jason.encode!(old) <> "\n" <> Jason.encode!(new) <> "\n")
    name = :binding_partial_stream

    start_supervised!(
      {EventStream,
       name: name, events_file: path, clock: fn -> @now + 10 end, poll_interval_ms: 60_000}
    )

    File.write!(path, Jason.encode!(old) <> "\n")
    EventStream.sent_events(name)
    assert SessionBinding.current(EventStream.session_bindings(name), "old") == "new"
    File.write!(path, Jason.encode!(event("old", "session_end", @now + 1)) <> "\n")
    EventStream.sent_events(name)
    assert SessionBinding.current(EventStream.session_bindings(name), "old") == "new"

    File.write!(
      path <> ".replacement",
      Jason.encode!(event("old", "session_start", @now + 2, 2)) <>
        "\n" <>
        Jason.encode!(event("newest", "session_start", @now + 3, 2)) <> "\n"
    )

    File.rename!(path <> ".replacement", path)
    EventStream.sent_events(name)
    assert SessionBinding.current(EventStream.session_bindings(name), "old") == "newest"
    assert SessionBinding.current(EventStream.session_bindings(name), "new") == "newest"
  end

  @tag :tmp_dir
  test "retired receiver's late end cannot end a resumed session", %{tmp_dir: dir} do
    path = Path.join(dir, "events.jsonl")

    events = [
      event("sid", "session_start", @now),
      event("sid", "session_start", @now + 1, 2),
      event("sid", "session_end", @now + 2),
      event("sid", "pre_tool_use", @now + 3, 2)
    ]

    File.write!(path, Enum.map_join(events, "", &(Jason.encode!(&1) <> "\n")))
    name = :binding_retired_stream

    start_supervised!(
      {EventStream,
       name: name, events_file: path, clock: fn -> @now + 3 end, poll_interval_ms: 60_000}
    )

    assert EventStream.session_activity(name)["sid"].phase == "working"
    File.rename!(path, path <> ".1")
    File.write!(path, Jason.encode!(event("sid", "session_end", @now + 4)) <> "\n")
    EventStream.sent_events(name)
    assert EventStream.session_activity(name)["sid"].phase == "working"
  end

  test "a successor session's runtime carries none of its predecessor's activity" do
    now = DateTime.from_unix!(@now, :millisecond)

    meta = %{
      session: "pane",
      agent_id: "test",
      started_at: now,
      last_activity_at: now,
      session_uuid: "old"
    }

    quiet_at = System.system_time(:millisecond) - 30 * 60_000

    activity = %{
      "old" => %{last_event_at: quiet_at, phase: "working", since: quiet_at - 1},
      "new" => %{
        last_event_at: System.system_time(:millisecond),
        phase: "working",
        since: @now + 5
      }
    }

    binding = fold([event("old", "session_start", @now), event("new", "session_start", @now + 1)])
    index = Snapshot.runtime_index(%{"fiber" => meta}, activity)
    assert index["fiber"].quiet_since == quiet_at

    entry = %{fiber: %{"id" => "fiber", "shuttle" => %{"runtime" => %{"session_uuid" => "old"}}}}
    runtime = Snapshot.put_runtime(entry, index, activity, binding).runtime

    assert %{session_uuid: "new", phase: "working", phase_since: since} = runtime
    assert since == @now + 5
    refute Map.has_key?(runtime, :quiet_since)
  end

  test "snapshot joins cache UUID, not tmux or missing worker metadata UUID" do
    now = DateTime.from_unix!(@now, :millisecond)

    meta = %{
      session: "same-pane-shuttle",
      agent_id: "test",
      started_at: now,
      last_activity_at: now
    }

    activity = %{
      "old" => %{last_event_at: @now, phase: "working", since: @now},
      "new" => %{last_event_at: @now + 3, phase: "waiting", since: @now + 2},
      "same-pane-shuttle" => %{last_event_at: @now + 9, phase: "attention", since: @now + 9}
    }

    binding = fold([event("old", "session_start", @now), event("new", "session_start", @now + 1)])
    index = Snapshot.runtime_index(%{"fiber" => meta}, activity)
    entry = %{fiber: %{"id" => "fiber", "shuttle" => %{"runtime" => %{"session_uuid" => "old"}}}}

    assert %{runtime: %{phase: "waiting", session_uuid: "new", phase_since: at}} =
             Snapshot.put_runtime(entry, index, activity, binding)

    assert at == @now + 2
    unknown = %{fiber: %{"id" => "fiber"}}
    refute Map.has_key?(Snapshot.put_runtime(unknown, index, activity, binding).runtime, :phase)
  end

  test "latest_launch reconciles by terminal, uid across leaf rename, and descendant pid without tmux" do
    uid = "01M91HB1D4R2P9CZ6C8FQA294G"
    old_session = "superfan-#{uid}-shuttle"
    renamed_session = "transcript-search-superfan-#{uid}-shuttle"

    state =
      fold([
        event("before-dispatch", "session_start", @now - 10, 10)
        |> Map.put("tmuxSession", old_session),
        event("tmux-new", "session_start", @now + 5, 20)
        |> Map.put("tmuxSession", old_session),
        event("rex-new", "session_start", @now + 10, 28_902)
        |> Map.put("tmuxSession", ""),
        event("rex-succeeded", "session_start", @now + 15, 28_902)
        |> Map.put("tmuxSession", ""),
        event("other-worker", "session_start", @now + 20, 99_999)
        |> Map.put("tmuxSession", ""),
        codex_event("codex-new", "session_start", @now + 25, 30_000)
        |> Map.put("tmuxSession", "")
      ])

    # Pre-dispatch starts never match.
    assert SessionBinding.latest_launch(state, @now, session: old_session, harness: "claude") ==
             "tmux-new"

    # A renamed fiber matches by intrinsic uid even when the leaf changed.
    assert SessionBinding.latest_launch(state, @now,
             session: renamed_session,
             uid: uid,
             harness: "claude"
           ) == "tmux-new"

    # Empty tmuxSession (Rex) matches by descendant receiver pid and follows succession.
    assert SessionBinding.latest_launch(state, @now,
             pids: MapSet.new([100, 28_902]),
             harness: "claude"
           ) == "rex-succeeded"

    # Harness filter keeps Codex starts out of a Claude worker's reconciliation.
    assert SessionBinding.latest_launch(state, @now,
             pids: MapSet.new([30_000]),
             harness: "claude"
           ) == nil

    assert SessionBinding.latest_launch(state, @now,
             pids: MapSet.new([30_000]),
             harness: "codex"
           ) == "codex-new"

    assert SessionBinding.started_in(state, "rex-new", "") == nil
  end

  test "latest_launch picks earliest launch followed through /clear and ignores later child CLIs" do
    session = "worker-01M91HB1D4R2P9CZ6C8FQA294G-shuttle"

    state =
      fold([
        # Worker's own initial session and its /clear successor on receiver 20.
        event("worker-1", "session_start", @now + 5, 20)
        |> Map.put("tmuxSession", session),
        event("worker-2", "session_start", @now + 15, 20)
        |> Map.put("tmuxSession", session),
        # Ephemeral child CLI spawned later in the same tmux session on a different receiver.
        event("child-cli", "session_start", @now + 20, 21)
        |> Map.put("tmuxSession", session),
        # Rex worker's own initial session and /clear on receiver 30, plus a later child CLI on 31.
        event("rex-worker-1", "session_start", @now + 10, 30)
        |> Map.put("tmuxSession", ""),
        event("rex-worker-2", "session_start", @now + 25, 30)
        |> Map.put("tmuxSession", ""),
        event("rex-child", "session_start", @now + 30, 31)
        |> Map.put("tmuxSession", "")
      ])

    assert SessionBinding.latest_launch(state, @now, session: session, harness: "claude") ==
             "worker-2"

    assert SessionBinding.latest_launch(state, @now,
             pids: MapSet.new([30, 31]),
             harness: "claude"
           ) == "rex-worker-2"
  end

  test "PID fallback ignores other-worker tmux launches, excluded sessions, and retired receivers" do
    state =
      fold([
        # A launch with another worker's tmuxSession must not match PID fallback.
        event("other-tmux", "session_start", @now + 5, 500)
        |> Map.put("tmuxSession", "other-worker-01AAA-shuttle"),
        # A session whose receiver (pid 600, birth r600) is later retired by receiver 601.
        event("retired-sid", "session_start", @now + 10, 600)
        |> Map.put("tmuxSession", ""),
        event("retired-sid", "session_start", @now + 15, 601)
        |> Map.put("tmuxSession", ""),
        # Another worker's active session (to be excluded).
        event("owned-by-other", "session_start", @now + 20, 700)
        |> Map.put("tmuxSession", "")
      ])

    assert SessionBinding.latest_launch(state, @now,
             pids: MapSet.new([500]),
             harness: "claude"
           ) == nil

    refute SessionBinding.has_pid_launch_since?(state, @now,
             harness: "claude",
             exclude: MapSet.new(["retired-sid", "owned-by-other"])
           )

    # Receiver 600 is retired; matching only pid 600 must not match the retired launch.
    assert SessionBinding.latest_launch(state, @now,
             pids: MapSet.new([600]),
             harness: "claude"
           ) == nil

    # Excluded session ids are rejected.
    assert SessionBinding.latest_launch(state, @now,
             pids: MapSet.new([700]),
             harness: "claude",
             exclude: MapSet.new(["owned-by-other"])
           ) == nil
  end
end
