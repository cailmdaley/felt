defmodule ShuttleWeb.NowController do
  @moduledoc """
  `GET /api/v1/now`: what waits on the human, what runs and what just ended
  across the fleet, in the order they would want it (`Shuttle.Now`).
  """

  use Phoenix.Controller, formats: [:json]

  def show(conn, _params), do: json(conn, Shuttle.Now.fetch())
end
