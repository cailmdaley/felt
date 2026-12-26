defmodule ShuttleWeb.DrawingController do
  @moduledoc """
  `GET /api/v1/drawing?path=…&at=…[&origin=…]`: the first screen of an HTML page
  as a phone sees it, in drawing operations (`Shuttle.PageDrawings`).

  `path` is the page's absolute path on `origin`, this host's when absent, and
  `at` the time it last changed (`modified_at` of `GET /file-info`). The daemon
  that is asked draws the page, whichever host has it.

  200 `{"light": drawing, "dark": drawing}`, with an `ETag` that moves when the
  page or the drawing code does. The first answer for a changed page takes about
  a second. 400 without an absolute `.html` path and an `at`; 502 when the page
  could not be drawn, with the reason.
  """

  use Phoenix.Controller, formats: [:json]

  import Plug.Conn
  import ShuttleWeb.RelayHelpers, only: [if_none_match?: 2]

  alias Shuttle.PageDrawings

  def show(conn, %{"path" => path, "at" => at} = params)
      when is_binary(path) and is_binary(at) and at != "" do
    if Path.type(path) == :absolute and MIME.from_path(path) == "text/html",
      do: answer(conn, %{origin: origin(params), path: path, at: at}),
      else: refuse(conn, 400, "path must be an absolute path to an HTML page")
  end

  def show(conn, _params), do: refuse(conn, 400, "path and at are required")

  defp origin(%{"origin" => origin}) when is_binary(origin) and origin != "", do: origin
  defp origin(_params), do: Shuttle.Poller.own_host_id()

  defp answer(conn, page) do
    with {:ok, version} <- PageDrawings.version(page) do
      etag = ~s(W/"#{version}")

      conn =
        conn |> put_resp_header("etag", etag) |> put_resp_header("cache-control", "no-cache")

      if if_none_match?(conn, etag) do
        send_resp(conn, 304, "")
      else
        with {:ok, drawing} <- PageDrawings.get(page, version),
             do: conn |> put_resp_content_type("application/json") |> send_resp(200, drawing)
      end
    end
    |> case do
      {:error, reason} -> refuse(conn, 502, reason)
      sent -> sent
    end
  end

  defp refuse(conn, status, error), do: conn |> put_status(status) |> json(%{error: error})
end
