defmodule Shuttle.Go do
  @moduledoc """
  The one verb that moves Rex: `go` shows a fiber's live worker in the Mac's
  Rex app (`POST /api/v1/go`). It never starts a worker, and it touches neither
  the voice target nor a board.

  The request is owner-routed like `/transition`. The owner resolves the fiber
  and its live worker. A worker in the owner's Rex server has its window
  selected in the macOS app client attached to that server, and in no other
  client; the daemon the human asked then brings the Rex app forward. A fiber
  without a live worker (including resting, draft, tempered, or discarded
  fibers) opens a view-only Rex place when pages are enabled, unless `live_only`
  requests an existing Rex worker window without creating one. A tmux worker
  opens as the `/attach` viewer (`Shuttle.Opener.open/2`) on the daemon the
  human asked: an owner reached by a forward answers its session name instead,
  since only the asking daemon holds the display.

  The answer is `%{went: bool, place: "live" | "view" | "none"}`. `place` says
  whether the fiber has a live worker or a view-only place; `went: false` with
  place `live` or `view` means Rex could not show it (no Mac app attached to
  the worker's Rex server, or no terminal holding it).

  A request can name the Rex app it came from (`asker/1`). That app moves in
  place of the Mac's, on a phone as on a Mac.
  """

  alias Shuttle.{Env, FiberDocuments, OpenTrace, OriginRouter, Poller, Remote, Terminal}
  alias Shuttle.Terminal.{Rex, RexLayout, RexPageFocus}

  @none %{went: false, place: "none"}
  @live %{went: true, place: "live"}
  @unshown %{went: false, place: "live"}
  @view %{went: true, place: "view"}
  @unshown_view %{went: false, place: "view"}

  @type answer :: %{
          required(:went) => boolean(),
          required(:place) => String.t(),
          optional(atom()) => term()
        }

  @doc """
  The Rex app a request asks to move, as the `:platform` and `:client` options
  of `go/3` and `surface/2`. `platform` is `"macos"` or `"ios"`. `client_id` is
  the Rex client the request came from, whose platform stands in for a missing
  `platform`. With neither, the Mac's app moves.
  """
  @spec asker(map()) :: {:ok, keyword()} | {:error, String.t()}
  def asker(params) do
    client = params["client_id"]
    client = if is_binary(client) and client != "", do: client

    case params["platform"] do
      nil ->
        platform = (client && Shuttle.Rex.client_platform(runner(), client)) || :macos
        {:ok, [platform: platform, client: client]}

      "macos" ->
        {:ok, [platform: :macos, client: client]}

      "ios" ->
        {:ok, [platform: :ios, client: client]}

      other ->
        {:error, "unknown platform: #{inspect(other)}"}
    end
  end

  @doc """
  Go to `fiber_id`, owned by `origin`. With `forwarded: true` (an owner's leg
  of a hub's request) it selects without bringing the app forward and leaves a
  tmux worker's display to the hub. With `activate: false` it selects the tab
  quietly without bringing Rex forward. With `live_only: true` it selects only
  an existing Rex worker window, creating no window or viewer.

  `{:ok, answer}`, `{:forwarded, status, body}` for an owner's refusal relayed
  verbatim, or `{:error, reason}` (`http_error/1`).
  """
  @spec go(String.t(), String.t() | nil, keyword()) ::
          {:ok, answer()} | {:forwarded, non_neg_integer(), String.t()} | {:error, term()}
  def go(fiber_id, origin, opts \\ []) do
    forwarded? = Keyword.get(opts, :forwarded, false)
    app = app(opts)
    platform = app[:platform]
    activate? = Keyword.get(opts, :activate, true) and not forwarded? and platform == :macos
    live_only? = Keyword.get(opts, :live_only, false)

    OpenTrace.run(
      fiber_id,
      origin,
      fn ->
        case OriginRouter.route(origin) do
          {:error, _} = error ->
            error

          :local ->
            here(fiber_id, not forwarded? and platform == :macos, activate?, live_only?, app)

          {:remote, %Remote{} = remote} ->
            there(remote, fiber_id, activate?, live_only?, platform)
        end
      end,
      "Go"
    )
  end

  @doc """
  Go to a global page's tab in Rex (`RexPages.surfaces/0`: the Desk, the
  Fleet Map, Channels) when `pages.desk` is enabled.
  """
  @spec surface(atom(), keyword()) :: {:ok, answer()} | {:error, term()}
  def surface(kind, opts \\ []) do
    app = app(opts)
    activate? = Keyword.get(opts, :activate, true) and app[:platform] == :macos

    if Terminal.primary() == Rex and match?({:ok, %{desk: true}}, Shuttle.Host.pages()) do
      runner = runner()

      if app[:platform] == :ios, do: RexPageFocus.clear_single_open()

      with {:ok, entry} <- RexLayout.ensure_surface(runner, kind),
           {:ok, moved} <- Rex.select_binding(runner, entry, app),
           :ok <- if(moved and activate?, do: Rex.activate_app(runner), else: :ok) do
        {:ok, %{went: moved, place: Atom.to_string(kind)}}
      end
    else
      {:ok, @none}
    end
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

  defp app(opts),
    do: [platform: Keyword.get(opts, :platform, :macos), client: Keyword.get(opts, :client)]

  defp here(fiber_id, display?, activate?, live_only?, app) do
    with {:ok, fiber} <- OpenTrace.step(:fiber, fn -> fiber(fiber_id) end) do
      case Poller.live_worker(fiber["uid"] || fiber_id) do
        nil when live_only? -> {:ok, @none}
        nil -> show_place(fiber, activate?, app)
        worker -> show(worker.session, display?, activate?, live_only?, app)
      end
    end
  end

  defp show_place(fiber, activate?, app) do
    if Terminal.primary() == Rex and match?({:ok, _}, Shuttle.Host.pages()) do
      runner = runner()

      if app[:platform] == :ios, do: RexPageFocus.clear_single_open()

      with {:ok, place} <- OpenTrace.step(:place, fn -> RexLayout.ensure_place(runner, fiber) end),
           {:ok, moved} <- Rex.select_binding(runner, place, app),
           :ok <- if(moved and activate?, do: Rex.activate_app(runner), else: :ok) do
        {:ok, if(moved, do: @view, else: @unshown_view)}
      end
    else
      {:ok, @none}
    end
  end

  defp fiber(fiber_id) do
    case FiberDocuments.get(fiber_id) do
      {:ok, %{fibers: [%{fiber: fiber} | _]}} -> {:ok, fiber}
      {:ok, %{fibers: []}} -> {:error, :not_found}
      {:error, reason} -> {:error, "could not read #{fiber_id}: #{inspect(reason)}"}
    end
  end

  defp show(name, display?, activate?, live_only?, app) do
    runner = runner()

    case Terminal.locate_target(runner, name) do
      {Rex, %{"window_id" => wid} = binding} when live_only? and is_binary(wid) ->
        select(runner, binding, activate?, app)

      {Rex, _binding} when live_only? ->
        {:ok, @unshown}

      {Rex, binding} ->
        select(runner, binding, activate?, app)

      {Terminal.Tmux, _} when live_only? ->
        {:ok, @unshown}

      {Terminal.Tmux, _} when display? ->
        opened(opener().open(name, nil))

      {Terminal.Tmux, _} ->
        {:ok, Map.put(@unshown, :tmux_session, name)}

      nil ->
        {:ok, @unshown}
    end
  end

  defp select(runner, binding, activate?, app) do
    if app[:platform] == :ios, do: RexPageFocus.clear_single_open()

    with {:ok, moved} <- Rex.select_binding(runner, binding, app),
         :ok <- if(moved and activate?, do: Rex.activate_app(runner), else: :ok) do
      {:ok, if(moved, do: @live, else: @unshown)}
    end
  end

  defp there(remote, fiber_id, activate?, live_only?, platform) do
    if platform == :ios, do: RexPageFocus.clear_single_open()
    body = %{"fiber_id" => fiber_id, "forwarded" => true}
    body = if live_only?, do: Map.put(body, "live_only", true), else: body
    body = if platform == :ios, do: Map.put(body, "platform", "ios"), else: body

    case OpenTrace.step(:forward, fn -> OriginRouter.forward(remote, "/api/v1/go", body) end) do
      {:forwarded, 200, body} ->
        case Jason.decode(body) do
          {:ok, %{"went" => true} = reply} ->
            place = if reply["place"] in ["live", "view"], do: reply["place"], else: "live"

            with :ok <- if(activate?, do: Rex.activate_app(runner()), else: :ok),
                 do: {:ok, %{went: true, place: place}}

          {:ok, %{"tmux_session" => name}}
          when is_binary(name) and not live_only? and platform == :macos ->
            opened(opener().open(name, remote.name))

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

  defp opener, do: Env.app(:opener_impl, Shuttle.Opener)
  defp runner, do: Env.app(:rex_runner, Shuttle.Runner.Default)
end
