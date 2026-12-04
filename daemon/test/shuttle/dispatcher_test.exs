defmodule Shuttle.DispatcherTest do
  use ExUnit.Case, async: true
  use ExUnitProperties

  alias Shuttle.Dispatcher
  alias Shuttle.Test.FiberUid

  require Shuttle.Dispatcher
  alias Shuttle.Agents

  defmodule RexRunner do
    def cmd("/bin/echo", args, opts), do: Shuttle.Test.FakeRex.cmd("/bin/echo", args, opts)
    def cmd(command, args, opts), do: Shuttle.DispatcherTest.MockRunner.cmd(command, args, opts)
  end

  # ── Mock Runner ──

  defmodule MockRunner do
    import Shuttle.Test.TmuxSessions

    @behaviour Shuttle.Runner

    use Agent

    @empty %{
      commands: [],
      tmux_sessions: MapSet.new(),
      # Wrapper tokens the mock login bash resolves to something other than an
      # executable — keyed token → what `type -t` reports, or `:missing` /
      # `:wedged`. Everything not listed resolves as a plain `file` on PATH,
      # which is what the vast majority of tests want.
      wrapper_kinds: %{},
      # Whether THIS host has a tmux server, as `tmux ls` would answer:
      # `:present` (the default — every pre-existing test predates the macOS
      # tmux-server preflight and must be unaffected), `:absent` (tmux's own
      # no-server message) or `:timeout`.
      tmux_server: :present,
      fiber_overrides: %{}
    }

    def start_link(_ \\ []) do
      Agent.start_link(fn -> @empty end, name: __MODULE__)
    end

    def reset do
      Agent.update(__MODULE__, fn _ -> @empty end)
    end

    @doc """
    Makes the mock login bash report `kind` for `wrapper` — `:missing` (nothing
    of that name in a `bash -l` environment), `:wedged` (the probe never
    answers), or a `type -t` word like `"alias"` / `"function"`.
    """
    def set_wrapper_kind(wrapper, kind) do
      Agent.update(__MODULE__, fn state ->
        %{state | wrapper_kinds: Map.put(state.wrapper_kinds, wrapper, kind)}
      end)
    end

    def wrapper_kinds do
      Agent.get(__MODULE__, & &1.wrapper_kinds)
    end

    @doc """
    Sets what `tmux ls` reports about a tmux SERVER on this host — `:present`,
    `:absent` or `:timeout`. Distinct from `add_tmux_session/1`, which is about
    a named session on an existing server.
    """
    def set_tmux_server(state) when state in [:present, :absent, :timeout] do
      Agent.update(__MODULE__, fn s -> %{s | tmux_server: state} end)
    end

    def tmux_server do
      Agent.get(__MODULE__, & &1.tmux_server)
    end

    @doc "Records a non-runner side effect (a kitty launch) in command order."
    def record(command, args) do
      Agent.update(__MODULE__, fn s -> %{s | commands: s.commands ++ [{command, args}]} end)
    end

    def add_tmux_session(session) do
      Agent.update(__MODULE__, fn state ->
        %{state | tmux_sessions: MapSet.put(state.tmux_sessions, session)}
      end)
    end

    def commands do
      Agent.get(__MODULE__, & &1.commands)
    end

    def override_fiber(id, fiber) do
      Agent.update(__MODULE__, fn state ->
        put_in(state.fiber_overrides[id], fiber)
      end)
    end

    def tmux_sessions do
      Agent.get(__MODULE__, & &1.tmux_sessions)
    end

    # Test fiber registry: id → %{status:, tags:, shuttle:}.
    #
    # Felt show returns ordinary frontmatter without a resolved facet; the
    # separate `shuttle show -j` response includes `shuttle.resolved.agent`.
    # `felt show --field shuttle` emits structured values as YAML; `--field
    # tags` emits sequences of scalars one-per-line. The command handler below
    # provides the corresponding shapes for both CLI names. Shuttle resolves
    # each dispatchable fiber's agent; these fixtures carry that resolved record
    # with the same omitted-false keys as Shuttle JSON.
    @claude_opus_resolved %{
      "id" => "claude-opus",
      "cli" => "claude",
      "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
      "wrapper" => "claude",
      "model" => "opus",
      "extra_flags" => "--permission-mode auto"
    }
    @claude_sonnet_resolved %{
      "id" => "claude-sonnet",
      "cli" => "claude",
      "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
      "wrapper" => "claude",
      "model" => "sonnet",
      "extra_flags" => "--permission-mode auto"
    }
    @pi_resolved %{
      "id" => "pi-deepseek-flash",
      "cli" => "pi",
      "harness" => Shuttle.Test.HarnessFacts.facts("pi"),
      "wrapper" => "pi",
      "provider" => "openrouter",
      "model" => "deepseek/deepseek-v4-flash-latest"
    }

    @test_fibers %{
      "tests/haiku" => %{
        status: "active",
        tags: ["constitution"],
        shuttle: %{"resolved" => %{"agent" => @claude_sonnet_resolved}}
      },
      "tests/closed" => %{
        status: "closed",
        tags: ["constitution"],
        shuttle: %{"resolved" => %{"agent" => @claude_sonnet_resolved}}
      },
      "tests/resting" => %{
        status: "open",
        tags: ["constitution"],
        shuttle: %{"resolved" => %{"agent" => @claude_sonnet_resolved}}
      },
      "tests/reopen-fails" => %{
        # Closed fiber whose `shuttle reopen` shell-out fails (see the
        # reopen branch in handle_felt/1) — exercises the authoritative-reopen
        # abort for the CLOSED case.
        status: "closed",
        tags: ["constitution"],
        shuttle: %{"resolved" => %{"agent" => @claude_sonnet_resolved}}
      },
      "tests/pi-tagged" => %{
        status: "active",
        tags: ["constitution", "pi"],
        shuttle: %{"agent" => "pi-deepseek-flash", "resolved" => %{"agent" => @pi_resolved}}
      },
      "tests/office" => %{
        status: "active",
        tags: ["constitution"],
        shuttle: %{
          "role" => "vizier",
          "seat" => true,
          "resolved" => %{"agent" => @claude_sonnet_resolved}
        }
      },
      "tests/model-name-agent" => %{
        status: "active",
        tags: ["constitution"],
        shuttle: %{"enabled" => true, "kind" => "oneshot", "agent" => "claude-opus-5-5"}
      },
      "tests/shuttle-agent-block" => %{
        status: "active",
        tags: ["constitution"],
        shuttle: %{
          "enabled" => true,
          "kind" => "oneshot",
          "agent" => "claude-opus",
          "resolved" => %{"agent" => @claude_opus_resolved}
        }
      },
      "tests/shuttle-agent-overrides-tag" => %{
        # A free-form `pi` tag still rides the fiber, but Shuttle's resolved
        # record (claude-opus) is the only thing the daemon reads — the block's
        # agent is the source of truth, tags are inert for dispatch.
        status: "active",
        tags: ["constitution", "pi"],
        shuttle: %{
          "enabled" => true,
          "kind" => "oneshot",
          "agent" => "claude-opus",
          "resolved" => %{"agent" => @claude_opus_resolved}
        }
      },
      # A fiber with no intrinsic id (a hand-made file never backfilled), and
      # one whose id is not a ULID: neither has a worker session name.
      "tests/no-uid" => %{
        status: "active",
        tags: ["constitution"],
        uid: nil,
        shuttle: %{"resolved" => %{"agent" => @claude_sonnet_resolved}}
      },
      # A hand-written draft with no id: the board's launch force-dispatches
      # it, and the reopen that write performs stamps an id.
      "tests/no-uid-draft" => %{
        status: "open",
        tags: ["constitution"],
        uid: nil,
        shuttle: %{"resolved" => %{"agent" => @claude_sonnet_resolved}}
      },
      "tests/bad-uid" => %{
        status: "active",
        tags: ["constitution"],
        uid: "not-a-ulid",
        shuttle: %{"resolved" => %{"agent" => @claude_sonnet_resolved}}
      },
      "tests/uid-fiber" => %{
        status: "active",
        tags: ["constitution"],
        uid: "01KTHDNZS287ZSSG8X8V59XKWB",
        shuttle: %{
          "enabled" => true,
          "kind" => "oneshot",
          "agent" => "claude-sonnet",
          "resolved" => %{"agent" => @claude_sonnet_resolved}
        }
      }
    }

    @impl true
    def cmd(command, args, _opts) do
      Agent.update(__MODULE__, fn state ->
        %{state | commands: state.commands ++ [{command, args}]}
      end)

      cond do
        command in ["felt", "shuttle"] ->
          handle_cli(args)

        # The wrapper preflight: `bash -lc "type -t -- '<wrapper>'"`. Modeled
        # faithfully — zero exit and a kind word when the token resolves in a
        # login shell, non-zero and no output when it does not.
        command == "bash" ->
          handle_wrapper_probe(args)

        command == "tmux" and hd(args) == "has-session" ->
          session = Enum.at(args, 2)

          if tmux_session_exists?(tmux_sessions(), session) do
            {"", 0}
          else
            {"can't find session", 1}
          end

        # `Shuttle.TmuxServer.presence/1` — is a tmux SERVER running here?
        command == "tmux" and hd(args) == "ls" ->
          case tmux_server() do
            :present ->
              {Enum.join(tmux_sessions(), "\n") <> "\n", 0}

            :absent ->
              {"error connecting to /tmp/tmux-501/default (No such file or directory)", 1}

            :timeout ->
              {"tmux ls timed out after 60000ms", :timeout}
          end

        command == "tmux" and hd(args) == "new-session" ->
          session = Enum.at(args, 3)
          add_tmux_session(session)
          {"", 0}

        true ->
          {"", 0}
      end
    end

    defp handle_wrapper_probe(["-lc", script]) do
      wrapper = probed_wrapper(script)

      case Map.get(wrapper_kinds(), wrapper, "file") do
        # `type -t` prints nothing and exits non-zero when the token resolves
        # to nothing at all.
        :missing -> {"", 1}
        :wedged -> {"bash timed out", :timeout}
        kind -> {kind <> "\n", 0}
      end
    end

    defp handle_wrapper_probe(_args), do: {"", 0}

    # Pull the single-quoted token back out of `type -t -- 'claude'`.
    defp probed_wrapper(script) do
      case Regex.run(~r/type -t -- '(.*)'\z/, script) do
        [_, wrapper] -> String.replace(wrapper, "'\\''", "'")
        _ -> script
      end
    end

    defp handle_cli(["agents", "resolve" | rest]) do
      # Stub of `shuttle agents resolve <name> [--effort E] [--chrome] --json`.
      # Here we cover only the axes the capture tests exercise, returning the
      # resolved.agent JSON shape or the CLI's descriptive refusal.
      name = hd(rest)
      effort = flag_value(rest, "--effort")
      chrome = "--chrome" in rest

      cond do
        # A broken registry entry: neither cli nor wrapper, so there is nothing
        # for the preflight to probe.
        name == "no-wrapper" ->
          {Jason.encode!(%{"id" => "no-wrapper", "model" => "sonnet"}), 0}

        # A record from a CLI that carries no harness facts.
        name == "claude-bare" ->
          {Jason.encode!(%{"id" => name, "cli" => "claude", "wrapper" => "claude"}), 0}

        name == "codex" and chrome ->
          {"chrome not supported by agent codex (claude harness only)", 1}

        name == "claude-opus" and effort == "bogus" ->
          {"effort bogus not allowed for agent claude-opus (allowed: low, medium, high, xhigh, max)",
           1}

        name == "claude-opus" ->
          resolved = %{
            "id" => "claude-opus",
            "cli" => "claude",
            "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
            "wrapper" => "claude",
            "model" => "opus"
          }

          resolved = if is_binary(effort), do: Map.put(resolved, "effort", effort), else: resolved
          resolved = if chrome, do: Map.put(resolved, "chrome", true), else: resolved
          {Jason.encode!(resolved), 0}

        true ->
          # Any other registered name resolves as a plain claude agent.
          {Jason.encode!(%{
             "id" => name,
             "cli" => "claude",
             "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
             "wrapper" => "claude",
             "model" => "opus"
           }), 0}
      end
    end

    # Every fiber write stamps a missing id, so once `shuttle reopen` has run
    # on the id-less draft its reads carry one.
    defp fixture_uid("tests/no-uid-draft", fiber) do
      reopened? =
        Enum.any?(commands(), fn
          {"shuttle", args} -> "reopen" in args and "tests/no-uid-draft" in args
          _ -> false
        end)

      if reopened?, do: "01KTHDNZS287ZSSG8X8V59XKWC", else: fiber.uid
    end

    defp fixture_uid(fiber_id, fiber),
      do: Map.get(fiber, :uid, Shuttle.Test.FiberUid.for(fiber_id))

    defp handle_cli(args) do
      fiber_id = Enum.find(args, &Map.has_key?(@test_fibers, &1))

      cond do
        is_nil(fiber_id) ->
          {"fiber not found", 1}

        # `shuttle reopen tests/reopen-fails` fails — the store rejects
        # the reopen. The dispatcher must treat this as fatal for a closed
        # fiber and abort before any tmux spawn.
        "reopen" in args and fiber_id == "tests/reopen-fails" ->
          {"reopen: could not reopen fiber in store\n", 1}

        # `shuttle show <id> --json` includes the resolved agent alongside
        # the parsed fiber fields. The dispatcher reads `shuttle.agent` and
        # `tags` directly off the JSON map.
        "--json" in args ->
          fiber =
            @test_fibers[fiber_id]
            |> Map.merge(Map.get(Agent.get(__MODULE__, & &1.fiber_overrides), fiber_id, %{}))

          payload =
            %{
              "id" => fiber_id,
              "name" => fiber_id,
              "status" => fiber.status,
              "tags" => fiber.tags,
              "created_at" => "2026-04-28T00:00:00Z",
              "body" => Map.get(fiber, :body, ""),
              "modified_at" => "2026-04-28T00:00:00Z"
            }
            |> maybe_put("shuttle", fiber.shuttle)
            |> maybe_put("uid", fixture_uid(fiber_id, fiber))

          {Jason.encode!(payload), 0}

        true ->
          {"", 0}
      end
    end

    defp maybe_put(map, _key, nil), do: map
    defp maybe_put(map, key, value), do: Map.put(map, key, value)

    # The value following `flag` in an arg list (e.g. `--effort xhigh`), or nil.
    defp flag_value(args, flag) do
      case Enum.find_index(args, &(&1 == flag)) do
        nil -> nil
        i -> Enum.at(args, i + 1)
      end
    end
  end

  # ── Stub kitty ──

  # The kitty seam `Shuttle.TmuxServer` starts a tmux server through, injected
  # via `config :shuttle, :kitty_impl`. Records each background launch (in
  # MockRunner's command order, so "kitty first, then new-session" is
  # assertable) and, on success, flips the mock host to having a server — which
  # is exactly what a real `kitty @ launch tmux new-session` does.
  defmodule StubKitty do
    use Agent

    def start_link(_ \\ []), do: Agent.start_link(fn -> {:ok, []} end, name: __MODULE__)

    def reset, do: Agent.update(__MODULE__, fn _ -> {:ok, []} end)

    def set_result(result), do: Agent.update(__MODULE__, fn {_r, l} -> {result, l} end)

    def launches, do: Agent.get(__MODULE__, fn {_r, l} -> l end)

    def run_background(argv, _runner) do
      MockRunner.record("kitty", ["@", "launch", "--type=background", "--"] ++ argv)

      Agent.get_and_update(__MODULE__, fn {result, launches} ->
        {result, {result, launches ++ [argv]}}
      end)
      |> case do
        :ok ->
          MockRunner.set_tmux_server(:present)
          :ok

        other ->
          other
      end
    end
  end

  # The one darwin gate in `Shuttle.TmuxServer`, injectable so both branches run
  # on either platform.
  defp set_os_type(os_type), do: Shuttle.Test.Env.put_app_env(:os_type, os_type)

  # ── Setup ──

  setup do
    Shuttle.Test.Env.put_app_env(:terminal_backend, Shuttle.Terminal.Tmux)
    start_supervised!(MockRunner)
    MockRunner.reset()

    # `default_felt_store/0` resolves through `FeltStores.configured_stores/0`,
    # which reads the SHUTTLE_STORES env / persisted stores.json — NOT the injected
    # test runner. On a machine with a configured loom it returns a store; in a
    # bare CI environment it returns [] → `default_felt_store/0` is nil, and a
    # dispatch has no store to read the fiber from.
    # Pin a store here so store resolution is deterministic regardless of the
    # host's felt config, in this test's scope (the persistent_term cache in
    # configured_stores/0 is keyed by the base config, so a differing base in
    # another test recomputes cleanly). A fresh directory, never a shared one
    # such as /tmp, which may itself hold a `.felt` link to a real store.
    store = Path.join(System.tmp_dir!(), "dispatcher-store-#{System.unique_integer([:positive])}")
    File.mkdir_p!(Path.join(store, ".felt"))
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)

    sessions_file =
      Path.join(
        System.tmp_dir!(),
        "shuttle-dispatcher-ledger-#{System.unique_integer([:positive])}.jsonl"
      )

    Shuttle.Test.Env.put_env("SHUTTLE_SESSIONS_FILE", sessions_file)

    start_supervised!(StubKitty)
    Shuttle.Test.Env.put_app_env(:kitty_impl, StubKitty)

    on_exit(fn ->
      File.rm(sessions_file)
      File.rm(sessions_file <> ".1")
      File.rm_rf(store)
    end)

    {:ok, store: store}
  end

  # ── Tests ──

  test "dispatch with an explicit store does not resolve the default store" do
    key = Shuttle.Env.scope_key({Shuttle.FeltStores, :expanded_stores})
    :persistent_term.erase(key)
    on_exit(fn -> :persistent_term.erase(key) end)

    Dispatcher.dispatch("tests/missing", runner: MockRunner, felt_store: "/tmp/store")
    assert :persistent_term.get(key, :not_looked_up) == :not_looked_up
  end

  test "worker entrypoint carries only dispatch facts the skill cannot know" do
    prompt = Dispatcher.render_prompt("tests/haiku", felt_store: "/tmp/store")

    assert prompt ==
             "You are a Shuttle worker. Activate the felt and shuttle skills.\n" <>
               "Fiber: tests/haiku\nFelt store: /tmp/store"
  end

  test "fresh, resumed and standing prompts omit office metadata and exit instructions" do
    for prompt <- [
          Dispatcher.render_prompt("tests/a", role: "vizier", seat: true),
          Dispatcher.render_resume_prompt("tests/a"),
          Dispatcher.render_standing_run_prompt("tests/a", "run-1")
        ] do
      refute prompt =~ "Close with an outcome"
      refute prompt =~ "Kind:"
      refute prompt =~ "Collaboration"
      refute prompt =~ "role"
      refute prompt =~ "vizier"
      refute prompt =~ "seat"
      refute prompt =~ "standing run, finish with handoff"
    end
  end

  test "render_prompt carries the previous-session lineage line only when one exists" do
    prev = %{uuid: "0883ade1-08e0-4457-94c6-7ac12137eb0f", harness: "claude-code"}

    with_lineage = Dispatcher.render_prompt("tests/haiku", previous_session: prev)

    assert with_lineage =~
             "Previous session: 0883ade1-08e0-4457-94c6-7ac12137eb0f (claude-code)"

    # Lineage sits UNDER the store line — fiber, store, then the pointer to
    # what came before.
    assert :binary.match(with_lineage, "Felt store:") |> elem(0) <
             :binary.match(with_lineage, "Previous session:") |> elem(0)

    # Ledger-less fallback carries no harness label — no "()" litter.
    unlabeled =
      Dispatcher.render_prompt("tests/haiku",
        previous_session: %{uuid: "0883ade1-08e0-4457-94c6-7ac12137eb0f", harness: nil}
      )

    assert unlabeled =~ "Previous session: 0883ade1-08e0-4457-94c6-7ac12137eb0f"

    # First dispatch: no line at all.
    refute Dispatcher.render_prompt("tests/haiku") =~ "Previous session:"

    # Resume prompts never carry it — the resumed worker IS the previous session.
    refute Dispatcher.render_resume_prompt("tests/haiku", previous_session: prev) =~
             "Previous session:"

    # Standing runs carry it too — last run's session is real lineage.
    standing =
      Dispatcher.render_standing_run_prompt("tests/haiku", "2026-08-16T06:00",
        previous_session: prev
      )

    assert standing =~ "Previous session: 0883ade1-08e0-4457-94c6-7ac12137eb0f (claude-code)"
  end

  test "headless is explicit and historical surface options are inert" do
    refute Dispatcher.render_prompt("tests/a", surface: "app") =~ "Surface:"
    assert Dispatcher.render_prompt("tests/a", headless: true) =~ "\nHeadless: true"

    plain = Dispatcher.render_prompt("tests/a", surface: "cli", headless: false)
    refute plain =~ "Surface"
    refute plain =~ "Headless"
  end

  test "the fiber line is the store-relative id, resolvable against the felt store" do
    prompt =
      Dispatcher.render_prompt("science/cmbx", felt_store: "/tmp/some-loom")

    assert prompt =~ "Fiber: science/cmbx\nFelt store: /tmp/some-loom"
    assert Dispatcher.render_resume_prompt("science/cmbx") =~ "Fiber: science/cmbx"
    assert Dispatcher.render_standing_run_prompt("science/cmbx", "r") =~ "Fiber: science/cmbx"

    # Default store renders too — the line is unconditional.
    assert Dispatcher.render_prompt("tests/haiku") =~ "Felt store: "
  end

  test "worker prompt entrypoints leave detailed workflow to the skill" do
    prompts = [
      Dispatcher.render_prompt("tests/a", felt_store: "/tmp/shared loom"),
      Dispatcher.render_resume_prompt("tests/a", felt_store: "/tmp/shared loom"),
      Dispatcher.render_standing_run_prompt("tests/a", "run-1", felt_store: "/tmp/shared loom")
    ]

    Enum.each(prompts, fn prompt ->
      assert prompt =~ "You are a Shuttle worker. Activate the felt and shuttle skills."
      assert prompt =~ "Fiber: tests/a"
      assert prompt =~ "Felt store: /tmp/shared loom"
      # Syncing and reading the fiber are the skill's Survey step.
      refute prompt =~ "sync"
      refute prompt =~ "felt -C"
      refute prompt =~ "show <UID>"
      refute prompt =~ "standing-roles.md"
    end)
  end

  test "the fresh prompt carries dispatch facts" do
    assert Dispatcher.render_prompt("tests/a",
             felt_store: "/tmp/store",
             previous_session: %{uuid: "0883ade1-08e0-4457-94c6-7ac12137eb0f", harness: "pi"}
           ) ==
             String.trim_trailing("""
             You are a Shuttle worker. Activate the felt and shuttle skills.
             Fiber: tests/a
             Felt store: /tmp/store
             Previous session: 0883ade1-08e0-4457-94c6-7ac12137eb0f (pi)
             """)
  end

  test "a cut-off previous session is named with its transcript" do
    uuid = "0883ade1-08e0-4457-94c6-7ac12137eb0f"
    path = "/home/u/.claude/projects/-x/#{uuid}.jsonl"

    prompt =
      Dispatcher.render_prompt("tests/a",
        felt_store: "/tmp/store",
        previous_session: %{uuid: uuid, harness: "claude-code", cut_off: true, transcript: path}
      )

    assert prompt =~
             "Previous session: #{uuid} (claude-code) ended without a handoff (host outage, kill, or crash).\n" <>
               "Its transcript, to consult as needed after reading Status: #{path}"

    missing =
      Dispatcher.render_prompt("tests/a",
        previous_session: %{uuid: uuid, harness: nil, cut_off: true, transcript: nil}
      )

    assert missing =~
             "Previous session: #{uuid} ended without a handoff (host outage, kill, or crash); " <>
               "its transcript is not on this host."

    # A resume never names a predecessor, cut off or not.
    refute Dispatcher.render_resume_prompt("tests/a",
             previous_session: %{uuid: uuid, cut_off: true, transcript: path}
           ) =~ "Previous session"
  end

  test "dispatch snapshots the office and selected execution recipe into its ledger row" do
    assert {:ok, _} = Dispatcher.dispatch("tests/office", runner: MockRunner)

    assert [record] = Shuttle.SessionLedger.read_since(0)
    assert record["agent"] == "claude-sonnet"
    assert record["model"] == "sonnet"
    assert record["role"] == "vizier"
    refute Map.has_key?(record, "collaboration")
    refute Map.has_key?(record, "collaborator")
  end

  test "render_prompt omits the From User block when no user_message is carried" do
    # With no `:user_message` dispatch parameter, the user-message block
    # suppresses to an empty string, leaving just the header.
    prompt = Dispatcher.render_prompt("tests/haiku")
    refute prompt =~ "From User"
  end

  test "render_prompt inlines the carried user_message as a From User block" do
    # The user's directive rides the dispatch as a transient parameter,
    # inlined into the prompt at launch (no persisted review-comment).
    prompt = Dispatcher.render_prompt("tests/haiku", user_message: "talk to me first")
    assert prompt =~ "From User"
    assert prompt =~ "talk to me first"

    # A blank message renders nothing.
    blank = Dispatcher.render_prompt("tests/haiku", user_message: "   ")
    refute blank =~ "From User"
  end

  test "render_prompt does not inline outcome or last-session (worker reads via felt)" do
    # The fiber's outcome and last editorial event are reachable via
    # `felt show <id>` and `felt history <id>` respectively. The prompt
    # deliberately doesn't duplicate them — the shuttle skill prescribes
    # the read order, and inlining risks drift between the prompt's
    # snapshot and felt's view.
    prompt = Dispatcher.render_prompt("tests/haiku")
    refute prompt =~ "Outcome"
    refute prompt =~ "Last session"
  end

  test "render_prompt nudges trimming only when constitution body exceeds threshold" do
    small = Dispatcher.render_prompt("tests/haiku", body_bytes: 12_287)
    refute small =~ "Constitution body is"

    at_threshold = Dispatcher.render_prompt("tests/haiku", body_bytes: 12_288)
    assert at_threshold =~ "Constitution body is 12 kB: rewrite ## Status short and move lasting detail into sub-fibers when you update it."

    large = Dispatcher.render_prompt("tests/haiku", body_bytes: 28_637)
    assert large =~ "Constitution body is 28 kB:"
  end

  test "dispatch forwards fetched body size into fresh, standing, and resume prompts but keeps human resume quiet" do
    large_body = String.duplicate("a", 15_000)
    session = "11111111-2222-3333-4444-555555555555"

    # Fresh dispatch
    MockRunner.override_fiber("tests/haiku", %{body: large_body})
    assert {:ok, _} = Dispatcher.dispatch("tests/haiku", runner: MockRunner)
    fresh_cmd = last_tmux_new_session_command()
    assert fresh_cmd =~ "Constitution body is 15 kB:"

    # Standing dispatch
    MockRunner.reset()
    MockRunner.override_fiber("tests/haiku", %{body: large_body})

    assert {:ok, _} =
             Dispatcher.dispatch("tests/haiku",
               runner: MockRunner,
               prompt_context: {:standing_run, "2026-12-04T08:00"}
             )

    standing_cmd = last_tmux_new_session_command()
    assert standing_cmd =~ "Constitution body is 15 kB:"

    # Ordinary resume
    MockRunner.reset()

    MockRunner.override_fiber("tests/haiku", %{
      body: large_body,
      shuttle: %{
        "agent" => "claude-sonnet",
        "kind" => "oneshot",
        "runtime" => %{"session_uuid" => session},
        "resolved" => %{
          "agent" => %{
            "id" => "claude-sonnet",
            "cli" => "claude",
            "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
            "wrapper" => "claude",
            "model" => "sonnet"
          }
        }
      }
    })

    assert {:ok, _} =
             Dispatcher.dispatch("tests/haiku",
               runner: MockRunner,
               resume_mode: "previous",
               user_message: "check again"
             )

    resume_cmd = last_tmux_new_session_command()
    assert resume_cmd =~ "Constitution body is 15 kB:"

    # Explicit human resume stays prompt-free
    MockRunner.reset()

    MockRunner.override_fiber("tests/haiku", %{
      body: large_body,
      shuttle: %{
        "agent" => "claude-sonnet",
        "kind" => "oneshot",
        "runtime" => %{"session_uuid" => session},
        "resolved" => %{
          "agent" => %{
            "id" => "claude-sonnet",
            "cli" => "claude",
            "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
            "wrapper" => "claude",
            "model" => "sonnet"
          }
        }
      }
    })

    assert {:ok, _} =
             Dispatcher.dispatch("tests/haiku",
               runner: MockRunner,
               resume_session: session
             )

    human_cmd = last_tmux_new_session_command()
    refute human_cmd =~ "Constitution body is"
  end

  defp last_tmux_new_session_command do
    MockRunner.commands()
    |> Enum.reverse()
    |> Enum.find_value(fn
      {"tmux", ["new-session" | _] = args} -> File.read!(List.last(args))
      _ -> nil
    end)
  end

  # Crockford base32, the alphabet a felt ULID is written in (no I, L, O, U).
  @crockford Enum.concat([?0..?9, ?A..?H, [?J, ?K, ?M, ?N], ?P..?T, ?V..?Z])

  defp ulid, do: StreamData.string(@crockford, length: 26)

  defp fiber_segment, do: StreamData.string([?a..?z, ?0..?9, ?-], min_length: 1, max_length: 12)

  property "a ULID uid names the worker <leaf>-<uid>-shuttle, the name shuttle_session?/1 recognizes" do
    # Keyed by uid, the name is rename-safe and collision-free; the leaf keeps
    # it legible.
    check all(
            segments <- StreamData.list_of(fiber_segment(), min_length: 1, max_length: 4),
            trailing <- StreamData.member_of(["", "/"]),
            uid <- ulid(),
            max_runs: 100
          ) do
      name = Dispatcher.session_name(Enum.join(segments, "/") <> trailing, uid)

      assert name == "#{List.last(segments)}-#{uid}-shuttle"
      assert Dispatcher.shuttle_session?(name)
      assert Shuttle.ULID.from_tmux(name) == uid
    end
  end

  property "a uid that is not a ULID has no worker name" do
    not_ulid =
      StreamData.one_of([
        StreamData.member_of([nil, "", "not-a-ulid"]),
        # One character outside Crockford base32.
        StreamData.bind(ulid(), fn uid ->
          StreamData.bind(StreamData.integer(0..25), fn i ->
            StreamData.map(StreamData.member_of(~w(I L O U a z -)), fn c ->
              String.slice(uid, 0, i) <> c <> String.slice(uid, (i + 1)..-1//1)
            end)
          end)
        end),
        # One character too few or too many.
        StreamData.map(ulid(), &String.slice(&1, 0, 25)),
        StreamData.map(ulid(), &(&1 <> "0"))
      ])

    check all(uid <- not_ulid, max_runs: 100) do
      assert Dispatcher.session_name("tests/haiku", uid) == nil, inspect(uid)
      refute Dispatcher.shuttle_session?("haiku-#{uid}-shuttle"), inspect(uid)
    end

    uid = "01KTHDNZS287ZSSG8X8V59XKWB"

    for other <- ["haiku-shuttle", "haiku-01J-shuttle", "capture-deadbeef", "resume-#{uid}"] do
      refute Dispatcher.shuttle_session?(other), "#{other} must not read as a worker session"
    end
  end

  test "dispatch creates tmux session for eligible fiber", %{store: store} do
    result = Dispatcher.dispatch("tests/haiku", runner: MockRunner)
    assert result == {:ok, FiberUid.session("tests/haiku")}

    commands = MockRunner.commands()

    assert {"shuttle", ["-C", store, "show", "tests/haiku", "--json"]} in commands

    assert Enum.any?(commands, fn {cmd, args} ->
             cmd == "tmux" and hd(args) == "new-session"
           end)
  end

  test "dirty restoration reopens quietly when durable turn evidence is absent" do
    session = "11111111-2222-3333-4444-555555555555"

    MockRunner.override_fiber("tests/haiku", %{
      shuttle: %{
        "resolved" => %{
          "agent" => %{
            "id" => "claude-sonnet",
            "cli" => "claude",
            "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
            "wrapper" => "claude",
            "model" => "sonnet",
            "headless" => true
          }
        },
        "runtime" => %{"session_uuid" => session, "dispatched_at" => "2026-10-29T00:00:00Z"}
      }
    })

    assert {:ok, _} =
             Dispatcher.dispatch("tests/haiku",
               runner: MockRunner,
               restoration: true,
               transcript: fn ^session ->
                 %{path: "/t/#{session}.jsonl", mtime: ~U[2026-10-29 00:01:00Z]}
               end
             )

    {"tmux", ["new-session" | args]} =
      Enum.find(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))

    script = File.read!(List.last(args))
    assert script =~ "--resume"
    assert script =~ session
    refute script =~ "Mode: resume"
    refute script =~ "claude -p"
    assert script =~ "tmux send-keys"
  end

  test "Pi restoration reopens the same conversation without a prompt or fresh fallback" do
    session = "11111111-2222-3333-4444-555555555555"

    MockRunner.override_fiber("tests/haiku", %{
      shuttle: %{
        "resolved" => %{
          "agent" => %{
            "id" => "pi-luna",
            "cli" => "pi",
            "harness" => Shuttle.Test.HarnessFacts.facts("pi"),
            "wrapper" => "pi",
            "model" => "openai/gpt-6-luna"
          }
        },
        "runtime" => %{"session_uuid" => session, "dispatched_at" => "2026-10-29T00:00:00Z"}
      }
    })

    assert {:ok, _} =
             Dispatcher.dispatch("tests/haiku",
               runner: MockRunner,
               restoration: true,
               transcript: fn ^session ->
                 %{path: "/t/#{session}.jsonl", mtime: ~U[2026-10-29 00:01:00Z]}
               end
             )

    {"tmux", ["new-session" | args]} =
      Enum.find(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))

    script = File.read!(List.last(args))
    assert script =~ "--session '#{session}'"
    refute script =~ "Mode: resume"
    refute script =~ "<<<"
    refute String.replace(script, Dispatcher.passthrough_block(), "") =~ " || "
  end

  test "dirty restoration continues a turn with its resume prompt" do
    session = "11111111-2222-3333-4444-555555555555"

    MockRunner.override_fiber("tests/haiku", %{
      shuttle: %{
        "resolved" => %{
          "agent" => %{
            "id" => "claude-sonnet",
            "cli" => "claude",
            "harness" => Shuttle.Test.HarnessFacts.facts("claude"),
            "wrapper" => "claude",
            "model" => "sonnet"
          }
        },
        "runtime" => %{"session_uuid" => session, "dispatched_at" => "2026-10-29T00:00:00Z"}
      }
    })

    assert {:ok, _} =
             Dispatcher.dispatch("tests/haiku",
               runner: MockRunner,
               restoration: true,
               transcript: fn ^session ->
                 %{path: "/t/#{session}.jsonl", mtime: ~U[2026-10-29 00:01:00Z]}
               end,
               turn_phase: fn ^session -> "working" end
             )

    {"tmux", ["new-session" | args]} =
      Enum.find(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))

    script = File.read!(List.last(args))
    assert script =~ "Mode: resume"
    assert script =~ "before that turn finished"
    name = Enum.at(args, 2)
    assert {:ok, %{"conversation_uuid" => ^session}} = Shuttle.Terminal.LaunchAttempts.get(name)
    assert script =~ "--resume '#{session}'"
    refute String.replace(script, Dispatcher.passthrough_block(), "") =~ " || "
  end

  test "stale restoration authorization cannot fall through to a fresh dispatch" do
    assert {:error, {:restoration_marker_stale, _}} =
             Dispatcher.dispatch("tests/haiku", runner: MockRunner, restoration: true)

    refute Enum.any?(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))
  end

  test "restoration refuses a session whose transcript is absent on this host" do
    session = "11111111-2222-3333-4444-555555555555"

    MockRunner.override_fiber("tests/haiku", %{
      shuttle: %{
        "runtime" => %{"session_uuid" => session, "dispatched_at" => "2026-10-29T00:00:00Z"}
      }
    })

    assert {:error, {:restoration_marker_stale, _}} =
             Dispatcher.dispatch("tests/haiku",
               runner: MockRunner,
               restoration: true,
               transcript: fn _ -> nil end
             )

    refute Enum.any?(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))
  end

  # ── Wrapper preflight ──
  #
  # The dispatch path's worst silent failure: the run script invokes the agent's
  # wrapper as a bare token under `bash -l`. If nothing of that name resolves
  # there — the wrapper was never installed, or it is a shell function defined
  # only in the user's zsh/fish config — the tmux session spawns and dies inside
  # a second, `tmux new-session` still exits 0, and the board shows nothing at
  # all. These tests pin the preflight that turns that into a loud refusal.

  test "dispatch preflights the wrapper in a login bash before spawning tmux" do
    assert Dispatcher.dispatch("tests/haiku", runner: MockRunner) ==
             {:ok, FiberUid.session("tests/haiku")}

    commands = MockRunner.commands()

    # The probe must run through a LOGIN bash — the whole point is to test the
    # environment the run script gets, where a profile-sourced shell function
    # counts as resolution just as much as an executable on PATH.
    assert Enum.any?(commands, fn
             {"bash", ["-lc", script]} -> script =~ "type -t -- 'claude'"
             _ -> false
           end)

    # And it must run BEFORE the spawn, not alongside it.
    probe_at = Enum.find_index(commands, &match?({"bash", ["-lc", _]}, &1))
    spawn_at = Enum.find_index(commands, &match?({"tmux", ["new-session" | _]}, &1))
    assert probe_at < spawn_at
  end

  test "every launch path refuses a wrapper bash -l cannot run, and only that wrapper" do
    # {path, launch, what it returns once the preflight passes}. tests/haiku
    # carries no session, so a resume that passes the preflight stops at the
    # missing id — after the point a missing wrapper must already have refused.
    spawned? = fn ->
      Enum.any?(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))
    end

    paths = [
      {"dispatch", fn -> Dispatcher.dispatch("tests/haiku", runner: MockRunner) end,
       &(&1 == {:ok, FiberUid.session("tests/haiku")} and spawned?.())},
      {"resume",
       fn -> Dispatcher.dispatch("tests/haiku", runner: MockRunner, resume_mode: "previous") end,
       &(&1 == {:error, :missing_session_id})},
      {"capture", fn -> Dispatcher.capture("an idea", runner: MockRunner, work_dir: "/tmp") end,
       &(match?({:ok, %{session: _}}, &1) and spawned?.())}
    ]

    # {what `type -t claude` finds in a login bash, the refusal's fragments
    # (nil: the launch proceeds)}. The message is the whole deliverable: it
    # names the wrapper, where it was looked for, and the fix. An alias probes
    # "resolved" but a NON-interactive login bash does not expand it, so it dies
    # at launch just the same. A wedged login shell is no evidence of absence
    # (Shuttle.Runner's contract): the launch proceeds and the spawn reports
    # whatever it actually finds.
    kinds = [
      {"file", nil},
      {"function", nil},
      {:wedged, nil},
      {:missing, ["`claude`", "bash -l", "agents.json"]},
      {"alias", ["`claude`", "ALIAS", "does not expand aliases"]}
    ]

    for {path, launch, proceeded?} <- paths, {kind, refusal} <- kinds do
      MockRunner.reset()
      MockRunner.set_wrapper_kind("claude", kind)
      result = launch.()
      row = "#{path} with a #{inspect(kind)} wrapper: #{inspect(result)}"

      if refusal do
        assert {:error, {:wrapper_unresolved, message}} = result, row
        for fragment <- refusal, do: assert(message =~ fragment, row)

        # No zombie: the session must never have been created.
        refute spawned?.(), row
        assert MockRunner.tmux_sessions() == MapSet.new(), row
      else
        assert proceeded?.(result), row
      end
    end
  end

  test "a work_dir that is not on this host is named, not blamed on the wrapper" do
    # The probe runs with `cd: work_dir`, so a missing directory makes it fail
    # in exactly the shape a missing wrapper does — non-zero, no output. Without
    # its own check the operator would be told to fix a harness that is fine,
    # when the real fact is that the checkout lives on another machine. Reachable
    # via force-dispatch, which skips the Poller's project_dir gate.
    missing = "/definitely/not/a/directory/on/this/host"

    assert {:error, {:work_dir_missing, message}} =
             Dispatcher.dispatch("tests/haiku", runner: MockRunner, work_dir: missing)

    assert message =~ missing
    assert message =~ "project_dir"
    # Distinctly NOT a wrapper accusation.
    refute message =~ "bash -l"

    # It must refuse before spending a login shell on the probe, and before tmux.
    refute Enum.any?(MockRunner.commands(), &match?({"bash", ["-lc", _]}, &1))
    refute Enum.any?(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))
  end

  test "a multi-token wrapper is probed by its command word, not as one quoted token" do
    # `build_command/3` interpolates the wrapper UNQUOTED, so `env FOO=1 claude`
    # is a legitimate record: bash resolves `env` and passes the rest along.
    # Quoting the whole string into one token — as the first cut of the probe
    # did — would refuse a wrapper that works.
    assert {"bash", ["-lc", script]} = Agents.wrapper_probe(%{wrapper: "env FOO=1 claude"})
    assert script == "type -t -- 'env'"
  end

  test "wrapper_probe answers :none for a record with no wrapper instead of raising" do
    assert Agents.wrapper_probe(%{wrapper: nil}) == :none
    assert Agents.wrapper_probe(%{wrapper: "   "}) == :none
    assert Agents.wrapper_probe(nil) == :none
  end

  test "an agent record naming nothing to invoke is refused with its own message" do
    # felt fills `wrapper` from `cli`, so a record with neither is a broken
    # registry entry. It must be refused by name rather than raising out of the
    # probe builder.
    assert {:error, {:wrapper_unresolved, message}} =
             Dispatcher.capture("an idea",
               runner: MockRunner,
               work_dir: "/tmp",
               agent: "no-wrapper"
             )

    assert message =~ "no-wrapper"
    assert message =~ "registry record is incomplete"
    refute Enum.any?(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))
  end

  test "dispatch launches the worker under the uid-keyed session name" do
    uid = "01KTHDNZS287ZSSG8X8V59XKWB"
    expected = "uid-fiber-#{uid}-shuttle"
    assert {:ok, ^expected} = Dispatcher.dispatch("tests/uid-fiber", runner: MockRunner)

    # The new-session tmux command targets the uid-keyed name.
    assert Enum.any?(MockRunner.commands(), fn
             {"tmux", args} -> hd(args) == "new-session" and expected in args
             _ -> false
           end)
  end

  test "dispatch refuses a fiber without an intrinsic id, naming the fix, before touching tmux" do
    for {fiber, fix} <- [
          {"tests/no-uid", "felt backfill-ids"},
          {"tests/bad-uid", "is not a ULID"}
        ] do
      MockRunner.reset()

      assert {:error, {:uid_missing, message}} = Dispatcher.dispatch(fiber, runner: MockRunner)
      assert Dispatcher.refusal?(:uid_missing, message)
      assert message =~ fiber
      assert message =~ fix

      refute Enum.any?(MockRunner.commands(), &match?({"tmux", _}, &1)),
             "a refused dispatch must not probe or spawn tmux"
    end

    # A forced dispatch of an already-active fiber writes nothing, so it is
    # refused just the same: force overrides status, not the worker name.
    MockRunner.reset()

    assert {:error, {:uid_missing, _}} =
             Dispatcher.dispatch("tests/no-uid", runner: MockRunner, force: true)

    refute Enum.any?(MockRunner.commands(), fn {_, args} -> "reopen" in args end)
  end

  test "force-dispatching an id-less draft launches it under the id its reopen stamped" do
    expected = "no-uid-draft-01KTHDNZS287ZSSG8X8V59XKWC-shuttle"

    assert {:ok, ^expected} =
             Dispatcher.dispatch("tests/no-uid-draft", runner: MockRunner, force: true)
  end

  test "dispatch refuses closed fiber" do
    result = Dispatcher.dispatch("tests/closed", runner: MockRunner)
    assert {:error, :closed} = result
  end

  # The tick chose its fibers from an earlier read; a pause or rest that lands
  # before the launch leaves the fiber `open`, and the launch's fresh read must
  # refuse it rather than start a worker on work just put down.
  test "an unforced dispatch refuses any fiber its fresh read finds not active" do
    assert {:error, :not_active} = Dispatcher.dispatch("tests/resting", runner: MockRunner)

    refute Enum.any?(MockRunner.commands(), fn {cmd, args} ->
             cmd == "tmux" and hd(args) == "new-session"
           end)
  end

  test "dispatch with force: true on a closed fiber shells out to shuttle reopen" do
    # The kanban Resume button on an awaitingReview / closed card flows here
    # with force=true. Without the reopen step, the worker spawns but the
    # YAML stays closed and its owning daemon keeps serving the card's
    # prior column — see KanbanModal.runRequeue's comment about why
    # this side-effect is daemon-owned. The contract: force-dispatch on a
    # not-already-clean fiber issues `shuttle reopen <fiber>` before
    # tmux new-session fires.
    result = Dispatcher.dispatch("tests/closed", runner: MockRunner, force: true)
    assert {:ok, _session} = result

    commands = MockRunner.commands()

    reopen_call =
      Enum.find(commands, fn
        {"shuttle", args} -> "reopen" in args and "tests/closed" in args
        _ -> false
      end)

    assert reopen_call != nil, "expected shuttle reopen call; got #{inspect(commands)}"

    # Shuttle resolves host identity locally, so the daemon's reopen command
    # needs no `--host` override. `-C <store>` selects the fiber's store.
    {"shuttle", reopen_args} = reopen_call
    refute "--host" in reopen_args, "reopen must not pass --host; got #{inspect(reopen_args)}"
    assert "-C" in reopen_args

    # And it must precede tmux new-session — reopen-then-spawn, not the other way.
    reopen_index =
      Enum.find_index(commands, fn
        {"shuttle", args} -> "reopen" in args
        _ -> false
      end)

    tmux_new_index =
      Enum.find_index(commands, fn
        {"tmux", args} -> hd(args) == "new-session"
        _ -> false
      end)

    assert reopen_index < tmux_new_index,
           "reopen must precede tmux new-session; commands: #{inspect(commands)}"
  end

  test "dispatch with force: true on an already-clean fiber skips the reopen shell-out" do
    # No-op short-circuit: re-dispatching a healthy in-flight oneshot
    # shouldn't rewrite frontmatter on every manual click.
    result =
      Dispatcher.dispatch("tests/shuttle-agent-block",
        runner: MockRunner,
        force: true
      )

    assert {:ok, _session} = result

    refute Enum.any?(MockRunner.commands(), fn
             {"shuttle", args} -> "reopen" in args
             _ -> false
           end),
           "expected no shuttle reopen on already-clean fiber; got #{inspect(MockRunner.commands())}"
  end

  test "dispatch with force: true aborts when reopen of a closed fiber fails" do
    # Authoritative reopen: a closed fiber whose `shuttle reopen` exits
    # non-zero must ABORT the dispatch — never spawn a worker with no live
    # mandate (the doomed "terminal opens and immediately closes" worker).
    result = Dispatcher.dispatch("tests/reopen-fails", runner: MockRunner, force: true)

    # The CLI's own reason rides the error, trimmed.
    assert {:error,
            {:arm_refused, %{message: "reopen: could not reopen fiber in store", needs: nil}}} =
             result

    commands = MockRunner.commands()

    assert Enum.any?(commands, fn
             {"shuttle", args} -> "reopen" in args and "tests/reopen-fails" in args
             _ -> false
           end),
           "expected the reopen attempt to have been made; got #{inspect(commands)}"

    refute Enum.any?(commands, fn
             {"tmux", args} -> hd(args) == "new-session"
             _ -> false
           end),
           "no worker/tmux session may spawn when reopen fails; got #{inspect(commands)}"
  end

  test "dispatch with force: true on a closed fiber aborts when no felt store is configured" do
    # Without a felt store there is no fiber to read, let alone reopen — the
    # dispatch aborts rather than spawning a worker against a still-closed
    # fiber.
    result = Dispatcher.dispatch("tests/closed", runner: MockRunner, force: true, felt_store: nil)
    assert {:error, :not_found} = result

    commands = MockRunner.commands()

    refute Enum.any?(commands, fn
             {"shuttle", args} -> "reopen" in args
             _ -> false
           end),
           "reopen must not be attempted with no felt store; got #{inspect(commands)}"

    refute Enum.any?(commands, fn
             {"tmux", args} -> hd(args) == "new-session"
             _ -> false
           end),
           "no worker/tmux session may spawn with no felt store; got #{inspect(commands)}"
  end

  test "dispatch refuses already-running fiber" do
    # Pre-seed the tmux session
    MockRunner.add_tmux_session(FiberUid.session("tests/haiku"))

    result = Dispatcher.dispatch("tests/haiku", runner: MockRunner)
    assert {:error, :already_running} = result
  end

  test "dispatch does not treat child fiber session as already-running parent" do
    MockRunner.add_tmux_session(FiberUid.session("tests/haiku/child"))

    result = Dispatcher.dispatch("tests/haiku", runner: MockRunner)
    assert result == {:ok, FiberUid.session("tests/haiku")}

    assert Enum.any?(MockRunner.commands(), fn
             {"tmux", ["has-session", "-t", "=" <> session]} ->
               session == FiberUid.session("tests/haiku")

             _ ->
               false
           end)
  end

  test "dispatch reads Shuttle's resolved pi agent (pi-tagged fiber)" do
    result = Dispatcher.dispatch("tests/pi-tagged", runner: MockRunner)
    assert {:ok, session} = result
    assert session == FiberUid.session("tests/pi-tagged")

    # Verify the tmux new-session command was issued
    commands = MockRunner.commands()

    {_, args} =
      Enum.find(commands, fn {cmd, args} -> cmd == "tmux" and hd(args) == "new-session" end)

    assert hd(args) == "new-session"
  end

  # The poller hands `Dispatcher.dispatch/2` the cached constitutions; the
  # roster has to survive the dispatcher's own option rebuild into the script
  # the worker actually starts with.
  test "an orchestrator's dispatched launch script carries its thread roster" do
    thread = fn id, fiber ->
      %{
        felt_store: "/tmp",
        fiber: Map.merge(%{"id" => id, "uid" => "u-" <> id, "shuttle" => %{}}, fiber)
      }
    end

    entries = [
      thread.("tests/haiku", %{"status" => "active"}),
      thread.("tests/haiku/blinding", %{
        "status" => "closed",
        "outcome" => "Rebuilt. More.",
        "shuttle" => %{"thread_parent" => %{"uid" => "u-tests/haiku", "slug" => "tests/haiku"}}
      }),
      thread.("tests/haiku/live", %{"status" => "active"})
    ]

    assert {:ok, session} =
             Dispatcher.dispatch("tests/haiku",
               runner: MockRunner,
               felt_store: "/tmp",
               threads: {entries, MapSet.new(["u-tests/haiku/live"]), nil}
             )

    script = read_run_script_for(session)
    assert script =~ "## Threads — 1 to review · 1 working — `shuttle threads tests/haiku`"
    assert script =~ "### To review (1)\n- blinding — Rebuilt."
    refute script =~ "tests/haiku/live"
  end

  test "a block naming no registry agent is refused with the id and the way to fix it" do
    assert {:error, reason} = Dispatcher.dispatch("tests/model-name-agent", runner: MockRunner)
    assert reason =~ ~s(agent "claude-opus-5-5" did not resolve)
    assert reason =~ "shuttle status tests/model-name-agent"
  end

  test "dispatch uses Shuttle's resolved agent (claude-opus) when present" do
    assert {:ok, _session} = Dispatcher.dispatch("tests/shuttle-agent-block", runner: MockRunner)
    script = read_run_script_for(FiberUid.session("tests/shuttle-agent-block"))
    assert script =~ "agent=claude-opus"
    refute script =~ "agent=claude-sonnet"
  end

  test "dispatch: Shuttle's resolved.agent (claude-opus) wins over a free-form tag" do
    assert {:ok, _session} =
             Dispatcher.dispatch("tests/shuttle-agent-overrides-tag", runner: MockRunner)

    script = read_run_script_for(FiberUid.session("tests/shuttle-agent-overrides-tag"))
    assert script =~ "agent=claude-opus"
    refute script =~ "agent=pi-deepseek-flash"
  end

  # The dispatched tmux command takes a run-script tempfile as the last arg
  # (after `bash -l`). Read the script back to verify the agent embedded in it.
  defp read_run_script_for(session) do
    {_, args} =
      Enum.find(MockRunner.commands(), fn {cmd, args} ->
        cmd == "tmux" and hd(args) == "new-session" and Enum.at(args, 3) == session
      end)

    script_path = List.last(args)
    File.read!(script_path)
  end

  # Shuttle owns resolution and inlines the effective record as `shuttle.resolved.agent`
  # JSON. These tests exercise the daemon's job — turning that record into the
  # harness shell command — so they build it via Agents.from_resolved/1, exactly
  # the production path. A resolved record carries the effective axes already
  # overlaid (effort/chrome/headless), which is Shuttle's responsibility, not
  # the daemon's; the daemon only renders what it's handed.
  defp resolved(fields), do: Agents.from_resolved(fields)

  # The two four-key base records these tests reuse verbatim.
  defp claude_sonnet,
    do:
      resolved(%{
        "id" => "claude-sonnet",
        "cli" => "claude",
        "wrapper" => "claude",
        "model" => "sonnet"
      })

  defp codex,
    do:
      resolved(%{
        "id" => "codex",
        "cli" => "codex",
        "wrapper" => "codex",
        "model" => "gpt-5.5-codex"
      })

  # ── Resume command shape ──

  test "a resume keeps the session handle and sends only a nonblank prompt, on each harness's channel" do
    pi =
      resolved(%{
        "id" => "pi-kimi",
        "cli" => "pi",
        "wrapper" => "pi",
        "provider" => "openrouter",
        "model" => "moonshotai/kimi-latest"
      })

    # {agent, session handle, how a prompt follows it}. claude reads the next
    # turn from a here-string; codex and pi take it positionally — stdin would
    # flip pi into print mode.
    for {agent, handle, channel} <- [
          {claude_sonnet(), "--resume 'abc-123'", "<<< "},
          {codex(), "resume 'abc-123'", ""},
          {pi, "--session 'abc-123'", ""}
        ],
        # {prompt, its shell-escaped form when it is sent}; `:omitted` is the
        # two-argument form.
        {prompt, sent} <- [
          {:omitted, nil},
          {"", nil},
          {"   \n  ", nil},
          {"address the typo", "'address the typo'"},
          {"it's", "'it'\\''s'"}
        ] do
      cmd =
        if prompt == :omitted,
          do: Agents.build_resume_command(agent, "abc-123"),
          else: Agents.build_resume_command(agent, "abc-123", prompt)

      row = "#{agent.id}, prompt #{inspect(prompt)}: #{cmd}"

      if agent.cli == "codex" do
        assert String.starts_with?(cmd, "env -u TMUX -u TMUX_PANE #{agent.wrapper} "), row
      else
        assert String.starts_with?(cmd, agent.wrapper <> " "), row
      end

      if sent do
        assert String.ends_with?(cmd, "#{handle} #{channel}#{sent}"), row
        if channel == "", do: refute(cmd =~ "<<<", row)
      else
        assert String.ends_with?(cmd, handle), row
        refute cmd =~ "<<<", row
      end
    end
  end

  # ── Resume prompt rendering ──

  test "standing launch carries run identity" do
    prompt = Dispatcher.render_standing_run_prompt("tests/haiku", "run-2026-05-06")
    assert prompt =~ "Fiber: tests/haiku"
    assert prompt =~ "Run: run-2026-05-06"
    assert prompt =~ "Run mode: scheduled"
    refute prompt =~ "shuttle handoff"
  end

  test "standing launch distinguishes ad-hoc from scheduled runs" do
    prompt = Dispatcher.render_standing_run_prompt("tests/haiku", "adhoc-1", ad_hoc: true)
    assert prompt =~ "Run mode: ad-hoc"
    assert prompt =~ "Run: adhoc-1"
    refute prompt =~ "review.state"
    refute prompt =~ "next_due_at"
  end

  test "resolve_resume_intent forces :fresh for ad-hoc dispatch even with a resumable session" do
    # An ad-hoc run is "do this responsibility right now" work. The prior
    # session's transcript may have wrapped on a "Run accepted. Exiting"
    # turn — resuming there leads to an idle worker that says "nothing new
    # on the fiber" instead of running the responsibility afresh. The
    # ad-hoc branch must short-circuit to :fresh regardless of any
    # `session_uuid`/`dispatched_at` the fiber's shuttle: block carries.
    fiber =
      %{
        "shuttle" => %{
          "kind" => "standing",
          "session_uuid" => "11111111-2222-3333-4444-555555555555",
          "dispatched_at" => iso_now()
        }
      }

    assert Dispatcher.resolve_resume_intent(
             {:standing_run, "adhoc-1770000000000", :ad_hoc},
             fiber
           ) == :fresh
  end

  test "voice default starts only a never-launched card and refuses a lost conversation identity" do
    assert :fresh =
             Dispatcher.check_resume_intent(%{"shuttle" => %{}}, resume_mode: "resume_or_start")

    fiber = %{"shuttle" => %{"runtime" => %{"dispatched_at" => iso_now()}}}

    assert {:error, :missing_session_id} =
             Dispatcher.check_resume_intent(fiber, resume_mode: "resume_or_start")

    fiber = put_in(fiber, ["shuttle", "runtime", "session_uuid"], "prior-conversation")

    assert {:previous, "prior-conversation"} =
             Dispatcher.check_resume_intent(fiber, resume_mode: "resume_or_start")
  end

  test "voice starts fresh on a session the human tempered" do
    dispatched = DateTime.utc_now() |> DateTime.add(-600) |> DateTime.to_iso8601()

    runtime = %{
      "session_uuid" => "evening-session",
      "dispatched_at" => dispatched,
      "handed_off_at" => iso_now(),
      "thread_exit_verb" => "tempered"
    }

    fiber = %{
      "shuttle" => %{"kind" => "oneshot", "seat" => true, "pulse" => "59m", "runtime" => runtime}
    }

    assert :fresh = Dispatcher.check_resume_intent(fiber, resume_mode: "resume_or_start")

    handed = put_in(fiber, ["shuttle", "runtime", "thread_exit_verb"], "handed_off")

    assert {:previous, "evening-session"} =
             Dispatcher.check_resume_intent(handed, resume_mode: "resume_or_start")
  end

  test "resolve_resume_intent defers to check_resume_intent for non-ad-hoc dispatches" do
    # The delegation boundary: anything other than {:standing_run, _, :ad_hoc}
    # takes the continuation-decision path. With no shuttle fields there's nothing
    # to resume and the deterministic result is :fresh — but it's the path taken
    # that matters.
    fiber = %{}

    # Scheduled standing run: defer
    assert Dispatcher.resolve_resume_intent(
             {:standing_run, "20260508T070000+0000"},
             fiber
           ) == :fresh

    # Plain constitution dispatch: defer
    assert Dispatcher.resolve_resume_intent(:constitution, fiber) == :fresh
  end

  describe "check_resume_intent — oneshot resume-on-no-handoff discriminator (frontmatter)" do
    # The continuation state lives in the fiber's `shuttle:` block:
    # `dispatched_at`/`session_uuid` the daemon stamps at dispatch,
    # `handed_off_at` the worker stamps at clean exit. The decision is a pure
    # read off the polled fiber map.
    setup do
      # A fiber dispatched at a fixed past instant, carrying the resumable session
      # id — the daemon-at-spawn state.
      dispatched_at = "2026-06-20T18:00:00.000000Z"
      %{dispatched_at: dispatched_at, session_uuid: "aaaa-bbbb-cccc-dddd"}
    end

    @now ~U[2026-06-20 19:00:00Z]

    # An injected transcript lookup: a file last written `age_s` seconds before
    # @now, or none (`nil`).
    defp transcript(nil), do: fn _session -> nil end

    defp transcript(age_s) do
      fn session ->
        %{path: "/t/#{session}.jsonl", mtime: DateTime.add(@now, -age_s, :second)}
      end
    end

    # Every combination of what the decision reads, against the rule as the
    # docs state it. `runtime` is what the daemon stamped: a session and its
    # dispatch, a session with no dispatch time, a dispatch whose session id was
    # never learned, or nothing. Transcript ages are seconds before @now, an
    # hour after the 18:00 dispatch: 3600 is the dispatch's own second,
    # 3601 a predecessor's transcript.
    test "the continuation follows resume_mode, kind, session, handoff, surface and transcript",
         ctx do
      for mode <- [nil, "previous", "fresh", "continue"],
          kind <- ["oneshot", "standing"],
          runtime <- [:dispatched, :undated, :no_session, :never],
          handoff <- [:none, :before_dispatch, :at_dispatch, :after_dispatch],
          surface <- [nil, "app"],
          age <- [nil, 60, 45 * 60, 45 * 60 + 1, 3600, 3601] do
        fiber = continuation_fiber(ctx, kind, runtime, handoff, surface)
        session = if runtime in [:dispatched, :undated], do: ctx.session_uuid
        test_pid = self()

        lookup = fn id ->
          send(test_pid, {:looked_up, id})
          transcript(age).(id)
        end

        opts = [transcript: lookup] ++ if(mode, do: [resume_mode: mode], else: [])
        clean? = runtime in [:undated, :never] or handoff in [:at_dispatch, :after_dispatch]
        {expected, looks?} = expected_continuation(mode, kind, session, clean?, age)

        row =
          "mode #{inspect(mode)}, #{kind}, #{runtime}, handoff #{handoff}, " <>
            "surface #{inspect(surface)}, transcript age #{inspect(age)}"

        assert Dispatcher.check_resume_intent(fiber, opts) == expected, row

        if looks?,
          do: assert_received({:looked_up, ^session}, row),
          else: refute_received({:looked_up, _}, row)
      end
    end

    test "resolve_resume_intent passes the transcript lookup through", ctx do
      assert {:cold, _, nil} =
               Dispatcher.resolve_resume_intent(:constitution, dispatched_fiber(ctx),
                 transcript: transcript(nil)
               )
    end

    # The rule, in the order it decides: "previous" resumes the stamped session
    # or names its absence; the autonomous loop resumes only oneshots; with no
    # session, or a clean handoff since dispatch (presumed when there is no
    # dispatch time), the next worker starts fresh; otherwise the transcript
    # decides. Historical surface fields do not affect continuation.
    defp expected_continuation(mode, kind, session, clean?, age) do
      cond do
        mode == "previous" and session != nil -> {{:previous, session}, false}
        mode == "previous" -> {{:error, :missing_session_id}, false}
        mode == nil and kind == "standing" -> {:fresh, false}
        session == nil or clean? -> {:fresh, false}
        true -> {by_transcript(mode, session, age), true}
      end
    end

    # A transcript not on this host (or any, for "fresh") is a cut-off
    # session the prompt names; one written before the
    # dispatch is a predecessor's, and says nothing about this run.
    defp by_transcript(_mode, session, nil), do: {:cold, session, nil}
    defp by_transcript(_mode, _session, age) when age > 3600, do: :fresh

    defp by_transcript(mode, session, _age) when mode != "fresh",
      do: {:previous, session}

    defp by_transcript(_mode, session, _age), do: {:cold, session, "/t/#{session}.jsonl"}

    # The polled fiber map for one row: `handed_off_at` is set relative to the
    # 18:00 dispatch, and an absent value is an absent key.
    defp continuation_fiber(ctx, kind, runtime, handoff, surface) do
      runtime_block =
        if runtime != :never do
          reject_nil(%{
            "session_uuid" => if(runtime in [:dispatched, :undated], do: ctx.session_uuid),
            "dispatched_at" => if(runtime in [:dispatched, :no_session], do: ctx.dispatched_at),
            "handed_off_at" =>
              %{
                none: nil,
                before_dispatch: "2026-06-20T17:59:00.000000Z",
                at_dispatch: ctx.dispatched_at,
                after_dispatch: "2026-06-20T18:05:00.000000Z"
              }[handoff]
          })
        end

      %{
        "shuttle" =>
          reject_nil(%{"kind" => kind, "surface" => surface, "runtime" => runtime_block})
      }
    end

    defp reject_nil(map), do: Map.reject(map, fn {_key, value} -> is_nil(value) end)
  end

  test "resume reloads current constitution and skills" do
    prompt = Dispatcher.render_resume_prompt("tests/haiku")
    assert prompt =~ "You are a Shuttle worker. Activate the felt and shuttle skills"
    assert prompt =~ "Mode: resume\nFiber: tests/haiku"
    assert prompt =~ "Mode: resume"
    assert prompt =~ "Fiber: tests/haiku"
    refute prompt =~ "Exit Contract"
  end

  @tag :tmp_dir
  test "tmux dispatch enables pane passthrough safely, including headless workers", %{
    tmp_dir: dir
  } do
    line =
      ~S([ -n "${TMUX_PANE:-}" ] && tmux set-option -p -t "$TMUX_PANE" allow-passthrough on 2>/dev/null || true)

    script =
      Dispatcher.build_run_script("tests/haiku", "true", "pi",
        terminal: Shuttle.Terminal.Tmux,
        headless: true
      )

    assert script =~ line
    assert :binary.match(script, "unset ROOTDIR") < :binary.match(script, line)
    assert {"", 0} = System.cmd("bash", ["-n", "-c", script])

    File.write!(
      Path.join(dir, "tmux"),
      "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$RECEIPT\"\nexit 1\n"
    )

    File.chmod!(Path.join(dir, "tmux"), 0o755)
    receipt = Path.join(dir, "receipt")
    probe = "set -e\n" <> Dispatcher.passthrough_block() <> "echo survived"
    env = [{"PATH", dir}, {"RECEIPT", receipt}]

    assert {"survived\n", 0} =
             System.cmd("/bin/bash", ["-c", probe], env: [{"TMUX_PANE", nil} | env])

    refute File.exists?(receipt)

    assert {"survived\n", 0} =
             System.cmd("/bin/bash", ["-c", probe], env: [{"TMUX_PANE", "%12"} | env])

    assert File.read!(receipt) == "set-option\n-p\n-t\n%12\nallow-passthrough\non\n"

    rex = Dispatcher.build_run_script("tests/haiku", "true", "pi", terminal: Shuttle.Terminal.Rex)
    refute rex =~ "allow-passthrough"
    assert {"", 0} = System.cmd("bash", ["-n", "-c", rex])
  end

  test "build_run_script scrubs the daemon's own release ERTS from the worker env" do
    root = "/opt/shuttle it's/bin/rel"

    script =
      Dispatcher.build_run_script("tests/haiku", "claude <<< 'hi'", "claude-sonnet",
        release_root: root
      )

    # The vars `erl` itself exports.
    assert script =~ "unset ROOTDIR BINDIR PROGNAME EMU ESCRIPT_NAME"
    assert script =~ "unset RELEASE_ROOT"

    # It must run BEFORE the harness command, or the damage is already done.
    [scrub_at, command_at] =
      Enum.map(["unset ROOTDIR BINDIR PROGNAME EMU", "claude <<< 'hi'"], fn needle ->
        :binary.match(script, needle) |> elem(0)
      end)

    assert scrub_at < command_at

    # Run the scrub itself against a worker env that inherited the release's
    # PATH and erl's exports but no RELEASE_ROOT — the shape a daemon-launched
    # worker actually receives.
    inherited =
      Enum.join(
        [
          "#{root}/erts-16.4/bin",
          "#{root}/bin",
          "/usr/bin",
          "#{root}.prev/bin",
          "/bin"
        ],
        ":"
      )

    probe = Dispatcher.erts_scrub_block(root) <> ~s(printf '%s|%s' "$PATH" "${ROOTDIR-unset}")

    {out, 0} =
      System.cmd("/bin/bash", ["-c", probe],
        env: [
          {"PATH", inherited},
          {"ROOTDIR", "#{root}"},
          {"BINDIR", "#{root}/erts-16.4/bin"},
          {"RELEASE_ROOT", nil}
        ]
      )

    assert out == "/usr/bin:#{root}.prev/bin:/bin|unset"
  end

  test "erts_scrub_block drops inherited harness session identity" do
    probe =
      Dispatcher.erts_scrub_block(nil) <>
        ~s(printf '%s|%s|%s|%s|%s|%s' "${AI_AGENT-unset}" "${PI_SESSION_ID-unset}" ) <>
        ~s("${CLAUDE_CODE_SESSION_ID-unset}" "${CLAUDE_SESSION_ID-unset}" "${CODEX_THREAD_ID-unset}" ) <>
        ~s{"$(env | grep ^ANTIGRAVITY_ || true)"}

    {out, 0} =
      System.cmd("/bin/bash", ["-c", probe],
        env: [
          {"AI_AGENT", "pi"},
          {"PI_SESSION_ID", "stale-pi"},
          {"CLAUDE_CODE_SESSION_ID", "stale-claude"},
          {"CLAUDE_SESSION_ID", "stale-claude"},
          {"CODEX_THREAD_ID", "stale-codex"}
          | Enum.map(
              ~w(AGENT AGENTAPI_EXE APP_DATA_DIR CONVERSATION_ID CSRF_TOKEN LS_ADDRESS
                 LS_VERSION PROJECT_ID SOURCE_METADATA TRAJECTORY_ID),
              &{"ANTIGRAVITY_" <> &1, "stale-agy"}
            )
        ]
      )

    assert out == "unset|unset|unset|unset|unset|"
  end

  test "erts_scrub_block leaves PATH alone with no release root" do
    refute Dispatcher.erts_scrub_block(nil) =~ "PATH="
    assert Dispatcher.erts_scrub_block(nil) =~ "unset ROOTDIR BINDIR PROGNAME EMU ESCRIPT_NAME"
  end

  @tag :tmp_dir
  test "an unusable Rex primary refuses dispatch before uncertain liveness can be adopted", %{
    tmp_dir: dir
  } do
    alias Shuttle.Test.Env
    alias Shuttle.Terminal.RexBindings
    Env.put_app_env(:terminal_backend, Shuttle.Terminal.Rex)
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_env("SHUTTLE_REX_BIN", Path.join(dir, "missing-rex"))

    assert {:error, {:rex_server_unavailable, missing}} =
             Dispatcher.dispatch("tests/haiku", runner: MockRunner)

    assert missing =~ "executable not found"

    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    File.mkdir_p!(Path.dirname(RexBindings.path()))
    File.write!(RexBindings.path(), "invalid")

    assert {:error, {:rex_server_unavailable, invalid}} =
             Dispatcher.dispatch("tests/haiku", runner: MockRunner)

    assert invalid =~ "invalid_bindings"
    refute Enum.any?(MockRunner.commands(), &match?({"tmux", ["has-session" | _]}, &1))
  end

  @tag :tmp_dir
  test "Rex dispatch and capture use the primary environment without a client wait", %{
    tmp_dir: dir
  } do
    alias Shuttle.Test.{Env, FakeRex}
    Env.put_app_env(:terminal_backend, Shuttle.Terminal.Rex)
    Env.put_app_env(:fake_rex, start_supervised!(FakeRex))
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_env("SHUTTLE_HOST", "probe-rex-host")
    Env.put_env("SSH_AUTH_SOCK", "/probe/agent.sock")

    script =
      Dispatcher.build_run_script("tests/haiku", "claude --resume 'abc'", "claude-sonnet",
        session: "worker",
        dismiss_resume_warning: true
      )

    assert script =~ "unset TMUX TMUX_PANE"
    assert script =~ "export SHUTTLE_HOST='probe-rex-host'"
    assert script =~ "export SSH_AUTH_SOCK='/probe/agent.sock'"
    assert script =~ "export PATH="
    assert script =~ ~s(send-key -s "$REX_SESSION" -b "$REX_BLOCK" enter)
    refute script =~ "tmux"
    refute script =~ "list-clients"

    assert {:ok, %{session: name}} =
             Dispatcher.capture("an idea",
               runner: RexRunner,
               work_dir: "/tmp",
               felt_store: "/tmp"
             )

    assert [{_, _, opts}] =
             Enum.filter(FakeRex.calls(), fn {_, argv, _} -> "session.create" in argv end)

    # Preflight checks readiness once; launch reads whoami once to stamp ownership.
    assert Enum.count(FakeRex.calls(), fn {_, argv, _} -> "whoami" in argv end) == 2
    spec = Jason.decode!(opts[:input])
    assert spec["label"] == name
    ["bash", "-l", path] = hd(spec["initial_windows"])["layout"]["block"]["options"]["command"]
    on_exit(fn -> File.rm(path) end)
    capture = File.read!(path)
    assert capture =~ "unset TMUX TMUX_PANE"
    assert capture =~ "export SHUTTLE_HOST='probe-rex-host'"
    refute capture =~ "list-clients"
    refute Enum.any?(MockRunner.commands(), &match?({"tmux", ["new-session" | _]}, &1))
  end

  test "build_run_script with dismiss_resume_warning embeds backgrounded send-keys" do
    script =
      Dispatcher.build_run_script("tests/haiku", "claude --resume 'abc'", "claude-sonnet",
        dismiss_resume_warning: true,
        session: "haiku-shuttle"
      )

    assert script =~ "sleep 2"
    assert script =~ "tmux send-keys -t '=haiku-shuttle:' Enter"
    # The dismiss block runs in the background (suffixed with `&`) so it
    # doesn't block the harness command itself.
    assert script =~ ") &"
  end

  test "build_run_script without dismiss_resume_warning emits no send-keys" do
    script =
      Dispatcher.build_run_script("tests/haiku", "claude --resume 'abc'", "claude-sonnet",
        dismiss_resume_warning: false,
        session: "haiku-shuttle"
      )

    refute script =~ "send-keys"
  end

  test "build_run_script for a headless worker skips the client-wait gate and dismiss send-keys" do
    # Headless `-p` workers run unattended — no human client ever attaches, so
    # the 10s wait-for-client gate would only burn its timeout, and the
    # resume-warning dismiss send-keys has no TTY warning page to dismiss.
    script =
      Dispatcher.build_run_script("tests/haiku", "claude -p --resume 'abc'", "claude-haiku",
        dismiss_resume_warning: false,
        headless: true,
        session: "haiku-shuttle"
      )

    refute script =~ "WAIT_DEADLINE"
    refute script =~ "list-clients"
    refute script =~ "send-keys"
  end

  test "build_run_script with no opts (fresh dispatch path) emits no send-keys" do
    # Default opts = [] → dismiss_resume_warning defaults to false. This is
    # the path fresh dispatch takes, so fresh workers never get the dismiss.
    script = Dispatcher.build_run_script("tests/haiku", "claude <<< 'hi'", "claude-sonnet")
    refute script =~ "send-keys"
  end

  describe "pi session capture" do
    # The encoding was once wrong in the leading slash — /a/b munged to
    # ---a-b-- (three dashes) where pi writes --a-b-- — and every pi dispatch's
    # session-UUID capture timed out, so no ledger line, no resume, and no
    # day-view attribution for any pi worker. This is that bug's tombstone.
    test "pi_sessions_dir encodes the cwd the way pi does" do
      assert Shuttle.HarnessPaths.pi_sessions_dir("/no-such-root/user/loom") =~
               "--no-such-root-user-loom--"

      refute Shuttle.HarnessPaths.pi_sessions_dir("/no-such-root/user/loom") =~ "---"

      assert Shuttle.HarnessPaths.pi_sessions_dir("/Users/cd280747/dev/felt") =~
               "--Users-cd280747-dev-felt--"
    end

    @tag :tmp_dir
    test "a symlinked project directory captures the session pi records", %{tmp_dir: tmp} do
      Shuttle.Test.Env.put_env("SHUTTLE_PI_SESSIONS_DIR", Path.join(tmp, "pi"))
      real = Path.join(tmp, "real/analyses")
      File.mkdir_p!(real)
      File.ln_s!("real", Path.join(tmp, "group"))
      sessions = Shuttle.HarnessPaths.pi_sessions_dir(real)
      File.mkdir_p!(sessions)
      now = DateTime.utc_now()

      header = %{
        "type" => "session",
        "id" => "pi-session",
        "cwd" => real,
        "timestamp" => DateTime.to_iso8601(now)
      }

      path = Path.join(sessions, "session.jsonl")
      File.write!(path, Jason.encode!(header) <> "\nFiber: tests/linked\n")

      assert {:ok, "pi-session"} =
               Shuttle.Harness.Pi.find_session(Path.join(tmp, "group/analyses"), now,
                 fiber_id: "tests/linked"
               )
    end

    @prev %{uuid: "11111111-2222-3333-4444-555555555555", harness: "claude-code"}

    test "a pi dispatch refuses to resume a claude-code session" do
      agent = %{id: "w", cli: "pi", wrapper: "pi"}

      assert Dispatcher.effective_resume_intent({:previous, @prev.uuid}, agent,
               previous_session: @prev
             ) == :fresh
    end

    test "an agent with no cli starts fresh rather than resuming a session" do
      agent = %{id: "w", cli: nil, wrapper: "custom"}

      assert Dispatcher.effective_resume_intent({:previous, @prev.uuid}, agent,
               previous_session: @prev
             ) == :fresh
    end

    test "same-harness resume stands, and an unknown harness still tries" do
      claude = %{id: "w", cli: "claude", wrapper: "claude"}
      pi = %{id: "w", cli: "pi", wrapper: "pi"}

      intent = {:previous, @prev.uuid}

      assert Dispatcher.effective_resume_intent(intent, claude, previous_session: @prev) == intent

      assert Dispatcher.effective_resume_intent(intent, claude,
               previous_session: %{@prev | harness: "claude"}
             ) == intent

      assert Dispatcher.effective_resume_intent(intent, pi,
               previous_session: %{uuid: @prev.uuid, harness: nil}
             ) ==
               intent
    end
  end

  test "build_run_script can show a project-local fiber handle in the worker banner" do
    script =
      Dispatcher.build_run_script(
        "ai-futures/shuttle/constitution-shuttle-ctl-ux-fixes",
        "codex exec",
        "codex",
        display_fiber_id: "constitution-shuttle-ctl-ux-fixes"
      )

    assert script =~ "Shuttle worker — constitution-shuttle-ctl-ux-fixes"
    refute script =~ "Shuttle worker — ai-futures/shuttle/constitution-shuttle-ctl-ux-fixes"
  end

  # ── Wait-for-client guard before harness start ──

  test "build_run_script with session waits for a non-control client before the harness" do
    # Without this wait, the harness initializes inside the detached
    # session's 80x24 default-size and bakes its dispatch banner into
    # scrollback at 80 cols — the symptom that drove this gate in.
    script =
      Dispatcher.build_run_script("tests/haiku", "claude --resume 'abc'", "claude-sonnet",
        session: "haiku-shuttle"
      )

    assert script =~ "tmux list-clients -t '=haiku-shuttle'"
    # Filter out tmux's control-mode clients (Portolan's wterm preview
    # used `tmux -C attach -r` and would otherwise have satisfied the wait
    # without a real human terminal attached).
    assert script =~ "client_control_mode"
    assert script =~ "grep -qx '0'"
    # Bounded wait: autonomous dispatches still proceed if no human
    # attaches in time.
    assert script =~ "WAIT_DEADLINE"
    # The wait precedes the start banner so the banner renders at the
    # attached client's terminal size, not at 80x24.
    [wait_idx, banner_idx] =
      Enum.map(["WAIT_DEADLINE", "Shuttle worker —"], fn needle ->
        :binary.match(script, needle) |> elem(0)
      end)

    assert wait_idx < banner_idx
  end

  test "build_run_script with no session skips the wait" do
    # Dispatch always passes a session, but the function defaults
    # session to "" — guard against accidental no-session callers
    # spinning forever on a session that doesn't exist.
    script = Dispatcher.build_run_script("tests/haiku", "claude <<< 'hi'", "claude-sonnet")
    refute script =~ "tmux list-clients"
    refute script =~ "WAIT_DEADLINE"
  end

  # ── Capture (spawn-without-constitution) ──

  test "render_capture_prompt carries the yap, store, claim data, and skill reference" do
    prompt =
      Dispatcher.render_capture_prompt("make the board sing\nwith two lines",
        session: "capture-ab12cd34",
        felt_store: "/Users/x/loom",
        listen: "tcp://127.0.0.1:4123",
        session_uuid: "uuid-cap-1",
        agent_id: "claude-opus",
        project_dir: "/Users/x/projects/portolan",
        host: "test-host"
      )

    # The yap, verbatim, in the From User block.
    assert prompt =~ "make the board sing\nwith two lines"
    assert prompt =~ "From User"
    # Launch metadata and anchors.
    assert prompt =~ "Felt store: /Users/x/loom"
    assert prompt =~ "Project dir: /Users/x/projects/portolan"
    assert prompt =~ ~s("kind":"oneshot")
    assert prompt =~ ~s("agent":"claude-opus")
    assert prompt =~ ~s("host":"test-host")
    # The claim callback, with this session's identity baked in.
    assert prompt =~ "Claim endpoint: http://127.0.0.1:4123/api/v1/claim"
    # On a unix listener the worker has no port; the line carries the socket form.
    unix_prompt =
      Dispatcher.render_capture_prompt("yap",
        session: "capture-ab12cd34",
        felt_store: "/Users/x/loom",
        listen: "unix:///srv/shuttle/sock/daemon.sock",
        agent_id: "claude-opus",
        project_dir: "/Users/x/projects/portolan",
        host: "test-host"
      )

    assert unix_prompt =~
             "Claim endpoint: http://localhost/api/v1/claim via `curl --unix-socket '/srv/shuttle/sock/daemon.sock'`"

    assert prompt =~ ~s("tmux_session":"capture-ab12cd34")
    assert prompt =~ ~s("session_uuid":"uuid-cap-1")
    refute prompt =~ ~s("meeting")
    # Capture behavior is defined once in its reference.
    assert prompt =~ "references/capture.md"
  end

  test "capture identity and install metadata name the worker terminal" do
    message = "preserve\nindent and quotes"

    prompt =
      Dispatcher.render_capture_prompt(message,
        session: "capture-one",
        session_uuid: "exact-thread",
        felt_store: "/tmp/store",
        project_dir: "/tmp/project",
        agent_id: "codex-sol",
        host: "host-a",
        effort: "high",
        listen: "tcp://127.0.0.1:4567"
      )

    assert String.ends_with?(prompt, "From User:\n" <> message)
    [_, install_json] = Regex.run(~r/^Install: (.+)$/m, prompt)
    [_, claim_json] = Regex.run(~r/^Claim: (.+)$/m, prompt)

    assert Jason.decode!(install_json) == %{
             "kind" => "oneshot",
             "project_dir" => "/tmp/project",
             "agent" => "codex-sol",
             "host" => "host-a",
             "effort" => "high"
           }

    assert Jason.decode!(claim_json) == %{
             "fiber_id" => "<fiber id>",
             "tmux_session" => "capture-one",
             "session_uuid" => "exact-thread",
             "agent" => "codex-sol"
           }

    refute prompt =~ "surface"
  end

  test "every dispatch preserves nonblank user instructions verbatim" do
    message = " \n    indented\n\tline with \"quotes\" and 'apostrophes'\n\n"
    opts = [user_message: message, felt_store: "/tmp/store"]

    for prompt <- [
          Dispatcher.render_prompt("tests/a", opts),
          Dispatcher.render_resume_prompt("tests/a", opts),
          Dispatcher.render_standing_run_prompt("tests/a", "run-1", opts)
        ] do
      assert String.ends_with?(prompt, "From User:\n" <> message)
    end
  end

  test "capture omits unknown identity and unrequested optional axes" do
    prompt =
      Dispatcher.render_capture_prompt("idea",
        session: "capture-one",
        felt_store: "/tmp/store",
        project_dir: "/tmp/project"
      )

    [_, install_json] = Regex.run(~r/^Install: (.+)$/m, prompt)
    [_, claim_json] = Regex.run(~r/^Claim: (.+)$/m, prompt)
    install = Jason.decode!(install_json)
    claim = Jason.decode!(claim_json)
    for key <- ["host", "chrome", "effort"], do: refute(Map.has_key?(install, key))
    refute Map.has_key?(claim, "session_uuid")
  end

  test "a resolved record without harness facts still hands Claude its session id" do
    {:ok, %{session_uuid: uuid}} =
      Dispatcher.capture("an idea",
        runner: MockRunner,
        work_dir: "/tmp",
        felt_store: "/tmp",
        agent: "claude-bare"
      )

    assert is_binary(uuid)

    {_, args} =
      Enum.find(MockRunner.commands(), fn {cmd, args} ->
        cmd == "tmux" and hd(args) == "new-session"
      end)

    assert File.read!(List.last(args)) =~ "--session-id '#{uuid}'"
  end

  test "capture spawns a non-shuttle-suffixed session with the prompt in the run script" do
    {:ok, %{session: session, session_uuid: uuid, agent_id: "claude-opus"}} =
      Dispatcher.capture("an idea", runner: MockRunner, work_dir: "/tmp", felt_store: "/tmp")

    assert session =~ ~r/^capture-[0-9a-f]{8}$/
    refute Dispatcher.shuttle_session?(session)
    assert is_binary(uuid)

    {_, args} =
      Enum.find(MockRunner.commands(), fn {cmd, args} ->
        cmd == "tmux" and hd(args) == "new-session"
      end)

    assert Enum.at(args, Enum.find_index(args, &(&1 == "-s")) + 1) == session
    assert Enum.at(args, Enum.find_index(args, &(&1 == "-c")) + 1) == "/tmp"

    # The run script (written to disk, handed to tmux) carries the yap and
    # the claim call with this session's identity baked in.
    script = File.read!(List.last(args))
    assert script =~ "an idea"
    assert script =~ "/api/v1/claim"
    assert script =~ session
    assert script =~ uuid
  end

  test "capture renders requested axes into the command and install metadata" do
    {:ok, %{session: _}} =
      Dispatcher.capture("an idea",
        runner: MockRunner,
        work_dir: "/tmp",
        felt_store: "/tmp",
        agent: "claude-opus",
        effort: "xhigh",
        chrome: true
      )

    {_, args} =
      Enum.find(MockRunner.commands(), fn {cmd, args} ->
        cmd == "tmux" and hd(args) == "new-session"
      end)

    script = File.read!(List.last(args))
    # Axes rendered on the CLI invocation.
    assert script =~ "--effort 'xhigh'"
    assert script =~ "--chrome"
    # Explicit axes survive into the new fiber install metadata.
    assert script =~ ~s("effort":"xhigh")
    assert script =~ ~s("chrome":true)
  end

  # A wedged shuttle (runner :timeout) is a server-side failure, never a
  # client error: it must NOT surface as {:invalid_axes, _} (the HTTP layer
  # maps that to 422) but as a binary reason (500-shaped).
  defmodule TimeoutRunner do
    @behaviour Shuttle.Runner
    def cmd("shuttle", _args, _opts), do: {"shuttle … timed out after 60000ms", :timeout}
  end

  test "capture axes-resolve timeout stays 500-shaped, not invalid_axes" do
    assert {:error, reason} =
             Dispatcher.capture("an idea",
               runner: TimeoutRunner,
               work_dir: "/tmp",
               felt_store: "/tmp",
               agent: "claude-sonnet"
             )

    refute match?({:invalid_axes, _}, reason)
    assert reason =~ "timed out"
  end

  test "capture rejects axes outside the agent's constraints" do
    assert {:error, {:invalid_axes, reason}} =
             Dispatcher.capture("an idea",
               runner: MockRunner,
               work_dir: "/tmp",
               felt_store: "/tmp",
               agent: "codex",
               chrome: true
             )

    assert reason =~ "chrome not supported"

    assert {:error, {:invalid_axes, reason2}} =
             Dispatcher.capture("an idea",
               runner: MockRunner,
               work_dir: "/tmp",
               felt_store: "/tmp",
               agent: "claude-opus",
               effort: "bogus"
             )

    assert reason2 =~ "effort bogus not allowed"
  end

  # ── macOS tmux-server preflight ──
  #
  # The daemon must never be the process that forks the tmux server on macOS:
  # TCC charges every worker's file access to the tree's responsible process,
  # which for a launchd-spawned daemon is the daemon's own binary ("erlexec").
  # So on darwin an absent server is started through kitty, or the dispatch is
  # refused outright.

  test "the tmux server preflight starts a missing macOS server through kitty or refuses" do
    # kitty forks a server holding an anchor session that deliberately is NOT a
    # `-shuttle` name, so nothing adopts it.
    anchor = ~w(tmux new-session -d -s shuttle-anchor -- sh -c) ++ ["exec sleep 2147483647"]
    refute Dispatcher.shuttle_session?("shuttle-anchor")
    no_kitty = {:error, "no live kitty remote-control socket"}

    # {os, what `tmux ls` says, kitty's answer, outcome, kitty launches,
    # exit-empty disarmed before the worker's new-session?}.
    #   - A server kitty just forked, or one a human started, is disarmed so it
    #     cannot exit between `tmux ls` and the worker's `new-session` — which
    #     would then fork a daemon-rooted server, the outcome this preflight
    #     exists to prevent.
    #   - With no reachable kitty the dispatch is refused outright: a server
    #     forked here would poison every worker on it.
    #   - An unreadable `tmux ls` is uncertainty: it never blocks, and touches
    #     nothing, since there may be no server there to harden.
    #   - Off macOS an absent server is not the daemon's business.
    rows = [
      {:darwin, :absent, :ok, :spawned, [anchor], true},
      {:darwin, :absent, no_kitty, :refused, [anchor], false},
      {:darwin, :present, :ok, :spawned, [], true},
      {:darwin, :timeout, :ok, :spawned, [], false},
      {:linux, :absent, :ok, :spawned, [], false},
      {:linux, :present, :ok, :spawned, [], false}
    ]

    paths = [
      {"dispatch", fn -> Dispatcher.dispatch("tests/haiku", runner: MockRunner) end},
      {"capture",
       fn ->
         Dispatcher.capture("an idea", runner: MockRunner, work_dir: "/tmp", felt_store: "/tmp")
       end}
    ]

    for {os, server, kitty, outcome, launches, disarmed?} <- rows, {path, launch} <- paths do
      MockRunner.reset()
      StubKitty.reset()
      set_os_type({:unix, os})
      MockRunner.set_tmux_server(server)
      StubKitty.set_result(kitty)

      result = launch.()
      commands = MockRunner.commands()
      row = "#{path} on #{os}, server #{server}, kitty #{inspect(kitty)}: #{inspect(result)}"

      at = fn pattern -> Enum.find_index(commands, &pattern.(&1)) end
      new_session_at = at.(&match?({"tmux", ["new-session" | _]}, &1))
      kitty_at = at.(&match?({"kitty", _}, &1))
      disarm_at = at.(&(&1 == {"tmux", ["set-option", "-s", "exit-empty", "off"]}))

      assert StubKitty.launches() == launches, row

      case outcome do
        :spawned ->
          # The worker's session comes back, never the anchor kitty forked.
          assert {:ok, spawned} = result, row

          case path do
            "dispatch" -> assert spawned == FiberUid.session("tests/haiku"), row
            "capture" -> assert spawned.session =~ ~r/\Acapture-/, row
          end

          assert is_integer(new_session_at), row
          if launches != [], do: assert(kitty_at < new_session_at, row)

        :refused ->
          assert {:error, {:tmux_server_unavailable, message}} = result, row
          assert message =~ "kitty", row
          assert message =~ "erlexec", row
          assert new_session_at == nil, row
          assert MockRunner.tmux_sessions() == MapSet.new(), row
      end

      if disarmed? do
        assert disarm_at < new_session_at, row
      else
        refute Enum.any?(commands, &match?({"tmux", ["set-option" | _]}, &1)), row
      end
    end
  end

  # ── Continuation test helpers ──

  # An RFC3339 UTC timestamp for `now` — the format the daemon stamps into
  # `shuttle.dispatched_at` / `handed_off_at`.
  defp iso_now, do: DateTime.to_iso8601(DateTime.utc_now())

  # A oneshot fiber map carrying the daemon-at-dispatch shuttle fields (session
  # uuid + dispatched_at from the test context), nested under shuttle.runtime:
  # a session that ended without a handoff.
  defp dispatched_fiber(ctx) do
    %{
      "shuttle" => %{
        "kind" => "oneshot",
        "runtime" => %{"session_uuid" => ctx.session_uuid, "dispatched_at" => ctx.dispatched_at}
      }
    }
  end
end
