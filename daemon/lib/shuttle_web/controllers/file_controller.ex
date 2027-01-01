defmodule ShuttleWeb.FileController do
  @moduledoc """
  Serve file/asset bytes by absolute path: `GET /api/v1/file?path=…&origin=…`,
  report-relative assets via `GET /api/v1/file-assets/:origin/*path`, and
  metadata-only change probes via `GET /api/v1/file-info?path=…&origin=…`.

  Owner-routed via `Shuttle.OriginRouter`: local paths are resolved and served
  by `ShuttleWeb.FileServe` (including `OpenProbe` hang protection, sent-copy
  fallback, conditional `ETag`/304, and byte ranges); remote paths relay bytes,
  validators, and range metadata from the owning daemon, a whole file through
  this host's copy of it (`ShuttleWeb.FileCopies`). Every response passes
  through `ShuttleWeb.FileSecurityPlug`. HTML pages loaded into a frame
  (`Sec-Fetch-Dest: iframe`) receive `framed-runtime.js` at their head, and one
  asked for with `drawn=1` also the script that hands its frame a drawing of it
  (`Shuttle.PageDrawings`).
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers,
    only: [relay_bytes: 2, relay_file_bytes: 2, route_origin: 4]

  alias Shuttle.OriginRouter
  alias ShuttleWeb.{FileCopies, FileServe}

  def show(conn, %{"path" => path} = params) when is_binary(path) and path != "" do
    if framed_page?(conn, path) do
      scripts =
        if params["drawn"] == "1", do: [Shuttle.PageDrawings.runtime()], else: []

      serve_framed(conn, path, Map.get(params, "origin"), [
        Path.join(ShuttleWeb.Assets.dist(), "framed-runtime.js") | scripts
      ])
    else
      serve(conn, path, Map.get(params, "origin"))
    end
  end

  def show(conn, _params) do
    conn |> put_status(400) |> json(%{error: "path is required"})
  end

  defp serve(conn, path, origin) do
    route_origin(
      conn,
      origin,
      fn -> FileServe.serve_local(conn, path) end,
      fn remote -> relay_remote(conn, remote, path) end
    )
  end

  # A whole file comes through this host's copies; the browser's own validator is
  # answered from what they give.
  defp relay_remote(conn, remote, path) do
    if FileServe.head_request?(conn) or get_req_header(conn, "range") != [] do
      relay_file_bytes(
        conn,
        OriginRouter.forward_file_get(
          remote,
          "/api/v1/file",
          %{"path" => path},
          FileServe.conditional_headers(conn),
          method: if(FileServe.head_request?(conn), do: :head, else: :get)
        )
      )
    else
      case FileCopies.get(remote, path, FileServe.conditional_headers(conn)) do
        {:forwarded, 200, headers, type, _body} = answer ->
          etag = Enum.find_value(headers, fn {k, v} -> if String.downcase(k) == "etag", do: v end)

          if FileServe.not_modified?(conn, etag, nil),
            do: relay_file_bytes(conn, {:forwarded, 304, headers, type, ""}),
            else: relay_file_bytes(conn, answer)

        answer ->
          relay_file_bytes(conn, answer)
      end
    end
  end

  defp framed_page?(conn, path) do
    framed? =
      case get_req_header(conn, "sec-fetch-dest") do
        [dest] -> dest in ["iframe", "frame"]
        [] -> conn.assigns[:report_asset] == true
        _ -> false
      end

    framed? and conn.method == "GET" and not FileServe.head_request?(conn) and
      get_req_header(conn, "range") == [] and MIME.from_path(path) == "text/html"
  end

  defp serve_framed(conn, path, origin, scripts) do
    with {:ok, runtime} <- read_all(scripts),
         {:ok, body} <- framed_body(path, origin) do
      page = FileServe.with_framed_runtime(body, runtime)
      etag = FileServe.weak_etag(page)

      conn =
        conn
        |> put_resp_header("cache-control", "no-cache")
        |> put_resp_header("vary", "sec-fetch-dest")
        |> put_resp_header("etag", etag)

      if FileServe.not_modified?(conn, etag, nil),
        do: send_resp(conn, 304, ""),
        else: conn |> put_resp_content_type(MIME.from_path(path)) |> send_resp(200, page)
    else
      {:relay, forwarded} -> relay_file_bytes(conn, forwarded)
      {:resolved, resolution} -> FileServe.serve_resolved(conn, path, resolution)
      _ -> serve(conn, path, origin)
    end
  end

  defp read_all(paths) do
    case Shuttle.RuntimeCache.peek({__MODULE__, :framed_scripts, paths}) do
      {:ok, cached} ->
        {:ok, cached}

      :miss ->
        with {:ok, text} <- read_all_uncached(paths) do
          Shuttle.RuntimeCache.put({__MODULE__, :framed_scripts, paths}, text, 15_000)
          {:ok, text}
        end
    end
  end

  defp read_all_uncached(paths) do
    Enum.reduce_while(paths, {:ok, ""}, fn path, {:ok, read} ->
      case Shuttle.FS.read(path) do
        {:ok, text} -> {:cont, {:ok, read <> text}}
        error -> {:halt, error}
      end
    end)
  end

  defp framed_body(path, origin) do
    hash_limit = FileServe.hash_limit()

    case OriginRouter.route(origin) do
      {:remote, remote} ->
        case FileCopies.get(remote, path) do
          {:forwarded, 200, _headers, _content_type, body}
          when is_binary(body) and byte_size(body) <= hash_limit ->
            {:ok, body}

          {:forwarded, 200, _headers, _content_type, _body} ->
            :error

          forwarded ->
            {:relay, forwarded}
        end

      :local ->
        if Path.type(path) == :absolute, do: framed_local(path), else: :error

      _ ->
        :error
    end
  end

  defp framed_local(path) do
    hash_limit = FileServe.hash_limit()

    case FileServe.resolve(path) do
      {:ok, source, %File.Stat{size: size}} = found when size <= hash_limit ->
        case Shuttle.FS.read(source) do
          {:ok, body} -> {:ok, body}
          {:error, _reason} -> {:resolved, found}
        end

      resolution ->
        {:resolved, resolution}
    end
  end

  @doc false
  defdelegate with_framed_runtime(page, runtime), to: FileServe

  @doc """
  Serve a report-relative asset under an owner-prefixed URL.
  """
  def asset(conn, %{"origin" => origin, "path" => segments} = params)
      when is_binary(origin) and is_list(segments) and segments != [] do
    conn
    |> assign(:report_asset, true)
    |> show(%{params | "path" => Path.join(["/" | segments])})
  end

  def asset(conn, _params), do: show(conn, %{})

  @doc """
  Return cheap metadata for a file without reading its bytes.
  """
  def info(conn, %{"path" => path} = params) when is_binary(path) and path != "" do
    route_origin(
      conn,
      Map.get(params, "origin"),
      fn -> FileServe.serve_info(conn, path) end,
      fn remote ->
        relay_bytes(
          conn,
          OriginRouter.forward_get(remote, "/api/v1/file-info", %{"path" => path})
        )
      end
    )
  end

  def info(conn, _params) do
    conn |> put_status(400) |> json(%{error: "path is required"})
  end
end
