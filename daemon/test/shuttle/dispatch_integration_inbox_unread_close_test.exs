defmodule Shuttle.DispatchIntegrationInboxUnreadCloseTest do
  # Unread thread-close escalation: an idle active orchestrator with a closed
  # non-standing thread awaiting its review whose `closed_at` is older than the
  # escalation window and newer than the orchestrator's last turn or dispatch
  # starts one fresh session covering every unread close, without interrupting
  # an orchestrator in use or escalating the same close twice.
  use Shuttle.Test.DispatchIntegrationCase, async: true

  alias Shuttle.Threads
  alias Shuttle.Test.Env

  defp thread!(host, parent, slug, outcome \\ nil) do
    assert {_, 0} =
             shuttle([
               "-C",
               host,
               "thread",
               parent,
               "Work on #{slug}",
               "--slug",
               slug,
               "--disabled"
             ])

    id = parent <> "/" <> slug

    if outcome do
      assert {_, 0} = shuttle(["-C", host, "set-outcome", id, "--outcome", outcome, "--local"])
    end

    id
  end

  defp close!(host, id, args \\ []) do
    assert {_, 0} = shuttle(["-C", host, "close", id, "--local" | args])
  end

  defp set_closed_at!(host, id, %DateTime{} = dt),
    do: set_closed_at!(host, id, DateTime.to_iso8601(dt))

  defp set_closed_at!(host, id, iso) when is_binary(iso) do
    path = Path.join([host, ".felt", id, Path.basename(id) <> ".md"])
    text = File.read!(path)

    updated =
      if Regex.match?(~r/^closed-at: .+$/m, text) do
        Regex.replace(~r/^closed-at: .+$/m, text, "closed-at: #{iso}")
      else
        String.replace(text, "status: closed\n", "status: closed\nclosed-at: #{iso}\n",
          global: false
        )
      end

    File.write!(path, updated)
  end

  defp dormant_hub!(
         host,
         id,
         hours_ago \\ 5,
         session_id \\ "12345678-1234-4000-8000-000000000042"
       ) do
    hub = armed(host, id)
    write_dispatch_marker(host, hub, session_id, ago(hours_ago * 3600))
    write_handoff_marker(host, hub, ago(hours_ago * 3600 - 60))
    hub
  end

  defp escalation_note(script) do
    [_, note] = String.split(script, "From shuttle:\n", parts: 2)
    note
  end

  defp oneshot_hub!(host, id, opts \\ []) do
    status = Keyword.get(opts, :status, "active")
    extra = Keyword.get(opts, :extra, "")

    constitution(host, id, """
    status: #{status}
    #{extra}
    shuttle:
      kind: oneshot
      host: test-host
      agent: claude-sonnet
      project_dir: "#{host}"
    """)

    id
  end

  defp wait_phase!(uuid, phase, since_ms) do
    Env.put_app_env(:waiting_phases_source, fn ->
      %{uuid => %{phase: phase, last_event_at: since_ms, since: since_ms}}
    end)
  end

  defp clear_phases! do
    Env.put_app_env(:waiting_phases_source, fn -> %{} end)
  end

  describe "window configuration" do
    test "defaults to three hours and accepts finite nonnegative seconds" do
      Env.delete_env("SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC")
      assert Threads.unread_close_escalation_ms() == 3 * 60 * 60 * 1_000

      for {value, want} <- [
            {"", 3 * 60 * 60 * 1_000},
            {"0", 0},
            {"0.25", 250},
            {"7200", 7_200_000},
            {"10800.0", 10_800_000},
            {"-1", 3 * 60 * 60 * 1_000},
            {"NaN", 3 * 60 * 60 * 1_000},
            {"+Inf", 3 * 60 * 60 * 1_000},
            {"-Inf", 3 * 60 * 60 * 1_000},
            {"1e309", 3 * 60 * 60 * 1_000},
            {"soon", 3 * 60 * 60 * 1_000},
            {" 5 ", 3 * 60 * 60 * 1_000}
          ] do
        Env.put_env("SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC", value)
        assert Threads.unread_close_escalation_ms() == want, "value #{inspect(value)}"
      end
    end
  end

  test "5 Dec UNIONS hub regression: 2-day-idle orchestrator with 3 unread closes and 8 unreviewed threads starts one fresh session and never double-escalates",
       %{host: host} do
    TransportRunner.start!(self())
    hub = oneshot_hub!(host, "unions")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: true)

    # Start the hub's worker, then backdate its dispatch 72 hours ago and
    # restart so the daemon adopts the live session with `started_at` 72 h ago
    # (silent past WaitingTracker's 48 h retention).
    assert {200, _} = post_api("/api/v1/dispatch", %{"fiber_id" => hub, "force" => true})
    assert launches(hub) == 1
    %{session_uuid: old_uuid} = Poller.live_worker(poller, hub)

    # 5 older threads closed 50 hours ago and seen in a turn 49 hours ago.
    for n <- 1..5 do
      t = thread!(host, hub, "older-#{n}", "Older result #{n}.")
      close!(host, t)
      set_closed_at!(host, t, ago(50 * 3600))
    end

    # 3 newer threads closed 40 hours ago while the hub was idle (> 3 h window).
    for {slug, outcome} <- [
          {"alpha", "Alpha shear check converged."},
          {"beta", "Beta covariance agrees to 2%."},
          {"gamma", "Gamma null test passed."}
        ] do
      t = thread!(host, hub, slug, outcome)
      close!(host, t)
      set_closed_at!(host, t, ago(40 * 3600))
    end

    write_dispatch_marker(host, hub, old_uuid, ago(72 * 3600))
    # Last turn was 46 hours ago (inside WaitingTracker's 48 h window): after
    # the 5 older closes, before the 3 newer closes.
    wait_phase!(old_uuid, "waiting", System.system_time(:millisecond) - 46 * 3600 * 1000)

    # Restart under boot quarantine: adopts live worker with started_at = 72 h ago.
    kill_daemon!(poller)
    poller = restart!(host, runner: TransportRunner)

    # Still quarantined: parked, no launch.
    poll!(poller)
    assert launches(hub) == 1

    # Release quarantine: ONE fresh session replaces the idle worker.
    release!(poller)
    assert launches(hub) == 2

    [_, fresh_script] = TransportRunner.launched()
    note = escalation_note(fresh_script)
    assert note =~ "alpha — Alpha shear check converged."
    assert note =~ "beta — Beta covariance agrees to 2%."
    assert note =~ "gamma — Gamma null test passed."
    refute note =~ "older-1 — Older result 1."
    assert note =~ "5 other closed threads also await your review"
    assert fresh_script =~ "## Threads — 8 to review"
    assert note =~ old_uuid

    # Even if the fresh session later sits idle past the window (or the daemon
    # restarts) without tempering those threads, `dispatched_at` is after every
    # `closed_at`, so none of them escalate again.
    %{session_uuid: new_uuid} = Poller.live_worker(poller, hub)
    wait_phase!(new_uuid, "waiting", System.system_time(:millisecond) - 4 * 3600 * 1000)
    poll!(poller)
    assert launches(hub) == 2

    kill_daemon!(poller)
    poller = restart!(host, runner: TransportRunner)
    release!(poller)
    poll!(poller)
    assert launches(hub) == 2
  end

  test "live worker silent past WaitingTracker's 48-hour retention still escalates once",
       %{host: host} do
    TransportRunner.start!(self())
    hub = oneshot_hub!(host, "silent-hub")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    assert launches(hub) == 1
    %{session_uuid: old_uuid} = Poller.live_worker(poller, hub)

    t = thread!(host, hub, "check", "Silent check done.")
    close!(host, t)
    set_closed_at!(host, t, ago(20 * 3600))

    # Dispatched 72 hours ago, WaitingTracker empty (> 48 h silent).
    write_dispatch_marker(host, hub, old_uuid, ago(72 * 3600))
    clear_phases!()
    kill_daemon!(poller)
    poller = restart!(host, runner: TransportRunner)
    release!(poller)

    assert launches(hub) == 2
    [_, script] = TransportRunner.launched()
    assert script =~ "check — Silent check done."
    assert script =~ old_uuid

    poll!(poller)
    assert launches(hub) == 2
  end

  test "never interrupts an orchestrator in use: mid-turn, open task, turn inside window, or freshly launched",
       %{host: host} do
    TransportRunner.start!(self())
    hub = oneshot_hub!(host, "hub")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    assert launches(hub) == 1
    %{session_uuid: uuid} = Poller.live_worker(poller, hub)

    # Simulate a worker launched 6 hours ago (adopted on restart) with a thread
    # that closed 3.5 hours ago.
    t = thread!(host, hub, "fit", "Fit converged.")
    close!(host, t)
    set_closed_at!(host, t, ago(210 * 60))
    write_dispatch_marker(host, hub, uuid, ago(6 * 3600))
    now_ms = System.system_time(:millisecond)

    # 1. Mid-turn (working): no escalation, even with window = 0.
    Env.put_env("SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC", "0")
    wait_phase!(uuid, "working", now_ms)
    kill_daemon!(poller)
    poller = restart!(host, runner: TransportRunner)
    release!(poller)
    poll!(poller)
    assert launches(hub) == 1

    # 2. Attention prompt: no escalation.
    wait_phase!(uuid, "attention", now_ms)
    poll!(poller)
    assert launches(hub) == 1

    # 3. Idle with an open subagent/task: no escalation.
    tasks = Path.join(host, "claude-tasks")
    Env.put_env("SHUTTLE_CLAUDE_TASKS_DIR", tasks)
    File.mkdir_p!(Path.join(tasks, uuid))

    File.write!(
      Path.join([tasks, uuid, "1.json"]),
      Jason.encode!(%{id: "1", subject: "Running check", status: "in_progress"})
    )

    # A poll under way since before the task was there reads none, and would
    # find the phase below already changed.
    poll!(poller)
    wait_phase!(uuid, "waiting", now_ms - 4 * 3600 * 1000)
    poll!(poller)
    assert launches(hub) == 1
    File.rm_rf!(tasks)

    # 4. Idle, but last turn ended inside the 3-hour window (30 min ago): no escalation.
    Env.delete_env("SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC")
    wait_phase!(uuid, "waiting", now_ms - 30 * 60 * 1000)
    poll!(poller)
    assert launches(hub) == 1

    # 5. Live worker with no hook activity yet within 48 hours is treated as busy.
    clear_phases!()
    poll!(poller)
    assert launches(hub) == 1

    # 6. Idle before the close and past the 3-hour window: escalation fires once.
    wait_phase!(uuid, "waiting", now_ms - 4 * 3600 * 1000)
    poll!(poller)
    assert launches(hub) == 2

    # 7. Freshly launched worker with a recent started_at is never cut even if a
    # stale cached fiber claims an old dispatched_at (same-poll launch protection).
    %{session_uuid: new_uuid} = Poller.live_worker(poller, hub)
    wait_phase!(new_uuid, "waiting", now_ms - 5 * 3600 * 1000)

    stale_fiber = %{
      "id" => hub,
      "shuttle" => %{"runtime" => %{"dispatched_at" => DateTime.to_iso8601(ago(72 * 3600))}}
    }

    assert {:idle, since, ^new_uuid} = Poller.orchestrator_idle_at(poller, stale_fiber)
    assert since >= now_ms - 60_000
  end

  test "review ownership escalates past resting intermediates, and a wholly resting or closed family gets nothing",
       %{host: host} do
    TransportRunner.start!(self())
    hub = dormant_hub!(host, "hub")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    # Resting intermediate hub/blinding and grandchild hub/blinding/annulus.
    blinding = thread!(host, hub, "blinding")
    assert {_, 0} = shuttle(["-C", host, "rest", blinding, "--local"])
    annulus = thread!(host, blinding, "annulus", "Annulus beat flat box.")
    close!(host, annulus)
    set_closed_at!(host, annulus, ago(4 * 3600))

    poll!(poller)
    assert launches(hub) == 1
    assert launches(blinding) == 0
    [script] = TransportRunner.launched()
    assert script =~ "blinding/annulus — Annulus beat flat box."

    # A wholly resting family gets nothing and is never reopened.
    dormant = oneshot_hub!(host, "dormant", status: "open", extra: "horizon: stashed")
    child = thread!(host, dormant, "leaf", "Leaf done.")
    close!(host, child)
    set_closed_at!(host, child, ago(4 * 3600))
    poll!(poller)
    assert launches(dormant) == 0

    {out, 0} = shuttle(["-C", host, "show", dormant, "--json"])
    assert Jason.decode!(out)["status"] == "open"
    assert Jason.decode!(out)["horizon"] == "stashed"
  end

  test "a close placed before an intermediate rested still escalates to the active ancestor today",
       %{host: host} do
    TransportRunner.start!(self())
    hub = dormant_hub!(host, "hub")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: true)

    # Intermediate hub/sub is active when hub/sub/task closes, then rests
    # without reviewing it; review ownership moves to hub.
    sub = thread!(host, hub, "sub")
    assert {_, 0} = shuttle(["-C", host, "resume", sub, "--local"])
    task = thread!(host, sub, "task", "Task finished before sub rested.")
    close!(host, task)
    set_closed_at!(host, task, ago(4 * 3600))
    poll!(poller)

    assert {_, 0} = shuttle(["-C", host, "rest", sub, "--local"])

    release!(poller)
    assert launches(hub) == 1
    assert launches(sub) == 0
    [script] = TransportRunner.launched()
    assert script =~ "sub/task — Task finished before sub rested."

    # Never escalates a second time.
    poll!(poller)
    assert launches(hub) == 1
  end

  test "close --quiet wakes nobody at close time, then escalates after the window", %{host: host} do
    TransportRunner.start!(self())
    hub = dormant_hub!(host, "hub")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    t = thread!(host, hub, "quiet-task", "Routine check passed.")
    close!(host, t, ["--quiet"])

    # At close time: inside window, quiet entry, no immediate launch.
    poll!(poller)
    assert [%{"turn" => "none"}] = inbox(hub)
    assert launches(hub) == 0

    # After the escalation window: review is still owed, so one fresh session launches.
    set_closed_at!(host, t, ago(4 * 3600))
    poll!(poller)
    assert launches(hub) == 1
    [script] = TransportRunner.launched()
    assert script =~ "quiet-task — Routine check passed."
  end

  test "threads with a verdict, --review mark, or standing kind never escalate", %{host: host} do
    TransportRunner.start!(self())
    hub = dormant_hub!(host, "hub")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    marked = thread!(host, hub, "marked", "Ready for human.")
    tempered = thread!(host, hub, "tempered", "Already tempered.")
    close!(host, marked)
    close!(host, tempered)
    set_closed_at!(host, marked, ago(4 * 3600))
    set_closed_at!(host, tempered, ago(4 * 3600))

    assert {_, 0} = shuttle(["-C", host, "close", marked, "--review", "Worth a look", "--local"])
    assert {_, 0} = shuttle(["-C", host, "close", tempered, "--tempered=true", "--local"])

    poll!(poller)
    assert launches(hub) == 0

    # A standing thread has no review and never escalates.
    standing = thread!(host, hub, "patrol", "Patrol output.")

    assert {_, 0} =
             shuttle([
               "-C",
               host,
               "reshape",
               standing,
               "standing",
               "--schedule",
               "0 9 * * *",
               "--local"
             ])

    path = Path.join([host, ".felt", "hub", "patrol", "patrol.md"])
    text = File.read!(path)

    File.write!(
      path,
      text
      |> String.replace(
        "status: open",
        "status: closed\nclosed-at: #{DateTime.to_iso8601(ago(4 * 3600))}"
      )
      |> String.replace(
        "status: active",
        "status: closed\nclosed-at: #{DateTime.to_iso8601(ago(4 * 3600))}"
      )
    )

    poll!(poller)
    assert launches(hub) == 0
  end

  test "one fresh session coalesces due and recent closes; an already-escalated close does not pull a new recent close early",
       %{host: host} do
    TransportRunner.start!(self())
    hub = dormant_hub!(host, "hub")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    first = thread!(host, hub, "first", "First done.")
    second = thread!(host, hub, "second", "Second done.")
    close!(host, first)
    close!(host, second)
    # Only `first` is past the 3-hour window; `second` is recent (1 hour ago).
    set_closed_at!(host, first, ago(4 * 3600))
    set_closed_at!(host, second, ago(3600))

    poll!(poller)
    assert launches(hub) == 1
    [script] = TransportRunner.launched()
    assert script =~ "first — First done."
    assert script =~ "second — Second done."

    # Both closes are older than the fresh session's `dispatched_at`, so even
    # after the worker sits idle for 4 hours (simulated via a future clock), no
    # second launch happens.
    %{session_uuid: uuid1} = Poller.live_worker(poller, hub)
    now_ms = System.system_time(:millisecond)
    wait_phase!(uuid1, "waiting", now_ms + 1_000)

    # A third thread closes after the escalation launch: inside window -> no launch.
    third = thread!(host, hub, "third", "Third done.")
    close!(host, third)
    poll!(poller)
    assert launches(hub) == 1

    # Four hours later (simulated cleanly by aging hub's launch + turn + third's
    # close, restarting so adoption loads the aged `started_at`): only `third`
    # is unread and due, so one fresh session starts naming only `third`.
    set_closed_at!(host, first, ago(8 * 3600))
    set_closed_at!(host, second, ago(7 * 3600))
    write_dispatch_marker(host, hub, uuid1, ago(6 * 3600))
    wait_phase!(uuid1, "waiting", now_ms - 5 * 3600 * 1000)
    set_closed_at!(host, third, ago(4 * 3600))

    kill_daemon!(poller)
    poller = restart!(host, runner: TransportRunner)
    release!(poller)

    assert launches(hub) == 2
    [_, second_script] = TransportRunner.launched()
    note2 = escalation_note(second_script)
    assert note2 =~ "third — Third done."
    refute note2 =~ "first — First done."
    refute note2 =~ "second — Second done."
    assert note2 =~ "2 other closed threads also await your review"
  end

  test "cross-host closed thread from a remote owner escalates to its local idle orchestrator",
       %{host: host} do
    TransportRunner.start!(self())
    hub = dormant_hub!(host, "hub")
    serve_api!(host)
    _poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    {out, 0} = shuttle(["-C", host, "show", hub, "--json"])
    hub_doc = Jason.decode!(out)

    # Simulate a reconciled remote thread owned by `remote-cluster` (no local
    # inbox entry on `test-host`) whose thread_parent points at local `hub`.
    entries = [
      %{felt_store: host, fiber: hub_doc},
      %{
        felt_store: host,
        fiber: %{
          "id" => "hub/remote-fit",
          "uid" => "01REMOTEFIT000000000000001",
          "status" => "closed",
          "closed_at" => DateTime.to_iso8601(ago(4 * 3600)),
          "outcome" => "Remote fit converged on cluster.",
          "shuttle" => %{
            "kind" => "oneshot",
            "host" => "remote-cluster",
            "thread_parent" => %{"uid" => hub_doc["uid"], "slug" => hub}
          }
        }
      }
    ]

    assert inbox(hub) == []
    assert :ok = Threads.escalate_unread_closes(entries, "test-host")
    assert launches(hub) == 1
    [script] = TransportRunner.launched()
    assert script =~ "remote-fit — Remote fit converged on cluster."

    # Never escalates a second time (dispatched_at is now > closed_at).
    {out2, 0} = shuttle(["-C", host, "show", hub, "--json"])
    entries2 = [%{felt_store: host, fiber: Jason.decode!(out2)}, Enum.at(entries, 1)]
    assert :ok = Threads.escalate_unread_closes(entries2, "test-host")
    assert launches(hub) == 1
  end

  test "stale remote mirrors never trigger false escalations", %{host: host} do
    TransportRunner.start!(self())
    hub = dormant_hub!(host, "hub")
    serve_api!(host)
    _poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    {out, 0} = shuttle(["-C", host, "show", hub, "--json"])
    hub_doc = Jason.decode!(out)

    entries = [
      %{felt_store: host, fiber: hub_doc},
      %{
        felt_store: host,
        stale: true,
        host_unreachable: true,
        fiber: %{
          "id" => "hub/stale-remote",
          "uid" => "01STALEREMOTE0000000000001",
          "status" => "closed",
          "closed_at" => DateTime.to_iso8601(ago(4 * 3600)),
          "outcome" => "Already tempered on remote host.",
          "shuttle" => %{
            "kind" => "oneshot",
            "host" => "remote-cluster",
            "thread_parent" => %{"uid" => hub_doc["uid"], "slug" => hub}
          }
        }
      }
    ]

    assert :ok = Threads.escalate_unread_closes(entries, "test-host")
    assert launches(hub) == 0
  end

  test "rearming a standing hub does not swallow closes that arrived while it was resting",
       %{host: host} do
    TransportRunner.start!(self())
    hub = dormant_hub!(host, "hub", 8)
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    # Rest the standing hub, close a thread 4 hours ago, then rearm the hub
    # (`shuttle resume` stamps handed_off_at = now with thread_exit_verb = "rearmed").
    assert {_, 0} = shuttle(["-C", host, "rest", hub, "--local"])
    t = thread!(host, hub, "while-resting", "Finished while hub rested.")
    close!(host, t)
    set_closed_at!(host, t, ago(4 * 3600))
    assert {_, 0} = shuttle(["-C", host, "resume", hub, "--local"])

    poll!(poller)
    assert launches(hub) == 1
    [script] = TransportRunner.launched()
    assert script =~ "while-resting — Finished while hub rested."
  end

  test "at most one idle orchestrator escalates per poll, oldest due close first", %{host: host} do
    TransportRunner.start!(self())
    hub_a = dormant_hub!(host, "hub-a", 10, "12345678-1234-4000-8000-0000000000a1")
    hub_b = dormant_hub!(host, "hub-b", 10, "12345678-1234-4000-8000-0000000000b2")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    # hub_a has an already-seen 12-hour-old thread (before its 10 h dispatch)
    # and a 4-hour-old unread close; hub_b has a 6-hour-old unread close.
    # Sorting by oldest *due* close puts hub_b ahead of hub_a.
    t_old = thread!(host, hub_a, "already-seen", "Seen long ago.")
    t_a = thread!(host, hub_a, "task-a", "A done.")
    t_b = thread!(host, hub_b, "task-b", "B done.")
    close!(host, t_old)
    close!(host, t_a)
    close!(host, t_b)
    set_closed_at!(host, t_old, ago(12 * 3600))
    set_closed_at!(host, t_a, ago(4 * 3600))
    set_closed_at!(host, t_b, ago(6 * 3600))

    poll!(poller)
    assert launches(hub_b) == 1
    assert launches(hub_a) == 0

    poll!(poller)
    assert launches(hub_b) == 1
    assert launches(hub_a) == 1
  end

  test "renamed live orchestrator is still recognized as busy by uid", %{host: host} do
    TransportRunner.start!(self())
    hub = oneshot_hub!(host, "hub")
    serve_api!(host)
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)

    assert launches(hub) == 1
    %{session_uuid: uuid} = Poller.live_worker(poller, hub)
    {out, 0} = shuttle(["-C", host, "show", hub, "--json"])
    uid = Jason.decode!(out)["uid"]
    wait_phase!(uuid, "working", System.system_time(:millisecond))

    renamed_doc = %{
      "id" => "hub-renamed",
      "uid" => uid,
      "shuttle" => %{"runtime" => %{"dispatched_at" => DateTime.to_iso8601(ago(10 * 3600))}}
    }

    assert Poller.orchestrator_idle_at(poller, renamed_doc) == :busy
  end

  test "standing-role idle_since still detects a quiet worker without a captured session uuid",
       %{host: host} do
    old_dt = ago(72 * 3600)
    old = DateTime.to_iso8601(old_dt)
    old_ms = DateTime.to_unix(old_dt, :millisecond)

    fiber = %{
      "id" => "standing-seat",
      "uid" => "01STANDINGSEAT000000000001",
      "shuttle" => %{"runtime" => %{"dispatched_at" => old}}
    }

    worker = %{
      fiber_id: "standing-seat",
      uid: "01STANDINGSEAT000000000001",
      session_uuid: nil,
      started_at: old_dt
    }

    state = %Poller.State{
      running: %{"01STANDINGSEAT000000000001" => worker},
      task_reads: %{},
      felt_stores: [host]
    }

    clear_phases!()
    assert Poller.idle_since(state, fiber) == old_ms
  end
end
