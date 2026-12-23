defmodule Shuttle.Test.IsolatedRex do
  @moduledoc "A test-owned Rex server; no requests or signals reach the operator's server."

  alias Shuttle.{Rex, Test.Env}
  import ExUnit.Assertions
  import ExUnit.Callbacks, only: [on_exit: 1]

  def skip?(executables \\ []) do
    is_nil(Rex.bin()) or Enum.any?(executables, &is_nil(Shuttle.Env.find_executable(&1)))
  end

  def restore_supported? do
    case Rex.bin() do
      nil ->
        false

      bin ->
        case System.cmd(bin, ["server", "run", "--help"], stderr_to_stdout: true) do
          {help, 0} -> String.contains?(help, "--restore")
          _ -> false
        end
    end
  end

  def start(data_dir) do
    root = Path.join(System.tmp_dir!(), "rex-test-#{System.unique_integer([:positive])}")
    File.mkdir_p!(root)
    endpoint = "unix://#{root}/rex.sock"
    Env.put_app_env(:rex_server, endpoint)
    Env.put_env("SHUTTLE_REX_SERVER", endpoint)
    Env.put_env("SHUTTLE_DATA_DIR", data_dir)

    env =
      for key <- ~w(HOME PATH SHELL LANG SSH_AUTH_SOCK),
          value = Shuttle.Env.get(key),
          value != nil,
          do: "#{key}=#{value}"

    # A block that starts tmux without -S must never adopt the operator's
    # default server, even when an environment-forwarding regression lands.
    {stopped, _server} =
      run_server(
        ["/usr/bin/env", "-i", "TMUX_TMPDIR=#{root}" | env] ++
          [
            Rex.bin(),
            "server",
            "run",
            "--listen",
            endpoint,
            "--state-dir",
            "#{root}/state",
            "--max-sessions",
            "8"
          ]
      )

    on_exit(fn ->
      stopped.()
      File.rm_rf!(root)
    end)

    await(fn -> match?({:ok, _}, Rex.whoami(Shuttle.Runner.Default)) end)
    root
  end

  # The server runs under a shell that holds the port's stdin. When the port's
  # owner exits, and when the test VM ends however it ends, the pipe closes,
  # `cat` returns and the shell stops the server: no test server outlives the
  # process that started it. The server's first line on the port is its own
  # pid, written before it execs.
  @tethered ~S"""
  sh -c 'echo "$$"; exec "$@"' rex-test-server "$@" &
  child=$!
  cat >/dev/null
  kill -TERM "$child" 2>/dev/null
  wait "$child"
  """

  @doc """
  Starts `argv` tethered to the calling process. Returns a function, for an
  `on_exit` callback, that waits until the server has exited, and the
  server's OS pid.
  """
  def run_server([command | args]) do
    port =
      Port.open({:spawn_executable, "/bin/sh"}, [
        :binary,
        :exit_status,
        :stderr_to_stdout,
        {:line, 64},
        args: ["-c", @tethered, "rex-test-server", command | args]
      ])

    {:os_pid, shell} = Port.info(port, :os_pid)

    server =
      receive do
        {^port, {:data, {:eol, pid}}} -> String.to_integer(pid)
      after
        30_000 -> flunk("tethered server did not report its pid")
      end

    {fn -> await(fn -> not os_process_alive?(shell) end) end, server}
  end

  def os_process_alive?(pid),
    do: match?({_, 0}, System.cmd("kill", ["-0", to_string(pid)], stderr_to_stdout: true))

  # About 30 s, reached only when the observation never arrives.
  @doc """
  What a worker wrote to `path`, once it is there. The shell makes the file
  before it writes to it, so a file that exists can still be empty.
  """
  def await_file(path) do
    await(fn -> match?({:ok, <<_, _::binary>>}, File.read(path)) end)
    File.read!(path)
  end

  def await(fun, remaining \\ 600)
  def await(fun, 0), do: assert(fun.(), "isolated Rex observation did not arrive")

  def await(fun, remaining) do
    if fun.() do
      :ok
    else
      Process.sleep(50)
      await(fun, remaining - 1)
    end
  end
end
