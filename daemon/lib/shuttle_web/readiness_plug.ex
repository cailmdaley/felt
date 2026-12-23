defmodule ShuttleWeb.ReadinessPlug do
  @moduledoc """
  Fail fast on API routes whose state is not safe to serve until boot completes.

  The board shell and the pages remain available before Poller
  initialization, as do version, whoami, the API contract, direct text/file message delivery, peer
  discovery, the append-only local session ledger and deploy runs. Plug.Static runs before
  this gate, so its assets also load. The booting response intentionally has no
  Retry-After header: HTTP clients such as OTP :httpc may replay POST requests
  when that header accompanies 503.
  """

  @behaviour Plug

  import Plug.Conn

  @available_during_boot [
    {"GET", "/api/v1/version"},
    {"HEAD", "/api/v1/version"},
    {"GET", "/api/v1/whoami"},
    {"GET", "/api/v1/contract"},
    {"POST", "/api/v1/messages"},
    {"POST", "/api/v1/messages/files"},
    {"GET", "/api/v1/peers"},
    {"GET", "/api/v1/sessions"}
  ]

  @impl true
  def init(opts), do: opts

  @impl true
  def call(conn, _opts) do
    readiness = Shuttle.Readiness.status()

    if readiness.ready or request_available_during_boot?(conn) do
      conn
    else
      conn
      |> put_resp_content_type("application/json")
      |> send_resp(
        :service_unavailable,
        Jason.encode!(%{
          error:
            if(readiness.boot_hold && readiness.boot_hold.reason != "booting",
              do: "boot_hold",
              else: "booting"
            ),
          boot_hold: readiness.boot_hold,
          boot: readiness.boot,
          ready: false,
          pending: readiness.pending,
          elapsed_ms: readiness.duration_ms
        })
      )
      |> halt()
    end
  end

  # A deploy run is files on disk; its caller reads it across the restart the
  # run itself causes, while the replacement daemon is still booting.
  defp request_available_during_boot?(%Plug.Conn{request_path: "/api/v1/deploy/runs" <> _}),
    do: true

  defp request_available_during_boot?(conn),
    do: {conn.method, conn.request_path} in @available_during_boot or page?(conn)

  # The router's own page routes, so a new page loads during boot unlisted here.
  defp page?(conn) do
    match?(
      %{plug: ShuttleWeb.SpaController},
      Phoenix.Router.route_info(ShuttleWeb.Router, conn.method, conn.request_path, conn.host)
    )
  end
end
