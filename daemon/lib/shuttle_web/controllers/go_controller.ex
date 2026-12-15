defmodule ShuttleWeb.GoController do
  @moduledoc """
  `POST /api/v1/go {fiber_id, origin}`: move the Mac's Rex app to the fiber's
  live worker (`Shuttle.Go`). Owner-routed like `/transition`.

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
  `"map"` or `"channels"` (`Shuttle.Go.surface/1`), answering `place` with the
  target, or `"none"` when Rex holds no Desk; 400 for any other target.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [relay_json: 3]

  def create(conn, %{"target" => target} = params) when is_binary(target) do
    kind = Enum.find(Shuttle.Terminal.RexPages.surface_kinds(), &(Atom.to_string(&1) == target))

    with {:ok, platform} <- parse_platform(params["platform"]) do
      case kind && Shuttle.Go.surface(kind, platform: platform) do
        nil ->
          conn |> put_status(400) |> json(%{went: false, error: "unknown target: #{target}"})

        {:ok, answer} ->
          json(conn, answer)

        {:error, reason} ->
          {status, error} = Shuttle.Go.http_error(reason)
          conn |> put_status(status) |> json(%{went: false, error: error})
      end
    else
      {:error, message} -> conn |> put_status(400) |> json(%{went: false, error: message})
    end
  end

  def create(conn, %{"fiber_id" => fiber_id} = params)
      when is_binary(fiber_id) and fiber_id != "" do
    with {:ok, platform} <- parse_platform(params["platform"]) do
      case Shuttle.Go.go(fiber_id, params["origin"],
             forwarded: params["forwarded"] == true,
             live_only: params["live_only"] == true,
             platform: platform
           ) do
        {:ok, answer} ->
          json(conn, answer)

        {:forwarded, _, _} = refused ->
          relay_json(conn, refused, fn _, _ -> %{} end)

        {:error, reason} ->
          {status, error} = Shuttle.Go.http_error(reason)
          conn |> put_status(status) |> json(%{went: false, error: error})
      end
    else
      {:error, message} -> conn |> put_status(400) |> json(%{went: false, error: message})
    end
  end

  def create(conn, _params), do: conn |> put_status(400) |> json(%{error: "fiber_id is required"})

  defp parse_platform(nil), do: {:ok, :macos}
  defp parse_platform("macos"), do: {:ok, :macos}
  defp parse_platform("ios"), do: {:ok, :ios}
  defp parse_platform(other), do: {:error, "unknown platform: #{inspect(other)}"}
end
