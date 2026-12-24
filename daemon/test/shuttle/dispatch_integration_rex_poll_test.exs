defmodule Shuttle.DispatchIntegrationRexPollTest do
  # The Poller on a real Rex server, through the real CLIs: several workers
  # starting beside each other, and stops beside launches.
  use Shuttle.Test.DispatchIntegrationCase, async: true

  alias Shuttle.Rex
  import Shuttle.Test.IsolatedRex, only: [await: 1]

  @moduletag :tmp_dir
  @moduletag skip: is_nil(Shuttle.Rex.bin())
  @moduletag timeout: 120_000

  @families ["tests/alpha", "tests/beta"]

  setup %{host: host, tmp_dir: dir} do
    root = Shuttle.Test.IsolatedRex.start(dir)
    Shuttle.Test.Env.put_app_env(:terminal_backend, Shuttle.Terminal.Rex)
    Shuttle.Test.Env.put_app_env(:rex_test_tmux_socket, Path.join(root, "tmux.sock"))
    starts = Path.join(root, "starts")
    wrapper = Path.join(root, "stub-agent")
    File.write!(wrapper, "#!/bin/bash\nprintf 'started\\n' >> '#{starts}'\nexec sleep 300\n")
    File.chmod!(wrapper, 0o755)
    registry = Path.join(root, "agents.json")

    File.write!(
      registry,
      Jason.encode!(%{
        "version" => 1,
        "builtins" => "restrict",
        "agents" => [%{"id" => "probe-agent", "cli" => "claude", "wrapper" => wrapper}]
      })
    )

    Shuttle.Test.Env.put_env("SHUTTLE_AGENTS_FILE", registry)
    fibers = for family <- @families, leaf <- ["", "/a", "/b"], do: family <> leaf
    Enum.each(fibers, &write_worker(host, &1, "active"))
    {:ok, fibers: fibers, starts: starts}
  end

  defp write_worker(host, id, status) do
    write_fiber(host, id, """
    ---
    name: #{Path.basename(id)}
    status: #{status}
    shuttle:
      kind: oneshot
      host: test-host
      agent: probe-agent
      project_dir: "#{host}"
    ---
    A stub worker on the isolated Rex server.
    """)
  end

  defp start!(host, fibers) do
    {:ok, poller} =
      start_poller!(
        runner: RealRexRunner,
        own_host_id: "test-host",
        poll_interval_ms: 600_000,
        max_concurrent_workers: length(fibers),
        felt_stores: [host]
      )

    on_exit(fn -> Enum.each(fibers, &File.rm(script(&1))) end)
    poller
  end

  defp script(id), do: Shuttle.WorkerProcess.script_path(FiberUid.session(id))

  defp started(path) do
    case File.read(path) do
      {:ok, text} -> length(String.split(text, "\n", trim: true))
      {:error, :enoent} -> 0
    end
  end

  # Every worker's block on the server, by its label.
  defp blocks do
    {:ok, sessions} = Rex.sessions(RealRexRunner)

    for %{"session_id" => sid} <- sessions,
        {:ok, blocks} = Rex.blocks(RealRexRunner, sid),
        block <- blocks,
        do: block["label"]
  end

  # Catches a family split over two sessions and a worker started twice when
  # one poll launches several at once.
  test "one poll starts two families side by side, each worker once and each family together",
       %{host: host, fibers: fibers, starts: starts} do
    poller = start!(host, fibers)
    await_boot_cycle!(poller)

    names = Enum.map(fibers, &FiberUid.session/1)
    assert Enum.sort(Map.values(running(poller))) == Enum.sort(names)
    await(fn -> started(starts) == length(fibers) end)
    assert Enum.sort(blocks()) == Enum.sort(names)

    assert {:ok, sessions} = Rex.sessions(RealRexRunner)
    assert Enum.sort(Enum.map(sessions, & &1["label"])) == ["alpha", "beta"]

    for %{"session_id" => sid} <- sessions do
      assert {:ok, windows} = Rex.windows(RealRexRunner, sid)
      assert length(windows) == 3
    end

    # The next polls find them all running.
    for _ <- 1..3, do: sync_poll_cycle!(poller)
    assert started(starts) == length(fibers)

    fibers
    |> Enum.map(fn id ->
      write_worker(host, id, "open")
      Task.async(fn -> Poller.kill_session(poller, id) end)
    end)
    |> Task.await_many(60_000)
    |> Enum.each(&assert({:ok, "" <> _} = &1))

    assert {:ok, []} = Rex.sessions(RealRexRunner)
    assert running(poller) == %{}
  end

  # Catches a stop that misses the worker being started, and a stop or launch
  # of one member that takes its family's session from the others.
  test "a stop asked for while the family is starting ends that worker alone",
       %{host: host, fibers: fibers, starts: starts} do
    Enum.each(fibers, &write_worker(host, &1, "open"))
    poller = start!(host, fibers)
    await_boot_cycle!(poller)

    launches =
      Enum.map(fibers, &Task.async(fn -> Poller.dispatch_fiber(poller, &1, force: true) end))

    stopped = "tests/alpha/a"
    await(fn -> started(starts) > 0 end)
    assert {:ok, name} = Poller.kill_session(poller, stopped)
    assert name == FiberUid.session(stopped)

    for launch <- launches, do: assert({:ok, _} = Task.await(launch, 60_000))
    await_operations!(poller)

    rest = List.delete(fibers, stopped)
    assert Enum.sort(blocks()) == Enum.sort(Enum.map(rest, &FiberUid.session/1))
    assert Enum.sort(Map.keys(running(poller))) == Enum.sort(rest)
    assert {:ok, sessions} = Rex.sessions(RealRexRunner)
    assert Enum.sort(Enum.map(sessions, & &1["label"])) == ["alpha", "beta"]

    for id <- rest, do: assert({:ok, _} = Poller.kill_session(poller, id))
    assert {:ok, []} = Rex.sessions(RealRexRunner)
  end

  # Fiber id to session name, for every worker the Poller tracks.
  defp running(poller) do
    for {_key, meta} <- :sys.get_state(poller).running, into: %{} do
      {meta.fiber_id, meta.session}
    end
  end
end
