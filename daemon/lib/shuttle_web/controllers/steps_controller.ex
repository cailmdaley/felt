defmodule ShuttleWeb.StepsController do
  @moduledoc """
  The steps agents took between notes (`Shuttle.Visits`).

  `GET /api/v1/steps` is this host's, by uid, for the hub that asks:

      {"host": "hub-mac", "weeks": [{"week": 2972, "steps": [["01K…", "01M…", 3]]}]}

  `GET /api/v1/map/steps?from=<id>` is the fleet's, from one place of the Fleet
  Map outward (`Shuttle.Visits.from/3`):

      {"from": "pando/felt", "to": [["pando/unions/psf", 41, 12.5, 60.0, 2972]]}

  Counting the fleet's visits takes seconds, so the count is kept for an hour.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [json_with_validator: 3, rotating_file_tokens: 1]

  alias Shuttle.{Env, Lock, MapTerrain, Poller, RuntimeCache, Visits}
  alias ShuttleWeb.TemporalComposite, as: Composite

  @kept_ms 3_600_000

  def show(conn, _params) do
    json_with_validator(conn, tokens(), fn ->
      %{host: Poller.own_host_id(), weeks: Visits.weeks()}
    end)
  end

  def map(conn, params) do
    with id when is_binary(id) and id != "" <- params["from"],
         {:ok, placed} <- placed() do
      this_week = Visits.week(System.system_time(:millisecond))
      json(conn, %{from: id, to: Visits.from(placed, id, this_week)})
    else
      {:error, reason} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "map_steps_failed", reason: inspect(reason)})

      _ ->
        conn |> put_status(:bad_request) |> json(%{error: "missing_from"})
    end
  end

  defp placed do
    with :miss <- RuntimeCache.peek(__MODULE__) do
      Lock.transaction(Env.scope_key(__MODULE__), fn ->
        with :miss <- RuntimeCache.peek(__MODULE__),
             {:ok, uids} <- MapTerrain.uids() do
          remote = Enum.flat_map(Composite.remote_entries(:steps), fn {_name, e} -> e.items end)

          {:ok,
           RuntimeCache.put(__MODULE__, Visits.place(Visits.weeks() ++ remote, uids), @kept_ms)}
        end
      end)
    end
  end

  defp tokens, do: rotating_file_tokens(Visits.default_path())
end
