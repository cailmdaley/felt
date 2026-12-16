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
end
