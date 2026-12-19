defmodule ShuttleWeb.QuarantineController do
  @moduledoc """
  Agent-API endpoint: POST /api/v1/quarantine/release

  Releases the Poller's boot quarantine, restoring fresh launch authority to a
  restarted daemon. A restart parks fresh autonomous launches (`pending_launch`
  in the state snapshot) while dirty-death resumes stay automatic.
  Explicit release is idempotent; a boot after a healthy, released run releases itself (`Shuttle.DaemonHeartbeat`).
  Optional `expected: {incarnation, release_path}` binds this request to a verified daemon;
  a replacement incarnation is refused rather than inheriting that authority.

  **Owner-routed.** A held card is served by the daemon that OWNS it, and the
  quarantine lives in that daemon's Poller — so the release must land there.
  The body may carry `origin` (the owning host the composite board stamped on
  the card); it routes through `Shuttle.OriginRouter` exactly like the other
  write endpoints. `nil` / `"local"` / this daemon's own id releases the local
  quarantine; a configured remote forwards over the tunnel. This lets the
  kanban's `⏹︎ held` → `▶ release` click free a remote-owned host's parked
  launches, not just the local board's.

  Returns: 200  %{ok: true, boot_quarantine: false}
           409  %{ok: false, error: "incarnation_mismatch"} on expected-identity mismatch
           502  %{ok: false, error: "forward_failed"} on a tunnel failure
           503  %{ok: false, error: "poller_unavailable"} when no Poller runs
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [relay_json: 3, route_host: 5, unknown_origin_ok_false: 2]

  alias Shuttle.{OriginRouter, Remote}

  def create(conn, params) do
    origin = Map.get(params, "origin")

    route_host(
      conn,
      origin,
      fn -> release_local(conn, Map.get(params, "expected")) end,
      fn %Remote{} = remote -> forward(conn, remote, origin, params) end,
      # Releasing is dispatch AUTHORITY: unknown origins are refused with 400
      # rather than degrading to local.
      &unknown_origin_ok_false/2
    )
  end

  defp release_local(conn, expected) do
    case release(expected) do
      :ok ->
        json(conn, %{ok: true, boot_quarantine: false})

      {:error, :incarnation_mismatch} ->
        conn |> put_status(:conflict) |> json(%{ok: false, error: "incarnation_mismatch"})

      {:error, reason} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{ok: false, error: "poller_unavailable", reason: inspect(reason)})
    end
  end

  defp forward(conn, remote, origin, params) do
    relay_json(
      conn,
      OriginRouter.forward(
        remote,
        "/api/v1/quarantine/release",
        Map.take(params, ["origin", "expected"])
      ),
      fn name, reason ->
        %{
          ok: false,
          error: "forward_failed",
          origin: origin,
          reason: "forward to #{name} failed: #{inspect(reason)}"
        }
      end
    )
  end

  defp release(expected) do
    Shuttle.Poller.release_boot_quarantine(Shuttle.Env.server(Shuttle.Poller), expected)
  catch
    :exit, reason -> {:error, reason}
  end
end
