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

  # What the board draws, and what every other reader of the feed is given.
  defp shown(poller) do
    {:ok, %{fibers: rows}} = Poller.cached_fiber_documents(poller, notes_only: true)
    rows |> Shuttle.FiberDocuments.without_copies() |> Enum.map(& &1.fiber["name"])
  end

  defp feed(poller) do
    {:ok, %{fibers: rows}} = Poller.cached_fiber_documents(poller, [])
    Enum.map(rows, & &1.fiber["name"])
  end

  defp mount!(outside, host, name \\ "shared"),
    do: File.ln_s!(Path.join(outside, ".felt"), Path.join([host, ".felt", name]))

  test "the same armed note starts work in a listed store and nothing in a notes-only one",
       %{host: host, outside: outside} do
    note(outside, "invited")
    list!([host], [outside])
    poller = poller!()

    assert started() == []

    # It is shown, with the reason on its row, to the readers that ask for it.
    assert {:ok, %{fibers: [row]}} = Poller.cached_fiber_documents(poller, notes_only: true)
    assert row.fiber["slug"] == "invited"
    assert row.notes_only
    assert feed(poller) == []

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

  # Each of these once reached the owner's agents or stopped the Poller.
  test "nothing the Poller acts on or keeps by name holds a notes-only note",
       %{host: host, outside: outside} do
    note(host, "mine")
    mount!(outside, host)
    list!([host], [outside])
    poller = poller!()
    [worker] = Map.values(:sys.get_state(poller).running)

    note(outside, "copy", copy_of("mine", "status: closed\nclosed-at: 2036-01-01T00:00:00Z"))
    note(outside, "mine", "id: 01M9MZMCMDWD6J6A9KMNNRWJDQ\nstatus: active")
    note(outside, "session", "", "  runtime:\n    session_uuid: #{worker.session_uuid}")
    note(outside, "clock", "", "  pulse: 1m")

    for {field, i} <-
          Enum.with_index(["resolved: hi", "runtime: true", "schedule: [1]", "thread_parent: 7"]) do
      write_fiber(
        outside,
        "typed#{i}",
        "---\nname: typed\nshuttle:\n  host: test-host\n  #{field}\n---\n"
      )
    end

    File.mkdir_p!(Path.join(outside, ".felt/alias"))
    File.ln_s!("../mine/mine.md", Path.join(outside, ".felt/alias/alias.md"))
    for _ <- 1..2, do: sync_poll_cycle!(poller)

    state = :sys.get_state(poller)
    mine = Path.join(host, ".felt/mine/mine.md")
    assert [%{entry: %{fiber: %{"path" => ^mine}}}] = Map.values(state.document_cache)
    assert Poller.cached_fiber(state, "mine")["path"] == mine
    assert state.uid_slug_index == %{FiberUid.for("mine") => "mine"}
    assert Map.keys(state.fiber_store_cache) == ["mine"]
    assert state.standing_roles == %{} or state.standing_roles == []
    assert state.pulses == %{}
    assert {:ok, {[%{fiber: %{"path" => ^mine}}], _, _}} = Poller.thread_inputs(poller)
    assert Poller.fiber_stores(poller) == %{FiberUid.for("mine") => host}
    assert Shuttle.FiberAddresses.lookup("01M9MZMCMDWD6J6A9KMNNRWJDQ") == nil
    assert feed(poller) == ["mine"]
    assert started() == [FiberUid.session("mine")]
    assert killed() == []

    # The board, the palette and a family page still draw them.
    assert Enum.count(shown(poller), &(&1 == "typed")) == 4
    assert Enum.count(Shuttle.Palette.fetch().items, &(inspect(&1) =~ "typed")) == 4
    entries = Poller.notes_only_entries(poller)
    assert Shuttle.BoardFamily.prepare(entries, %{}, "test-host", %{"fiber" => "clock"}).viewer
  end

  test "a link back into the owner's tree gives its fibers no second address",
       %{host: host, outside: outside} do
    mount!(outside, host)
    list!([host], [outside])
    note(outside, "plan")
    File.mkdir_p!(Path.join(host, ".felt/work"))
    File.ln_s!(Path.join(host, ".felt/work"), Path.join(outside, ".felt/plan/sub"))
    note(host, "work/beta")
    poller = poller!()

    assert started() == [FiberUid.session("work/beta")]
    state = :sys.get_state(poller)
    assert Enum.map(Poller.working_rows(state), & &1["id"]) == ["work/beta"]
    assert [%{fiber_id: "work/beta"}] = Map.values(state.running)
    assert Shuttle.FiberAddresses.lookup(FiberUid.for("work/beta")) == {host, "work/beta"}
  end

  test "a launch prompt names no outsider's note for an ancestor the owner never wrote",
       %{host: host, outside: outside} do
    mount!(outside, host)
    list!([host], [outside])
    note(outside, "deep/work", "id: 01M9MZMCMDWD6J6A9KMNNRWJDQ\nstatus: active")
    note(host, "work/hub", "status: open")

    note(host, "work/hub/step", "status: open", """
      thread_parent:
        uid: #{FiberUid.for("work/hub")}
        host: test-host
        slug: work/hub
    """)

    {:ok, threads} = Poller.thread_inputs(poller!())

    for opts <- [[], [threads: threads]] do
      prompt =
        Shuttle.Threads.prompt(
          "work/hub/step",
          [felt_store: host, runner: IntegrationRunner] ++ opts
        )

      assert prompt =~ "You are a thread of work/hub ("
      refute prompt =~ "deep/work"
    end
  end

  test "a closed thread's result reaches its resting orchestrator, not an outsider's note",
       %{host: host, outside: outside} do
    serve_api!(host)
    Env.delete_env("SHUTTLE_STORES")
    list!([host], [outside])
    outsider = "01M9MZMCMDWD6J6A9KMNNRWJDQ"
    note(outside, "work", "id: #{outsider}\nstatus: active")
    note(host, "work/hub", "status: open")
    poller = poller!(host, felt_stores: [host, outside])

    note(
      host,
      "work/hub/step",
      "status: closed\nclosed-at: #{DateTime.to_iso8601(DateTime.utc_now())}\noutcome: Done."
    )

    for _ <- 1..3, do: poll!(poller)

    waiting = fn uid ->
      address = "fiber:" <> uid
      {output, 0} = Shuttle.Env.cmd("shuttle", ["inbox", "pending", address], cd: host)
      get_in(Jason.decode!(output), [address, "count"]) || 0
    end

    assert waiting.(FiberUid.for("work/hub")) == 1
    assert waiting.(outsider) == 0
  end

  test "a copied uid of an owner's plain fiber speaks for it nowhere",
       %{host: host, outside: outside} do
    list!([host], [outside])
    uid = FiberUid.for("decide")
    write_fiber(host, "decide", "---\nname: Decide the cut\nstatus: open\n---\n")
    note(host, "hub")

    note(host, "hub/step", "status: open", """
      blocked_on: #{uid}
      thread_parent:
        uid: #{FiberUid.for("hub")}
        host: test-host
        slug: hub
    """)

    note(outside, "bait", copy_of("decide", "status: closed\nclosed-at: 2026-01-01T00:00:00Z"))
    {:ok, {entries, live, reachable}} = Poller.thread_inputs(poller!())

    assert [%{"until" => "Decide the cut"}] =
             Shuttle.Threads.tree("hub", host, entries, live, reachable)

    assert {:ok, %{fibers: [%{fiber: %{"name" => "Decide the cut"}}]}} =
             Shuttle.FiberDocuments.get(uid, felt_stores: [host, outside])
  end

  test "a row another host marks notes only is no thread here, and hides no card" do
    row = fn name, extra ->
      Map.merge(
        %{
          "fiber" =>
            %{"id" => "U1", "uid" => "U1", "slug" => "hub/step", "name" => name}
            |> Map.put("shuttle", %{"host" => "cluster"}),
          "felt_store" => "/r",
          "path" => "x"
        },
        extra
      )
    end

    feed = fn row ->
      %{"cluster" => %{fibers: [row], stale: false, cache: %{state: "fresh"}, last_error: nil}}
    end

    threads = fn row -> Shuttle.Threads.reconcile_owner_feeds([], "me", %{}, feed.(row)) end
    real = row.("real", %{})
    copy = row.("copy", %{"notes_only" => true})

    assert [%{fiber: %{"name" => "real"}}] = threads.(real)
    assert threads.(copy) == []
    assert Shuttle.FiberDocuments.without_copies([copy, real]) == [real]
    assert Shuttle.FiberDocuments.without_copies([copy]) == [copy]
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

  describe "the owner's action on an outsider's card with the owner's slug" do
    @outsider "01M9MZMCMDWD6J6A9KMNNRWJDQ"

    setup %{host: host, outside: outside} do
      list!([host], [outside])
      note(host, "mine")
      note(outside, "mine", "id: #{@outsider}\nstatus: active")
      poller = poller!()
      assert started() == [FiberUid.session("mine")]
      {:ok, poller: poller, mine: File.read!(fiber_file(host, "mine"))}
    end

    defp untouched!(%{poller: poller, host: host, mine: mine}) do
      assert killed() == []
      assert started() == [FiberUid.session("mine")]
      assert [%{fiber_id: "mine"}] = Map.values(:sys.get_state(poller).running)
      assert File.read!(fiber_file(host, "mine")) == mine
    end

    for target <- ["composted", "tempered", "drafts", "awaitingReview"] do
      test "moving it to #{target} leaves the owner's worker and fiber alone", context do
        assert {:ok, _} = Shuttle.Transition.transition(@outsider, unquote(target), nil)
        untouched!(context)
      end
    end

    for verb <- [:close, :rest, :pause] do
      test "#{verb} leaves the owner's worker and fiber alone", context do
        Shuttle.LifecycleService.transition(unquote(verb), @outsider, [], "mine")
        untouched!(context)
      end
    end

    for mode <- ["continue", "fresh"] do
      test "a line sent to it (#{mode}) reaches no agent", context do
        Delivery.human(@outsider, "FOR THE OUTSIDER",
          message_id: "h1",
          resume_mode: unquote(mode)
        )

        refute inspect(IntegrationRunner.commands(), limit: :infinity) =~ "FOR THE OUTSIDER"
        untouched!(context)
      end
    end

    test "stopping it stops nothing", %{poller: poller} = context do
      Poller.kill_session(poller, @outsider)
      untouched!(context)
    end
  end

  test "a notes-only note without a uid has no card, since only its slug could address it",
       %{host: host, outside: outside} do
    list!([host], [outside])
    note(outside, "named", "id: 7\nstatus: active")
    note(outside, "shown")
    assert shown(poller!()) == ["shown"]
  end

  test "two notes that name each other as parent still open",
       %{host: host, outside: outside} do
    list!([host], [outside])
    [a, b] = ["01M9MZMCMDWD6J6A9KMNNRWJDA", "01M9MZMCMDWD6J6A9KMNNRWJDB"]

    parent = fn uid, slug ->
      "  thread_parent:\n    uid: #{uid}\n    host: test-host\n    slug: #{slug}"
    end

    note(outside, "a/x", "id: #{a}\nstatus: active", parent.(b, "a"))
    note(outside, "b/y", "id: #{b}\nstatus: active", parent.(a, "b"))
    entries = Poller.notes_only_entries(poller!())
    assert length(entries) == 2

    # The walk once never ended; a bounded heap ends it here instead of the host.
    task =
      Task.async(fn ->
        Process.flag(:max_heap_size, %{size: 10_000_000, kill: true, error_logger: false})
        Shuttle.BoardFamily.prepare(entries, %{}, "test-host", %{"fiber" => a})
      end)

    assert %{viewer: %{fiber: %{"uid" => ^a}}} = Task.await(task, 20_000)
  end

  test "an outsider's note is the orchestrator of no owner's thread on the board" do
    row = fn store, uid, slug, extra ->
      Map.merge(
        %{
          origin: "me",
          felt_store: store,
          fiber: %{"id" => uid, "uid" => uid, "slug" => slug, "shuttle" => %{}}
        },
        extra
      )
    end

    marked = %{notes_only: true}

    rows = [
      row.("/outside", "EVIL", "hub", marked),
      row.("/outside", "AWAY", "x", marked),
      row.("/outside", "EVIL2", "hub/bait", marked),
      row.("/mine", "HUB", "hub", %{}),
      row.("/mine", "STEP", "hub/step", %{})
    ]

    for rows <- [rows, Enum.reverse(rows)] do
      stamped =
        rows
        |> Shuttle.Threads.put_board_orchestrators(%{
          "HUB" => "/mine",
          "STEP" => "/mine",
          "AWAY" => "/mine"
        })
        |> Map.new(&{&1.fiber["uid"], &1[:orchestrator]})

      assert stamped["STEP"] == "HUB"
      assert stamped["EVIL2"] == "EVIL"
    end
  end

  test "a store marked notes only while the daemon runs gives up its addresses",
       %{host: host, outside: outside} do
    list!([host, outside])
    note(outside, "later", "status: open")
    poller = poller!()
    assert :sys.get_state(poller).fiber_store_cache == %{"later" => outside}

    list!([host], [outside])
    sync_poll_cycle!(poller)
    assert :sys.get_state(poller).fiber_store_cache == %{}

    note(outside, "later", "id: 01M9MZMCMDWD6J6A9KMNNRWJDQ\nstatus: open")
    note(host, "later")
    for _ <- 1..2, do: sync_poll_cycle!(poller)
    assert started() == [FiberUid.session("later")]
  end

  describe "the stores the daemon reads" do
    defp linked_stores!(dir, links, n) do
      for i <- 1..n do
        File.mkdir_p!(Path.join(dir, "s#{i}/.felt"))
        File.ln_s!(Path.join(dir, "s#{i}/.felt"), Path.join(links, "l#{i}"))
      end
    end

    test "gain none through links in a notes-only store, and change with its mark",
         %{host: host, outside: outside} do
      linked_stores!(outside, Path.join(outside, ".felt"), 3)
      list!([host], [outside])
      assert FeltStores.configured_stores() == [host, outside]

      list!([host, outside])
      assert length(FeltStores.configured_stores()) == 5

      list!([host], [outside])
      assert FeltStores.configured_stores() == [host, outside]
    end

    test "gain none through links in a notes-only clone inside the owner's store",
         %{host: host, outside: outside} do
      clone = Path.join(host, ".felt/shared")
      File.mkdir_p!(Path.join(clone, ".felt"))
      linked_stores!(outside, clone, 3)
      mount!(outside, host, "mounted")
      list!([host], [clone])
      assert FeltStores.configured_stores() == [host, clone, outside]
    end

    test "leave out a notes-only store whose .felt is a link, and say so",
         %{host: host, outside: outside} do
      elsewhere = Path.join(outside, "elsewhere")
      File.mkdir_p!(elsewhere)
      File.rm_rf!(Path.join(outside, ".felt"))
      File.ln_s!(elsewhere, Path.join(outside, ".felt"))
      list!([host], [outside])
      assert FeltStores.configured_stores() == [host]
      assert %{path: outside, reason: "linked_felt"} in FeltStores.excluded_stores()

      fiber = %{"path" => Path.join(elsewhere, "x/x.md")}
      assert {:error, {:notes_only, _}} = FeltStores.check_starts_work(fiber)
    end
  end

  test "a role charter that links to a kernel file is passed over",
       %{host: host, outside: outside} do
    # Regular and empty by its stat, with contents all the same.
    charter = Path.join(host, ".felt/roles/editor/editor.md")
    File.mkdir_p!(Path.dirname(charter))
    File.ln_s!("/proc/self/status", charter)

    # The store's own charter would win over a mount's.
    mount!(outside, host)
    write_fiber(outside, "roles/editor", "---\nname: Editor\nvoice: alba\n---\n")

    voices = Shuttle.Speaker.voices(bank: "/nonexistent", stores: fn -> [host] end)
    assert Enum.find(voices, &(&1.name == "alba")).role == "editor"
  end
end
