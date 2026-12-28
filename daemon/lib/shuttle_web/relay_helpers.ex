defmodule ShuttleWeb.RelayHelpers do
  @moduledoc """
  Shared request and response helpers for the API controllers.

  Every write endpoint behind `Shuttle.OriginRouter` relays the owning daemon's
  verbatim response on a forward, and surfaces a tunnel failure as a 502. The
  forwarded leg is identical across endpoints; the failure body differs per
  endpoint (the `*: false` envelope key it echoes), so the JSON helper takes the
  failure body as a builder.

  Import into a controller: `import ShuttleWeb.RelayHelpers`.
  """

  import Plug.Conn
  import Phoenix.Controller, only: [json: 2]

  alias Shuttle.FeltStores

  # How late `remember_validator/3` may miss what no version records.
  @remembered_ms 15_000

  @doc "Reject an explicit origin before any host-local operation."
  def unknown_origin(conn, origin) do
    conn
    |> put_status(400)
    |> json(%{error: Shuttle.OriginRouter.unknown_origin_message(origin)})
  end

  @doc "Reject an explicit origin with the settings-plane `%{ok: false, error: …}` envelope."
  def unknown_origin_ok_false(conn, origin) do
    conn
    |> put_status(400)
    |> json(%{ok: false, error: Shuttle.OriginRouter.unknown_origin_message(origin)})
  end

  @doc """
  Route an endpoint through `Shuttle.OriginRouter.route/1`: invokes `on_local.()`
  for local ownership, `on_remote.(remote)` for a configured remote, or renders
  400 via `unknown_origin/2` (or a custom `on_unknown.(conn, origin)` callback).
  """
  def route_origin(conn, origin, on_local, on_remote, on_unknown \\ &unknown_origin/2) do
    case Shuttle.OriginRouter.route(origin) do
      :local -> on_local.()
      {:remote, remote} -> on_remote.(remote)
      {:error, {:unknown_origin, name}} -> on_unknown.(conn, name)
    end
  end

  @doc """
  Route a host-scoped endpoint through `Shuttle.OriginRouter.route_host/1`.
  """
  def route_host(conn, origin, on_local, on_remote, on_unknown \\ &unknown_origin/2),
    do: route_origin(conn, origin, on_local, on_remote, on_unknown)

  @doc """
  Relay a JSON-bodied forward verbatim, or render a 502 tunnel failure.

  The forwarded body is already JSON the owning daemon produced, so it is sent
  as-is. On a forward failure, `on_failure.(name, reason)` builds the JSON map
  the endpoint surfaces (its `*: false` envelope plus `origin`/`error`).

  An owner that did not answer in time may still have done the work, so that is
  a 504 with `reason: "forward_timeout"` and a `message` saying so, never the
  502 of a request that failed.
  """
  def relay_json(conn, {:forwarded, status, body}, _on_failure) do
    conn |> put_resp_content_type("application/json") |> send_resp(status, body)
  end

  def relay_json(conn, {:error, {:forward_failed, name, :timeout}}, on_failure) do
    message =
      "#{name} did not answer in time, so this may still have gone through there. " <>
        "Check before sending it again."

    body = Map.merge(on_failure.(name, :timeout), %{reason: "forward_timeout", message: message})
    conn |> put_status(504) |> json(body)
  end

  def relay_json(conn, {:error, {:forward_failed, name, reason}}, on_failure) do
    conn |> put_status(502) |> json(on_failure.(name, reason))
  end

  @doc """
  `relay_json/3` with the settings-plane failure body,
  `%{ok: false, error: "forward to <name> failed: …"}`.
  """
  def relay_json(conn, result), do: relay_json(conn, result, &forward_failure/2)

  defp forward_failure(name, reason),
    do: %{ok: false, error: "forward to #{name} failed: #{inspect(reason)}"}

  @doc """
  Relay a byte-bodied forward verbatim, or render a 502 tunnel failure.

  The owning daemon already served the bytes through Phoenix, so `content_type`
  carries its own charset; relaying with a `nil` charset avoids appending a
  SECOND one (`image/png; charset=utf-8; charset=utf-8`), which browsers reject —
  a doubled charset renders a remote-owned image as a broken-image icon. Shared
  by the owner-routing GET endpoints (`/file`, `/sent-files`,
  `/api/v1/fibers/:id`), whose owning daemon returns raw bytes + a content-type.
  """
  def relay_bytes(conn, {:forwarded, status, content_type, body}) do
    conn |> put_resp_content_type(content_type, nil) |> send_resp(status, body)
  end

  def relay_bytes(conn, {:error, {:forward_failed, name, :away}}) do
    conn
    |> put_status(502)
    |> json(%{error: "#{name} can't be reached right now", reason: "away"})
  end

  def relay_bytes(conn, {:error, {:forward_failed, name, reason}}) do
    conn |> put_status(502) |> json(%{error: "forward to #{name} failed: #{inspect(reason)}"})
  end

  @doc """
  Relay an owner-routed file response with its representation and cache headers.
  The allowlist preserves range and conditional-GET semantics without leaking
  hop-by-hop headers from the remote HTTP connection.
  """
  def relay_file_bytes(conn, {:forwarded, status, headers, content_type, body}) do
    conn = if status == 304, do: conn, else: put_resp_content_type(conn, content_type, nil)

    conn =
      Enum.reduce(headers, conn, fn {name, value}, acc ->
        case String.downcase(name) do
          name
          when name in [
                 "accept-ranges",
                 "content-range",
                 "content-length",
                 "content-type",
                 "etag",
                 "last-modified",
                 "cache-control"
               ] ->
            put_resp_header(acc, name, value)

          _ ->
            acc
        end
      end)

    send_resp(conn, status, body)
  end

  def relay_file_bytes(conn, {:error, {:forward_failed, _name, _reason}} = result),
    do: relay_bytes(conn, result)

  @doc """
  Relay a plain-text forward verbatim, or render a 502 tunnel failure.

  Identical across the felt-edit / felt-nest / lifecycle endpoints, whose
  owning daemon returns `text/plain`.
  """
  def relay_text(conn, {:forwarded, status, body}) do
    conn |> put_resp_content_type("text/plain") |> send_resp(status, body)
  end

  def relay_text(conn, {:error, {:forward_failed, name, reason}}) do
    conn
    |> put_resp_content_type("text/plain")
    |> send_resp(502, "forward to #{name} failed: #{inspect(reason)}")
  end

  @doc """
  Render a local CLI-verb result as `text/plain`, mapping the shared error
  vocabulary the felt-edit / felt-nest / lifecycle local branches produce:

    * `{:ok, output}` → 200 with the output verbatim.
    * `{:error, binary}` → 400 with the message (a validation refusal).
    * `{:command_error, status, output}` → 422 `"<tool> exited <status>: <output>"`.
    * `{:error, kind, reason}` for `:timeout` or `:unavailable` → 503 with the reason.

  `tool` labels the 422 line (`"felt"` for the felt CLI, `"shuttle"` for the
  `shuttle` verbs). A caller that needs a side effect on success (a document
  refresh) keeps its own 200 branch and routes only the `else` failures here.
  """
  def send_cli_result(conn, _tool, {:ok, output}) do
    conn |> put_resp_content_type("text/plain") |> send_resp(200, output)
  end

  def send_cli_result(conn, _tool, {:error, :not_found, reason}) do
    conn |> put_resp_content_type("text/plain") |> send_resp(404, reason)
  end

  def send_cli_result(conn, _tool, {:error, reason}) when is_binary(reason) do
    conn |> put_resp_content_type("text/plain") |> send_resp(400, reason)
  end

  def send_cli_result(conn, tool, {:command_error, status, output}) do
    conn
    |> put_resp_content_type("text/plain")
    |> send_resp(422, "#{tool} exited #{status}: #{output}")
  end

  def send_cli_result(conn, _tool, {:error, kind, reason})
      when kind in [:timeout, :unavailable] do
    conn |> put_resp_content_type("text/plain") |> send_resp(503, reason)
  end

  @doc """
  Resolve a fiber id to its owning felt store and canonical address, mapping the
  resolution failures to the CLI-result error vocabulary `send_cli_result/3`
  renders. Shared by the felt-edit and felt-nest local branches, whose owning
  writer needs `-C <store>` and the store-relative address.
  """
  @spec store_for_fiber(String.t()) ::
          {:ok, String.t(), String.t()}
          | {:error, String.t()}
          | {:error, :timeout | :unavailable, String.t()}
  def store_for_fiber(fiber_id) do
    with {:ok, %{store: store, fiber_id: address}} <- FeltStores.resolve_fiber_or_error(fiber_id),
         do: {:ok, store, address}
  end

  @doc "True for a non-empty binary — the required-string guard the controllers share."
  def present?(value), do: is_binary(value) and value != ""

  @doc """
  Read a query param that must be a whole integer — an epoch-millisecond bound.

  Strict: the entire value must parse, so `from_ms=17e11` or a trailing-garbage
  bound is refused rather than silently truncated to a window the caller did not
  ask for. A missing param is `{:error, {:bad_param, key}}` unless `:default`
  supplies a value, which is how an *optional* bound is read
  (`integer_param(params, "since_ms", default: 0)`).
  """
  @spec integer_param(map(), String.t(), keyword()) ::
          {:ok, integer()} | {:error, {:bad_param, String.t()}}
  def integer_param(params, key, opts \\ []) do
    # `Keyword.fetch/2`, not `Keyword.get/2`: the latter cannot tell "no default
    # configured" from "the default is nil", which would turn a required bound's
    # 400 into `{:ok, nil}` and a 500 further down.
    case {Map.get(params, key), Keyword.fetch(opts, :default)} do
      {nil, {:ok, default}} ->
        {:ok, default}

      {value, _} when is_binary(value) ->
        case Integer.parse(value) do
          {int, ""} -> {:ok, int}
          _ -> {:error, {:bad_param, key}}
        end

      _ ->
        {:error, {:bad_param, key}}
    end
  end

  @doc "The 400 sentence for a required epoch-millisecond bound."
  def epoch_ms_message(key), do: "#{key} is required and must be an integer (epoch ms)"

  @doc """
  Render `{:bad_param, key}` from `integer_param/3` as a 400.

  Note the one word this sentence lacks against `epoch_ms_message/1`:
  optional `since_ms`/`until_ms` bounds default to an open window and only
  have to parse.
  """
  def bad_param(conn, key) do
    conn
    |> Plug.Conn.put_status(400)
    |> Phoenix.Controller.json(%{error: "#{key} must be an integer (epoch ms)"})
  end

  @doc """
  Serve a JSON body behind a **weak validator**, so a poller pays a header
  exchange instead of a full transfer whenever nothing has changed.

  `parts` is any term that decides the response: either the sources' cheap
  fingerprints (an events file's `{mtime, size}`, a git HEAD sha) **plus the
  request window**, or the assembled body itself when it is already in memory.
  It is hashed into a weak ETag; a matching `If-None-Match` short-circuits to
  304 and `body_fun` is never called, so neither the read nor the JSON
  encoding is paid. `Cache-Control: no-cache` makes a browser revalidate a
  stored copy on every request instead of reusing it unasked.
  """
  def json_with_validator(conn, parts, body_fun) when is_function(body_fun, 0) do
    etag = weak_etag(parts)

    conn =
      conn
      |> put_resp_header("etag", etag)
      |> put_resp_header("cache-control", "no-cache")

    if if_none_match?(conn, etag) do
      send_resp(conn, 304, "")
    else
      json(conn, body_fun.())
    end
  end

  @doc """
  Answer a repeated conditional read without computing the body its ETag is over.

  `versions` is a term that moves whenever the body does; `respond` serves the
  body through `json_with_validator/3`. The ETag it set is remembered for 15 s
  under `versions`, and a request that still holds it is answered 304 from
  there. What moves the body with no version of its own, such as a due day that
  comes, is late by that long at most.

  `versions` is read before the body is built, so a change between the two
  leaves the new ETag under versions that never come back, never the old one
  under the new.
  """
  def remember_validator(conn, versions, respond) when is_function(respond, 1) do
    key = {__MODULE__, conn.request_path, etag_hash(versions)}

    with {:ok, etag} <- Shuttle.RuntimeCache.peek(key),
         true <- if_none_match?(conn, etag) do
      conn
      |> put_resp_header("etag", etag)
      |> put_resp_header("cache-control", "no-cache")
      |> send_resp(304, "")
    else
      _ ->
        conn = respond.(conn)

        # An error answer sets none.
        with [etag] <- get_resp_header(conn, "etag"),
             do: Shuttle.RuntimeCache.put(key, etag, @remembered_ms)

        conn
    end
  end

  @doc """
  SHA-256 of the deterministically term-encoded parts, hex, truncated to 32
  chars — collision-resistant enough for a cache validator, short enough for a
  header.

  Bare: the caller wraps it in weak (`W/"…"`) or strong (`"…"`) quoting, which
  is the distinction each route makes for itself.
  """
  def etag_hash(parts) do
    :crypto.hash(:sha256, :erlang.term_to_binary(parts, [:deterministic]))
    |> Base.encode16(case: :lower)
    |> binary_part(0, 32)
  end

  @doc """
  A weak validator over `parts` — `W/"<etag_hash>"`.
  """
  def weak_etag(parts), do: ~s(W/"#{etag_hash(parts)}")

  @doc """
  Pack a pre-encoded JSON response with its ETag and pre-compressed gzip bytes
  so cached snapshots skip per-request JSON encoding and gzip compression.
  """
  def pack_cached_json(etag, encoded) when is_binary(etag) and is_binary(encoded) do
    %{etag: etag, encoded: encoded, gzipped: :zlib.gzip(encoded)}
  end

  @doc """
  Serve a packed cached JSON response (`pack_cached_json/2`), answering 304 on
  a matching `If-None-Match` and sending the pre-compressed gzip bytes when the
  client accepts `gzip`.
  """
  def serve_cached_json(conn, %{etag: etag, encoded: encoded, gzipped: gzipped}) do
    conn =
      conn
      |> put_resp_header("etag", etag)
      |> put_resp_header("cache-control", "no-cache")
      |> put_resp_header("vary", "accept-encoding")

    cond do
      if_none_match?(conn, etag) ->
        send_resp(conn, 304, "")

      accepts_gzip?(conn) ->
        conn
        |> put_resp_content_type("application/json")
        |> put_resp_header("content-encoding", "gzip")
        |> send_resp(200, gzipped)

      true ->
        conn
        |> put_resp_content_type("application/json")
        |> send_resp(200, encoded)
    end
  end

  defp accepts_gzip?(conn) do
    conn
    |> get_req_header("accept-encoding")
    |> Enum.any?(fn value ->
      value
      |> String.downcase()
      |> String.split(",")
      |> Enum.any?(fn part ->
        case String.split(String.trim(part), ";") do
          ["gzip" | params] -> not Enum.any?(params, &(String.trim(&1) == "q=0"))
          _ -> false
        end
      end)
    end)
  end

  @doc """
  Whether the request's `If-None-Match` names this etag, alone or in a list.
  """
  def if_none_match?(conn, etag) do
    conn
    |> get_req_header("if-none-match")
    |> Enum.flat_map(&String.split(&1, ","))
    |> Enum.any?(&(String.trim(&1) == etag))
  end

  @doc """
  Cheap change fingerprint for a file: `{mtime, size}`, or `nil` when it does
  not exist. A missing file's `nil` is itself a stable token — a host that has
  never written the file 304s forever, correctly.
  """
  defdelegate file_token(path), to: Shuttle.FileToken, as: :of

  @doc """
  The change tokens of a file that rotates by rename to a `.1` sibling — the
  hook stream and both ledgers. Their readers stream both files, so a
  validator over the live file alone would miss the sibling vanishing.
  """
  def rotating_file_tokens(path), do: {file_token(path), file_token(path <> ".1")}
end
