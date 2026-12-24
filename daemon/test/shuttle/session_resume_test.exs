defmodule Shuttle.SessionResumeTest do
  @moduledoc """
  `Shuttle.SessionResume` and the `/attach` resume leg: the resume command per
  harness (built by the dispatcher's own builder), the working directory read
  from each transcript, the `resume-<uuid>` tmux name, find-before-start, and
  the local vs remote (ssh) attach — with tmux, felt and opener stubbed.
  """
  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Phoenix.ConnTest

  alias Shuttle.SessionResume
  alias Shuttle.Test.{Env, StubPostClient}

  @endpoint ShuttleWeb.Endpoint

  @claude "b8586ace-8ce7-4152-a16c-cffa73822756"
  @codex "01a0c993-6157-7cf2-88c5-c1df7f55c426"
  @pi "01a042f4-6b7f-7f79-9c6c-8140ffd0126c"
  @nocwd "fef866ba-b397-4277-a01b-16fcecc2b256"

  defmodule App do
    def read_thread(id, _opts \\ []) do
      status = Shuttle.SessionResumeTest.Runner.native_status()
      {:ok, %{"id" => id, "status" => %{"type" => status}}}
    end

    def resume_thread(id, opts) do
      owner = Shuttle.Env.app(:session_resume_test_owner)
      send(owner, {:native_resume, id})
      send(owner, {:native_resume_options, id, opts})
      Shuttle.SessionResumeTest.Runner.set_native_status("idle")
      {:ok, %{"id" => id}}
    end
  end

  # Scripted runner: `tmux has-session` answers per `:running`, the registry
  # resolves the agents below, everything else succeeds. Records every call.
  defmodule Runner do
    use Agent

    @agents %{
      "claude-opus-headless" => %{
        "id" => "claude-opus-headless",
        "cli" => "claude",
        "wrapper" => "claude",
        "model" => "opus",
        "effort" => "medium",
        "extra_flags" => "--permission-mode auto",
        "headless" => true,
        "env" => %{"CLAUDE_CODE_PROMPT_CACHE_TTL" => "5m"}
      },
      "codex-luna" => %{
        "id" => "codex-luna",
        "cli" => "codex",
        "wrapper" => "codex",
        "model" => "gpt-6-luna",
        "effort" => "max",
        "extra_flags" => "--approve-for-me"
      }
    }

    def start_link(_ \\ []),
      do: Agent.start_link(fn -> %{calls: [], running: false} end, name: __MODULE__)

    def calls, do: Agent.get(__MODULE__, & &1.calls)
    def native_status, do: Agent.get(__MODULE__, &Map.get(&1, :native_status, "notLoaded"))

    def set_native_status(status),
      do: Agent.update(__MODULE__, &Map.put(&1, :native_status, status))

    def set_running(running), do: Agent.update(__MODULE__, &Map.put(&1, :running, running))
    def set_duplicate(dup), do: Agent.update(__MODULE__, &Map.put(&1, :duplicate, dup))
    def set_ps(result), do: Agent.update(__MODULE__, &Map.put(&1, :ps, result))
    def set_agent_patch(patch), do: Agent.update(__MODULE__, &Map.put(&1, :agent_patch, patch))

    def cmd(command, args, _opts) do
      Agent.update(
        __MODULE__,
        &Map.update!(&1, :calls, fn calls -> calls ++ [{command, args}] end)
      )

      case {command, args} do
        {"tmux", ["has-session" | _]} ->
          if hook = Shuttle.Env.app(:resume_probe_hook), do: hook.()
          if Agent.get(__MODULE__, & &1.running), do: {"", 0}, else: {"can't find session", 1}

        {"shuttle", ["agents", "resolve", id, "--json"]} ->
          case @agents[id] do
            nil ->
              {"unknown agent #{id}", 1}

            agent ->
              {Jason.encode!(
                 Map.merge(agent, Agent.get(__MODULE__, &Map.get(&1, :agent_patch, %{})))
               ), 0}
          end

        {"ps", _} ->
          Agent.get(__MODULE__, &Map.get(&1, :ps, {"", 0}))

        {"tmux", ["new-session" | _]} ->
          if Agent.get(__MODULE__, &Map.get(&1, :duplicate)) do
            set_running(true)
            {"duplicate session: resume-x", 1}
          else
            {"", 0}
          end

        _ ->
          {"", 0}
      end
    end
  end

  defmodule RexRunner do
    def cmd("/bin/echo", args, opts), do: Shuttle.Test.FakeRex.cmd("/bin/echo", args, opts)
    def cmd(command, args, opts), do: Runner.cmd(command, args, opts)
  end

  defmodule StubOpener do
    use Agent
    def start_link(_ \\ []), do: Agent.start_link(fn -> [] end, name: __MODULE__)
    def opened, do: Agent.get(__MODULE__, & &1)

    def open(session, host) do
      Agent.update(__MODULE__, &(&1 ++ [{session, host}]))
      :ok
    end
  end

  setup do
    root = Path.join(System.tmp_dir!(), "shuttle_resume_#{System.unique_integer([:positive])}")
    project = Path.join(root, "work/my project")
    File.mkdir_p!(project)

    claude_dir = Path.join([root, "claude", Shuttle.Harness.Claude.slug(project)])
    codex_dir = Path.join(root, "codex/2026/09/27")
    pi_dir = Path.join(root, "pi/--work--")
    Enum.each([claude_dir, codex_dir, pi_dir], &File.mkdir_p!/1)

    # Claude: an earlier record in another directory is not where the session
    # is filed; the one whose encoding matches the project directory is.
    File.write!(
      Path.join(claude_dir, "#{@claude}.jsonl"),
      Enum.map_join(
        [
          %{"type" => "mode"},
          %{"type" => "user", "cwd" => "/somewhere/else"},
          %{"type" => "user", "cwd" => project}
        ],
        "",
        &(Jason.encode!(&1) <> "\n")
      )
    )

    File.write!(Path.join(claude_dir, "#{@nocwd}.jsonl"), ~s({"type":"user"}\n))

    File.write!(
      Path.join(codex_dir, "rollout-2026-09-27T10-00-00-#{@codex}.jsonl"),
      Jason.encode!(%{"type" => "session_meta", "payload" => %{"id" => @codex, "cwd" => project}}) <>
        "\n"
    )

    File.write!(
      Path.join(pi_dir, "2026-09-27T10-00-00-000Z_#{@pi}.jsonl"),
      Jason.encode!(%{"type" => "session", "id" => @pi, "cwd" => project}) <> "\n"
    )

    ledger = Path.join(root, "sessions.jsonl")

    File.write!(
      ledger,
      Enum.map_join(
        [
          %{
            "session" => @claude,
            "harness" => "claude-code",
            "agent" => "claude-opus-headless",
            "at" => 1
          },
          %{"session" => @codex, "harness" => "codex", "agent" => "codex-luna", "at" => 2},
          %{"session" => @pi, "harness" => "pi", "at" => 3}
        ],
        "",
        &(Jason.encode!(
            Map.merge(&1, %{
              "fiber" => "f",
              "uid" => "U",
              "kind" => "dispatch",
              "host" => Shuttle.Poller.own_host_id()
            })
          ) <>
            "\n")
      )
    )

    env = %{
      "SHUTTLE_CLAUDE_PROJECTS_DIR" => Path.join(root, "claude"),
      "SHUTTLE_CODEX_SESSIONS_DIR" => Path.join(root, "codex"),
      "SHUTTLE_PI_SESSIONS_DIR" => Path.join(root, "pi"),
      "SHUTTLE_UI_DIST" => Path.join(root, "ui"),
      "SHUTTLE_SESSIONS_FILE" => ledger
    }

    Enum.each(env, fn {key, value} -> Env.put_env(key, value) end)

    start_supervised!(Runner)
    start_supervised!(StubOpener)
    Env.put_app_env(:session_resume_test_owner, self())
    Env.put_app_env(:codex_app_client, App)
    Env.put_app_env(:session_resume_runner, Runner)
    Env.put_app_env(:session_resume_live, fn -> [] end)
    Env.put_app_env(:opener_impl, StubOpener)
    Env.put_app_env(:os_type, {:unix, :linux})

    on_exit(fn -> File.rm_rf(root) end)

    {:ok, project: project}
  end

  describe "plan/2" do
    test "claude resumes with the ledger's agent, as the dispatcher would, and never headless", %{
      project: project
    } do
      assert {:ok, plan} = SessionResume.plan(@claude, runner: Runner)
      assert plan.tmux == "resume-" <> @claude
      assert plan.agent == "claude-opus-headless"
      assert plan.cwd == project

      assert plan.command ==
               "CLAUDE_CODE_PROMPT_CACHE_TTL='5m' claude --model 'opus' --effort 'medium' --permission-mode auto --resume '#{@claude}'"
    end

    test "codex resumes with its subcommand, in the rollout's cwd", %{project: project} do
      assert {:ok, plan} = SessionResume.plan(@codex, runner: Runner)
      assert plan.cwd == project

      assert plan.command =~ "codex"
      assert plan.command =~ "resume '#{@codex}'"
      refute plan.command =~ "--remote"
      assert String.starts_with?(plan.command, "env -u TMUX -u TMUX_PANE codex ")
    end

    test "pi with no ledgered agent resumes with the bare CLI, in its header's cwd", %{
      project: project
    } do
      assert {:ok, plan} = SessionResume.plan(@pi, runner: Runner)
      assert plan.agent == "pi"
      assert plan.cwd == project
      assert plan.command =~ ~r/^pi --approve +--session '#{@pi}'$/
    end

    test "a transcript with no usable cwd, or none at all, is refused" do
      assert {:error, reason} = SessionResume.plan(@nocwd, runner: Runner)
      assert reason =~ "no working directory"

      assert {:error, reason} =
               SessionResume.plan("11111111-2222-3333-4444-555555555555", runner: Runner)

      assert reason =~ "no transcript"
      assert {:error, _} = SessionResume.plan("not-a-uuid", runner: Runner)
    end
  end

  describe "prepare/2" do
    test "starts a detached tmux session in the cwd, running the resume script", %{
      project: project
    } do
      assert {:ok, %{tmux_session: tmux, created: true}} =
               SessionResume.prepare(@claude, runner: Runner)

      assert tmux == "resume-" <> @claude
      assert {:ok, %{"conversation_uuid" => @claude}} = Shuttle.Terminal.LaunchAttempts.get(tmux)

      assert [{"tmux", args}] =
               Enum.filter(Runner.calls(), &match?({"tmux", ["new-session" | _]}, &1))

      assert Enum.at(args, Enum.find_index(args, &(&1 == "-s")) + 1) == tmux
      assert Enum.at(args, Enum.find_index(args, &(&1 == "-c")) + 1) == project
      assert ["bash", "-l", script] = Enum.take(args, -3)

      assert Path.basename(script) =~ ~r/^shuttle-run-resume-#{@claude}\.\d+\.sh$/

      body = File.read!(script)
      assert body =~ "unset ROOTDIR"

      assert body =~
               ~S([ -n "${TMUX_PANE:-}" ] && tmux set-option -p -t "$TMUX_PANE" allow-passthrough on 2>/dev/null || true)

      assert {"", 0} = System.cmd("bash", ["-n", "-c", body])
      assert body =~ "tmux list-clients -t '=#{tmux}'"
      assert body =~ "--resume '#{@claude}' || {"
      File.rm(script)
    end

    for probe <- [1, 3] do
      @tag :reachable_terminal
      test "run-script presence at probe #{probe} holds launch but cannot supply an unreachable viewer" do
        Env.put_app_env(:resume_probe_hook, fn ->
          count = Process.get(:resume_probe_count, 0) + 1
          Process.put(:resume_probe_count, count)

          if count == unquote(probe),
            do: Runner.set_ps({"812 1 bash -l /tmp/shuttle-run-resume-#{@claude}.42.sh\n", 0})
        end)

        assert {:error, reason} = SessionResume.prepare(@claude, runner: Runner)
        assert reason =~ "unreachable"
        refute Enum.any?(Runner.calls(), &match?({"tmux", ["new-session" | _]}, &1))
      end
    end

    test "a resume already running is found, not started twice" do
      Runner.set_running(true)

      assert {:ok, %{tmux_session: _, created: false}} =
               SessionResume.prepare(@claude, runner: Runner)

      refute Enum.any?(Runner.calls(), &match?({"tmux", ["new-session" | _]}, &1))
    end
  end

  describe "the fiber's own conversation" do
    setup %{project: project} do
      path = Path.join(project, "f.md")

      Env.put_app_env(:session_resume_fibers, fn ->
        [
          %{
            path: path,
            fiber: %{
              "uid" => "U",
              "id" => "U",
              "slug" => "f",
              "shuttle" => %{"runtime" => %{"session_uuid" => @claude}}
            }
          }
        ]
      end)

      {:ok, path: path}
    end

    test "a reopened session knows its fiber, as a worker does", %{path: path} do
      assert {:ok, %{created: true}} = SessionResume.prepare(@claude, runner: Runner)

      [{"tmux", args}] = Enum.filter(Runner.calls(), &match?({"tmux", ["new-session" | _]}, &1))
      script = List.last(args)
      assert File.read!(script) =~ "export SHUTTLE_FIBER_PATH='#{path}'"
      File.rm(script)
    end

    test "a fiber this host does not run keeps a terminal of its own" do
      assert {:ok, %{tmux_session: "resume-" <> @claude}} =
               SessionResume.prepare(@claude,
                 runner: Runner,
                 dispatch: fn _, _ -> flunk("a foreign fiber launched a worker") end
               )
    end
  end

  # A constitution this host runs: its own session resumes as its worker.
  describe "a constitution's own session" do
    setup %{project: project} do
      Env.put_app_env(:session_resume_fibers, fn ->
        [
          %{
            path: Path.join(project, "f.md"),
            fiber: %{
              "uid" => "U",
              "id" => "f",
              "slug" => "f",
              "shuttle" => %{
                "host" => "here",
                "project_dir" => project,
                "resolved" => %{"agent" => %{"cli" => "claude"}},
                "runtime" => %{"session_uuid" => "00000000-0000-4000-8000-000000000000"}
              }
            }
          }
        ]
      end)

      owner = self()

      opts = [
        runner: Runner,
        own_host_id: "here",
        live_worker: fn _ -> nil end,
        dispatch: fn fiber, opts ->
          send(owner, {:dispatch, fiber, opts})
          {:ok, "f-U-shuttle"}
        end
      ]

      {:ok, opts: opts}
    end

    test "resumes as the card's worker: that session, the human's turn, where it ran", %{
      opts: opts,
      project: project
    } do
      assert {:ok, %{tmux_session: "f-U-shuttle", created: true}} =
               SessionResume.prepare(@claude, opts)

      assert_received {:dispatch, "U", dispatch}
      assert dispatch[:force] and dispatch[:ad_hoc]
      assert dispatch[:resume_session] == @claude
      assert dispatch[:work_dir] == project
      refute Keyword.has_key?(dispatch, :project_dir)
      refute Keyword.has_key?(dispatch, :user_message)
      refute Enum.any?(Runner.calls(), &match?({"tmux", ["new-session" | _]}, &1))
    end

    test "the live worker's own session attaches to it", %{opts: opts} do
      Runner.set_running(true)

      opts =
        Keyword.put(opts, :live_worker, fn _ ->
          %{session: "f-U-shuttle", session_uuid: @claude}
        end)

      assert {:ok, %{tmux_session: "f-U-shuttle", created: false}} =
               SessionResume.prepare(@claude, opts)

      refute_received {:dispatch, _, _}
    end

    test "another session while a worker is live is refused: one live conversation", %{
      opts: opts
    } do
      opts =
        Keyword.put(opts, :live_worker, fn _ ->
          %{session: "f-U-shuttle", session_uuid: "other"}
        end)

      assert {:error, {:live, message}} = SessionResume.prepare(@claude, opts)
      assert message =~ "live worker (session other)"
      refute_received {:dispatch, _, _}
    end

    test "a session of another harness than the card's agent is refused", %{opts: opts} do
      assert {:error, message} = SessionResume.prepare(@codex, opts)
      assert message =~ "ran under codex"
      refute_received {:dispatch, _, _}
    end

    test "a refused launch says why", %{opts: opts} do
      opts =
        Keyword.put(opts, :dispatch, fn _, _ ->
          {:error, {:transcript_held, "pid 7 holds the transcript"}}
        end)

      assert {:error, "pid 7 holds the transcript"} = SessionResume.prepare(@claude, opts)
    end

    test "a session already open in a terminal of its own opens that, and arms nothing",
         %{opts: opts} do
      Runner.set_running(true)
      tmux = "resume-" <> @claude
      assert {:ok, %{tmux_session: ^tmux, created: false}} = SessionResume.prepare(@claude, opts)
      refute_received {:dispatch, _, _}
    end

    test "the ledger's uid finds a renamed card, and a card that took its old name is not it",
         %{opts: opts, project: project} do
      Env.put_app_env(:session_resume_fibers, fn ->
        [
          %{
            path: Path.join(project, "f.md"),
            fiber: %{
              "uid" => "OTHER",
              "id" => "f",
              "slug" => "f",
              "shuttle" => %{"host" => "here", "resolved" => %{"agent" => %{"cli" => "claude"}}}
            }
          },
          %{
            path: Path.join(project, "renamed.md"),
            fiber: %{
              "uid" => "U",
              "id" => "renamed",
              "slug" => "renamed",
              "shuttle" => %{"host" => "here", "resolved" => %{"agent" => %{"cli" => "claude"}}}
            }
          }
        ]
      end)

      assert {:ok, %{tmux_session: "f-U-shuttle"}} = SessionResume.prepare(@claude, opts)
      assert_received {:dispatch, "U", _}
    end
  end

  describe "Rex primary" do
    @describetag :tmp_dir

    setup %{tmp_dir: dir} do
      Env.put_app_env(:terminal_backend, Shuttle.Terminal.Rex)
      Env.put_app_env(:fake_rex, start_supervised!(Shuttle.Test.FakeRex))
      Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
      Env.put_env("SHUTTLE_DATA_DIR", dir)
      File.ln_s!(System.find_executable("id"), Path.join(dir, "id"))
      File.write!(Path.join(dir, "tmux"), "#!/bin/sh\nexit 1\n")
      File.chmod!(Path.join(dir, "tmux"), 0o755)
      Env.put_env("PATH", dir)
      :ok
    end

    test "historical resume launches in Rex with its environment and no client wait" do
      assert {:ok, %{tmux_session: name, created: true}} =
               SessionResume.prepare(@pi, runner: RexRunner)

      assert name == "resume-" <> @pi
      body = rex_script()
      assert body =~ "unset TMUX TMUX_PANE"
      assert body =~ "export PATH="
      refute body =~ "allow-passthrough"
      assert {"", 0} = System.cmd("bash", ["-n", "-c", body])
      assert body =~ "--session '#{@pi}'"
      refute body =~ "list-clients"
      refute Enum.any?(Runner.calls(), &match?({"tmux", ["new-session" | _]}, &1))
    end

    test "a concurrent launch inside the facade reuses the resume" do
      Env.put_app_env(:fake_rex_hook, fn
        "session.list" ->
          count = Process.get(:rex_resume_probes, 0) + 1
          Process.put(:rex_resume_probes, count)

          if count == 2 do
            Shuttle.Test.FakeRex.sessions(%{
              "session:concurrent" => %{
                label: "resume-" <> @pi,
                blocks: [
                  %{
                    "block_id" => "block:concurrent",
                    "label" => "resume-" <> @pi,
                    "window_id" => "window:concurrent"
                  }
                ]
              }
            })
          end

        _ ->
          :ok
      end)

      assert {:ok, %{tmux_session: "resume-" <> @pi, created: false}} =
               SessionResume.prepare(@pi, runner: RexRunner)

      refute Enum.any?(Shuttle.Test.FakeRex.calls(), fn {_, argv, _} ->
               "session.create" in argv
             end)
    end

    test "a pre-flip tmux resume is reused rather than duplicated in Rex" do
      Runner.set_running(true)
      assert {:ok, %{created: false}} = SessionResume.prepare(@pi, runner: RexRunner)

      refute Enum.any?(Shuttle.Test.FakeRex.calls(), fn {_, argv, _} ->
               "session.create" in argv
             end)
    end
  end

  defp rex_script do
    assert [{_, _, opts}] =
             Enum.filter(Shuttle.Test.FakeRex.calls(), fn {_, argv, _} ->
               "session.create" in argv
             end)

    spec = Jason.decode!(opts[:input])
    ["bash", "-l", path] = hd(spec["initial_windows"])["layout"]["block"]["options"]["command"]
    on_exit(fn -> File.rm(path) end)
    File.read!(path)
  end

  describe "never a second process on a live worker's transcript" do
    test "prepare refuses a session a worker is running, and starts nothing" do
      assert {:error, {:live, reason}} =
               SessionResume.prepare(@claude, runner: Runner, live_sessions: fn -> [@claude] end)

      assert reason =~ "running worker"
      assert Runner.calls() == []
    end

    test "prepare refuses a session a process tmux cannot see still holds" do
      Runner.set_ps(
        {"""
           700     1 tmux: server
           812   700 bash -l /tmp/shuttle-run-9859.sh
           813   812 claude --resume #{@claude}
         """, 0}
      )

      assert {:error, {:live, reason}} = SessionResume.prepare(@claude, runner: Runner)
      assert reason =~ "pid 813"
      assert reason =~ "kill -USR1 700"
      refute Enum.any?(Runner.calls(), &match?({"tmux", ["new-session" | _]}, &1))
    end

    test "prepare refuses when the process scan cannot run" do
      Runner.set_ps({"ps: boom", 1})

      assert {:error, reason} = SessionResume.prepare(@claude, runner: Runner)
      assert reason =~ "could not check"
      refute Enum.any?(Runner.calls(), &match?({"tmux", ["new-session" | _]}, &1))
    end

    test "both routes answer 409" do
      Env.put_app_env(:session_resume_live, fn -> [@codex] end)

      for route <- ["/api/v1/attach", "/api/v1/sessions/resume"] do
        assert %{"error" => reason} =
                 post(api_conn(), route, Jason.encode!(%{"session" => @codex}))
                 |> json_response(409)

        assert reason =~ "attach"
      end

      assert StubOpener.opened() == []
    end
  end

  test "a double click that races tmux's duplicate-session error is the session, not a failure" do
    Runner.set_duplicate(true)

    assert {:ok, %{created: false, tmux_session: tmux}} =
             SessionResume.prepare(@pi, runner: Runner)

    assert tmux == "resume-" <> @pi
  end

  describe "POST /api/v1/attach with a session" do
    test "a local session resumes here and the tab attaches to it" do
      body =
        post(api_conn(), "/api/v1/attach", Jason.encode!(%{"session" => @codex}))
        |> json_response(200)

      assert body == %{"attached" => true, "session" => "resume-" <> @codex}
      assert StubOpener.opened() == [{"resume-" <> @codex, nil}]
    end

    test "a live worker's tmux session still attaches as before" do
      post(
        api_conn(),
        "/api/v1/attach",
        Jason.encode!(%{"tmux_session" => "debug-U-shuttle", "shuttle_host" => "hub-a"})
      )
      |> json_response(200)

      assert StubOpener.opened() == [{"debug-U-shuttle", "hub-a"}]
      assert Runner.calls() == []
    end

    test "nothing to resume is a 422 and opens no tab" do
      assert %{"error" => reason} =
               post(api_conn(), "/api/v1/attach", Jason.encode!(%{"session" => @nocwd}))
               |> json_response(422)

      assert reason =~ "no working directory"
      assert StubOpener.opened() == []
    end

    test "a non-string host is a 400, and an unknown one is named" do
      post(api_conn(), "/api/v1/attach", Jason.encode!(%{"session" => @pi, "shuttle_host" => 7}))
      |> json_response(400)

      assert %{"error" => reason} =
               post(
                 api_conn(),
                 "/api/v1/attach",
                 Jason.encode!(%{"session" => @pi, "shuttle_host" => "nowhere"})
               )
               |> json_response(422)

      assert reason =~ "unknown origin \"nowhere\""
      assert StubOpener.opened() == []
    end

    test "a malformed id is a 400" do
      post(api_conn(), "/api/v1/attach", Jason.encode!(%{"session" => "x; rm -rf /"}))
      |> json_response(400)

      assert StubOpener.opened() == []
    end

    test "a remote session is started on its host, then attached over that host's ssh path" do
      StubPostClient.start!()
      Env.put_app_env(:write_forward_client, StubPostClient)
      Env.put_app_env(:remotes, [%{name: "hub-a", port: 4001, ssh: "hub-a-login"}])

      StubPostClient.set_response(
        {:ok, 200, Jason.encode!(%{"tmux_session" => "resume-" <> @pi, "created" => true})}
      )

      body =
        post(
          api_conn(),
          "/api/v1/attach",
          Jason.encode!(%{"session" => @pi, "shuttle_host" => "hub-a"})
        )
        |> json_response(200)

      assert body["session"] == "resume-" <> @pi
      assert StubPostClient.last().url =~ "/api/v1/sessions/resume"
      assert Jason.decode!(StubPostClient.last().body) == %{"session" => @pi}
      # Nothing is started here: the transcript is the remote's.
      assert Runner.calls() == []
      assert StubOpener.opened() == [{"resume-" <> @pi, "hub-a"}]
      # And the fleet resolves the ssh destination for that host.
      assert Shuttle.OriginRouter.ssh_destination("hub-a") == {:ok, "hub-a-login"}

      StubPostClient.set_response(
        {:ok, 404, Jason.encode!(%{"errors" => %{"detail" => "Not Found"}})}
      )

      assert %{"error" => reason} =
               post(
                 api_conn(),
                 "/api/v1/attach",
                 Jason.encode!(%{"session" => @pi, "shuttle_host" => "hub-a"})
               )
               |> json_response(502)

      assert reason =~ "deploy"

      StubPostClient.set_response({:ok, 422, Jason.encode!(%{"error" => "no transcript"})})

      assert %{"error" => "hub-a: no transcript"} =
               post(
                 api_conn(),
                 "/api/v1/attach",
                 Jason.encode!(%{"session" => @pi, "shuttle_host" => "hub-a"})
               )
               |> json_response(422)
    end

    test "a tmux-only host refuses past-session attach before starting a resumed session" do
      StubPostClient.start!()
      Env.put_app_env(:write_forward_client, StubPostClient)
      Env.put_app_env(:opener_impl, Shuttle.Opener)
      Env.put_app_env(:terminal_backend, Shuttle.Terminal.Tmux)
      Env.put_app_env(:remotes, [%{name: "hub-a", port: 4001, ssh: "hub-a-login"}])

      assert %{"error" => reason} =
               post(api_conn(), "/api/v1/attach", Jason.encode!(%{"session" => @pi}))
               |> json_response(502)

      assert reason =~ "shuttle attach <fiber>"
      assert Runner.calls() == []

      assert %{"error" => remote_reason} =
               post(
                 api_conn(),
                 "/api/v1/attach",
                 Jason.encode!(%{"session" => @pi, "shuttle_host" => "hub-a"})
               )
               |> json_response(502)

      assert remote_reason =~ "shuttle attach <fiber>"
      assert Runner.calls() == []
      assert StubPostClient.last() == nil
    end
  end

  test "POST /api/v1/sessions/resume starts the resume on this host only" do
    assert %{"tmux_session" => tmux, "created" => true} =
             post(api_conn(), "/api/v1/sessions/resume", Jason.encode!(%{"session" => @pi}))
             |> json_response(200)

    assert tmux == "resume-" <> @pi
    assert StubOpener.opened() == []
  end
end
