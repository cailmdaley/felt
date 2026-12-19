defmodule ShuttleWeb.ProjectDirController do
  @moduledoc "Owner-routed worker directory validation without creating or arming a fiber."
  use Phoenix.Controller, formats: [:json]
  alias Shuttle.{CLI, OriginRouter}
  import ShuttleWeb.RelayHelpers, only: [relay_json: 2, route_host: 4, send_cli_result: 3]

  def resolve(conn, params) do
    route_host(
      conn,
      params["origin"],
      fn ->
        case params do
          %{"path" => path} when is_binary(path) and path != "" ->
            case CLI.run(["resolve-dir", path]) do
              {:ok, output} -> json(conn, %{path: String.trim(output)})
              error -> send_cli_result(conn, "shuttle", error)
            end

          _ ->
            send_cli_result(conn, "shuttle", {:error, "path is required"})
        end
      end,
      fn remote ->
        relay_json(conn, OriginRouter.forward(remote, "/api/v1/project-dir/resolve", conn.body_params))
      end
    )
  end
end
