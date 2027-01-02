defmodule Shuttle.PollerIdentityTest do
  # The Poller: worker identity capture, successors and resume fallback.
  use Shuttle.Test.PollerCase, async: true

  # An agy that comes up in its terminal, takes a conversation and begins nothing.
  defmodule UnbegunAgyRunner do
    @conversation "0e0b16af-e978-43da-82b1-6ee648b0144c"

    def cmd("tmux", args, opts) do
      result = Shuttle.Test.FeltStoreRunner.cmd("tmux", args, opts)
      proc = Shuttle.Env.app(:proc_root)

      cond do
        "new-session" in args ->
          session = Enum.at(args, Enum.find_index(args, &(&1 == "-s")) + 1)
          script = List.last(args)
          File.mkdir_p!(Path.join(proc, "launches"))
          File.cp!(script, Path.join([proc, "launches", Path.basename(script)]))
          Shuttle.PollerIdentityTest.fake_agy!(proc, session, @conversation)

        "kill-session" in args ->
          Enum.each(["812", "901"], &File.rm_rf!(Path.join(proc, &1)))

        true ->
          :ok
      end

      result
    end

    def cmd(command, args, opts), do: Shuttle.Test.FeltStoreRunner.cmd(command, args, opts)
  end

  test "fresh dispatch replaces a predecessor before binding persistence runs" do
    id = "tests/fresh-binding"
    now = System.system_time(:millisecond)

    events = [
      %{
        "sessionId" => "old",
        "type" => "session_start",
        "timestamp" => now,
        "harness" => "claude-code",
        "receiverPid" => 10,
        "receiverBirth" => "a"
      },
      %{
        "sessionId" => "cleared",
        "type" => "session_start",
        "timestamp" => now + 1,
        "harness" => "claude-code",
        "receiverPid" => 10,
        "receiverBirth" => "a"
      }
    ]

    binding =
      Enum.reduce(
        events,
        Shuttle.SessionBinding.new(),
        &Shuttle.SessionBinding.apply_event(&2, &1, now)
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    Env.put_app_env(:waiting_phases_source, fn ->
      %{"cleared" => %{phase: "waiting", last_event_at: now, since: now}}
    end)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nruntime:\n  session_uuid: old\n  dispatched_at: 2020-01-01T00:00:00Z\n  handed_off_at: 2021-01-01T00:00:00Z\n"
    )

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        felt_stores: [MockRunner.felt_root()]
      )

    sync_poll_cycle!(poller)
    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.session_uuid not in [nil, "old", "cleared"]
    refute Map.has_key?(runtime, :phase)

    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) ==
             runtime.session_uuid
  end

  for {cli, agent, project} <- [
        {"pi", "pi-luna", :absolute},
        {"pi", "pi-luna", :tilde},
        {"pi", "pi-luna", :empty},
        {"pi", "pi-luna", :old},
        {"codex", "codex", :absolute},
        {"codex", "codex", :tilde},
        {"codex", "codex", :empty},
        {"codex", "codex", :old}
      ] do
    @tag :pr53_identity
    @tag :timing
    test "restart retries #{cli} identity capture with #{project} project path after a visible timeout" do
      cli = unquote(cli)
      id = "tests/recover-#{cli}"
      root = MockRunner.felt_root()
      Env.put_env("SHUTTLE_PI_SESSIONS_DIR", Path.join(root, "pi-sessions"))
      Env.put_env("SHUTTLE_CODEX_SESSIONS_DIR", Path.join(root, "codex-sessions"))
      Env.put_app_env(:session_capture_timeout_ms, 25)
      Env.put_app_env(:session_capture_poll_ms, 5)
      Env.put_app_env(:session_capture_retry_ms, 100)
      Env.put_app_env(:session_capture_give_up_ms, 30 * 86_400_000)

      dispatched_at =
        DateTime.add(
          DateTime.utc_now(),
          if(unquote(project) == :old, do: -4 * 86400, else: 0),
          :second
        )

      boundary = DateTime.to_iso8601(dispatched_at)
      Env.put_env("HOME", Path.dirname(root))

      project_dir =
        case unquote(project) do
          path when path in [:absolute, :old] -> root
          :tilde -> "~/#{Path.basename(root)}"
          :empty -> "\"\""
        end

      MockRunner.set_fiber(id, make_fiber(id))

      MockRunner.set_shuttle(
        id,
        "kind: oneshot\nagent: #{unquote(agent)}\nrole: gardener\nproject_dir: #{project_dir}\nruntime:\n  dispatched_at: #{boundary}\n"
      )

      MockRunner.add_tmux_session(FiberUid.session(id))

      Env.put_app_env(:waiting_phases_source, fn ->
        %{FiberUid.session(id) => %{phase: "working", last_event_at: 1, since: 1}}
      end)

      opts = [
        runner: IdentityRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        felt_stores: [root]
      ]

      {:ok, first} = start_poller!(opts)
      settle_poller!(first)
      assert {:ok, %{fibers: [%{runtime: pending}]}} = Poller.cached_fiber_documents(first)
      assert pending.identity_pending
      assert pending.phase in ["identity_pending", "identity_failed"]
      assert pending.session_uuid == nil

      assert_eventually(fn ->
        assert {:ok, %{fibers: [%{runtime: %{phase: "identity_failed", identity_error: error}}]}} =
                 Poller.cached_fiber_documents(first)

        assert error =~ "timed out"

        assert [%{identity_pending: true, phase: "identity_failed"}] =
                 Poller.snapshot(first).eligible
      end)

      GenServer.stop(first)
      # Another restart must retry, even though the previous daemon exhausted capture.
      {:ok, poller} = start_poller!(opts)
      settle_poller!(poller)

      assert_eventually(fn ->
        assert {:ok, %{fibers: [%{runtime: %{phase: "identity_failed"}}]}} =
                 Poller.cached_fiber_documents(poller)
      end)

      [{_, worker}] = Map.to_list(:sys.get_state(poller).running)
      assert worker.role == "gardener"

      # Identity retries must retain the office observed at adoption, even if
      # the constitution is reassigned before its transcript becomes visible.
      MockRunner.set_shuttle(
        id,
        "kind: oneshot\nagent: #{unquote(agent)}\nrole: reviewer\nproject_dir: #{project_dir}\nruntime:\n  dispatched_at: #{boundary}\n"
      )

      uuid = "recovered-#{cli}"
      header = %{"id" => uuid, "cwd" => root, "timestamp" => boundary}

      {path, wrap_header} =
        case cli do
          "pi" ->
            {Path.join(Shuttle.HarnessPaths.pi_sessions_dir(root), "session.jsonl"),
             &Map.put(&1, "type", "session")}

          "codex" ->
            day = dispatched_at |> DateTime.to_date() |> Calendar.strftime("%Y/%m/%d")

            {Path.join([root, "codex-sessions", day, "rollout-session.jsonl"]),
             &%{"type" => "session_meta", "payload" => &1}}
        end

      event = wrap_header.(header)

      File.mkdir_p!(Path.dirname(path))

      if unquote(project) == :old do
        for {label, candidate, prompt} <- [
              {"wrong-cwd", Map.put(header, "cwd", Path.join(root, "other")), id},
              {"too-early",
               Map.put(
                 header,
                 "timestamp",
                 DateTime.to_iso8601(DateTime.add(dispatched_at, -60, :second))
               ), id},
              {"wrong-fiber", header, "another-fiber"}
            ] do
          candidate = Map.put(candidate, "id", label)

          File.write!(
            Path.join(Path.dirname(path), "rollout-zzzz-#{label}.jsonl"),
            Jason.encode!(wrap_header.(candidate)) <>
              "\n" <> Jason.encode!(%{"text" => "Fiber: #{prompt}"}) <> "\n"
          )
        end
      end

      File.write!(
        path,
        Jason.encode!(event) <> "\n" <> Jason.encode!(%{"text" => "Fiber: #{id}"}) <> "\n"
      )

      # The timeout's scheduled retry must find the late transcript without a manual retry.
      assert_eventually(fn -> assert Poller.session_uuid(poller, id) == uuid end)
      assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == uuid
      assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "dispatched_at"]) == boundary
      assert get_in(MockRunner.fiber(id), ["shuttle", "role"]) == "reviewer"

      assert [%{"role" => "gardener"}] =
               Enum.filter(Shuttle.SessionLedger.read_since(0), &(&1["session"] == uuid))

      assert {:ok, %{fibers: [%{runtime: recovered}]}} = Poller.cached_fiber_documents(poller)
      refute recovered.identity_pending
      refute Map.has_key?(recovered, :identity_error)
      refute recovered[:phase] == "working"
      # A timeout/callback from an earlier attempt cannot unbind acquired identity.
      send(poller, {:identity_capture_failed, id, worker.identity_token, "late timeout"})
      send(poller, {:captured_session, id, worker.identity_token, "stale", [felt_store: root]})
      assert Poller.session_uuid(poller, id) == uuid
    end
  end

  @tag :timing
  test "a worker whose transcript says nothing is known by the terminal its hooks name" do
    id = "tests/known-by-hooks"
    root = MockRunner.felt_root()
    Env.put_env("SHUTTLE_PI_SESSIONS_DIR", Path.join(root, "pi-sessions"))
    Env.put_app_env(:session_capture_timeout_ms, 25)
    Env.put_app_env(:session_capture_poll_ms, 5)
    Env.put_app_env(:session_capture_give_up_ms, 0)
    Env.put_env("SHUTTLE_STORES", root)
    session = FiberUid.session(id)
    dispatched_at = DateTime.utc_now()
    now = DateTime.to_unix(dispatched_at, :millisecond) + 1

    started = %{
      "type" => "session_start",
      "sessionId" => "pi-by-hooks",
      "timestamp" => now,
      "harness" => "pi",
      "tmuxSession" => session,
      "receiverPid" => 4242,
      "receiverBirth" => "boot:1"
    }

    binding = Shuttle.SessionBinding.apply_event(Shuttle.SessionBinding.new(), started, now)
    Env.put_app_env(:session_bindings_source, fn -> binding end)
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(id, """
    kind: oneshot
    agent: pi-luna
    project_dir: #{root}
    runtime:
      dispatched_at: #{DateTime.to_iso8601(dispatched_at)}
    """)

    MockRunner.add_tmux_session(session)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    assert_eventually(fn -> assert Poller.session_uuid(poller, id) == "pi-by-hooks" end)
  end

  @tag :timing
  test "a worker whose session is never captured has its standing run concluded" do
    id = "tests/never-captured"
    root = MockRunner.felt_root()
    Env.put_env("SHUTTLE_PI_SESSIONS_DIR", Path.join(root, "pi-sessions"))
    Env.put_app_env(:session_capture_timeout_ms, 25)
    Env.put_app_env(:session_capture_poll_ms, 5)
    Env.put_app_env(:session_capture_retry_ms, 50)
    Env.put_app_env(:session_capture_give_up_ms, 200)
    Env.put_env("SHUTTLE_STORES", root)
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(id, """
    kind: standing
    agent: pi-luna
    project_dir: #{root}
    schedule:
      expr: "0 9 * * *"
      tz: Europe/Paris
    runtime:
      dispatched_at: #{DateTime.to_iso8601(DateTime.utc_now())}
    """)

    session = FiberUid.session(id)
    MockRunner.add_tmux_session(session)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)

    assert_eventually(fn ->
      assert :sys.get_state(poller).running == %{}
    end)

    assert Enum.any?(MockRunner.commands(), fn {cmd, args} ->
             cmd == "tmux" and "kill-session" in args and Enum.any?(args, &(&1 =~ session))
           end)

    assert Enum.any?(MockRunner.commands(), fn {cmd, args} ->
             cmd == "shuttle" and "conclude-run" in args
           end)

    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "handed_off_at"])
    assert {:ok, %{fibers: [entry]}} = Poller.cached_fiber_documents(poller)
    assert entry.dispatch_error =~ "without its session"
    assert entry.dispatch_error =~ "timed out"
  end

  test "a worker stalled at the folder-trust prompt reads as blocked until its transcript appears" do
    id = "tests/trust-stall"
    root = MockRunner.felt_root()
    projects = Path.join(root, "claude-projects")
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", projects)
    Env.put_app_env(:start_stall_ms, 0)
    uuid = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f"
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: #{uuid}\n  dispatched_at: #{DateTime.to_iso8601(DateTime.utc_now())}\n"
    )

    MockRunner.add_tmux_session(FiberUid.session(id))

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert {:ok, %{fibers: [%{fiber: fiber, runtime: runtime}]}} =
             Poller.cached_fiber_documents(poller)

    assert runtime.state == "blocked"
    assert runtime.launch_error =~ "startup prompt"
    assert Shuttle.Lifecycle.turn(fiber, true, runtime, nil, 0) == "blocked"

    # A transcript left by an earlier run of the conversation is no sign
    # that this launch began its first turn.
    transcript = Path.join([projects, "-work", "#{uuid}.jsonl"])
    File.mkdir_p!(Path.dirname(transcript))
    File.write!(transcript, "{}\n")
    File.touch!(transcript, System.os_time(:second) - 86_400)
    sync_poll_cycle!(poller)

    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "blocked"

    File.touch!(transcript)
    sync_poll_cycle!(poller)

    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "running"
    refute runtime.launch_error
  end

  # 5 Dec 2026: wire-rorqual-to-amundsen-4747 sat at Claude Code's folder-trust
  # dialog on rorqual until a human could reach its terminal.
  test "the daemon answers a new worker's folder-trust dialog (rorqual, 5 Dec)" do
    id = "tests/trust-answered"
    root = MockRunner.felt_root()
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", Path.join(root, "claude-projects"))
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: 0d5e2c1a-7b3f-4e8a-9c6d-1f2e3a4b5c6d\n  dispatched_at: #{DateTime.to_iso8601(DateTime.utc_now())}\n"
    )

    session = FiberUid.session(id)
    MockRunner.add_tmux_session(session)
    dialog = File.read!(Path.expand("../fixtures/claude/folder-trust-screen.txt", __DIR__))
    MockRunner.set_screen(dialog)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    keys = fn ->
      for {"tmux", ["send-keys", "-t", "=" <> target | keys]} <- MockRunner.commands(),
          target == session <> ":",
          do: keys
    end

    assert_eventually(fn -> assert keys.() != [] end)
    assert Enum.uniq(keys.()) == [["Down", "Enter"]]

    # Some versions of Claude Code write the footer in lower case.
    MockRunner.set_screen(String.replace(dialog, "Enter to confirm", "enter to confirm"))
    capitalized = length(keys.())
    sync_poll_cycle!(poller)
    assert_eventually(fn -> assert length(keys.()) > capitalized end)

    # Not before the deadline: answering is not a stall.
    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "running"

    # A dialog scrolled above the composer is history, not a question.
    MockRunner.set_screen(dialog <> "\n❯ say hi\n\n⏺ Hi.\n\n❯ \n")
    answered = length(keys.())
    sync_poll_cycle!(poller)
    sync_poll_cycle!(poller)
    assert length(keys.()) == answered
  end

  # 19 Dec 2026: Claude Code 2.1.353 reworded the question, and a worker in
  # rorqual's home folder, which is never trusted for longer than a session,
  # stalled unanswered with nothing in the log.
  test "the folder-trust dialog is answered by its options, however it is worded" do
    home = File.read!(Path.expand("../fixtures/claude/home-trust-screen.txt", __DIR__))
    options = " ❯ No, exit\n   Yes, I trust this folder\n"
    assert home =~ options
    answer = &Shuttle.Harness.Claude.startup_answer/1
    with_options = &String.replace(home, options, &1)

    assert answer.(home) == [:down, :enter]
    assert answer.(home <> "\n Update available: 2.1.400\n") == [:down, :enter]
    assert answer.(String.replace(home, "confirm · esc", "confirm ·\n esc")) == [:down, :enter]
    assert answer.(with_options.("   No, exit\n ❯ Yes, I trust this folder\n")) == [:enter]
    assert answer.(with_options.(" ❯ Yes, I trust this folder\n   No, exit\n")) == [:enter]
    assert answer.(with_options.("   Yes, I trust this folder\n ❯ No, exit\n")) == [:up, :enter]

    assert answer.(with_options.(" ❯ 1. No, exit\n   2. Yes, I trust this folder\n")) == [
             :down,
             :enter
           ]

    # Consent the project_dir does not imply is left to the human.
    assert answer.(with_options.(" ❯ No, exit\n   Yes, I accept\n")) == []
    assert answer.(home <> "\n❯ \n") == []
  end

  test "a stall at a prompt the daemon does not answer logs the screen once" do
    id = "tests/stall-logged"
    root = MockRunner.felt_root()
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", Path.join(root, "claude-projects"))
    Env.put_app_env(:start_stall_ms, 0)
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: 5c0a7b1e-2d3f-4a6b-8c9d-0e1f2a3b4c5d\n  dispatched_at: #{DateTime.to_iso8601(DateTime.utc_now())}\n"
    )

    session = FiberUid.session(id)
    MockRunner.add_tmux_session(session)
    MockRunner.set_screen("Choose a theme\n\n❯ 1. Dark mode\n")

    captures = fn ->
      Enum.count(MockRunner.commands(), &match?({"tmux", ["capture-pane" | _]}, &1))
    end

    log =
      ExUnit.CaptureLog.capture_log(fn ->
        {:ok, poller} =
          start_poller!(
            runner: MockRunner,
            own_host_id: "test-host",
            poll_interval_ms: 60_000,
            max_concurrent_workers: 0,
            felt_stores: [root]
          )

        settle_poller!(poller)
        sync_poll_cycle!(poller)
        sync_poll_cycle!(poller)
        assert_eventually(fn -> assert captures.() >= 2 end)

        # Other tests' tasks share the supervisor; only this poller's must end.
        assert_eventually(fn ->
          assert Enum.filter(Task.Supervisor.children(Shuttle.TaskSupervisor), fn pid ->
                   {:dictionary, words} = Process.info(pid, :dictionary) || {:dictionary, []}
                   poller in Keyword.get(words, :"$callers", [])
                 end) == []
        end)
      end)

    assert [_, shown] = String.split(log, "first turn in #{session}; its screen shows:")
    assert shown =~ "Choose a theme\n❯ 1. Dark mode"
  end

  @tag :pr53_identity
  test "existing-worker claim repairs missing identity without moving dispatch boundary" do
    id = "tests/claim-missing-identity"
    root = MockRunner.felt_root()
    boundary = "2026-10-10T12:00:00Z"
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: pi-luna\nrole: gardener\nproject_dir: #{root}\nruntime:\n  dispatched_at: #{boundary}\n"
    )

    MockRunner.add_tmux_session(FiberUid.session(id))

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        felt_stores: [root]
      )

    settle_poller!(poller)

    [{_, pending_worker}] = Map.to_list(:sys.get_state(poller).running)
    assert pending_worker.role == "gardener"

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: pi-luna\nrole: reviewer\nproject_dir: #{root}\nruntime:\n  dispatched_at: #{boundary}\n"
    )

    Poller.refresh_document(poller, id)

    assert {:ok, _} =
             Poller.claim_session(poller, id, FiberUid.session(id), session_uuid: "claimed-uuid")

    assert Poller.session_uuid(poller, id) == "claimed-uuid"
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == "claimed-uuid"
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "dispatched_at"]) == boundary

    assert {:ok, _} =
             Poller.claim_session(poller, id, FiberUid.session(id), session_uuid: "different")

    send(poller, {:fallback_started, id, pending_worker.identity_token, [felt_store: root]})
    assert Poller.session_uuid(poller, id) == "claimed-uuid"

    assert [%{"role" => "gardener", "kind" => "claim"}] =
             Enum.filter(Shuttle.SessionLedger.read_since(0), &(&1["session"] == "claimed-uuid"))
  end

  @tag :pr53_successor
  test "adopted CLI persists successor into owning store and rejoins after evidence removal and restart" do
    id = "tests/adopted-successor"
    root = MockRunner.felt_root()
    primary = Path.join(root, "other-store")
    File.mkdir_p!(Path.join(primary, ".felt"))
    boundary = "2026-10-10T12:00:00Z"
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: pi-luna\nruntime:\n  dispatched_at: #{boundary}\n  session_uuid: A\n"
    )

    MockRunner.add_tmux_session(FiberUid.session(id))
    Env.put_app_env(:session_bindings_source, fn -> Shuttle.SessionBinding.new() end)

    Env.put_app_env(:waiting_phases_source, fn ->
      %{
        "A" => %{phase: "working", last_event_at: 1, since: 1},
        "B" => %{phase: "waiting", last_event_at: 2, since: 2}
      }
    end)

    opts = [
      runner: MockRunner,
      own_host_id: "test-host",
      poll_interval_ms: 60_000,
      felt_stores: [primary, root]
    ]

    {:ok, poller} = start_poller!(opts)
    settle_poller!(poller)

    assert {:ok, %{fibers: [%{runtime: %{session_uuid: "A", phase: "working"}}]}} =
             Poller.cached_fiber_documents(poller)

    # This is an adopted worker, not a worker whose dispatch supplied felt_store.
    refute Enum.any?(MockRunner.commands(), fn {cmd, args} ->
             cmd == "tmux" and match?(["new-session" | _], args)
           end)

    now = System.system_time(:millisecond)

    binding =
      Enum.reduce(
        [
          %{
            "sessionId" => "A",
            "type" => "stop",
            "timestamp" => now,
            "harness" => "pi",
            "receiverPid" => 123,
            "receiverBirth" => "receiver"
          },
          %{
            "sessionId" => "B",
            "type" => "session_start",
            "timestamp" => now + 1,
            "harness" => "pi",
            "receiverPid" => 123,
            "receiverBirth" => "receiver"
          }
        ],
        Shuttle.SessionBinding.new(),
        &Shuttle.SessionBinding.apply_event(&2, &1, now)
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)
    sync_poll_cycle!(poller)
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == "B"
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "dispatched_at"]) == boundary

    successor_writes =
      for {"shuttle", ["-C", store, "mark-runtime", ^id | flags]} <- MockRunner.commands(),
          ["--session", "B"] in Enum.chunk_every(flags, 2, 1, :discard),
          do: store

    assert [^root] = successor_writes
    [{_, adopted}] = Map.to_list(:sys.get_state(poller).running)
    assert adopted.felt_store == root
    # Re-adoption keeps the worker's durable dispatch time, not the boot time.
    assert DateTime.to_iso8601(adopted.started_at) == boundary

    assert Enum.any?(
             Shuttle.SessionLedger.read_since(0),
             &(&1["session"] == "B" and &1["kind"] == "resume")
           )

    assert {:ok, %{fibers: [%{runtime: %{session_uuid: "B", phase: "waiting"}}]}} =
             Poller.cached_fiber_documents(poller)

    GenServer.stop(poller)
    # Neither binding projection nor retained anchor evidence knows A -> B anymore.
    Env.put_app_env(:session_bindings_source, fn -> Shuttle.SessionBinding.new() end)

    Env.put_app_env(:waiting_phases_source, fn ->
      %{"B" => %{phase: "waiting", last_event_at: 2, since: 2}}
    end)

    {:ok, restarted} = start_poller!(opts)
    settle_poller!(restarted)
    assert Poller.session_uuid(restarted, id) == "B"

    assert {:ok, %{fibers: [%{runtime: %{session_uuid: "B", phase: "waiting"}}]}} =
             Poller.cached_fiber_documents(restarted)

    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == "B"
  end

  test "poll tick persists successor without changing dispatch boundary" do
    id = "tests/persist-binding"
    MockRunner.set_fiber(id, make_fiber(id))
    MockRunner.set_shuttle(id, oneshot_shuttle() <> "role: gardener\n")

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        felt_stores: [MockRunner.felt_root()]
      )

    sync_poll_cycle!(poller)
    original = get_in(MockRunner.fiber(id), ["shuttle", "runtime"])
    now = System.system_time(:millisecond)

    events = [
      %{
        "sessionId" => original["session_uuid"],
        "type" => "stop",
        "timestamp" => now,
        "harness" => "claude-code",
        "receiverPid" => 10,
        "receiverBirth" => "a"
      },
      %{
        "sessionId" => "successor",
        "type" => "session_start",
        "timestamp" => now + 1,
        "harness" => "claude-code",
        "receiverPid" => 10,
        "receiverBirth" => "a"
      }
    ]

    binding =
      Enum.reduce(
        events,
        Shuttle.SessionBinding.new(),
        &Shuttle.SessionBinding.apply_event(&2, &1, now)
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    MockRunner.set_shuttle(
      id,
      oneshot_shuttle() <>
        "role: reviewer\nruntime:\n  dispatched_at: #{original["dispatched_at"]}\n  session_uuid: #{original["session_uuid"]}\n"
    )

    Poller.refresh_document(poller, id)
    sync_poll_cycle!(poller)
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == "successor"

    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "dispatched_at"]) ==
             original["dispatched_at"]

    assert {:ok, %{fibers: [%{runtime: %{session_uuid: "successor"}}]}} =
             Poller.cached_fiber_documents(poller)

    assert [%{"role" => "gardener", "kind" => "resume"}] =
             Enum.filter(Shuttle.SessionLedger.read_since(0), &(&1["session"] == "successor"))
  end

  test "fallback becomes identity-pending, capture initializes once, and stale capture cannot overwrite" do
    id = "tests/capture-binding"
    MockRunner.set_fiber(id, make_fiber(id))
    MockRunner.set_shuttle(id, oneshot_shuttle())

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        felt_stores: [MockRunner.felt_root()]
      )

    sync_poll_cycle!(poller)
    state = :sys.get_state(poller)
    [{_key, worker}] = Map.to_list(state.running)
    opts = [felt_store: MockRunner.felt_root(), tmux: worker.session, harness: "pi"]
    stale_uuid = get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"])
    now = System.system_time(:millisecond)

    binding =
      Enum.reduce(
        [
          %{
            "sessionId" => stale_uuid,
            "type" => "session_start",
            "timestamp" => now,
            "harness" => "pi",
            "receiverPid" => 3,
            "receiverBirth" => "a"
          },
          %{
            "sessionId" => "stale-successor",
            "type" => "session_start",
            "timestamp" => now + 1,
            "harness" => "pi",
            "receiverPid" => 3,
            "receiverBirth" => "a"
          }
        ],
        Shuttle.SessionBinding.new(),
        &Shuttle.SessionBinding.apply_event(&2, &1, now)
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    Env.put_app_env(:waiting_phases_source, fn ->
      %{
        stale_uuid => %{phase: "waiting", last_event_at: now, since: now},
        "stale-successor" => %{phase: "waiting", last_event_at: now + 1, since: now + 1}
      }
    end)

    MockRunner.set_show_missing(true)
    send(poller, {:fallback_started, id, worker.identity_token, opts})
    await_operations!(poller)
    assert {:ok, %{fibers: [%{runtime: pending}]}} = Poller.cached_fiber_documents(poller)
    assert pending.session_uuid == nil
    assert pending.identity_pending
    assert pending.phase == "identity_pending"
    assert Poller.session_uuid(poller, id) == nil
    sync_poll_cycle!(poller)
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == ""
    send(poller, {:captured_session, id, worker.identity_token, "captured", opts})
    await_operations!(poller)
    assert Poller.session_uuid(poller, id) == "captured"
    send(poller, {:captured_session, id, worker.identity_token, "stale", opts})
    send(poller, {:captured_session, id, make_ref(), "wrong-launch", opts})
    await_operations!(poller)
    assert Poller.session_uuid(poller, id) == "captured"
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == "captured"
  end

  for failure <- [
        :restart_before_fallback,
        :fallback_while_down,
        :clear_write_failure,
        :succession_before_fallback
      ] do
    @tag pr53_fallback_succession: failure == :succession_before_fallback
    @tag fallback_failure: failure
    @tag :pr53_fallback_recovery
    @tag :timing
    test "resume fallback recovers after #{failure}", %{fallback_failure: failure} do
      id = "tests/fallback-#{failure}"
      root = MockRunner.felt_root()
      Env.put_env("SHUTTLE_PI_SESSIONS_DIR", Path.join(root, "pi-sessions"))
      Env.put_app_env(:session_capture_timeout_ms, 25)
      Env.put_app_env(:session_capture_poll_ms, 5)
      Env.put_app_env(:session_capture_retry_ms, 100)
      MockRunner.set_fiber(id, make_fiber(id))

      MockRunner.set_shuttle(
        id,
        "kind: oneshot\nagent: pi-luna\nruntime:\n  session_uuid: predecessor\n  dispatched_at: 2020-01-01T00:00:00Z\n",
        "open"
      )

      opts = [
        runner: IdentityRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        felt_stores: [root]
      ]

      {:ok, first} = start_poller!(opts)
      settle_poller!(first)

      assert {:ok, session} =
               Poller.dispatch_fiber(first, id, force: true, resume_mode: "previous")

      boundary = get_in(MockRunner.fiber(id), ["shuttle", "runtime", "dispatched_at"])

      {"tmux", args} =
        Enum.find(MockRunner.commands(), fn {cmd, args} ->
          cmd == "tmux" and match?(["new-session", "-d", "-s", ^session | _], args)
        end)

      assert [_, signal] = Regex.run(~r/^\s*touch '([^']+)'$/m, File.read!(List.last(args)))

      if failure == :succession_before_fallback do
        now = System.system_time(:millisecond)

        binding =
          Enum.reduce(
            [
              %{
                "sessionId" => "predecessor",
                "type" => "stop",
                "timestamp" => now,
                "harness" => "pi",
                "receiverPid" => 123,
                "receiverBirth" => "receiver"
              },
              %{
                "sessionId" => "successor",
                "type" => "session_start",
                "timestamp" => now + 1,
                "harness" => "pi",
                "receiverPid" => 123,
                "receiverBirth" => "receiver"
              }
            ],
            Shuttle.SessionBinding.new(),
            &Shuttle.SessionBinding.apply_event(&2, &1, now)
          )

        Env.put_app_env(:session_bindings_source, fn -> binding end)
        sync_poll_cycle!(first)
        assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == "successor"
      end

      poller =
        if failure in [
             :restart_before_fallback,
             :fallback_while_down,
             :succession_before_fallback
           ] do
          GenServer.stop(first)
          if failure == :fallback_while_down, do: File.touch!(signal)
          {:ok, restarted} = start_poller!(opts)
          settle_poller!(restarted)

          if failure == :restart_before_fallback,
            do: assert(Poller.session_uuid(restarted, id) == "predecessor")

          restarted
        else
          Env.put_app_env(:identity_clear_fail, true)
          first
        end

      File.touch!(signal)

      assert_eventually(fn ->
        assert Poller.session_uuid(poller, id) == nil

        assert {:ok, %{fibers: [%{runtime: %{phase: "identity_failed", identity_pending: true}}]}} =
                 Poller.cached_fiber_documents(poller)
      end)

      if failure == :clear_write_failure do
        assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) ==
                 "predecessor"

        Env.put_app_env(:identity_clear_fail, false)
      end

      sessions = Shuttle.HarnessPaths.pi_sessions_dir(root)
      File.mkdir_p!(sessions)

      header = %{
        "type" => "session",
        "id" => "fresh-fallback",
        "cwd" => root,
        "timestamp" => boundary
      }

      File.write!(
        Path.join(sessions, "fallback.jsonl"),
        Jason.encode!(header) <> "\nFiber: #{id}\n"
      )

      assert_eventually(fn -> assert Poller.session_uuid(poller, id) == "fresh-fallback" end)

      assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) ==
               "fresh-fallback"

      assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "dispatched_at"]) == boundary
      GenServer.stop(poller)
      {:ok, last} = start_poller!(opts)
      settle_poller!(last)
      assert Poller.session_uuid(last, id) == "fresh-fallback"
    end
  end

  test "failed Pi resume signal clears identity and captures the fresh fallback" do
    id = "tests/pi-fallback"
    root = MockRunner.felt_root()
    Env.put_env("SHUTTLE_PI_SESSIONS_DIR", Path.join(root, "pi-sessions"))
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: pi-luna\nruntime:\n  session_uuid: resume-target\n  dispatched_at: 2020-01-01T00:00:00Z\n",
      "open"
    )

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        felt_stores: [root]
      )

    sync_poll_cycle!(poller)

    assert {:ok, session} =
             Poller.dispatch_fiber(poller, id, force: true, resume_mode: "previous")

    {"tmux", spawn_args} =
      Enum.find(MockRunner.commands(), fn {command, args} ->
        command == "tmux" and match?(["new-session", "-d", "-s", ^session | _], args)
      end)

    script = File.read!(List.last(spawn_args))
    assert [_, signal] = Regex.run(~r/^\s*touch '([^']+)'$/m, script)
    assert {:ok, %{mode: mode}} = File.stat(Path.dirname(signal))
    assert Bitwise.band(mode, 0o777) == 0o700
    assert wait_until(fn -> Poller.session_uuid(poller, id) == "resume-target" end)
    File.touch!(signal)
    assert wait_until(fn -> Poller.session_uuid(poller, id) == nil end)
    assert {:ok, %{fibers: [%{runtime: pending}]}} = Poller.cached_fiber_documents(poller)
    assert pending.identity_pending
    assert pending.phase == "identity_pending"
    sessions = Shuttle.HarnessPaths.pi_sessions_dir(root)
    File.mkdir_p!(sessions)

    header = %{
      "type" => "session",
      "id" => "fallback-uuid",
      "cwd" => root,
      "timestamp" => DateTime.to_iso8601(DateTime.utc_now())
    }

    File.write!(
      Path.join(sessions, "fallback.jsonl"),
      Jason.encode!(header) <> "\nFiber: #{id}\nFiber: pi-fallback\n"
    )

    assert wait_until(fn -> Poller.session_uuid(poller, id) == "fallback-uuid" end)
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == "fallback-uuid"

    # The launch-scoped signal survives daemon death; a captured UUID no longer matches its predecessor.
    assert File.exists?(signal)
  end

  test "boot adoption recovers prepared session_uuid instead of predecessor's after restart" do
    id = "tests/prepared-restart-uuid"
    root = MockRunner.felt_root()
    projects = Path.join(root, "claude-projects")
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", projects)
    Env.put_app_env(:start_stall_ms, 0)

    old_uuid = "70664701-1bea-4943-bf10-5d540df16485"
    new_uuid = "64482b6a-0464-4f85-92f7-25bb6dc3286f"
    now = DateTime.utc_now()
    old_dispatched = DateTime.to_iso8601(DateTime.add(now, -3600, :second))
    new_dispatched = DateTime.to_iso8601(now)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: #{old_uuid}\n  dispatched_at: #{old_dispatched}\n  handed_off_at: #{DateTime.to_iso8601(DateTime.add(now, -60, :second))}\n"
    )

    session = FiberUid.session(id)
    script = Path.join(root, "shuttle-run-#{session}.42.sh")
    File.write!(script, "sleep 300")

    facts = %{
      "intent" => "fresh",
      "session_uuid" => new_uuid,
      "dispatched_at" => new_dispatched,
      "run_id" => "adhoc-123",
      "harness" => "claude-code"
    }

    assert :ok = Shuttle.Terminal.LaunchAttempts.record(session, script, %{"dispatch" => facts})
    MockRunner.add_tmux_session(session)
    MockRunner.set_ps_result({"812 1 bash -l #{script}\n", 0})

    # Predecessor transcript predates dispatch; new worker transcript is fresh.
    old_transcript = Path.join([projects, "-work", "#{old_uuid}.jsonl"])
    new_transcript = Path.join([projects, "-work", "#{new_uuid}.jsonl"])
    File.mkdir_p!(Path.dirname(old_transcript))
    File.write!(old_transcript, "{}\n")
    File.touch!(old_transcript, System.os_time(:second) - 3600)
    File.write!(new_transcript, "{}\n")
    File.touch!(new_transcript)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert Poller.session_uuid(poller, id) == new_uuid
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == new_uuid
    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "running"
    refute runtime.launch_error
  end

  test "adopted worker with stale predecessor session_uuid reconciles from terminal session_start (including renamed leaf)" do
    id = "tests/renamed-superfan"
    root = MockRunner.felt_root()
    projects = Path.join(root, "claude-projects")
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", projects)
    Env.put_app_env(:start_stall_ms, 0)

    old_uuid = "70664701-1bea-4943-bf10-5d540df16485"
    new_uuid = "64482b6a-0464-4f85-92f7-25bb6dc3286f"
    now = DateTime.utc_now()
    now_ms = DateTime.to_unix(now, :millisecond)
    dispatched = DateTime.to_iso8601(now)

    fiber = make_fiber(id)
    uid = fiber["uid"]
    old_leaf_session = "superfan-#{uid}-shuttle"

    MockRunner.set_fiber(id, fiber)

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: #{old_uuid}\n  dispatched_at: #{dispatched}\n"
    )

    MockRunner.add_tmux_session(old_leaf_session)

    # Predecessor transcript predates dispatch.
    old_transcript = Path.join([projects, "-work", "#{old_uuid}.jsonl"])
    File.mkdir_p!(Path.dirname(old_transcript))
    File.write!(old_transcript, "{}\n")
    File.touch!(old_transcript, System.os_time(:second) - 3600)

    binding =
      Shuttle.SessionBinding.apply_event(
        Shuttle.SessionBinding.new(),
        %{
          "type" => "session_start",
          "sessionId" => new_uuid,
          "timestamp" => now_ms + 1_500,
          "tmuxSession" => old_leaf_session,
          "harness" => "claude-code",
          "receiverPid" => 4100,
          "receiverBirth" => "birth-new"
        },
        now_ms + 2_000
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    Env.put_app_env(:waiting_phases_source, fn ->
      %{
        "#{new_uuid}" => %{phase: "working", last_event_at: now_ms + 2_000, since: now_ms + 2_000}
      }
    end)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert Poller.session_uuid(poller, id) == new_uuid
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == new_uuid
    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "running"
    refute runtime.launch_error
  end

  test "adopted Rex worker with empty tmuxSession reconciles from descendant receiverPid session_start" do
    id = "tests/rex-empty-tmux-reconcile"
    root = MockRunner.felt_root()
    projects = Path.join(root, "claude-projects")
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", projects)
    Env.put_app_env(:start_stall_ms, 0)

    old_uuid = "70664701-1bea-4943-bf10-5d540df16485"
    new_uuid = "64482b6a-0464-4f85-92f7-25bb6dc3286f"
    other_uuid = "99999999-0464-4f85-92f7-25bb6dc3286f"
    now = DateTime.utc_now()
    now_ms = DateTime.to_unix(now, :millisecond)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: #{old_uuid}\n  dispatched_at: #{DateTime.to_iso8601(now)}\n"
    )

    session = FiberUid.session(id)
    script = Path.join(root, "shuttle-run-#{session}.99.sh")
    MockRunner.add_tmux_session(session)

    MockRunner.set_ps_result({
      "812 1 bash -l #{script}\n28902 812 claude --session-id #{new_uuid}\n99999 1 claude --session-id #{other_uuid}\n",
      0
    })

    binding =
      Enum.reduce(
        [
          %{
            "type" => "session_start",
            "sessionId" => new_uuid,
            "timestamp" => now_ms + 1_500,
            "tmuxSession" => "",
            "harness" => "claude-code",
            "receiverPid" => 28_902,
            "receiverBirth" => "birth-live"
          },
          %{
            "type" => "session_start",
            "sessionId" => other_uuid,
            "timestamp" => now_ms + 2_000,
            "tmuxSession" => "",
            "harness" => "claude-code",
            "receiverPid" => 99_999,
            "receiverBirth" => "birth-other"
          }
        ],
        Shuttle.SessionBinding.new(),
        &Shuttle.SessionBinding.apply_event(&2, &1, now_ms + 3_000)
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    Env.put_app_env(:waiting_phases_source, fn ->
      %{
        "#{new_uuid}" => %{phase: "working", last_event_at: now_ms + 2_500, since: now_ms + 2_500}
      }
    end)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert Poller.session_uuid(poller, id) == new_uuid
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == new_uuid
    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "running"
    refute runtime.launch_error
  end

  test "bare session_start without turn activity or transcript still triggers start-stall" do
    id = "tests/bare-session-start-stall"
    root = MockRunner.felt_root()
    projects = Path.join(root, "claude-projects")
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", projects)
    Env.put_app_env(:start_stall_ms, 0)

    uuid = "33333333-4444-4555-8666-777777777777"
    now = DateTime.utc_now()
    now_ms = DateTime.to_unix(now, :millisecond)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: #{uuid}\n  dispatched_at: #{DateTime.to_iso8601(now)}\n"
    )

    session = FiberUid.session(id)
    MockRunner.add_tmux_session(session)

    # A bare session_start after launch without any turn event or transcript does not clear start-stall.
    binding =
      Shuttle.SessionBinding.apply_event(
        Shuttle.SessionBinding.new(),
        %{
          "type" => "session_start",
          "sessionId" => uuid,
          "timestamp" => now_ms + 500,
          "tmuxSession" => session,
          "harness" => "claude-code",
          "receiverPid" => 4100,
          "receiverBirth" => "birth-bare"
        },
        now_ms + 1_000
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)
    Env.put_app_env(:waiting_phases_source, fn -> %{} end)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "blocked"
    assert runtime.launch_error =~ "startup prompt"
  end

  test "antigravity worker is not mis-bound to subagent session_start by latest_launch" do
    id = "tests/agy-subagent-isolation"
    root = MockRunner.felt_root()
    now = DateTime.utc_now()
    now_ms = DateTime.to_unix(now, :millisecond)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: agy-neon\nruntime:\n  dispatched_at: #{DateTime.to_iso8601(now)}\n"
    )

    session = FiberUid.session(id)
    script = Path.join(root, "shuttle-run-#{session}.77.sh")
    MockRunner.add_tmux_session(session)
    MockRunner.set_ps_result({"812 1 bash -l #{script}\n19932 812 agy\n", 0})

    binding =
      Enum.reduce(
        [
          %{
            "type" => "session_start",
            "sessionId" => "agy-main-conv",
            "timestamp" => now_ms + 1_000,
            "tmuxSession" => "",
            "harness" => "antigravity",
            "receiverPid" => 19_932,
            "receiverBirth" => "birth-agy"
          },
          %{
            "type" => "session_start",
            "sessionId" => "agy-subagent-conv",
            "timestamp" => now_ms + 2_000,
            "tmuxSession" => "",
            "harness" => "antigravity",
            "receiverPid" => 19_932,
            "receiverBirth" => "birth-agy"
          }
        ],
        Shuttle.SessionBinding.new(),
        &Shuttle.SessionBinding.apply_event(&2, &1, now_ms + 3_000)
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert Poller.session_uuid(poller, id) == nil
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == nil
  end

  test "boot adoption preserves /clear session_uuid across restart when LaunchAttempts still holds initial dispatch" do
    id = "tests/clear-preserved-on-restart"
    root = MockRunner.felt_root()
    projects = Path.join(root, "claude-projects")
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", projects)

    initial_uuid = "11111111-1111-4111-8111-111111111111"
    cleared_uuid = "22222222-2222-4222-8222-222222222222"
    dispatched = DateTime.to_iso8601(DateTime.utc_now())

    MockRunner.set_fiber(id, make_fiber(id))

    # Disk already holds the /clear successor UUID at the same dispatched_at boundary.
    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: #{cleared_uuid}\n  dispatched_at: #{dispatched}\n"
    )

    session = FiberUid.session(id)
    script = Path.join(root, "shuttle-run-#{session}.55.sh")
    File.write!(script, "sleep 300")

    facts = %{
      "intent" => "fresh",
      "session_uuid" => initial_uuid,
      "dispatched_at" => dispatched,
      "run_id" => "adhoc-clear",
      "harness" => "claude-code"
    }

    assert :ok = Shuttle.Terminal.LaunchAttempts.record(session, script, %{"dispatch" => facts})
    MockRunner.add_tmux_session(session)
    MockRunner.set_ps_result({"812 1 bash -l #{script}\n", 0})

    cleared_transcript = Path.join([projects, "-work", "#{cleared_uuid}.jsonl"])
    File.mkdir_p!(Path.dirname(cleared_transcript))
    File.write!(cleared_transcript, "{}\n")
    File.touch!(cleared_transcript)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert Poller.session_uuid(poller, id) == cleared_uuid
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == cleared_uuid
  end

  test "genuinely stalled worker with only pre-dispatch session_start still reads as blocked" do
    id = "tests/stalled-after-predecessor-start"
    root = MockRunner.felt_root()
    projects = Path.join(root, "claude-projects")
    Env.put_env("SHUTTLE_CLAUDE_PROJECTS_DIR", projects)
    Env.put_app_env(:start_stall_ms, 0)

    old_uuid = "70664701-1bea-4943-bf10-5d540df16485"
    fresh_uuid = "11111111-2222-4333-8444-555555555555"
    now = DateTime.utc_now()
    now_ms = DateTime.to_unix(now, :millisecond)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: claude-sonnet\nruntime:\n  session_uuid: #{fresh_uuid}\n  dispatched_at: #{DateTime.to_iso8601(now)}\n"
    )

    session = FiberUid.session(id)
    MockRunner.add_tmux_session(session)

    # Only a predecessor session_start before dispatched_at — no start since launch.
    binding =
      Shuttle.SessionBinding.apply_event(
        Shuttle.SessionBinding.new(),
        %{
          "type" => "session_start",
          "sessionId" => old_uuid,
          "timestamp" => now_ms - 60_000,
          "tmuxSession" => session,
          "harness" => "claude-code",
          "receiverPid" => 4100,
          "receiverBirth" => "birth-old"
        },
        now_ms
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert Poller.session_uuid(poller, id) == fresh_uuid
    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "blocked"
    assert runtime.launch_error =~ "startup prompt"
  end

  test "quiet Antigravity resume stays idle instead of blocked, including across daemon restart" do
    id = "tests/agy-quiet-resume"
    root = MockRunner.felt_root()
    brain = Path.join(root, "agy-brain")
    Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", brain)
    Env.put_app_env(:start_stall_ms, 0)

    old_uuid = "978ae455-4a4d-40bb-8a40-192b7fec1449"
    now = DateTime.utc_now()
    old_ms = DateTime.to_unix(DateTime.add(now, -3600, :second), :millisecond)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: agy-neon\nproject_dir: #{root}\nruntime:\n  session_uuid: #{old_uuid}\n  dispatched_at: #{DateTime.to_iso8601(DateTime.add(now, -3600, :second))}\n"
    )

    old_transcript =
      Path.join([brain, old_uuid, ".system_generated", "logs", "transcript_full.jsonl"])

    File.mkdir_p!(Path.dirname(old_transcript))
    File.write!(old_transcript, "{}\n")
    File.touch!(old_transcript, System.os_time(:second) - 3600)

    # Prior session ended its turn cleanly and is waiting on the human.
    Env.put_app_env(:waiting_phases_source, fn ->
      %{old_uuid => %{phase: "waiting", last_event_at: old_ms, since: old_ms}}
    end)

    opts = [
      runner: MockRunner,
      own_host_id: "test-host",
      poll_interval_ms: 60_000,
      felt_stores: [root]
    ]

    {:ok, first} = start_poller!(opts)
    sync_poll_cycle!(first)
    sync_poll_cycle!(first)

    session = FiberUid.session(id)
    assert {:ok, %{"quiet" => true}} = Shuttle.Terminal.LaunchAttempts.get(session)
    assert {:ok, %{fibers: [%{runtime: runtime} = doc]}} = Poller.cached_fiber_documents(first)
    assert runtime.state == "running"
    refute runtime.launch_error
    assert doc.turn == "idle"

    # Restart the daemon; adoption must preserve quiet_resume even after finish_dispatch.
    GenServer.stop(first)
    {:ok, second} = start_poller!(Keyword.put(opts, :max_concurrent_workers, 0))
    settle_poller!(second)
    sync_poll_cycle!(second)

    assert {:ok, %{fibers: [%{runtime: runtime2} = doc2]}} = Poller.cached_fiber_documents(second)
    assert runtime2.state == "running"
    refute runtime2.launch_error
    assert doc2.turn == "idle"
  end

  test "prompted Antigravity resume that forks a fresh conversation reconciles via binding and ignores subagents" do
    id = "tests/agy-forked-resume"
    root = MockRunner.felt_root()
    brain = Path.join(root, "agy-brain")
    Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", brain)
    Env.put_app_env(:start_stall_ms, 0)

    old_uuid = "58473d43-1111-4222-8333-444455556666"
    subagent_uuid = "subagent-1111-4222-8333-444455556666"
    forked_uuid = "3a941574-1111-4222-8333-444455556666"
    now = DateTime.utc_now()
    now_ms = DateTime.to_unix(now, :millisecond)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: agy-neon\nproject_dir: #{root}\nruntime:\n  session_uuid: #{old_uuid}\n  dispatched_at: #{DateTime.to_iso8601(now)}\n"
    )

    session = FiberUid.session(id)
    script = Path.join(root, "shuttle-run-#{session}.42.sh")
    File.write!(script, "sleep 300")
    assert :ok = Shuttle.Terminal.LaunchAttempts.record(session, script, %{})
    MockRunner.add_tmux_session(session)

    MockRunner.set_ps_result(
      {"812 1 bash -l #{script}\n901 812 agy --conversation #{old_uuid}\n", 0}
    )

    # Predecessor transcript predates the resume.
    old_transcript =
      Path.join([brain, old_uuid, ".system_generated", "logs", "transcript_full.jsonl"])

    File.mkdir_p!(Path.dirname(old_transcript))
    File.write!(old_transcript, "{}\n")
    File.touch!(old_transcript, System.os_time(:second) - 3600)

    # Subagent starts earlier in the same receiver PID and even quotes Fiber: <id> on step 2,
    # but NOT in its initial prompt (line 1). Forked resume carries Fiber: <id> on line 1.
    sub_transcript =
      Path.join([brain, subagent_uuid, ".system_generated", "logs", "transcript_full.jsonl"])

    File.mkdir_p!(Path.dirname(sub_transcript))

    File.write!(
      sub_transcript,
      Jason.encode!(%{"content" => "Investigate subagent task"}) <>
        "\n" <>
        Jason.encode!(%{"content" => "Copied parent context: Fiber: #{id}"}) <> "\n"
    )

    forked_transcript =
      Path.join([brain, forked_uuid, ".system_generated", "logs", "transcript_full.jsonl"])

    File.mkdir_p!(Path.dirname(forked_transcript))

    File.write!(
      forked_transcript,
      Jason.encode!(%{"content" => "Mode: resume\nFiber: #{id}\nContinue."}) <> "\n"
    )

    binding =
      Enum.reduce(
        [
          %{
            "type" => "session_start",
            "harness" => "antigravity",
            "sessionId" => subagent_uuid,
            "tmuxSession" => "",
            "receiverPid" => 901,
            "receiverBirth" => "birth-agy",
            "timestamp" => now_ms + 500
          },
          %{
            "type" => "session_start",
            "harness" => "antigravity",
            "sessionId" => forked_uuid,
            "tmuxSession" => "",
            "receiverPid" => 901,
            "receiverBirth" => "birth-agy",
            "timestamp" => now_ms + 1_000
          }
        ],
        Shuttle.SessionBinding.new(),
        &Shuttle.SessionBinding.apply_event(&2, &1, now_ms + 2_000)
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    Env.put_app_env(:waiting_phases_source, fn ->
      %{forked_uuid => %{phase: "working", last_event_at: now_ms + 2_000, since: now_ms + 1_000}}
    end)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert Poller.session_uuid(poller, id) == forked_uuid
    assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == forked_uuid
    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "running"
    refute runtime.launch_error
  end

  test "prompted Antigravity resume with only a subagent session_start still reads as blocked" do
    id = "tests/agy-stalled-resume"
    root = MockRunner.felt_root()
    brain = Path.join(root, "agy-brain")
    Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", brain)
    Env.put_app_env(:start_stall_ms, 0)

    old_uuid = "58473d43-2222-4222-8333-444455556666"
    subagent_uuid = "subagent-2222-4222-8333-444455556666"
    now = DateTime.utc_now()
    now_ms = DateTime.to_unix(now, :millisecond)

    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: agy-neon\nproject_dir: #{root}\nruntime:\n  session_uuid: #{old_uuid}\n  dispatched_at: #{DateTime.to_iso8601(now)}\n"
    )

    session = FiberUid.session(id)
    MockRunner.add_tmux_session(session)

    old_transcript =
      Path.join([brain, old_uuid, ".system_generated", "logs", "transcript_full.jsonl"])

    File.mkdir_p!(Path.dirname(old_transcript))
    File.write!(old_transcript, "{}\n")
    File.touch!(old_transcript, System.os_time(:second) - 3600)

    sub_transcript =
      Path.join([brain, subagent_uuid, ".system_generated", "logs", "transcript_full.jsonl"])

    File.mkdir_p!(Path.dirname(sub_transcript))

    File.write!(
      sub_transcript,
      Jason.encode!(%{"content" => "Subagent prompt"}) <>
        "\n" <>
        Jason.encode!(%{"content" => "Mentioning Fiber: #{id} later"}) <> "\n"
    )

    binding =
      Shuttle.SessionBinding.apply_event(
        Shuttle.SessionBinding.new(),
        %{
          "type" => "session_start",
          "harness" => "antigravity",
          "sessionId" => subagent_uuid,
          "tmuxSession" => session,
          "timestamp" => now_ms + 1_000
        },
        now_ms + 2_000
      )

    Env.put_app_env(:session_bindings_source, fn -> binding end)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)

    assert Poller.session_uuid(poller, id) == old_uuid
    assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
    assert runtime.state == "blocked"
    assert runtime.launch_error =~ "startup prompt"
  end

  test "captured session belonging to another running worker is never stolen" do
    root = MockRunner.felt_root()
    parent_id = "tests/bmodes-parent"
    child_id = "tests/bmodes-child"
    parent_uuid = "c128d02b-1111-4111-8111-111111111111"
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    MockRunner.set_fiber(parent_id, make_fiber(parent_id))

    MockRunner.set_shuttle(
      parent_id,
      "kind: oneshot\nagent: agy-neon\nproject_dir: #{root}\nruntime:\n  session_uuid: #{parent_uuid}\n  dispatched_at: #{now}\n"
    )

    MockRunner.set_fiber(child_id, make_fiber(child_id))

    MockRunner.set_shuttle(
      child_id,
      "kind: oneshot\nagent: agy-neon\nproject_dir: #{root}\nruntime:\n  dispatched_at: #{now}\n"
    )

    MockRunner.add_tmux_session(FiberUid.session(parent_id))
    MockRunner.add_tmux_session(FiberUid.session(child_id))

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [root]
      )

    settle_poller!(poller)
    sync_poll_cycle!(poller)
    assert Poller.session_uuid(poller, parent_id) == parent_uuid
    assert Poller.session_uuid(poller, child_id) == nil

    state = :sys.get_state(poller)

    child_worker =
      Enum.find_value(state.running, fn {_k, w} -> if w.fiber_id == child_id, do: w end)

    assert child_worker.identity_token != nil

    send(
      poller,
      {:captured_session, child_id, child_worker.identity_token, parent_uuid, [felt_store: root]}
    )

    settle_poller!(poller)
    assert Poller.session_uuid(poller, child_id) == nil
    assert get_in(MockRunner.fiber(child_id), ["shuttle", "runtime", "session_uuid"]) == nil
    assert Poller.session_uuid(poller, parent_id) == parent_uuid
  end

  describe "an Antigravity worker whose hooks never fire" do
    setup do
      root = MockRunner.felt_root()
      proc = Path.join(root, "proc")
      brain = Path.join(root, "agy-brain")
      File.mkdir_p!(proc)
      Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", brain)
      Env.put_app_env(:proc_root, proc)
      Env.put_app_env(:proc_scan, true)
      Env.put_app_env(:os_type, {:unix, :linux})
      Env.put_app_env(:session_bindings_source, fn -> Shuttle.SessionBinding.new() end)
      Env.put_app_env(:session_capture_timeout_ms, 200)
      Env.put_app_env(:session_capture_poll_ms, 5)
      Env.put_app_env(:session_capture_give_up_ms, 0)
      %{root: root, proc: proc, brain: brain}
    end

    test "is known by the conversation its process holds, and follows a /resume", context do
      Env.put_app_env(:session_capture_timeout_ms, 2_000)
      id = "tests/agy-no-hooks"

      [first, second] = [
        "bfe91344-8b04-4498-b258-8366eb524aea",
        "88a87697-d746-4829-920d-dfbe24b67a74"
      ]

      poller = adopt_agy!(context, id, first)
      # The human typed the first line: it names no fiber.
      begin!(context, first, "you there?")

      assert_eventually(fn -> assert Poller.session_uuid(poller, id) == first end)

      begin!(context, second, "an older conversation")
      hold!(context.proc, second)
      sync_poll_cycle!(poller)
      assert Poller.session_uuid(poller, id) == second
      assert get_in(MockRunner.fiber(id), ["shuttle", "runtime", "session_uuid"]) == second
      assert FiberUid.session(id) in MockRunner.tmux_sessions()
    end

    test "is never stopped while its processes do not say", context do
      id = "tests/agy-unreadable"
      poller = adopt_agy!(context, id, :unreadable)

      assert_eventually(fn ->
        assert {:ok, %{fibers: [%{runtime: %{phase: "identity_failed"}}]}} =
                 Poller.cached_fiber_documents(poller)
      end)

      assert FiberUid.session(id) in MockRunner.tmux_sessions()
    end

    @tag :timing
    test "gives way to the other family when Shuttle chose it and it begins nothing", context do
      id = "tests/agy-gives-way"
      MockRunner.set_choice(["agy-neon", "claude-opus"])
      MockRunner.set_fiber(id, make_fiber(id))
      MockRunner.set_shuttle(id, "kind: oneshot\nproject_dir: #{context.root}\n")

      {:ok, poller} =
        start_poller!(
          runner: UnbegunAgyRunner,
          own_host_id: "test-host",
          poll_interval_ms: 60_000,
          max_concurrent_workers: 0,
          felt_stores: [context.root]
        )

      settle_poller!(poller)

      assert {:ok, _} =
               Poller.dispatch_fiber(poller, id, force: true, user_message: "Read Henry's DM")

      assert_eventually(fn ->
        assert [%{agent_id: "claude-opus"}] = Map.values(:sys.get_state(poller).running)
      end)

      launches = Path.join(context.proc, "launches")
      scripts = for name <- File.ls!(launches), do: File.read!(Path.join(launches, name))
      assert length(scripts) == 2

      for agent <- ~w(agy-neon claude-opus),
          do: assert(Enum.any?(scripts, &(&1 =~ "agent=#{agent}" and &1 =~ "Henry")))
    end

    @tag :timing
    test "is started once more when it begins nothing, then reported", context do
      id = "tests/agy-never-began"
      Env.put_app_env(:felt_runner, MockRunner)

      Env.start_scoped!(
        {Shuttle.EventStream,
         name: :unbegun_agy_events,
         events_file: Path.join(context.root, "events.jsonl"),
         poll_interval_ms: 60_000},
        Shuttle.EventStream
      )

      MockRunner.set_fiber(id, make_fiber(id))
      MockRunner.set_shuttle(id, "kind: oneshot\nagent: agy-neon\nproject_dir: #{context.root}\n")

      {:ok, poller} =
        start_poller!(
          runner: UnbegunAgyRunner,
          own_host_id: "test-host",
          poll_interval_ms: 60_000,
          max_concurrent_workers: 0,
          felt_stores: [context.root]
        )

      settle_poller!(poller)

      assert {:ok, _} =
               Poller.dispatch_fiber(poller, id, force: true, user_message: "Read Henry's DM")

      assert_eventually(fn ->
        assert {:ok, %{fibers: [%{dispatch_error: error}]}} =
                 Poller.cached_fiber_documents(poller)

        assert error =~ "never began a conversation"
      end)

      assert :sys.get_state(poller).running == %{}
      assert [first, second] = File.ls!(Path.join(context.proc, "launches"))

      for script <- [first, second],
          do: assert(File.read!(Path.join([context.proc, "launches", script])) =~ "Henry")

      # An agent somebody set is tried again and never swapped.
      for script <- [first, second],
          do: assert(File.read!(Path.join([context.proc, "launches", script])) =~ "agent=agy-neon")

      # Top-level work has no orchestrator to wake, so the human is told, and the
      # message no conversation read waits for the fiber's next worker.
      assert_eventually(fn ->
        said = for {"shuttle", args} <- MockRunner.commands(), do: Enum.join(args, " ")
        assert Enum.any?(said, &(&1 =~ "post" and &1 =~ "never began" and &1 =~ "--to human"))
        assert Enum.any?(said, &(&1 =~ "context-mailbox put" and &1 =~ "Read Henry's DM"))
      end)
    end

    # The vizier's 15:00 post on dapmcw68, 24 December: agy opened twice without
    # a conversation, and the day's occurrence was gone.
    @tag :timing
    test "leaves the occurrence it was started for due", context do
      id = "tests/agy-never-began-standing"
      Env.put_app_env(:felt_runner, MockRunner)
      now = DateTime.utc_now()
      due = DateTime.add(now, -60, :second)
      MockRunner.set_fiber(id, make_fiber(id))

      MockRunner.set_shuttle(id, """
      kind: standing
      agent: agy-neon
      project_dir: #{context.root}
      schedule:
        expr: "0 15 * * *"
        tz: Europe/Paris
      runtime:
        dispatched_at: #{DateTime.to_iso8601(DateTime.add(now, -86_400, :second))}
        handed_off_at: #{DateTime.to_iso8601(DateTime.add(now, -86_000, :second))}
      resolved:
        prev_due: #{DateTime.to_iso8601(due)}
        next_due: #{DateTime.to_iso8601(DateTime.add(due, 86_400, :second))}
      """)

      {:ok, poller} =
        start_poller!(
          runner: UnbegunAgyRunner,
          own_host_id: "test-host",
          poll_interval_ms: 60_000,
          max_concurrent_workers: 5,
          felt_stores: [context.root]
        )

      settle_poller!(poller)

      assert_eventually(fn ->
        assert length(File.ls!(Path.join(context.proc, "launches"))) == 2
        assert :sys.get_state(poller).running == %{}
        runtime = get_in(MockRunner.fiber(id), ["shuttle", "runtime"])
        refute runtime["dispatched_at"]
      end)

      fiber = MockRunner.fiber(id)
      assert Shuttle.Poller.StandingRoles.standing_role_due?(fiber)

      # The cooldown, not the schedule, holds the next try.
      sync_poll_cycle!(poller)
      assert length(File.ls!(Path.join(context.proc, "launches"))) == 2
    end

    test "batched lock scan avoids N*M read_link calls across multiple Antigravity workers",
         context do
      convs =
        for i <- 1..6 do
          hex = String.pad_leading(Integer.to_string(i, 16), 12, "0") |> String.downcase()
          "10000000-0000-4000-8000-#{hex}"
        end

      procs =
        Enum.flat_map(Enum.with_index(convs, 1), fn {conv, i} ->
          id = "tests/agy-batch-#{i}"
          session = FiberUid.session(id)
          sh_pid = 2000 + i * 2
          agy_pid = 2000 + i * 2 + 1
          script = "/tmp/shuttle-run-#{session}.1.sh"

          for {pid, ppid, args} <- [{sh_pid, 1, "bash -l #{script}"}, {agy_pid, sh_pid, "agy -i hi"}] do
            dir = Path.join(context.proc, to_string(pid))
            File.mkdir_p!(Path.join(dir, "fd"))
            File.write!(Path.join(dir, "stat"), "#{pid} (x) S #{ppid} 0 0")
            File.write!(Path.join(dir, "cmdline"), String.replace(args, " ", <<0>>))
          end

          fd_dir = Path.join([context.proc, to_string(agy_pid), "fd"])
          for fd <- 1..15, do: File.ln_s!("/dev/null", Path.join(fd_dir, to_string(fd)))
          File.ln_s!("/home/me/.gemini/antigravity-cli/presence/#{conv}.lock", Path.join(fd_dir, "16"))

          MockRunner.set_fiber(id, make_fiber(id))

          MockRunner.set_shuttle(
            id,
            "kind: oneshot\nagent: agy-neon\nproject_dir: #{context.root}\nruntime:\n  dispatched_at: #{DateTime.to_iso8601(DateTime.utc_now())}\n  session_uuid: #{conv}\n"
          )

          MockRunner.add_tmux_session(session)
          begin!(context, conv, "hello #{i}")

          [
            %{pid: sh_pid, ppid: 1, args: "bash -l #{script}"},
            %{pid: agy_pid, ppid: sh_pid, args: "agy -i hi"}
          ]
        end)

      # Direct batched API: one scan produces all 6 locks; per-worker checks read zero links.
      Code.ensure_loaded!(Shuttle.FS)

      direct_calls =
        count_read_links(self(), context.proc, fn ->
          locked = Shuttle.Harness.Antigravity.locked_conversations(procs, MockRunner)
          assert MapSet.size(locked) == 6

          for {conv, i} <- Enum.with_index(convs, 1) do
            session = FiberUid.session("tests/agy-batch-#{i}")

            assert {:ok, ^conv} =
                     Shuttle.Harness.Antigravity.open_conversation(
                       session: session,
                       fiber_id: "tests/agy-batch-#{i}",
                       runner: MockRunner,
                       procs: {:ok, procs},
                       known: conv,
                       locked: locked
                     )
          end
        end)

      # 6 agy procs x 16 FDs = 96 calls once (instead of 6 * 96 = 576).
      assert direct_calls == 96

      # Poller end-to-end poll cycle also shares one scan across all 6 running workers.
      {:ok, poller} =
        start_poller!(
          runner: MockRunner,
          own_host_id: "test-host",
          poll_interval_ms: 60_000,
          max_concurrent_workers: 0,
          felt_stores: [context.root]
        )

      settle_poller!(poller)
      assert map_size(:sys.get_state(poller).running) == 6

      poll_calls = count_read_links(poller, context.proc, fn -> sync_poll_cycle!(poller) end)
      assert poll_calls == 96
    end
  end

  defp count_read_links(target_pid, prefix, fun) do
    tracer =
      spawn(fn ->
        loop = fn loop, n ->
          receive do
            {:trace, _pid, :call, {Shuttle.FS, :read_link, [path]}} ->
              next = if is_binary(path) and String.starts_with?(path, prefix), do: n + 1, else: n
              loop.(loop, next)

            {:stop, from} ->
              send(from, {:trace_count, n})
          end
        end

        loop.(loop, 0)
      end)

    session_name = :"agy_batch_#{System.unique_integer([:positive])}"
    trace_session = :trace.session_create(session_name, tracer, [])
    :trace.function(trace_session, {Shuttle.FS, :read_link, 1}, true, [:local])
    :trace.process(trace_session, target_pid, true, [:call])

    try do
      fun.()
    after
      :trace.session_destroy(trace_session)
    end

    send(tracer, {:stop, self()})

    receive do
      {:trace_count, count} -> count
    end
  end

  defp adopt_agy!(context, id, conversation) do
    MockRunner.set_fiber(id, make_fiber(id))

    MockRunner.set_shuttle(
      id,
      "kind: oneshot\nagent: agy-neon\nproject_dir: #{context.root}\nruntime:\n  dispatched_at: #{DateTime.to_iso8601(DateTime.utc_now())}\n"
    )

    MockRunner.add_tmux_session(FiberUid.session(id))

    # Nothing in /proc from before the daemon starts: it gives up on a clock.
    unless conversation == :unreadable,
      do: fake_agy!(context.proc, FiberUid.session(id), conversation)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        own_host_id: "test-host",
        poll_interval_ms: 60_000,
        max_concurrent_workers: 0,
        felt_stores: [context.root]
      )

    settle_poller!(poller)
    poller
  end

  # A worker's shell and the agy under it, as /proc shows them.
  @doc false
  def fake_agy!(proc, session, conversation) do
    script = "/tmp/shuttle-run-#{session}.42.sh"

    for {pid, ppid, args} <- [{812, 1, "bash -l #{script}"}, {901, 812, "agy -i hello"}] do
      dir = Path.join(proc, to_string(pid))
      File.mkdir_p!(Path.join(dir, "fd"))
      File.write!(Path.join(dir, "stat"), "#{pid} (x) S #{ppid} 0 0")
      File.write!(Path.join(dir, "cmdline"), String.replace(args, " ", <<0>>))
    end

    if conversation, do: hold!(proc, conversation)
  end

  defp hold!(proc, conversation) do
    fd = Path.join([proc, "901", "fd", "33"])
    File.rm(fd)
    File.ln_s!("/home/me/.gemini/antigravity-cli/presence/#{conversation}.lock", fd)
  end

  defp begin!(context, conversation, text) do
    logs = Path.join([context.brain, conversation, ".system_generated", "logs"])
    File.mkdir_p!(logs)

    step = %{"created_at" => "2026-12-23T19:46:21Z", "type" => "USER_INPUT", "content" => text}
    File.write!(Path.join(logs, "transcript_full.jsonl"), Jason.encode!(step) <> "\n")
  end

  describe "Pi zero-token failed first turn" do
    test "classifies zero-token stopReason=error transcripts as failed and real turns as begun" do
      root = MockRunner.felt_root()
      pi_root = Path.join(root, "pi-sessions")
      dir = Path.join(pi_root, "--work--")
      File.mkdir_p!(dir)
      Env.put_env("SHUTTLE_PI_SESSIONS_DIR", pi_root)

      started = ~U[2026-12-31 20:00:36Z]
      err_id = "01a2cdb0-a8a4-77d9-8318-59622b02e1ca"
      err_path = Path.join(dir, "2026-12-31T20-00-36-521Z_#{err_id}.jsonl")

      error_line =
        Jason.encode!(%{
          "type" => "message",
          "timestamp" => "2026-12-31T20:00:45.999Z",
          "message" => %{
            "role" => "assistant",
            "content" => [],
            "usage" => %{
              "input" => 0,
              "output" => 0,
              "cacheRead" => 0,
              "cacheWrite" => 0,
              "totalTokens" => 0
            },
            "stopReason" => "error",
            "errorMessage" =>
              "OAuth refresh failed for google-ai-ultra: Your Google AI Ultra plan sign-in is no longer valid."
          }
        })

      header = Jason.encode!(%{"type" => "session", "id" => err_id, "cwd" => root})
      File.write!(err_path, header <> "\n" <> error_line <> "\n")

      assert {:failed, msg} = Shuttle.Harness.Pi.first_turn_status(err_id, started, [])
      assert msg =~ "OAuth refresh failed for google-ai-ultra"

      # A later successful assistant turn in the same session flips status to :begun.
      ok_line =
        Jason.encode!(%{
          "type" => "message",
          "timestamp" => "2026-12-31T20:01:10.000Z",
          "message" => %{
            "role" => "assistant",
            "content" => [%{"type" => "text", "text" => "On it."}],
            "usage" => %{"input" => 1200, "output" => 12, "totalTokens" => 1212},
            "stopReason" => "stop"
          }
        })

      File.write!(err_path, ok_line <> "\n", [:append])
      assert :begun = Shuttle.Harness.Pi.first_turn_status(err_id, started, [])

      # A resumed multi-turn session with an earlier successful turn before
      # `started_at` stays :begun even if a later turn errors with zero tokens.
      resumed_started = ~U[2026-12-31 20:05:00Z]

      later_err =
        Jason.encode!(%{
          "type" => "message",
          "timestamp" => "2026-12-31T20:05:10.000Z",
          "message" => %{
            "role" => "assistant",
            "content" => [],
            "usage" => %{"input" => 0, "output" => 0, "totalTokens" => 0},
            "stopReason" => "error",
            "errorMessage" => "transient rate limit"
          }
        })

      File.write!(err_path, later_err <> "\n", [:append])
      assert :begun = Shuttle.Harness.Pi.first_turn_status(err_id, resumed_started, [])
    end

    test "first-try Pi zero-token failure requeues mail and retries fresh without crashing on adopted worker" do
      id = "tests/pi-first-try-fresh"
      uid = FiberUid.for(id)
      root = MockRunner.felt_root()
      pi_root = Path.join(root, "pi-sessions")
      dir = Path.join(pi_root, "--work--")
      File.mkdir_p!(dir)
      Env.put_env("SHUTTLE_PI_SESSIONS_DIR", pi_root)
      Env.put_app_env(:felt_runner, MockRunner)

      now = DateTime.utc_now()
      pi_uuid = "01a2cdb0-dead-4000-8000-000000000002"
      session = FiberUid.session(id)

      MockRunner.set_fiber(id, make_fiber(id, %{"uid" => uid}))

      MockRunner.set_shuttle(
        id,
        "kind: oneshot\nagent: pi-luna\nproject_dir: #{root}\nruntime:\n  dispatched_at: #{DateTime.to_iso8601(now)}\n  session_uuid: #{pi_uuid}\n"
      )

      MockRunner.add_tmux_session(session)

      transcript = Path.join(dir, "2027-01-02T01-00-00-000Z_#{pi_uuid}.jsonl")

      File.write!(
        transcript,
        Jason.encode!(%{"type" => "session", "id" => pi_uuid, "cwd" => root}) <>
          "\n" <>
          Jason.encode!(%{
            "type" => "message",
            "timestamp" => DateTime.to_iso8601(now),
            "message" => %{
              "role" => "assistant",
              "content" => [],
              "usage" => %{"input" => 0, "output" => 0, "totalTokens" => 0},
              "stopReason" => "error",
              "errorMessage" => "OAuth refresh failed for google-ai-ultra"
            }
          }) <> "\n"
      )

      {:ok, poller} =
        start_poller!(
          runner: MockRunner,
          own_host_id: "test-host",
          poll_interval_ms: 60_000,
          max_concurrent_workers: 0,
          felt_stores: [root]
        )

      settle_poller!(poller)
      sync_poll_cycle!(poller)

      # Adopted worker (no manually injected context_harness) was stopped,
      # requeued, and relaunched fresh on second_try rather than resuming pi_uuid.
      assert %{^uid => relaunched} = :sys.get_state(poller).running
      assert relaunched.relaunch[:second_try] == true
      assert relaunched.relaunch[:resume_mode] == "fresh"
      assert relaunched.session_uuid != pi_uuid

      cmds = for {"shuttle", args} <- MockRunner.commands(), do: Enum.join(args, " ")
      assert Enum.any?(cmds, &(&1 =~ "inbox requeue fiber:#{uid} shuttle://test-host/pi/#{pi_uuid}"))
    end

    test "requeues delivered inbox messages and retries when a Pi worker's first turn errors with zero tokens" do
      id = "tests/pi-zero-token-error"
      uid = FiberUid.for(id)
      root = MockRunner.felt_root()
      pi_root = Path.join(root, "pi-sessions")
      dir = Path.join(pi_root, "--work--")
      File.mkdir_p!(dir)
      Env.put_env("SHUTTLE_PI_SESSIONS_DIR", pi_root)
      Env.put_app_env(:felt_runner, MockRunner)

      now = DateTime.utc_now()
      pi_uuid = "01a2cdb0-dead-4000-8000-000000000001"
      session = FiberUid.session(id)

      MockRunner.set_fiber(id, make_fiber(id, %{"uid" => uid}))

      MockRunner.set_shuttle(
        id,
        "kind: oneshot\nagent: pi-luna\nproject_dir: #{root}\nruntime:\n  dispatched_at: #{DateTime.to_iso8601(now)}\n  session_uuid: #{pi_uuid}\n"
      )

      MockRunner.add_tmux_session(session)

      transcript = Path.join(dir, "2027-01-02T01-00-00-000Z_#{pi_uuid}.jsonl")

      File.write!(
        transcript,
        Jason.encode!(%{"type" => "session", "id" => pi_uuid, "cwd" => root}) <> "\n"
      )

      {:ok, poller} =
        start_poller!(
          runner: MockRunner,
          own_host_id: "test-host",
          poll_interval_ms: 60_000,
          max_concurrent_workers: 0,
          felt_stores: [root]
        )

      settle_poller!(poller)

      # Mark this running worker as already on its second_try, then write the
      # zero-token error record so retry_unbegun_worker reports the real error
      # after requeuing delivered mail.
      :sys.replace_state(poller, fn state ->
        worker = Map.put(state.running[uid], :relaunch, second_try: true)
        %{state | running: Map.put(state.running, uid, worker)}
      end)

      File.write!(
        transcript,
        Jason.encode!(%{
          "type" => "message",
          "timestamp" => DateTime.to_iso8601(now),
          "message" => %{
            "role" => "assistant",
            "content" => [],
            "usage" => %{"input" => 0, "output" => 0, "totalTokens" => 0},
            "stopReason" => "error",
            "errorMessage" => "OAuth refresh failed for google-ai-ultra"
          }
        }) <> "\n",
        [:append]
      )

      sync_poll_cycle!(poller)

      assert :sys.get_state(poller).running == %{}

      assert {:ok, %{fibers: [%{dispatch_error: error}]}} =
               Poller.cached_fiber_documents(poller)

      assert error =~ "first turn failed with zero tokens"
      assert error =~ "OAuth refresh failed for google-ai-ultra"

      cmds = for {"shuttle", args} <- MockRunner.commands(), do: Enum.join(args, " ")
      assert Enum.any?(cmds, &(&1 =~ "inbox requeue fiber:#{uid} shuttle://test-host/pi/#{pi_uuid}"))
    end
  end

  describe "withdrawing stale unbegun notices" do
    test "cancels pending unbegun-<uid>-<bucket> notice in orchestrator inbox when the thread begins" do
      parent_id = "tests/unbegun-parent"
      parent_uid = FiberUid.for(parent_id)
      child_id = "tests/unbegun-parent/child"
      child_uid = FiberUid.for(child_id)
      root = MockRunner.felt_root()
      Env.put_app_env(:felt_runner, MockRunner)

      parent_entry = %{
        felt_store: root,
        fiber: %{
          "id" => parent_id,
          "slug" => parent_id,
          "uid" => parent_uid,
          "status" => "active",
          "shuttle" => %{"host" => "test-host", "kind" => "oneshot"}
        }
      }

      child_entry = %{
        felt_store: root,
        fiber: %{
          "id" => child_id,
          "slug" => child_id,
          "uid" => child_uid,
          "status" => "active",
          "shuttle" => %{
            "host" => "test-host",
            "kind" => "oneshot",
            "thread_parent" => %{"uid" => parent_uid, "slug" => parent_id, "host" => "test-host"}
          }
        }
      }

      worker = %{uid: child_uid, started_at: DateTime.utc_now(), relaunch: []}
      Shuttle.Threads.Results.report_unbegun(worker, "never began", [parent_entry, child_entry])

      assert_eventually(fn ->
        cmds = for {"shuttle", args} <- MockRunner.commands(), do: Enum.join(args, " ")

        assert Enum.any?(
                 cmds,
                 &(&1 =~ "message #{parent_uid}" and &1 =~ "--message-id unbegun-#{child_uid}-")
               )
      end)

      Shuttle.Threads.Results.withdraw_unbegun(child_uid)

      assert_eventually(fn ->
        cmds = for {"shuttle", args} <- MockRunner.commands(), do: Enum.join(args, " ")

        assert Enum.any?(
                 cmds,
                 &(&1 =~ "inbox cancel #{parent_uid} unbegun-#{child_uid}-")
               )
      end)
    end
  end
end
