defmodule ShuttleWeb.FiberDocumentsControllerTest do
  use ExUnit.Case, async: true
  import Shuttle.Test.ForwardStub
  import Shuttle.Test.ApiConn
  alias Shuttle.Test.StubGetFileClient
  import Phoenix.ConnTest
  import Plug.Conn

  @endpoint ShuttleWeb.Endpoint

  alias Shuttle.{Remote, RemoteFiberRegistry}

  # Deterministic HTTP stub for the cross-host composite test: scripts the
  # remote daemon's `/api/v1/fibers?shuttle=true` response so the local
  # RemoteFiberRegistry caches a known feed without a real tunnel.
  defmodule StubFiberClient do
    @behaviour Shuttle.RemoteRegistry.Client
    use Agent

    def start_link(_ \\ []), do: Agent.start_link(fn -> %{} end, name: __MODULE__)
    def set(url, response), do: Agent.update(__MODULE__, &Map.put(&1, url, response))

    @impl true
    def get(url, _timeout_ms), do: Agent.get(__MODULE__, &Map.get(&1, url, {:error, :not_set}))
  end

  # The same scripted responses from an owner that serves an etag: `{etag, body}`.
  defmodule StubEtagClient do
    @behaviour Shuttle.RemoteRegistry.Client

    @impl true
    def get(_url, _timeout_ms), do: {:error, :unconditional}

    @impl true
    def get(url, _headers, timeout_ms) do
      {etag, body} = StubFiberClient.get(url, timeout_ms)
      {:ok, 200, [{"etag", etag}], body}
    end
  end

  defmodule DocumentRunner do
    @behaviour Shuttle.Runner
    # Document tests have no OS workers; process fallback must not import
    # sessions from the operator's tmux servers into the test's host world.
    def cmd("ps", _args, _opts), do: {"", 0}
    def cmd(command, args, opts), do: Shuttle.Runner.Default.cmd(command, args, opts)
  end

  # DocumentRunner whose poll-cycle store listing (the widened `shuttle ls`
  # projection, run from the poll's Task rather than the Poller's own boot)
  # obeys the file named by the scoped `FIBER_DOCUMENTS_LISTING_CONTROL`:
  # `hold` waits until it says otherwise, holding a booted Poller's cache cold;
  # `fail` refuses the listing; anything else, or no file, lists.
  defmodule ControlledListingRunner do
    @behaviour Shuttle.Runner

    def cmd(command, args, opts) do
      if "--json-field" in args and Process.get(:"$callers", []) != [] do
        listing(Shuttle.Env.get("FIBER_DOCUMENTS_LISTING_CONTROL"), command, args, opts)
      else
        DocumentRunner.cmd(command, args, opts)
      end
    end

    defp listing(control, command, args, opts) do
      case File.read(control) do
        {:ok, "hold"} ->
          Process.sleep(10)
          listing(control, command, args, opts)

        {:ok, "fail"} ->
          {"listing refused", 1}

        _ ->
          DocumentRunner.cmd(command, args, opts)
      end
    end
  end

  setup do
    root =
      Path.join(
        System.tmp_dir!(),
        "shuttle-fiber-documents-controller-#{System.unique_integer([:positive])}"
      )

    store = Path.join(root, "loom")
    File.mkdir_p!(store)

    Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
    Shuttle.Test.Env.put_env("SHUTTLE_HOST", "test-host")
    Shuttle.Test.Env.start_scoped!({Shuttle.FiberIndex, name: nil})

    on_exit(fn -> File.rm_rf(root) end)

    {:ok, store: store}
  end

  test "GET /api/v1/fibers returns daemon-local felt JSON with path metadata", %{store: store} do
    write_fiber!(store, "tests/document", """
    ---
    name: Document route
    status: active
    tags:
      - shuttle
    shuttle:
      enabled: true
      host: test-host
    ---

    Body.
    """)

    File.write!(
      Path.join([store, ".felt", "tests", "document", "report.html"]),
      "<p>report</p>\n"
    )

    # report_path is `dirname(felt.path)/report.html` — felt's carried path is
    # symlink-canonicalized (on macOS the tmp store's /var → /private/var), and
    # the panel serves it as an absolute path, so assert against that realpath.
    # `dir` is that same canonicalized directory: the base the panel resolves a
    # relative `:::{embed}` / image against, emitted for every fiber.
    report = real_report_path(store, "tests/document")
    dir = real_fiber_dir(store, "tests/document")

    conn = get(api_conn(), "/api/v1/fibers")

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["host"] == "test-host"
    assert body["felt_stores"] == [store]

    assert [
             %{
               "felt_store" => ^store,
               "path" => "tests/document/document.md",
               "dir" => ^dir,
               "report_path" => ^report,
               "fiber" => %{
                 "id" => "tests/document",
                 "name" => "Document route",
                 "status" => "active",
                 "shuttle" => %{"enabled" => true, "host" => "test-host"}
               }
             }
           ] = body["fibers"]

    refute Map.has_key?(hd(body["fibers"])["fiber"], "body")
  end

  test "GET /api/v1/fibers?fields=index keeps only each fiber's id, slug and name", %{
    store: store
  } do
    write_fiber!(store, "tests/indexed", """
    ---
    name: Indexed fiber
    status: active
    outcome: A long outcome the index never needs.
    ---

    Body.
    """)

    conn = get(api_conn(), "/api/v1/fibers?fields=index")

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["host"] == "test-host"
    assert [%{"fiber" => fiber} = row] = body["fibers"]
    assert Map.keys(row) == ["fiber"]
    assert fiber["name"] == "Indexed fiber"
    assert fiber["id"] == "tests/indexed"
    assert Map.keys(fiber) -- ["id", "slug", "name"] == []

    # Neither felt nor a store remains readable: a warm hit is memory-only.
    File.rm_rf!(Path.join(store, ".felt"))
    Shuttle.Test.Env.put_env("PATH", "")
    warm = get(api_conn(), "/api/v1/fibers?fields=index")
    assert warm.status == 200
    assert warm.resp_body == conn.resp_body
    [etag] = get_resp_header(warm, "etag")
    assert etag =~ ~r/^"[0-9a-f]{64}"$/

    unchanged =
      api_conn() |> put_req_header("if-none-match", etag) |> get("/api/v1/fibers?fields=index")

    assert unchanged.status == 304
    assert unchanged.resp_body == ""
    assert get_resp_header(unchanged, "etag") == [etag]

    changed =
      api_conn()
      |> put_req_header("if-none-match", ~s("other"))
      |> get("/api/v1/fibers?fields=index")

    assert changed.status == 200
    assert changed.resp_body == warm.resp_body
  end

  test "warming the index does not cache full metadata or body listings", %{store: store} do
    write_fiber!(store, "tests/live-list", "---\nname: First\n---\n\nFirst body.\n")
    first = get(api_conn(), "/api/v1/fibers?fields=index&body=true")
    assert [%{"fiber" => %{"name" => "First"} = fiber}] = Jason.decode!(first.resp_body)["fibers"]
    refute Map.has_key?(fiber, "body")

    write_fiber!(store, "tests/live-list", "---\nname: Second\n---\n\nSecond body.\n")
    assert get(api_conn(), "/api/v1/fibers?fields=index").resp_body == first.resp_body
    metadata = get(api_conn(), "/api/v1/fibers")
    assert [%{"fiber" => %{"name" => "Second"}}] = Jason.decode!(metadata.resp_body)["fibers"]
    content = get(api_conn(), "/api/v1/fibers?body=true")

    assert [%{"fiber" => %{"name" => "Second", "body" => "Second body."}}] =
             Jason.decode!(content.resp_body)["fibers"]
  end

  test "index projection preserves UID identity and deduplication through symlinked stores", %{
    store: store
  } do
    project = Path.join(Path.dirname(store), "project")
    uid = "01JZ0000000000000000000007"
    write_fiber!(project, "nested/item", "---\nid: #{uid}\nname: Linked\n---\n\nBody.\n")
    File.mkdir_p!(Path.join(store, ".felt"))
    File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "linked"]))

    full = get(api_conn(), "/api/v1/fibers") |> Map.fetch!(:resp_body) |> Jason.decode!()

    index =
      get(api_conn(), "/api/v1/fibers?fields=index") |> Map.fetch!(:resp_body) |> Jason.decode!()

    assert [%{"fiber" => %{"id" => ^uid, "slug" => "nested/item", "name" => "Linked"}}] =
             index["fibers"]

    assert index["fibers"] ==
             Enum.map(full["fibers"], fn row ->
               %{"fiber" => Map.take(row["fiber"], ["id", "slug", "name"])}
             end)
  end

  test "a store:path address opens the named store's fiber, and the index says which store holds each",
       %{store: store} do
    sibling = Path.join(Path.dirname(store), "project")
    write_fiber!(store, "notes/plan", "---\nname: Ours\n---\n")
    write_fiber!(sibling, "notes/plan", "---\nname: Theirs\n---\n")
    {_, 0} = System.cmd("git", ["init", "-q", store])

    for {name, dir} <- [{"loom", store}, {"pando", sibling}] do
      {_, 0} = System.cmd("git", ["-C", store, "config", "felt.store.#{name}", dir])
    end

    names = fn path ->
      %{"fibers" => rows} = get(api_conn(), path) |> Map.fetch!(:resp_body) |> Jason.decode!()
      Enum.map(rows, &{&1["fiber"]["store"], &1["fiber"]["name"]})
    end

    # Only a polled store is listed; any named one is read by address.
    assert names.("/api/v1/fibers?fields=index") == [{"loom", "Ours"}]
    assert names.("/api/v1/fibers/pando:notes/plan") == [{nil, "Theirs"}]
    assert names.("/api/v1/fibers/notes/plan") == [{nil, "Ours"}]

    # The answer's address is in the store that holds the fiber, polled or not.
    for stores <- [store, Enum.join([store, sibling], ",")] do
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", stores)

      assert {:ok, %{fibers: [%{felt_store: ^sibling, path: "notes/plan/plan.md"}]}} =
               Shuttle.FiberDocuments.get("pando:notes/plan")
    end

    assert {:ok, %{store: ^sibling, fiber_id: "notes/plan"}} =
             Shuttle.FeltStores.resolve_fiber("pando:notes/plan")

    assert {:error, :not_found} = Shuttle.FeltStores.resolve_fiber("pando:plan")
  end

  test "GET /api/v1/fibers?body=true still finds each fiber's report", %{store: store} do
    # `felt ls --body` omits the native `report_path` that the metadata listing
    # carries, so the body listing must find the report itself.
    write_fiber!(store, "tests/reported", """
    ---
    name: Reported
    status: open
    ---

    Body.
    """)

    File.write!(Path.join([store, ".felt", "tests", "reported", "report.html"]), "<p>r</p>\n")
    report = real_report_path(store, "tests/reported")

    conn = get(api_conn(), "/api/v1/fibers?body=true")

    assert conn.status == 200

    assert [%{"report_path" => ^report, "fiber" => %{"body" => "Body."}}] =
             Jason.decode!(conn.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers?body=true includes felt bodies", %{store: store} do
    write_fiber!(store, "tests/body", """
    ---
    name: Body route
    status: open
    ---

    Body text.
    """)

    conn = get(api_conn(), "/api/v1/fibers?body=true")

    assert conn.status == 200
    assert [%{"fiber" => %{"body" => "Body text."}}] = Jason.decode!(conn.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers?shuttle=true serves only this daemon's owned shuttle rows",
       %{store: store} do
    # Owned: shuttle block pinned to this daemon's host.
    write_fiber!(store, "tests/managed", """
    ---
    name: Managed
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    # Closed constitutions still belong on the Shuttle board: their
    # lifecycle state is awaiting/reviewable, not "invisible".
    write_fiber!(store, "tests/closed-oneshot", """
    ---
    name: Closed oneshot
    status: closed
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    # Owned by ANOTHER host: physically rooted here (so it lands in the local
    # walk / document cache) but pinned to a peer. Slice 7: the owner-only feed
    # never serves a peer's fiber — it belongs to that host's feed, and a viewer
    # concatenates owners' answers rather than merging a mirror copy.
    write_fiber!(store, "tests/elsewhere", """
    ---
    name: Owned elsewhere
    status: active
    shuttle:
      kind: oneshot
      host: other-host
    ---

    Body.
    """)

    # Unowned: a shuttle block with no host:. Detected (it has a block) but not
    # considered — it names no daemon, so no daemon's feed claims it.
    write_fiber!(store, "tests/unowned", """
    ---
    name: Unowned draft
    status: open
    shuttle:
      kind: oneshot
    ---

    Body.
    """)

    write_fiber!(store, "tests/plain", """
    ---
    name: Plain todo
    status: open
    due: 2026-01-01
    ---

    Body.
    """)

    # Unfiltered: every fiber comes back (the content/search reader path).
    all = get(api_conn(), "/api/v1/fibers")
    assert all.status == 200

    all_names =
      Jason.decode!(all.resp_body)["fibers"]
      |> Enum.map(& &1["fiber"]["name"])
      |> Enum.sort()

    assert all_names == [
             "Closed oneshot",
             "Managed",
             "Owned elsewhere",
             "Plain todo",
             "Unowned draft"
           ]

    # shuttle=true: the rows this daemon owns (shuttle block + host == own),
    # plus ownerless `due:` cards and `cycle` fibers admitted by the union.
    # "Owned elsewhere" and "Unowned draft" name an owner (a peer, and nobody)
    # so they stay out. Served from the poller's warm document cache.
    warm_poller!(store)
    only = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert only.status == 200

    owner_names =
      only.resp_body
      |> Jason.decode!()
      |> Map.fetch!("fibers")
      |> Enum.map(& &1["fiber"]["name"])
      |> Enum.sort()

    assert owner_names == ["Closed oneshot", "Managed", "Plain todo"]

    # The owner feed takes precedence over fields=index without body=true.
    owner_index = get(api_conn(), "/api/v1/fibers?shuttle=true&fields=index")

    assert Jason.decode!(owner_index.resp_body)["fibers"] ==
             Jason.decode!(only.resp_body)["fibers"]

    # With both flags, the direct owned projection is selected, not the
    # all-fiber cache or a body listing.
    projected = get(api_conn(), "/api/v1/fibers?shuttle=true&body=true&fields=index")
    rows = Jason.decode!(projected.resp_body)["fibers"]
    assert Enum.sort(Enum.map(rows, & &1["fiber"]["name"])) == owner_names

    assert Enum.all?(rows, fn row ->
             Map.keys(row) == ["fiber"] and Map.keys(row["fiber"]) -- ["id", "slug", "name"] == []
           end)
  end

  test "GET /api/v1/fibers?shuttle=true stamps live runtime from the poller",
       %{store: store} do
    uid = "01KVRTNM000000000000000000"
    session = "live-#{uid}-shuttle"

    write_fiber!(store, "tests/live", """
    ---
    id: #{uid}
    name: Live worker
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    # Warm the cache from disk, THEN layer the running worker on top (preserving
    # the warmed document_cache) so the owner feed stamps serve-time runtime.
    poller = warm_poller!(store)
    now = DateTime.utc_now()

    replace_and_publish!(poller, fn state ->
      %{
        state
        | running:
            Map.put(state.running, uid, %{
              fiber_id: "tests/live",
              pid: self(),
              uid: uid,
              session: session,
              agent_id: "codex",
              started_at: now,
              last_activity_at: now
            })
      }
    end)

    conn = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert conn.status == 200

    entry =
      conn.resp_body
      |> Jason.decode!()
      |> Map.fetch!("fibers")
      |> Enum.find(&(&1["fiber"]["slug"] == "tests/live"))

    assert entry["runtime"]["tmux_session"] == session
    assert entry["runtime"]["agent"] == "codex"
  end

  test "both feeds keep their ETags while a working worker's events move, and change on its phase",
       %{store: store} do
    uid = "01KVRTNM000000000000000002"

    write_fiber!(store, "tests/busy", """
    ---
    id: #{uid}
    name: Busy worker
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    poller = warm_poller!(store)
    now = DateTime.utc_now()

    replace_and_publish!(poller, fn state ->
      %{
        state
        | running:
            Map.put(state.running, uid, %{
              fiber_id: "tests/busy",
              pid: self(),
              uid: uid,
              session: "busy-#{uid}-shuttle",
              session_uuid: "busy-session",
              agent_id: "claude",
              started_at: now,
              last_activity_at: now
            })
      }
    end)

    began = System.system_time(:millisecond) - 60_000

    etags = fn last_event_at, phase ->
      Shuttle.Test.Env.put_app_env(:waiting_phases_source, fn ->
        %{"busy-session" => %{last_event_at: last_event_at, phase: phase, since: began}}
      end)

      for path <- ["/api/v1/fibers?shuttle=true", "/api/v1/fibers/composite"] do
        conn = get(api_conn(), path)
        assert conn.status == 200
        get_resp_header(conn, "etag")
      end
    end

    working = etags.(began + 1_000, "working")
    assert etags.(began + 30_000, "working") == working
    refute etags.(began + 30_000, "waiting") == working
  end

  test "GET /api/v1/fibers?shuttle=true serves the warm poller cache with runtime AND held overlays",
       %{store: store} do
    # This fiber is NEVER written to disk: only the poller's in-memory document
    # cache can produce it. If the endpoint fell through to the live `felt ls`
    # path the row would be absent and this test would fail — its presence proves
    # the warm cache was served. The cache pre-stamps `runtime` (a running
    # worker); the controller layers `held` (a boot-quarantine-parked launch) on
    # top. Asserting BOTH overlays proves the controller applies `put_held` over
    # the cached, already-runtime-stamped rows without re-stamping runtime.
    uid = "01KVRTNM000000000000000001"
    session = "shuttle-tests-live"

    entry = %{
      felt_store: store,
      path: "tests/live/live.md",
      fiber: %{
        "id" => "tests/live",
        "slug" => "tests/live",
        "uid" => uid,
        "name" => "Live worker",
        "status" => "active",
        "shuttle" => %{"kind" => "oneshot", "host" => "test-host"}
      }
    }

    now = DateTime.utc_now()
    {poller, original_state} = start_or_reuse_poller(store)

    # Let the Poller's boot poll (`schedule_tick(0)` in init/1) SETTLE before we
    # inject: that poll rebuilds `document_cache` from disk (where "tests/live"
    # does not exist) and would wipe the row below. Once it has settled the next
    # tick is 600s away, so the injected cache survives deterministically.
    wait_until(fn -> :sys.get_state(poller).document_cache_ready end)

    replace_and_publish!(poller, fn state ->
      %{
        state
        | own_host_id: "test-host",
          document_cache_ready: true,
          document_cache: %{uid => %{modified_at: "m1", entry: entry}},
          document_fiber_index:
            Shuttle.Poller.DocumentCache.index(%{uid => %{modified_at: "m1", entry: entry}}),
          running:
            Map.put(state.running, uid, %{
              fiber_id: "tests/live",
              pid: self(),
              uid: uid,
              session: session,
              agent_id: "codex",
              started_at: now,
              last_activity_at: now
            }),
          parked_launches: %{uid => %{fiber_id: "tests/live", uid: uid, parked_at: now}}
      }
    end)

    restore_poller_on_exit(poller, original_state)

    conn = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert conn.status == 200

    row =
      conn.resp_body
      |> Jason.decode!()
      |> Map.fetch!("fibers")
      |> Enum.find(&(&1["fiber"]["slug"] == "tests/live"))

    assert row, "warm-cache row was not served — the endpoint fell through to the live path"

    # Runtime overlay: already stamped by the cache (not re-applied by the controller).
    assert row["runtime"]["tmux_session"] == session
    assert row["runtime"]["agent"] == "codex"

    # Held overlay: applied by the controller on top of the cached rows.
    assert row["held"] == true
    assert is_integer(row["held_since"])
  end

  test "GET /api/v1/fibers?shuttle=true serves an empty cold-cache feed, never the live path",
       %{store: store} do
    # The poller is up but its document cache is NOT ready (no poll has warmed
    # it). Serve-from-cache-ALWAYS: the endpoint returns a 200 with an empty
    # feed and `cache.state == "cold"` — it must NOT fall through to a live
    # `felt ls` (which would stall on a slow filesystem). The on-disk fiber is
    # therefore ABSENT until the poll warms the cache.
    write_fiber!(store, "tests/cold", """
    ---
    name: Cold fallback
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    {poller, original_state} = start_or_reuse_poller(store)

    # Wait out the boot poll, THEN force the cache cold — otherwise that poll
    # could settle after our injection and flip `document_cache_ready` back to
    # true. Post-settle, the next tick is 600s away, so cold sticks.
    wait_until(fn -> :sys.get_state(poller).document_cache_ready end)

    # A cold daemon with no feed persisted from before its boot.
    replace_and_publish!(poller, fn state ->
      %{
        state
        | own_host_id: "test-host",
          document_cache_ready: false,
          document_cache: %{},
          document_fiber_index: %{},
          local_feed: []
      }
    end)

    restore_poller_on_exit(poller, original_state)

    conn = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert conn.status == 200

    body = Jason.decode!(conn.resp_body)
    assert body["fibers"] == []
    assert body["cache"]["state"] == "cold"
    refute "Cold fallback" in Enum.map(body["fibers"], & &1["fiber"]["name"])

    # A cold feed emits NO etag (cold and warm-empty stamp identical `[]`
    # entries; an etag would let a zero-fiber host 304 forever with state pinned
    # "cold"). The cache block still rides the x-shuttle-cache header.
    assert get_resp_header(conn, "etag") == []
    assert [cache_header] = get_resp_header(conn, "x-shuttle-cache")
    assert Jason.decode!(cache_header)["state"] == "cold"
  end

  test "a restarted daemon serves its last warm local rows, stale, until the cache warms",
       %{store: store} do
    write_fiber!(store, "tests/remembered", owned_fiber("Before restart"))

    # A warm daemon writes its owner feed to disk.
    poller = warm_poller!(store)
    feed_file = Path.join([Shuttle.data_dir(), "local-fibers", "test-host.json"])
    wait_until(fn -> File.exists?(feed_file) end)
    GenServer.stop(poller)

    # While it is down the fiber changes, and the restarted daemon's listing is
    # held, so its cache stays cold.
    write_fiber!(store, "tests/remembered", owned_fiber("After restart"))
    control = listing_control!(store, "hold")
    poller = restart_poller!(store)

    # Cold: the board keeps the remembered row, its origin marked stale.
    cold = get(api_conn(), "/api/v1/fibers/composite").resp_body |> Jason.decode!()
    assert names(cold) == ["Before restart"]
    assert [%{"origin" => "test-host"}] = cold["fibers"]

    assert %{
             "kind" => "local",
             "stale" => true,
             "fiber_count" => 1,
             "cache" => %{"state" => "cold"}
           } =
             cold["origins"]["test-host"]

    # The owner feed carries the same rows, marked cold and without an etag.
    owner = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert get_resp_header(owner, "etag") == []
    owner_body = Jason.decode!(owner.resp_body)
    assert owner_body["cache"]["state"] == "cold"
    assert names(owner_body) == ["Before restart"]

    # Nothing dispatch reads holds them: the document cache is empty, and a
    # reader that does not ask for last-known rows sees none.
    assert :sys.get_state(poller).document_cache == %{}
    assert {:ok, %{fibers: []}} = Shuttle.Poller.cached_fiber_documents([])

    # The cache warms and its fresh rows replace the remembered ones.
    File.write!(control, "list")
    wait_until(fn -> :sys.get_state(poller, :infinity).document_cache_ready end)

    warm = get(api_conn(), "/api/v1/fibers/composite").resp_body |> Jason.decode!()
    assert names(warm) == ["After restart"]
    assert %{"stale" => false, "fiber_count" => 1} = warm["origins"]["test-host"]
    wait_until(fn -> File.read!(feed_file) =~ "After restart" end)
  end

  test "a failed first listing keeps the remembered rows, on the board and on disk, until one succeeds",
       %{store: store} do
    write_fiber!(store, "tests/remembered", owned_fiber("Before restart"))

    poller = warm_poller!(store)
    feed_file = Path.join([Shuttle.data_dir(), "local-fibers", "test-host.json"])
    wait_until(fn -> File.exists?(feed_file) end)
    GenServer.stop(poller)

    write_fiber!(store, "tests/remembered", owned_fiber("After restart"))
    control = listing_control!(store, "fail")
    poller = restart_poller!(store)
    Shuttle.Test.PollerHelpers.await_boot_cycle!(poller)

    # The first poll ran, and its listing failed: nothing was observed.
    state = :sys.get_state(poller, :infinity)
    assert state.document_cache_refreshed_at == nil

    body = get(api_conn(), "/api/v1/fibers/composite").resp_body |> Jason.decode!()
    assert names(body) == ["Before restart"]
    assert %{"stale" => true, "fiber_count" => 1} = body["origins"]["test-host"]
    assert File.read!(feed_file) =~ "Before restart"

    # Remembered rows are not observed: the owner feed serves them cold, with
    # no etag, though the failed listing left the cache "partial".
    owner = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert get_resp_header(owner, "etag") == []
    assert %{"cache" => %{"state" => "cold"}} = owner_body = Jason.decode!(owner.resp_body)
    assert names(owner_body) == ["Before restart"]

    # A listing succeeds: its rows replace the remembered ones, and the disk.
    File.write!(control, "list")
    send(poller, :run_poll_cycle)

    wait_until(fn ->
      :sys.get_state(poller, :infinity).document_cache_refreshed_at != nil
    end)

    body = get(api_conn(), "/api/v1/fibers/composite").resp_body |> Jason.decode!()
    assert names(body) == ["After restart"]
    assert %{"stale" => false} = body["origins"]["test-host"]
    wait_until(fn -> File.read!(feed_file) =~ "After restart" end)
  end

  test "a local feed write that fails is retried by a later publication", %{store: store} do
    write_fiber!(store, "tests/remembered", owned_fiber("Written late"))

    # The feed's directory cannot be created: a file stands where it belongs.
    data = Path.join(Path.dirname(store), "data")
    Shuttle.Test.Env.put_env("SHUTTLE_DATA_DIR", data)
    blocker = Path.join(data, "local-fibers")
    File.mkdir_p!(data)
    File.write!(blocker, "not a directory")

    poller = warm_poller!(store)
    wait_until(fn -> Shuttle.Poller.LocalFeed.idle?("test-host") end)
    assert File.regular?(blocker)

    # The disk recovers; the next poll publishes again and the write lands.
    File.rm!(blocker)
    send(poller, :run_poll_cycle)
    feed_file = Path.join(blocker, "test-host.json")
    wait_until(fn -> File.exists?(feed_file) and File.read!(feed_file) =~ "Written late" end)
  end

  test "GET /api/v1/fibers?shuttle=true sets an etag and answers If-None-Match with 304",
       %{store: store} do
    uid = "01KVRTNM000000000000000ET1"

    entry = %{
      felt_store: store,
      path: "tests/etag/etag.md",
      fiber: %{
        "id" => "tests/etag",
        "slug" => "tests/etag",
        "uid" => uid,
        "name" => "Etag fiber",
        "status" => "active",
        "shuttle" => %{"kind" => "oneshot", "host" => "test-host"}
      }
    }

    {poller, original_state} = start_or_reuse_poller(store)
    wait_until(fn -> :sys.get_state(poller).document_cache_ready end)

    replace_and_publish!(poller, fn state ->
      %{
        state
        | own_host_id: "test-host",
          document_cache_ready: true,
          document_cache: %{uid => %{modified_at: "m1", entry: entry}},
          document_fiber_index:
            Shuttle.Poller.DocumentCache.index(%{uid => %{modified_at: "m1", entry: entry}})
      }
    end)

    restore_poller_on_exit(poller, original_state)

    # First fetch: 200 with an etag header.
    conn = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert conn.status == 200
    assert [etag] = get_resp_header(conn, "etag")
    assert etag != ""

    # Conditional re-fetch with the SAME etag: 304, empty body, etag echoed.
    conn304 =
      api_conn()
      |> put_req_header("if-none-match", etag)
      |> get("/api/v1/fibers?shuttle=true")

    assert conn304.status == 304
    assert conn304.resp_body == ""
    # The 304 (no body) still carries the cache block so the client's
    # refreshed_at/state don't freeze across a run of 304s.
    assert [cache_header] = get_resp_header(conn304, "x-shuttle-cache")
    assert Jason.decode!(cache_header)["state"] == "fresh"

    # A stale etag still gets the full 200 feed.
    conn_stale =
      api_conn()
      |> put_req_header("if-none-match", ~s("deadbeef"))
      |> get("/api/v1/fibers?shuttle=true")

    assert conn_stale.status == 200

    assert [%{"fiber" => %{"slug" => "tests/etag"}}] =
             Jason.decode!(conn_stale.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers?shuttle=true etag changes when the feed content changes",
       %{store: store} do
    uid = "01KVRTNM000000000000000ET2"

    base = %{
      felt_store: store,
      path: "tests/etag2/etag2.md",
      fiber: %{
        "id" => "tests/etag2",
        "slug" => "tests/etag2",
        "uid" => uid,
        "name" => "Before",
        "status" => "active",
        "shuttle" => %{"kind" => "oneshot", "host" => "test-host"}
      }
    }

    {poller, original_state} = start_or_reuse_poller(store)
    wait_until(fn -> :sys.get_state(poller).document_cache_ready end)

    replace_and_publish!(poller, fn state ->
      %{
        state
        | own_host_id: "test-host",
          document_cache_ready: true,
          document_cache: %{uid => %{modified_at: "m1", entry: base}},
          document_fiber_index:
            Shuttle.Poller.DocumentCache.index(%{uid => %{modified_at: "m1", entry: base}})
      }
    end)

    restore_poller_on_exit(poller, original_state)

    conn1 = get(api_conn(), "/api/v1/fibers?shuttle=true")
    [etag1] = get_resp_header(conn1, "etag")

    changed = put_in(base.fiber["name"], "After")

    replace_and_publish!(poller, fn state ->
      cache = %{uid => %{modified_at: "m2", entry: changed}}

      %{
        state
        | document_cache: cache,
          document_fiber_index: Shuttle.Poller.DocumentCache.index(cache)
      }
    end)

    conn2 = get(api_conn(), "/api/v1/fibers?shuttle=true")
    [etag2] = get_resp_header(conn2, "etag")

    assert etag1 != etag2
  end

  test "entries_for_fiber reads report_path from the felt field without stat'ing",
       %{store: store} do
    # The owner-feed build path (:field): a candidate row carrying a non-empty
    # native `report_path` yields an entry with `:report_path` set, even though
    # NO report.html exists on disk — proving the list path trusts the field and
    # never stats. A row WITHOUT the field yields no report_path (again, no stat
    # discovers a non-existent file).
    dir = Path.join([store, ".felt", "tests", "reported"])
    File.mkdir_p!(dir)
    fiber_path = Path.join(dir, "reported.md")

    with_field = %{
      "id" => "tests/reported",
      "name" => "Reported",
      "path" => fiber_path,
      "report_path" => "tests/reported/report.html",
      "shuttle" => %{"host" => "test-host"}
    }

    assert [entry] = Shuttle.FiberDocuments.entries_for_fiber(store, with_field)
    assert entry.report_path == Path.join(dir, "report.html")
    refute File.exists?(entry.report_path)

    without_field = Map.delete(with_field, "report_path")
    assert [bare] = Shuttle.FiberDocuments.entries_for_fiber(store, without_field)
    refute Map.has_key?(bare, :report_path)
  end

  test "GET /api/v1/fibers canonicalizes ids through symlinked stores", %{store: store} do
    # Build the shapepipe shape: loom's `.felt/shapepipe` is a symlink into a
    # separate project store. `felt ls` walks loom and reports the traversal id
    # `shapepipe/review-ngmix`, but the realpath lands in the project store where
    # the slug is `review-ngmix` — which is also how /state keys the runtime.
    # The endpoint must emit the canonical (project-relative) id so the kanban
    # join matches, while keeping `path` store-relative for file access.
    root = Path.dirname(store)
    project = Path.join(root, "shapepipe")

    write_fiber!(project, "review-ngmix", """
    ---
    name: Ngmix review
    status: active
    shuttle:
      enabled: true
      host: test-host
    ---

    Body.
    """)

    File.mkdir_p!(Path.join(store, ".felt"))
    File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "shapepipe"]))

    conn = get(api_conn(), "/api/v1/fibers")
    assert conn.status == 200

    entry =
      Jason.decode!(conn.resp_body)["fibers"]
      |> Enum.find(&(&1["fiber"]["name"] == "Ngmix review"))

    assert entry["fiber"]["id"] == "review-ngmix"
    assert entry["path"] == "shapepipe/review-ngmix/review-ngmix.md"
    assert entry["felt_store"] == store
  end

  test "GET /api/v1/fibers serves the flat symlinked-substore root (lightcone shape)",
       %{store: store} do
    # The case the old `entry_point`-guessing path-deriver got WRONG. loom's
    # `.felt/lightcone` symlinks into a project store whose ROOT fiber is FLAT —
    # `lightcone.md` directly in `.felt/`, not `lightcone/lightcone.md`. felt's
    # traversal id is `lightcone/lightcone` (served-store prefix), but the file
    # is flat. The old deriver produced `lightcone/lightcone/lightcone.md` (a
    # path that does not exist) and a `report.html` one directory too deep. The
    # leaf shape is now READ from felt's carried path, so both come out right.
    root = Path.dirname(store)
    project = Path.join(root, "lightcone")

    # Flat root fiber: the .md lives directly under the project's .felt/.
    File.mkdir_p!(Path.join(project, ".felt"))

    File.write!(Path.join([project, ".felt", "lightcone.md"]), """
    ---
    name: Lightcone root
    status: active
    shuttle:
      enabled: true
      host: test-host
    ---

    Body.
    """)

    File.write!(Path.join([project, ".felt", "report.html"]), "<p>flat report</p>\n")

    File.mkdir_p!(Path.join(store, ".felt"))
    File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "lightcone"]))

    conn = get(api_conn(), "/api/v1/fibers")
    assert conn.status == 200

    entry =
      Jason.decode!(conn.resp_body)["fibers"]
      |> Enum.find(&(&1["fiber"]["name"] == "Lightcone root"))

    # Wire path stays served-store-relative and FLAT — the served file at
    # `<store>/.felt/lightcone/lightcone.md` (via the symlink) actually exists.
    assert entry["path"] == "lightcone/lightcone.md"
    assert File.exists?(Path.join([store, ".felt", entry["path"]]))

    # report.html is the sibling of the flat .md in the real project store, NOT
    # one directory deeper. Asserted via the realpath felt carries.
    {realdir, 0} = System.cmd("realpath", [Path.join(project, ".felt")])
    expected_report = Path.join(String.trim(realdir), "report.html")
    assert entry["report_path"] == expected_report
    assert File.exists?(entry["report_path"])
  end

  test "GET /api/v1/fibers survives stray non-fiber .md files in a store", %{store: store} do
    # A store with a SPEC.md (no frontmatter) makes `felt ls` print a stderr
    # warning while still emitting valid JSON on stdout. Folding stderr into
    # stdout used to corrupt the JSON and 500 the whole endpoint.
    write_fiber!(store, "tests/real", """
    ---
    name: Real fiber
    status: active
    ---

    Body.
    """)

    File.write!(Path.join([store, ".felt", "SPEC.md"]), "no frontmatter here\n")

    conn = get(api_conn(), "/api/v1/fibers")
    assert conn.status == 200
    fibers = Jason.decode!(conn.resp_body)["fibers"]
    assert Enum.any?(fibers, &(&1["fiber"]["name"] == "Real fiber"))
  end

  test "GET /api/v1/fibers/:id resolves a single fiber by canonical id (fast path)",
       %{store: store} do
    write_fiber!(store, "tests/single", """
    ---
    name: Single fiber
    status: active
    shuttle:
      enabled: true
      host: test-host
    ---

    Body text.
    """)

    File.write!(Path.join([store, ".felt", "tests", "single", "report.html"]), "<p>report</p>\n")

    File.write!(
      Path.join([store, ".felt", "tests", "single", "artifact.html"]),
      "<p>artifact</p>\n"
    )

    report = Path.join(real_fiber_dir(store, "tests/single"), "artifact.html")

    conn = get(api_conn(), "/api/v1/fibers/tests/single")

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["host"] == "test-host"

    assert [
             %{
               "felt_store" => ^store,
               "path" => "tests/single/single.md",
               "report_path" => ^report,
               "fiber" => %{"id" => "tests/single", "name" => "Single fiber"}
             }
           ] = body["fibers"]

    # Default omits the body (metadata-only, like the locate path).
    refute Map.has_key?(hd(body["fibers"])["fiber"], "body")
  end

  test "GET /api/v1/fibers emits frontmatter ULID as the logical fiber id", %{store: store} do
    ulid = "01JZ0000000000000000000000"

    write_fiber!(store, "tests/ulid", """
    ---
    id: #{ulid}
    name: ULID fiber
    status: active
    shuttle:
      enabled: true
      host: test-host
    ---

    Body.
    """)

    conn = get(api_conn(), "/api/v1/fibers")
    assert conn.status == 200

    assert [
             %{
               "path" => "tests/ulid/ulid.md",
               "fiber" => %{
                 "id" => ^ulid,
                 "slug" => "tests/ulid",
                 "name" => "ULID fiber"
               }
             }
           ] = Jason.decode!(conn.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers/:id resolves frontmatter ULIDs and migration-era slugs",
       %{store: store} do
    ulid = "01JZ0000000000000000000001"

    write_fiber!(store, "tests/ulid-show", """
    ---
    id: #{ulid}
    name: ULID show
    status: active
    shuttle:
      enabled: true
      host: test-host
    ---

    Body.
    """)

    by_ulid = get(api_conn(), "/api/v1/fibers/#{ulid}")
    assert by_ulid.status == 200

    assert [
             %{
               "path" => "tests/ulid-show/ulid-show.md",
               "fiber" => %{"id" => ^ulid, "slug" => "tests/ulid-show"}
             }
           ] = Jason.decode!(by_ulid.resp_body)["fibers"]

    by_slug = get(api_conn(), "/api/v1/fibers/tests/ulid-show")
    assert by_slug.status == 200

    assert [
             %{
               "path" => "tests/ulid-show/ulid-show.md",
               "fiber" => %{"id" => ^ulid, "slug" => "tests/ulid-show"}
             }
           ] = Jason.decode!(by_slug.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers/:id reads a polled ULID through its slug, and checks the answer",
       %{store: store} do
    polled = "01JZ0000000000000000000002"
    other = "01JZ0000000000000000000003"
    stale = "01JZ0000000000000000000004"

    for {slug, uid} <- [{"tests/by-slug", polled}, {"tests/other", other}, {"tests/stale", stale}] do
      write_fiber!(store, slug, """
      ---
      id: #{uid}
      name: #{slug}
      status: active
      shuttle:
        enabled: true
        host: test-host
      ---

      Body of #{slug}.
      """)
    end

    warm_poller!(store)
    assert {_store, "tests/by-slug"} = Shuttle.FiberAddresses.lookup(polled)
    log = install_logging_felt!(store)

    conn = get(api_conn(), "/api/v1/fibers/#{polled}?body=true")

    assert [%{"fiber" => %{"id" => ^polled, "body" => "Body of tests/by-slug."}}] =
             Jason.decode!(conn.resp_body)["fibers"]

    assert File.read!(log) == "show tests/by-slug -j\n"

    # A stale slug answers with another fiber's UID; the read falls through to
    # the UID itself rather than serving the wrong document.
    Shuttle.FiberAddresses.put_polled(%{stale => {store, "tests/other"}})

    File.write!(log, "")
    conn = get(api_conn(), "/api/v1/fibers/#{stale}?body=true")

    assert [%{"fiber" => %{"id" => ^stale, "body" => "Body of tests/stale."}}] =
             Jason.decode!(conn.resp_body)["fibers"]

    assert File.read!(log) == "show tests/other -j\nshow #{stale} -j\n"
  end

  test "GET /api/v1/fibers/:id reads an unpolled ULID through the slug its first read found",
       %{store: store} do
    uid = "01JZ0000000000000000000005"

    write_fiber!(store, "tests/unpolled", """
    ---
    id: #{uid}
    name: Unpolled
    status: open
    ---

    Unpolled body.
    """)

    log = install_logging_felt!(store)

    # The second request is lowercase and still finds the learned address.
    for requested <- [uid, String.downcase(uid)] do
      conn = get(api_conn(), "/api/v1/fibers/#{requested}?body=true")

      assert [%{"fiber" => %{"id" => ^uid, "body" => "Unpolled body."}}] =
               Jason.decode!(conn.resp_body)["fibers"]
    end

    assert File.read!(log) == "show #{uid} -j\nshow tests/unpolled -j\n"
  end

  test "GET /api/v1/fibers/:id learns a symlinked fiber's traversal id, not its canonical slug",
       %{store: store} do
    uid = "01JZ0000000000000000000006"
    project = Path.join(Path.dirname(store), "shapepipe")

    write_fiber!(project, "review-ngmix", """
    ---
    id: #{uid}
    name: Ngmix review
    status: open
    ---

    Ngmix body.
    """)

    File.mkdir_p!(Path.join(store, ".felt"))
    File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "shapepipe"]))
    log = install_logging_felt!(store)

    for _ <- 1..2 do
      conn = get(api_conn(), "/api/v1/fibers/#{uid}?body=true")

      assert [%{"fiber" => %{"id" => ^uid, "slug" => "review-ngmix", "body" => "Ngmix body."}}] =
               Jason.decode!(conn.resp_body)["fibers"]
    end

    assert File.read!(log) == "show #{uid} -j\nshow shapepipe/review-ngmix -j\n"
  end

  test "GET /api/v1/fibers/:id?body=true includes the felt body alongside full metadata",
       %{store: store} do
    write_fiber!(store, "tests/single-body", """
    ---
    name: Single with body
    status: open
    ---

    The body content.
    """)

    conn = get(api_conn(), "/api/v1/fibers/tests/single-body?body=true")

    assert conn.status == 200

    # body=true returns the COMPLETE fiber — id + name + body — not a body-only
    # stub. `felt show -j` already carries the body, so the fast path resolves
    # the whole fiber and we keep the body rather than re-fetching it.
    assert [
             %{
               "fiber" => %{
                 "id" => "tests/single-body",
                 "name" => "Single with body",
                 "body" => "The body content."
               }
             }
           ] = Jason.decode!(conn.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers/:id?body=true resolves via the show fast path, not the whole-store scan",
       %{store: store} do
    # Regression guard for the body-read stall: the daemon must NOT pass `--body`
    # to `felt show`. That selector returns `{body, body_start_line}` with no
    # `id`, so the fast path can't build an entry and `get/2` falls through to
    # `scan_lookup` — a `felt ls --body` over every store that cost the live
    # endpoint 6-10s while felt itself answered in ~10ms. This fake felt emulates
    # BOTH felt JSON shapes faithfully:
    #
    #   * `show -j` (no --body) → full fiber JSON (id + path + body)  [fast path]
    #   * `show -j --body`      → `{body, body_start_line}`, NO id     [the trap]
    #   * `ls …`                → `[]`                                 [scan = miss]
    #
    # If the `--body` flag is ever reintroduced, the fast path misses, the scan
    # returns nothing, and the endpoint answers an empty fiber list — failing the
    # assertion below. With the correct `felt show -j` call the fiber and its
    # body come back from the first store.
    install_body_read_fake_felt!(store)

    conn = get(api_conn(), "/api/v1/fibers/tests/single-body?body=true")

    assert conn.status == 200

    assert [
             %{
               "fiber" => %{
                 "id" => "tests/single-body",
                 "body" => "The body content."
               }
             }
           ] = Jason.decode!(conn.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers/:id resolves a symlink-traversed fiber via the canonical id (scan fallback)",
       %{store: store} do
    # Mirror the list endpoint's shapepipe case: loom's `.felt/shapepipe` is a
    # symlink into a separate project store. felt's traversal id is
    # `shapepipe/review-ngmix`, but the canonical (project-relative) id is
    # `review-ngmix` — so `felt show review-ngmix` in the loom store misses and
    # the endpoint must fall back to scanning to match the canonical id.
    root = Path.dirname(store)
    project = Path.join(root, "shapepipe")

    write_fiber!(project, "review-ngmix", """
    ---
    name: Ngmix review
    status: active
    shuttle:
      enabled: true
      host: test-host
    ---

    Body.
    """)

    File.mkdir_p!(Path.join(store, ".felt"))
    File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "shapepipe"]))

    conn = get(api_conn(), "/api/v1/fibers/review-ngmix")
    assert conn.status == 200

    assert [
             %{
               "felt_store" => ^store,
               "path" => "shapepipe/review-ngmix/review-ngmix.md",
               "fiber" => %{"id" => "review-ngmix", "name" => "Ngmix review"}
             }
           ] = Jason.decode!(conn.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers/:id?body=true scans metadata only, then shows the match for its body",
       %{store: store} do
    # Every miss of the fast path runs the scan, so it must stay a metadata
    # listing: the fake answers `ls --body` with nothing, and serves the body
    # only from a `show` of the matched row's traversal id.
    install_scan_fake_felt!(store)

    conn = get(api_conn(), "/api/v1/fibers/01JZSCANNED000000000000000?body=true")

    assert conn.status == 200

    assert [
             %{
               "path" => "shapepipe/review-ngmix/review-ngmix.md",
               "fiber" => %{"id" => "01JZSCANNED000000000000000", "body" => "Scanned body."}
             }
           ] = Jason.decode!(conn.resp_body)["fibers"]
  end

  test "GET /api/v1/fibers/:id reports not-found on a non-Git store", %{store: store} do
    write_fiber!(store, "tests/present", """
    ---
    name: Present
    status: active
    ---

    Body.
    """)

    conn = get(api_conn(), "/api/v1/fibers/tests/absent")
    assert conn.status == 404
    assert Jason.decode!(conn.resp_body)["error"] == "fiber not found on test-host: tests/absent"
  end

  test "GET /api/v1/fibers/composite honors ETag and changes it when its body changes", %{
    store: store
  } do
    write_fiber!(
      store,
      "tests/etag",
      "---\nname: Before\nstatus: active\nshuttle:\n  host: test-host\n---\n"
    )

    warm_poller!(store)

    first = get(api_conn(), "/api/v1/fibers/composite")
    assert first.status == 200
    [etag] = get_resp_header(first, "etag")
    assert get_resp_header(first, "cache-control") == ["no-cache"]
    assert etag =~ ~r/^W\/\"[0-9a-f]{32}\"$/

    unchanged =
      api_conn() |> put_req_header("if-none-match", etag) |> get("/api/v1/fibers/composite")

    assert unchanged.status == 304
    assert unchanged.resp_body == ""

    write_fiber!(
      store,
      "tests/etag",
      "---\nname: After\nstatus: active\nshuttle:\n  host: test-host\n---\n"
    )

    warm_poller!(store)
    changed = get(api_conn(), "/api/v1/fibers/composite")
    assert changed.status == 200
    refute get_resp_header(changed, "etag") == [etag]
  end

  test "GET /api/v1/fibers/composite?archived= splits the feed into a live read and an archive",
       %{store: store} do
    constitution = fn path, id, status, extra ->
      write_fiber!(store, path, """
      ---
      name: #{Path.basename(path)}
      id: #{id}
      status: #{status}
      #{extra}
      shuttle:
        kind: oneshot
        host: test-host
      ---
      """)
    end

    # A tempered hub whose thread is still live, and a tempered thread under it.
    # The live thread reports past its hub, so the live read leaves both out.
    constitution.("tests/hub", "01JZHVB0000000000000000000", "closed", "tempered: true")
    constitution.("tests/hub/live", "01JZ1A0E000000000000000000", "active", "")
    constitution.("tests/hub/done", "01JZD0NE000000000000000000", "closed", "tempered: true")
    constitution.("tests/dropped", "01JZDR0P000000000000000000", "closed", "tempered: false")
    constitution.("tests/review", "01JZREV1EW0000000000000000", "closed", "")

    warm_poller!(store)

    read = fn query ->
      conn = get(api_conn(), "/api/v1/fibers/composite" <> query)
      assert conn.status == 200
      body = Jason.decode!(conn.resp_body)
      {body, body["fibers"] |> Enum.map(& &1["fiber"]["name"]) |> Enum.sort()}
    end

    {whole, names} = read.("")
    assert names == ~w(done dropped hub live review)

    {live, names} = read.("?archived=false")
    assert names == ~w(live review)
    assert Enum.find(live["fibers"], &(&1["fiber"]["name"] == "live"))["orchestrator"] == nil

    {_archive, names} = read.("?archived=only")
    assert names == ~w(done dropped hub)

    # The agent-registry record rides only the whole feed.
    agent = &get_in(&1, ["fiber", "shuttle", "resolved", "agent"])
    assert Enum.all?(whole["fibers"], agent)
    refute Enum.any?(live["fibers"], agent)

    # Origins describe the whole feed whichever part is read.
    assert live["origins"] == whole["origins"]

    # Each part is its own resource with its own validator.
    etags =
      for query <- ["", "?archived=false", "?archived=only"] do
        api_conn() |> get("/api/v1/fibers/composite" <> query) |> get_resp_header("etag")
      end

    assert etags |> Enum.uniq() |> length() == 3
  end

  test "GET /api/v1/fibers/composite stamps origin and reports the local origin (no remotes)",
       %{store: store} do
    write_fiber!(store, "tests/managed", """
    ---
    name: Managed
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    warm_poller!(store)
    conn = get(api_conn(), "/api/v1/fibers/composite")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)

    assert body["host"] == "test-host"

    # Only this daemon's owned shuttle row, stamped with its origin.
    assert [%{"fiber" => %{"name" => "Managed"}, "origin" => "test-host"}] = body["fibers"]

    # The local origin is reported (kind: local); no remotes configured.
    assert body["origins"]["test-host"]["kind"] == "local"
    assert body["origins"]["test-host"]["stale"] == false
    assert body["origins"]["test-host"]["fiber_count"] == 1
    assert Map.keys(body["origins"]) == ["test-host"]
  end

  test "a composite poll builds the feed only once something in it changed", %{store: store} do
    write = fn name ->
      write_fiber!(
        store,
        "tests/polled",
        "---\nname: #{name}\nstatus: active\nshuttle:\n  host: test-host\n---\n"
      )
    end

    remote = %Remote{name: "candide", url: "http://localhost:4001"}
    start_supervised!(StubFiberClient)

    serve_remote = fn name ->
      row = %{"path" => "tests/remote", "fiber" => %{"id" => "tests/remote", "name" => name}}
      feed = Jason.encode!(%{"host" => "candide", "fibers" => [row]})
      StubFiberClient.set(Remote.fibers_url(remote), {~s("#{name}"), feed})
    end

    serve_remote.("Before")

    Shuttle.Test.Env.start_scoped!(
      {RemoteFiberRegistry,
       name: nil, remotes: [remote], client: StubEtagClient, auto_poll: false, store_dir: nil},
      RemoteFiberRegistry
    )

    RemoteFiberRegistry.refresh_now()
    write.("Before")
    poller = warm_poller!(store)
    Shuttle.Poller.refresh_document(poller, "tests/polled")

    # Building the body calls it once; answering from the cached snapshot never.
    poll = &traced_composite_poll("/api/v1/fibers/composite?archived=false", &1)

    {200, true, etag} = poll.("")
    assert poll.(etag) == {304, false, etag}
    assert poll.("") == {200, false, etag}

    # Reading the fiber and the remote again finds nothing new.
    RemoteFiberRegistry.refresh_now()
    Shuttle.Poller.refresh_document(poller, "tests/polled")
    assert poll.(etag) == {304, false, etag}

    serve_remote.("After")
    RemoteFiberRegistry.refresh_now()
    assert {200, true, etag} = poll.(etag)

    write.("After")
    Shuttle.Poller.refresh_document(poller, "tests/polled")
    assert {200, true, etag} = poll.(etag)
    assert poll.(etag) == {304, false, etag}
  end

  test "composite_snapshot RuntimeCache key overwrites in place across version bumps", %{
    store: store
  } do
    write = fn name ->
      write_fiber!(
        store,
        "tests/singleton",
        "---\nname: #{name}\nstatus: active\nshuttle:\n  host: test-host\n---\n"
      )
    end

    Shuttle.Test.Env.start_scoped!(
      {RemoteFiberRegistry, name: nil, remotes: [], auto_poll: false, store_dir: nil},
      RemoteFiberRegistry
    )

    write.("v0")
    poller = warm_poller!(store)

    for n <- 1..10 do
      write.("v#{n}")
      Shuttle.Poller.refresh_document(poller, "tests/singleton")
      conn = get(api_conn(), "/api/v1/fibers/composite?archived=false")
      assert conn.status == 200
      assert %{"fibers" => [%{"fiber" => %{"name" => name}}]} = Jason.decode!(conn.resp_body)
      assert name == "v#{n}"
    end

    scope = Shuttle.Env.scope_key(:probe) |> elem(1)

    composite_entries =
      :ets.match_object(Shuttle.RuntimeCache, :_)
      |> Enum.count(fn
        {{{ShuttleWeb.FiberDocumentsController, :composite_snapshot, _}, ^scope}, _, _} -> true
        _ -> false
      end)

    assert composite_entries == 1
  end

  # Catches: an unchanged 5-second viewer poll copying and stamping every row.
  test "an owner feed poll builds the feed only once something in it changed", %{store: store} do
    write = fn name ->
      write_fiber!(
        store,
        "tests/polled",
        "---\nname: #{name}\nstatus: active\nshuttle:\n  host: test-host\n---\n"
      )
    end

    poll =
      &traced_poll(
        "/api/v1/fibers?shuttle=true",
        &1,
        {Shuttle.FiberDocuments, :envelope, 4}
      )

    write.("Before")
    poller = warm_poller!(store)
    {200, true, etag} = poll.("")
    assert poll.(etag) == {304, false, etag}

    # Another reader's ETag, or none, still gets the rows.
    assert {200, true, ^etag} = poll.(~s("deadbeef"))

    write.("After")
    Shuttle.Poller.refresh_document(poller, "tests/polled")
    assert {200, true, changed} = poll.(etag)
    assert changed != etag
    assert poll.(changed) == {304, false, changed}
  end

  # `{status, whether `mfa` was called, etag}` of one conditional GET.
  defp traced_composite_poll(path, etag) do
    scope = Shuttle.Env.scope_key(:build)
    parent = self()
    ref = make_ref()
    handler = {__MODULE__, ref}

    :telemetry.attach(
      handler,
      [:shuttle, :composite, :build],
      fn _event, _measurements, %{scope: ^scope}, _config -> send(parent, {ref, :built}) end,
      nil
    )

    conn =
      try do
        api_conn() |> put_req_header("if-none-match", etag) |> get(path)
      after
        :telemetry.detach(handler)
      end

    built? =
      receive do
        {^ref, :built} -> true
      after
        0 -> false
      end

    {conn.status, built?, conn |> get_resp_header("etag") |> hd()}
  end

  defp traced_poll(path, etag, mfa) do
    :erlang.trace_pattern(mfa, true, [])

    task =
      Task.async(fn ->
        receive do: (:go -> :ok)
        api_conn() |> put_req_header("if-none-match", etag) |> get(path)
      end)

    :erlang.trace(task.pid, true, [:call])
    send(task.pid, :go)
    conn = Task.await(task)
    pid = task.pid

    built? =
      receive do
        {:trace, ^pid, :call, _} -> true
      after
        0 -> false
      end

    {conn.status, built?, conn |> get_resp_header("etag") |> hd()}
  end

  test "?changes=1 sends the rows the named feed lacks and runs of the ones it has", %{
    store: store
  } do
    write = fn id, name ->
      write_fiber!(
        store,
        "tests/#{id}",
        "---\nname: #{name}\nstatus: active\nshuttle:\n  host: test-host\n---\n"
      )
    end

    for id <- ~w(a b c d), do: write.(id, id)
    warm_poller!(store)
    url = "/api/v1/fibers/composite?archived=false"

    read = fn query, etag ->
      conn = api_conn() |> put_req_header("if-none-match", etag) |> get(url <> query)
      assert conn.status == 200
      {Jason.decode!(conn.resp_body), conn |> get_resp_header("etag") |> hd()}
    end

    {whole, first} = read.("", "")
    assert length(whole["fibers"]) == 4

    write.("b", "renamed")
    warm_poller!(store)

    {changed, second} = read.("&changes=1", first)
    assert changed["base"] == first
    assert Enum.count(changed["changes"], &is_map/1) == 1
    refute Map.has_key?(changed, "fibers")

    rebuilt =
      Enum.flat_map(changed["changes"], fn
        [start, count] -> Enum.slice(whole["fibers"], start, count)
        row -> [row]
      end)

    # The rows, the origins and the validator are those of the whole feed.
    {now, ^second} = read.("", first)
    assert rebuilt == now["fibers"]
    assert Map.take(changed, ~w(host origins)) == Map.take(now, ~w(host origins))

    # A row that left is only missing from the runs.
    File.rm_rf!(Path.join(store, ".felt/tests/c"))
    warm_poller!(store)
    {left, _} = read.("&changes=1", second)
    assert Enum.all?(left["changes"], &is_list/1)
    assert left["changes"] |> Enum.map(&List.last/1) |> Enum.sum() == 3

    # A feed this daemon does not know is answered whole.
    {unknown, _} = read.("&changes=1", ~s(W/"0000"))
    assert length(unknown["fibers"]) == 3
  end

  # Hands each chunk of a stream to the test as it is sent.
  defmodule StreamAdapter do
    def send_chunked(test, 200, _headers), do: {:ok, nil, test}

    def chunk(test, chunk) do
      send(test, {:chunk, IO.iodata_to_binary(chunk)})
      {:ok, nil, test}
    end
  end

  test "the event stream says when the board changed, and only then", %{store: store} do
    write = fn name ->
      write_fiber!(
        store,
        "tests/streamed",
        "---\nname: #{name}\nstatus: active\nshuttle:\n  host: test-host\n---\n"
      )
    end

    write.("Before")
    poller = warm_poller!(store)
    Shuttle.Poller.refresh_document(poller, "tests/streamed")
    test = self()

    stream =
      Task.async(fn ->
        conn = %{build_conn() | adapter: {StreamAdapter, test}}
        # No recorder here: the voice target's own events stay out.
        ShuttleWeb.VoiceController.events(conn, %{"recorder" => "nobody"})
      end)

    assert_receive {:chunk, "event: board\ndata: {}\n\n"}, 5_000
    # Tests running beside this one open pages, which every stream hears.
    refute_receive {:chunk, "event: board" <> _}, 2_500

    write.("After")
    Shuttle.Poller.refresh_document(poller, "tests/streamed")
    assert_receive {:chunk, "event: board\ndata: {}\n\n"}, 5_000
    Task.shutdown(stream, :brutal_kill)
  end

  test "GET /api/v1/fibers/composite concatenates the local feed with a cached remote feed",
       %{store: store} do
    write_fiber!(store, "tests/managed", """
    ---
    name: Managed
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    remote = %Remote{name: "candide", url: "http://localhost:4001"}

    remote_body =
      Jason.encode!(%{
        "host" => "candide",
        "fibers" => [
          %{
            "felt_store" => "/loom",
            "path" => "tests/remote/remote.md",
            "fiber" => %{"id" => "tests/remote", "name" => "Remote work", "status" => "active"},
            "runtime" => %{"tmux_session" => "shuttle-remote"}
          }
        ]
      })

    start_supervised!(StubFiberClient)
    StubFiberClient.set(Remote.fibers_url(remote), {:ok, remote_body})

    # Register the registry as this test's Shuttle.RemoteFiberRegistry so the
    # controller's feeds/0 call (`Shuttle.Env.server/1`) sees it.
    Shuttle.Test.Env.start_scoped!(
      # store_dir: nil — this stub feed must not reach the real
      # `~/.shuttle/remote-fibers` store and outlive the test.
      {RemoteFiberRegistry,
       name: nil, remotes: [remote], client: StubFiberClient, auto_poll: false, store_dir: nil},
      RemoteFiberRegistry
    )

    :ok = RemoteFiberRegistry.refresh_now()

    warm_poller!(store)
    conn = get(api_conn(), "/api/v1/fibers/composite")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)

    by_origin = Map.new(body["fibers"], &{&1["origin"], &1})

    assert by_origin["test-host"]["fiber"]["name"] == "Managed"
    assert by_origin["candide"]["fiber"]["name"] == "Remote work"
    # Remote liveness rides the owner-stamped runtime on the feed row.
    assert by_origin["candide"]["runtime"]["tmux_session"] == "shuttle-remote"

    assert body["origins"]["test-host"]["kind"] == "local"
    assert body["origins"]["candide"]["kind"] == "remote"
    assert body["origins"]["candide"]["stale"] == false
    assert body["origins"]["candide"]["fiber_count"] == 1
    # A fresh origin's poll instant is bookkeeping, not content.
    assert body["origins"]["candide"]["last_polled_at"] == nil

    # Another poll of an unchanged fleet leaves the validator alone.
    [etag] = get_resp_header(conn, "etag")
    :ok = RemoteFiberRegistry.refresh_now()
    warm_poller!(store)

    unchanged =
      api_conn() |> put_req_header("if-none-match", etag) |> get("/api/v1/fibers/composite")

    assert unchanged.status == 304
  end

  test "GET /api/v1/fibers/composite files an older owner's rows that carry no column",
       %{store: store} do
    write_fiber!(store, "tests/managed", """
    ---
    name: Managed
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---
    """)

    remote = %Remote{name: "candide", url: "http://localhost:4001"}

    row = fn id, status, extra ->
      Map.merge(
        %{
          "felt_store" => "/loom",
          "path" => "tests/#{id}/#{id}.md",
          "fiber" => %{
            "id" => "tests/#{id}",
            "name" => id,
            "status" => status,
            "shuttle" => %{"kind" => "oneshot", "host" => "candide"}
          }
        },
        extra
      )
    end

    remote_body =
      Jason.encode!(%{
        "host" => "candide",
        "fibers" => [
          row.("running", "active", %{"runtime" => %{"tmux_session" => "s", "phase" => "working"}}),
          row.("review", "closed", %{}),
          row.("served", "active", %{"column" => "drafts", "turn" => "none"})
        ]
      })

    start_supervised!(StubFiberClient)
    StubFiberClient.set(Remote.fibers_url(remote), {:ok, remote_body})

    Shuttle.Test.Env.start_scoped!(
      {RemoteFiberRegistry,
       name: nil, remotes: [remote], client: StubFiberClient, auto_poll: false, store_dir: nil},
      RemoteFiberRegistry
    )

    :ok = RemoteFiberRegistry.refresh_now()

    warm_poller!(store)
    body = get(api_conn(), "/api/v1/fibers/composite").resp_body |> Jason.decode!()

    by_id =
      body["fibers"]
      |> Enum.filter(&(&1["origin"] == "candide"))
      |> Map.new(&{&1["fiber"]["id"], {&1["column"], &1["turn"]}})

    assert by_id == %{
             "tests/running" => {"in_flight", "working"},
             "tests/review" => {"awaiting_review", "none"},
             # What the owner served stands.
             "tests/served" => {"drafts", "none"}
           }
  end

  test "GET /api/v1/fibers/composite stamps a remote thread with its hub on this host",
       %{store: store} do
    write_fiber!(store, "tests/hub", """
    ---
    name: Hub
    id: 01JZHVBA000000000000000000
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---
    """)

    # The thread is owned by candide; this host holds its synced copy.
    write_fiber!(store, "tests/hub/thread", """
    ---
    name: Thread
    id: 01JZTHREAD0000000000000000
    status: active
    shuttle:
      kind: oneshot
      host: candide
    ---
    """)

    remote = %Remote{name: "candide", url: "http://localhost:4001"}

    remote_body =
      Jason.encode!(%{
        "host" => "candide",
        "fibers" => [
          %{
            # candide's path for the same store.
            "felt_store" => "/home/someone/loom",
            "path" => "tests/hub/thread/thread.md",
            "fiber" => %{
              "id" => "01JZTHREAD0000000000000000",
              "uid" => "01JZTHREAD0000000000000000",
              "slug" => "tests/hub/thread",
              "name" => "Thread",
              "status" => "active",
              "shuttle" => %{"kind" => "oneshot", "host" => "candide"}
            }
          }
        ]
      })

    start_supervised!(StubFiberClient)
    StubFiberClient.set(Remote.fibers_url(remote), {:ok, remote_body})

    Shuttle.Test.Env.start_scoped!(
      {RemoteFiberRegistry,
       name: nil, remotes: [remote], client: StubFiberClient, auto_poll: false, store_dir: nil},
      RemoteFiberRegistry
    )

    :ok = RemoteFiberRegistry.refresh_now()

    warm_poller!(store)
    body = get(api_conn(), "/api/v1/fibers/composite").resp_body |> Jason.decode!()
    by_origin = Map.new(body["fibers"], &{&1["origin"], &1})

    assert %{"fiber" => %{"name" => "Hub", "id" => hub_id}} = by_origin["test-host"]
    assert by_origin["test-host"]["orchestrator"] == nil
    assert by_origin["candide"]["orchestrator"] == hub_id
  end

  test "the board feed carries an outcome's own time, but no time for an unstamped outcome",
       %{store: store} do
    for {slug, stamp} <- [{"stamped", "outcome-at: 2026-10-01T10:00:00Z\n"}, {"unstamped", ""}] do
      write_fiber!(store, "tests/#{slug}", """
      ---
      name: #{slug}
      status: open
      outcome: A finding.
      #{stamp}shuttle:
        kind: oneshot
        host: test-host
      ---

      Body.
      """)
    end

    warm_poller!(store)

    for path <- ["/api/v1/fibers?shuttle=true", "/api/v1/fibers/composite"] do
      conn = get(api_conn(), path)
      assert conn.status == 200

      fibers =
        Map.new(Jason.decode!(conn.resp_body)["fibers"], &{&1["fiber"]["name"], &1["fiber"]})

      assert fibers["stamped"]["outcome_at"] == "2026-10-01T10:00:00Z"
      refute Map.has_key?(fibers["unstamped"], "outcome_at")
    end
  end

  test "GET /api/v1/fibers/composite carries owned shuttle work plus human due cards, deduped",
       %{store: store} do
    write_fiber!(store, "tests/managed", """
    ---
    name: Managed
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    write_fiber!(store, "tests/human-todo", """
    ---
    name: Human todo
    status: open
    due: 2026-12-01
    ---

    Body.
    """)

    write_fiber!(store, "tests/owner-due", """
    ---
    name: Owner with due
    status: active
    due: 2026-11-01
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    warm_poller!(store)
    conn = get(api_conn(), "/api/v1/fibers/composite")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)

    # "Human todo" carries a `due:` and NO shuttle block. It rides the
    # `--has-field due` walk — the one `shouldIncludeInKanban` always claimed
    # existed and, until this walk was built, did not. Without it the Week's ◴
    # marks and the drift machinery never saw a human's own deadlines.
    names = body["fibers"] |> Enum.map(& &1["fiber"]["name"]) |> Enum.sort()
    assert names == ["Human todo", "Managed", "Owner with due"]

    assert Enum.all?(body["fibers"], &(&1["origin"] == "test-host"))

    # "Owner with due" matches BOTH the shuttle walk and the due walk; the union
    # is deduped by fiber id, so it appears exactly once.
    assert Enum.count(body["fibers"], &(&1["fiber"]["name"] == "Owner with due")) == 1
    assert body["origins"]["test-host"]["fiber_count"] == 3

    only = get(api_conn(), "/api/v1/fibers?shuttle=true")

    owner_names =
      Jason.decode!(only.resp_body)["fibers"] |> Enum.map(& &1["fiber"]["name"]) |> Enum.sort()

    assert owner_names == ["Human todo", "Managed", "Owner with due"]
  end

  test "GET /api/v1/fibers?shuttle=true admits cycles with start, and dedupes a triple match",
       %{store: store} do
    # A cycle carries neither a shuttle block nor a host — it is a band on the
    # calendar, not dispatchable work — so it reaches the board only via the
    # `-t cycle` walk, and it renders only if `start` survives the kanban
    # projection.
    write_fiber!(store, "tests/cycle-autumn", """
    ---
    name: Autumn cycle
    status: open
    tags: [cycle]
    start: 2026-09-01
    due: 2026-11-30
    ---

    Body.
    """)

    # shuttle block + due + cycle tag: matches all three union arms, served once.
    write_fiber!(store, "tests/triple", """
    ---
    name: Triple match
    status: active
    tags: [cycle]
    start: 2026-09-01
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    warm_poller!(store)
    conn = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert conn.status == 200

    fibers = Jason.decode!(conn.resp_body)["fibers"]
    cycle = Enum.find(fibers, &(&1["fiber"]["name"] == "Autumn cycle"))

    assert cycle, "cycle fiber was not admitted to the owner feed"
    assert "cycle" in cycle["fiber"]["tags"]

    # It carries a due AND the cycle tag, so it matches multiple union arms
    # but appears only once in the feed.
    assert Enum.count(fibers, &(&1["fiber"]["name"] == "Autumn cycle")) == 1

    # felt normalizes a bare `YYYY-MM-DD` to a full instant on the way out —
    # `due` has always arrived this way, and `start` matches it. Pinned here so
    # the client knows which shape to parse.
    assert cycle["fiber"]["start"] == "2026-09-01T00:00:00Z"
    assert cycle["fiber"]["due"] == "2026-11-30T00:00:00Z"

    assert Enum.count(fibers, &(&1["fiber"]["name"] == "Triple match")) == 1
  end

  test "GET /api/v1/fibers?shuttle=true dedupes overlapping configured stores", %{store: store} do
    root = Path.dirname(store)
    project = Path.join(root, "felt-project")

    write_fiber!(project, "debug", """
    ---
    id: 01KVTXJ3VQYNZ6TYK342ZHV5CK
    name: felt debug
    status: open
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """)

    File.mkdir_p!(Path.join(store, ".felt"))
    File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "felt-project"]))
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", Enum.join([store, project], ","))

    warm_poller!(store)
    conn = get(api_conn(), "/api/v1/fibers?shuttle=true")
    assert conn.status == 200

    assert [
             %{
               "fiber" => %{
                 "name" => "felt debug",
                 "uid" => "01KVTXJ3VQYNZ6TYK342ZHV5CK"
               }
             }
           ] = Jason.decode!(conn.resp_body)["fibers"]
  end

  # A felt that records each invocation's arguments, then runs the real felt.
  defp install_logging_felt!(store) do
    real = Shuttle.Test.FakeCli.real!("felt")
    log = Path.join(Path.dirname(store), "felt-calls.log")
    File.write!(log, "")

    Shuttle.Test.FakeCli.install!(%{
      "felt" => """
      #!/bin/sh
      printf '%s\\n' "$*" >> '#{log}'
      exec '#{real}' "$@"
      """
    })

    log
  end

  # A fake `felt` on PATH that mimics the felt JSON shapes the body-read path can
  # hit. Faithful emulation is the point: `felt show -j` carries id + path + body;
  # `felt show -j --body` is the minimal, id-less editing selector; `felt ls` is
  # the (here empty) whole-store scan. Lets a controller test distinguish the
  # fast path from the scan fallback by RESULT alone, no timing. `$(pwd)` (not
  # `$PWD`, which `cd:` leaves stale) gives felt's per-call working store.
  defp install_body_read_fake_felt!(_store) do
    # Branch on the SUBCOMMAND ($1) first so `ls --body` (the scan) and
    # `show --body` (the trap) don't collide — both carry `--body`, only the
    # subcommand tells them apart, exactly as real felt distinguishes them.
    Shuttle.Test.FakeCli.install!(%{
      "felt" => """
      #!/bin/sh
      case "$1" in
        ls)
          # The whole-store scan. Deliberately empty: if get/2 wrongly falls
          # through to scan_lookup, it finds nothing here and the test fails.
          printf '[]\\n'
          ;;
        show)
          case " $* " in
            *" --body "*)
              # felt's --body selector: body + start line ONLY, no id (the trap).
              printf '{"body":"The body content.","body_start_line":7}\\n'
              ;;
            *)
              # felt show -j: the full fiber JSON, body included.
              dir=$(pwd)
              printf '{"id":"tests/single-body","name":"Single with body","status":"open","path":"%s/.felt/tests/single-body/single-body.md","body":"The body content."}\\n' "$dir"
              ;;
          esac
          ;;
        *)
          printf '\\n'
          ;;
      esac
      """
    })
  end

  # A felt whose fast path misses the uid, so `get/2` must scan. `ls` without
  # `--body` lists the fiber; `ls --body` lists nothing; `show` resolves only
  # the traversal id.
  defp install_scan_fake_felt!(_store) do
    Shuttle.Test.FakeCli.install!(%{
      "felt" => """
      #!/bin/sh
      dir=$(pwd)
      row='"id":"shapepipe/review-ngmix","uid":"01JZSCANNED000000000000000","name":"Ngmix review","status":"open"'
      path="$dir/.felt/shapepipe/review-ngmix/review-ngmix.md"
      case "$1 $2" in
        "ls "*)
          case " $* " in
            *" --body "*) printf '[]\\n' ;;
            *) printf '[{%s,"path":"%s"}]\\n' "$row" "$path" ;;
          esac
          ;;
        "show shapepipe/review-ngmix")
          printf '{%s,"path":"%s","body":"Scanned body."}\\n' "$row" "$path"
          ;;
        *)
          echo "no fiber found matching \\"$2\\"" >&2
          exit 1
          ;;
      esac
      """
    })
  end

  describe "GET /api/v1/fibers/:id owner-routing" do
    test "a remote-owned fiber's body is fetched FROM the owning daemon, not locally" do
      # The fiber does NOT exist in this daemon's local store; only owner-routing
      # over the tunnel can produce its body. This is the analysis-advance bug:
      # without forwarding, the read came back empty and blamed "not in the local
      # mirror" — relying on git sync that must never be load-bearing.
      stub_forward(
        "cineca",
        "http://localhost:4002",
        {:ok, 200, "application/json; charset=utf-8",
         ~s({"fibers":[{"fiber":{"id":"science/cmbx/explorations/analysis-advance","body":"REMOTE BODY"}}]})}
      )

      conn =
        get(
          api_conn(),
          "/api/v1/fibers/science%2Fcmbx%2Fexplorations%2Fanalysis-advance?body=true&origin=cineca"
        )

      assert conn.status == 200
      assert %{"fibers" => [%{"fiber" => %{"body" => "REMOTE BODY"}}]} = json_response(conn, 200)

      # origin stripped; id re-encoded onto the owner's identical path; body=true
      # preserved; routed=1 added (every forward carries it now, whether it
      # started as an `origin=` request or a local self-route) so the owner's
      # own local read never bounces this back a second hop.
      last = StubGetFileClient.last()

      assert URI.parse(last.url).path ==
               "/api/v1/fibers/science/cmbx/explorations/analysis-advance"

      assert URI.parse(last.url).query |> URI.decode_query() == %{
               "body" => "true",
               "routed" => "1"
             }
    end

    test "relays the remote status verbatim and 502s on tunnel failure" do
      stub_forward("cineca", "http://localhost:4002", {:error, :econnrefused})

      conn =
        get(api_conn(), "/api/v1/fibers/science%2Fcmbx%2Fx?body=true&origin=cineca")

      assert conn.status == 502
      assert %{"error" => _} = json_response(conn, 502)
    end

    test "a local git mirror of a remote-owned fiber is not served — no origin param still forwards to the owner",
         %{store: store} do
      # A `[[wikilink]]` opens a fiber the board never carded, so the panel has
      # no composite row to read an origin off and the request arrives with no
      # `origin` at all. Serving this daemon's git copy here would repeat the
      # feed's `5669fc7` mistake, worse: the panel then routes its SAVES by the
      # origin this envelope reports. The local read must see `shuttle.host`
      # naming cineca and forward there instead of answering from what it has
      # on disk.
      write_fiber!(store, "science/cmbx/pinned", """
      ---
      name: Pinned to cineca
      status: active
      shuttle:
        host: cineca
      ---

      LOCAL MIRROR — must never be served.
      """)

      stub_forward(
        "cineca",
        "http://localhost:4002",
        {:ok, 200, "application/json; charset=utf-8",
         ~s({"fibers":[{"fiber":{"id":"science/cmbx/pinned","body":"REMOTE BODY"}}]})}
      )

      conn = get(api_conn(), "/api/v1/fibers/science%2Fcmbx%2Fpinned?body=true")

      assert conn.status == 200
      assert %{"fibers" => [%{"fiber" => %{"body" => "REMOTE BODY"}}]} = json_response(conn, 200)

      last = StubGetFileClient.last()
      assert last, "the local hit never forwarded to the owning remote"
      assert URI.parse(last.url).path == "/api/v1/fibers/science/cmbx/pinned"

      # order-insensitive: OriginRouter builds this query from a map.
      assert URI.parse(last.url).query |> URI.decode_query() == %{
               "body" => "true",
               "routed" => "1"
             }
    end

    test "routed=1 stops the forwarded request from bouncing back to the owner a second time",
         %{store: store} do
      # Two daemons whose git copies disagree about `host:` must not bounce a
      # request between them forever. The owner's own local read carries
      # `routed=1` on the way in (stamped by the forward above) and must answer
      # from ITS local copy without re-deriving an owner and forwarding again.
      write_fiber!(store, "science/cmbx/pinned-routed", """
      ---
      name: Pinned to cineca
      status: active
      shuttle:
        host: cineca
      ---

      LOCAL MIRROR.
      """)

      stub_forward(
        "cineca",
        "http://localhost:4002",
        {:ok, 200, "application/json; charset=utf-8", ~s({"fibers":[]})}
      )

      conn =
        get(api_conn(), "/api/v1/fibers/science%2Fcmbx%2Fpinned-routed?body=true&routed=1")

      assert conn.status == 200

      assert %{"fibers" => [%{"fiber" => %{"name" => "Pinned to cineca", "body" => body}}]} =
               json_response(conn, 200)

      assert body =~ "LOCAL MIRROR"
      assert StubGetFileClient.last() == nil, "routed=1 must not trigger a second hop"
    end

    test "a fiber this daemon owns is served from the local mirror, never forwarded to itself",
         %{store: store} do
      write_fiber!(store, "tests/self-owned", """
      ---
      name: Self owned
      status: active
      shuttle:
        host: test-host
      ---

      Body text.
      """)

      # A configured remote in play at all (cineca) must not matter: the
      # `shuttle.host` here IS this daemon's own id, so `entry_owner/1` must
      # bail out before ever consulting `OriginRouter.route/1`.
      stub_forward(
        "cineca",
        "http://localhost:4002",
        {:ok, 200, "application/json; charset=utf-8", ~s({"fibers":[]})}
      )

      conn = get(api_conn(), "/api/v1/fibers/tests/self-owned?body=true")

      assert conn.status == 200
      assert %{"fibers" => [%{"fiber" => %{"body" => "Body text."}}]} = json_response(conn, 200)
      assert StubGetFileClient.last() == nil
    end

    test "an ownerless fiber — no shuttle block, or a shuttle block with no host: — is served locally",
         %{store: store} do
      write_fiber!(store, "tests/no-shuttle", """
      ---
      name: No shuttle block
      status: active
      ---

      Body one.
      """)

      write_fiber!(store, "tests/host-less-shuttle", """
      ---
      name: Host-less shuttle block
      status: active
      shuttle:
        kind: oneshot
      ---

      Body two.
      """)

      stub_forward(
        "cineca",
        "http://localhost:4002",
        {:ok, 200, "application/json; charset=utf-8", ~s({"fibers":[]})}
      )

      no_block = get(api_conn(), "/api/v1/fibers/tests/no-shuttle?body=true")

      assert %{"fibers" => [%{"fiber" => %{"body" => "Body one."}}]} =
               json_response(no_block, 200)

      no_host = get(api_conn(), "/api/v1/fibers/tests/host-less-shuttle?body=true")
      assert %{"fibers" => [%{"fiber" => %{"body" => "Body two."}}]} = json_response(no_host, 200)

      assert StubGetFileClient.last() == nil
    end

    test "a shuttle.host naming no configured remote degrades to the local mirror rather than a dead end",
         %{store: store} do
      # `OriginRouter.route/1`'s documented degrade: an orphaned host (renamed
      # or dropped from `:remotes` since this fiber was pinned) is better
      # served by the mirror than by nothing, since no daemon in the fleet
      # claims it.
      write_fiber!(store, "tests/orphan-host", """
      ---
      name: Orphaned host pin
      status: active
      shuttle:
        host: c03
      ---

      Only copy anyone has.
      """)

      stub_forward(
        "cineca",
        "http://localhost:4002",
        {:ok, 200, "application/json; charset=utf-8", ~s({"fibers":[]})}
      )

      conn = get(api_conn(), "/api/v1/fibers/tests/orphan-host?body=true")

      assert conn.status == 200

      assert %{"fibers" => [%{"fiber" => %{"body" => "Only copy anyone has."}}]} =
               json_response(conn, 200)

      assert StubGetFileClient.last() == nil,
             "an unconfigured host: pin should never attempt a forward"
    end
  end

  # Inject a projection fixture, then drive the same callback as the bounded
  # publication timer. A system-state replacement alone does not publish it.
  defp replace_and_publish!(poller, transform) do
    state = :sys.replace_state(poller, transform)
    send(poller, :publish_state)
    :sys.get_state(poller, :infinity)
    state
  end

  # Start this test's Poller (registered as its `Shuttle.Poller`, so the
  # controller's calls reach it), or reuse the one it already has — returning
  # the original state to restore on exit.
  defp start_or_reuse_poller(store) do
    case GenServer.whereis(Shuttle.Env.server(Shuttle.Poller)) do
      nil ->
        # Supervised, so it is stopped before on_exit runs rather than racing
        # the test's own exit.
        {:ok, pid} =
          Shuttle.Test.PollerHelpers.start_poller!(
            runner: DocumentRunner,
            poll_interval_ms: 600_000,
            max_concurrent_workers: 0,
            felt_stores: [store]
          )

        {pid, nil}

      pid ->
        {pid, :sys.get_state(pid)}
    end
  end

  # Start (or reuse) this test's Poller, force a real poll against its configured
  # stores, and wait for that cycle to finish. A warm cache alone can belong to
  # the boot cycle while another poll is still reconciling running workers;
  # callers must be able to inject runtime state after this helper returns.
  # The owner feed (`?shuttle=true`) and the composite board always use this
  # cache, so tests expecting on-disk shuttle fibers must warm it first.
  # Returns the pid.
  defp warm_poller!(store) do
    stores =
      case Shuttle.Env.get("SHUTTLE_STORES") do
        nil -> [store]
        "" -> [store]
        value -> String.split(value, ",", trim: true)
      end

    {poller, original_state} = start_or_reuse_poller(store)
    Shuttle.Test.PollerHelpers.await_boot_cycle!(poller)

    reset_state =
      :sys.replace_state(poller, fn state ->
        %{
          state
          | felt_stores: stores,
            own_host_id: "test-host",
            full_scan_budget_ms: max(state.full_scan_budget_ms, 60_000),
            last_known_listings: %{},
            last_full_ids: %{},
            discovery: %{},
            document_cache_ready: false,
            document_cache: %{},
            document_fiber_index: %{}
        }
      end)

    send(poller, :run_poll_cycle)

    wait_until(fn ->
      # Applying a poll reconciles external processes inside the Poller's
      # mailbox. Let ExUnit bound a hang; a default five-second system-call
      # timeout must not cut off this condition wait on a loaded runner.
      state = :sys.get_state(poller, :infinity)

      state.poll_cycles > reset_state.poll_cycles and not state.poll_check_in_progress and
        state.document_cache_ready and map_size(state.document_cache) > 0
    end)

    restore_poller_on_exit(poller, original_state)
    poller
  end

  # Block until `fun` returns truthy. Used to let a freshly started Poller's
  # boot poll settle before injecting state. A ceiling of ~30 s, reached only
  # when the condition never holds: a passing test returns as soon as it does,
  # however loaded the machine.
  defp wait_until(fun, tries \\ 3_000) do
    cond do
      fun.() ->
        :ok

      tries <= 0 ->
        flunk("wait_until: condition never became true")

      true ->
        Process.sleep(10)
        wait_until(fun, tries - 1)
    end
  end

  defp restore_poller_on_exit(poller, original_state) do
    on_exit(fn ->
      if Process.alive?(poller) do
        if original_state do
          :sys.replace_state(poller, fn _ -> original_state end)
        else
          GenServer.stop(poller)
        end
      end
    end)
  end

  # Write the scoped listing control file `ControlledListingRunner` obeys,
  # released at exit so no held listing outlives the test.
  defp listing_control!(store, mode) do
    control = Path.join(Path.dirname(store), "listing-control")
    File.write!(control, mode)
    Shuttle.Test.Env.put_env("FIBER_DOCUMENTS_LISTING_CONTROL", control)
    on_exit(fn -> File.write(control, "list") end)
    control
  end

  # Boot a fresh Poller over `store` as this test's `Shuttle.Poller`, as a
  # restarted daemon would, with its listing under `ControlledListingRunner`.
  defp restart_poller!(store) do
    {:ok, poller} =
      Shuttle.Test.PollerHelpers.start_poller!(
        runner: ControlledListingRunner,
        poll_interval_ms: 600_000,
        max_concurrent_workers: 0,
        felt_stores: [store]
      )

    poller
  end

  defp owned_fiber(name) do
    """
    ---
    name: #{name}
    status: active
    shuttle:
      kind: oneshot
      host: test-host
    ---

    Body.
    """
  end

  defp names(body), do: Enum.map(body["fibers"], & &1["fiber"]["name"])

  defp write_fiber!(store, fiber_id, content) do
    segments = String.split(fiber_id, "/")
    basename = List.last(segments)
    dir = Path.join([store, ".felt" | segments])
    File.mkdir_p!(dir)
    File.write!(Path.join(dir, "#{basename}.md"), content)
  end

  # The report_path the endpoint emits: `dirname(felt.path)/report.html`, where
  # felt's `path` is symlink-canonicalized. Mirror that by realpath'ing the
  # report file's directory so the assertion is robust to macOS's /var symlink.
  defp real_report_path(store, fiber_id) do
    Path.join(real_fiber_dir(store, fiber_id), "report.html")
  end

  # The `dir` the endpoint emits: `dirname(felt.path)`, symlink-canonicalized.
  # Mirror it by realpath'ing the fiber's directory so the assertion survives
  # macOS's /var → /private/var symlink.
  defp real_fiber_dir(store, fiber_id) do
    segments = String.split(fiber_id, "/")
    dir = Path.join([store, ".felt" | segments])
    {realdir, 0} = System.cmd("realpath", [dir])
    String.trim(realdir)
  end
end
