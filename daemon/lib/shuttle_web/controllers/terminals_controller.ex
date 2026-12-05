defmodule ShuttleWeb.TerminalsController do
  @moduledoc """
  List a host's live worker terminals: `GET /api/v1/terminals`.

  Every terminal Shuttle launched (`Shuttle.Terminal.list_launched/1`), with or
  without a fiber, so an operator can see a capture that never claimed one and
  kill it by name through `POST /api/v1/kill`. `?origin=<host>` asks that
  host's daemon. Answers `{ "host": ..., "terminals": [name, ...] }`, sorted.
  """

  use Phoenix.Controller, formats: [:json]
  import ShuttleWeb.RelayHelpers, only: [relay_bytes: 2, unknown_origin: 2]

  alias Shuttle.{OriginRouter, Poller, Terminal}

  def index(conn, params) do
    case OriginRouter.route(params["origin"]) do
      :local ->
        case Terminal.list_launched(runner()) do
          {:ok, names} ->
            json(conn, %{host: Poller.own_host_id(), terminals: Enum.sort(names)})

          {:error, :unknown} ->
            conn |> put_status(503) |> json(%{error: "worker terminals could not be listed"})
        end

      {:remote, remote} ->
        relay_bytes(conn, OriginRouter.forward_get(remote, "/api/v1/terminals", params))

      {:error, {:unknown_origin, origin}} ->
        unknown_origin(conn, origin)
    end
  end

  defp runner, do: Shuttle.Env.app(:terminal_runner, Shuttle.Runner.Default)
end
