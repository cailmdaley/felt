defmodule Shuttle.SwarmTest do
  use ExUnit.Case, async: true

  alias Shuttle.{Dispatcher, Harness, Swarm}
  require Shuttle.Dispatcher
  alias Shuttle.Dispatcher.Prompt
  alias Shuttle.Poller.Snapshot

  @moduletag :tmp_dir

  @session_uuid "5c5ba231-0650-4246-af91-99f7aee62353"
  @other_uuid "6d6cb342-1761-5357-b002-0008bff73464"

  defp write_swarm_fixture!(brain_root, session_uuid, opts \\ []) do
    dir = Path.join([brain_root, session_uuid, ".system_generated", "swarm"])
    File.mkdir_p!(dir)

    ws_dir = Keyword.get(opts, :workspace)

    File.write!(
      Path.join(dir, "swarm.json"),
      Jason.encode!(%{
        "version" => 1,
        "backend" => "local",
        "swarm_id" => session_uuid,
        "created_at" => "2027-01-02T01:19:21Z"
      })
    )

    parser_member =
      %{
        "conversation_id" => "aaaa1111-1111-1111-1111-111111111111",
        "role" => "worker",
        "phase" => "RUNNING",
        "wake_mode" => "mentions",
        "killed" => false,
        "model" => "gemini-4-neon-xhigh",
        "workspace_mode" => "share"
      }
      |> then(fn m -> if ws_dir, do: Map.put(m, "workspace", ws_dir), else: m end)

    File.write!(
      Path.join(dir, "members.json"),
      Jason.encode!(%{
        "title" => "Parser and UI Constellation",
        "members" => %{
          "coordinator" => %{
            "conversation_id" => session_uuid,
            "role" => "coordinator",
            "phase" => "RUNNING",
            "wake_mode" => "anything",
            "killed" => false,
            "model" => "gemini-4-neon-xhigh",
            "workspace_mode" => "inherit"
          },
          "parser" => parser_member,
          "ui" => %{
            "conversation_id" => "bbbb2222-2222-2222-2222-222222222222",
            "role" => "worker",
            "phase" => "RUNNING",
            "wake_mode" => "working",
            "killed" => false,
            "model" => "gemini-4-neon-xhigh",
            "workspace_mode" => "share"
          },
          "verifier" => %{
            "conversation_id" => "cccc3333-3333-3333-3333-333333333333",
            "role" => "worker",
            "phase" => "RUNNING",
            "wake_mode" => "mentions",
            "killed" => false,
            "model" => "gemini-4-neon-xhigh",
            "workspace_mode" => "inherit"
          },
          "old-helper" => %{
            "conversation_id" => "dddd4444-4444-4444-4444-444444444444",
            "role" => "worker",
            "phase" => "RUNNING",
            "wake_mode" => "mentions",
            "killed" => true,
            "model" => "gemini-4-neon-xhigh",
            "workspace_mode" => "inherit"
          },
          "monitor" => %{
            "conversation_id" => "eeee5555-5555-5555-5555-555555555555",
            "role" => "worker",
            "phase" => "RUNNING",
            "wake_mode" => "mentions",
            "killed" => false,
            "model" => "gemini-4-neon-xhigh",
            "workspace_mode" => "inherit"
          }
        }
      })
    )

    File.write!(
      Path.join(dir, "plan.json"),
      Jason.encode!(%{
        "goal" => %{
          "title" => "Ship parser and constellation",
          "line" => "Implement parser, build UI, verify end-to-end."
        },
        "tasks" => %{
          "parser" => "Parse swarm JSON on disk",
          "ui" => "Draw satellite orbs on map",
          "verifier" => "Verify diff and tests"
        }
      })
    )

    board_lines = [
      %{
        "seq" => 1,
        "agent" => "coordinator",
        "text" => "@parser Implement swarm parser",
        "time" => "2027-01-02 01:20:00",
        "kind" => "brief"
      },
      %{
        "seq" => 2,
        "agent" => "parser",
        "text" =>
          "@coordinator [done] Implemented parser with fixture coverage.\nScreenshot: /tmp/shot.png | Swarm constellation",
        "time" => "2027-01-02 01:25:00"
      },
      %{
        "seq" => 3,
        "agent" => "ui",
        "text" => "@coordinator blocked: should satellites show stopped workers too?",
        "time" => "2027-01-02 01:26:00"
      }
    ]

    File.write!(
      Path.join(dir, "board.jsonl"),
      Enum.map_join(board_lines, "\n", &Jason.encode!/1) <> "\n"
    )

    dir
  end

  defp init_git_workspace!(root) do
    ws = Path.join(root, "worker-ws")
    env = [
      {"GIT_AUTHOR_NAME", "Ada"},
      {"GIT_AUTHOR_EMAIL", "ada@example.test"},
      {"GIT_COMMITTER_NAME", "Ada"},
      {"GIT_COMMITTER_EMAIL", "ada@example.test"}
    ]

    {_, 0} = System.cmd("git", ["init", "-b", "main", ws], env: env, stderr_to_stdout: true)
    File.write!(Path.join(ws, "README.md"), "hello\n")
    {_, 0} = System.cmd("git", ["-C", ws, "add", "README.md"], env: env, stderr_to_stdout: true)
    {_, 0} = System.cmd("git", ["-C", ws, "commit", "-m", "initial"], env: env, stderr_to_stdout: true)
    {_, 0} = System.cmd("git", ["-C", ws, "checkout", "-b", "swarm-parser"], env: env, stderr_to_stdout: true)
    File.write!(Path.join(ws, "parser.ex"), "defmodule P, do: nil\n")
    {_, 0} = System.cmd("git", ["-C", ws, "add", "parser.ex"], env: env, stderr_to_stdout: true)
    {_, 0} = System.cmd("git", ["-C", ws, "commit", "-m", "feat: add parser"], env: env, stderr_to_stdout: true)
    ws
  end

  describe "Shuttle.Swarm reading and caching" do
    test "returns nil / :no_swarm on non-swarm or invalid sessions", %{tmp_dir: root} do
      assert Swarm.summary(@other_uuid, antigravity_root: root) == nil
      assert Swarm.read(@other_uuid, antigravity_root: root) == {:error, :no_swarm}
      assert Swarm.summary("../escape", antigravity_root: root) == nil
      assert Swarm.read("../escape", antigravity_root: root) == {:error, :invalid_session}
    end

    test "parses members, plan, board, counts, collection, git, and since/limit", %{
      tmp_dir: root
    } do
      ws = init_git_workspace!(root)
      write_swarm_fixture!(root, @session_uuid, workspace: ws)

      assert {:ok, state} =
               Swarm.read(@session_uuid,
                 antigravity_root: root,
                 collect: true,
                 inspect_git: true
               )

      assert state.active == true
      assert state.summary["title"] == "Parser and UI Constellation"
      assert state.summary["worker_count"] == 5
      assert state.summary["working_count"] == 1
      assert state.summary["done_count"] == 1
      assert state.summary["waiting_count"] == 2
      assert state.summary["killed_count"] == 1
      assert state.summary["last_seq"] == 3
      assert state.summary["post_count"] == 3
      assert state.summary["goal"]["title"] == "Ship parser and constellation"

      parser = Enum.find(state.workers, &(&1["name"] == "parser"))
      assert parser["status"] == "done"
      assert parser["task"] == "Parse swarm JSON on disk"
      assert parser["git"]["branch"] == "swarm-parser"
      assert parser["git"]["commit_count"] == 1

      col = state.collection
      assert length(col["done"]) == 1
      assert hd(col["done"])["agent"] == "parser"
      assert length(col["blockers"]) == 1
      assert hd(col["blockers"])["agent"] == "ui"
      assert col["screenshots"] == ["/tmp/shot.png | Swarm constellation"]
      assert Enum.map(col["pending"], & &1["name"]) == ["ui", "verifier"]

      assert {:ok, since_state} = Swarm.read(@session_uuid, antigravity_root: root, since: 2)
      assert Enum.map(since_state.posts, & &1["seq"]) == [3]

      assert {:ok, limit_state} = Swarm.read(@session_uuid, antigravity_root: root, limit: 1)
      assert Enum.map(limit_state.posts, & &1["seq"]) == [3]
    end

    test "ETS signature cache refreshes immediately when board.jsonl changes", %{tmp_dir: root} do
      dir = write_swarm_fixture!(root, @session_uuid)

      s1 = Swarm.summary(@session_uuid, antigravity_root: root)
      assert s1["last_seq"] == 3
      assert s1["done_count"] == 1

      # Cache hit with unchanged mtime+size returns equal summary
      assert Swarm.summary(@session_uuid, antigravity_root: root) == s1

      # Append a [done] post from ui -> size changes, cache invalidates immediately
      new_post =
        Jason.encode!(%{
          "seq" => 4,
          "agent" => "ui",
          "text" => "@coordinator [done] Satellites drawn.",
          "time" => "2027-01-02 01:30:00"
        }) <> "\n"

      File.write!(Path.join(dir, "board.jsonl"), new_post, [:append])

      # Also mark ui wake_mode=mentions in members.json so status transitions to done
      members_path = Path.join(dir, "members.json")
      members = members_path |> File.read!() |> Jason.decode!()
      members = put_in(members, ["members", "ui", "wake_mode"], "mentions")
      File.write!(members_path, Jason.encode!(members))

      s2 = Swarm.summary(@session_uuid, antigravity_root: root)
      assert s2["last_seq"] == 4
      assert s2["done_count"] == 2
      assert s2["working_count"] == 0
    end
  end

  describe "Poller.Snapshot.put_runtime/4 swarm stamping" do
    test "stamps runtime.swarm for active swarm coordinator and omits it for non-swarm", %{
      tmp_dir: root
    } do
      Shuttle.Test.Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", root)
      write_swarm_fixture!(root, @session_uuid)

      uid = "01J00000000000000000000001"

      running = %{
        uid => %{
          fiber_id: "work/swarm-coord",
          uid: uid,
          session: "swarm-coord-#{uid}-shuttle",
          session_uuid: @session_uuid,
          agent_id: "agy-neon",
          state: "running",
          started_at: DateTime.utc_now(),
          last_activity_at: DateTime.utc_now()
        }
      }

      index = Snapshot.runtime_index(running, %{})

      swarm_entry = %{
        fiber: %{"uid" => uid, "id" => "work/swarm-coord", "shuttle" => %{"swarm" => true}}
      }

      stamped = Snapshot.put_runtime(swarm_entry, index)
      assert stamped.runtime.swarm["title"] == "Parser and UI Constellation"
      assert stamped.runtime.swarm["worker_count"] == 5
      assert stamped.runtime.swarm["working_count"] == 1
      assert stamped.runtime.swarm["last_seq"] == 3

      non_swarm_uid = "01J00000000000000000000002"

      non_swarm_running = %{
        non_swarm_uid => %{
          fiber_id: "work/plain-worker",
          uid: non_swarm_uid,
          session: "plain-worker-#{non_swarm_uid}-shuttle",
          session_uuid: @other_uuid,
          agent_id: "agy-neon",
          state: "running",
          started_at: DateTime.utc_now(),
          last_activity_at: DateTime.utc_now()
        }
      }

      plain_index = Snapshot.runtime_index(non_swarm_running, %{})
      plain_entry = %{fiber: %{"uid" => non_swarm_uid, "id" => "work/plain-worker"}}
      plain_stamped = Snapshot.put_runtime(plain_entry, plain_index)
      refute Map.has_key?(plain_stamped.runtime, :swarm)
    end
  end

  describe "Dispatcher.Prompt swarm prefix" do
    test "prepends /swarm at byte 0 on fresh and standing prompts while keeping Fiber line discoverable" do
      prompt = Prompt.render_prompt("work/swarm-demo", swarm: true, felt_store: "/tmp/store")
      assert String.starts_with?(prompt, "/swarm ")
      assert Harness.names_fiber?(prompt, "work/swarm-demo")

      standing =
        Prompt.render_standing_run_prompt("work/swarm-demo", "2027-01-02",
          swarm: true,
          felt_store: "/tmp/store"
        )

      assert String.starts_with?(standing, "/swarm ")
      assert Harness.names_fiber?(standing, "work/swarm-demo")

      # Resume prompt must NOT re-prepend /swarm
      resumed =
        Prompt.render_resume_prompt("work/swarm-demo", swarm: true, felt_store: "/tmp/store")

      refute String.starts_with?(resumed, "/swarm ")
      assert Harness.names_fiber?(resumed, "work/swarm-demo")
    end
  end

  describe "Dispatcher.dispatch/2 swarm launch" do
    defmodule SwarmRunner do
      @behaviour Shuttle.Runner

      def cmd("shuttle", ["-C", _store, "show", fiber_id, "--json" | _], _opts),
        do: show_fiber(fiber_id)

      def cmd("shuttle", ["show", fiber_id, "--json" | _], _opts),
        do: show_fiber(fiber_id)

      def cmd("shuttle", ["agents", "resolve", "agy-neon" | _], _opts) do
        resolved = %{
          "id" => "agy-neon",
          "cli" => "antigravity",
          "harness" => Shuttle.Test.HarnessFacts.facts("antigravity"),
          "wrapper" => "agy",
          "model" => "gemini-4-neon",
          "effort" => "xhigh"
        }

        {Jason.encode!(resolved), 0}
      end

      def cmd("shuttle", ["-C", _store, "mark-runtime" | _], _opts), do: {"", 0}
      def cmd("shuttle", ["mark-runtime" | _], _opts), do: {"", 0}
      def cmd("bash", ["-lc", "type -t " <> _], _opts), do: {"file\n", 0}
      def cmd("tmux", ["has-session" | _], _opts), do: {"can't find session", 1}
      def cmd("tmux", ["ls" | _], _opts), do: {"other: 1 windows\n", 0}

      def cmd("tmux", ["new-session" | args], _opts) do
        script_path = List.last(args)
        script = if File.regular?(script_path), do: File.read!(script_path), else: script_path
        Process.put({__MODULE__, :launched_script}, script)
        {"", 0}
      end

      def cmd(_cmd, _args, _opts), do: {"", 0}

      defp show_fiber(fiber_id) do
        fiber = Process.get({__MODULE__, :fiber, fiber_id})
        {Jason.encode!(fiber), 0}
      end
    end

    test "launches agy with /swarm at byte 0 for shuttle.swarm=true", %{tmp_dir: root} do
      Shuttle.Test.Env.put_env("SHUTTLE_TERMINAL", "tmux")
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", root)
      uid = "01J00000000000000000000011"

      fiber = %{
        "id" => "work/swarm-launch",
        "uid" => uid,
        "status" => "active",
        "path" => Path.join(root, ".felt/work/swarm-launch/swarm-launch.md"),
        "shuttle" => %{
          "kind" => "oneshot",
          "host" => "test-host",
          "project_dir" => root,
          "swarm" => true,
          "resolved" => %{
            "agent" => %{
              "id" => "agy-neon",
              "cli" => "antigravity",
              "harness" => Shuttle.Test.HarnessFacts.facts("antigravity"),
              "wrapper" => "agy",
              "model" => "gemini-4-neon",
              "effort" => "xhigh"
            }
          }
        }
      }

      Process.put({SwarmRunner, :fiber, "work/swarm-launch"}, fiber)

      assert {:ok, session} =
               Dispatcher.dispatch("work/swarm-launch",
                 runner: SwarmRunner,
                 work_dir: root,
                 felt_store: root,
                 own_host_id: "test-host"
               )

      assert session == "swarm-launch-#{uid}-shuttle"
      script = Process.get({SwarmRunner, :launched_script})
      assert script =~ "agy "
      assert script =~ "gemini-4-neon-xhigh"
      assert script =~ "-i '/swarm You are a Shuttle worker."
      assert script =~ "Fiber: work/swarm-launch"
    end

    test "defaults unset agent to agy-neon at xhigh when swarm: true is passed on dispatch", %{
      tmp_dir: root
    } do
      Shuttle.Test.Env.put_env("SHUTTLE_TERMINAL", "tmux")
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", root)
      uid = "01J00000000000000000000012"

      fiber = %{
        "id" => "work/swarm-transient",
        "uid" => uid,
        "status" => "active",
        "path" => Path.join(root, ".felt/work/swarm-transient/swarm-transient.md"),
        "shuttle" => %{
          "kind" => "oneshot",
          "host" => "test-host",
          "project_dir" => root,
          "resolved" => %{
            "agent" => %{
              "id" => "claude-opus",
              "cli" => "claude",
              "chosen" => true,
              "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
              "wrapper" => "claude",
              "model" => "opus"
            }
          }
        }
      }

      Process.put({SwarmRunner, :fiber, "work/swarm-transient"}, fiber)

      assert {:ok, _session} =
               Dispatcher.dispatch("work/swarm-transient",
                 runner: SwarmRunner,
                 work_dir: root,
                 felt_store: root,
                 own_host_id: "test-host",
                 swarm: true
               )

      script = Process.get({SwarmRunner, :launched_script})
      assert script =~ "agy "
      assert script =~ "gemini-4-neon-xhigh"
      assert script =~ "-i '/swarm You are a Shuttle worker."
    end

    test "refuses explicit non-antigravity agent when swarm: true", %{tmp_dir: root} do
      Shuttle.Test.Env.put_env("SHUTTLE_TERMINAL", "tmux")
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", root)
      uid = "01J00000000000000000000013"

      fiber = %{
        "id" => "work/swarm-bad-agent",
        "uid" => uid,
        "status" => "active",
        "path" => Path.join(root, ".felt/work/swarm-bad-agent/swarm-bad-agent.md"),
        "shuttle" => %{
          "kind" => "oneshot",
          "host" => "test-host",
          "project_dir" => root,
          "agent" => "claude-opus",
          "resolved" => %{
            "agent" => %{
              "id" => "claude-opus",
              "cli" => "claude",
              "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
              "wrapper" => "claude",
              "model" => "opus"
            }
          }
        }
      }

      Process.put({SwarmRunner, :fiber, "work/swarm-bad-agent"}, fiber)

      assert {:error, {:invalid_axes, msg}} =
               Dispatcher.dispatch("work/swarm-bad-agent",
                 runner: SwarmRunner,
                 work_dir: root,
                 felt_store: root,
                 own_host_id: "test-host",
                 swarm: true
               )

      assert msg =~ "requires an antigravity agent"
      assert Dispatcher.refusal?(:invalid_axes, msg)
    end
  end
end
