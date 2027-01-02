defmodule Shuttle.EventStreamTest do
  @moduledoc """
  `Shuttle.EventStream`: seeds its projections from `events.jsonl.1` and
  `events.jsonl`, follows appends, answers only for its own path, rebuilds on
  a shrink in place or unaccountable replacement, and continues across a real
  rename-rotation across its held projections.

  The poll interval is set far out, so every catch-up here is the one a read
  performs; nothing depends on timing.
  """
  use ExUnit.Case, async: true

  alias Shuttle.EventStream
  alias Shuttle.Test.EventFiles

  @t0 1_770_000_000_000
  @m 60_000
  @tmux "alpha-01KTS261GJMMRDRHS2QDMEFV3K-shuttle"
  @cwd "/repo/a"

  setup do
    dir = Path.join(System.tmp_dir!(), "event_stream_#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf(dir) end)
    {:ok, path: Path.join(dir, "events.jsonl")}
  end

  defp ev(type, minute, extra \\ %{}) do
    %{
      "type" => type,
      "timestamp" => @t0 + minute * @m,
      "tmuxSession" => @tmux,
      "cwd" => @cwd,
      "sessionId" => "s1"
    }
    |> Map.merge(extra)
    |> Jason.encode!()
  end

  defp append(path, lines), do: File.write!(path, Enum.map(lines, &(&1 <> "\n")), [:append])

  defp start(path) do
    name = :"event_stream_#{System.unique_integer([:positive])}"
    start_supervised!({EventStream, events_file: path, poll_interval_ms: 3_600_000, name: name})
    name
  end

  defp all(name), do: EventStream.sent_events(name)

  test "restart after two rotations leaves an idle-only suffix uncertain", %{path: path} do
    append(path, [ev("stop", 0, %{"backgroundTasks" => 1})])
    name = :event_stream_rotation_uncertain

    pid =
      start_supervised!(
        {EventStream,
         events_file: path, name: name, clock: fn -> @t0 end, poll_interval_ms: 3_600_000}
      )

    assert EventStream.session_activity(name)["s1"].phase == "working"
    File.rename!(path, path <> ".1")
    append(path, [ev("user_prompt_submit", 1, %{"sessionId" => "other"})])
    all(name)
    File.rename!(path, path <> ".1")
    append(path, [ev("notification", 2, %{"notificationKind" => "idle_prompt"})])
    all(name)
    assert EventStream.session_activity(name)["s1"].phase == "working"
    GenServer.stop(pid)
    restarted = :event_stream_rotation_restarted

    start_supervised!(
      {EventStream,
       events_file: path, name: restarted, clock: fn -> @t0 end, poll_interval_ms: 3_600_000},
      id: :restarted
    )

    refute Map.has_key?(EventStream.session_activity(restarted), "s1")
    append(path, [ev("stop", 3, %{"backgroundTasks" => 1})])
    all(restarted)
    assert EventStream.session_activity(restarted)["s1"].phase == "working"
  end

  test "phase readers copy compact projections, not retained event history", %{path: path} do
    append(path, Enum.map(1..5_000, &ev("pre_tool_use", 0, %{"id" => to_string(&1)})))
    name = :event_stream_compact_projection

    start_supervised!(
      {EventStream,
       events_file: path, name: name, clock: fn -> @t0 end, poll_interval_ms: 3_600_000}
    )

    {:reductions, before} = Process.info(self(), :reductions)

    assert EventStream.session_activity(name) == %{
             "s1" => %{last_event_at: @t0, phase: "working", since: @t0}
           }

    assert EventStream.open_turns(name) == %{"s1" => %{at: @t0, harness: nil}}
    {:reductions, after_read} = Process.info(self(), :reductions)
    assert after_read - before < 1_000
  end

  test "a retained string does not hold the read it arrived in", %{path: path} do
    name = start(path)

    text =
      "a retained board post of more than sixty-four bytes, which stays shared between processes"

    append(path, [
      ev("pre_tool_use", 0, %{"filler" => String.duplicate("x", 200_000)}),
      ev("board", 0, %{"id" => "p1", "text" => text, "timestamp" => 9_000_000_000_000})
    ])

    assert %{"p1" => %{"text" => ^text = kept}} = EventStream.board_records(name)
    assert :binary.referenced_byte_size(kept) == byte_size(text)
  end

  test "catch-up phase reads include a durable stop before the next poll", %{path: path} do
    append(path, [ev("user_prompt_submit", 0)])
    name = :event_stream_catch_up_phase

    start_supervised!(
      {EventStream,
       events_file: path, name: name, clock: fn -> @t0 end, poll_interval_ms: 3_600_000}
    )

    assert EventStream.session_activity(name)["s1"].phase == "working"
    append(path, [ev("stop", 1)])

    assert EventStream.session_activity(name)["s1"].phase == "working"
    assert EventStream.catch_up_session_phase("s1", name) == "waiting"
    assert EventStream.session_activity(name)["s1"].phase == "waiting"
  end

  test "a session whose terminal closed inside its turn catches up as working", %{path: path} do
    name = :"event_stream_#{System.unique_integer([:positive])}"
    append(path, [ev("user_prompt_submit", 0), ev("session_end", 1)])

    start_supervised!(
      {EventStream,
       events_file: path, name: name, clock: fn -> @t0 end, poll_interval_ms: 3_600_000}
    )

    assert EventStream.catch_up_session_phase("s1", name) == "working"
    assert EventStream.session_activity(name)["s1"].phase == "waiting"
  end

  test "a turn left open before a 60-hour outage catches up as working", %{path: path} do
    name = :"event_stream_#{System.unique_integer([:positive])}"
    receiver = %{"harness" => "claude", "receiverPid" => 7, "receiverBirth" => "b"}

    append(path, [
      ev("session_start", 0, receiver),
      ev("user_prompt_submit", 0, receiver),
      ev("stop", 1, Map.put(receiver, "backgroundTasks", 1))
    ])

    start_supervised!(
      {EventStream,
       events_file: path,
       name: name,
       clock: fn -> @t0 + 60 * 60 * @m end,
       poll_interval_ms: 3_600_000}
    )

    assert EventStream.session_activity(name) == %{}
    assert EventStream.open_turns(name) == %{}
    assert EventStream.catch_up_session_phase("s1", name) == "working"
  end

  test "missing event stream evidence stays ambiguous" do
    assert EventStream.catch_up_session_phase("unknown-session", :missing_event_stream) == nil
  end

  # ── Every projection off the same pass ──

  defp waiting(name) do
    name
    |> EventStream.session_activity()
    |> Map.new(fn {session, %{phase: phase}} -> {session, phase} end)
  end

  defp sent(name) do
    name |> EventStream.sent_events() |> Enum.flat_map(& &1.paths)
  end

  test "one pass seeds waiting and sent projections from both files", %{path: path} do
    now = System.system_time(:millisecond)
    shuttle = "w-01KTS261GJMMRDRHS2QDMEFV3K-shuttle"
    at = fn minute -> %{"timestamp" => now + minute * @m, "tmuxSession" => shuttle} end

    append(path <> ".1", [
      ev("stop", -3, at.(-3)),
      ev("file_sent", -3, Map.put(at.(-3), "files", ["/tmp/a.html"]))
    ])

    append(path, [
      ev(
        "notification",
        -2,
        at.(-2)
        |> Map.put("tmuxSession", "other-01KTHDNZS287ZSSG8X8V59XKW9-shuttle")
        |> Map.put("sessionId", "other-session")
      )
    ])

    name = start(path)

    # The session's last event lives only in the rotated file.
    assert waiting(name) == %{"s1" => "waiting", "other-session" => "attention"}

    assert sent(name) == ["/tmp/a.html"]
  end

  test "a rotation carries the waiting map and the sent trail; a second one drops the trail",
       %{path: path} do
    now = System.system_time(:millisecond)
    shuttle = "w-01KTS261GJMMRDRHS2QDMEFV3K-shuttle"
    at = fn minute -> %{"timestamp" => now + minute * @m, "tmuxSession" => shuttle} end

    sent_line = fn minute, file ->
      ev("file_sent", minute, Map.put(at.(minute), "files", [file]))
    end

    append(path, [ev("stop", -5, at.(-5)), sent_line.(-5, "/tmp/one.html")])
    name = start(path)

    # Written after the last read and rotated away before the next.
    append(path, [ev("pre_tool_use", -4, at.(-4))])
    File.rename!(path, path <> ".1")
    append(path, [sent_line.(-3, "/tmp/two.html")])

    # `sent/2` catches up; `session_activity/1` reads what is held.
    assert sent(name) == ["/tmp/one.html", "/tmp/two.html"]
    assert waiting(name) == %{"s1" => "working"}
    assert EventStream.sent_events(name) == EventFiles.sent_events(path)

    File.rename!(path, path <> ".1")
    append(path, [ev("stop", -1, at.(-1))])

    assert sent(name) == ["/tmp/two.html"]
    assert waiting(name) == %{"s1" => "waiting"}
  end

  # The file route finds a sent path's copy with one lookup: the newest
  # retained send's, a basename inside the store beside the stream, known for
  # as long as a rotation retains the send.
  test "a sent path's copy is the newest retained send's", %{path: path} do
    store = Path.join(Path.dirname(path), "sent-files")
    name_of = fn char -> String.duplicate(char, 64) <> ".png" end

    sent_line = fn minute, copies ->
      ev("file_sent", minute, %{"files" => Map.keys(copies), "copies" => copies})
    end

    append(path, [sent_line.(-5, %{"/tmp/a.png" => name_of.("a")})])
    name = start(path)
    assert EventStream.sent_copy("/tmp/a.png", name) == Path.join(store, name_of.("a"))

    append(path, [
      sent_line.(-4, %{"/tmp/a.png" => name_of.("b"), "/tmp/b.png" => "../../etc/hosts"})
    ])

    EventStream.sent_events(name)
    assert EventStream.sent_copy("/tmp/a.png", name) == Path.join(store, name_of.("b"))
    assert EventStream.sent_copy("/tmp/b.png", name) == nil

    File.rename!(path, path <> ".1")
    append(path, [sent_line.(-3, %{"/tmp/c.png" => name_of.("c")})])
    EventStream.sent_events(name)
    assert EventStream.sent_copy("/tmp/a.png", name) == Path.join(store, name_of.("b"))
    assert EventStream.sent_copy("/tmp/c.png", name) == Path.join(store, name_of.("c"))

    File.rename!(path, path <> ".1")
    append(path, [ev("stop", -1)])
    EventStream.sent_events(name)
    assert EventStream.sent_copy("/tmp/a.png", name) == nil
    assert EventStream.sent_copy("/tmp/c.png", name) == Path.join(store, name_of.("c"))
  end

  # The bug: the copy index merged each send's copies over the last, so a
  # newer send that took no copy (an older CLI, a copy that failed, a line
  # that gave up its copies) left the older send's copy serving the path:
  # once the original became unreadable, the board showed the older bytes.
  test "a newer send without a copy leaves its path without one", %{path: path} do
    copy = String.duplicate("a", 64) <> ".png"

    append(path, [
      ev("file_sent", -5, %{"files" => ["/tmp/a.png"], "copies" => %{"/tmp/a.png" => copy}})
    ])

    name = start(path)
    assert EventStream.sent_copy("/tmp/a.png", name) =~ copy

    append(path, [
      ev("pre_tool_use", -4, %{
        "tool" => "SendUserFile",
        "toolInput" => %{"files" => ["/tmp/a.png"]}
      })
    ])

    EventStream.sent_events(name)
    assert EventStream.sent_copy("/tmp/a.png", name) == nil
  end

  # The bug: the copy index took the last send appended, the trail the newest
  # by timestamp. A send stamps itself before it copies, so a slow older send
  # appended after a newer one served its older bytes for the path the trail
  # showed as the newer send. Both now take the newest by timestamp, within a
  # file and across a rotation.
  test "an older send appended after a newer one does not take its path's copy",
       %{path: path} do
    name_of = fn char -> String.duplicate(char, 64) <> ".png" end

    sent_line = fn minute, char ->
      ev("file_sent", minute, %{
        "files" => ["/tmp/a.png"],
        "copies" => %{"/tmp/a.png" => name_of.(char)}
      })
    end

    append(path, [sent_line.(-3, "b"), sent_line.(-4, "a")])
    name = start(path)

    assert [%{timestamp: newest}] =
             Shuttle.SentFiles.for_uid("01KTS261GJMMRDRHS2QDMEFV3K", stream: name)

    assert newest == @t0 - 3 * @m
    assert EventStream.sent_copy("/tmp/a.png", name) =~ name_of.("b")

    File.rename!(path, path <> ".1")
    append(path, [sent_line.(-2, "c")])
    EventStream.sent_events(name)
    assert EventStream.sent_copy("/tmp/a.png", name) =~ name_of.("c")

    File.rename!(path, path <> ".1")
    append(path, [sent_line.(-6, "d")])
    EventStream.sent_events(name)
    assert EventStream.sent_copy("/tmp/a.png", name) =~ name_of.("c")
  end

  test "a rotation racing the seed is not counted twice", %{path: path} do
    sent_line = fn minute, file ->
      ev("file_sent", minute, %{"files" => [file]})
    end

    append(path <> ".1", [sent_line.(0, "/tmp/old-0.html")])
    append(path, Enum.map(1..5, &sent_line.(&1, "/tmp/live-#{&1}.html")))

    # Rotate once, between the seed's read of the live file and its fold of
    # `.1`, and give the new live file lines of its own.
    once = :counters.new(1, [])

    hook = fn ->
      if :counters.get(once, 1) == 0 do
        :counters.add(once, 1, 1)
        File.rename!(path, path <> ".1")
        append(path, Enum.map(6..7, &sent_line.(&1, "/tmp/new-#{&1}.html")))
      end
    end

    name = :"event_stream_#{System.unique_integer([:positive])}"

    start_supervised!(
      {EventStream, events_file: path, poll_interval_ms: 3_600_000, name: name, seed_hook: hook}
    )

    assert EventStream.sent_events(name) == EventFiles.sent_events(path)
    assert :counters.get(once, 1) == 1
    paths = sent(name)
    assert paths == Enum.uniq(paths)

    assert paths ==
             Enum.map(1..5, &"/tmp/live-#{&1}.html") ++ Enum.map(6..7, &"/tmp/new-#{&1}.html")
  end

  test "a replacement it cannot account for rebuilds from the files", %{path: path} do
    append(path, [ev("file_sent", 0, %{"files" => ["/tmp/before.html"]})])
    name = start(path)
    assert sent(name) == ["/tmp/before.html"]

    # A new live file whose predecessor did not become events.jsonl.1. It is
    # written beside the old one first, so the two cannot share an inode.
    append(path <> ".new", [ev("file_sent", 4, %{"files" => ["/tmp/after.html"]})])
    File.rename!(path <> ".new", path)
    assert sent(name) == ["/tmp/after.html"]
    assert EventStream.sent_events(name) == EventFiles.sent_events(path)
  end

  test "session_activity answers at once while the stream is busy", %{path: path} do
    now = System.system_time(:millisecond)
    shuttle = "w-01KTS261GJMMRDRHS2QDMEFV3K-shuttle"
    append(path, [ev("stop", -1, %{"timestamp" => now - @m, "tmuxSession" => shuttle})])
    name = start(path)
    assert waiting(name) == %{"s1" => "waiting"}

    # A suspended stream stands in for one mid-reseed: its mailbox is not
    # served, yet the owner feed's read neither blocks nor loses the phase.
    :sys.suspend(name)

    try do
      {micros, activity} = :timer.tc(fn -> EventStream.session_activity(name) end)
      assert %{"s1" => %{phase: "waiting"}} = activity
      assert micros < 1_000_000
    after
      :sys.resume(name)
    end
  end

  test "replacement reseed retains child work when the replacement repeats only stop", %{
    path: path
  } do
    now = System.system_time(:millisecond)
    codex = %{"harness" => "codex", "sessionId" => "parent"}

    append(path, [
      ev(
        "post_tool_use",
        0,
        Map.merge(codex, %{
          "tool" => "collaborationspawn_agent",
          "id" => "spawn-1",
          "timestamp" => now
        })
      ),
      ev("stop", 1, Map.put(codex, "timestamp", now + 1))
    ])

    name = start(path)
    assert waiting(name) == %{"parent" => "working"}

    # The replacement omits the known spawn but repeats the stop at the same
    # timestamp: it is a retained-prefix rebuild, not newer evidence.
    replacement = path <> ".replacement"
    append(replacement, [ev("stop", 1, Map.put(codex, "timestamp", now + 1))])
    File.rename!(replacement, path)
    _ = all(name)

    assert waiting(name) == %{"parent" => "working"}
  end

  for {label, initial, suffix, expected} <- [
        {"permission with a live child",
         [
           {"post_tool_use", %{"tool" => "collaborationspawn_agent", "id" => "spawn"}},
           {"stop", %{}},
           {"notification", %{"notificationKind" => "permission_prompt"}}
         ], {"pre_tool_use", %{"tool" => "Bash"}}, "attention"},
        {"ended session", [{"session_end", %{}}], {"pre_tool_use", %{"tool" => "Bash"}},
         "waiting"},
        {"outstanding child",
         [
           {"post_tool_use", %{"tool" => "collaborationspawn_agent", "id" => "spawn"}},
           {"stop", %{}}
         ], {"notification", %{"notificationKind" => "idle_prompt"}}, "working"},
        {"background work", [{"stop", %{"backgroundTasks" => 2}}],
         {"notification", %{"notificationKind" => "idle_prompt"}}, "working"}
      ] do
    @tag replay_finding_3: true
    test "partial replacement preserves #{label} when newer progress cannot clear it", %{
      path: path
    } do
      now = System.system_time(:millisecond)
      context = %{"harness" => "codex", "timestamp" => now}
      initial = unquote(Macro.escape(initial))
      {type, attrs} = unquote(Macro.escape(suffix))

      append(
        path,
        Enum.map(initial, fn {type, attrs} -> ev(type, 0, Map.merge(context, attrs)) end)
      )

      name = start(path)
      assert waiting(name) == %{"s1" => unquote(expected)}

      line = ev(type, 0, Map.merge(context, Map.put(attrs, "timestamp", now + 1)))
      append(path <> ".replacement", [line])
      File.rename!(path <> ".replacement", path)
      _ = all(name)

      assert waiting(name) == %{"s1" => unquote(expected)}
      state = :sys.get_state(name)
      if unquote(label) == "outstanding child", do: assert(state.waiting["s1"].kids == 1)
      if unquote(label) == "background work", do: assert(state.waiting["s1"].bg == 2)
    end
  end

  @tag replay_finding_4: true
  test "replacement accepts an unread equal-time stop after a known tool but not its prefix", %{
    path: path
  } do
    now = System.system_time(:millisecond)
    tool = ev("pre_tool_use", 0, %{"timestamp" => now, "id" => "tool-at-t"})
    stop = ev("stop", 0, %{"timestamp" => now, "id" => "stop-at-t"})
    append(path, [tool])
    name = start(path)
    assert waiting(name) == %{"s1" => "working"}

    append(path <> ".replacement", [tool, stop])
    File.rename!(path <> ".replacement", path)
    _ = all(name)
    assert waiting(name) == %{"s1" => "waiting"}

    # Only the already-read prefix remains; it cannot reopen the closed turn.
    File.write!(path, tool <> "\n")
    _ = all(name)
    assert waiting(name) == %{"s1" => "waiting"}
  end

  @tag replay_finding_4: true
  test "equal-time suffix preserves replayed child count and restates background work once", %{
    path: path
  } do
    now = System.system_time(:millisecond)
    context = %{"harness" => "codex", "timestamp" => now}

    spawn =
      ev(
        "post_tool_use",
        0,
        Map.merge(context, %{"tool" => "collaborationspawn_agent", "id" => "spawn-at-t"})
      )

    stop = ev("stop", 0, Map.merge(context, %{"id" => "stop-at-t", "backgroundTasks" => 2}))
    append(path, [spawn])
    name = start(path)

    append(path <> ".replacement", [spawn, stop])
    File.rename!(path <> ".replacement", path)
    _ = all(name)
    assert %{turn: :closed, kids: 1, bg: 2} = :sys.get_state(name).waiting["s1"]

    append(path <> ".replacement", [spawn, stop])
    File.rename!(path <> ".replacement", path)
    _ = all(name)
    assert %{turn: :closed, kids: 1, bg: 2} = :sys.get_state(name).waiting["s1"]
  end

  test "a rebuild keeps a waiting session the new files no longer mention", %{path: path} do
    now = System.system_time(:millisecond)
    a = "session-a"
    b = "session-b"

    append(path, [
      ev("notification", -3, %{
        "timestamp" => now - 3 * @m,
        "sessionId" => a,
        "tmuxSession" => "a-pane-shuttle"
      }),
      ev("notification", -3, %{
        "timestamp" => now - 3 * @m,
        "sessionId" => a,
        "tmuxSession" => "a-pane-shuttle"
      })
    ])

    name = start(path)
    assert waiting(name) == %{a => "attention"}

    # Shrunk in place: the rebuild sees only b, and still remembers a.
    File.write!(
      path,
      ev("stop", -1, %{
        "timestamp" => now - @m,
        "sessionId" => b,
        "tmuxSession" => "b-pane-shuttle"
      }) <> "\n"
    )

    _ = all(name)
    assert waiting(name) == %{a => "attention", b => "waiting"}
  end

  test "quiet poll ticks skip board scans until TTL expiry and then prune on time", %{path: path} do
    clock = start_supervised!({Agent, fn -> @t0 end})
    name = :"event_stream_quiet_#{System.unique_integer([:positive])}"

    board_lines =
      for i <- 1..1_000 do
        Jason.encode!(%{
          "type" => "board",
          "id" => "brd-#{i}",
          "kind" => "post",
          "fiber" => "f-#{rem(i, 10)}",
          "timestamp" => @t0 - i
        })
      end

    append(path, board_lines)

    pid =
      start_supervised!(
        {EventStream,
         events_file: path,
         name: name,
         clock: fn -> Agent.get(clock, & &1) end,
         poll_interval_ms: 3_600_000}
      )

    :erlang.garbage_collect(pid)
    {:reductions, reds_before} = Process.info(pid, :reductions)

    for _ <- 1..50, do: send(pid, :poll)
    :sys.get_state(pid)

    {:reductions, reds_after} = Process.info(pid, :reductions)
    # 50 quiet polls should cost only file-tail checks and deadline comparisons.
    assert reds_after - reds_before < 50_000
    assert map_size(EventStream.board_records(name)) == 1_000

    # Advancing past the 14-day retention boundary prunes expired records on poll.
    Agent.update(clock, fn _ -> @t0 + Shuttle.Board.retention_ms() + 1 end)
    send(pid, :poll)
    :sys.get_state(pid)
    assert EventStream.board_records(name) == %{}
  end
end
