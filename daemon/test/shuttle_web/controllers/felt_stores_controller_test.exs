defmodule ShuttleWeb.FeltStoresControllerTest do
  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Plug.Conn
  import Phoenix.ConnTest

  alias Shuttle.Test.Env

  @endpoint ShuttleWeb.Endpoint

  setup do
    Env.put_app_env(:host_capabilities_os_type, {:unix, :linux})

    # SHUTTLE_STORES env WINS over the registry file (FeltStores resolution
    # order), so an operator shell exporting it leaks into every assertion
    # here. Clear it for the test.
    Env.delete_env("SHUTTLE_STORES")

    path =
      Path.join(
        System.tmp_dir!(),
        "shuttle-felt-stores-controller-#{System.unique_integer([:positive])}.json"
      )

    Env.put_env("SHUTTLE_STORES_FILE", path)
    Env.put_app_env(:remotes, [])

    on_exit(fn ->
      File.rm(path)
    end)

    :ok
  end

  test "shows the configured base stores as the local origin" do
    path = Path.expand(Shuttle.Env.get("SHUTTLE_STORES_FILE"))
    File.mkdir_p!(Path.dirname(path))
    # A `~` path is expanded; one that does not exist keeps the substore walk
    # off the developer's real home tree.
    home_store = "~/shuttle-test-absent-store-#{System.unique_integer([:positive])}"

    File.write!(
      path,
      Jason.encode!(%{"version" => 1, "felt_stores" => [home_store, "/tmp/project"]})
    )

    conn = get(api_conn(), "/api/v1/felt-stores")

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    host = body["host"]
    assert is_binary(host)

    assert get_in(body, ["origins", host, "kind"]) == "local"

    assert get_in(body, ["origins", host, "felt_stores"]) == [
             Path.expand(home_store),
             "/tmp/project"
           ]
  end

  # Mutation control: replace browser_capable with true or omit it from local_origin/1.
  test "local origins publish GUI session capability rather than binary presence" do
    Env.put_app_env(:host_capabilities_os_type, {:unix, :darwin})

    Env.put_app_env(
      :host_capabilities_runner,
      Shuttle.Test.HostCapabilityProbeRunner
    )

    for {console, capable} <- [{"501", true}, {"0", false}, {"502", false}] do
      Process.put(:capability_probe_responses, %{
        "/usr/bin/stat" => {console, 0},
        "/usr/bin/id" => {"501", 0},
        "/bin/launchctl" => {"gui/501 = {}", 0}
      })

      body = get(api_conn(), "/api/v1/felt-stores").resp_body |> Jason.decode!()
      assert get_in(body, ["origins", body["host"], "browser_capable"]) == capable
      assert ShuttleWeb.FeltStoresController.local_origin(body["host"]).browser_capable == capable
    end
  end

  test "surfaces the curated picker-project list on the local origin" do
    projects_path =
      Path.join(
        System.tmp_dir!(),
        "shuttle-projects-controller-#{System.unique_integer([:positive])}.json"
      )

    Env.put_env("SHUTTLE_PROJECTS_FILE", projects_path)
    File.mkdir_p!(Path.dirname(projects_path))

    File.write!(
      projects_path,
      Jason.encode!(%{"version" => 1, "projects" => ["~/loom", "/tmp/talks"]})
    )

    on_exit(fn ->
      File.rm(projects_path)
    end)

    conn = get(api_conn(), "/api/v1/felt-stores")
    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    host = body["host"]

    # Picker-project list is its own field, distinct from the poll-store list.
    assert get_in(body, ["origins", host, "projects"]) == [Path.expand("~/loom"), "/tmp/talks"]
  end

  test "persists normalized felt stores" do
    conn =
      post(
        api_conn(),
        "/api/v1/felt-stores",
        Jason.encode!(%{
          "felt_stores" => [
            "~/shuttle-test-absent-store",
            "/tmp/project",
            "~/shuttle-test-absent-store",
            "  "
          ]
        })
      )

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["ok"] == true
    assert body["felt_stores"] == [Path.expand("~/shuttle-test-absent-store"), "/tmp/project"]

    {:ok, persisted} = File.read(Path.expand(Shuttle.Env.get("SHUTTLE_STORES_FILE")))
    decoded = Jason.decode!(persisted)
    assert decoded["felt_stores"] == [Path.expand("~/shuttle-test-absent-store"), "/tmp/project"]
    assert decoded["version"] == 1
  end

  test "empty list clears the persisted file" do
    path = Path.expand(Shuttle.Env.get("SHUTTLE_STORES_FILE"))
    File.mkdir_p!(Path.dirname(path))
    File.write!(path, Jason.encode!(%{"version" => 1, "felt_stores" => ["/tmp/stale"]}))

    conn = post(api_conn(), "/api/v1/felt-stores", Jason.encode!(%{"felt_stores" => []}))

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["felt_stores"] == []
    refute File.exists?(path)
  end

  test "rejects malformed payloads" do
    conn = post(api_conn(), "/api/v1/felt-stores", Jason.encode!(%{"felt_stores" => "~/loom"}))

    assert conn.status == 400
    assert Jason.decode!(conn.resp_body)["error"] =~ "felt_stores"
  end

  test "keeps the notes-only list through a write that does not name it, and serves every list to the editor" do
    home = Path.join(System.tmp_dir!(), "fsc-lists-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(home) end)
    [mine, shared, mounted] = for name <- ~w(mine shared mounted), do: Path.join(home, name)
    for store <- [mine, shared, mounted], do: File.mkdir_p!(Path.join(store, ".felt"))
    File.ln_s!(Path.join(mounted, ".felt"), Path.join(mine, ".felt/mounted"))

    save = fn body ->
      conn = post(api_conn(), "/api/v1/felt-stores", Jason.encode!(body))
      {conn.status, Jason.decode!(conn.resp_body)}
    end

    assert {200, _} = save.(%{"felt_stores" => [mine], "notes_only" => [shared]})
    assert {200, %{"notes_only" => [^shared]}} = save.(%{"felt_stores" => [mine]})

    assert %{"entries" => [^mine], "notes_only" => [^shared], "mounted" => [^mounted]} =
             get(api_conn(), "/api/v1/config/stores") |> json_response(200)

    assert %{"stores" => stores} = get(api_conn(), "/api/v1/version") |> json_response(200)

    assert Map.new(stores, &{&1["path"], {&1["starts_work"], &1["listed"]}}) == %{
             mine => {true, true},
             shared => {false, true},
             mounted => {false, false}
           }

    assert {400, %{"error" => error}} = save.(%{"felt_stores" => [mine], "notes_only" => shared})
    assert error =~ "notes_only"
    assert {200, %{"notes_only" => []}} = save.(%{"felt_stores" => [mine], "notes_only" => []})
  end

  # The GET has always served every origin's list, so the write plane has to be
  # able to reach the one the reader is looking at: a store list describes the
  # daemon that polls it, and only that daemon can save it.
  test "a write for a remote origin forwards to the owning daemon" do
    path = Path.expand(Shuttle.Env.get("SHUTTLE_STORES_FILE"))
    saved = Jason.encode!(%{"ok" => true, "host" => "candide", "felt_stores" => ["/remote/loom"]})

    Shuttle.Test.ForwardStub.stub_forward(
      "candide",
      "http://candide.example:4000",
      {:ok, 200, saved},
      Shuttle.Test.StubPostClient
    )

    conn =
      post(
        api_conn(),
        "/api/v1/felt-stores",
        Jason.encode!(%{"felt_stores" => ["/remote/loom"], "origin" => "candide"})
      )

    assert conn.status == 200
    assert conn.resp_body == saved

    last = Shuttle.Test.StubPostClient.last()
    assert last.url == "http://candide.example:4000/api/v1/felt-stores"
    # The owner runs it as local — its origin is stripped on the way.
    assert Jason.decode!(last.body) == %{"felt_stores" => ["/remote/loom"]}

    # And nothing was written on this host.
    refute File.exists?(path)
  end

  test "a tunnel failure on a forwarded write is a 502 naming the remote" do
    Shuttle.Test.ForwardStub.stub_forward(
      "candide",
      "http://candide.example:4000",
      {:error, :econnrefused},
      Shuttle.Test.StubPostClient
    )

    conn =
      post(
        api_conn(),
        "/api/v1/felt-stores",
        Jason.encode!(%{"felt_stores" => ["/remote/loom"], "origin" => "candide"})
      )

    assert conn.status == 502
    assert Jason.decode!(conn.resp_body)["error"] =~ "forward to candide failed"
  end

  # A remote origin is served from `RemoteFiberRegistry`'s cached owner feed —
  # each host carries its own store registry as that feed's `stores` block — so
  # a loaded remote answering slowly can never blink out of the picker. Nothing
  # on this path may touch the network: the write-plane transport is stubbed
  # with a client that blows up if it is called at all.
  defmodule FeedClient do
    @behaviour Shuttle.RemoteRegistry.Client

    @impl true
    def get(_url, _timeout) do
      {:ok,
       Jason.encode!(%{
         "host" => "candide",
         "fibers" => [],
         "stores" => %{
           "kind" => "local",
           "host" => "candide",
           "felt_stores" => ["/remote/loom"],
           "projects" => ["/remote/talks"],
           "native_folder_picker" => false,
           "browser_capable" => true
         }
       })}
    end
  end

  defmodule ColdFeedClient do
    @behaviour Shuttle.RemoteRegistry.Client

    @impl true
    def get(_url, _timeout) do
      {:ok,
       Jason.encode!(%{
         "host" => "candide",
         "fibers" => [],
         "cache" => %{"state" => "cold"},
         "stores" => %{"kind" => "local", "host" => "candide", "felt_stores" => ["/remote/loom"]}
       })}
    end
  end

  defmodule FailingClient do
    @behaviour Shuttle.RemoteRegistry.Client

    @impl true
    def get(_url, _timeout), do: {:error, :boom}
  end

  defmodule ForbiddenClient do
    @behaviour Shuttle.RemoteRegistry.Client

    @impl true
    def get(url, _timeout), do: raise("felt-stores fetched #{url} live")
  end

  defp with_candide(fun) do
    Env.put_app_env(:write_forward_client, ForbiddenClient)

    Env.put_app_env(:remotes, [
      %{name: "candide", url: "http://candide.example:4000"}
    ])

    fun.()
  end

  defp start_feed_registry(client) do
    dir = Path.join(System.tmp_dir!(), "fsc-store-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf(dir) end)

    Env.start_scoped!(
      {Shuttle.RemoteFiberRegistry,
       name: nil,
       remotes: [%Shuttle.Remote{name: "candide", url: "http://candide.example:4000"}],
       client: client,
       auto_poll: false,
       store_dir: dir}
    )
  end

  test "serves a remote origin from the cached feed, without a live fetch" do
    with_candide(fn ->
      start_feed_registry(FeedClient)
      Shuttle.RemoteFiberRegistry.refresh_now()

      conn = get(api_conn(), "/api/v1/felt-stores")

      assert conn.status == 200
      body = Jason.decode!(conn.resp_body)

      assert get_in(body, ["origins", "candide", "kind"]) == "remote"
      assert get_in(body, ["origins", "candide", "stale"]) == false
      assert get_in(body, ["origins", "candide", "felt_stores"]) == ["/remote/loom"]
      assert get_in(body, ["origins", "candide", "projects"]) == ["/remote/talks"]
      assert get_in(body, ["origins", "candide", "native_folder_picker"]) == false
      # Mutation control: stamp the viewer's browser capability onto remote origins.
      assert get_in(body, ["origins", body["host"], "browser_capable"]) == false
      assert get_in(body, ["origins", "candide", "browser_capable"]) == true
    end)
  end

  test "an owner without a browser capability field fails closed even on a GUI viewer" do
    Env.put_app_env(:host_capabilities_os_type, {:unix, :darwin})

    Env.put_app_env(
      :host_capabilities_runner,
      Shuttle.Test.HostCapabilityProbeRunner
    )

    Process.put(:capability_probe_responses, %{
      "/usr/bin/stat" => {"501", 0},
      "/usr/bin/id" => {"501", 0},
      "/bin/launchctl" => {"gui/501 = {}", 0}
    })

    with_candide(fn ->
      start_feed_registry(ColdFeedClient)
      Shuttle.RemoteFiberRegistry.refresh_now()

      body = Jason.decode!(get(api_conn(), "/api/v1/felt-stores").resp_body)
      assert get_in(body, ["origins", "candide", "felt_stores"]) == ["/remote/loom"]
      assert get_in(body, ["origins", body["host"], "browser_capable"]) == true
      assert get_in(body, ["origins", "candide", "browser_capable"]) == false
    end)
  end

  test "a failed poll surfaces its error on the origin" do
    with_candide(fn ->
      start_feed_registry(FailingClient)
      Shuttle.RemoteFiberRegistry.refresh_now()

      body = Jason.decode!(get(api_conn(), "/api/v1/felt-stores").resp_body)
      assert get_in(body, ["origins", "candide", "last_error"]) =~ "boom"
    end)
  end

  test "an unpolled remote degrades to a stale origin, not a 500" do
    with_candide(fn ->
      start_feed_registry(FeedClient)

      conn = get(api_conn(), "/api/v1/felt-stores")

      assert conn.status == 200
      body = Jason.decode!(conn.resp_body)

      assert get_in(body, ["origins", "candide", "kind"]) == "remote"
      assert get_in(body, ["origins", "candide", "stale"]) == true
      assert get_in(body, ["origins", "candide", "felt_stores"]) == []
      assert get_in(body, ["origins", "candide", "browser_capable"]) == false
    end)
  end
end
