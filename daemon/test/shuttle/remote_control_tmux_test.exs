defmodule Shuttle.RemoteControlTmuxTest do
  use ExUnit.Case, async: true
  alias Shuttle.{RemoteControl, Test.Env}

  defp only(%{hosts: []}), do: :none
  defp only(%{hosts: [host]}), do: host

  @moduletag :tmp_dir
  @moduletag skip: is_nil(System.find_executable("tmux"))

  defmodule Runner do
    @behaviour Shuttle.Runner
    def cmd("tmux", args, opts) do
      Shuttle.Runner.Default.cmd(
        "tmux",
        ["-S", Shuttle.Env.get("RC_TEST_SOCKET"), "-f", "/dev/null" | args],
        opts
      )
    end

    def cmd("ps", ["-ww", "-o", "pid=,ppid=,args=", "-U", _uid] = args, opts) do
      {output, status} = Shuttle.Runner.Default.cmd("ps", args, opts)
      output = IO.iodata_to_binary(output)
      receipt = Shuttle.Env.get("RC_RECEIPT")
      socket = Shuttle.Env.get("RC_TEST_SOCKET")
      test_root = Path.dirname(receipt)
      filtered = isolated_process_table(output, test_root, socket)

      {filtered, status}
    end

    def cmd(command, args, opts), do: Shuttle.Runner.Default.cmd(command, args, opts)

    def isolated_process_table(output, test_root, socket) do
      procs = Shuttle.WorkerProcess.parse(output)

      anchors =
        Enum.filter(
          procs,
          &(String.contains?(&1.args, test_root) or String.contains?(&1.args, socket))
        )

      keep_pids = descendant_pids(procs, MapSet.new(anchors, & &1.pid))

      procs
      |> Enum.filter(&MapSet.member?(keep_pids, &1.pid))
      |> Enum.map_join("\n", &"#{&1.pid} #{&1.ppid} #{&1.args}")
    end

    defp descendant_pids(procs, pids) do
      expanded =
        Enum.reduce(procs, pids, fn proc, acc ->
          if MapSet.member?(acc, proc.ppid), do: MapSet.put(acc, proc.pid), else: acc
        end)

      if MapSet.size(expanded) == MapSet.size(pids),
        do: pids,
        else: descendant_pids(procs, expanded)
    end
  end

  test "process scan isolation excludes ambient workers but keeps test descendants" do
    table = """
    10 1 tmux -S /tmp/test.sock
    11 10 bash -l /tmp/shuttle-run-shuttle-remote-control.1.sh
    20 1 bash -l /tmp/shuttle-run-shuttle-remote-control.2.sh
    """

    isolated = Runner.isolated_process_table(table, "/tmp/test", "/tmp/test.sock")
    assert isolated =~ "10 1 tmux"
    assert isolated =~ "11 10 bash"
    refute isolated =~ "20 1 bash"
  end

  # Negative controls: remove `command` from the script, or set remain-on-exit
  # off. Each loses the fake host's receipt or retained exit evidence.
  test "real tmux retains an immediate exit, adopts a live shell, and preserves literal argv", %{
    tmp_dir: dir
  } do
    home = Path.join(dir, "home")
    bin = Path.join(dir, "bin")
    File.mkdir_p!(home)
    File.mkdir_p!(bin)
    socket = Path.join(System.tmp_dir!(), "rc-#{System.unique_integer([:positive])}.sock")
    receipt = Path.join(dir, "receipt")
    fifo = Path.join(dir, "gate")
    {_, 0} = Shuttle.Env.cmd("mkfifo", [fifo])
    fake = Path.join(bin, "claude")

    File.write!(
      fake,
      "#!/bin/sh\nprintf '%s\\0' \"$@\" > \"$RC_RECEIPT\"\nif [ \"$2\" != --instant ]; then read answer < \"$RC_GATE\"; fi\necho 'fake host refusal'\nexit 7\n"
    )

    File.chmod!(fake, 0o700)
    # The login shell has an intentionally hostile function. `command` must
    # select the fake executable instead, never a wrapper or installed harness.
    File.write!(
      Path.join(home, ".bash_profile"),
      "export PATH='#{bin}:/usr/bin:/bin'\nclaude() { echo wrapper > '#{dir}/wrapper'; }\n"
    )

    Env.put_env("HOME", home)
    Env.put_env("RC_TEST_SOCKET", socket)
    Env.put_env("RC_RECEIPT", receipt)
    Env.put_env("RC_GATE", fifo)
    Env.put_app_env(:os_type, {:unix, :linux})
    # Pre-create the isolated server with this test's environment, never the
    # user's server or its inherited credentials / tmux environment.
    assert {_, 0} =
             Runner.cmd("tmux", ["new-session", "-d", "-s", "test-anchor", "sleep", "300"], [])

    on_exit(fn ->
      Shuttle.Env.cmd("tmux", ["-S", socket, "kill-server"], stderr_to_stdout: true)
    end)

    args = [
      "--permission-mode",
      "auto",
      "a'b",
      "$(touch #{dir}/injected)",
      "; false",
      "two words"
    ]

    opts = [
      name: nil,
      runner: Runner,
      interval_ms: :infinity,
      config: fn -> {:ok, [%{dir: dir, args: args}]} end
    ]

    first = start_supervised!({RemoteControl, opts})
    assert %{state: :starting} = only(RemoteControl.status(first))
    expected_receipt = Enum.join(["remote-control" | args], <<0>>) <> <<0>>
    await(fn -> File.read(receipt) == {:ok, expected_receipt} end)
    refute File.exists?(Path.join(dir, "wrapper"))
    refute File.exists?(Path.join(dir, "injected"))
    assert %{state: :running, pid: pid, started_at: at} = only(RemoteControl.reconcile(first))
    {ps, 0} = Runner.cmd("ps", ["-p", to_string(pid), "-o", "args="], [])
    assert ps =~ "bash -l"
    assert ps =~ "shuttle-run-#{RemoteControl.session(dir)}."
    # A missing socket is not permission to duplicate an existing host.
    File.rename!(socket, socket <> ".hidden")
    assert %{state: :error, restarts: 1} = only(RemoteControl.reconcile(first))
    File.rename!(socket <> ".hidden", socket)
    stop_supervised!(RemoteControl)

    second = start_supervised!({RemoteControl, opts})

    assert %{state: :running, pid: ^pid, started_at: ^at, restarts: 0} =
             only(RemoteControl.status(second))

    # Release the fake host to die immediately. remain-on-exit must already be
    # set, otherwise there is no pane left to report the status and screen.
    File.write!(fifo, "exit\n", [:raw])

    await(fn -> pane_settled_dead?(dir) end)

    assert %{state: :waiting, last_exit: %{status: 7, screen: screen}} =
             only(RemoteControl.reconcile(second))

    assert Enum.any?(screen, &String.contains?(&1, "fake host refusal"))
    assert %{state: :waiting, restarts: 0} = only(RemoteControl.reconcile(second))

    stop_supervised!(RemoteControl)
    {_, 0} = Runner.cmd("tmux", ["kill-session", "-t", "=" <> RemoteControl.session(dir)], [])
    # Start a host that exits as soon as the login shell reaches the command.
    # The pane must survive even this race, across another daemon adoption.
    instant = Keyword.put(opts, :config, fn -> {:ok, [%{dir: dir, args: ["--instant"]}]} end)
    third = start_supervised!({RemoteControl, instant})
    assert %{state: :starting} = only(RemoteControl.status(third))

    await(fn -> pane_settled_dead?(dir) end)

    stop_supervised!(RemoteControl)
    fourth = start_supervised!({RemoteControl, instant})

    assert %{state: :waiting, restarts: 0, last_exit: %{status: 7}} =
             only(RemoteControl.status(fourth))
  end

  # A dead PTY is observable before the child is reaped. With libutempter,
  # tmux can also lose SIGCHLD and leave the exit metadata empty indefinitely
  # (tmux/tmux#4559). Wake this isolated server's reaper in that state; the
  # daemon correctly holds incomplete metadata rather than inventing an exit.
  defp pane_settled_dead?(dir) do
    case Runner.cmd(
           "tmux",
           [
             "display-message",
             "-p",
             "-t",
             "=#{RemoteControl.session(dir)}:",
             "\#{pane_dead}|\#{pane_dead_status}|\#{pane_dead_time}|\#{pid}"
           ],
           []
         ) do
      {"1|" <> metadata, 0} ->
        case String.split(String.trim(metadata), "|") do
          [status, time, _server] when status != "" and time != "" ->
            true

          ["", "", server] ->
            {pid, ""} = Integer.parse(server)
            assert pid > 1
            assert {_, 0} = Runner.cmd("kill", ["-s", "CHLD", server], [])
            false

          _ ->
            false
        end

      _ ->
        false
    end
  end

  defp await(fun), do: await(fun, System.monotonic_time(:millisecond) + 10_000)

  defp await(fun, deadline) do
    if fun.() do
      :ok
    else
      assert System.monotonic_time(:millisecond) < deadline,
             "timed out waiting for fake host event"

      Process.sleep(10)
      await(fun, deadline)
    end
  end
end
