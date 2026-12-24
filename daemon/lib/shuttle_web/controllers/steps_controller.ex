defmodule ShuttleWeb.StepsController do
  @moduledoc """
  The steps agents took between notes (`Shuttle.Visits`).

  `GET /api/v1/steps` is this host's, by uid, for the hub that asks:

      {"host": "hub-mac", "weeks": [{"week": 2972, "steps": [["01K…", "01M…", 3]]}]}

  `GET /api/v1/map/steps` is the fleet's, on the ids of the Fleet Map, each step
  `[week, a, b, sessions]` with `a` and `b` positions in `notes`:

      {"notes": ["pando/felt", "pando/unions"], "steps": [[2972, 0, 1, 3]],
       "origins": {…}}

  A remote is asked when the map asks, and its last answer stands in while it is
  away, as for the other cross-host feeds (`ShuttleWeb.TemporalComposite`).
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [json_with_validator: 3, rotating_file_tokens: 1]

  alias Shuttle.{MapTerrain, Poller, Visits}
  alias ShuttleWeb.TemporalComposite, as: Composite

  def show(conn, _params) do
    json_with_validator(conn, tokens(), fn ->
      %{host: Poller.own_host_id(), weeks: Visits.weeks()}
    end)
  end

  def map(conn, _params) do
    case MapTerrain.uids() do
      {:ok, uids, version} ->
        entries = Composite.remote_entries(:steps)

        json_with_validator(conn, Composite.validator({version, tokens()}, entries), fn ->
          remote = Enum.flat_map(entries, fn {_name, entry} -> entry.items end)

          (Visits.weeks() ++ remote)
          |> Visits.place(uids)
          |> Map.put(:origins, Composite.origins(entries))
        end)

      {:error, reason} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "map_steps_failed", reason: inspect(reason)})
    end
  end

  defp tokens, do: rotating_file_tokens(Visits.default_path())
end
