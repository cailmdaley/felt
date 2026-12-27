defmodule Shuttle.TerminalTest do
  use ExUnit.Case, async: true

  import Shuttle.Test.PollerCase, only: [assert_eventually: 1]

  alias Shuttle.Terminal
  alias Shuttle.Terminal.Tmux
  alias Shuttle.Test.Env

  # Terminal commands and process scans run synchronously in the caller.
  defmodule StubRunner do
    def cmd("tmux", args, _opts) do
      send(self(), {:tmux_args, args})

      case args do
        ["new-session" | _] -> Process.get(:launch_result, {"", 0})
        ["ls" | _] -> Process.get(:list_result, {"", 0})
        _ -> Process.get(:tmux_result, {"", 0})
      end
    end

    def cmd("ps", args, _opts) do
      send(self(), {:ps_args, args})
      Process.get(:ps_result, {"", 0})
    end

    # A signal ends the worker: later scans find no process.
    def cmd("kill", args, _opts) do
      send(self(), {:kill_args, args})
      Process.put(:ps_result, {"", 0})
      {"", 0}
    end
  end

  defmodule MixedRunner do
    def cmd("tmux", ["kill-session" | _] = args, opts) do
      result = StubRunner.cmd("tmux", args, opts)
      Process.put(:tmux_result, {"no server running", 1})
      result
    end

    def cmd("tmux", args, opts), do: StubRunner.cmd("tmux", args, opts)
    def cmd("ps", args, opts), do: StubRunner.cmd("ps", args, opts)
    def cmd("kill", args, opts), do: StubRunner.cmd("kill", args, opts)
    def cmd(bin, args, opts), do: Shuttle.Test.FakeRex.cmd(bin, args, opts)
  end

  defmodule ConcurrentRunner do
    def cmd("ps", _args, _opts) do
      if owner = Shuttle.Env.app(:conversation_scan_owner) do
        count = Process.get(:conversation_scans, 0) + 1
        Process.put(:conversation_scans, count)

        if count == 2 do
          send(owner, {:conversation_checked, self()})

          receive do
            :continue_scan -> :ok
          end
        end
      end

      Shuttle.Env.app(:terminal_test_ps, {"", 0})
    end

    def cmd("tmux", ["has-session", "-t", "=" <> name], _opts) do
      {state, _owner} = Shuttle.Env.app(:terminal_test_state)
      if Agent.get(state, &MapSet.member?(&1, name)), do: {"", 0}, else: {"can't find session", 1}
    end

    def cmd("tmux", ["new-session", "-d", "-s", name | rest], _opts) do
      {state, owner} = Shuttle.Env.app(:terminal_test_state)
      send(owner, {:launching, self(), name, List.last(rest)})

      if Shuttle.Env.app(:terminal_pause_name) in [nil, name] do
        receive do
          :finish_launch -> :ok
        end
      end

      Agent.update(state, &MapSet.put(&1, name))
      {"", 0}
    end
  end

  defmodule IsolatedTmuxRunner do
    def cmd("tmux", args, opts) do
      Shuttle.Runner.Default.cmd(
        "tmux",
        ["-S", Shuttle.Env.app(:terminal_test_socket), "-f", "/dev/null" | args],
        opts
      )
    end

    def cmd(command, args, opts), do: Shuttle.Runner.Default.cmd(command, args, opts)
  end

  defmodule ClaimedTmuxRunner do
    def cmd("tmux", args, opts) do
      if Shuttle.Env.app(:claim_hidden, false) do
        {"no server running", 1}
      else
        IsolatedTmuxRunner.cmd("tmux", args, opts)
      end
    end

    def cmd(command, args, opts), do: Shuttle.Runner.Default.cmd(command, args, opts)
  end

  defmodule SlowScanTmuxRunner do
    def cmd("ps", _args, _opts), do: {"ps timed out", :timeout}

    def cmd("tmux", ["has-session" | _] = args, opts) do
      if Shuttle.Env.app(:terminal_test_probe_timeout, false),
        do: {"tmux timed out", :timeout},
        else: IsolatedTmuxRunner.cmd("tmux", args, opts)
    end

    def cmd("tmux", args, opts), do: IsolatedTmuxRunner.cmd("tmux", args, opts)
  end

  defp stub(result, ps \\ {"", 0}) do
    Process.put(:tmux_result, result)
    Process.put(:ps_result, ps)
    StubRunner
  end

  @absent {"no server running on /tmp/tmux-501/default", 1}

  @run_script_ps """
    700     1 tmux new-session -d -s shuttle-anchor
    812   700 bash -l /tmp/shuttle-run-leaf-01ABC-shuttle.42.sh
    813   812 claude --resume 11111111-2222-3333-4444-555555555555
  """

  @session_statuses [
    {{"", 0}, {"", 0}, "leaf-shuttle", :alive, false},
    {{"can't find session: leaf-shuttle", 1}, {"", 0}, "leaf-shuttle", :gone, true},
    {@absent, {"", 0}, "leaf-shuttle", :gone, true},
    {{"no such session: leaf-shuttle", 1}, {"", 0}, "leaf-shuttle", :gone, true},
    {{"no current target", 1}, {"", 0}, "leaf-shuttle", :gone, true},
    {{"error connecting to /tmp/tmux-501/default (No such file or directory)", 1}, {"", 0},
     "leaf-shuttle", :gone, true},
    # An unreachable live run script holds only its exact session name.
    {@absent, {@run_script_ps, 0}, "leaf-01ABC-shuttle", :alive, true},
    {@absent, {@run_script_ps, 0}, "other-shuttle", :gone, true},
    {@absent, {@run_script_ps, 0}, "01ABC-shuttle", :gone, true},
    {@absent, {"ps: boom", 1}, "leaf-shuttle", :unknown, true},
    {@absent, {"", :timeout}, "leaf-shuttle", :unknown, true},
    {{"command not found: tmux", 127}, {"", 0}, "leaf", :unknown, true},
    {{"", 1}, {"", 0}, "leaf", :unknown, true},
    {{"fork: Resource temporarily unavailable", 1}, {"", 0}, "leaf", :unknown, true}
  ]

  test "wire uses observed holder without probing and clears it on uncertainty" do
    name = "wire-holder-#{System.unique_integer([:positive])}"
    assert Terminal.status(stub({"", 0}), name) == :alive
    assert_received {:tmux_args, _}
    assert %{terminal: "tmux"} = Shuttle.WorkerBackend.wire(name)
    refute_received {:tmux_args, _}
    assert Terminal.status(stub({"unavailable", 1}), name) == :unknown
    assert %{terminal: nil} = Shuttle.WorkerBackend.wire(name)
  end

  test "status is :alive on success, :gone only for absence with no worker, else :unknown" do
    for {tmux, ps, session, expected, scans?} = row <- @session_statuses do
      assert Terminal.status(stub(tmux, ps), session) == expected, inspect(row)

      if scans?,
        do: assert_received({:ps_args, ["-ww", "-o", "pid=,ppid=,args=", "-U", _uid]}),
        else: refute_received({:ps_args, _})

      assert Terminal.present?(stub(tmux, ps), session) == (expected != :gone), inspect(row)
      flush_ps_args()
    end
  end

  defp flush_ps_args do
    receive do
      {:ps_args, _} -> flush_ps_args()
    after
      0 -> :ok
    end
  end

  test "present? treats :alive and :unknown as present, only :gone as absent" do
    assert Terminal.present?(stub({"", 0}), "leaf")
    assert Terminal.present?(stub({"some transient error", 1}), "leaf")
    refute Terminal.present?(stub({"can't find session: leaf", 1}), "leaf")
  end

  @tag :phantom
  test "first-launch uncertainty is not presence, but positive process evidence always holds the name" do
    for {tmux, ps} <- [
          {@absent, {"ps timed out", :timeout}},
          {{"tmux timed out", :timeout}, {"", 0}},
          {{"tmux timed out", :timeout}, {"ps timed out", :timeout}}
        ] do
      refute Terminal.present?(stub(tmux, ps), "leaf-01ABC-shuttle", launch_evidence: false)
      assert Terminal.present?(stub(tmux, ps), "leaf-01ABC-shuttle", launch_evidence: true)
    end

    for tmux <- [@absent, {"tmux timed out", :timeout}] do
      assert Terminal.present?(stub(tmux, {@run_script_ps, 0}), "leaf-01ABC-shuttle",
               launch_evidence: false
             )
    end
  end

  test "uses an exact-match target (= prefix) so a prefix sibling can't false-match" do
    Terminal.status(stub({"", 0}), "leaf-shuttle")
    assert_received {:tmux_args, ["has-session", "-t", "=leaf-shuttle"]}
  end

  test "tmux probes report backend evidence without consulting the process table" do
    assert Tmux.probe(stub(@absent, {@run_script_ps, 0}), "leaf-01ABC-shuttle") == :absent
    assert Tmux.probe(stub({"", 0}), "leaf") == :present
    assert Tmux.probe(stub({"timed out", :timeout}), "leaf") == :unknown
    refute_received {:ps_args, _}
  end

  test "the tmux backend is the primary, and locate requires positive presence" do
    assert Terminal.primary() == Tmux
    assert Terminal.backends() == [Tmux]
    assert Terminal.locate(stub({"", 0}), "leaf") == Tmux
    assert Terminal.locate(stub(@absent), "leaf") == nil
    assert Terminal.locate(stub({"uncertain", 1}), "leaf") == nil
    assert Terminal.status(stub(@absent), "leaf", backends: [Tmux]) == :gone
  end

  describe "Rex primary with an observe/stop tmux secondary" do
    @describetag :tmp_dir

    setup %{tmp_dir: dir} do
      fake = start_supervised!(Shuttle.Test.FakeRex)
      Env.put_app_env(:fake_rex, fake)
      Env.put_app_env(:terminal_backend, Shuttle.Terminal.Rex)
      Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
      Env.put_env("SHUTTLE_DATA_DIR", dir)
      File.ln_s!(System.find_executable("id"), Path.join(dir, "id"))
      File.write!(Path.join(dir, "tmux"), "#!/bin/sh\nexit 1\n")
      File.chmod!(Path.join(dir, "tmux"), 0o755)
      Env.put_env("PATH", dir)
      :ok
    end

    test "a leaf rename finds the existing Rex worker by uid without changing its binding" do
      uid = Shuttle.Test.FiberUid.for("rex-leaf-rename")
      original = Shuttle.Dispatcher.session_name("tests/original", uid)
      renamed = Shuttle.Dispatcher.session_name("tests/renamed", uid)
      stub(@absent)

      on_exit(fn ->
        Path.wildcard(Path.join(System.tmp_dir!(), "shuttle-run-#{original}.*.sh"))
        |> Enum.each(&File.rm/1)
      end)

      assert :ok = Terminal.launch(MixedRunner, original, "/tmp", "sleep 300\n")
      assert {:ok, binding} = Shuttle.Terminal.Rex.locate(MixedRunner, original)
      assert Terminal.worker_name(MixedRunner, renamed) == original

      assert {:error, :already_running} =
               Shuttle.Dispatcher.check_worker(
                 %{"id" => "tests/renamed", "uid" => uid},
                 MixedRunner
               )

      state = %Shuttle.Poller.State{runner: MixedRunner}
      assert Shuttle.Poller.live_session_for_fiber(state, "tests/renamed", uid) == original
      assert {:ok, ^binding} = Shuttle.Terminal.Rex.locate(MixedRunner, original)
      assert :ok = Terminal.close(MixedRunner, original)
    end

    test "tmux is secondary only when its binary is resolvable" do
      assert Terminal.primary() == Shuttle.Terminal.Rex
      assert Terminal.backends() == [Shuttle.Terminal.Rex, Tmux]
      Env.put_env("PATH", "/no-terminal-binaries")
      assert Terminal.backends() == [Shuttle.Terminal.Rex]
    end

    test "a worker alive in tmux stays alive and stop reaches its holder" do
      stub({"", 0})
      assert Terminal.status(MixedRunner, "pre-flip") == :alive
      assert Terminal.locate(MixedRunner, "pre-flip") == Tmux
      assert %{terminal: "tmux"} = Shuttle.WorkerBackend.wire("pre-flip")
      assert {"", 0} = Shuttle.WorkerBackend.stop(MixedRunner, "pre-flip")
      assert_received {:tmux_args, ["kill-session", "-t", "=pre-flip"]}
      assert Terminal.status(MixedRunner, "pre-flip") == :gone

      refute Enum.any?(Shuttle.Test.FakeRex.calls(), fn {_, argv, _} ->
               "session.destroy" in argv
             end)
    end

    test "new workers launch only in Rex and a live tmux name cannot be duplicated" do
      name = "new-rex-#{System.unique_integer([:positive])}"

      on_exit(fn ->
        Path.wildcard(Path.join(System.tmp_dir!(), "shuttle-run-#{name}.*.sh"))
        |> Enum.each(&File.rm/1)
      end)

      stub(@absent)
      assert :ok = Terminal.launch(MixedRunner, name, "/tmp", "sleep 30\n")
      assert Terminal.locate(MixedRunner, name) == Shuttle.Terminal.Rex
      assert Terminal.status(MixedRunner, name) == :alive
      refute_received {:tmux_args, ["new-session" | _]}
      stub({"", 0})

      assert {:error, :already_running} =
               Terminal.launch(MixedRunner, "pre-flip", "/tmp", "duplicate")

      assert [_] =
               Enum.filter(Shuttle.Test.FakeRex.calls(), fn {_, argv, _} ->
                 "session.create" in argv
               end)
    end

    @tag :phantom
    test "a persisted Rex binding holds a name on uncertainty even without a fiber runtime marker" do
      name = "bound-without-marker"
      stub(@absent)
      assert :ok = Terminal.launch(MixedRunner, name, "/tmp", "sleep 30\n")

      on_exit(fn ->
        Path.wildcard(Path.join(System.tmp_dir!(), "shuttle-run-#{name}.*.sh"))
        |> Enum.each(&File.rm/1)
      end)

      Shuttle.Test.FakeRex.reply("session.list_blocks", {"request timed out", :timeout})
      stub(@absent, {"ps timed out", :timeout})
      assert Terminal.status(MixedRunner, name) == :unknown
      assert Terminal.present?(MixedRunner, name, launch_evidence: false)

      assert {:error, {:launch_reserved, _}} =
               Terminal.launch(MixedRunner, name, "/tmp", "duplicate", launch_evidence: false)
    end

    test "absence requires both backends and a successful process scan" do
      stub(@absent, {@run_script_ps, 0})
      assert Terminal.status(MixedRunner, "leaf-01ABC-shuttle") == :alive
      stub({"uncertain", :timeout})
      assert Terminal.status(MixedRunner, "leaf") == :unknown
      stub(@absent)
      assert Terminal.status(MixedRunner, "leaf") == :gone
    end
  end

  @tag :launch_record
  @tag :tmp_dir
  test "an unmirrored exited attempt is gone but still refuses dispatch", %{tmp_dir: dir} do
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_app_env(:terminal_backend, Tmux)
    name = "unmirrored-#{System.unique_integer([:positive])}"
    script = Shuttle.WorkerProcess.script_path(name)
    File.write!(script, "exit 0\n")
    facts = %{"dispatched_at" => "2026-01-01T00:00:00Z", "session_uuid" => nil}
    assert :ok = Terminal.LaunchAttempts.record(name, script, %{"dispatch" => facts})
    assert Terminal.status(stub(@absent), name) == :gone
    assert {:error, {:launch_reserved, _}} = Terminal.check_available(StubRunner, name)
    assert File.exists?(script)
    File.rm!(script)

    assert Terminal.status(stub(@absent), name) == :gone
    refute Terminal.present?(StubRunner, name)
    assert {:ok, %{"dispatch" => ^facts}} = Terminal.LaunchAttempts.get(name)

    for opts <- [[], [force: true], [force: true, resume_mode: "fresh", launch_evidence: false]] do
      assert {:error, {:launch_reserved, info}} =
               Terminal.launch(StubRunner, name, dir, "exit 0\n", opts)

      assert info["dispatch"] == facts
      assert Terminal.LaunchAttempts.message(info) =~ "may already have run and exited"
    end

    refute_received {:tmux_args, ["new-session" | _]}

    # A forced start's release waits for liveness to be known, then clears it.
    assert :ok = Terminal.release_gone_reservation(stub({"tmux timed out", :timeout}), name)
    assert {:ok, %{"dispatch" => ^facts}} = Terminal.LaunchAttempts.get(name)
    assert :ok = Terminal.release_gone_reservation(stub(@absent), name)
    assert Terminal.LaunchAttempts.get(name) == :none
    assert :ok = Terminal.launch(StubRunner, name, dir, "exit 0\n")
    assert_received {:tmux_args, ["new-session" | args]}
    on_exit(fn -> File.rm(List.last(args)) end)
  end

  @tag :launch_record
  @tag :tmp_dir
  test "script exit retires mirrored and non-dispatch attempts, and definite refusal clears intent",
       %{tmp_dir: dir} do
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_app_env(:terminal_backend, Tmux)
    facts = %{"dispatched_at" => "2026-01-01T00:00:00Z", "session_uuid" => nil}

    for metadata <- [%{}, %{"dispatch" => facts, "dispatch_mirrored" => facts["dispatched_at"]}] do
      name = "resolved-#{System.unique_integer([:positive])}"
      script = Shuttle.WorkerProcess.script_path(name)
      File.write!(script, "exit 0\n")
      assert :ok = Terminal.LaunchAttempts.record(name, script, metadata)
      File.rm!(script)
      assert :none = Terminal.LaunchAttempts.get(name)
      assert :ok = Terminal.check_available(stub(@absent), name)
    end

    name = "refused-prepared-#{System.unique_integer([:positive])}"
    Process.put(:launch_result, {"refused", 1})

    assert {:error, "tmux failed: refused"} =
             Terminal.launch(stub(@absent), name, dir, "exit 0\n", prepared_launch: facts)

    assert :none = Terminal.LaunchAttempts.get(name)
    assert :ok = Terminal.check_available(StubRunner, name)
  end

  describe "stop/2" do
    @worker_ps """
      700     1 tmux new-session -d -s elsewhere
      812   700 bash -l /tmp/shuttle-run-leaf-01ABC-shuttle.42.sh
    """

    test "a worker tmux cannot reach is signalled directly and the stop succeeds" do
      runner = stub({"can't find session: leaf-01ABC-shuttle", 1}, {@worker_ps, 0})

      assert Terminal.stop(runner, "leaf-01ABC-shuttle") == {"", 0}
      assert_received {:tmux_args, ["kill-session", "-t", "=leaf-01ABC-shuttle"]}
      assert_received {:kill_args, ["-TERM", "--", "-812", "812"]}
    end

    test "an absent session with no worker process stops without signalling" do
      assert Terminal.stop(stub(@absent), "leaf-shuttle") == {"", 0}
      refute_received {:kill_args, _}
    end

    test "a kill-session failure without an absence message is returned" do
      assert Terminal.stop(stub({"fork: Resource temporarily unavailable", 1}), "leaf") ==
               {"fork: Resource temporarily unavailable", 1}

      refute_received {:kill_args, _}
    end
  end

  describe "launch/5" do
    setup do
      Env.put_app_env(:os_type, {:unix, :linux})
      :ok
    end

    @tag :tmp_dir
    test "writes an owner-only script and launches bash -l at its tracked path", %{
      tmp_dir: data_dir
    } do
      name = "terminal-test-#{System.unique_integer([:positive])}"
      Env.put_env("SHUTTLE_HOST", "worker-host")
      Env.put_env("SHUTTLE_DATA_DIR", data_dir)
      Env.put_env("CODEX_HOME", "/operator/codex")
      assert :ok = Terminal.launch(stub(@absent), name, "/tmp", "echo worker\n")

      assert_received {:tmux_args, ["new-session", "-d", "-s", ^name | args]}

      assert Enum.any?(
               Enum.chunk_every(args, 2, 1, :discard),
               &(&1 == ["-e", "SHUTTLE_HOST=worker-host"])
             )

      assert Enum.any?(
               Enum.chunk_every(args, 2, 1, :discard),
               &(&1 == ["-e", "SHUTTLE_DATA_DIR=#{data_dir}"])
             )

      assert Enum.any?(
               Enum.chunk_every(args, 2, 1, :discard),
               &(&1 == ["-e", "CODEX_HOME=/operator/codex"])
             )

      assert ["-e", "SHUTTLE_LISTEN"] =
               Enum.find(
                 Enum.chunk_every(args, 2, 1, :discard),
                 &(&1 == ["-e", "SHUTTLE_LISTEN"])
               )

      assert ["-c", "/tmp", "bash", "-l", path] = Enum.drop_while(args, &(&1 != "-c"))

      on_exit(fn -> File.rm(path) end)
      assert ["printf " <> _, "echo worker", ""] = String.split(File.read!(path), "\n")
      assert {:ok, %{mode: mode}} = File.stat(path)
      assert Bitwise.band(mode, 0o777) == 0o700
      assert Path.basename(path) =~ "shuttle-run-#{name}."
    end

    @tag :launch_attempt
    @tag :tmp_dir
    test "a reservation write failure cannot reach the terminal backend", %{tmp_dir: dir} do
      Env.put_env("SHUTTLE_DATA_DIR", dir)
      File.write!(Path.join(dir, "terminals"), "not a directory")
      name = "unreserved-attempt-#{System.unique_integer([:positive])}"

      assert {:error, :enotdir} =
               Terminal.launch(stub(@absent), name, "/tmp", "sleep 30\n", launch_evidence: false)

      refute_received {:tmux_args, ["new-session" | _]}
      assert Path.wildcard(Path.join(System.tmp_dir!(), "shuttle-run-#{name}.*.sh")) == []
    end

    # A name with a slash puts the script in a directory that does not exist.
    test "a run script that cannot be written is a launch error, not a crash" do
      name = "missing-dir-#{System.unique_integer([:positive])}/worker"

      assert {:error, "cannot write the run script: " <> _} =
               Terminal.launch(stub(@absent), name, "/tmp", "sleep 30\n")

      refute_received {:tmux_args, ["new-session" | _]}
    end

    @tag :launch_attempt
    test "a successful launch remains evidence without a binding or runtime marker" do
      name = "successful-attempt-#{System.unique_integer([:positive])}"

      assert :ok =
               Terminal.launch(stub(@absent), name, "/tmp", "sleep 30\n", launch_evidence: false)

      assert_received {:tmux_args, ["new-session", "-d", "-s", ^name | args]}
      path = List.last(args)
      on_exit(fn -> File.rm(path) end)

      assert {:error, {:launch_reserved, _}} =
               Terminal.launch(
                 stub({"timed out", :timeout}, {"ps timed out", :timeout}),
                 name,
                 "/tmp",
                 "duplicate",
                 launch_evidence: false
               )

      refute_received {:tmux_args, ["new-session" | _]}
    end

    @tag :launch_attempt
    test "a confirmed failed launch leaves a never-launched name free even when ps later times out" do
      name = "confirmed-failure-#{System.unique_integer([:positive])}"
      Process.put(:launch_result, {"launch refused", 1})

      assert {:error, "tmux failed: launch refused"} =
               Terminal.launch(stub(@absent), name, "/tmp", "sleep 30\n", launch_evidence: false)

      assert_received {:tmux_args, ["new-session", "-d", "-s", ^name | args]}
      refute File.exists?(List.last(args))
      Process.put(:launch_result, {"", 0})

      assert :ok =
               Terminal.launch(
                 stub(@absent, {"ps timed out", :timeout}),
                 name,
                 "/tmp",
                 "sleep 30\n",
                 launch_evidence: false
               )

      assert_received {:tmux_args, ["new-session", "-d", "-s", ^name | retried]}
      on_exit(fn -> File.rm(List.last(retried)) end)
    end

    @tag :launch_attempt
    test "confirmed absence releases an ambiguous tmux launch and its retained script" do
      name = "ambiguous-attempt-#{System.unique_integer([:positive])}"
      Process.put(:launch_result, {"new-session timed out", :timeout})

      assert {:error, {:unknown, _}} =
               Terminal.launch(stub(@absent), name, "/tmp", "sleep 30\n", launch_evidence: false)

      assert_received {:tmux_args, ["new-session", "-d", "-s", ^name | args]}
      path = List.last(args)
      assert File.exists?(path)

      assert {:error, {:launch_reserved, _}} =
               Terminal.launch(
                 stub(@absent, {"ps timed out", :timeout}),
                 name,
                 "/tmp",
                 "duplicate",
                 launch_evidence: false
               )

      refute_received {:tmux_args, ["new-session" | _]}
      Process.put(:launch_result, {"", 0})

      assert :ok =
               Terminal.launch(stub(@absent), name, "/tmp", "sleep 30\n", launch_evidence: false)

      assert_received {:tmux_args, ["new-session", "-d", "-s", ^name | retried]}
      refute File.exists?(path)
      on_exit(fn -> File.rm(List.last(retried)) end)
    end

    test "a failed launch removes its script" do
      Process.put(:launch_result, {"fork failed", 1})
      name = "terminal-failure-#{System.unique_integer([:positive])}"

      assert {:error, "tmux failed: fork failed"} =
               Terminal.launch(stub(@absent), name, "/tmp", "echo worker\n")

      assert_received {:tmux_args, ["new-session", "-d", "-s", ^name | rest]}
      refute File.exists?(List.last(rest))
    end

    test "two launches of one name serialize through the successful creation" do
      state = start_supervised!({Agent, fn -> MapSet.new() end})
      Env.put_app_env(:terminal_test_state, {state, self()})
      name = "terminal-race-#{System.unique_integer([:positive])}"
      first = Task.async(fn -> Terminal.launch(ConcurrentRunner, name, "/tmp", "echo worker") end)
      assert_receive {:launching, pid, ^name, path}
      on_exit(fn -> File.rm(path) end)

      second =
        Task.async(fn -> Terminal.launch(ConcurrentRunner, name, "/tmp", "echo duplicate") end)

      refute_receive {:launching, _, ^name, _}, 100
      send(pid, :finish_launch)
      assert Task.await(first, 30_000) == :ok
      assert Task.await(second, 30_000) == {:error, :already_running}
      assert ["printf " <> _, "echo worker"] = String.split(File.read!(path), "\n")
    end

    test "different names do not share a launch lock" do
      state = start_supervised!({Agent, fn -> MapSet.new() end})
      Env.put_app_env(:terminal_test_state, {state, self()})
      names = for n <- 1..2, do: "terminal-parallel-#{n}-#{System.unique_integer([:positive])}"

      tasks =
        for name <- names,
            do: Task.async(fn -> Terminal.launch(ConcurrentRunner, name, "/tmp", "true") end)

      assert_receive {:launching, first, name1, path1}
      assert_receive {:launching, second, name2, path2}
      on_exit(fn -> Enum.each([path1, path2], &File.rm/1) end)
      assert Enum.sort([name1, name2]) == Enum.sort(names)
      send(first, :finish_launch)
      send(second, :finish_launch)
      assert Enum.map(tasks, &Task.await(&1, 30_000)) == [:ok, :ok]
    end

    test "alive and unknown names refuse launch before writing a script" do
      for result <- [{"", 0}, {"fork failed", 1}] do
        assert {:error, :already_running} =
                 Terminal.launch(stub(result), "held", "/tmp", "echo duplicate")
      end

      refute_received {:tmux_args, ["new-session" | _]}
    end
  end

  @tag :tmp_dir
  test "worker and History terminal names atomically acquire one conversation", %{tmp_dir: dir} do
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    state = start_supervised!({Agent, fn -> MapSet.new() end})
    Env.put_app_env(:terminal_test_state, {state, self()})
    Env.put_app_env(:terminal_pause_name, "worker-race-shuttle")
    uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    Env.put_app_env(:conversation_scan_owner, self())
    owner = self()

    first =
      Task.async(fn ->
        Terminal.launch(ConcurrentRunner, "worker-race-shuttle", dir, "true",
          preflighted: true,
          conversation_uuid: uuid
        )
      end)

    assert_receive {:conversation_checked, first_pid}

    second =
      Task.async(fn ->
        send(owner, {:second_started, self()})

        Terminal.launch(ConcurrentRunner, "resume-" <> uuid, dir, "true",
          preflighted: true,
          conversation_uuid: uuid
        )
      end)

    assert_receive {:second_started, second_pid}
    refute_receive {:conversation_checked, ^second_pid}, 200
    send(first_pid, :continue_scan)
    assert_receive {:launching, pid, "worker-race-shuttle", _}
    send(pid, :finish_launch)
    assert :ok = Task.await(first, 30_000)
    assert_receive {:conversation_checked, ^second_pid}
    send(second_pid, :continue_scan)
    assert {:error, {:transcript_held, _}} = Task.await(second, 30_000)
    refute_receive {:launching, _, "resume-" <> _, _}

    Agent.update(state, fn _ -> MapSet.new() end)
    Env.put_app_env(:conversation_scan_owner, nil)

    assert :ok =
             Terminal.launch(ConcurrentRunner, "resume-" <> uuid, dir, "true",
               preflighted: true,
               conversation_uuid: uuid
             )
  end

  @tag :tmp_dir
  test "conversation scans ignore atomic temporaries and diagnose unrelated corrupt records", %{
    tmp_dir: dir
  } do
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    attempts = Path.join([dir, "terminals", "launch-attempts"])
    File.mkdir_p!(attempts)
    File.write!(Path.join(attempts, "abc.123.tmp"), "")
    assert {:ok, []} = Shuttle.Terminal.LaunchAttempts.for_conversation("other")
    File.write!(Path.join(attempts, "corrupt"), "not json")

    assert ExUnit.CaptureLog.capture_log(fn ->
             assert {:ok, []} = Shuttle.Terminal.LaunchAttempts.for_conversation("other")
           end) =~ "corrupt"

    File.write!(Path.join(attempts, "known"), Jason.encode!(%{"conversation_uuid" => "held"}))
    assert {:ok, []} = Shuttle.Terminal.LaunchAttempts.for_conversation("other")
    assert {:error, :unknown} = Shuttle.Terminal.LaunchAttempts.for_conversation("held")
  end

  @tag :tmp_dir
  test "an exited script releases its conversation even if its terminal name is reused", %{
    tmp_dir: dir
  } do
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    state = start_supervised!({Agent, fn -> MapSet.new() end})
    Env.put_app_env(:terminal_test_state, {state, self()})
    Env.put_app_env(:terminal_pause_name, "no-paused-launch")
    uuid = "released-conversation"

    assert :ok =
             Terminal.launch(ConcurrentRunner, "reused-worker", dir, "true",
               preflighted: true,
               conversation_uuid: uuid
             )

    assert {:ok, %{"script" => path}} = Shuttle.Terminal.LaunchAttempts.get("reused-worker")
    File.rm!(path)

    assert :ok =
             Terminal.launch(ConcurrentRunner, "resume-released", dir, "true",
               preflighted: true,
               conversation_uuid: uuid
             )
  end

  @tag :tmp_dir
  test "a successor script cannot retain its predecessor's conversation reservation", %{
    tmp_dir: dir
  } do
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    state = start_supervised!({Agent, fn -> MapSet.new() end})
    Env.put_app_env(:terminal_test_state, {state, self()})
    Env.put_app_env(:terminal_pause_name, "no-paused-launch")
    uuid = "successor-free-conversation"

    assert :ok =
             Terminal.launch(ConcurrentRunner, "successor-worker", dir, "true",
               preflighted: true,
               conversation_uuid: uuid
             )

    Env.put_app_env(
      :terminal_test_ps,
      {"812 1 bash -l /tmp/shuttle-run-successor-worker.999.sh\n", 0}
    )

    assert :ok =
             Terminal.launch(ConcurrentRunner, "resume-successor", dir, "true",
               preflighted: true,
               conversation_uuid: uuid
             )
  end

  test "a failed process scan leaves the terminals' positive names as a partial listing" do
    Process.put(:list_result, {"no server running", 1})
    stub(@absent)
    assert Terminal.list_workers(StubRunner) == {:ok, []}
    Process.put(:ps_result, {"ps failed", 1})
    assert Terminal.list_workers(StubRunner) == {:partial, []}
    Process.put(:list_result, {"leaf-01KTHDNZS287ZSSG8X8V59XKWB-shuttle\nother\n", 0})

    assert Terminal.list_workers(StubRunner) ==
             {:partial, ["leaf-01KTHDNZS287ZSSG8X8V59XKWB-shuttle"]}

    hidden = "hidden-01KTHDNZS287ZSSG8X8V59XKWC-shuttle"
    Process.put(:ps_result, {String.replace(@run_script_ps, "leaf-01ABC-shuttle", hidden), 0})

    assert Terminal.list_workers(StubRunner) ==
             {:ok, ["leaf-01KTHDNZS287ZSSG8X8V59XKWB-shuttle", hidden]}

    assert Terminal.list(StubRunner, "other") == {:ok, ["other"]}
    Process.put(:list_result, {"timed out", :timeout})
    assert Terminal.list_workers(StubRunner) == {:error, :unknown}
  end

  test "rename is idempotent and treats dollar-prefixed names literally" do
    assert :ok = Terminal.rename(stub({"", 0}), "leaf", "leaf")
    refute_received {:tmux_args, ["rename-session" | _]}
    assert :ok = Tmux.rename(StubRunner, "old", "new")
    assert_received {:tmux_args, ["rename-session", "-t", "=old", "new"]}
    Process.put(:list_result, {"$12\tvictim\n$13\t$12\n", 0})
    assert :ok = Tmux.rename(StubRunner, "$12", "new")
    assert_received {:tmux_args, ["rename-session", "-t", "$13", "new"]}
  end

  test "a missing or unobservable dollar-prefixed name never falls back to an ID" do
    for result <- [{"$12\tvictim\n", 0}, {"timed out", :timeout}, {"no server running", 1}] do
      Process.put(:list_result, result)
      assert {:error, :rename_failed} = Tmux.rename(StubRunner, "$12", "new")
      refute_received {:tmux_args, ["rename-session" | _]}
    end
  end

  test "migration rename explicitly addresses an immutable tmux session ID" do
    assert :ok = Tmux.rename_session_id(StubRunner, "$12", "new")
    assert_received {:tmux_args, ["rename-session", "-t", "$12", "new"]}
  end

  @tag skip: is_nil(System.find_executable("tmux"))
  test "claim rename preserves an unrelated session whose ID equals the claimant's name" do
    socket = Path.join(System.tmp_dir!(), "terminal-#{System.unique_integer([:positive])}.sock")
    Env.put_app_env(:terminal_test_socket, socket)

    on_exit(fn ->
      System.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true)
    end)

    assert {"$0\n", 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", "victim", "-P", "-F", "\#{session_id}", "sleep 300"],
               stderr_to_stdout: true
             )

    assert {"$1\n", 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", "$0", "-P", "-F", "\#{session_id}", "sleep 300"],
               stderr_to_stdout: true
             )

    assert :ok = Terminal.rename(IsolatedTmuxRunner, "$0", "claimed-worker")

    assert {names, 0} =
             IsolatedTmuxRunner.cmd("tmux", ["ls", "-F", "\#{session_id} \#{session_name}"], [])

    assert Enum.sort(String.split(names, "\n", trim: true)) == ["$0 victim", "$1 claimed-worker"]

    assert :ok = Tmux.rename_session_id(IsolatedTmuxRunner, "$1", "migrated-worker")

    assert {names, 0} =
             IsolatedTmuxRunner.cmd("tmux", ["ls", "-F", "\#{session_id} \#{session_name}"], [])

    assert Enum.sort(String.split(names, "\n", trim: true)) == ["$0 victim", "$1 migrated-worker"]
  end

  @tag skip: is_nil(System.find_executable("tmux"))
  test "close and probe treat dollar-prefixed tmux names literally" do
    socket = Path.join(System.tmp_dir!(), "literal-#{System.unique_integer([:positive])}.sock")
    Env.put_app_env(:terminal_test_socket, socket)
    on_exit(fn -> System.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true) end)

    assert {"$0\n", 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", "victim", "-P", "-F", "\#{session_id}", "sleep 300"],
               []
             )

    assert {"$1\n", 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", "$0", "-P", "-F", "\#{session_id}", "sleep 300"],
               []
             )

    assert :absent = Tmux.probe(IsolatedTmuxRunner, "$1")
    assert :ok = Tmux.close(IsolatedTmuxRunner, "$0")
    assert :present = Tmux.probe(IsolatedTmuxRunner, "victim")
    assert :absent = Tmux.close(IsolatedTmuxRunner, "$0")
  end

  @tag :tmp_dir
  @tag skip: is_nil(System.find_executable("tmux"))
  test "stop kills a real worker whose tmux socket was deleted", %{tmp_dir: dir} do
    socket = Path.join(System.tmp_dir!(), "lost-#{System.unique_integer([:positive])}.sock")
    Env.put_app_env(:terminal_test_socket, socket)
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_app_env(:worker_stop_ladder, [{nil, 0}, {"TERM", 2_000}, {"KILL", 2_000}])
    name = Shuttle.Test.FiberUid.name("lost-socket") <> "-shuttle"
    script = Shuttle.WorkerProcess.script_path(name)
    File.write!(script, "sleep 300\n")
    on_exit(fn -> File.rm(script) end)

    assert {output, 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", name, "-P", "-F", "\#{pid}", "bash", "-l", script],
               []
             )

    server = String.trim(output)
    # Cleanup uses the private server's PID because its socket is deliberately gone.
    on_exit(fn -> System.cmd("kill", ["-TERM", server], stderr_to_stdout: true) end)
    worker = await_script_process(name, System.monotonic_time(:millisecond) + 30_000)
    assert worker.ppid == String.to_integer(server)
    File.rm!(socket)

    assert :absent = Tmux.probe(ClaimedTmuxRunner, name)
    assert :alive = Terminal.status(ClaimedTmuxRunner, name)
    assert {_, 0} = System.cmd("kill", ["-0", Integer.to_string(worker.pid)])
    assert {"", 0} = Terminal.stop(ClaimedTmuxRunner, name)
    assert {:ok, procs} = Shuttle.WorkerProcess.scan(ClaimedTmuxRunner)
    refute Shuttle.WorkerProcess.session_process(procs, name)
    assert :gone = Terminal.status(ClaimedTmuxRunner, name)
  end

  defp await_script_process(name, deadline) do
    {:ok, procs} = Shuttle.WorkerProcess.scan(ClaimedTmuxRunner)

    case Shuttle.WorkerProcess.session_process(procs, name) do
      nil ->
        assert System.monotonic_time(:millisecond) < deadline, "worker script did not start"
        Process.sleep(10)
        await_script_process(name, deadline)

      proc ->
        proc
    end
  end

  @tag :tmp_dir
  @tag skip: is_nil(System.find_executable("tmux"))
  test "claimed capture on a private tmux server remains stoppable without terminal visibility",
       %{tmp_dir: dir} do
    socket = Path.join(System.tmp_dir!(), "claim-#{System.unique_integer([:positive])}.sock")
    Env.put_app_env(:terminal_test_socket, socket)
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_app_env(:worker_stop_ladder, [{nil, 0}, {"TERM", 2_000}, {"KILL", 2_000}])
    on_exit(fn -> System.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true) end)
    source = Shuttle.Test.FiberUid.name("capture-real")
    canonical = Shuttle.Test.FiberUid.session("claimed-on-tmux")

    assert :ok =
             Terminal.launch(
               ClaimedTmuxRunner,
               source,
               dir,
               "trap 'rm -f \"$0\"' EXIT\nsleep 300\n",
               preflighted: true,
               conversation_uuid: "reserved-conversation"
             )

    aliases = Shuttle.WorkerProcess.claim_aliases(ClaimedTmuxRunner, source, canonical)
    assert :ok = Shuttle.WorkerProcess.write_migration_aliases(aliases)
    assert :ok = Terminal.rename(ClaimedTmuxRunner, source, canonical)

    assert {:error, {:transcript_held, _}} =
             Terminal.launch(ClaimedTmuxRunner, "resume-reserved", dir, "true",
               preflighted: true,
               conversation_uuid: "reserved-conversation"
             )

    Env.put_app_env(:claim_hidden, true)
    assert :alive = Terminal.status(ClaimedTmuxRunner, canonical)
    assert {"", 0} = Terminal.stop(ClaimedTmuxRunner, canonical)
    assert :gone = Terminal.status(ClaimedTmuxRunner, canonical)
  end

  @tag :phantom
  @tag skip: is_nil(System.find_executable("tmux"))
  test "a real private tmux server launches an unlaunched name despite ps timeout, but never duplicates it" do
    socket =
      Path.join(System.tmp_dir!(), "first-launch-#{System.unique_integer([:positive])}.sock")

    Env.put_app_env(:terminal_test_socket, socket)
    Env.put_app_env(:os_type, {:unix, :linux})
    Env.put_app_env(:terminal_backend, Tmux)
    name = Shuttle.Test.FiberUid.name("first-launch") <> "-shuttle"

    on_exit(fn ->
      System.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true)

      Path.wildcard(Path.join(System.tmp_dir!(), "shuttle-run-#{name}.*.sh"))
      |> Enum.each(&File.rm/1)
    end)

    assert {_, 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", "sentinel", "sleep 300"],
               []
             )

    assert :unknown = Terminal.status(SlowScanTmuxRunner, name)

    assert :ok =
             Terminal.launch(SlowScanTmuxRunner, name, System.tmp_dir!(), "sleep 300\n",
               launch_evidence: false
             )

    assert :present = Tmux.probe(IsolatedTmuxRunner, name)

    assert {:error, :already_running} =
             Terminal.launch(SlowScanTmuxRunner, name, System.tmp_dir!(), "exit 1\n",
               launch_evidence: false
             )

    Env.put_app_env(:terminal_test_probe_timeout, true)

    # The worker's receipt shows it running once its script has written its pid;
    # until then only the reservation holds the name.
    assert {:error, held} =
             Terminal.launch(SlowScanTmuxRunner, name, System.tmp_dir!(), "exit 1\n",
               launch_evidence: true
             )

    assert held == :already_running or match?({:launch_reserved, _}, held)

    assert :present = Tmux.probe(IsolatedTmuxRunner, name)
    assert {listing, 0} = IsolatedTmuxRunner.cmd("tmux", ["ls", "-F", "\#{session_name}"], [])
    assert Enum.sort(String.split(listing, "\n", trim: true)) == Enum.sort(["sentinel", name])
  end

  @tag skip: is_nil(System.find_executable("tmux"))
  test "a leaf rename finds a real tmux worker by uid and cannot duplicate it" do
    socket = Path.join(System.tmp_dir!(), "rename-#{System.unique_integer([:positive])}.sock")
    Env.put_app_env(:terminal_test_socket, socket)
    on_exit(fn -> System.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true) end)
    uid = Shuttle.Test.FiberUid.for("tmux-leaf-rename")
    original = Shuttle.Dispatcher.session_name("tests/original", uid)
    renamed = Shuttle.Dispatcher.session_name("tests/renamed", uid)

    assert {_, 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", original, "sleep 300"],
               []
             )

    assert Terminal.worker_name(IsolatedTmuxRunner, renamed) == original

    assert {:error, :already_running} =
             Shuttle.Dispatcher.check_worker(
               %{"id" => "tests/renamed", "uid" => uid},
               IsolatedTmuxRunner
             )

    state = %Shuttle.Poller.State{runner: IsolatedTmuxRunner}
    assert Shuttle.Poller.live_session_for_fiber(state, "tests/renamed", uid) == original
    assert :ok = Tmux.close(IsolatedTmuxRunner, original)
    assert :gone = Terminal.status(IsolatedTmuxRunner, renamed)
  end

  @tag skip: is_nil(System.find_executable("tmux"))
  test "absent tmux targets cannot close or paste into a prefix sibling" do
    socket = Path.join(System.tmp_dir!(), "exact-#{System.unique_integer([:positive])}.sock")
    Env.put_app_env(:terminal_test_socket, socket)
    Env.put_app_env(:paste_submit_delay_ms, 0)

    on_exit(fn ->
      System.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true)
    end)

    assert {_, 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", "worker-other", "sleep 300"],
               []
             )

    assert :absent = Tmux.close(IsolatedTmuxRunner, "worker")
    assert {:error, _} = Tmux.paste(IsolatedTmuxRunner, "worker", "unrelated input", false)
    assert :present = Tmux.probe(IsolatedTmuxRunner, "worker-other")

    assert {_, 0} =
             IsolatedTmuxRunner.cmd(
               "tmux",
               ["new-session", "-d", "-s", "worker", "sleep 300"],
               []
             )

    assert :present = Tmux.probe(IsolatedTmuxRunner, "worker")
    assert :ok = Tmux.close(IsolatedTmuxRunner, "worker")
    assert :absent = Tmux.close(IsolatedTmuxRunner, "worker")
    assert :present = Tmux.probe(IsolatedTmuxRunner, "worker-other")
  end

  @tag :tmp_dir
  @tag skip: is_nil(System.find_executable("tmux"))
  test "live tmux panes accept exact-name paste and rendered resume submit", %{tmp_dir: _dir} do
    {scratch, 0} = System.cmd("mktemp", ["-d"])
    scratch = String.trim(scratch)
    on_exit(fn -> File.rm_rf!(scratch) end)
    socket = Path.join(scratch, "tmux.sock")
    Env.put_app_env(:terminal_test_socket, socket)
    Env.put_app_env(:paste_submit_delay_ms, 0)
    on_exit(fn -> System.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true) end)

    for name <- ["worker-shuttle", "$literal"] do
      assert {pane, 0} =
               IsolatedTmuxRunner.cmd(
                 "tmux",
                 ["new-session", "-d", "-s", name, "-P", "-F", "\#{pane_id}", "cat"],
                 []
               )

      assert :ok = Tmux.paste(IsolatedTmuxRunner, name, "hello exact worker", false)

      assert {output, 0} =
               IsolatedTmuxRunner.cmd("tmux", ["capture-pane", "-p", "-t", String.trim(pane)], [])

      assert output =~ "hello exact worker"
    end
  end

  # Claude Code asks for trust of the home folder at every launch, a resume
  # included, and Enter alone chooses the dialog's "No, exit".
  @tag :tmp_dir
  @tag skip: is_nil(System.find_executable("tmux"))
  test "a resumed Claude gets Enter on the resume warning and never the trust dialog",
       %{tmp_dir: dir} do
    {scratch, 0} = System.cmd("mktemp", ["-d"])
    scratch = String.trim(scratch)
    on_exit(fn -> File.rm_rf!(scratch) end)
    socket = Path.join(scratch, "tmux.sock")
    on_exit(fn -> System.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true) end)
    trust = Path.expand("../fixtures/claude/home-trust-screen.txt", __DIR__)
    asked = Path.join(dir, "asked")
    entered = Path.join(dir, "entered")

    # The dialog stands until its file is there; the warning then takes one Enter.
    screen =
      "cat '#{trust}'; until [ -e '#{asked}' ]; do sleep 0.1; done; " <>
        "if read -t 0.1 _; then echo trust > '#{entered}'; fi; " <>
        "echo '❯ Resume from summary (instant, recommended)'; read _; echo warning >> '#{entered}'; cat"

    {_, 0} =
      System.cmd("tmux", ["-S", socket, "new-session", "-d", "-s", "worker-shuttle", screen])

    snippet =
      Tmux.script("worker-shuttle").answer_resume_warning
      |> String.replace("tmux ", "tmux -S '#{socket}' ")

    answer =
      Task.async(fn ->
        System.cmd("bash", ["-c", snippet <> "wait"], stderr_to_stdout: true)
      end)

    Process.sleep(1_500)
    refute File.exists?(entered)
    File.write!(asked, "")
    assert {"", 0} = Task.await(answer, 10_000)
    assert_eventually(fn -> assert File.read(entered) == {:ok, "warning\n"} end)
  end

  test "native references do not overlap tmux names or pane IDs" do
    assert Terminal.native_ref?("session:uuid")
    assert Terminal.native_ref?("block:uuid")
    refute Terminal.native_ref?("leaf-shuttle")
    refute Terminal.native_ref?("%3")
    refute Terminal.native_ref?(nil)
  end
end
