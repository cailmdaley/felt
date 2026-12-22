defmodule Shuttle.ApplicationBootTest do
  use ExUnit.Case, async: true

  test "test startup never starts transcript indexing or store sync without scoped enable" do
    refute Process.whereis(Shuttle.TranscriptIndexer)
    refute Process.whereis(Shuttle.StoreSync)
  end

  test "endpoint precedes independent local and fleet subtrees" do
    flags = [
      :start_poller,
      :start_tailnet_dial,
      :start_event_stream,
      :start_transcript_indexer,
      :start_store_sync,
      :start_person_posts
    ]

    Enum.each(flags, &Shuttle.Test.Env.put_app_env(&1, true))
    Shuttle.Test.Env.put_app_env(:start_voice_transcript_relay, true)
    children = Shuttle.Application.child_specs()
    ids = Enum.map(children, & &1.id)
    endpoint = Enum.find_index(ids, &(&1 == ShuttleWeb.Endpoint))
    local = Enum.find_index(ids, &(&1 == Shuttle.Local))
    fleet = Enum.find_index(ids, &(&1 == Shuttle.Fleet))
    assert endpoint < local
    assert endpoint < fleet
    assert %{start: {Shuttle.Local, :start_link, [locals]}} = Enum.at(children, local)
    assert %{start: {Shuttle.Fleet, :start_link, [remotes]}} = Enum.at(children, fleet)
    assert {Shuttle.Poller, opts} = Enum.find(locals, &match?({Shuttle.Poller, _}, &1))
    assert Keyword.fetch!(opts, :own_host_id) == Shuttle.Poller.daemon_host_id()
    assert Shuttle.EventStream in locals
    assert Shuttle.TranscriptIndexer in locals
    assert Shuttle.StoreSync in locals
    assert Shuttle.PersonPosts in locals
    voice = Enum.find_index(ids, &(&1 == Shuttle.VoiceServices))
    assert voice < endpoint

    assert %{start: {Shuttle.VoiceServices, :start_link, [[Shuttle.Voice.TranscriptRelay]]}} =
             Enum.at(children, voice)

    assert Shuttle.TailnetDial in remotes
    assert Enum.find_index(ids, &(&1 == Shuttle.TaskSupervisor)) < endpoint
    assert Enum.find_index(ids, &(&1 == ShuttleWeb.PeerGateThrottle)) < endpoint
  end

  # A restarted Lock would grant keys its predecessor's holders still hold.
  # The tree's own Lock spec and options run here around a stand-in process,
  # so the probe never touches the suite's live Lock.
  test "the Lock's exit shuts the whole tree down" do
    Process.flag(:trap_exit, true)
    lock = Enum.find(Shuttle.Application.child_specs(), &(&1.id == Shuttle.Lock))
    stand_in = %{lock | start: {Agent, :start_link, [fn -> nil end]}}
    sibling = Supervisor.child_spec({Agent, fn -> nil end}, id: :sibling)
    opts = Keyword.delete(Shuttle.Application.supervisor_options(), :name)
    {:ok, tree} = Supervisor.start_link([stand_in, sibling], opts)
    [lock_pid] = for {Shuttle.Lock, pid, _, _} <- Supervisor.which_children(tree), do: pid

    Process.exit(lock_pid, :kill)

    assert_receive {:EXIT, ^tree, :shutdown}
  end

  # Catches voice children that spend the daemon's restart budget: one crash
  # loop there used to end every poll and session. Stand-ins crash and poll
  # under the tree's own voice spec and options.
  @tag :capture_log
  test "a voice child that keeps crashing stops the voice group and nothing else" do
    Process.flag(:trap_exit, true)
    Shuttle.Test.Env.put_app_env(:start_voice, true)
    spec = Enum.find(Shuttle.Application.child_specs(), &(&1.id == Shuttle.VoiceServices))
    assert %{start: {Shuttle.VoiceServices, :start_link, [children]}} = spec
    assert children == [Shuttle.Voice, Shuttle.RexFocus, Shuttle.Speaker]

    crash = Supervisor.child_spec({Task, fn -> exit(:boom) end}, restart: :permanent)
    voice = %{spec | start: {Supervisor, :start_link, [Shuttle.VoiceServices, [crash]]}}
    poller = Supervisor.child_spec({Agent, fn -> nil end}, id: :poller)
    opts = Keyword.delete(Shuttle.Application.supervisor_options(), :name)
    {:ok, tree} = Supervisor.start_link([poller, voice], opts)
    pid = child_pid(tree, :poller)

    await_stopped(tree, Shuttle.VoiceServices)
    assert child_pid(tree, :poller) == pid
    refute_received {:EXIT, ^tree, _}
  end

  defp child_pid(tree, id) do
    {^id, pid, _, _} = List.keyfind(Supervisor.which_children(tree), id, 0)
    pid
  end

  defp await_stopped(tree, id) do
    if child_pid(tree, id) != :undefined do
      Process.sleep(1)
      await_stopped(tree, id)
    end
  end

  # The three modes boot side by side, each in its own VM: the hung and
  # realistic modes each hold a stage past sixteen real seconds.
  @tag :timing
  @tag :production_boot
  # The compile and each VM are bounded by their own deadlines below; the test
  # outlasts them all.
  @tag timeout: 480_000
  test "production child list boots normal, hung and realistic at production limits" do
    # One production build per checkout, compiled incrementally, so an
    # unchanged tree costs a no-op compile.
    build = Path.expand("../../_build/production-boot", __DIR__)

    {output, status} =
      Shuttle.Runner.Default.cmd("mix", ["compile", "--warnings-as-errors"],
        env: [
          {"MIX_ENV", "prod"},
          {"MIX_BUILD_PATH", build},
          {"REBAR_BASE_DIR", Path.join(build, "rebar")}
        ],
        timeout_ms: 240_000,
        stderr_to_stdout: true
      )

    assert status == 0, output
    assert File.dir?(Path.join(build, "rebar/prod")), "Rebar compiler state must be private too"

    paths = Path.wildcard(Path.join(build, "lib/*/ebin"))
    script = Path.expand("../support/production_boot.exs", __DIR__)
    vm_args = File.read!(Path.expand("../../rel/vm.args.eex", __DIR__))
    [_, dirty_io] = Regex.run(~r/\+SDio\s+(\d+)/, vm_args)

    args =
      ["--erl", "+S 2:2 +SDcpu 2:2 +SDio #{dirty_io}"] ++
        Enum.flat_map(paths, &["-pa", &1]) ++ [script]

    # Short: the realistic mode's tmux socket under it must fit sun_path.
    roots =
      Map.new(~w(normal hung realistic), fn mode ->
        {mode, Path.join(System.tmp_dir!(), "bb-#{System.unique_integer([:positive])}")}
      end)

    on_exit(fn -> Enum.each(Map.values(roots), &remove_boot_root/1) end)

    results =
      roots
      |> Task.async_stream(
        fn {mode, root} ->
          {mode,
           Shuttle.Runner.Default.cmd("elixir", args,
             timeout_ms: 120_000,
             stderr_to_stdout: true,
             env: [
               {"BOOT_ROOT", root},
               {"BOOT_MODE", mode},
               {"BOOT_BUILD_DIR", build},
               {"HOME", root}
             ]
           )}
        end,
        timeout: :infinity
      )
      |> Map.new(fn {:ok, result} -> result end)

    for {mode, {output, status}} <- results do
      assert status == 0, "#{mode}:\n#{output}"
      assert output =~ "PRODUCTION_BOOT_OK", "#{mode}:\n#{output}"
    end

    assert elem(results["realistic"], 0) =~ "REALISTIC_SLOW_STAGE_OK"
  end

  defp remove_boot_root(root) do
    if tmux = System.find_executable("tmux") do
      for socket <- Path.wildcard(root <> "/tmux/tmux-*/default") do
        System.cmd(tmux, ["-S", socket, "kill-server"],
          env: [{"TMUX", nil}],
          stderr_to_stdout: true
        )
      end
    end

    {_, 0} = System.cmd("rm", ["-rf", "--", root])
  end
end
