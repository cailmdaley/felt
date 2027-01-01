defmodule Shuttle.DispatchIntegrationIdleWakeTest do
  # 1162233b@nibi:196, 12 Dec 2026: a worker ended its turn on "Checking
  # results in 5 minutes", set no timer, and sat seven hours until a nightly
  # run noticed. The daemon wakes such a worker once, through its inbox, and
  # leaves alone every worker that something else will wake.
  use Shuttle.Test.DispatchIntegrationCase, async: true

  alias Shuttle.Test.{Env, EventFiles}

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
    harness = claude_session!(uuid)
    report!(events, stream, uuid, turns)

    kill_daemon!(poller)
    write_dispatch_marker(host, id, uuid, ago(3 * 3600))
    edit.(id)
    poller = restart!(host, runner: TransportRunner)
    assert %{session_uuid: ^uuid} = Poller.live_worker(poller, id)
    %{id: id, uuid: uuid, stream: stream, poller: poller, harness: harness}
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

  defmodule QuotaDialogRunner do
    def cmd("shuttle", ["quota", "--json"], _opts), do: Shuttle.Env.app(:quota_answer)

    def cmd("tmux", ["capture-pane" | _], _opts),
      do: {File.read!("test/fixtures/antigravity/#{Shuttle.Env.app(:quota_screen)}.txt"), 0}

    def cmd(command, args, opts), do: TransportRunner.cmd(command, args, opts)
  end

  # 25 Dec 2026: the five-hour limit stopped 56 Antigravity threads mid-turn,
  # and nothing started them when it reset. The next night a script had closed
  # the dialog of six, and those stayed stopped.
  for screen <- ["quota-dialog-screen", "quota-dialog-closed-screen"] do
    @tag screen: screen
    test "a worker its quota stopped goes on after the reset, once, unless host.json says no (#{screen})",
         context do
      continues_once!(context)
    end
  end

  defp continues_once!(%{host: host, events: events, screen: screen}) do
    Env.put_app_env(:quota_screen, screen)
    config = Path.join(host, "host.json")
    Env.put_env("SHUTTLE_HOST_CONFIG_FILE", config)
    File.write!(config, ~s({"resume_after_quota": false}))
    registry = Path.join(host, "agents.json")

    File.write!(registry, """
    {"version": 1, "builtins": "restrict", "agents": [
      {"id": "claude-sonnet", "cli": "antigravity", "wrapper": "true", "model": "gemini-4-neon",
       "default": true}]}
    """)

    Env.put_env("SHUTTLE_AGENTS_FILE", registry)
    # A human's turn, which the idle wake leaves alone.
    human = [{"user_prompt_submit", 2 * @hour, %{}}, {"stop", @hour, %{}}]
    id = oneshot(host, "tests/fit", "active")
    stream = EventFiles.scope!(events)
    TransportRunner.start!(self())
    uuid = "5b0e9a77-61c4-4a0e-9a57-2f3f0c7d9e10"
    report!(events, stream, uuid, human)
    IntegrationRunner.add_tmux_session(FiberUid.session(id))
    write_dispatch_marker(host, id, uuid, ago(3 * 3600))
    poller = restart!(host, runner: QuotaDialogRunner)
    assert %{session_uuid: ^uuid, cli: "antigravity"} = Poller.live_worker(poller, id)

    read_quota!(100, 0)
    poll!(poller)
    read_quota!(100, 90)
    poll!(poller)
    assert inbox(id) == [] and TransportRunner.pastes() == []

    File.write!(config, "{}")
    read_quota!(100, 0)
    poll!(poller)
    assert inbox(id) == [] and TransportRunner.pastes() == []

    read_quota!(100, 90)
    poll!(poller)
    assert [%{"turn" => "force", "text" => text}] = inbox(id)
    assert text =~ "Go on from where you were"

    read_quota!(100, 80)
    poll!(poller)
    assert length(inbox(id)) == 1
  end

  # The account's windows as the daemon has just read them.
  defp read_quota!(weekly, five_hour) do
    windows = for left <- [weekly, five_hour], do: %{"remaining_percent" => left}
    groups = [%{"key" => "gemini", "windows" => windows}]

    report = %{
      "checked_at" => DateTime.to_iso8601(DateTime.utc_now()),
      "antigravity" => %{"status" => "ok", "groups" => groups}
    }

    Env.put_app_env(:quota_answer, {Jason.encode!(report), 0})

    case Shuttle.Env.server(Shuttle.Quota) do
      pid when is_pid(pid) ->
        send(pid, :read)

      _ ->
        Env.start_scoped!(
          {Shuttle.Quota,
           name: nil, runner: QuotaDialogRunner, boot_delay_ms: 0, interval_ms: 3_600_000},
          Shuttle.Quota
        )
    end

    assert eventually(fn -> Shuttle.Quota.own()["checked_at"] == report["checked_at"] end)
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

  # cc67bd38@lensing, 26 Dec 2026: a message to a seat drew no reply and no
  # error, and nobody noticed for six hours.
  test "a message that met only silence is put to the worker again once, then the card says so",
       %{host: host, events: events} do
    minute = 60_000
    asked = [{"user_prompt_submit", 8 * minute, %{}}]
    worker = stalled!(host, events, asked, "", &seat(host, &1))
    assert_receive {:wake, text}
    assert text =~ "got no reply"
    assert launches(worker.id) == 1
    poll!(worker.poller)
    refute_receive {:wake, _}, 100
    assert runtime(worker)[:unanswered_since] == nil

    # A later message, one the transcript never got, whose wake meets silence too. While that wake is new, the
    # card says nothing.
    report!(events, worker.stream, worker.uuid, [
      {"stop", 40 * minute, %{}},
      {"user_prompt_submit", 20 * minute, %{}},
      {"user_prompt_submit", 10 * minute, %{machine: true}}
    ])

    harness_hook!(worker.harness, worker.uuid, "UserPromptSubmit", %{prompt: "Which kernel?"})
    poll!(worker.poller)
    assert_receive {:wake, text}, 35_000
    assert text =~ "It read:\n\nWhich kernel?"
    assert runtime(worker)[:unanswered_since] == nil

    %{asked: asked} = Shuttle.EventStream.session_activity(worker.stream)[worker.uuid]

    Shuttle.IdleWake.asked_again(
      worker.uuid,
      asked,
      System.system_time(:millisecond) - 9 * minute
    )

    poll!(worker.poller)
    assert %{unanswered_since: at} = runtime(worker)
    assert_in_delta at, System.system_time(:millisecond) - 20 * minute, minute

    posts = fn ->
      Enum.filter(board_rows(events), &(&1["text"] =~ "never answered the message"))
    end

    assert eventually(fn -> posts.() != [] end)

    report!(events, worker.stream, worker.uuid, [{"stop", 0, %{}}])
    poll!(worker.poller)
    assert runtime(worker)[:unanswered_since] == nil
    assert length(posts.()) == 1
  end

  # 9151f630@lensing, 27 Dec 2026: an unanswered repeat counted as the next
  # unanswered message, and five of them quoted each other within 80 minutes. On
  # a Mac that slept (31 Dec) each one was also posted to the human.
  test "Shuttle's own reminders are never put again", %{host: host, events: events} do
    minute = 60_000
    silent = [{"stop", 20 * minute, %{}}, {"user_prompt_submit", 8 * minute, %{machine: true}}]
    worker = stalled!(host, events, promised(20 * minute))

    meets_silence = fn words ->
      harness_hook!(worker.harness, worker.uuid, "Stop")
      harness_hook!(worker.harness, worker.uuid, "UserPromptSubmit", %{prompt: words})
      report!(events, worker.stream, worker.uuid, silent)
      poll!(worker.poller)
      Shuttle.EventStream.session_activity(worker.stream)[worker.uuid].asked
    end

    wake =
      "[from shuttle]\nThe last turn on tests/fit ended at 10:16 UTC on 31 December and left " <>
        "nothing running. Shuttle sends this at most once a day."

    meets_silence.(wake)
    refute_receive {:wake, _}, 100

    repeat =
      "Another Claude session sent a message:\n[from shuttle]\nPossible repeat: an earlier " <>
        "delivery had an unknown outcome.\n\nA message sent to you at 05:16 UTC on 27 December got"

    asked = meets_silence.(repeat)
    refute_receive {:wake, _}, 100

    # The card still says so, after seven minutes in which the host was awake.
    now = System.system_time(:millisecond)
    Shuttle.IdleWake.asked_again(worker.uuid, asked, now - 9 * minute, now - 5 * minute)
    assert runtime(worker)[:unanswered_since] == nil
    poll!(worker.poller)
    assert runtime(worker)[:unanswered_since] == nil
    Shuttle.IdleWake.asked_again(worker.uuid, asked, now - 9 * minute)
    poll!(worker.poller)
    assert runtime(worker)[:unanswered_since] == asked

    # What the human typed behind an unanswered wake is put again.
    meets_silence.(wake)
    refute_receive {:wake, _}, 100
    meets_silence.(wake <> "\n\nWhich kernel?")
    assert_receive {:wake, text}, 35_000
    assert text =~ "Which kernel?"
  end

  defp runtime(worker) do
    {:ok, %{fibers: rows}} = Poller.cached_fiber_documents(worker.poller)
    Enum.find_value(rows, &(&1.runtime[:session_uuid] == worker.uuid && &1.runtime))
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
          [{"user_prompt_submit", 2 * @hour, %{machine: true}}, {"pre_tool_use", 2 * @hour, %{}}]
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
