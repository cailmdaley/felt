defmodule ShuttleWeb.KillController do
  @moduledoc """
  Hard-kill a live worker: `POST /api/v1/kill`.

  The kanban fires this when a running card is dragged off the in-flight
  column — "off in-flight means stopped." The worker's terminal is closed and
  its processes signalled until gone, and the daemon tears down its runtime
  state immediately, so the card reads as not-running on the next composite
  feed. The kill writes NO lifecycle verdict; the drag's column write
  (transition / lifecycle / felt-edit, fired right after) is the sole status
  authority.

  The body names the worker one of two ways:

    * `{ "fiber_id": "...", "origin": "..." }` — a fiber's worker
      (`Shuttle.Poller.kill_session/2`).
    * `{ "terminal": "...", "origin": "..." }` — a worker terminal by name,
      for a worker with no fiber, such as a capture that never claimed one
      (`Shuttle.Poller.kill_terminal/2`). Only a terminal Shuttle launched is
      stopped; any other name answers `killed: false`.

  Owner-routed via `Shuttle.OriginRouter`, exactly like `/felt-edit`: a
  local-owned worker is killed here; a remote-owned one forwards to the owning
  daemon's identical `/kill` over the tunnel (origin stripped), and its
  response is relayed verbatim. Only the owning daemon can stop its own worker,
  so the routing is load-bearing, not an optimization.

  Idempotent — naming a worker that is not live is a 200 `{ "killed": false }`.
  """

  use Phoenix.Controller, formats: [:json]
  import ShuttleWeb.RelayHelpers, only: [relay_json: 3]

  alias Shuttle.{OriginRouter, Poller, RemoteFiberRegistry}

  def create(conn, %{"fiber_id" => fiber_id} = params) when is_binary(fiber_id) do
    route(conn, params, %{fiber_id: fiber_id}, fn ->
      result = Poller.kill_session(fiber_id)
      # Poller.serve stamps liveness from state.running, so the kill's
      # synchronous teardown already drops the card off in-flight; the
      # document refresh keeps the cached doc consistent (belt-and-braces).
      with {:ok, session} when is_binary(session) <- result,
           do: Poller.refresh_document(fiber_id)

      result
    end)
  end

  def create(conn, %{"terminal" => name} = params) when is_binary(name) do
    route(conn, params, %{terminal: name}, fn -> Poller.kill_terminal(name) end)
  end

  def create(conn, _params) do
    conn |> put_status(400) |> json(%{error: "fiber_id or terminal is required"})
  end

  defp route(conn, params, subject, kill) do
    case OriginRouter.route(Map.get(params, "origin")) do
      {:error, {:unknown_origin, origin}} ->
        ShuttleWeb.RelayHelpers.unknown_origin(conn, origin)

      {:remote, remote} ->
        result = OriginRouter.forward(remote, "/api/v1/kill", conn.body_params)
        # A forwarded kill tore down the remote's worker; invalidate the
        # RemoteFiberRegistry feed cache so the board stops showing it live before
        # the next remote poll.
        RemoteFiberRegistry.refresh_after_forward(remote.name, result)

        relay_json(conn, result, fn name, reason ->
          %{error: "forward to #{name} failed: #{inspect(reason)}"}
        end)

      :local ->
        case kill.() do
          {:ok, :no_session} ->
            json(conn, Map.put(subject, :killed, false))

          {:ok, session} ->
            json(conn, Map.merge(subject, %{killed: true, session: session}))

          {:error, reason} ->
            conn
            |> put_status(500)
            |> json(Map.merge(subject, %{killed: false, error: reason}))
        end
    end
  end
end
