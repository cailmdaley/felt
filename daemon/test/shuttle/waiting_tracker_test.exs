defmodule Shuttle.WaitingTrackerTest do
  use ExUnit.Case, async: true
  use ExUnitProperties

  alias Shuttle.WaitingTracker, as: Tracker

  @now 1_000_000_000_000
  @hour 60 * 60 * 1_000

  defp event(type, id \\ "session-a", attrs \\ %{}) do
    Map.merge(%{"type" => type, "sessionId" => id, "timestamp" => @now}, attrs)
  end

  defp phase(sessions, id, now \\ @now), do: Tracker.phases(sessions, now)[id].phase
  defp fold(events), do: Enum.reduce(events, %{}, &Tracker.apply_event(&2, &1, @now))

  test "a fresh session has no turn phase before its first prompt" do
    sessions = fold([event("session_start")])
    assert Tracker.phases(sessions, @now) == %{}
    assert sessions["session-a"].turn == :unstarted

    sessions = Tracker.apply_event(sessions, event("user_prompt_submit"), @now)
    assert phase(sessions, "session-a") == "working"
  end

  test "opening a conversation is waiting until a prompt or tool starts work" do
    for prefix <- [[event("stop")], [event("session_end")]] do
      sessions = fold(prefix ++ [event("session_start")])
      assert phase(sessions, "session-a") == "waiting"

      assert phase(Tracker.apply_event(sessions, event("user_prompt_submit"), @now), "session-a") ==
               "working"

      assert phase(Tracker.apply_event(sessions, event("pre_tool_use"), @now), "session-a") ==
               "working"
    end
  end

  test "quiet ticks don't scan retained event histories before their first expiry" do
    sessions =
      Enum.reduce(1..5_000, %{}, fn n, sessions ->
        Tracker.apply_event(
          sessions,
          event("pre_tool_use", "session-a", %{"id" => to_string(n)}),
          @now
        )
      end)

    # Collect garbage from building the 5,000-event fixture so an unrelated GC
    # (capped at CONTEXT_REDS/4 = 1,000 reductions in BEAM) cannot charge prune.
    :erlang.garbage_collect()
    {:reductions, before} = Process.info(self(), :reductions)
    kept = Tracker.prune(sessions, @now + @hour)
    {:reductions, after_prune} = Process.info(self(), :reductions)
    assert after_prune - before < 1_000
    assert kept == sessions
    assert Tracker.prune(sessions, @now + 48 * @hour) == sessions
    assert Tracker.prune(sessions, @now + 48 * @hour + 1)["session-a"].events == %{}

    newer =
      Tracker.apply_event(
        sessions,
        event("stop", "session-a", %{"id" => "last", "timestamp" => @now + 1}),
        @now
      )

    assert %{"session-a" => %{events: events}} = Tracker.prune(newer, @now + 48 * @hour + 1)
    assert events == %{{:id, "last"} => {5_001, @now + 1}}
  end

  test "session identity is required and does not depend on tmux naming" do
    sessions =
      %{}
      |> Tracker.apply_event(
        event("stop", "raw-session-id", %{"tmuxSession" => "not-shuttle"}),
        @now
      )
      |> Tracker.apply_event(event("stop", "unknown"), @now)
      |> Tracker.apply_event(%{"type" => "stop", "tmuxSession" => "orphan"}, @now)

    assert Map.keys(sessions) == ["raw-session-id"]
    assert phase(sessions, "raw-session-id") == "waiting"
  end

  # Mutation: key apply_event/3 by tmuxSession to make this isolation law fail.
  property "other sessions in the worker's pane cannot change its state or timestamp" do
    check all(
            types <-
              list_of(
                member_of([
                  "session_start",
                  "pre_tool_use",
                  "post_tool_use",
                  "user_prompt_submit",
                  "notification",
                  "stop",
                  "subagent_stop",
                  "session_end"
                ]),
                max_length: 40
              ),
            max_runs: 100
          ) do
      pane = "worker-01J00000000000000000000000-shuttle"
      parent = event("stop", "worker", %{"tmuxSession" => pane, "timestamp" => @now - 1})
      initial = fold([parent])

      result =
        Enum.reduce(types, initial, fn type, sessions ->
          Tracker.apply_event(
            sessions,
            event(type, "nested-probe", %{"tmuxSession" => pane, "harness" => "codex"}),
            @now
          )
        end)

      assert result["worker"] == initial["worker"]

      assert Tracker.phases(result, @now)["worker"] ==
               %{phase: "waiting", last_event_at: @now - 1, since: @now - 1}
    end
  end

  test "a phase's since is the event that entered it; events inside the phase leave it" do
    at = fn type, t -> event(type, "session-a", %{"timestamp" => @now + t}) end
    since = fn sessions -> Tracker.phases(sessions, @now + 100)["session-a"] end

    events = [
      at.("session_start", 0),
      at.("user_prompt_submit", 1),
      at.("pre_tool_use", 2),
      at.("post_tool_use", 3)
    ]

    sessions = fold(events)
    assert since.(sessions) == %{phase: "working", last_event_at: @now + 3, since: @now + 1}

    sessions = Tracker.apply_event(sessions, at.("notification", 4), @now)
    assert since.(sessions) == %{phase: "attention", last_event_at: @now + 4, since: @now + 4}

    sessions = Tracker.apply_event(sessions, at.("pre_tool_use", 5), @now)
    sessions = Tracker.apply_event(sessions, at.("stop", 6), @now)
    assert since.(sessions) == %{phase: "waiting", last_event_at: @now + 6, since: @now + 6}

    sessions =
      Tracker.apply_event(
        sessions,
        at.("notification", 7) |> Map.put("notificationKind", "idle_prompt"),
        @now
      )

    assert since.(sessions) == %{phase: "waiting", last_event_at: @now + 7, since: @now + 6}

    # A replayed suffix inside the prefix's phase keeps the prefix's since.
    tools = [at.("pre_tool_use", 8), at.("post_tool_use", 9)]
    known = fold(events)
    replayed = Tracker.replay_events(known, events ++ tools, @now)
    assert replayed["session-a"].since == @now + 1
    assert replayed["session-a"] == fold(events ++ tools)["session-a"]
  end

  test "turn transitions derive working, waiting, attention, and terminal states" do
    sessions = fold([event("session_start"), event("pre_tool_use"), event("stop")])
    assert phase(sessions, "session-a") == "waiting"

    sessions = Tracker.apply_event(sessions, event("notification"), @now)
    assert phase(sessions, "session-a") == "attention"

    sessions = Tracker.apply_event(sessions, event("pre_tool_use"), @now)
    assert phase(sessions, "session-a") == "working"

    sessions = Tracker.apply_event(sessions, event("session_end"), @now)
    assert phase(sessions, "session-a") == "waiting"
    assert sessions["session-a"].turn == :ended

    sessions = Tracker.apply_event(sessions, event("pre_tool_use"), @now + 1)
    assert sessions["session-a"].turn == :ended
    assert phase(sessions, "session-a", @now + 1) == "waiting"
  end

  test "a session ending inside its turn stays cut off until it reopens" do
    sessions = fold([event("session_start"), event("user_prompt_submit"), event("session_end")])
    assert Tracker.last_phase(sessions, "session-a") == "working"
    assert phase(sessions, "session-a") == "waiting"

    sessions = Tracker.apply_event(sessions, event("session_end"), @now)
    assert Tracker.last_phase(sessions, "session-a") == "working"

    assert sessions
           |> Tracker.apply_event(event("session_start"), @now)
           |> Tracker.last_phase("session-a") == "waiting"
  end

  # ea583d67@cineca, 7 Dec 2026: a deploy ended a worker whose turn had closed
  # on a background agent; it reopened with no prompt and sat 10 hours.
  test "a session ending while background work runs is cut off, as one left open is" do
    stop = event("stop", "session-a", %{"backgroundTasks" => 1})
    left = fold([event("user_prompt_submit"), stop])
    assert Tracker.last_phase(left, "session-a") == "working"

    ended = Tracker.apply_event(left, event("session_end"), @now)
    assert Tracker.last_phase(ended, "session-a") == "working"
    assert Tracker.idle_turns(ended) == %{}
  end

  # 4d6bb40b@nersc, December 2026: the outage outlasted the phases' 48 hours.
  test "a session quiet past 48 hours has no phase, and is remembered for 30 days more" do
    later = @now + 60 * @hour
    sessions = Tracker.prune(fold([event("user_prompt_submit")]), later)

    assert Tracker.phases(sessions, later) == %{}
    assert Tracker.last_phase(sessions, "session-a") == "working"
    assert Tracker.prune(sessions, @now + 33 * 24 * @hour) == %{}
  end

  test "an idle turn is one no human started that left nothing running, timed by its end" do
    prompt = event("user_prompt_submit", "session-a", %{"machine" => true})
    stop = event("stop", "session-a", %{"timestamp" => @now + 5})
    idle = %{"session-a" => @now + 5}

    assert Tracker.idle_turns(fold([prompt])) == %{}
    assert Tracker.idle_turns(fold([prompt, stop])) == idle
    assert Tracker.idle_turns(fold([prompt, Map.put(stop, "backgroundTasks", 1)])) == %{}
    assert Tracker.idle_turns(fold([prompt, Map.put(stop, "sessionCrons", 1)])) == %{}
    assert Tracker.idle_turns(fold([event("user_prompt_submit"), stop])) == %{}
    assert Tracker.idle_turns(fold([event("user_prompt_submit"), prompt, stop])) == %{}
    assert Tracker.idle_turns(fold([prompt, event("interrupted")])) == %{}

    # What the turn left running has been silent since its last event.
    running = Map.put(stop, "backgroundTasks", 1)
    assert Tracker.silent_work(fold([prompt, running])) == idle
    assert Tracker.silent_work(fold([prompt])) == %{}
    assert Tracker.silent_work(fold([prompt, stop])) == %{}
    assert Tracker.silent_work(fold([prompt, running, event("session_end")])) == %{}
    assert Tracker.silent_work(fold([prompt, Map.put(running, "sessionCrons", 1)])) == %{}
    assert Tracker.silent_work(fold([event("user_prompt_submit"), running])) == %{}

    # Reopening the conversation is not a turn and does not restart the clock.
    reopened = event("session_start", "session-a", %{"timestamp" => @now + 900})
    assert Tracker.idle_turns(fold([prompt, stop, event("session_end"), reopened])) == idle

    # A turn the agent took when its own background work reported is its own,
    # though a human started the one before and it called no tool.
    for own_turn <- [[event("pre_tool_use"), stop], [stop]] do
      left = event("stop", "session-a", %{"backgroundTasks" => 1})
      assert Tracker.idle_turns(fold([event("user_prompt_submit"), left | own_turn])) == idle
    end
  end

  # cc67bd38@lensing, 26 Dec 2026: Cail's message drew no reply, no error and no
  # further event, and the session counted as working for six hours.
  test "a message is unanswered while silence is all that follows it" do
    minute = 60_000

    at = fn type, minutes, attrs ->
      event(type, "s", Map.put(attrs, "timestamp", minutes * minute))
    end

    unanswered = fn events, minutes ->
      fold(events)
      |> Tracker.phases(minutes * minute)
      |> Map.get("s")
      |> Tracker.unanswered(minutes * minute)
    end

    asked = at.("user_prompt_submit", 0, %{})
    assert unanswered.([asked], 6) == nil
    assert unanswered.([asked], 7) == 0

    # The wake that follows it, taken in or not, keeps the message and restarts the wait.
    wake = at.("user_prompt_submit", 8, %{"machine" => true})
    idle = at.("notification", 1, %{"notificationKind" => "idle_prompt"})

    for between <- [[], [idle]] do
      assert unanswered.([asked | between] ++ [wake], 14) == nil
      assert unanswered.([asked | between] ++ [wake], 15) == 0
    end

    for {type, attrs} <- [
          {"pre_tool_use", %{"tool" => "Bash"}},
          {"stop", %{}},
          {"stop", %{"backgroundTasks" => 1}},
          {"interrupted", %{}},
          {"notification", %{"notificationKind" => "permission_prompt"}},
          {"session_end", %{}},
          {"session_start", %{}}
        ],
        do: assert(unanswered.([asked, at.(type, 1, attrs)], 60) == nil)

    # Queued behind a running tool, or a tool waiting for approval, a message
    # waits as long as the tool does.
    running = [at.("user_prompt_submit", 0, %{}), at.("pre_tool_use", 1, %{"tool" => "Bash"})]
    stopped = [at.("notification", 2, %{"notificationKind" => "permission_prompt"})]

    for turn <- [running, running ++ stopped],
        do: assert(unanswered.(turn ++ [at.("user_prompt_submit", 3, %{})], 60) == nil)
  end

  test "a session ending after its turn closed is not cut off" do
    for last <- ["stop", "interrupted"] do
      ended = event("session_end", "session-a", %{"timestamp" => @now + 60_000})
      sessions = fold([event("user_prompt_submit"), event(last), ended])
      assert Tracker.last_phase(sessions, "session-a") == "waiting"
    end

    # Pi, killed inside a turn, reports the abort as a stop as it exits; another
    # harness that exits right after its turn has finished it.
    for {harness, phase} <- [{"pi", "working"}, {"claude-code", "waiting"}] do
      at = &%{"timestamp" => @now + &1, "harness" => harness}

      sessions =
        fold([
          event("user_prompt_submit", "session-a", at.(0)),
          event("stop", "session-a", at.(1)),
          event("session_end", "session-a", at.(4))
        ])

      assert Tracker.last_phase(sessions, "session-a") == phase
    end

    assert Tracker.last_phase(%{}, "unknown-session") == nil
  end

  test "idle notification closes the turn without clearing an existing permission" do
    sessions =
      fold([event("notification", "session-a", %{"notificationKind" => "permission_prompt"})])

    assert phase(sessions, "session-a") == "attention"

    sessions =
      Tracker.apply_event(
        sessions,
        event("notification", "session-a", %{"notificationKind" => "idle_prompt"}),
        @now + 1
      )

    assert phase(sessions, "session-a") == "attention"

    sessions = Tracker.apply_event(sessions, event("pre_tool_use"), @now + 2)
    assert phase(sessions, "session-a") == "working"
  end

  test "a notice that asks nothing leaves the phase alone" do
    for kind <- ["push_notification", "auth_success"],
        {type, phase} <- [{"user_prompt_submit", "working"}, {"stop", "waiting"}] do
      notice = event("notification", "session-a", %{"notificationKind" => kind})
      assert phase(fold([event(type), notice]), "session-a") == phase
    end
  end

  test "prompts and starts clear background work; stop restates it and clears pending" do
    sessions = fold([event("stop", "session-a", %{"backgroundTasks" => 2})])
    assert phase(sessions, "session-a") == "working"

    sessions = Tracker.apply_event(sessions, event("notification"), @now + 1)

    sessions =
      Tracker.apply_event(
        sessions,
        event("stop", "session-a", %{"backgroundTasks" => 1}),
        @now + 2
      )

    assert phase(sessions, "session-a") == "working"

    sessions = Tracker.apply_event(sessions, event("user_prompt_submit"), @now + 3)
    assert sessions["session-a"].bg == 0
    assert phase(sessions, "session-a") == "working"

    sessions = Tracker.apply_event(sessions, event("session_start"), @now + 4)
    assert sessions["session-a"].kids == 0
    assert sessions["session-a"].bg == 0
  end

  test "Codex child activity holds a closed turn and only the final return advances its time" do
    spawn1 =
      event("post_tool_use", "parent", %{
        "harness" => "codex",
        "tool" => "collaborationspawn_agent",
        "id" => "spawn-1"
      })

    spawn2 = %{spawn1 | "id" => "spawn-2"}
    sessions = fold([spawn1, spawn2, event("stop", "parent", %{"harness" => "codex"})])
    assert sessions["parent"].kids == 2

    child_tool =
      event("pre_tool_use", "parent", %{
        "harness" => "codex",
        "tool" => "Bash",
        "timestamp" => @now + 1
      })

    sessions = Tracker.apply_event(sessions, child_tool, @now + 1)
    assert sessions["parent"].turn == :closed
    assert phase(sessions, "parent", @now + 1) == "working"

    done =
      event("subagent_stop", "parent", %{
        "harness" => "codex",
        "id" => "done-1",
        "timestamp" => @now + 2
      })

    sessions = Tracker.apply_event(sessions, done, @now + 2)
    assert sessions["parent"].kids == 1
    assert sessions["parent"].at == @now + 1

    # Replaying an identified stop cannot retire another child.
    sessions = Tracker.apply_event(sessions, done, @now + 3)
    assert sessions["parent"].kids == 1

    final = %{done | "id" => "done-2", "timestamp" => @now + 4}
    sessions = Tracker.apply_event(sessions, final, @now + 4)
    assert sessions["parent"].kids == 0
    assert sessions["parent"].at == @now + 4
    assert phase(sessions, "parent", @now + 4) == "waiting"
  end

  test "Codex child tool progress preserves permission attention until a parent prompt" do
    spawn =
      event("post_tool_use", "parent", %{
        "harness" => "codex",
        "tool" => "collaborationspawn_agent",
        "id" => "spawn-permission"
      })

    sessions = fold([spawn, event("stop", "parent", %{"harness" => "codex"})])

    sessions =
      Tracker.apply_event(
        sessions,
        event("notification", "parent", %{
          "harness" => "codex",
          "notificationKind" => "permission_prompt"
        }),
        @now + 1
      )

    child_tool =
      event("pre_tool_use", "parent", %{
        "harness" => "codex",
        "tool" => "Bash",
        "timestamp" => @now + 2
      })

    sessions = Tracker.apply_event(sessions, child_tool, @now + 2)
    assert phase(sessions, "parent", @now + 2) == "attention"

    done =
      event("subagent_stop", "parent", %{
        "harness" => "codex",
        "id" => "done-permission",
        "timestamp" => @now + 3
      })

    sessions = Tracker.apply_event(sessions, done, @now + 3)
    assert phase(sessions, "parent", @now + 3) == "attention"

    sessions =
      Tracker.apply_event(
        sessions,
        event("user_prompt_submit", "parent", %{"harness" => "codex"}),
        @now + 4
      )

    assert phase(sessions, "parent", @now + 4) == "working"
    refute sessions["parent"].pending
  end

  test "replaying an identified Codex spawn after completion is entirely inert" do
    spawn =
      event("post_tool_use", "parent", %{
        "harness" => "codex",
        "tool" => "collaborationfollowup_task",
        "id" => "spawn-once"
      })

    stopped =
      Tracker.apply_event(fold([spawn]), event("stop", "parent", %{"harness" => "codex"}), @now)

    completed =
      Tracker.apply_event(
        stopped,
        event("subagent_stop", "parent", %{
          "harness" => "codex",
          "id" => "done-once",
          "timestamp" => @now + 1
        }),
        @now + 1
      )

    assert completed["parent"].kids == 0
    assert completed["parent"].turn == :closed
    assert Tracker.apply_event(completed, spawn, @now + 2) == completed
  end

  test "child event ids have a 48-hour replay window and stay bounded during a long session" do
    old_spawn =
      event("post_tool_use", "parent", %{
        "harness" => "codex",
        "tool" => "collaborationspawn_agent",
        "id" => "old-spawn"
      })

    sessions =
      Enum.reduce(1..300, %{}, fn index, sessions ->
        at = @now - 48 * @hour - 100 + index
        spawn = %{old_spawn | "id" => "spawn-#{index}", "timestamp" => at}

        sessions
        |> Tracker.apply_event(spawn, at)
        |> Tracker.apply_event(
          event("subagent_stop", "parent", %{
            "harness" => "codex",
            "id" => "done-#{index}",
            "timestamp" => at
          }),
          at
        )
      end)

    later = @now + 48 * @hour + 1

    current =
      %{old_spawn | "id" => "current-spawn", "timestamp" => later}
      |> then(&Tracker.apply_event(sessions, &1, later))

    assert map_size(current["parent"].child_events) == 1
    assert current["parent"].child_events == %{"current-spawn" => later}
    assert Tracker.apply_event(current, %{old_spawn | "timestamp" => @now}, later) == current

    closed =
      Tracker.apply_event(current, event("stop", "parent", %{"harness" => "codex"}), later + 1)

    assert Tracker.apply_event(closed, %{old_spawn | "timestamp" => @now}, later + 2) == closed

    kept =
      Tracker.apply_event(
        current,
        event("stop", "parent", %{"harness" => "codex", "timestamp" => later + 2}),
        later + 2
      )

    assert Tracker.prune(kept, later + 48 * @hour + 1)["parent"].child_events == %{}
  end

  test "Codex start resets children; prompts preserve them; end clears them" do
    spawn =
      event("post_tool_use", "p", %{
        "harness" => "codex",
        "tool" => "collaborationfollowup_task",
        "id" => "s1"
      })

    sessions = fold([spawn, event("user_prompt_submit", "p", %{"harness" => "codex"})])
    assert sessions["p"].kids == 1

    sessions =
      Tracker.apply_event(sessions, event("session_start", "p", %{"harness" => "codex"}), @now)

    assert sessions["p"].kids == 0
    assert sessions["p"].child_events == %{}

    sessions = Tracker.apply_event(sessions, spawn, @now)
    assert sessions["p"].child_events == %{"s1" => @now}

    sessions =
      Tracker.apply_event(sessions, event("session_end", "p", %{"harness" => "codex"}), @now)

    assert sessions["p"].kids == 0
    assert sessions["p"].child_events == %{}
    assert phase(sessions, "p") == "waiting"
  end

  test "background work and children keep a session working however long they run, and permission remains attention" do
    bg = fold([event("stop", "bg", %{"backgroundTasks" => 1})])
    assert phase(bg, "bg", @now + 6 * @hour) == "working"

    codex =
      fold([
        event("post_tool_use", "kid", %{
          "harness" => "codex",
          "tool" => "collaborationspawn_agent",
          "id" => "spawn"
        }),
        event("stop", "kid", %{"harness" => "codex"})
      ])

    assert phase(codex, "kid", @now + 6 * @hour) == "working"

    codex =
      Tracker.apply_event(
        codex,
        event("notification", "kid", %{
          "harness" => "codex",
          "notificationKind" => "permission_prompt"
        }),
        @now + @hour
      )

    assert phase(codex, "kid", @now + @hour * 2) == "attention"
  end

  test "timestamps never regress; file_sent and unknown event types are inert" do
    sessions = fold([event("stop", "a", %{"timestamp" => @now + 5})])

    sessions =
      Tracker.apply_event(sessions, event("pre_tool_use", "a", %{"timestamp" => @now}), @now)

    assert sessions["a"].at == @now + 5
    assert sessions["a"].turn == :open

    unchanged =
      sessions
      |> Tracker.apply_event(event("file_sent", "a", %{"timestamp" => @now + 10}), @now + 10)
      |> Tracker.apply_event(event("future_hook", "a", %{"timestamp" => @now + 10}), @now + 10)

    assert unchanged == sessions
  end

  test "replay retains equal-time state and folds newer clearing evidence onto known facts" do
    known =
      fold([
        event("post_tool_use", "parent", %{
          "harness" => "codex",
          "tool" => "collaborationspawn_agent",
          "id" => "known-spawn"
        }),
        event("stop", "parent", %{"harness" => "codex"})
      ])

    incomplete = [event("stop", "parent", %{"harness" => "codex"})]

    newer = [
      event("user_prompt_submit", "parent", %{"harness" => "codex", "timestamp" => @now + 1})
    ]

    assert Tracker.replay_events(known, incomplete, @now)["parent"] == known["parent"]
    updated = Tracker.replay_events(known, newer, @now + 1)
    assert updated["parent"].turn == :open
    assert updated["parent"].kids == 1

    restarted =
      Tracker.replay_events(
        updated,
        [event("session_start", "parent", %{"timestamp" => @now + 2})],
        @now + 2
      )

    assert restarted["parent"].kids == 0
    assert restarted["parent"].turn == :closed
  end

  @tag replay_finding_4: true
  test "an identified equal-time suffix follows stream order, including backward timestamps" do
    tool = event("pre_tool_use", "a", %{"id" => "tool"})
    stop = event("stop", "a", %{"id" => "stop", "timestamp" => @now - 1})
    known = fold([tool])
    replayed = Tracker.replay_events(known, [tool, stop], @now)
    assert replayed["a"].turn == :closed
    assert replayed["a"].at == @now
    assert Tracker.replay_events(replayed, [tool], @now) == replayed
    assert Tracker.replay_events(replayed, [tool, stop], @now) == replayed
  end

  @tag replay_finding_4: true
  test "unidentified legacy lines distinguish an unread suffix by content and order" do
    tool = event("pre_tool_use")
    stop = event("stop")
    known = fold([tool])
    replayed = Tracker.replay_events(known, [tool, stop], @now)
    assert replayed["session-a"].turn == :closed
    assert Tracker.replay_events(replayed, [tool], @now) == replayed
  end

  test "an incomplete equal-time prefix cannot substitute an earlier anchor for the known tail" do
    tool = event("pre_tool_use", "a", %{"id" => "tool"})
    permission = event("notification", "a", %{"id" => "permission"})
    unread_stop = event("stop", "a", %{"id" => "unknown-prefix-stop"})
    known = fold([tool, permission])
    assert Tracker.replay_events(known, [tool, unread_stop], @now) == known
  end

  test "replayed starts do not reset children and repeated unseen spawns count once" do
    start = event("session_start", "a", %{"harness" => "codex", "id" => "start"})

    spawn =
      event("post_tool_use", "a", %{
        "harness" => "codex",
        "id" => "spawn",
        "tool" => "collaborationspawn_agent"
      })

    stop = event("stop", "a", %{"harness" => "codex", "id" => "stop"})
    known = fold([start])
    replayed = Tracker.replay_events(known, [start, spawn, spawn, stop], @now)
    assert %{turn: :closed, kids: 1} = replayed["a"]
    assert Tracker.replay_events(replayed, [start, spawn, spawn, stop], @now) == replayed
  end

  test "replay identities expire with the 48-hour retention window" do
    old = event("pre_tool_use", "a", %{"id" => "old-tool"})
    current = event("stop", "a", %{"id" => "current-stop", "timestamp" => @now + 49 * @hour})
    sessions = fold([old, current]) |> Tracker.prune(@now + 49 * @hour)
    assert sessions["a"].events == %{{:id, "current-stop"} => {2, @now + 49 * @hour}}
  end

  property "equal-time full replay extends any known prefix exactly once in stream order" do
    check all(
            types <-
              list_of(
                member_of([
                  "session_start",
                  "pre_tool_use",
                  "post_tool_use",
                  "notification",
                  "stop",
                  "user_prompt_submit",
                  "subagent_stop",
                  "session_end"
                ]),
                min_length: 1,
                max_length: 40
              ),
            split <- integer(0..40),
            max_runs: 100
          ) do
      events =
        Enum.with_index(types, fn type, index ->
          event(type, "a", %{
            "id" => "event-#{index}",
            "harness" => "codex",
            "tool" => "collaborationspawn_agent",
            "backgroundTasks" => rem(index, 3)
          })
        end)

      known = fold(Enum.take(events, split))
      replayed = Tracker.replay_events(known, events, @now)
      assert replayed == fold(events)
      assert Tracker.replay_events(replayed, events, @now) == replayed
    end
  end

  test "prune and replay preserve unmentioned known sessions" do
    old = fold([event("stop", "old", %{"timestamp" => @now - 49 * @hour})])
    fresh = fold([event("stop", "fresh", %{"timestamp" => @now})])
    pruned = Tracker.prune(Map.merge(old, fresh), @now)
    assert pruned["fresh"] == fresh["fresh"]
    assert pruned["old"].events == %{}

    replayed =
      Tracker.replay_events(
        fresh,
        [event("stop", "old", %{"timestamp" => @now - 49 * @hour})],
        @now
      )

    assert replayed["fresh"] == fresh["fresh"]
    assert replayed["old"] == old["old"]
  end

  test "bounds retained tool-use event ids while preserving frontier replay correctness" do
    tools =
      for n <- 1..2_000 do
        type = if rem(n, 2) == 0, do: "post_tool_use", else: "pre_tool_use"
        event(type, "heavy", %{"id" => "tool-#{n}", "timestamp" => @now + n})
      end

    sessions = fold(tools)
    session = sessions["heavy"]

    assert session.sequence == 2_000
    assert map_size(session.events) <= 128
    assert session.events[{:id, "tool-2000"}] == {2_000, @now + 2_000}
    assert session.oldest_event_at > @now

    # An equal-time stop after the frontier event replays cleanly without replaying older events.
    stop = event("stop", "heavy", %{"id" => "stop-2001", "timestamp" => @now + 2_000})
    replayed = Tracker.replay_events(sessions, tools ++ [stop], @now + 2_000)

    assert replayed["heavy"].turn == :closed
    assert replayed["heavy"].sequence == 2_001
    assert phase(replayed, "heavy", @now + 2_000) == "waiting"
    assert Tracker.replay_events(replayed, tools ++ [stop], @now + 2_000) == replayed
  end
end
