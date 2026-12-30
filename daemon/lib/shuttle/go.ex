defmodule Shuttle.Go do
  @moduledoc """
  The one verb that moves Rex: `go` shows a fiber's live worker in the Rex app
  that asked, on a phone or a Mac (`POST /api/v1/go`). It never starts a worker,
  and it touches neither the voice target nor a board.

  The request is owner-routed like `/transition`. The owner resolves the fiber
  and its live worker. A worker in the owner's Rex server has its window
  selected in that one app client attached to that server; the daemon the human
  asked then brings a Mac's Rex app forward. A fiber without a live worker
  (including resting, draft, tempered, or discarded fibers) opens a view-only
  Rex place when pages are enabled, unless `live_only` requests an existing Rex
  worker window without creating one. A tmux worker
  opens as the `/attach` viewer (`Shuttle.Opener.open/2`) on the daemon the
  human asked: an owner reached by a forward answers its session name instead,
  since only the asking daemon holds the display.

  The answer is `%{went: bool, place: "live" | "view" | "none"}`. `place` says
  whether the fiber has a live worker or a view-only place; `went: false` with
  place `live` or `view` means Rex could not show it (that app is not attached
  to the worker's Rex server, or no terminal holds it).

  `link` answers the same place as a link instead of moving an app
  (`POST /api/v1/go/link`), for a device whose Rex is closed or is asked from
  outside Rex: a phone's Home Screen, a message.
  """

  alias Shuttle.{
    Env,
    FiberDocuments,
    OpenTrace,
    OriginRouter,
    PersonPosts,
    Poller,
    Remote,
    RexEndpoint,
    Terminal
  }

  alias Shuttle.Terminal.{Rex, RexLayout, RexPageFocus}

  @none %{went: false, place: "none"}
  @live %{went: true, place: "live"}
  @unshown %{went: false, place: "live"}
  @view %{went: true, place: "view"}
  @unshown_view %{went: false, place: "view"}

  # A tap waits on the owner, so one that is slow or gone is given up on well
  # before a launch would be.
  @owner_ms 10_000

  @type answer :: %{
          required(:went) => boolean(),
          required(:place) => String.t(),
          optional(atom()) => term()
        }

  @doc """
  The Rex app a request asks to move, as the `:client` and `:platform` options
  of this module: `client_id`, the Rex client the request came from, and
  `platform`, `"macos"` or `"ios"`.
  """
  @spec asker(map()) :: {:ok, keyword()} | {:error, String.t()}
  def asker(params) do
    client = params["client_id"]
    client = if is_binary(client) and client != "", do: client

    case params["platform"] do
      platform when platform in [nil, "macos"] -> {:ok, [client: client, platform: :macos]}
      "ios" -> {:ok, [client: client, platform: :ios]}
      other -> {:error, "unknown platform: #{inspect(other)}"}
    end
  end

  @doc """
  The platform of the app that asked, `:macos` or `:ios`. Another host's daemon
  is told this and not the client, whose id means nothing to its Rex server.
  """
  @spec asking_platform(keyword()) :: :macos | :ios
  def asking_platform(opts) do
    if opts[:client],
      do: runner() |> Shuttle.Rex.asking_app(opts[:client], platform(opts)) |> elem(0),
      else: platform(opts)
  end

  @doc """
  Go to `fiber_id`, owned by `origin`. With `forwarded: true` (an owner's leg
  of a hub's request) it selects without bringing the app forward and leaves a
  tmux worker's display to the hub. With `activate: false` it selects the tab
  quietly without bringing Rex forward. With `live_only: true` it selects only
  an existing Rex worker window, creating no window or viewer.

  `client:` is the Rex client that asked: that app moves, whatever its platform.
  Without one it is the first app of `platform:`, `:macos` by default.

  `{:ok, answer}`, `{:forwarded, status, body}` for an owner's refusal relayed
  verbatim, or `{:error, reason}` (`http_error/1`).
  """
  @spec go(String.t(), String.t() | nil, keyword()) ::
          {:ok, answer()} | {:forwarded, non_neg_integer(), String.t()} | {:error, term()}
  def go(fiber_id, origin, opts \\ []) do
    OpenTrace.run(
      fiber_id,
      origin,
      fn ->
        case OriginRouter.route(origin) do
          {:error, _} = error -> error
          :local -> here(fiber_id, opts)
          {:remote, %Remote{} = remote} -> there(remote, fiber_id, opts)
        end
      end,
      "Go"
    )
  end

  @doc """
  Go to a global page's tab in Rex (`RexPages.surfaces/0`: the Desk, the
  Fleet Map, Channels) when `pages.desk` is enabled. `:client`, `:platform` and
  `:activate` are as in `go/3`.
  """
  @spec surface(atom(), keyword()) :: {:ok, answer()} | {:error, term()}
  def surface(kind, opts \\ []) do
    if desk?() do
      {found, app} = beside_app(opts, fn -> RexLayout.ensure_surface(runner(), kind) end)

      with {:ok, entry} <- found, {:ok, moved} <- move(entry, app, opts) do
        {:ok, %{went: moved, place: Atom.to_string(kind)}}
      end
    else
      {:ok, @none}
    end
  end

  @doc "Go to the live terminal called `name` on this host, once a launch has made it."
  @spec session(String.t(), keyword()) :: {:ok, answer()} | {:error, term()}
  def session(name, opts \\ []) do
    if Terminal.primary() == Rex,
      do: show(name, Keyword.put(opts, :live_only, true)),
      else: {:ok, @unshown}
  end

  @doc """
  The place of `fiber_id`, owned by `origin`, as a link that opens it in Rex on
  whatever device follows it (`RexEndpoint.link/1`). No app is moved. The place
  is the one `go/3` shows: a live worker's window, or a view-only place, made
  where the fiber has none.

  `{:ok, %{url: url, place: place}}`, with `url` nil when no link can lead
  there: this host's Rex has no address of its own, no Rex terminal holds the
  worker, or pages are off. An owner's answer is relayed verbatim.
  """
  @spec link(String.t(), String.t() | nil) ::
          {:ok, %{url: String.t() | nil, place: String.t()}}
          | {:forwarded, non_neg_integer(), String.t()}
          | {:error, term()}
  def link(fiber_id, origin) do
    case OriginRouter.route(origin) do
      {:error, _} = error ->
        error

      :local ->
        with {:ok, fiber} <- fiber(fiber_id), do: linked(fiber, fiber_id)

      {:remote, %Remote{} = remote} ->
        OriginRouter.forward(remote, "/api/v1/go/link", %{"fiber_id" => fiber_id},
          forward_timeout_ms: @owner_ms
        )
    end
  end

  @doc """
  The tab of a global page, as a link (`surface/2`, `link/2`). On a phone that
  follows it the page opens over the tab by itself (`RexPageFocus.expect/2`), or
  in its place the page of this daemon's at `show`, a path with its query.
  """
  @spec surface_link(atom(), String.t() | nil) ::
          {:ok, %{url: String.t() | nil, place: String.t()}} | {:error, term()}
  def surface_link(kind, show \\ nil) do
    if desk?() do
      with {:ok, entry} <- RexLayout.ensure_surface(runner(), kind) do
        expect(entry, show || "/#{kind}")
        {:ok, %{url: RexEndpoint.link(entry), place: Atom.to_string(kind)}}
      end
    else
      {:ok, %{url: nil, place: "none"}}
    end
  end

  defp linked(fiber, fiber_id) do
    case Poller.live_worker(fiber["uid"] || fiber_id) do
      nil ->
        if pages?() do
          with {:ok, place} <- RexLayout.ensure_place(runner(), fiber) do
            thread = "#{fiber["uid"] || fiber_id}@#{Poller.own_host_id()}"
            expect(place, "/thread?f=" <> URI.encode_www_form(thread))
            {:ok, %{url: RexEndpoint.link(place), place: "view"}}
          end
        else
          {:ok, %{url: nil, place: "none"}}
        end

      worker ->
        case Terminal.locate_target(runner(), worker.session) do
          {Rex, binding} -> {:ok, %{url: RexEndpoint.link(binding), place: "live"}}
          _ -> {:ok, %{url: nil, place: "live"}}
        end
    end
  end

  # The page at `path` opens on the phone that follows the link to `entry`.
  defp expect(entry, path) do
    base = Terminal.RexPages.local_base()
    RexPageFocus.expect(entry["page_block_id"], base && base <> path, runner: runner())
  end

  @doc "The HTTP status and words for a refused go."
  def http_error({:unknown_origin, origin}),
    do: {400, OriginRouter.unknown_origin_message(origin)}

  def http_error(:not_found), do: {404, "not_found"}

  def http_error({:forward_failed, name, reason}),
    do: {502, "forward to #{name} failed: #{inspect(reason)}"}

  def http_error({:absent, name}), do: {502, Shuttle.Opener.absent_message(name)}
  def http_error(reason) when is_binary(reason), do: {502, reason}
  def http_error(reason), do: {502, inspect(reason)}

  defp here(fiber_id, opts) do
    with {:ok, fiber} <- OpenTrace.step(:fiber, fn -> fiber(fiber_id) end) do
      case Poller.live_worker(fiber["uid"] || fiber_id) do
        nil -> if opts[:live_only], do: {:ok, @none}, else: show_place(fiber, opts)
        worker -> show(worker.session, opts)
      end
    end
  end

  defp show_place(fiber, opts) do
    if pages?() do
      {found, app} =
        beside_app(opts, fn ->
          OpenTrace.step(:place, fn -> RexLayout.ensure_place(runner(), fiber) end)
        end)

      with {:ok, place} <- found, {:ok, moved} <- move(place, app, opts) do
        {:ok, if(moved, do: @view, else: @unshown_view)}
      end
    else
      {:ok, @none}
    end
  end

  defp fiber(fiber_id) do
    case FiberDocuments.get(fiber_id) do
      {:ok, %{fibers: [%{fiber: fiber} | _]}} -> {:ok, fiber}
      {:ok, %{fibers: []}} -> person_fiber(fiber_id)
      {:error, reason} -> {:error, "could not read #{fiber_id}: #{inspect(reason)}"}
    end
  end

  defp person_fiber(fiber_id) do
    PersonPosts.received()
    |> PersonPosts.rows(MapSet.new())
    |> Enum.find(fn row -> row.fiber["uid"] == fiber_id or row.path == fiber_id end)
    |> case do
      nil -> {:error, :not_found}
      row -> {:ok, Map.put(row.fiber, "slug", row.path)}
    end
  end

  defp show(name, opts) do
    {found, {platform, _} = app} =
      beside_app(opts, fn ->
        OpenTrace.step(:locate, fn -> Terminal.locate_target(runner(), name) end)
      end)

    case found do
      {Rex, binding} ->
        # Showing a worker hidden from the view would make it a window.
        if opts[:live_only] && !is_binary(binding["window_id"]) do
          {:ok, @unshown}
        else
          with {:ok, moved} <- move(binding, app, opts),
               do: {:ok, if(moved, do: @live, else: @unshown)}
        end

      {Terminal.Tmux, _} ->
        cond do
          opts[:live_only] -> {:ok, @unshown}
          opts[:forwarded] || platform == :ios -> {:ok, Map.put(@unshown, :tmux_session, name)}
          true -> opened(opener().open(name, nil))
        end

      nil ->
        {:ok, @unshown}
    end
  end

  # The app to move is looked up beside `find`: each is a `rex` process or more,
  # and neither needs the other's answer.
  defp beside_app(opts, find) do
    app = Task.async(fn -> Shuttle.Rex.asking_app(runner(), opts[:client], platform(opts)) end)
    found = find.()
    {found, OpenTrace.step(:app_client, fn -> Task.await(app, :infinity) end)}
  end

  defp move(binding, {platform, client}, opts) do
    if platform == :ios, do: RexPageFocus.clear_single_open()

    with {:ok, moved} <- Rex.select_binding(runner(), binding, client: client),
         :ok <- if(moved, do: bring_forward(platform, opts), else: :ok),
         do: {:ok, moved}
  end

  defp bring_forward(platform, opts) do
    if platform == :macos and !opts[:forwarded] and Keyword.get(opts, :activate, true),
      do: Rex.activate_app(runner()),
      else: :ok
  end

  defp platform(opts), do: Keyword.get(opts, :platform, :macos)

  defp there(remote, fiber_id, opts) do
    platform = asking_platform(opts)
    if platform == :ios, do: RexPageFocus.clear_single_open()
    body = %{"fiber_id" => fiber_id, "forwarded" => true}
    body = if opts[:live_only], do: Map.put(body, "live_only", true), else: body
    body = if platform == :ios, do: Map.put(body, "platform", "ios"), else: body

    case OpenTrace.step(:forward, fn ->
           OriginRouter.forward(remote, "/api/v1/go", body, forward_timeout_ms: @owner_ms)
         end) do
      {:forwarded, 200, body} ->
        case Jason.decode(body) do
          {:ok, %{"went" => true} = reply} ->
            place = if reply["place"] in ["live", "view"], do: reply["place"], else: "live"
            with :ok <- bring_forward(platform, opts), do: {:ok, %{went: true, place: place}}

          {:ok, %{"tmux_session" => name}} when is_binary(name) and platform == :macos ->
            if opts[:live_only],
              do: {:ok, @unshown},
              else: opened(opener().open(name, remote.name))

          {:ok, %{"went" => false, "place" => place}} when place in ["live", "view", "none"] ->
            {:ok, %{went: false, place: place}}

          _ ->
            {:error, "#{remote.name} answered go without saying where it went"}
        end

      {:forwarded, _status, _body} = refused ->
        refused

      {:error, _} = error ->
        error
    end
  end

  defp opened(:ok), do: {:ok, @live}
  defp opened({:error, {:absent, _}}), do: {:ok, @unshown}
  defp opened({:error, _} = error), do: error

  defp pages?, do: Terminal.primary() == Rex and match?({:ok, _}, Shuttle.Host.pages())

  defp desk?,
    do: Terminal.primary() == Rex and match?({:ok, %{desk: true}}, Shuttle.Host.pages())

  defp opener, do: Env.app(:opener_impl, Shuttle.Opener)
  defp runner, do: Env.app(:rex_runner, Shuttle.Runner.Default)
end
