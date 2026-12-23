defmodule Shuttle.Test.PollerHelpers do
  @moduledoc """
  Fixture builders and the supervised-poller starter shared by the suites that
  drive a `Shuttle.Poller` against `Shuttle.Test.FeltStoreRunner`.

  """

  import ExUnit.Callbacks, only: [start_supervised!: 1, on_exit: 1]

  @doc """
  Minimal shuttle: block YAML for a oneshot fiber ready for dispatch.
  """
  def oneshot_shuttle, do: "enabled: true\nkind: oneshot\n"

  @doc """
  A minimal felt fiber map, with `attrs` merged over the defaults. Its `uid` is
  `Shuttle.Test.FiberUid.for(id)`, so its worker session is
  `Shuttle.Test.FiberUid.session(id)`.
  """
  def make_fiber(id, attrs \\ %{}) do
    Map.merge(
      %{
        "id" => id,
        "uid" => Shuttle.Test.FiberUid.for(id),
        "name" => id,
        "status" => "active",
        "tags" => ["constitution"],
        "created_at" => "2026-04-28T00:00:00Z"
      },
      attrs
    )
  end

  @doc """
  List `stores` as this test's own, whose notes may start work. In a registry
  file, not `SHUTTLE_STORES`: a test's name, commas included, is in its
  `:tmp_dir`'s.
  """
  def list_stores!(stores) do
    file = Path.join(System.tmp_dir!(), "stores-#{System.unique_integer([:positive])}.json")
    File.write!(file, Jason.encode!(%{"felt_stores" => stores}))
    ExUnit.Callbacks.on_exit(fn -> File.rm(file) end)
    Shuttle.Test.Env.delete_env("SHUTTLE_STORES")
    Shuttle.Test.Env.put_env("SHUTTLE_STORES_FILE", file)
  end

  @doc """
  Start a Poller OWNED BY ExUnit's per-test supervisor, so it is terminated
  deterministically at the end of the test (before the next test runs).

  The bug this fixes: `Poller.start_link/1` links the poller to the *test
  process*, but a test process exits `:normal`, and normal exits do NOT
  propagate across links — so every poller SURVIVED its test as a zombie
  ticker. Dozens accumulated over a run, all polling the single shared
  MockRunner Agent + the /tmp/.felt store, dispatching and writing commands
  after later tests' `reset()`. That polluted later tests (sessions/commands
  they never created) and starved the scheduler (blowing the heartbeat-timing
  margins) — the rotating, order-dependent flakiness. `start_supervised!`
  hands the lifecycle to ExUnit; `restart: :temporary` so a poller that stops
  itself mid-test (crash-recovery cases) is not auto-restarted. Returns
  `{:ok, pid}` so existing `{:ok, poller} = ...` call sites are unchanged.

  The poller's worker watchers live under the app-wide
  `Shuttle.WatcherSupervisor`, not under the poller, and the poller does not
  trap exits, so stopping it leaves them heartbeating `runner` (a test's named
  Agent) into later tests, where each heartbeat's `tmux has-session` and
  process scan consumes that test's scripted answers. An `on_exit` stops every
  watcher whose poller is this one. It also stops this Poller's app-supervised
  delivery tasks before the test's scoped host state is removed.

  `felt_stores:` also lists those stores for the test when it lists none
  itself: only a listed store's notes may start work.
  """
  def start_poller!(opts) do
    isolate_host_state!()

    if opts[:felt_stores] && Shuttle.FeltStores.configured_base_stores() == [],
      do: list_stores!(opts[:felt_stores])

    opts = Keyword.put_new_lazy(opts, :daemon_heartbeat_file, &test_heartbeat_file/0)
    opts = Keyword.put_new(opts, :change_interval_ms, :infinity)
    # A change publishes once the Poller's mailbox drains, not a second later.
    opts = Keyword.put_new(opts, :publish_debounce_ms, 0)

    # No name (or the singleton's own) starts an unnamed Poller and makes it
    # this test's `Shuttle.Poller` (`Shuttle.Env.server/1`), so concurrent
    # tests each address their own; an explicit other name is kept as given.
    {scoped?, opts} =
      case Keyword.get(opts, :name, Shuttle.Poller) do
        Shuttle.Poller -> {true, Keyword.put(opts, :name, nil)}
        _name -> {false, opts}
      end

    pid =
      start_supervised!(%{
        id: make_ref(),
        start: {Shuttle.Poller, :start_link, [opts]},
        restart: :temporary
      })

    # start_link acknowledges the I/O-free init; wait for the boot
    # continuation before a test starts its scenario.
    :sys.get_state(pid, 30_000)

    # A watcher names its poller by the registered atom or the pid (Poller's
    # `self_ref`), so those are the only names this cleanup can match.
    name = Keyword.get(opts, :name)

    unless is_nil(name) or is_atom(name) do
      raise ArgumentError, "start_poller!/1 takes an atom :name, got #{inspect(name)}"
    end

    poller_refs = Enum.reject([pid, name], &is_nil/1)

    on_exit(fn ->
      stop_watchers_of(poller_refs)
      stop_tasks_of(poller_refs)
    end)

    if scoped?, do: Shuttle.Test.Env.put_server(Shuttle.Poller, pid)
    {:ok, pid}
  end

  @doc """
  Wait until `poller` has applied the poll cycle it runs just after boot, with
  what that cycle started finished and no other in flight, so a test's scenario starts after that cycle instead of
  racing it. The ~30 s ceiling is reached only when the cycle never lands.
  """
  def await_boot_cycle!(poller, attempts \\ 3_000) do
    state = :sys.get_state(poller, 30_000)

    cond do
      settled?(state) ->
        :ok

      attempts == 0 ->
        raise ExUnit.AssertionError, message: "the Poller's boot cycle never applied"

      true ->
        Process.sleep(10)
        await_boot_cycle!(poller, attempts - 1)
    end
  end

  @doc """
  Whether a Poller in `state` has polled and is at rest: no cycle under way, no
  launch or stop running or waiting, and no next cycle due at once because one
  of those ended a run.
  """
  def settled?(state) do
    state.poll_cycles > 0 and not state.poll_check_in_progress and
      Shuttle.Poller.Operations.idle?(state) and is_reference(state.tick_timer_ref) and
      Process.read_timer(state.tick_timer_ref) not in [false, 0]
  end

  @doc """
  Wait until `poller` has handled every message this process sent it, and every
  launch and stop those started has finished.
  """
  def await_operations!(poller), do: :ok = GenServer.call(poller, :sync, 30_000)

  @doc """
  `state` once the launches and stops it started are finished, for a test that
  calls the Poller's functions on a state of its own.
  """
  def finish_operations(state) do
    if Shuttle.Poller.Operations.idle?(state) do
      state
    else
      receive do
        message
        when elem(message, 0) in [:operation_settled, :operation_keys] or
               elem(message, 0) == :DOWN ->
          {:ok, state} = Shuttle.Poller.Operations.handle(message, state)
          finish_operations(state)
      after
        30_000 -> raise ExUnit.AssertionError, message: "an operation never finished"
      end
    end
  end

  defp stop_watchers_of(poller_refs) do
    for {_, watcher, _, _} <- DynamicSupervisor.which_children(Shuttle.WatcherSupervisor),
        is_pid(watcher),
        watcher_poller(watcher) in poller_refs do
      DynamicSupervisor.terminate_child(Shuttle.WatcherSupervisor, watcher)
    end
  end

  defp stop_tasks_of(poller_refs) do
    for task <- Task.Supervisor.children(Shuttle.TaskSupervisor),
        {:dictionary, dictionary} <- [Process.info(task, :dictionary)],
        Enum.any?(Keyword.get(dictionary, :"$callers", []), &(&1 in poller_refs)) do
      Task.Supervisor.terminate_child(Shuttle.TaskSupervisor, task)
    end
  end

  # A watcher that exits before answering is already gone; one that does not
  # answer would be left running, so that fails the test.
  defp watcher_poller(watcher) do
    :sys.get_state(watcher, 5_000).poller
  catch
    :exit, {:noproc, _} ->
      nil

    :exit, reason ->
      if Process.alive?(watcher) do
        raise "watcher #{inspect(watcher)} did not report its poller: #{inspect(reason)}"
      end

      nil
  end

  # Pollers represent independent hosts in async tests. Sharing a host's outbox
  # also shares its global transaction lock, even when fiber stores differ.
  defp isolate_host_state! do
    scoped = Map.new(Shuttle.Env.child_env())

    unless Map.has_key?(scoped, "SHUTTLE_DATA_DIR") do
      data = Path.join(System.tmp_dir!(), "poller-data-#{System.unique_integer([:positive])}")
      File.mkdir_p!(data)
      Shuttle.Test.Env.put_env("SHUTTLE_DATA_DIR", data)
      on_exit(fn -> File.rm_rf(data) end)
    end

    unless Map.has_key?(scoped, "SHUTTLE_SESSIONS_FILE") do
      Shuttle.Test.Env.put_env(
        "SHUTTLE_SESSIONS_FILE",
        Path.join(Shuttle.data_dir(), "sessions.jsonl")
      )
    end
  end

  @doc "The suite-wide heartbeat path test Pollers write when a test names none."
  def test_heartbeat_file, do: Application.fetch_env!(:shuttle, :test_daemon_heartbeat_file)
end
