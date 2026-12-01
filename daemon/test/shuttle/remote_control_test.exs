defmodule Shuttle.RemoteControlTest do
  use ExUnit.Case, async: true
  alias Shuttle.{RemoteControl, Test.Env}

  defp only(%{hosts: []}), do: :none
  defp only(%{hosts: [host]}), do: host

  defmodule Runner do
    @behaviour Shuttle.Runner
    def cmd(command, args, _opts) do
      Agent.get_and_update(Env.server!(__MODULE__), fn state ->
        {reply, state} =
          case Map.fetch(Map.get(state, :overrides, %{}), {command, List.first(args)}) do
            {:ok, reply} -> {reply, state}
            :error -> respond(command, args, state)
          end

        {reply, %{state | calls: state.calls ++ [{command, args}]}}
      end)
    end

    defp respond("tmux", ["has-session" | _], s) do
      reply =
        case s.pane do
          :gone -> {"can't find session", 1}
          :unknown -> {"permission denied", 1}
          _ -> {"", 0}
        end

      {reply, s}
    end

    defp respond("ps", _, s), do: {{"", 0}, s}
    defp respond("tmux", ["display-message" | _], s), do: {{s.pane, 0}, s}

    defp respond("tmux", ["capture-pane" | _], s),
      do: {{Enum.map_join(1..25, "\n", &"line #{&1}") <> "\n\n", 0}, s}

    defp respond("tmux", ["kill-session" | _], s), do: {{"", 0}, %{s | pane: :gone}}

    defp respond("tmux", ["new-session" | _] = args, s) do
      index = Enum.find_index(args, &(&1 == "@shuttle_rc_script_sha"))
      digest = Enum.at(args, index + 1)
      {{"", 0}, %{s | pane: "#{digest}|0||123|#{s.now}|"}}
    end

    defp respond(_, _, s), do: {{"", 0}, s}
  end

  setup do
    Env.put_app_env(:os_type, {:unix, :linux})

    pid =
      start_supervised!(
        {Agent,
         fn ->
           %{pane: :gone, calls: [], now: 1_000, config: {:ok, [%{dir: "/tmp", args: []}]}}
         end}
      )

    Env.put_server(Runner, pid)

    rc =
      Env.start_scoped!(
        {RemoteControl,
         name: nil,
         runner: Runner,
         interval_ms: :infinity,
         clock: fn -> Agent.get(pid, & &1.now) end,
         config: fn -> Agent.get(pid, & &1.config) end}
      )

    # Synchronizes with the initial handle_continue.
    only(RemoteControl.status(rc))
    %{rc: rc, runner: pid}
  end

  defp change(pid, fields), do: Agent.update(pid, &Map.merge(&1, Map.new(fields)))
  defp calls(pid), do: Agent.get(pid, & &1.calls)

  defp starts(pid),
    do: Enum.count(calls(pid), fn {_, args} -> List.first(args) == "new-session" end)

  defp dead(pid, created, ended) do
    Agent.update(pid, fn s ->
      digest = s.pane |> String.split("|") |> hd()
      %{s | pane: "#{digest}|1|7|123|#{created}|#{ended}"}
    end)
  end

  test "gone spawns once; alive with the same digest is adopted without spawning", %{
    rc: rc,
    runner: runner
  } do
    assert starts(runner) == 1

    assert %{state: :running, pid: 123, started_at: started, args: [], dir: "/tmp"} =
             only(RemoteControl.reconcile(rc))

    assert DateTime.to_unix(started) == 1_000
    assert %{state: :running} = only(RemoteControl.reconcile(rc))
    assert starts(runner) == 1

    assert [{"tmux", ["new-session" | args]}] =
             Enum.filter(calls(runner), fn {_, args} -> List.first(args) == "new-session" end)

    assert Enum.find_index(args, &(&1 == "remain-on-exit")) <
             Enum.find_index(args, &(&1 == "respawn-pane"))
  end

  test "dead pane records status and last 20 nonempty lines before retry", %{
    rc: rc,
    runner: runner
  } do
    dead(runner, 1_000, 1_001)
    change(runner, now: 1_030)

    assert %{
             state: :waiting,
             last_exit: %{status: 7, at: at, screen: screen},
             next_attempt_at: due
           } = only(RemoteControl.reconcile(rc))

    assert DateTime.to_unix(at) == 1_001
    assert DateTime.to_unix(due) == 1_032
    assert screen == Enum.map(6..25, &"line #{&1}")
    assert %{state: :waiting, next_attempt_at: ^due} = only(RemoteControl.reconcile(rc))
    assert starts(runner) == 1
    change(runner, now: 1_032)
    assert %{state: :starting} = only(RemoteControl.reconcile(rc))
    assert starts(runner) == 2
  end

  test "adopting a dead pane uses death time, not the late poll, for backoff", %{
    rc: rc,
    runner: runner
  } do
    # No live observation in this daemon. Polling late must still see a short failure.
    dead(runner, 100, 101)
    change(runner, now: 1_100)
    %{next_attempt_at: due} = only(RemoteControl.reconcile(rc))
    assert DateTime.to_unix(due) == 1_102
  end

  # Negative control: replace the computed retry delay with a constant 2.
  test "backoff doubles to the cap and resets after an actual 60 second lifetime", %{
    rc: rc,
    runner: runner
  } do
    Enum.reduce([2, 4, 8, 16, 32, 64, 128, 256, 300, 300], 1_000, fn delay, now ->
      dead(runner, now, now + 1)
      change(runner, now: now + 1)
      %{next_attempt_at: due} = only(RemoteControl.reconcile(rc))
      assert DateTime.to_unix(due) == now + 1 + delay
      change(runner, now: DateTime.to_unix(due))
      assert %{state: :starting} = only(RemoteControl.reconcile(rc))
      DateTime.to_unix(due)
    end)

    now = Agent.get(runner, & &1.now)
    dead(runner, now, now + 60)
    change(runner, now: now + 60)
    %{next_attempt_at: due} = only(RemoteControl.reconcile(rc))
    assert DateTime.to_unix(due) == now + 62
  end

  test "changed script restarts; removing config stops and disables", %{rc: rc, runner: runner} do
    change(runner, config: {:ok, [%{dir: "/var/tmp", args: ["--verbose"]}]})

    assert %{state: :starting, dir: "/var/tmp", args: ["--verbose"]} =
             only(RemoteControl.reconcile(rc))

    assert starts(runner) == 2
    change(runner, config: nil)
    assert :none = only(RemoteControl.reconcile(rc))
    assert :none = only(RemoteControl.reconcile(rc))
    assert starts(runner) == 2
    assert Enum.count(calls(runner), fn {_, args} -> List.first(args) == "kill-session" end) == 2
  end

  test "uncertain or malformed tmux observations never spawn or kill", %{rc: rc, runner: runner} do
    for pane <- [:unknown, "broken", "hash|1|1|123|1000|"] do
      change(runner, pane: pane)
      assert %{state: :error} = only(RemoteControl.reconcile(rc))
      assert starts(runner) == 1
    end

    change(runner, config: nil)
    assert %{state: :error} = only(RemoteControl.reconcile(rc))
    refute Enum.any?(calls(runner), fn {_, args} -> List.first(args) == "kill-session" end)
  end

  test "capture, metadata and stop failures hold instead of replacing a host", %{
    rc: rc,
    runner: runner
  } do
    dead(runner, 1_000, 1_001)

    for {command, reply} <- [
          {"capture-pane", {"unavailable", :timeout}},
          {"display-message", {"unavailable", 1}}
        ] do
      change(runner, overrides: %{{"tmux", command} => reply})
      assert %{state: :error} = only(RemoteControl.reconcile(rc))
      assert starts(runner) == 1
    end

    change(runner,
      overrides: %{{"tmux", "kill-session"} => {"unavailable", :timeout}},
      config: {:ok, [%{dir: "/tmp", args: ["--verbose"]}]}
    )

    assert %{state: :error} = only(RemoteControl.reconcile(rc))
    assert starts(runner) == 1
  end

  test "an uncertain server preflight cannot authorize a spawn", %{rc: rc, runner: runner} do
    only(RemoteControl.reconcile(rc))
    change(runner, pane: :gone, now: 1_001)
    assert %{state: :waiting} = only(RemoteControl.reconcile(rc))
    change(runner, now: 1_003, overrides: %{{"tmux", "ls"} => {"timeout", :timeout}})
    assert %{state: :error, message: message} = only(RemoteControl.reconcile(rc))
    assert message =~ "server is uncertain"
    assert starts(runner) == 1
  end

  test "launch errors grow backoff rather than retrying an expired deadline", %{
    rc: rc,
    runner: runner
  } do
    only(RemoteControl.reconcile(rc))
    change(runner, pane: :gone, now: 1_001)
    assert %{state: :waiting} = only(RemoteControl.reconcile(rc))
    change(runner, now: 1_003, overrides: %{{"tmux", "new-session"} => {"timeout", :timeout}})
    assert %{state: :error, next_attempt_at: at} = only(RemoteControl.reconcile(rc))
    assert DateTime.to_unix(at) == 1_007
    change(runner, now: 1_007)
    assert %{state: :error, next_attempt_at: at} = only(RemoteControl.reconcile(rc))
    assert DateTime.to_unix(at) == 1_015
    change(runner, pane: :unknown, now: 1_015)
    assert %{state: :error} = only(RemoteControl.reconcile(rc))
    assert starts(runner) == 3
  end

  test "a disappeared observed host backs off rather than spawning immediately", %{
    rc: rc,
    runner: runner
  } do
    only(RemoteControl.reconcile(rc))
    change(runner, pane: :gone, now: 1_002)
    assert %{state: :waiting, last_exit: %{status: nil}} = only(RemoteControl.reconcile(rc))
    assert starts(runner) == 1
  end
end

defmodule Shuttle.RemoteControlRexTest do
  use ExUnit.Case, async: true
  alias Shuttle.{RemoteControl, Test.Env, Test.FakeRex}

  defp only(%{hosts: []}), do: :none
  defp only(%{hosts: [host]}), do: host
  @moduletag :tmp_dir

  setup %{tmp_dir: dir} do
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_app_env(:fake_rex, start_supervised!({FakeRex, []}))
    config = start_supervised!({Agent, fn -> %{dir: dir, args: []} end})

    rc =
      Env.start_scoped!(
        {RemoteControl,
         name: nil,
         runner: FakeRex,
         terminal: Shuttle.Terminal.Rex,
         interval_ms: :infinity,
         config: fn ->
           case Agent.get(config, & &1) do
             nil -> nil
             value -> {:ok, [value]}
           end
         end}
      )

    only(RemoteControl.status(rc))
    %{rc: rc, config: config, dir: dir}
  end

  test "Rex launch is adopted and config removal stops it without tmux", %{rc: rc, config: config} do
    assert %{state: :running, restarts: 1} = only(RemoteControl.reconcile(rc))
    assert FakeRex.state().creates == 1
    assert %{state: :running} = only(RemoteControl.reconcile(rc))
    assert FakeRex.state().creates == 1
    Agent.update(config, fn _ -> nil end)
    assert :none = only(RemoteControl.reconcile(rc))
    assert FakeRex.state().sessions == %{}

    refute Enum.any?(FakeRex.calls(), fn {bin, args, _} ->
             bin == "tmux" and hd(args) in ["new-session", "start-server"]
           end)
  end

  test "a server restart records a failure instead of adopting a restored shell", %{rc: rc} do
    assert %{state: :running} = only(RemoteControl.reconcile(rc))
    identity = FakeRex.fixture("whoami") |> Map.put("instance_id", "replacement")
    FakeRex.reply("whoami", {Jason.encode!(identity), 0})

    assert %{state: :waiting, last_exit: %{status: nil}, next_attempt_at: %DateTime{}} =
             only(RemoteControl.reconcile(rc))

    assert FakeRex.state().creates == 1
  end
end

defmodule Shuttle.RemoteControlMigrationTest do
  use ExUnit.Case, async: true
  alias Shuttle.{RemoteControl, Test.Env, Test.FakeRex}

  defp only(%{hosts: []}), do: :none
  defp only(%{hosts: [host]}), do: host
  @moduletag :tmp_dir

  defmodule Runner do
    def cmd("tmux", args, _opts) do
      Agent.get_and_update(Env.server!(__MODULE__), fn s ->
        case args do
          ["list-sessions" | _] ->
            {{if(s.live, do: "shuttle-remote-control\n", else: ""), 0}, s}

          ["has-session", "-t", "=shuttle-remote-control"] ->
            {if(s.live, do: {"", 0}, else: {"can't find session", 1}), s}

          ["has-session", "-t", "=shuttle-remote-control-" <> _] ->
            {{"can't find session", 1}, s}

          ["kill-session", "-t", "=shuttle-remote-control"] ->
            {{"", 0}, %{s | live: false, stops: s.stops + 1}}
        end
      end)
    end

    def cmd(command, args, opts), do: FakeRex.cmd(command, args, opts)
  end

  test "upgrade closes only the positively observed tmux host before starting Rex", %{
    tmp_dir: dir
  } do
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_app_env(:fake_rex, start_supervised!({FakeRex, []}))
    # A real executable path lets the non-starting migration probe run.
    File.write!(Path.join(dir, "tmux"), "#!/bin/sh\nexit 1\n")
    File.chmod!(Path.join(dir, "tmux"), 0o755)
    Env.prepend_path(dir)

    legacy =
      start_supervised!(
        Supervisor.child_spec({Agent, fn -> %{live: true, stops: 0} end}, id: :legacy)
      )

    Env.put_server(Runner, legacy)

    rc =
      Env.start_scoped!(
        {RemoteControl,
         name: nil,
         runner: Runner,
         terminal: Shuttle.Terminal.Rex,
         interval_ms: :infinity,
         config: fn -> {:ok, [%{dir: dir, args: []}]} end}
      )

    assert %{state: :starting} = only(RemoteControl.status(rc))
    assert %{live: false, stops: 1} = Agent.get(legacy, & &1)
    assert %{state: :running} = only(RemoteControl.reconcile(rc))
    assert FakeRex.state().creates == 1
    assert %{live: false, stops: 1} = Agent.get(legacy, & &1)
  end
end

defmodule Shuttle.RemoteControlFoldersTest do
  use ExUnit.Case, async: true
  alias Shuttle.{RemoteControl, Test.Env}

  # A tmux server holding several named sessions, each one live pane.
  defmodule Runner do
    @behaviour Shuttle.Runner
    def cmd("tmux", args, _opts) do
      Agent.get_and_update(Env.server!(__MODULE__), fn s ->
        {reply, sessions} = respond(args, s.sessions)
        {reply, %{s | sessions: sessions, calls: s.calls ++ [args]}}
      end)
    end

    def cmd(_command, _args, _opts), do: {"", 0}

    defp respond(["list-sessions" | _], sessions),
      do: {{Enum.map_join(Map.keys(sessions), "", &(&1 <> "\n")), 0}, sessions}

    defp respond(["has-session", "-t", "=" <> name], sessions),
      do:
        {if(Map.has_key?(sessions, name), do: {"", 0}, else: {"can't find session", 1}), sessions}

    defp respond(["display-message", "-p", "-t", "=" <> target, _format], sessions),
      do: {{Map.fetch!(sessions, String.trim_trailing(target, ":")), 0}, sessions}

    defp respond(["kill-session", "-t", "=" <> name], sessions),
      do: {{"", 0}, Map.delete(sessions, name)}

    defp respond(["new-session", "-d", "-s", name | rest], sessions) do
      digest = Enum.at(rest, Enum.find_index(rest, &(&1 == "@shuttle_rc_script_sha")) + 1)
      {{"", 0}, Map.put(sessions, name, "#{digest}|0||#{map_size(sessions) + 100}|1000|")}
    end

    defp respond(_args, sessions), do: {{"", 0}, sessions}
  end

  setup do
    Env.put_app_env(:os_type, {:unix, :linux})
    loom = %{dir: "/home/me/loom", args: []}
    science = %{dir: "/project/me/science", args: ["--permission-mode", "auto"]}

    pid =
      start_supervised!(
        {Agent, fn -> %{sessions: %{}, calls: [], config: {:ok, [loom, science]}} end}
      )

    Env.put_server(Runner, pid)
    %{agent: pid, loom: loom, science: science}
  end

  defp start(agent) do
    rc =
      Env.start_scoped!(
        {RemoteControl,
         name: nil,
         runner: Runner,
         interval_ms: :infinity,
         clock: fn -> 1_000 end,
         config: fn -> Agent.get(agent, & &1.config) end}
      )

    RemoteControl.status(rc)
    rc
  end

  defp sessions(agent), do: agent |> Agent.get(& &1.sessions) |> Map.keys() |> Enum.sort()
  defp put(agent, fields), do: Agent.update(agent, &Map.merge(&1, Map.new(fields)))

  test "each folder runs its own host, listed in configuration order", %{
    agent: agent,
    loom: loom,
    science: science
  } do
    rc = start(agent)
    names = [RemoteControl.session(loom.dir), RemoteControl.session(science.dir)]
    assert sessions(agent) == Enum.sort(names)
    assert Enum.all?(names, &RemoteControl.managed?/1)

    assert %{
             hosts: [
               %{state: :running, dir: "/home/me/loom", args: []},
               %{state: :running, dir: "/project/me/science", args: ["--permission-mode", "auto"]}
             ]
           } = RemoteControl.reconcile(rc)

    put(agent, config: {:ok, [science]})
    assert %{hosts: [%{dir: "/project/me/science"}]} = RemoteControl.reconcile(rc)
    assert sessions(agent) == [RemoteControl.session(science.dir)]
  end

  test "a fresh daemon stops hosts no folder asks for, and leaves other sessions alone", %{
    agent: agent,
    science: science
  } do
    worker = "remote-control-on-every-host-01M8SDKA0W2SVRW0R7EVTJVMY9-shuttle"
    removed = RemoteControl.session("/home/me/old")

    put(agent,
      config: {:ok, [science]},
      sessions: %{
        "shuttle-remote-control" => "legacy|0||90|900|",
        removed => "old|0||91|900|",
        worker => "x|0||92|900|"
      }
    )

    rc = start(agent)
    assert sessions(agent) == Enum.sort([worker, RemoteControl.session(science.dir)])

    # Stops land before the start, so a host never overlaps its predecessor.
    calls = Agent.get(agent, & &1.calls)
    started = Enum.find_index(calls, &(hd(&1) == "new-session"))

    assert Enum.find_index(calls, &(&1 == ["kill-session", "-t", "=shuttle-remote-control"])) <
             started

    assert Enum.find_index(calls, &(&1 == ["kill-session", "-t", "=" <> removed])) < started

    assert %{hosts: [%{state: :running, dir: "/project/me/science"}]} =
             RemoteControl.reconcile(rc)

    refute RemoteControl.managed?(worker)
  end
end
