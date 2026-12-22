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
  `"map"` or `"channels"` (`Shuttle.Go.surface/1`), answering `place` with the
  target, or `"none"` when Rex holds no Desk; 400 for any other target.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [relay_json: 3]

  def create(conn, %{"target" => target} = params) when is_binary(target) do
    kind = Enum.find(Shuttle.Terminal.RexPages.surface_kinds(), &(Atom.to_string(&1) == target))

    case asking_app(params) do
      {:ok, app} when kind != nil -> answer(conn, Shuttle.Go.surface(kind, app))
      {:ok, _} -> refuse(conn, 400, "unknown target: #{target}")
      {:error, message} -> refuse(conn, 400, message)
    end
  end

  def create(conn, %{"fiber_id" => fiber_id} = params)
      when is_binary(fiber_id) and fiber_id != "" do
    opts = [forwarded: params["forwarded"] == true, live_only: params["live_only"] == true]

    case asking_app(params) do
      {:ok, app} -> answer(conn, Shuttle.Go.go(fiber_id, params["origin"], opts ++ app))
      {:error, message} -> refuse(conn, 400, message)
    end
  end

  def create(conn, _params), do: conn |> put_status(400) |> json(%{error: "fiber_id is required"})

  defp answer(conn, {:ok, answer}), do: json(conn, answer)

  defp answer(conn, {:forwarded, _, _} = refused),
    do: relay_json(conn, refused, fn _, _ -> %{} end)

  defp answer(conn, {:error, reason}) do
    {status, error} = Shuttle.Go.http_error(reason)
    refuse(conn, status, error)
  end

  defp refuse(conn, status, error),
    do: conn |> put_status(status) |> json(%{went: false, error: error})

  defp asking_app(params) do
    client = if is_binary(params["client_id"]), do: params["client_id"]

    case params["platform"] do
      platform when platform in [nil, "macos"] -> {:ok, [client: client, platform: :macos]}
      "ios" -> {:ok, [client: client, platform: :ios]}
      other -> {:error, "unknown platform: #{inspect(other)}"}
    end
  end
end
