defmodule Shuttle.DispatchIntegrationChoiceTest do
  # Which agent a fiber that names none is launched with, through the real CLIs.
  use Shuttle.Test.DispatchIntegrationCase, async: true

  alias Shuttle.Test.Env

  @id "tests/unset-agent"

  defmodule QuotaRunner do
    @moduledoc false
    def cmd("shuttle", ["quota", "--json"], _opts), do: Shuttle.Env.app(:quota_answer)
  end

  defmodule ShellRunner do
    @moduledoc false
    # The wrapper preflight's login shell is the real one.
    def cmd("bash", args, opts), do: Shuttle.Runner.Default.cmd("bash", args, opts)
    def cmd(command, args, opts), do: IntegrationRunner.cmd(command, args, opts)
  end

  defmodule FleetClient do
    @moduledoc false
    def get(_url, _timeout_ms), do: {:ok, Shuttle.Env.app(:fleet_state)}
  end

  setup %{host: host} do
    registry = Path.join(host, "agents.json")

    # Wrappers every machine has, so the preflight passes without a harness.
    File.write!(registry, """
    {"version": 1, "builtins": "restrict",
     "auto": {"agents": ["claude-opus", "agy-neon"], "talk": "pi-neon"},
     "agents": [
       {"id": "claude-opus", "cli": "claude", "wrapper": "true", "model": "opus", "default": true,
        "effort_levels": ["medium", "xhigh", "max"], "default_effort": "medium"},
       {"id": "agy-neon", "cli": "antigravity", "wrapper": "true", "model": "gemini-4-neon",
        "effort_levels": ["medium", "xhigh"], "default_effort": "medium"},
       {"id": "pi-neon", "cli": "pi", "wrapper": "true", "provider": "google-ai-ultra",
        "model": "gemini-4-neon", "effort_levels": ["medium", "xhigh"], "default_effort": "xhigh"}]}
    """)

    Env.put_env("SHUTTLE_AGENTS_FILE", registry)

    Env.start_scoped!(
      {Shuttle.EventStream,
       name: :"choice_events_#{System.unique_integer([:positive])}",
       events_file: Path.join(host, "events.jsonl"),
       poll_interval_ms: 60_000},
      Shuttle.EventStream
    )

    {:ok, registry: registry}
  end

  defp report(claude_left, neon_left, at \\ DateTime.utc_now()) do
    resets = DateTime.utc_now() |> DateTime.add(3, :day) |> DateTime.to_iso8601()
    window = &[%{"window" => "weekly", "remaining_percent" => &1, "resets_at" => resets}]

    %{
      "checked_at" => DateTime.to_iso8601(at),
      "claude" => %{"status" => "ok", "windows" => window.(claude_left)},
      "antigravity" => %{
        "status" => "ok",
        "groups" => [%{"key" => "gemini", "windows" => window.(neon_left)}]
      }
    }
  end

  defp read_quota!(answer) do
    Env.put_app_env(:quota_answer, answer)

    pid =
      Env.start_scoped!(
        {Shuttle.Quota, name: nil, runner: QuotaRunner, boot_delay_ms: 0},
        Shuttle.Quota
      )

    assert eventually(fn ->
             state = :sys.get_state(pid)
             state.task == nil and (Shuttle.Quota.own(pid) != nil or elem(answer, 1) != 0)
           end)
  end

  defp unset!(host, block \\ "") do
    write_fiber(host, @id, """
    ---
    name: Unset agent
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    #{block}
    ---
    Work whose agent nobody set.
    """)
  end

  # Launches the fiber and answers the agent its run script names.
  defp launch!(host, opts \\ []), do: host |> script!(opts) |> agent_in()

  defp agent_in(script), do: ~r/agent=([\w-]+)/ |> Regex.run(script) |> List.last()

  defp end_worker! do
    for session <- IntegrationRunner.tmux_sessions(),
        do: IntegrationRunner.remove_tmux_session(session)
  end

  defp script!(host, opts) do
    end_worker!()

    assert {:ok, _} =
             Dispatcher.dispatch(@id, [runner: ShellRunner, felt_store: host] ++ opts)

    {_, args} =
      IntegrationRunner.commands()
      |> Enum.reverse()
      |> Enum.find(&match?({"tmux", ["new-session" | _]}, &1))

    File.read!(List.last(args))
  end

  defp agent_line(host) do
    {out, 0} = IntegrationRunner.cmd("shuttle", ["show", @id, "--json"], cd: host)
    shuttle = Jason.decode!(out)["shuttle"]
    {shuttle["agent"], shuttle["runtime"]["agent"], shuttle["resolved"]["agent"]["id"]}
  end

  test "goes to the subscription with more left, and is recorded without being set", %{host: host} do
    read_quota!({Jason.encode!(report(20, 70)), 0})
    unset!(host)

    assert launch!(host) == "agy-neon"
    assert agent_line(host) == {nil, "agy-neon", "agy-neon"}
  end

  test "a handoff goes to the other family; a crash resumes in the same one", %{host: host} do
    read_quota!({Jason.encode!(report(60, 50)), 0})
    unset!(host)
    session = "3c2f1f0a-1111-4222-8333-444455556666"

    assert launch!(host) == "claude-opus"
    write_dispatch_marker(host, @id, session)

    # The crash: no handoff, and the conversation is there to reopen.
    transcript = fn ^session ->
      %{path: "/t.jsonl", mtime: DateTime.add(DateTime.utc_now(), 5)}
    end

    resumed = script!(host, transcript: transcript)
    assert agent_in(resumed) == "claude-opus"
    assert resumed =~ "--resume '#{session}'"

    write_handoff_marker(host, @id, DateTime.add(DateTime.utc_now(), 1))
    assert launch!(host) == "agy-neon"

    write_handoff_marker(host, @id, DateTime.add(DateTime.utc_now(), 1))
    assert launch!(host) == "claude-opus"
  end

  test "a set effort crosses the switch, and an agent somebody set never switches", %{host: host} do
    read_quota!({Jason.encode!(report(60, 50)), 0})
    unset!(host, "  effort: max\n  runtime:\n    agent: claude-opus")
    script = script!(host, [])
    assert agent_in(script) == "agy-neon"
    assert script =~ "xhigh"

    unset!(host, "  agent: claude-opus\n  runtime:\n    agent: claude-opus")
    assert launch!(host, avoid_agent: "claude-opus") == "claude-opus"
  end

  test "work the human writes to runs Neon in Pi", %{host: host} do
    read_quota!({Jason.encode!(report(60, 50)), 0})
    unset!(host)
    assert launch!(host, user_message: "Let's talk it through", force: true) == "pi-neon"
    assert launch!(host, user_message: "From another agent", user_message_from: "x") != "pi-neon"
    # Shuttle's own note, on a wake for the inbox or a pulse.
    assert launch!(host, user_message: "Read your inbox", inbox: true, own_host_id: "test-host") !=
             "pi-neon"

    assert launch!(host, user_message: "Time to look", resume_mode: "pulse") != "pi-neon"

    # They wrote to the Claude session, so its successor is the one to talk to.
    unset!(host, """
      runtime:
        agent: claude-opus
        dispatched_at: "#{DateTime.to_iso8601(ago(60))}"
        handed_off_at: "#{DateTime.to_iso8601(ago(1))}"
    """)

    File.write!(
      Path.join(host, "events.jsonl"),
      Jason.encode!(%{
        "id" => "brd-1",
        "type" => "board",
        "kind" => "human",
        "fiber" => FiberUid.for(@id),
        "timestamp" => System.system_time(:millisecond) - 5_000,
        "text" => "What did you find?"
      }) <> "\n",
      [:append]
    )

    assert launch!(host) == "pi-neon"
  end

  test "a harness that cannot start here gives way", %{host: host, registry: registry} do
    read_quota!({Jason.encode!(report(20, 70)), 0})

    File.write!(
      registry,
      String.replace(
        File.read!(registry),
        ~s("antigravity", "wrapper": "true"),
        ~s("antigravity", "wrapper": "no-such-harness")
      )
    )

    unset!(host)
    assert launch!(host) == "claude-opus"

    unset!(host, "  agent: agy-neon")
    end_worker!()

    assert {:error, {:wrapper_unresolved, _}} =
             Dispatcher.dispatch(@id, runner: ShellRunner, felt_store: host)
  end

  test "a host that cannot read goes by the fleet's newest reading", %{host: host} do
    Env.put_app_env(
      :fleet_state,
      Jason.encode!(%{"host" => "hub", "quota" => report(20, 70, ago(60))})
    )

    Env.start_scoped!(
      {Shuttle.RemoteRegistry,
       name: nil,
       auto_poll: false,
       client: FleetClient,
       remotes: [%{name: "hub", url: "http://hub.invalid"}]},
      Shuttle.RemoteRegistry
    )

    Shuttle.RemoteRegistry.poll_now()
    read_quota!({"no credentials", 1})
    unset!(host)
    assert launch!(host) == "agy-neon"
  end

  test "with no reading at all the launch goes on", %{host: host} do
    unset!(host)
    assert launch!(host) == "claude-opus"
  end
end
