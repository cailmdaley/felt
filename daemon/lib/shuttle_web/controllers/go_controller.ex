defmodule ShuttleWeb.GoController do
  @moduledoc """
  `POST /api/v1/go {fiber_id, origin}`: move a Rex app to the fiber's live
  worker (`Shuttle.Go`). Owner-routed like `/transition`. `client_id`, the Rex
  client that asked, names the app; else `platform` does, `"macos"` or `"ios"`,
  and with neither it is the Mac's.

  200 `{went, place}`: `place` is `"live"` for a live worker, `"view"` for a
  view-only Rex place (including resting, draft, tempered, or discarded fibers
  when pages are enabled), or `"none"` when pages are disabled and no worker is
  live; `went: false` with `"live"` or `"view"` means Rex could not show it.
  With `live_only: true`, selects an existing Rex worker window and creates none;
  a fiber without a live worker answers `went: false, place: "none"`.
  400 for a missing `fiber_id` or an unknown origin, 404 for an unknown fiber,
  502 when Rex or the owner cannot be reached. An owner's refusal is relayed
  verbatim.

  `POST /api/v1/go {target}` goes to a global page's tab instead: `"desk"`,
  `"map"`, `"channels"` or `"queue"` (`Shuttle.Go.surface/1`), answering `place` with the
  target, or `"none"` when Rex holds no Desk; 400 for any other target.

  `POST /api/v1/go/link {fiber_id, origin}`, or `{target}`: the same place as a
  `rex://` link, moving no app (`Shuttle.Go.link/2`). 200 `{url, place}`, `url`
  null when no link can lead there; the refusals are those of `go`. With a
  target, `show` names another of this daemon's pages by its path and query
  (`/thread?f=…`), which then opens over that tab on the phone that follows the
  link.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [relay_json: 3]

  def create(conn, %{"target" => target} = params) when is_binary(target) do
    kind = surface(target)

    case Shuttle.Go.asker(params) do
      {:ok, asker} when kind != nil -> answer(conn, Shuttle.Go.surface(kind, asker))
      {:ok, _} -> refuse(conn, 400, "unknown target: #{target}")
      {:error, message} -> refuse(conn, 400, message)
    end
  end

  def create(conn, %{"fiber_id" => fiber_id} = params)
      when is_binary(fiber_id) and fiber_id != "" do
    opts = [forwarded: params["forwarded"] == true, live_only: params["live_only"] == true]

    case Shuttle.Go.asker(params) do
      {:ok, asker} -> answer(conn, Shuttle.Go.go(fiber_id, params["origin"], opts ++ asker))
      {:error, message} -> refuse(conn, 400, message)
    end
  end

  def create(conn, _params), do: conn |> put_status(400) |> json(%{error: "fiber_id is required"})

  def link(conn, %{"target" => target} = params) when is_binary(target) do
    kind = surface(target)

    cond do
      kind == nil -> refuse(conn, 400, "unknown target: #{target}")
      here?(params["show"]) -> answer(conn, Shuttle.Go.surface_link(kind, params["show"]))
      true -> refuse(conn, 400, "show must be a path on this daemon")
    end
  end

  def link(conn, %{"fiber_id" => fiber_id} = params) when is_binary(fiber_id) and fiber_id != "",
    do: answer(conn, Shuttle.Go.link(fiber_id, params["origin"]))

  def link(conn, params), do: create(conn, Map.take(params, []))

  # A page of this daemon's, or none.
  defp here?(nil), do: true
  defp here?("/" <> rest), do: not String.starts_with?(rest, ["/", "\\"])
  defp here?(_), do: false

  defp surface(target),
    do: Enum.find(Shuttle.Terminal.RexPages.surface_kinds(), &(Atom.to_string(&1) == target))

  defp answer(conn, {:ok, answer}), do: json(conn, answer)

  defp answer(conn, {:forwarded, _, _} = refused),
    do: relay_json(conn, refused, fn _, _ -> %{} end)

  defp answer(conn, {:error, reason}) do
    {status, error} = Shuttle.Go.http_error(reason)
    refuse(conn, status, error)
  end

  defp refuse(conn, status, error),
    do: conn |> put_status(status) |> json(%{went: false, error: error})
end
