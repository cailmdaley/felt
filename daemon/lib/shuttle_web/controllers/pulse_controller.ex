defmodule ShuttleWeb.PulseController do
  @moduledoc "Compact four-part fleet summary (`GET /api/v1/pulse`)."
  use Phoenix.Controller, formats: [:json]

  alias Shuttle.PulseSummary

  def show(conn, _params) do
    conn
    |> put_resp_header("cache-control", "no-cache")
    |> json(PulseSummary.fetch())
  end
end
