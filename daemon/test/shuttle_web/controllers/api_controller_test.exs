defmodule ShuttleWeb.APIControllerTest do
  @moduledoc """
  Tests for the daemon's API endpoints.
  """

  use ExUnit.Case, async: true
  alias Shuttle.Test.ForwardStub
  import Shuttle.Test.ApiConn
  import Shuttle.Test.PollerHelpers
  import Phoenix.ConnTest

  @endpoint ShuttleWeb.Endpoint

  alias Shuttle.Poller
  alias Shuttle.Test.FiberUid
  alias Shuttle.Test.FeltStoreRunner, as: MockRunner

  alias Shuttle.Test.{Env, FakeCli, StubPostClient}

  # ── Setup ──

  setup do
    Env.put_app_env(:action_query_runner, MockRunner)

    MockRunner.start!()
    MockRunner.reset()
    mock_felt_root = MockRunner.felt_root()
    on_exit(fn -> File.rm_rf(mock_felt_root) end)

    {:ok, poller} =
      start_poller!(
        runner: MockRunner,
        poll_interval_ms: 600_000,
        felt_stores: [MockRunner.felt_root()]
      )

    await_boot_cycle!(poller)
    :ok
  end

  defp with_actions_host do
    Env.put_env("SHUTTLE_STORES", MockRunner.felt_root())
  end

  test "GET /api/v1/agents degrades to []/200 when Shuttle output is unavailable" do
    # Shuttle owns the registry; the controller shells `shuttle agents --json`
    # through `Shuttle.CLI.run`. Route that shell-out at MockRunner (the
    # configured CLI-runner seam), whose fall-through returns `{"", 0}`. The
    # response is not a JSON array, so the controller must return an empty list
    # with 200 (the board's picker falls back to free text), never crash the
    # request. The mock keeps this result deterministic when a Shuttle binary is
    # available on PATH.
    Env.put_app_env(:felt_runner, MockRunner)

    conn = get(api_conn(), "/api/v1/agents")
    assert conn.status == 200
    assert Jason.decode!(conn.resp_body) == []
  end

  test "GET /api/v1/agents?origin= asks the host that owns the registry" do
    # The registry is a PER-HOST fact — the built-in layer travels with that
    # host's Shuttle binary and the user layer is a file in its home — so "which
    # agents can this host run" can only be answered by that host. A local
    # Shuttle CLI answering for a remote would be a confident wrong answer, so
    # this leg must forward; the stub fails the test if it instead shells locally.
    Env.put_app_env(:felt_runner, MockRunner)

    remote_body = Jason.encode!([%{"id" => "claude-opus"}])

    ForwardStub.stub_forward(
      "candide",
      "http://candide.example:4000",
      {:ok, 200, "application/json", remote_body}
    )

    conn = get(api_conn(), "/api/v1/agents?origin=candide")

    assert conn.status == 200
    assert conn.resp_body == remote_body
    forwarded = Shuttle.Test.StubGetFileClient.last().url
    assert forwarded =~ "http://candide.example:4000/api/v1/agents"
    refute forwarded =~ "origin"
  end

  # ── POST /api/v1/dispatch ──

  test "existing-only review delivery cannot arm or launch a missing worker" do
    Env.put_env("SHUTTLE_STORES", MockRunner.felt_root())
    Env.put_app_env(:felt_runner, MockRunner)
    id = "tests/review-no-worker"
    MockRunner.set_fiber(id, make_fiber(id))
    MockRunner.set_shuttle(id, oneshot_shuttle())

    conn =
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(%{
          fiber_id: id,
          force: true,
          ad_hoc: true,
          resume_mode: "previous",
          user_message: "Review",
          existing_only: true
        })
      )

    assert %{"reason" => "no_live_worker", "dispatched" => false} = json_response(conn, 422)

    refute Enum.any?(MockRunner.commands(), fn
             {"tmux", ["new-session" | _]} -> true
             {"shuttle", [verb | _]} -> verb in ["reopen", "install"]
             _ -> false
           end)
  end

  @tag :reservation_visibility
  test "a forced dispatch reports a reservation while liveness is unknown and clears it once the worker is gone" do
    id = "tests/api-reservation"
    MockRunner.set_fiber(id, make_fiber(id))
    MockRunner.set_shuttle(id, oneshot_shuttle())
    session = FiberUid.session(id)
    script = Shuttle.WorkerProcess.script_path(session)
    File.write!(script, "sleep 1000\n")
    on_exit(fn -> File.rm(script) end)
    assert :ok = Shuttle.Terminal.LaunchAttempts.record(session, script)
    MockRunner.set_ps_result({"ps timed out", :timeout})
    conn = post(api_conn(), "/api/v1/dispatch", Jason.encode!(%{fiber_id: id, force: true}))

    assert %{
             "reason" => "launch_reserved",
             "reservation" => %{"worker" => ^session},
             "message" => message
           } = json_response(conn, 409)

    assert message =~ "--force"

    MockRunner.set_ps_result({"", 0})
    conn = post(api_conn(), "/api/v1/dispatch", Jason.encode!(%{fiber_id: id, force: true}))
    assert %{"dispatched" => true} = json_response(conn, 200)
  end

  test "dispatches a fiber via API" do
    fiber = make_fiber("tests/api-dispatch")
    MockRunner.set_fiber("tests/api-dispatch", fiber)
    MockRunner.set_shuttle("tests/api-dispatch", oneshot_shuttle())

    conn =
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(%{"fiber_id" => "tests/api-dispatch"})
      )

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["dispatched"] == true
    assert body["fiber_id"] == "tests/api-dispatch"
    assert body["tmux_session"] == FiberUid.session("tests/api-dispatch")

    assert %{session: session} =
             Poller.live_worker(Shuttle.Env.server(Poller), "tests/api-dispatch")

    assert session == body["tmux_session"]

    state = get(api_conn(), "/api/v1/state") |> Map.fetch!(:resp_body) |> Jason.decode!()
    assert Enum.any?(state["eligible"], &(&1["fiber_id"] == "tests/api-dispatch"))
  end

  test "dispatch returns 409 for already running fiber" do
    fiber = make_fiber("tests/api-dispatch-2")
    MockRunner.set_fiber("tests/api-dispatch-2", fiber)
    MockRunner.set_shuttle("tests/api-dispatch-2", oneshot_shuttle())
    MockRunner.add_tmux_session(FiberUid.session("tests/api-dispatch-2"))

    conn =
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(%{
          "fiber_id" => "tests/api-dispatch-2"
        })
      )

    assert conn.status == 409
    body = Jason.decode!(conn.resp_body)
    assert body["dispatched"] == false
    assert body["reason"] == "already_running"
  end

  test "dispatch 409 includes the live tmux session when the poller tracks it" do
    fiber_id = "tests/api-dispatch-live"
    fiber = make_fiber(fiber_id)
    MockRunner.set_fiber(fiber_id, fiber)
    MockRunner.set_shuttle(fiber_id, oneshot_shuttle())

    assert {:ok, session} = Poller.dispatch_fiber(fiber_id, [])

    conn =
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(%{
          "fiber_id" => fiber_id
        })
      )

    assert conn.status == 409
    body = Jason.decode!(conn.resp_body)
    assert body["dispatched"] == false
    assert body["reason"] == "already_running"
    assert body["tmux_session"] == session
  end

  test "dispatch clears stale in-memory running state when tmux session is gone" do
    fiber_id = "tests/api-stale-running"
    fiber = make_fiber(fiber_id)
    MockRunner.set_fiber(fiber_id, fiber)
    MockRunner.set_shuttle(fiber_id, oneshot_shuttle())

    assert {:ok, session} = Poller.dispatch_fiber(fiber_id, [])
    MockRunner.remove_tmux_session(session)

    conn =
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(%{
          "fiber_id" => fiber_id
        })
      )

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["dispatched"] == true
    assert body["fiber_id"] == fiber_id
    assert body["tmux_session"] == session
  end

  test "dispatch returns 200 for slow successful dispatches past the default call timeout" do
    fiber_id = "tests/api-slow-dispatch"
    fiber = make_fiber(fiber_id)
    MockRunner.set_fiber(fiber_id, fiber)
    MockRunner.set_shuttle(fiber_id, oneshot_shuttle())
    MockRunner.set_new_session_delay(300)

    conn =
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(%{
          "fiber_id" => fiber_id
        })
      )

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["dispatched"] == true
    assert body["fiber_id"] == fiber_id
    assert body["tmux_session"] == FiberUid.session(fiber_id)

    # The request waits on the Poller's dispatch call timeout, which clears
    # GenServer's 5 s default (PollerStoresTest pins that): shrunk below a spawn's
    # duration, the Poller call runs out first and the request answers 202
    # queued (poller_busy) rather than dropping the connection.
    late_id = "tests/api-late-dispatch"
    MockRunner.set_fiber(late_id, make_fiber(late_id))
    MockRunner.set_shuttle(late_id, oneshot_shuttle())
    Shuttle.Test.Env.put_app_env(:dispatch_call_timeout_ms, 200)
    MockRunner.set_new_session_delay(600)

    conn = post(api_conn(), "/api/v1/dispatch", Jason.encode!(%{"fiber_id" => late_id}))
    assert conn.status == 202
    body = Jason.decode!(conn.resp_body)
    assert body["reason"] == "poller_busy"
    assert body["queued"] == true
    assert body["dispatched"] == false
  end

  test "dispatch returns 400 without fiber_id" do
    conn = post(api_conn(), "/api/v1/dispatch", Jason.encode!(%{}))
    assert conn.status == 400
    body = Jason.decode!(conn.resp_body)
    assert body["error"] == "fiber_id is required"
  end

  test "HTTP ad-hoc dispatch re-arms and runs an awaiting standing role" do
    # Awaiting is represented by status:closed + untempered. The HTTP /dispatch
    # path folds ad_hoc into force (`force: force or ad_hoc`), so an explicit
    # dispatch is the human go-ahead: it bypasses the awaiting gate, re-arms the
    # document, and spawns without a separate `shuttle accept/resume`.
    fiber_id = "tests/api-awaiting-refuses-adhoc"
    Env.put_env("SHUTTLE_STORES", MockRunner.felt_root())

    fiber =
      make_fiber(fiber_id, %{
        "status" => "closed",
        "closed-at" => "2026-05-24T10:00:00Z",
        "tags" => ["constitution", "standing"]
      })

    MockRunner.set_fiber(fiber_id, fiber)

    MockRunner.set_shuttle(
      fiber_id,
      """
      kind: standing
      agent: claude-sonnet
      schedule:
        expr: "0 9 * * 1-5"
        tz: Europe/Paris
      """,
      "closed"
    )

    conn =
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(%{
          "fiber_id" => fiber_id,
          "ad_hoc" => true
        })
      )

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["dispatched"] == true
    assert body["fiber_id"] == fiber_id
  end

  # These post the board's own launch body (force + ad_hoc + fresh) with
  # whatever else a case needs.
  defp post_start(fiber_id, extra \\ %{}) do
    body =
      Map.merge(
        %{"fiber_id" => fiber_id, "force" => true, "ad_hoc" => true, "resume_mode" => "fresh"},
        extra
      )

    conn = post(api_conn(), "/api/v1/dispatch", Jason.encode!(body))
    {conn.status, Jason.decode!(conn.resp_body)}
  end

  # A closed oneshot whose block names no project_dir and no agent — the shape
  # a worker writes by hand.
  defp closed_bare_oneshot(fiber_id) do
    fiber =
      make_fiber(fiber_id, %{
        "status" => "closed",
        "closed-at" => "2026-09-29T10:00:00Z",
        "tempered" => false
      })

    MockRunner.set_fiber(fiber_id, fiber)
    MockRunner.set_shuttle(fiber_id, "kind: oneshot\nproject_dir: \"\"\n", "closed")
  end

  defp shuttle_calls(verb),
    do:
      Enum.filter(MockRunner.commands(), fn
        {"shuttle", args} -> verb in args
        _ -> false
      end)

  defp spawned?, do: Enum.any?(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))

  defp spawn_dir do
    {"tmux", args} = Enum.find(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))
    args |> Enum.drop_while(&(&1 != "-c")) |> Enum.at(1)
  end

  defp spawn_dir(fiber_id) do
    session = FiberUid.session(fiber_id)

    {"tmux", args} =
      Enum.find(MockRunner.commands(), fn
        {"tmux", ["new-session" | args]} -> session in args
        _ -> false
      end)

    args |> Enum.drop_while(&(&1 != "-c")) |> Enum.at(1)
  end

  # Every fiber kind a forced start can reach whose block declares no
  # directory, with no directory confirmed (a blank one counts as none): each
  # arms and starts its worker in its felt store, as an autonomous dispatch
  # does.
  test "a forced start of a block without a project_dir starts its worker in the felt store" do
    closed = %{"status" => "closed", "closed-at" => "2026-09-29T10:00:00Z", "tempered" => false}
    bare_oneshot = "kind: oneshot\nproject_dir: \"\"\n"

    standing = """
    kind: standing
    project_dir: ""
    schedule:
      expr: "0 9 * * 1-5"
      tz: Europe/Paris
    """

    rows = [
      {"tests/api-start-no-dir", closed, bare_oneshot, %{}},
      {"tests/api-start-blank-dir", closed, bare_oneshot, %{"project_dir" => "   "}},
      {"tests/api-standing-no-dir", closed, standing, %{}},
      {"tests/api-open-no-dir", %{"status" => "open"}, bare_oneshot, %{}}
    ]

    for {fiber_id, fields, block, extra} <- rows do
      fiber = make_fiber(fiber_id, fields)
      MockRunner.set_fiber(fiber_id, fiber)
      MockRunner.set_shuttle(fiber_id, block, fiber["status"])

      assert {200, %{"dispatched" => true}} = post_start(fiber_id, extra), fiber_id
      assert MockRunner.fiber(fiber_id)["status"] == "active", fiber_id
      assert spawn_dir(fiber_id) == MockRunner.felt_root(), fiber_id
    end

    assert shuttle_calls("resolve-dir") == []
  end

  # A directory this host cannot use — one confirmed that is not here, or one
  # declared that is missing here — asks for a project_dir before any write:
  # no reopen, no re-arm, no agent pick, no worker.
  test "a forced start with an unusable project_dir asks for one before any write" do
    closed = %{"status" => "closed", "closed-at" => "2026-09-29T10:00:00Z", "tempered" => false}

    rows = [
      {"tests/api-start-bad-dir", closed, "kind: oneshot\nproject_dir: \"\"\n",
       %{"project_dir" => "/nonexistent/checkout"}, "no such file or directory"},
      {"tests/api-start-missing-dir", %{}, "kind: oneshot\nproject_dir: /nonexistent/elsewhere\n",
       %{}, "/nonexistent/elsewhere"}
    ]

    for {fiber_id, fields, block, extra, message} <- rows do
      fiber = make_fiber(fiber_id, fields)
      MockRunner.set_fiber(fiber_id, fiber)
      MockRunner.set_shuttle(fiber_id, block, fiber["status"])

      assert {422, body} = post_start(fiber_id, extra)

      assert %{
               "dispatched" => false,
               "reason" => "arm_refused",
               "fiber_id" => ^fiber_id,
               "needs" => "project_dir"
             } = body,
             fiber_id

      assert body["host"] == Poller.own_host_id(), fiber_id
      assert body["message"] =~ message, fiber_id
      assert MockRunner.fiber(fiber_id)["status"] == fiber["status"], fiber_id

      assert File.read!(MockRunner.fiber(fiber_id)["path"]) =~ "status: #{fiber["status"]}",
             fiber_id
    end

    assert shuttle_calls("reopen") == []
    assert shuttle_calls("set-agent") == []
    refute spawned?()
  end

  test "a refused reopen answers in the CLI's own words" do
    fiber_id = "tests/api-reopen-refused"

    MockRunner.set_fiber(
      fiber_id,
      make_fiber(fiber_id, %{"status" => "closed", "closed-at" => "2026-09-29T10:00:00Z"})
    )

    MockRunner.set_shuttle(fiber_id, "kind: oneshot\nagent: claude-retired\n", "closed")
    reason = "cannot arm: agent claude-retired is not in the registry"
    MockRunner.set_reopen_result(reason <> "\n", 1)

    assert {422, body} = post_start(fiber_id)

    assert body == %{
             "dispatched" => false,
             "reason" => "arm_refused",
             "fiber_id" => fiber_id,
             "host" => Poller.own_host_id(),
             "message" => reason
           }

    refute spawned?()
  end

  @tag :tmp_dir
  test "a confirmed project_dir is resolved, then saved with the arm in one write, and the worker starts there",
       %{tmp_dir: tmp_dir} do
    fiber_id = "tests/api-start-confirmed-dir"
    closed_bare_oneshot(fiber_id)
    checkout = Path.join(tmp_dir, "checkout")
    File.mkdir_p!(checkout)
    Env.put_env("SHUTTLE_TEST_PROJECT", "checkout")
    raw = Path.join(tmp_dir, "$SHUTTLE_TEST_PROJECT")

    assert {200, %{"dispatched" => true}} = post_start(fiber_id, %{"project_dir" => raw})

    # The CLI checks the raw input, then the one arming write carries the same
    # raw input for the CLI to expand the same way; the worker's cwd is read
    # back from the block.
    assert [{"shuttle", ["resolve-dir", ^raw]}] = shuttle_calls("resolve-dir")
    assert [{"shuttle", reopen_args}] = shuttle_calls("reopen")

    assert Enum.drop_while(reopen_args, &(&1 != "reopen")) ==
             ["reopen", fiber_id, "--project-dir", raw, "--local"]

    assert shuttle_calls("set-agent") == []
    assert spawn_dir() == checkout
  end

  @tag :tmp_dir
  test "the directory checked is the directory launched, even with a $ inside a variable's value",
       %{tmp_dir: tmp_dir} do
    fiber_id = "tests/api-start-dollar-value"
    closed_bare_oneshot(fiber_id)
    literal = Path.join(tmp_dir, "checkout$SHUTTLE_TEST_SUFFIX")
    File.mkdir_p!(literal)
    File.mkdir_p!(Path.join(tmp_dir, "checkoutother"))
    Env.put_env("SHUTTLE_TEST_SUFFIX", "other")
    Env.put_env("SHUTTLE_TEST_ROOT", literal)

    assert {200, %{"dispatched" => true}} =
             post_start(fiber_id, %{"project_dir" => "$SHUTTLE_TEST_ROOT"})

    assert MockRunner.fiber(fiber_id)["shuttle"]["project_dir"] == literal
    assert spawn_dir() == literal
  end

  @tag :tmp_dir
  test "a standing role armed with a confirmed directory stays armed when its spawn is refused",
       %{tmp_dir: tmp_dir} do
    fiber_id = "tests/api-standing-dirty-run"

    MockRunner.set_fiber(
      fiber_id,
      make_fiber(fiber_id, %{"status" => "closed", "closed-at" => "2026-09-29T10:00:00Z"})
    )

    MockRunner.set_shuttle(
      fiber_id,
      """
      kind: standing
      project_dir: ""
      schedule:
        expr: "0 9 * * 1-5"
        tz: Europe/Paris
      """,
      "closed"
    )

    # A dirty scheduled run: dispatched, never handed off.
    MockRunner.put_shuttle_fields(fiber_id, %{"dispatched_at" => "2026-09-29T09:00:00Z"})
    MockRunner.set_wrapper_missing(true)

    assert {422, %{"reason" => "wrapper_unresolved"}} =
             post_start(fiber_id, %{"project_dir" => tmp_dir})

    fiber = MockRunner.fiber(fiber_id)
    assert fiber["status"] == "active"
    handed_off = get_in(fiber, ["shuttle", "runtime", "handed_off_at"])
    assert is_binary(handed_off)
    assert handed_off > "2026-09-29T09:00:00Z"
    refute spawned?()
  end

  @tag :tmp_dir
  test "an arm the CLI refuses for another reason shows its words and asks for nothing",
       %{tmp_dir: tmp_dir} do
    fiber_id = "tests/api-start-retired-agent"
    closed_bare_oneshot(fiber_id)
    reason = "cannot arm: unknown agent claude-retired (shuttle set-agent to pick a current one)"
    MockRunner.set_reopen_result(reason <> "\n", 1)

    assert {422, body} = post_start(fiber_id, %{"project_dir" => tmp_dir})
    assert body["reason"] == "arm_refused"
    assert body["message"] == reason
    refute Map.has_key?(body, "needs")
    refute spawned?()
  end

  test "a refused fresh start leaves a live session running and unmarked" do
    fiber_id = "tests/api-start-live-bad-dir"
    MockRunner.set_fiber(fiber_id, make_fiber(fiber_id))
    MockRunner.set_shuttle(fiber_id, oneshot_shuttle())
    assert {:ok, session} = Poller.dispatch_fiber(fiber_id, [])
    before = length(MockRunner.commands())

    assert {422, %{"reason" => "arm_refused", "needs" => "project_dir"}} =
             post_start(fiber_id, %{"project_dir" => "/nonexistent/checkout"})

    after_refusal = Enum.drop(MockRunner.commands(), before)

    refute Enum.any?(after_refusal, fn
             {"tmux", ["kill-session" | _]} -> true
             {"shuttle", args} -> "mark-runtime" in args or "reopen" in args
             _ -> false
           end),
           "a refused start must not cut, mark or arm; got #{inspect(after_refusal)}"

    conn = post(api_conn(), "/api/v1/dispatch", Jason.encode!(%{"fiber_id" => fiber_id}))
    assert conn.status == 409
    assert Jason.decode!(conn.resp_body)["tmux_session"] == session
  end

  @tag :tmp_dir
  test "a standing role with a confirmed project_dir is armed by the one reopen write",
       %{tmp_dir: tmp_dir} do
    fiber_id = "tests/api-standing-confirmed-dir"

    MockRunner.set_fiber(
      fiber_id,
      make_fiber(fiber_id, %{"status" => "closed", "closed-at" => "2026-09-29T10:00:00Z"})
    )

    MockRunner.set_shuttle(
      fiber_id,
      """
      kind: standing
      project_dir: ""
      schedule:
        expr: "0 9 * * 1-5"
        tz: Europe/Paris
      """,
      "closed"
    )

    assert {200, %{"dispatched" => true}} = post_start(fiber_id, %{"project_dir" => tmp_dir})
    assert [{"shuttle", reopen_args}] = shuttle_calls("reopen")
    assert "--project-dir" in reopen_args
    assert spawn_dir() == tmp_dir
  end

  # ── POST /api/v1/transition ──

  # The unified write-plane: one call resolves the kanban target to an action
  # AND invokes it (no separate resolve leg). A closed oneshot dragged to the
  # tempered column resolves to close-tempered and shells the offline writer —
  # threading `-C <store>` through the extracted Transition pipeline.
  @tag :capture_log
  test "transition resolves the target and invokes in one call (local)" do
    with_actions_host()

    MockRunner.set_shuttle(
      "tests/transition-local",
      "enabled: true\nkind: oneshot\nreview:\n  state: awaiting\n",
      "closed"
    )

    argv_log =
      Path.join(
        System.tmp_dir!(),
        "shuttle-transition-argv-#{System.unique_integer([:positive])}"
      )

    # The transition pipeline shells felt to resolve the store/target and
    # shuttle for the write. Keep those process boundaries separate and capture
    # the complete Shuttle argv.
    FakeCli.install!(%{
      "felt" => """
      #!/usr/bin/env bash
      exec "#{FakeCli.real!("felt")}" "$@"
      """,
      "shuttle" => """
      #!/usr/bin/env bash
      #{FakeCli.shuttle_discovery_passthrough()}
      printf '%s\\n' "$*" >> "$SHUTTLE_ARGV_LOG"
      exit 0
      """
    })

    Env.put_env("SHUTTLE_ARGV_LOG", argv_log)
    on_exit(fn -> File.rm(argv_log) end)

    conn =
      post(
        api_conn(),
        "/api/v1/transition",
        Jason.encode!(%{fiber_id: "tests/transition-local", target: "tempered"})
      )

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["invoked"] == true
    assert body["action"] == "close-tempered"
    assert body["target"] == "tempered"

    # One line per shuttle call; the daemon's own background calls share the log.
    captured =
      argv_log
      |> File.read!()
      |> String.split("\n", trim: true)
      |> Enum.map(&String.split/1)
      |> Enum.find(&("close" in &1))

    assert Enum.take(captured, 2) == ["-C", MockRunner.felt_root()]
    assert "--temper" in captured
  end

  # Tempering from a thread's page in Rex left its window open: the teardown
  # never recognised the Rex backend and named no runner Rex could run through.
  @tag :capture_log
  @tag :tmp_dir
  test "tempering a thread on a Rex host closes its page window", %{tmp_dir: dir} do
    with_actions_host()
    MockRunner.set_shuttle("tests/transition-rex", "kind: oneshot\n", "closed")

    FakeCli.install!(%{
      "felt" => """
      #!/usr/bin/env bash
      exec "#{FakeCli.real!("felt")}" "$@"
      """,
      "shuttle" => """
      #!/usr/bin/env bash
      #{FakeCli.shuttle_discovery_passthrough()}
      exit 0
      """
    })

    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_app_env(:fake_rex, start_supervised!({Shuttle.Test.FakeRex, []}))
    Env.put_app_env(:rex_runner, Shuttle.Test.FakeRex)
    Env.put_app_env(:terminal_backend, Shuttle.Terminal.Rex)

    place = %{
      "session_id" => "session:s1",
      "window_id" => "window:w1",
      "page_block_id" => "block:p1",
      "family" => "tests/transition-rex",
      "fiber" => "tests/transition-rex"
    }

    assert :ok = Shuttle.Terminal.RexBindings.put_place("U-REX", place, "server-1")

    Shuttle.Test.FakeRex.reply(
      "session.list_blocks",
      {Jason.encode!(%{
         "blocks" => [
           %{"block_id" => "block:p1", "label" => "rexweb shuttle", "window_id" => "window:w1"}
         ]
       }), 0}
    )

    Shuttle.Test.FakeRex.reply("session.close_window", {"{}", 0})

    conn =
      post(
        api_conn(),
        "/api/v1/transition",
        Jason.encode!(%{fiber_id: "tests/transition-rex", target: "tempered"})
      )

    assert conn.status == 200

    assert Enum.any?(Shuttle.Test.FakeRex.calls(), fn {_, argv, opts} ->
             "session.close_window" in argv and opts[:input] =~ "window:w1"
           end)

    assert {:ok, doc} = Shuttle.Terminal.RexBindings.read()
    refute Map.has_key?(doc["places"], "U-REX")
  end

  # Moving a thread to review is the human asking to see it: the close marks it.
  @tag :capture_log
  test "transition to review marks a thread for the human" do
    with_actions_host()

    MockRunner.set_shuttle(
      "tests/transition-thread",
      "kind: oneshot\nthread_parent:\n  uid: u-hub\n  host: h\n  slug: tests\n  name: Tests\n",
      "closed"
    )

    argv_log =
      Path.join(
        System.tmp_dir!(),
        "shuttle-transition-argv-#{System.unique_integer([:positive])}"
      )

    FakeCli.install!(%{
      "felt" => """
      #!/usr/bin/env bash
      exec "#{FakeCli.real!("felt")}" "$@"
      """,
      "shuttle" => """
      #!/usr/bin/env bash
      #{FakeCli.shuttle_discovery_passthrough()}
      printf '%s\\n' "$@" >> "$SHUTTLE_ARGV_LOG"
      exit 0
      """
    })

    Env.put_env("SHUTTLE_ARGV_LOG", argv_log)
    on_exit(fn -> File.rm(argv_log) end)

    conn =
      post(
        api_conn(),
        "/api/v1/transition",
        Jason.encode!(%{fiber_id: "tests/transition-thread", target: "awaitingReview"})
      )

    assert conn.status == 200
    assert Jason.decode!(conn.resp_body)["action"] == "close-awaiting-review"
    captured = argv_log |> File.read!() |> String.split("\n", trim: true)
    assert "close" in captured
    assert "--review=Moved to review on the board" in captured
    assert "--actor" in captured
    assert "api" in captured
  end

  test "transition forwards actor to shuttle close and logs at info" do
    with_actions_host()
    MockRunner.set_shuttle("tests/transition-actor", "kind: oneshot\n", "active")

    argv_log =
      Path.join(
        System.tmp_dir!(),
        "shuttle-transition-actor-#{System.unique_integer([:positive])}"
      )

    FakeCli.install!(%{
      "felt" => """
      #!/usr/bin/env bash
      exec "#{FakeCli.real!("felt")}" "$@"
      """,
      "shuttle" => """
      #!/usr/bin/env bash
      #{FakeCli.shuttle_discovery_passthrough()}
      printf '%s\\n' "$@" >> "$SHUTTLE_ARGV_LOG"
      exit 0
      """
    })

    Env.put_env("SHUTTLE_ARGV_LOG", argv_log)
    on_exit(fn -> File.rm(argv_log) end)

    log =
      ExUnit.CaptureLog.capture_log([level: :info], fn ->
        conn =
          post(
            api_conn(),
            "/api/v1/transition",
            Jason.encode!(%{
              fiber_id: "tests/transition-actor",
              target: "awaitingReview",
              actor: "rex:hotkey"
            })
          )

        assert conn.status == 200
      end)

    captured = argv_log |> File.read!() |> String.split("\n", trim: true)
    assert "close" in captured
    assert "--actor" in captured
    assert "rex:hotkey" in captured
    assert log =~ "Transition tests/transition-actor: target=awaitingReview action=close-awaiting-review actor=rex:hotkey"
  end

  test "transition for an unknown target returns 400" do
    with_actions_host()
    MockRunner.set_shuttle("tests/transition-bad-target", oneshot_shuttle())

    conn =
      post(
        api_conn(),
        "/api/v1/transition",
        Jason.encode!(%{fiber_id: "tests/transition-bad-target", target: "nowhere"})
      )

    assert conn.status == 400
    body = Jason.decode!(conn.resp_body)
    assert body["error"] == "unknown_target"
    assert body["invoked"] == false
  end

  test "transition for an unknown fiber returns 404" do
    with_actions_host()

    conn =
      post(
        api_conn(),
        "/api/v1/transition",
        Jason.encode!(%{fiber_id: "tests/transition-missing", target: "drafts"})
      )

    assert conn.status == 404
    body = Jason.decode!(conn.resp_body)
    assert body["error"] == "not_found"
    assert body["invoked"] == false
  end

  test "successful remote transition refreshes the cached remote fiber feed" do
    StubPostClient.start!()

    StubPostClient.set_response(
      {:ok, 200,
       Jason.encode!(%{
         "fiber_id" => "tests/remote-work",
         "target" => "tempered",
         "origin" => "local",
         "action" => "close-tempered",
         "invoked" => true
       })}
    )

    StubPostClient.set_get_response(
      {:ok,
       Jason.encode!(%{
         "host" => "cineca",
         "fibers" => [
           %{
             "path" => "tests/remote-work/remote-work.md",
             "fiber" => %{
               "id" => "tests/remote-work",
               "name" => "Remote work",
               "status" => "closed",
               "tempered" => true
             }
           }
         ]
       })}
    )

    Env.put_app_env(:remotes, [%{name: "cineca", url: "http://localhost:4002"}])
    Env.put_app_env(:write_forward_client, StubPostClient)

    Env.start_scoped!({
      Shuttle.RemoteFiberRegistry,
      # No disk persistence: this stub feed must not reach the real
      # `~/.shuttle/remote-fibers` store and outlive the test.
      name: nil,
      remotes: [%Shuttle.Remote{name: "cineca", url: "http://localhost:4002"}],
      client: StubPostClient,
      auto_poll: false,
      store_dir: nil
    })

    conn =
      post(
        api_conn(),
        "/api/v1/transition",
        Jason.encode!(%{
          fiber_id: "tests/remote-work",
          target: "tempered",
          origin: "cineca"
        })
      )

    assert conn.status == 200
    assert StubPostClient.last_get().url == "http://localhost:4002/api/v1/fibers?shuttle=true"

    assert %{"cineca" => %{stale: false, fibers: [%{"fiber" => %{"tempered" => true}}]}} =
             Shuttle.RemoteFiberRegistry.feeds()
  end

  test "transition relays a remote owner's error status" do
    StubPostClient.start!()

    StubPostClient.set_response(
      {:ok, 409, Jason.encode!(%{"invoked" => false, "error" => "action_not_available"})}
    )

    Env.put_app_env(:remotes, [%{name: "cineca", url: "http://localhost:4002"}])
    Env.put_app_env(:write_forward_client, StubPostClient)

    conn =
      post(
        api_conn(),
        "/api/v1/transition",
        Jason.encode!(%{fiber_id: "tests/remote-err", target: "tempered", origin: "cineca"})
      )

    assert conn.status == 409
    body = Jason.decode!(conn.resp_body)
    assert body["invoked"] == false
    assert body["error"] == "action_not_available"
    assert body["origin"] == "cineca"
  end

  # ── Owner-routing for the non-drag write verbs (Shuttle.OriginRouter) ──
  #
  # The kanban posts tag/horizon edits, promote/requeue lifecycle, and the
  # dispatch directive (user_message + resume_mode) directly to Shuttle,
  # carrying the `origin` the composite board stamped. A remote-owned card
  # forwards to the owning daemon's IDENTICAL endpoint over the tunnel (origin
  # stripped, so the owner runs its own local branch) and relays the response
  # verbatim — the same one-hop shape /transition uses, via the shared forwarder.

  defp stub_forward(remote_name, remote_url, response),
    do: ForwardStub.stub_forward(remote_name, remote_url, response, StubPostClient)

  # Each write verb, forwarded to the owner's identical endpoint with every key
  # but `origin` intact. The response comes back verbatim, except that
  # /transition re-stamps `origin` with the one the caller routed to: the owner
  # computed its answer treating the fiber as local, so its own would read
  # "local".
  test "a remote-owned write forwards to the owner, origin stripped, and relays its answer" do
    dispatched = Jason.encode!(%{"dispatched" => true, "fiber_id" => "tests/remote-card"})

    transitioned =
      Jason.encode!(%{
        "fiber_id" => "tests/remote-card",
        "target" => "drafts",
        "origin" => "local",
        "action" => "pause",
        "invoked" => true
      })

    rows = [
      {"/api/v1/felt-edit", %{"fiber_id" => "tests/remote-card", "add" => ["idea"]}, "edited",
       :verbatim},
      {"/api/v1/lifecycle", %{"action" => "pause", "fiber" => "tests/remote-card"}, "paused",
       :verbatim},
      {"/api/v1/dispatch", %{"fiber_id" => "tests/remote-card"}, dispatched, :verbatim},
      # The user's directive and continuation mode ride the dispatch call.
      {"/api/v1/dispatch",
       %{
         "fiber_id" => "tests/remote-card",
         "user_message" => "talk to me first",
         "resume_mode" => "previous"
       }, dispatched, :verbatim},
      # Pasted images ride to the owner, which lands them on the worker's host.
      {"/api/v1/dispatch",
       %{
         "fiber_id" => "tests/remote-card",
         "user_message" => "see this",
         "images" => [%{"name" => "shot.png", "data" => Base.encode64(<<0x89, "PNG">>)}]
       }, dispatched, :verbatim},
      {"/api/v1/transition", %{"fiber_id" => "tests/remote-card", "target" => "drafts"},
       transitioned, Map.put(Jason.decode!(transitioned), "origin", "candide")}
    ]

    stub_forward("candide", "http://localhost:4001", nil)

    for {path, payload, answer, relayed} <- rows do
      label = "#{path} #{inspect(payload)}"
      StubPostClient.set_response({:ok, 200, answer})

      conn = post(api_conn(), path, Jason.encode!(Map.put(payload, "origin", "candide")))

      assert conn.status == 200, label

      if relayed == :verbatim,
        do: assert(conn.resp_body == answer, label),
        else: assert(Jason.decode!(conn.resp_body) == relayed, label)

      last = StubPostClient.last()
      assert last.url == "http://localhost:4001" <> path, label
      assert Jason.decode!(last.body) == payload, label
    end
  end

  test "a local dispatch refuses images that are not images before it launches" do
    conn =
      post(
        api_conn(),
        "/api/v1/dispatch",
        Jason.encode!(%{
          fiber_id: "tests/local-card",
          images: [%{data: Base.encode64("#!/bin/sh")}]
        })
      )

    assert conn.status == 400
    assert Jason.decode!(conn.resp_body)["error"] =~ "PNG"
  end

  test "felt-edit relays a tunnel failure as 502" do
    stub_forward("candide", "http://localhost:4001", {:error, :econnrefused})

    conn =
      post(
        api_conn(),
        "/api/v1/felt-edit",
        Jason.encode!(%{fiber_id: "tests/remote-card", origin: "candide", add: ["x"]})
      )

    assert conn.status == 502
    assert conn.resp_body =~ "forward to candide failed"
  end

  test "an unknown edit origin is refused before local fiber resolution" do
    stub_forward("candide", "http://localhost:4001", {:ok, 200, "should-not-be-used"})

    # An unknown destination is refused before fiber lookup or forwarding.
    conn =
      post(
        api_conn(),
        "/api/v1/felt-edit",
        Jason.encode!(%{fiber_id: "tests/nonexistent", origin: "ghost", add: ["x"]})
      )

    assert conn.status == 400
    assert Jason.decode!(conn.resp_body)["error"] =~ ~s(unknown origin "ghost")
    # The forwarder was never touched — no silent mis-route to the wrong host.
    assert StubPostClient.last() == nil
  end

  # ── GET /api/v1/state ──

  test "state returns full orchestrator state" do
    uid = "01KTCA2CWXBSNHETE66MXKPVE7"
    fiber = make_fiber("tests/state", %{"uid" => uid})
    MockRunner.set_fiber("tests/state", fiber)
    MockRunner.set_shuttle("tests/state", oneshot_shuttle())

    send(Shuttle.Env.server(Shuttle.Poller), :run_poll_cycle)

    # Poll for the outcome rather than sleeping a fixed 100ms for it. The cycle
    # has to discover the fiber, decide it is eligible, launch a worker and
    # register it running before this endpoint can show the row — comfortably
    # under 100ms on an idle machine, and not reliably so under a full-suite
    # load, where this test failed about one run in five.
    assert wait_until(fn ->
             match?(
               [%{fiber_id: "tests/state"} | _],
               Shuttle.Poller.snapshot(Shuttle.Env.server(Shuttle.Poller))[:eligible]
             )
           end)

    conn = get(api_conn(), "/api/v1/state")
    assert conn.status == 200
    assert Plug.Conn.get_resp_header(conn, "content-type") == ["application/json; charset=utf-8"]
    body = Jason.decode!(conn.resp_body)
    assert body["host"] != nil
    assert is_list(body["eligible"])
    assert is_list(body["running_detail"])

    # What this daemon IS, alongside what it is doing. The build stamp rides the
    # snapshot so a hub's `/state/composite` answers "which host is on which
    # build" out of the one fetch it already makes, instead of a `/version`
    # round trip per host — so it is part of this body's shape, not an extra.
    assert body["build"] == Jason.decode!(Jason.encode!(Shuttle.BuildStamp.stamp()))
    [etag] = Plug.Conn.get_resp_header(conn, "etag")
    [generation] = Plug.Conn.get_resp_header(conn, "x-state-generation")

    unchanged =
      get(api_conn() |> Plug.Conn.put_req_header("if-none-match", etag), "/api/v1/state")

    assert unchanged.status == 304
    assert unchanged.resp_body == ""
    assert Plug.Conn.get_resp_header(unchanged, "x-state-generation") == [generation]

    later_match =
      get(
        api_conn() |> Plug.Conn.put_req_header("if-none-match", ~s(W/"older", #{etag})),
        "/api/v1/state"
      )

    assert later_match.status == 304

    # Slice 7: no separate `:runtime` index. Liveness rides the `eligible` rows
    # — each carries the intrinsic uid, the live tmux session, and run state, so
    # a consumer reads running-ness off the row instead of joining against a
    # parallel runtime overlay (which the cutover deleted with the store).
    refute Map.has_key?(body, "runtime")

    expected_session = "state-#{uid}-shuttle"

    assert [
             %{
               "fiber_id" => "tests/state",
               "uid" => ^uid,
               "state" => "running",
               "tmux_session" => ^expected_session
             }
           ] = body["eligible"]
  end

  # The fleet's other hosts send a crossing to whichever host reports the
  # person here (`Shuttle.Crossing`).
  test "state names the people this host has a doorway to" do
    file = Path.join(MockRunner.felt_root(), "people.json")
    Env.put_env("SHUTTLE_PEOPLE_FILE", file)

    File.write!(
      file,
      Jason.encode!(%{
        "owner" => ["alex@example.org"],
        "trusted" => [
          %{"name" => "sam", "uids" => [1001], "doorway" => "http://127.0.0.1:4020"},
          %{"name" => "kim", "logins" => ["kim@example.org"]},
          %{"name" => "jo", "uids" => [1002], "doorway" => "http://127.0.0.1:4021"}
        ]
      })
    )

    send(Shuttle.Env.server(Shuttle.Poller), :run_poll_cycle)

    assert wait_until(fn ->
             get(api_conn(), "/api/v1/state") |> json_response(200) |> Map.get("doorways") ==
               ["jo", "sam"]
           end)
  end

  test "state and delivery reads use the publication while the poller is suspended" do
    poller = Shuttle.Env.server(Shuttle.Poller)
    fiber_id = "tests/suspended-state-read"
    MockRunner.set_fiber(fiber_id, make_fiber(fiber_id))
    MockRunner.set_shuttle(fiber_id, oneshot_shuttle())
    assert {:ok, _session} = Poller.dispatch_fiber(poller, fiber_id, [])
    :sys.suspend(poller)

    try do
      assert [%{fiber_id: ^fiber_id}] = Poller.snapshot(poller).eligible
      assert %{session: session} = Poller.live_worker(poller, fiber_id)
      assert String.ends_with?(session, "-shuttle")
      worker = Poller.worker_status(poller, fiber_id)
      assert worker

      assert Poller.session_uuid(poller, fiber_id) ==
               Poller.session_uuid(poller, Poller.metadata_uid(worker))

      assert {:ok, address, epoch} = Poller.context_receiver(poller, fiber_id)
      assert address =~ "shuttle://"
      assert is_integer(epoch)
      assert {:ok, _} = Poller.cached_fiber_documents(poller)
      assert {:ok, {_, _, _}} = Poller.thread_inputs(poller)
      assert is_map(Poller.fiber_stores(poller))
      assert is_map(Poller.parked_index(poller))
      assert is_map(Poller.published_state(poller))

      assert {:command_error, 1, _} =
               Shuttle.Delivery.flush_context(%{
                 fiber: %{"id" => fiber_id, "uid" => Poller.metadata_uid(worker)},
                 felt_store: MockRunner.felt_root()
               })

      {:ok, latest} = Poller.published_state_response(poller)

      conn =
        get(
          api_conn() |> Plug.Conn.put_req_header("if-none-match", latest.etag),
          "/api/v1/state"
        )

      assert conn.status == 304
      assert conn.resp_body == ""
      [age] = Plug.Conn.get_resp_header(conn, "x-state-age-ms")
      assert String.to_integer(age) >= 0
    after
      :sys.resume(poller)
    end
  end

  # ── GET /api/v1/state/composite ──

  test "composite returns local snapshot plus per-origin remote snapshots" do
    # Spin up a RemoteRegistry with a stub client so the composite
    # endpoint has remote data to merge in. The client returns a fake
    # candide snapshot that lists tests/work-on-candide as running.
    defmodule CompositeStubClient do
      @behaviour Shuttle.RemoteRegistry.Client

      @impl true
      def get("http://localhost:4001/api/v1/state", _timeout) do
        body =
          Jason.encode!(%{
            "host" => "candide",
            "eligible" => [%{"fiber_id" => "tests/work-on-candide"}],
            "blocked" => [],
            "retrying" => []
          })

        {:ok, body}
      end

      def get(_url, _timeout), do: {:error, :no_stub}
    end

    # Controller calls Shuttle.RemoteRegistry.snapshots/0, which routes
    # to this test's instance (Shuttle.Env.server/1).
    Env.start_scoped!({
      Shuttle.RemoteRegistry,
      name: nil,
      remotes: [
        %Shuttle.Remote{name: "candide", url: "http://localhost:4001"}
      ],
      client: CompositeStubClient,
      tick_interval_ms: 60_000
    })

    :ok = Shuttle.RemoteRegistry.poll_now()

    conn = get(api_conn(), "/api/v1/state/composite")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)

    assert is_map(body["local"])
    assert is_list(body["local"]["eligible"])

    assert is_map(body["remotes"])
    candide = body["remotes"]["candide"]
    assert candide != nil
    assert candide["stale"] == false
    assert candide["last_polled_at"] != nil
    assert candide["last_error"] == nil
    assert is_map(candide["snapshot"])
    assert candide["snapshot"]["host"] == "candide"
    assert candide["recovery"]["state"] == "healthy"
    assert candide["recovery"]["attempt"] == 0
  end

  test "composite serves published remote snapshots while the registry is busy" do
    defmodule BusyRegistryStubClient do
      @behaviour Shuttle.RemoteRegistry.Client

      @impl true
      def get(_url, _timeout), do: {:ok, Jason.encode!(%{"host" => "candide", "eligible" => []})}
    end

    Env.start_scoped!({
      Shuttle.RemoteRegistry,
      name: nil,
      remotes: [
        %Shuttle.Remote{name: "candide", url: "http://localhost:4001"}
      ],
      client: BusyRegistryStubClient,
      tick_interval_ms: 60_000
    })

    :ok = Shuttle.RemoteRegistry.poll_now()
    :sys.suspend(Shuttle.Env.server(Shuttle.RemoteRegistry))

    try do
      {micros, conn} = :timer.tc(fn -> get(api_conn(), "/api/v1/state/composite") end)
      assert conn.status == 200
      assert micros < 1_000_000
      candide = Jason.decode!(conn.resp_body)["remotes"]["candide"]
      assert candide["snapshot"]["host"] == "candide"
      assert candide["stale"] == false
    after
      :sys.resume(Shuttle.Env.server(Shuttle.RemoteRegistry))
    end
  end

  test "composite degrades gracefully when no RemoteRegistry is running" do
    # No RemoteRegistry in this test's scope; controller
    # should still return a valid composite shape.
    conn = get(api_conn(), "/api/v1/state/composite")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)

    assert is_map(body["local"])
    assert body["remotes"] == %{}
  end

  test "composite serves the last local snapshot while the poller is suspended" do
    :sys.suspend(Shuttle.Env.server(Shuttle.Poller))

    try do
      conn = get(api_conn(), "/api/v1/state/composite")
      assert conn.status == 200
      body = Jason.decode!(conn.resp_body)
      assert is_binary(body["local"]["host"])
      refute Map.has_key?(body["local"], "error")
      assert body["remotes"] == %{}
    after
      :sys.resume(Shuttle.Env.server(Shuttle.Poller))
    end
  end

  # ── GET /api/v1/agents ──

  # `GET /api/v1/agents` shells `shuttle agents --json` and returns its array
  # to the board. Shuttle owns registry contents; the controller tests cover
  # response shape and graceful degradation without requiring a live CLI.

  # ── GET /api/v1/version ──

  test "version returns the daemon build-info shape" do
    conn = get(api_conn(), "/api/v1/version")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)

    assert is_binary(body["git_sha"])
    assert is_binary(body["git_short_sha"])
    assert is_binary(body["built_at"])
    assert body["mix_vsn"] == Shuttle.version()
    assert is_boolean(body["tailnet_dial"]["configured"])
    assert is_list(body["tailnet_dial"]["bridges"])
    assert is_integer(body["poller_publication"]["publish_count"])
    assert is_integer(body["poller_publication"]["state_request_count"])
    assert is_integer(body["poller_publication"]["generation"])
    assert is_integer(body["poller_publication"]["encode_us"])
    assert is_integer(body["poller_publication"]["total_publish_us"])

    if body["git_sha"] != "unknown" do
      assert String.length(body["git_short_sha"]) == 7
      assert String.starts_with?(body["git_sha"], body["git_short_sha"])
    end
  end

  # Poll to a deadline instead of sleeping a guess. Returns false on timeout so
  # the caller's `assert` names the test that timed out.
  # A ceiling of ~30 s, reached only when the condition never holds: a passing
  # test returns as soon as it does, however loaded the machine.
  defp wait_until(fun, remaining_ms \\ 30_000) do
    cond do
      fun.() ->
        true

      remaining_ms <= 0 ->
        false

      true ->
        Process.sleep(20)
        wait_until(fun, remaining_ms - 20)
    end
  end
end
