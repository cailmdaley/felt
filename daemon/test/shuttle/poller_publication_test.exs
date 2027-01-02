defmodule Shuttle.PollerPublicationTest do
  use ExUnit.Case, async: true

  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn
  import Shuttle.Test.PollerHelpers

  alias Shuttle.{Delivery, Poller}
  alias Shuttle.Test.{Env, FiberUid}
  alias Shuttle.Test.FeltStoreRunner, as: Store

  @endpoint ShuttleWeb.Endpoint

  defmodule Runner do
    @behaviour Shuttle.Runner

    def cmd("shuttle", ["inbox", "consume" | _] = args, _opts) do
      send(Shuttle.Env.app(:publication_test_pid), {:context_delivery, args})
      {~s({"action":"wait"}) <> "\n", 0}
    end

    def cmd("shuttle", ["inbox", "pending" | keys] = args, _opts) do
      send(Shuttle.Env.app(:publication_test_pid), {:inbox_pending, self(), keys})

      case Shuttle.Env.app(:publication_pending, nil) do
        nil -> Shuttle.Runner.Default.cmd("shuttle", args, [])
        :unreadable -> {"", 1}
        due -> {Jason.encode!(Map.new(keys, &{&1, %{count: due[&1] || 0, scheduled: []}})), 0}
      end
    end

    def cmd("shuttle", ["-C", _store, "resume" | _] = args, opts) do
      send(
        Shuttle.Env.app(:publication_test_pid),
        {:lifecycle_write, hd(Process.get(:"$callers")), args}
      )

      Store.cmd("shuttle", args, opts)
    end

    def cmd("shuttle", args, opts) do
      if Shuttle.Env.app(:publication_runtime_write_fails, false) and "mark-runtime" in args do
        send(Shuttle.Env.app(:publication_test_pid), {:runtime_write_failed, args})
        {"injected runtime marker failure", 1}
      else
        Store.cmd("shuttle", args, opts)
      end
    end

    def cmd(command, args, opts), do: Store.cmd(command, args, opts)
  end

  defmodule PeerClient do
    def get(_url, _timeout),
      do: {:ok, Jason.encode!(%{"running_detail" => [%{"uid" => "remote-worker"}]})}
  end

  setup do
    Store.start!()
    Store.reset()
    root = Store.felt_root()
    data = Path.join(System.tmp_dir!(), "publication-#{System.unique_integer([:positive])}")
    File.mkdir_p!(data)
    Env.put_env("SHUTTLE_DATA_DIR", data)
    Env.delete_env("SHUTTLE_SESSIONS_FILE")
    Env.put_app_env(:felt_runner, Runner)
    Env.put_app_env(:publication_test_pid, self())

    on_exit(fn ->
      File.rm_rf(root)
      File.rm_rf(data)
    end)

    %{root: root}
  end

  test "populated named and PID readers, HTTP state and context delivery bypass a suspended Poller",
       %{root: root} do
    id = "tests/published-live"
    put_fiber(id)
    {:ok, poller} = boot(root, name: :publication_populated_poller)
    Env.put_server(Poller, poller)
    assert {:ok, session} = Poller.dispatch_fiber(poller, id, [])
    uid = FiberUid.for(id)
    worker = Poller.worker_status(poller, id)
    assert worker.session == session
    assert is_binary(worker.session_uuid)
    assert {:ok, address, epoch} = Poller.context_receiver(poller, id)
    assert is_binary(address) and is_integer(epoch)
    {:ok, response} = Poller.published_state_response(poller)

    suspended(poller, fn ->
      bounded(fn ->
        for server <- [poller, :publication_populated_poller], identity <- [id, uid] do
          assert Poller.worker_status(server, identity) == worker
          assert Poller.live_worker(server, identity).session == session
          assert Poller.session_uuid(server, identity) == worker.session_uuid
          assert Poller.context_receiver(server, identity) == {:ok, address, epoch}
        end

        assert [%{fiber_id: ^id, uid: ^uid}] = Poller.snapshot(poller).eligible
        assert Poller.published_state(poller).running_detail != []
        assert Poller.fiber_stores(poller)[uid] == root

        assert {:ok, %{fibers: [%{fiber: %{"uid" => ^uid}}]}} =
                 Poller.cached_fiber_documents(poller)

        assert {:ok, {_entries, _live, _reachable}} = Poller.thread_inputs(poller)

        conn = get(api_conn(), "/api/v1/state")
        assert conn.status == 200
        assert conn.resp_body == response.body
        assert [%{"fiber_id" => ^id}] = Jason.decode!(conn.resp_body)["running_detail"]
        assert Plug.Conn.get_resp_header(conn, "etag") == [response.etag]

        assert {:ok, %{"action" => "wait"}} =
                 Delivery.flush_context(%{felt_store: root, fiber: Store.fiber(id)})
      end)

      assert_received {:context_delivery, ["inbox", "consume", key, ^address, generation]}

      assert key == "fiber:" <> uid
      assert generation == Integer.to_string(epoch)
    end)
  end

  test "a poll asks about every live worker's inbox at once and consumes the ones due",
       %{root: root} do
    ids = for n <- 1..3, do: "tests/published-inbox-#{n}"
    Enum.each(ids, &put_fiber/1)
    {:ok, poller} = boot(root)
    Env.put_server(Poller, poller)
    for id <- ids, do: assert({:ok, _} = Poller.dispatch_fiber(poller, id, []))
    keys = for id <- ids, do: "fiber:" <> FiberUid.for(id)
    entries = for id <- ids, do: %{felt_store: root, fiber: Store.fiber(id)}

    test = self()

    consumed = fn pending ->
      Env.put_app_env(:publication_pending, pending)
      Delivery.flush_owned(entries)
      # The Poller's own passes ask too, from tasks of their own.
      assert_received {:inbox_pending, ^test, asked}
      assert Enum.sort(asked) == Enum.sort(keys)
      refute_received {:inbox_pending, ^test, _}
      Enum.sort(consumed_keys())
    end

    due = Enum.at(keys, 1)

    # Suspended, the Poller starts no pass of its own.
    suspended(poller, fn ->
      # The first pass settles each inbox, due or not.
      assert consumed.(%{}) == Enum.sort(keys)
      assert consumed.(%{}) == []
      assert consumed.(%{due => 1}) == [due]
      # An inbox that could not be counted may hold something due.
      assert consumed.(:unreadable) == Enum.sort(keys)
    end)
  end

  test "a failed dispatch marker cannot publish the previous conversation as the new worker",
       %{root: root} do
    id = "tests/published-failed-marker"
    put_fiber(id)
    Store.put_shuttle_fields(id, %{"session_uuid" => "predecessor-conversation"})
    {:ok, poller} = boot(root)
    Env.put_app_env(:publication_runtime_write_fails, true)

    assert {:ok, session} = Poller.dispatch_fiber(poller, id, resume_mode: "fresh")
    assert_received {:runtime_write_failed, _args}

    assert get_in(Store.fiber(id), ["shuttle", "runtime", "session_uuid"]) ==
             "predecessor-conversation"

    suspended(poller, fn ->
      bounded(fn ->
        assert %{session: ^session, session_uuid: nil} = Poller.live_worker(poller, id)
        assert Poller.session_uuid(poller, id) == nil
        assert %{session_uuid: nil} = Poller.worker_status(poller, id)
        assert {:ok, %{fibers: [%{runtime: runtime}]}} = Poller.cached_fiber_documents(poller)
        assert runtime.session_uuid == nil
        assert runtime.identity_pending
      end)
    end)
  end

  test "stopping a worker removes all published live identities before the action returns",
       %{root: root} do
    id = "tests/published-stop"
    put_fiber(id)
    {:ok, poller} = boot(root)
    assert {:ok, _session} = Poller.dispatch_fiber(poller, id, [])
    assert {:ok, _output} = Poller.lifecycle_transition(poller, :rest, id)

    suspended(poller, fn ->
      bounded(fn ->
        for identity <- [id, FiberUid.for(id)] do
          assert Poller.live_worker(poller, identity) == nil
          assert Poller.worker_status(poller, identity) == nil
          assert Poller.context_receiver(poller, identity) == {:error, :no_worker}
        end

        assert Poller.published_state(poller).running_detail == []
        {:ok, %{fibers: [entry]}} = Poller.cached_fiber_documents(poller)
        assert entry.fiber["status"] == "open"
      end)
    end)
  end

  test "a canonical runtime key wins over another worker's fiber address", %{root: root} do
    id = "tests/publication-collision-anchor"
    put_fiber(id, "open")
    {:ok, poller} = boot(root)
    now = DateTime.utc_now()

    worker = fn key, fiber_id, epoch ->
      %{
        pid: self(),
        session: "session-#{key}",
        session_uuid: "native-#{key}",
        uid: key,
        fiber_id: fiber_id,
        agent_id: "claude-sonnet",
        felt_store: root,
        started_at: now,
        last_activity_at: now,
        context_address: "shuttle://test-host/claude/native-#{key}",
        context_epoch: epoch
      }
    end

    first = worker.("a", "b", 7)
    second = worker.("b", "tests/canonical-b", 11)

    # Establish the ambiguous address without asking the CLI to resolve it.
    # Refresh then commits the fixture through the real publication boundary.
    :sys.replace_state(poller, fn state -> %{state | running: %{"a" => first, "b" => second}} end)
    assert :ok = Poller.refresh_document(poller, id)

    suspended(poller, fn ->
      bounded(fn ->
        assert Poller.live_worker(poller, "a").session == "session-a"
        assert Poller.live_worker(poller, "b").session == "session-b"
        assert Poller.live_worker(poller, "tests/canonical-b").session == "session-b"

        assert Poller.context_receiver(poller, "a") ==
                 {:ok, "shuttle://test-host/claude/native-a", 7}

        assert Poller.context_receiver(poller, "b") ==
                 {:ok, "shuttle://test-host/claude/native-b", 11}
      end)
    end)
  end

  test "lifecycle writes wait for the Poller and publish the resumed document before replying",
       %{root: root} do
    id = "tests/published-resume"
    Store.set_fiber(id, make_fiber(id, %{"status" => "open"}))

    Store.set_shuttle(
      id,
      "kind: standing\nschedule:\n  expr: '0 9 * * 1'\n  tz: Europe/Paris\n",
      "open"
    )

    {:ok, poller} = boot(root)
    {:ok, before} = Poller.published_state_response(poller)
    path = Store.fiber(id)["path"]

    :sys.suspend(poller)
    transition = Task.async(fn -> Poller.lifecycle_transition(poller, :resume, id) end)

    try do
      await(fn ->
        {:messages, messages} = Process.info(poller, :messages)

        Enum.any?(
          messages,
          &match?({:"$gen_call", _, {:lifecycle_transition, :resume, ^id, []}}, &1)
        )
      end)

      refute_received {:lifecycle_write, _, _}
      assert File.read!(path) =~ "status: open"
      assert {:ok, ^before} = Poller.published_state_response(poller) |> same_age(before)
      assert Task.yield(transition, 0) == nil
    after
      :sys.resume(poller)
    end

    assert {:ok, _output} = Task.await(transition, 10_000)
    assert_received {:lifecycle_write, ^poller, ["-C", ^root, "resume", ^id, "--local"]}
    assert File.read!(path) =~ "status: active"
    {:ok, after_resume} = Poller.published_state_response(poller)
    assert after_resume.etag != before.etag
    assert {:ok, %{fibers: [entry]}} = Poller.cached_fiber_documents(poller)
    assert entry.fiber["status"] == "active"
  end

  @tag :timing
  test "thread liveness expires a remote report while the Poller is suspended", %{root: root} do
    id = "tests/published-fleet-expiry"
    put_fiber(id)
    {:ok, poller} = boot(root)
    assert {:ok, _session} = Poller.dispatch_fiber(poller, id, [])
    local_uid = FiberUid.for(id)
    remote_uid = "remote-worker"

    remote = %Shuttle.Remote{
      name: "peer",
      url: "http://peer.invalid:4000",
      poll_interval_ms: 1_000,
      stale_multiplier: 1
    }

    registry =
      start_supervised!(
        {Shuttle.RemoteRegistry,
         name: nil, remotes: [remote], client: PeerClient, auto_poll: false}
      )

    Env.put_server(Shuttle.RemoteRegistry, registry)
    :ok = Shuttle.RemoteRegistry.poll_now(registry)
    # After the poll, so once this is stale the report is too.
    observed_at = DateTime.utc_now()

    assert {:ok, {_entries, live, reachable}} = Poller.thread_inputs(poller)
    assert MapSet.member?(live, local_uid)
    assert MapSet.member?(live, remote_uid)
    assert MapSet.member?(reachable, "test-host")
    assert MapSet.member?(reachable, remote.name)
    generation = Poller.published_state_metrics(poller).generation

    suspended(poller, fn ->
      await(fn -> Shuttle.Remote.stale?(remote, observed_at, DateTime.utc_now()) end)

      bounded(fn ->
        assert {:ok, {_entries, current_live, current_reachable}} = Poller.thread_inputs(poller)
        assert MapSet.member?(current_live, local_uid)
        refute MapSet.member?(current_live, remote_uid)
        assert MapSet.member?(current_reachable, "test-host")
        refute MapSet.member?(current_reachable, remote.name)
        assert Poller.published_state_metrics(poller).generation == generation
      end)
    end)
  end

  test "one change publishes the reader projections once", %{root: root} do
    id = "tests/published-once"
    put_fiber(id, "open")
    {:ok, poller} = boot(root)
    refresh = fn -> Poller.refresh_document(poller, id) end
    refresh.()

    # Only the projections' publication calls it.
    projection = {Shuttle.Poller.Snapshot, :parked_index, 1}
    :erlang.trace_pattern(projection, true, [])
    :erlang.trace(poller, true, [:call])

    Store.put_shuttle_fields(id, %{"model" => "changed"})
    refresh.()
    :erlang.trace(poller, false, [:call])

    assert_received {:trace, ^poller, :call, _}
    refute_received {:trace, ^poller, :call, _}
  end

  test "a dispatch failure alone reaches the owner feed", %{root: root} do
    id = "tests/published-failure"
    put_fiber(id, "open")
    {:ok, poller} = boot(root)

    :sys.replace_state(poller, fn state ->
      Shuttle.Poller.Breakers.record_dispatch_failure(state, Store.fiber(id), "no such agent")
    end)

    # A read that changes nothing itself: its transition publishes the failure.
    Poller.cpu_memory_measurements(poller)
    assert {:ok, %{fibers: [entry]}} = Poller.cached_fiber_documents(poller)
    assert inspect(entry) =~ "no such agent"
  end

  test "worker views store per-key ETS rows, resolve moved fibers by uid first, and skip quiet-tick rewrites",
       %{root: root} do
    id = "tests/moved-old"
    new_id = "tests/moved-new"
    put_fiber(id, "active")
    {:ok, poller} = boot(root)
    assert {:ok, session} = Poller.dispatch_fiber(poller, id, [])
    uid = FiberUid.for(id)

    table = :persistent_term.get({:shuttle_poller_published_state, poller})
    assert :ets.lookup(table, :worker_views) == []
    assert [{{:worker_view, ^uid}, %{worker: %{session: ^session}}}] =
             :ets.lookup(table, {:worker_view, uid})
    assert [{{:worker_view, ^id}, %{worker: %{session: ^session}}}] =
             :ets.lookup(table, {:worker_view, id})

    # Signatures carry lightweight refs instead of full cache/index maps.
    state = :sys.get_state(poller)
    refute Map.has_key?(state.published_signature, :document_cache)
    refute Map.has_key?(state.published_signature, :document_fiber_index)
    assert is_reference(state.published_signature.document_cache_ref)
    assert is_reference(state.published_signature.document_index_ref)

    # Simulate the fiber moving to a new path while another fiber takes its old path:
    # uid-first resolution must bind the running worker to the moved document.
    moved_fiber = %{
      "id" => new_id,
      "uid" => uid,
      "slug" => new_id,
      "name" => "Moved",
      "status" => "active",
      "path" => Path.join(root, ".felt/#{new_id}/moved-new.md"),
      "shuttle" => %{
        "host" => "test-host",
        "kind" => "oneshot",
        "resolved" => %{"agent" => %{"cli" => "codex"}},
        "runtime" => %{"session_uuid" => "moved-uuid"}
      }
    }

    squatter_fiber = %{
      "id" => id,
      "uid" => FiberUid.for("tests/squatter"),
      "slug" => id,
      "name" => "Squatter",
      "status" => "open",
      "path" => Path.join(root, ".felt/#{id}/moved-old.md"),
      "shuttle" => %{
        "host" => "test-host",
        "kind" => "oneshot",
        "resolved" => %{"agent" => %{"cli" => "pi"}},
        "runtime" => %{"session_uuid" => "squatter-uuid"}
      }
    }

    cache = %{
      uid => %{modified_at: "2027-01-02T00:00:00Z", entry: %{felt_store: root, fiber: moved_fiber}},
      squatter_fiber["uid"] => %{
        modified_at: "2027-01-02T00:00:00Z",
        entry: %{felt_store: root, fiber: squatter_fiber}
      }
    }

    :sys.replace_state(poller, fn st ->
      worker = st.running[uid] |> Map.delete(:context_harness) |> Map.delete(:session_uuid)
      st = %{st | running: %{uid => worker}}
      Poller.install_document_cache(st, cache)
    end)

    Poller.cpu_memory_measurements(poller)

    assert %{session: ^session, session_uuid: "moved-uuid", cli: "codex"} =
             Poller.live_worker(poller, uid)

    assert %{session: ^session, session_uuid: "moved-uuid", cli: "codex"} =
             Poller.live_worker(poller, new_id)

    # A quiet tick that only advances `document_cache_refreshed_at` updates
    # `feed_cache` without republishing parked/feed/fiber_view projections.
    next_time = DateTime.add(DateTime.utc_now(), 30, :second)
    session_name = :"quiet_pub_#{System.unique_integer([:positive])}"
    trace_session = :trace.session_create(session_name, self(), [])
    :trace.function(trace_session, {Shuttle.Poller.Snapshot, :parked_index, 1}, true, [])
    :trace.process(trace_session, poller, true, [:call])

    try do
      :sys.replace_state(poller, fn st -> %{st | document_cache_refreshed_at: next_time} end)
      Poller.cpu_memory_measurements(poller)
    after
      :trace.session_destroy(trace_session)
    end

    refute_received {:trace, ^poller, :call, {Shuttle.Poller.Snapshot, :parked_index, _}}
    assert Poller.Publisher.feed_cache(poller).refreshed_at == DateTime.to_iso8601(next_time)
    assert {:ok, %{cache: %{refreshed_at: refreshed_at}}} = Poller.cached_fiber_documents(poller)
    assert refreshed_at == DateTime.to_iso8601(next_time)
  end

  test "moving a fiber keeps its live worker reachable by uid and refreshes its running address on poll",
       %{root: root} do
    old_id = "cmbx/fit-every-sky"
    new_id = "euclid/cmbx/fit-every-sky"
    uid = FiberUid.for(old_id)
    Store.set_fiber(old_id, make_fiber(old_id, %{"uid" => uid, "status" => "active"}))
    Store.set_shuttle(old_id, oneshot_shuttle(), "active")

    {:ok, poller} = boot(root)
    assert {:ok, session} = Poller.dispatch_fiber(poller, old_id, [])

    # Move the fiber to its new path while preserving the UID and live worker.
    Store.delete_fiber(old_id)
    Store.set_fiber(new_id, make_fiber(new_id, %{"uid" => uid, "status" => "active"}))
    Store.set_shuttle(new_id, oneshot_shuttle(), "active")

    # Even before the next poll updates state.running, UID-first lookups reach
    # the live worker directly.
    assert %{session: ^session} = Poller.live_worker(poller, uid)
    assert {:ok, _addr, _epoch} = Poller.context_receiver(poller, uid)

    # Flush on the moved entry (whose slug is already new_id, uid unchanged)
    # consumes for the live worker rather than reporting :no_worker.
    moved_entry = %{
      felt_store: root,
      fiber: %{"id" => new_id, "slug" => new_id, "uid" => uid, "shuttle" => %{"host" => "test-host"}}
    }

    assert {:ok, %{"action" => "wait"}} =
             Shuttle.Delivery.flush_context(moved_entry, server: poller)

    assert "fiber:" <> ^uid = hd(consumed_keys())

    # The next poll refreshes running worker metadata and snapshot to new_id.
    send(poller, :run_poll_cycle)
    await(fn -> :sys.get_state(poller).running[uid].fiber_id == new_id end)
    state = :sys.get_state(poller)
    assert Poller.running_key(state, new_id) == uid
    assert state.running[uid].fiber_id == new_id
    await(fn -> match?([%{fiber_id: ^new_id, uid: ^uid}], Poller.published_state(poller).eligible) end)
    assert [%{fiber_id: ^new_id}] = Poller.published_state(poller).running_detail
    assert %{session: ^session} = Poller.live_worker(poller, new_id)
    assert {:ok, _addr, _epoch} = Poller.context_receiver(poller, new_id)
  end

  defp consumed_keys do
    receive do
      {:context_delivery, ["inbox", "consume", key | _]} -> [key | consumed_keys()]
    after
      0 -> []
    end
  end

  defp put_fiber(id, status \\ "active") do
    Store.set_fiber(id, make_fiber(id, %{"status" => status}))
    Store.set_shuttle(id, oneshot_shuttle(), status)
  end

  defp boot(root, opts \\ []) do
    {:ok, poller} =
      start_poller!(
        [
          runner: Runner,
          own_host_id: "test-host",
          felt_stores: [root],
          poll_interval_ms: 600_000,
          max_concurrent_workers: 0
        ] ++ opts
      )

    await_boot_cycle!(poller)
    await(fn -> Poller.snapshot(poller).document_cache["state"] != "cold" end)
    {:ok, poller}
  end

  defp suspended(poller, fun) do
    :sys.suspend(poller)

    try do
      fun.()
    after
      :sys.resume(poller)
    end
  end

  defp bounded(fun) do
    task = Task.async(fun)

    try do
      assert {:ok, _} = Task.yield(task, 10_000), "published read waited for the Poller's mailbox"
    after
      Task.shutdown(task, :brutal_kill)
    end
  end

  defp same_age({:ok, response}, before), do: {:ok, %{response | age_ms: before.age_ms}}

  defp await(condition, timeout \\ 30_000), do: await_until(condition, now_ms() + timeout)

  defp await_until(condition, deadline) do
    if condition.() do
      :ok
    else
      assert now_ms() < deadline, "condition did not become true before its deadline"

      receive do
      after
        10 -> await_until(condition, deadline)
      end
    end
  end

  defp now_ms, do: System.monotonic_time(:millisecond)
end
