defmodule ShuttleWeb.MapTerrainController do
  @moduledoc """
  `GET /api/v1/map/terrain` — serves the filtered Fleet Map terrain graph
  (`Shuttle.MapTerrain`), without the titles and uids of its leaves.
  `GET /api/v1/map/names?under=<id>` answers with those, for one place or, with
  no `under`, for the whole map.
  `GET /api/v1/map/findings` answers with the questions the notes tried or ask,
  and what the latest conclude (`Shuttle.MapTerrain.Findings`).
  `GET /api/v1/map/citers?id=<fiber or directory>` — returns external citing
  fibers counted by the same lineage-excluding predicate.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [if_none_match?: 2]

  # The body is encoded and compressed once per build. `x-shuttle-cache: stale`
  # says a refresh is running, so the page knows to ask again.
  def show(conn, _params) do
    case Shuttle.MapTerrain.fetch_body() do
      {:ok, body, state} ->
        conn
        |> put_resp_header("x-shuttle-cache", to_string(state))
        |> send_validated(body)

      {:error, reason} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "map_terrain_failed", reason: inspect(reason)})
    end
  end

  def names(conn, params) do
    under = with id when is_binary(id) <- params["under"], do: String.trim(id)

    case Shuttle.MapTerrain.names(if(under == "", do: nil, else: under)) do
      {:ok, body} ->
        send_validated(conn, body)

      {:error, :not_found} ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "not_found", id: under})

      {:error, reason} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "map_names_failed", reason: inspect(reason)})
    end
  end

  def findings(conn, _params) do
    case Shuttle.MapTerrain.findings() do
      {:ok, body} ->
        send_validated(conn, body)

      {:error, reason} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "map_findings_failed", reason: inspect(reason)})
    end
  end

  # JSON that compresses well and that the client keeps, revalidating it each time.
  defp send_validated(conn, %{gzip: gzip, etag: etag}) do
    conn =
      conn
      |> put_resp_header("etag", etag)
      |> put_resp_header("cache-control", "no-cache")
      |> put_resp_header("vary", "accept-encoding")
      |> put_resp_content_type("application/json")

    cond do
      if_none_match?(conn, etag) ->
        send_resp(conn, 304, "")

      accepts_gzip?(conn) ->
        conn |> put_resp_header("content-encoding", "gzip") |> send_resp(200, gzip)

      true ->
        send_resp(conn, 200, :zlib.gunzip(gzip))
    end
  end

  defp accepts_gzip?(conn) do
    conn
    |> get_req_header("accept-encoding")
    |> Enum.flat_map(&Plug.Conn.Utils.list/1)
    |> Enum.any?(&(&1 |> String.downcase() |> String.replace(" ", "") |> gzip_coding?()))
  end

  defp gzip_coding?("gzip"), do: true
  defp gzip_coding?("gzip;q=0" <> rest), do: rest =~ ~r/[1-9]/
  defp gzip_coding?("gzip;" <> _), do: true
  defp gzip_coding?(_), do: false

  def citers(conn, params) do
    id = (params["id"] || "") |> to_string() |> String.trim()
    scope = if params["scope"] == "fiber", do: "fiber", else: nil

    if id == "" do
      conn
      |> put_status(:bad_request)
      |> json(%{error: "missing_id"})
    else
      case Shuttle.MapTerrain.citers(id, scope: scope) do
        {:ok, result} ->
          json(conn, result)

        {:error, :not_found} ->
          conn
          |> put_status(:not_found)
          |> json(%{error: "not_found", id: id})

        {:error, reason} ->
          conn
          |> put_status(:service_unavailable)
          |> json(%{error: "map_citers_failed", reason: inspect(reason)})
      end
    end
  end
end
