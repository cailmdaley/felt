defmodule ShuttleWeb.MapTerrainController do
  @moduledoc """
  `GET /api/v1/map/terrain` — serves the filtered Fleet Map terrain graph
  (`Shuttle.MapTerrain`).
  `GET /api/v1/map/citers?id=<fiber or directory>` — returns external citing
  fibers counted by the same lineage-excluding predicate.
  """

  use Phoenix.Controller, formats: [:json]

  def show(conn, _params) do
    case Shuttle.MapTerrain.fetch() do
      {:ok, payload} ->
        json(conn, payload)

      {:error, reason} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "map_terrain_failed", reason: inspect(reason)})
    end
  end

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
