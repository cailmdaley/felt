defmodule ShuttleWeb.FeltStoresController do
  @moduledoc """
  Agent-API endpoints for Shuttle's registered felt-store list.

  GET returns the human-curated base registry, not the symlink-expanded daemon
  polling list. POST persists the local registry. An empty POST list clears the
  persisted file so the daemon has no configured stores unless `SHUTTLE_STORES` is
  set.

  Each remote's origin is read from `Shuttle.RemoteFiberRegistry`'s cached owner
  feed — every host carries its own registry as that feed's `stores` block — so
  a slow remote goes stale in the picker rather than dropping out of it.

  The origin map is also what the Stash/Capture forms' HOST picker offers, and
  each origin carries `native_folder_picker` — true when that host can raise an
  OS folder dialog (`POST /api/v1/choose-folder`), which is how the board
  decides between the native picker and asking for a typed absolute path.

  POST body: %{"felt_stores" => [string], "notes_only" => [string]?, "origin" => string?}

  `felt_stores` are the stores whose notes may start work and `notes_only` those
  whose notes may not; without `notes_only` the file keeps the list it has.

  The POST is **owner-routed via `Shuttle.OriginRouter`**, like `/projects`: a
  store list describes the daemon that polls it, and the GET above has always
  served every origin's list, so the write plane has to be able to reach the
  one the reader is looking at. An absent `origin` still means this host.

  Returns:
    200  %{ok: true, host: string, felt_stores: [string], notes_only: [string], persisted_at: iso8601}
    400  %{error: string}
    500  %{error: string}
    502  %{error: string}   the forward to the owning daemon failed
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [relay_json: 2]
  import ShuttleWeb.TemporalComposite, only: [render_error: 1]

  alias Shuttle.{
    ConfigFiles,
    FeltStores,
    FolderPicker,
    HostCapabilities,
    OriginRouter,
    Poller,
    Projects,
    RegistryCommon,
    Remote
  }

  alias Shuttle.RemoteFiberRegistry

  def show(conn, _params) do
    own = Poller.own_host_id()

    # C6: the same fleet chokepoint `Shuttle.OriginRouter` and the two remote
    # registries use, so this endpoint's remote list can never drift from what
    # routing and polling consider "configured".
    #
    # A remote's block comes off `RemoteFiberRegistry`'s cached owner feed (each
    # host serves its own registry as the feed's `stores` block), never a live
    # GET: a loaded remote answering slowly must not drop out of the picker.
    feeds = RemoteFiberRegistry.feeds()

    origins =
      RegistryCommon.configured_remotes()
      |> Enum.reduce(%{own => local_origin(own)}, fn remote, acc ->
        Map.put(acc, remote.name, remote_origin(remote, Map.get(feeds, remote.name)))
      end)

    json(conn, %{
      host: own,
      origins: origins
    })
  end

  def create(conn, %{"notes_only" => notes_only}) when not is_list(notes_only) do
    conn |> put_status(400) |> json(%{error: "notes_only must be an array of host paths"})
  end

  def create(conn, %{"felt_stores" => hosts} = params) when is_list(hosts) do
    case OriginRouter.route_host(Map.get(params, "origin")) do
      {:remote, remote} ->
        relay_json(conn, OriginRouter.forward(remote, "/api/v1/felt-stores", params))

      :local ->
        save_local(conn, hosts, params["notes_only"], Map.get(params, "expected_digest", :any))

      {:error, {:unknown_origin, origin}} ->
        conn |> put_status(400) |> json(%{error: OriginRouter.unknown_origin_message(origin)})
    end
  end

  def create(conn, _params) do
    conn
    |> put_status(400)
    |> json(%{error: "felt_stores must be an array of host paths"})
  end

  # `expected_digest` is the same precondition the text editor carries, and for
  # the same reason: this is a whole-list REPLACE, so a caller working from a
  # list someone else has since changed would silently drop their rows. Absent
  # means last-write-wins, which is every existing caller.
  defp save_local(conn, hosts, notes_only, expected) do
    with :ok <- ConfigFiles.check_digest(:stores, expected) do
      persist_stores(conn, hosts, notes_only)
    else
      {:conflict, message} ->
        conn |> put_status(409) |> json(%{ok: false, error: message, conflict: true})
    end
  end

  defp persist_stores(conn, hosts, notes_only) do
    case FeltStores.save(hosts, notes_only) do
      {:ok, normalized} ->
        json(conn, %{
          ok: true,
          host: Poller.own_host_id(),
          felt_stores: normalized,
          notes_only: FeltStores.registered_notes_only(),
          persisted_at: DateTime.to_iso8601(DateTime.utc_now())
        })

      {:error, reason} ->
        conn
        |> put_status(500)
        |> json(%{error: "failed to persist felt stores: #{format_error(reason)}"})
    end
  end

  @doc """
  This host's store-registry origin block: its curated store list, the expanded
  poll list, the picker projects, and whether it can raise an OS folder dialog.

  Public because the owner fiber feed carries it too — that is how a viewer's
  `/api/v1/felt-stores` learns a remote's registry without fetching it live.
  """
  def local_origin(host) do
    %{
      kind: "local",
      stale: false,
      felt_stores: FeltStores.configured_base_stores(),
      expanded_felt_stores: FeltStores.configured_stores(),
      # The curated picker-project list (Stash/Capture cities), separate from the
      # TCC-scoped poll-store list above. Absent/empty → the forms fall back to
      # store-registry + current-cards derivation, so this is purely additive.
      projects: Projects.configured_projects(),
      # Whether this host can raise its own OS folder dialog
      # (`POST /api/v1/choose-folder`). The pickers' "+ Add project…" needs to
      # know BEFORE the human clicks which affordance to offer, and the origin
      # payload is already the one thing both forms load; a remote's flag rides
      # in on its relayed origin, describing that remote's desktop, not ours.
      native_folder_picker: FolderPicker.available?(),
      browser_capable: HostCapabilities.browser_capable?()
    }
    |> Map.put(:host, host)
  end

  # A remote's cached registry block, stamped with this fleet's presentation
  # label and the feed's own staleness. `display` is never an address — routing
  # keys off `name` alone. A feed that has not yet carried a `stores` block
  # (never polled, or an owner too old to serve one) reads as an empty stale
  # origin, exactly as an unreachable host did.
  defp remote_origin(%Remote{} = remote, %{stores: %{} = stores} = feed) do
    stores
    |> Map.drop(["expanded_felt_stores"])
    |> Map.put("browser_capable", stores["browser_capable"] == true)
    |> Map.merge(%{
      "kind" => "remote",
      "host" => remote.name,
      "display" => Remote.display_name(remote),
      "stale" => feed.stale,
      "last_error" => render_error(feed[:last_error])
    })
  end

  defp remote_origin(%Remote{name: name} = remote, feed) do
    %{
      "kind" => "remote",
      "host" => name,
      "display" => Remote.display_name(remote),
      "stale" => true,
      "felt_stores" => [],
      "browser_capable" => false,
      "last_error" => render_error(feed[:last_error])
    }
  end

  defp format_error(%{message: message}) when is_binary(message), do: message

  defp format_error({:file_error, reason}),
    do: Shuttle.FS.format_error(reason) |> IO.iodata_to_binary()

  defp format_error(reason), do: inspect(reason)
end
