defmodule Shuttle.DispatchIntegrationIdleWakeTest do
  # 1162233b@nibi:196, 12 Dec 2026: a worker ended its turn on "Checking
  # results in 5 minutes", set no timer, and sat seven hours until a nightly
  # run noticed. The daemon wakes such a worker once, through its inbox, and
  # leaves alone every worker that something else will wake.
  use Shuttle.Test.DispatchIntegrationCase, async: true

  alias Shuttle.Test.EventFiles

  @hour 60 * 60 * 1_000

  setup %{host: host} do
    {:ok, events: serve_api!(host)}
  end

  # A live worker on an armed oneshot, launched three hours ago as the next
  # daemon adopts it, whose turns are the `turns` its hooks reported. `edit`
  # changes the fiber between the two daemons.
  defp stalled!(host, events, turns, extra \\ "", edit \\ fn _id -> :ok end) do
    id = oneshot(host, "tests/fit", "active", extra)
    stream = EventFiles.scope!(events)
    TransportRunner.start!(self())
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)
    assert launches(id) == 1
    %{session_uuid: uuid} = Poller.live_worker(poller, id)
    claude_session!(uuid)
    report!(events, stream, uuid, turns)

    kill_daemon!(poller)
    write_dispatch_marker(host, id, uuid, ago(3 * 3600))
    edit.(id)
    poller = restart!(host, runner: TransportRunner)
    assert %{session_uuid: ^uuid} = Poller.live_worker(poller, id)
    %{id: id, uuid: uuid, stream: stream, poller: poller}
  end

  defp report!(events, stream, uuid, turns) do
    now = System.system_time(:millisecond)

    lines =
      for {type, ago_ms, attrs} <- turns do
        %{type: type, sessionId: uuid, harness: "claude", timestamp: now - ago_ms}
        |> Map.merge(attrs)
        |> Jason.encode!()
      end

    File.write!(events, Enum.map(lines, &(&1 <> "\n")), [:append])
    Shuttle.EventStream.catch_up_session_phase(uuid, stream)
  end

  defp promised(ago_ms, attrs \\ %{}) do
    [{"user_prompt_submit", ago_ms + 60_000, %{machine: true}}, {"stop", ago_ms, attrs}]
  end

  test "a worker that promised to check back and set no timer is woken once",
       %{host: host, events: events} do
    worker = stalled!(host, events, promised(2 * @hour))

    assert_receive {:wake, text}
    assert text =~ "nothing was going to start another"
    assert text =~ "--in 30m"
    assert launches(worker.id) == 1

    # The turn the wake starts ends on the same promise. Later polls, and a
    # daemon that remembers no wake, leave it until the next day.
    report!(events, worker.stream, worker.uuid, promised(2 * @hour - 60_000))
    poll!(worker.poller)
    kill_daemon!(worker.poller)
    poller = restart!(host, runner: TransportRunner)
    poll!(poller)
    refute_receive {:wake, _}
  end

  # c1eb00dc@candide, 24 Dec 2026: a background loop around a failing `sacct`
  # never returned, and its worker counted as busy for 12.8 hours.
  test "a worker whose background work has been silent for six hours is asked to look",
       %{host: host, events: events} do
    worker = stalled!(host, events, promised(7 * @hour, %{backgroundTasks: 1}))
    poll!(worker.poller)
    assert eventually(fn -> inbox(worker.id) != [] end)
    # Its session still counts as busy: the hook gets thirty seconds, then the
    # native wake goes out as for any message to a busy worker.
    assert [%{"text" => text, "turn" => "ask"}] = inbox(worker.id)
    assert text =~ "left background work running"
  end

  # ade0f386@lensing, 24 Dec 2026: the UNIONS seat sat eight hours on a `cat`
  # waiting for input.
  test "a seat is asked about its silent background work", %{host: host, events: events} do
    turns = promised(7 * @hour, %{backgroundTasks: 1})
    worker = stalled!(host, events, turns, "", &seat(host, &1))
    poll!(worker.poller)
    assert eventually(fn -> inbox(worker.id) != [] end)
  end

  test "a seat at rest is left alone", %{host: host, events: events} do
    worker = stalled!(host, events, promised(2 * @hour), "", &seat(host, &1))
    refute_receive {:wake, _}
    assert inbox(worker.id) == []
  end

  defp seat(host, id) do
    path = fiber_file(host, id)
    seated = Regex.replace(~r/^shuttle:\n( +)/m, File.read!(path), "shuttle:\n\\1seat: true\n\\1")
    assert seated =~ "seat: true"
    File.write!(path, seated)
  end

  test "a worker whose background work reported five hours ago is left to it",
       %{host: host, events: events} do
    worker = stalled!(host, events, promised(5 * @hour, %{backgroundTasks: 1}))
    refute_receive {:wake, _}
    assert inbox(worker.id) == []
  end

  # a0ff8566@lensing, December 2026: an Antigravity command never returned, and
  # its worker counted as busy for 80 hours.
  test "a live worker silent inside a turn for six hours is reported",
       %{host: host, events: events} do
    worker = stalled!(host, events, hung(7 * @hour))
    poll!(worker.poller)
    assert eventually(fn -> silent_posts(events) != [] end)
    assert [%{"text" => text, "to" => %{"label" => _}}] = silent_posts(events)
    assert text =~ "Its last call: run_command: cat > /tmp/none."
  end

  # 25 Dec 2026: a run's last recorded call was its own `shuttle handoff`, and
  # it was reported as stuck six hours after it had ended.
  test "a run that ended inside its last call is not", %{host: host, events: events} do
    id = armed(host, "tests/nightly")
    uuid = "7c1f0a52-3f0e-4d53-9a55-0d6a4c1be001"
    write_dispatch_marker(host, id, uuid, ago(8 * 3600))
    stream = EventFiles.scope!(events)
    TransportRunner.start!(self())
    report!(events, stream, uuid, hung(7 * @hour))
    poller = poller!(host, runner: TransportRunner, boot_quarantine: false)
    for _ <- 1..2, do: poll!(poller)
    assert Shuttle.EventStream.session_activity(stream)[uuid].phase == "working"
    assert Poller.live_worker(poller, id) == nil
    assert silent_posts(events) == []
  end

  defp hung(ago_ms) do
    call = %{tool: "run_command", toolInput: %{command: "cat > /tmp/none"}}
    [{"user_prompt_submit", ago_ms + 60_000, %{machine: true}}, {"pre_tool_use", ago_ms, call}]
  end

  defp silent_posts(events),
    do: Enum.filter(board_rows(events), &(&1["text"] =~ "has reported nothing"))

  test "a worker something else will wake is left alone", %{host: host, events: events} do
    worker = stalled!(host, events, promised(@hour))
    refute_receive {:wake, _}

    # A timer or command still running; a human's turn; a turn under way.
    for turns <- [
          promised(2 * @hour, %{backgroundTasks: 1}),
          [{"user_prompt_submit", 3 * @hour, %{}}, {"stop", 2 * @hour, %{}}],
          [{"user_prompt_submit", 2 * @hour, %{machine: true}}]
        ] do
      report!(events, worker.stream, worker.uuid, turns)
      poll!(worker.poller)
      refute_receive {:wake, _}, 100
    end
  end

  test "a question, a dependency, a check-in or an armed thread holds the wake",
       %{host: host, events: events} do
    scheduled = fn id ->
      assert {_, 0} = shuttle(["message", id, "check the fit", "--in", "3h", "--from", "x"])
    end

    worker = stalled!(host, events, promised(2 * @hour), "", scheduled)
    refute_receive {:wake, _}
    assert [%{"id" => check_in}] = inbox(worker.id)
    assert {_, 0} = shuttle(["inbox", "cancel", worker.id, check_in])

    path = fiber_file(host, worker.id)
    plain = File.read!(path)

    for held <- [
          ~s(ask: {text: "Which prior?", at: "2026-12-12T00:00:00Z"}),
          "blocked_on: the mocks"
        ] do
      File.write!(path, Regex.replace(~r/^shuttle:\n( +)/m, plain, "shuttle:\n\\1#{held}\n\\1"))

      assert read_frontmatter(host, worker.id)["shuttle"]["runtime"]["session_uuid"] ==
               worker.uuid

      poll!(worker.poller)
      refute_receive {:wake, _}, 100
    end

    File.write!(path, plain)
    oneshot(host, "tests/fit/mocks", "active")
    poll!(worker.poller)
    refute_receive {:wake, _}, 100

    # With the thread gone nothing holds it.
    oneshot(host, "tests/fit/mocks", "closed")
    poll!(worker.poller)
    assert_receive {:wake, _}
  end
end
