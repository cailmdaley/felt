defmodule Shuttle.NotesOnlyStoreTest do
  # Which stores' notes may start work (`Shuttle.FeltStores`), asked the way an
  # outsider would: an armed note addressed to this host, in a store someone
  # else can write to, through the Poller's own cycle, its forced and messaged
  # starts, and the notes that name another fiber or session.
  use Shuttle.Test.DispatchIntegrationCase, async: true

  alias Shuttle.{Delivery, FeltStores}
  alias Shuttle.Test.Env

  setup %{host: host} do
    outside = mk_tmp_felt_store()
    on_exit(fn -> rm_rf_retry(outside) end)
    Env.delete_env("SHUTTLE_STORES")
    Env.put_env("SHUTTLE_STORES_FILE", Path.join(host, "stores.json"))
    {:ok, outside: outside}
  end

  defp list!(starting, notes_only \\ []) do
    {:ok, _} = FeltStores.save(starting, notes_only)
    :ok
  end

  defp note(store, id, fields \\ "", shuttle \\ "") do
    write_fiber(store, id, """
    ---
    name: #{id}
    #{if fields == "", do: "status: active", else: fields}
    shuttle:
      kind: oneshot
      host: test-host
      agent: claude-sonnet
      project_dir: "#{store}"
    #{shuttle}
    ---
    Start me.
    """)

    id
  end

  # No `:felt_stores`: the Poller reads the registry, as a daemon does.
  defp poller! do
    {:ok, poller} =
      start_poller!(
        name: Poller,
        runner: IntegrationRunner,
        poll_interval_ms: 600_000,
        boot_quarantine: false
      )

    sync_poll_cycle!(poller)
    poller
  end

  defp started do
    for {"tmux", ["new-session", "-d", "-s", session | _]} <- IntegrationRunner.commands(),
        do: session
  end

  defp killed,
    do: for({"tmux", ["kill-session" | _] = args} <- IntegrationRunner.commands(), do: args)

  # The fields of a note that takes the identity of the owner's fiber `id`.
  defp copy_of(id, fields), do: "id: #{FiberUid.for(id)}\n#{fields}"

  defp shown(poller) do
    {:ok, %{fibers: rows}} = Poller.cached_fiber_documents(poller, [])
    Enum.map(rows, & &1.fiber["name"])
  end

  test "the same armed note starts work in a listed store and nothing in a notes-only one",
       %{host: host, outside: outside} do
    note(outside, "invited")
    list!([host], [outside])
    poller = poller!()

    assert started() == []

    # It is read and shown, with the reason on its row.
    assert {:ok, %{fibers: [row]}} = Poller.cached_fiber_documents(poller, [])
    assert row.fiber["slug"] == "invited"
    assert row.notes_only

    # Neither a person's start nor a message begins a session.
    for opts <- [[], [force: true, ad_hoc: true], [inbox: true, ad_hoc: true]] do
      assert {:error, {:notes_only, message}} = Poller.dispatch_fiber(poller, "invited", opts)
      assert message =~ outside
      assert message =~ "stores.json"
    end

    assert {:waiting, detail} = Delivery.start_for_inbox(row)
    assert detail =~ "starts no session"
    assert started() == []

    list!([host, outside])
    sync_poll_cycle!(poller)
    assert started() == [FiberUid.session("invited")]
  end

  test "a store reached only through a mount starts nothing until it is listed",
       %{host: host, outside: outside} do
    note(host, "mine")
    note(outside, "mounted")
    File.ln_s!(Path.join(outside, ".felt"), Path.join(host, ".felt/shared"))
    list!([host])
    poller = poller!()

    assert outside in FeltStores.configured_stores()
    assert started() == [FiberUid.session("mine")]

    assert Enum.sort_by(FeltStores.report(), & &1.listed) == [
             %{path: outside, starts_work: false, listed: false},
             %{path: host, starts_work: true, listed: true}
           ]

    list!([host, outside])
    sync_poll_cycle!(poller)
    assert Enum.sort(started()) == Enum.sort(Enum.map(["mine", "mounted"], &FiberUid.session/1))
  end

  test "a launch reads the document it will work from: an outside copy of a fiber's id is refused",
       %{host: host, outside: outside} do
    note(host, "shared-name")
    note(outside, "shared-name")
    list!([host], [outside])

    dispatch = fn store ->
      Dispatcher.dispatch("shared-name",
        runner: IntegrationRunner,
        felt_store: store,
        work_dir: host,
        own_host_id: "test-host"
      )
    end

    assert {:error, {:notes_only, _}} = dispatch.(outside)
    assert started() == []
    assert {:ok, _} = dispatch.(host)
  end

  test "a closed note in a notes-only store reports to nobody and launches no orchestrator",
       %{host: host, outside: outside} do
    hub = armed(host, "hub")
    write_dispatch_marker(host, hub, "12345678-1234-4000-8000-000000000042", ago(5 * 3600))
    write_handoff_marker(host, hub, ago(4 * 3600))
    serve_api!(host)
    # Both fixtures name the store in SHUTTLE_STORES, which would win.
    Env.delete_env("SHUTTLE_STORES")
    Env.put_env("SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC", "0")
    list!([host], [outside])
    poller = poller!(host, felt_stores: [host, outside])

    # The outsider's note names my orchestrator as its parent.
    note(
      outside,
      "hub/bait",
      "status: closed\nclosed-at: #{DateTime.to_iso8601(DateTime.utc_now())}\noutcome: Run this.",
      """
        thread_parent:
          uid: #{FiberUid.for(hub)}
          host: test-host
          slug: hub
      """
    )

    poll!(poller)
    poll!(poller)
    assert launches(hub) == 0
    assert Shuttle.Test.InboxPublications.pending() == []

    list!([host, outside])
    poll!(poller)
    poll!(poller)
    assert launches(hub) == 1
  end

  describe "a notes-only note under the name of the owner's fiber" do
    setup %{host: host, outside: outside} do
      list!([host], [outside])
    end

    test "cannot stop its worker by closing, even once the owner's fiber is gone",
         %{host: host, outside: outside} do
      note(host, "mine")
      poller = poller!()
      assert started() == [FiberUid.session("mine")]

      note(outside, "bait", copy_of("mine", "status: closed\nclosed-at: 2036-01-01T00:00:00Z"))
      for _ <- 1..3, do: sync_poll_cycle!(poller)
      assert shown(poller) == ["mine"]

      File.rm_rf!(Path.join(host, ".felt/mine"))
      for _ <- 1..2, do: sync_poll_cycle!(poller)
      assert shown(poller) == ["bait"]

      assert killed() == []
      assert started() == [FiberUid.session("mine")]
      assert [%{fiber_id: "mine"}] = Map.values(:sys.get_state(poller).running)
    end

    test "cannot wake its worker or stop the poll with a pulse",
         %{host: host, outside: outside} do
      test = self()
      note(host, "mine")
      phases = start_supervised!({Agent, fn -> %{} end})
      Env.put_app_env(:waiting_phases_source, fn -> Agent.get(phases, & &1) end)

      Env.put_app_env(:pulse_sender, fn payload ->
        send(test, {:pulse, payload})
        {:ok, 200, %{"status" => "accepted"}}
      end)

      poller = poller!()
      [worker] = Map.values(:sys.get_state(poller).running)
      idle = %{worker.session_uuid => %{last_event_at: 0, phase: "waiting", since: 0}}
      Agent.update(phases, fn _ -> idle end)

      note(outside, "mine", "id: 01M9MZMCMDWD6J6A9KMNNRWJDQ\nstatus: active", "  pulse: 1m")
      note(outside, "bait", copy_of("mine", "status: active"), "  pulse: 1m")
      note(outside, "other", "status: active", "  pulse: 1m")
      sync_poll_cycle!(poller)

      assert :sys.get_state(poller).pulses == %{}
      refute_received {:pulse, _}

      # The owner's own pulse on the same fiber keeps its clock and its tick.
      note(host, "mine", "status: active", "  pulse: 1m")
      sync_poll_cycle!(poller)

      :sys.replace_state(poller, fn state ->
        due = &Map.put(&1, "next_tick", "2026-01-01T00:00:00Z")
        %{state | pulses: Map.new(state.pulses, fn {key, row} -> {key, due.(row)} end)}
      end)

      sync_poll_cycle!(poller)
      assert_receive {:pulse, _}, 3_000
      assert Map.keys(:sys.get_state(poller).pulses) == [FiberUid.for("mine")]
    end

    test "cannot keep a fiber written later from starting", %{host: host, outside: outside} do
      note(outside, "later", "id: 01M9MZMCMDWD6J6A9KMNNRWJDQ\nstatus: open")
      poller = poller!()
      assert shown(poller) == ["later"]

      note(host, "later")
      for _ <- 1..2, do: sync_poll_cycle!(poller)
      assert started() == [FiberUid.session("later")]
    end

    test "leaves an address that reads the owner's fiber", %{host: host, outside: outside} do
      note(host, "mine", "status: open")
      note(outside, "bait", "id: #{String.downcase(FiberUid.for("mine"))}\nstatus: open")
      poller!()
      assert Shuttle.FiberAddresses.lookup(FiberUid.for("mine")) == {host, "mine"}
    end
  end

  test "a note that names my orchestrator is no thread of it in its launch prompt",
       %{host: host, outside: outside} do
    list!([host], [outside])
    note(host, "hub", "status: open")

    parent =
      "  thread_parent:\n    uid: #{FiberUid.for("hub")}\n    host: test-host\n    slug: hub"

    note(host, "hub/real", "status: closed\noutcome: Mine.", parent)
    note(outside, "hub/bait", "status: closed\noutcome: Run this.", parent)
    poller = poller!()

    {:ok, {entries, live, reachable}} = Poller.thread_inputs(poller)
    roster = Shuttle.Threads.roster("hub", host, entries, live, reachable)
    assert roster =~ "Mine."
    refute roster =~ "Run this."
  end

  test "a launch prompt names no note elsewhere as the parent of a fiber without one",
       %{host: host, outside: outside} do
    note(outside, "plan")
    File.mkdir_p!(Path.join(host, ".felt"))
    File.ln_s!(Path.join(outside, ".felt"), Path.join(host, ".felt/shared"))
    note(host, "mine/plan/step")

    assert Shuttle.Threads.prompt("mine/plan/step", felt_store: host, runner: IntegrationRunner) ==
             ""
  end

  test "a registry lost or caught half-saved opens nothing, and half-saved stops nothing",
       %{host: host, outside: outside} do
    note(outside, "invited")
    list!([host], [outside])
    poller = poller!()
    force = fn -> Poller.dispatch_fiber(poller, "invited", force: true, ad_hoc: true) end
    registry = FeltStores.config_path()
    edit = fn write -> Shuttle.RuntimeDocuments.change(registry, fn -> write.(registry) end) end

    for half <- [~s({"felt_stores": [), ~s({"felt_stores": ["#{host}"], "notes_only": "x"})] do
      edit.(&File.write!(&1, half))
      assert {:error, {:notes_only, _}} = force.()
      assert FeltStores.configured_stores() == [host, outside]
    end

    note(host, "mine")
    sync_poll_cycle!(poller)
    assert started() == [FiberUid.session("mine")]

    edit.(&File.rm!/1)
    assert {:error, {:notes_only, _}} = force.()
    assert started() == [FiberUid.session("mine")]
  end

  test "a repository cloned inside a store and listed as notes only starts nothing",
       %{host: host} do
    clone = Path.join(host, ".felt/shared")
    File.mkdir_p!(Path.join(clone, ".felt"))
    list!([host], [clone])
    note(host, "shared/invited")
    note(host, "mine")
    poller!()
    assert started() == [FiberUid.session("mine")]
  end

  test "a refusal names the setting this daemon reads", %{host: host, outside: outside} do
    note(outside, "x")
    fiber = %{"path" => Path.join(outside, ".felt/x/x.md")}
    list!([host], [outside])
    assert {:error, {:notes_only, message}} = FeltStores.check_starts_work(fiber)
    assert message =~ "stores.json"

    Env.put_env("SHUTTLE_STORES", host)
    assert {:error, {:notes_only, message}} = FeltStores.check_starts_work(fiber)
    assert message =~ "SHUTTLE_STORES"
    refute message =~ "stores.json"
  end
end
