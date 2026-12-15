defmodule ShuttleWeb.WhoamiController do
  @moduledoc """
  Agent-API endpoint: GET /api/v1/whoami

  Tells the caller who this daemon takes them to be (`ShuttleWeb.CallerPlug`):
  the owner or a trusted person. Open to both, so a person newly added to the
  people file can check their own entry.
  """

  use Phoenix.Controller, formats: [:json]

  def show(conn, _params) do
    caller = conn.assigns.caller

    json(
      conn,
      caller
      |> ShuttleWeb.TrustPlug.describe()
      |> Map.put(:identity, Atom.to_string(caller.identity))
      |> Map.put(:host, Shuttle.Poller.daemon_host_id())
    )
  end
end
