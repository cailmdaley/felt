defmodule ShuttleWeb.FileServe do
  @moduledoc """
  Local file resolution, metadata probes, cache validators, byte ranges, and
  framed-HTML runtime injection backing `ShuttleWeb.FileController`.
  """

  import Plug.Conn
  import Phoenix.Controller, only: [json: 2]

  @digest_limit 1024 * 1024
  @hash_limit 64 * 1024 * 1024
  @range_limit 4 * 1024 * 1024

  @media_types %{
    ".mp3" => "audio/mpeg",
    ".wav" => "audio/wav",
    ".m4a" => "audio/mp4",
    ".aac" => "audio/aac",
    ".ogg" => "audio/ogg",
    ".oga" => "audio/ogg",
    ".flac" => "audio/flac",
    ".opus" => "audio/ogg",
    ".mp4" => "video/mp4",
    ".m4v" => "video/x-m4v",
    ".mov" => "video/quicktime",
    ".webm" => "video/webm"
  }

  # POSIX mtime (per `time: :posix`) is seconds since 1970; Erlang's gregorian
  # seconds count from year 0. `http_date/1` uses this offset to convert between
  # the two, without ever touching a timezone.
  @gregorian_epoch_offset :calendar.datetime_to_gregorian_seconds({{1970, 1, 1}, {0, 0, 0}})

  @weekdays {"Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"}
  @months {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

  def hash_limit, do: @hash_limit

  # Plug.Head rewrites conn.method to GET; Bandit and the test adapter retain
  # the wire method so HEAD can skip all representation-body I/O.
  def head_request?(%{adapter: {_, %{method: "HEAD"}}}), do: true
  def head_request?(conn), do: conn.method == "HEAD"

  def conditional_headers(conn) do
    ["if-none-match", "if-modified-since", "range", "if-range"]
    |> Enum.flat_map(fn name -> Enum.map(get_req_header(conn, name), &{name, &1}) end)
  end

  def weak_etag(body) do
    digest = :crypto.hash(:sha256, body) |> Base.encode16(case: :lower)
    ~s(W/"sha256-#{digest}")
  end

  # Only the ETag decides a 304. `If-Modified-Since` alone never does:
  # whole-second timestamps can't see a same-second rewrite, and a false 304
  # freezes a report that is being rewritten while someone reads it.
  def not_modified?(conn, etag, _mtime) do
    case get_req_header(conn, "if-none-match") do
      [value | _] -> etag_matches?(value, etag)
      [] -> false
    end
  end

  # After the head's opening tag, else the html element's, else the doctype, so
  # the page keeps its rendering mode and the script runs before its own.
  def with_framed_runtime(page, runtime) do
    script =
      "<script data-shuttle-framed-runtime>" <>
        String.replace(runtime, "</", "<\\/") <> "</script>"

    at =
      Enum.find_value(
        [~r/<head\b[^>]*>/i, ~r/<html\b[^>]*>/i, ~r/<!doctype\b[^>]*>/i],
        0,
        fn tag ->
          case Regex.run(tag, page, return: :index) do
            [{start, length}] -> start + length
            nil -> nil
          end
        end
      )

    binary_part(page, 0, at) <> script <> binary_part(page, at, byte_size(page) - at)
  end

  # With `ignored`, also whether the file's repository keeps it out of Git.
  def serve_info(conn, path, ignored \\ false) do
    if Path.type(path) != :absolute do
      relative_path(conn)
    else
      info = info_for(path)

      info =
        if ignored,
          do: Map.put(info, :ignored, Shuttle.MapTerrain.Gitignore.keeps_out?(path)),
          else: info

      conn |> put_resp_header("cache-control", "no-store") |> json(info)
    end
  end

  def serve_local(conn, path) do
    if Path.type(path) != :absolute,
      do: relative_path(conn),
      else: serve_resolved(conn, path, resolve(path))
  end

  def serve_resolved(conn, path, {:ok, source, stat}),
    do: serve_with_validators(conn, {path, source}, stat)

  def serve_resolved(conn, _path, {:unreadable, reason}) do
    conn
    |> put_status(403)
    |> json(%{error: "owner could not read file", detail: unreadable_detail(reason)})
  end

  def serve_resolved(conn, _path, :missing), do: file_not_found(conn)

  # Where an absolute local path's bytes come from, decided once per request:
  # the regular file itself when this daemon's open of it returns, else the
  # copy the newest send of that path took. Whatever `stat` finds is probed
  # before its type is judged, since the open of a FIFO blocks too; nothing
  # whose probe did not pass is opened here.
  def resolve(path) do
    with {:ok, stat} <- Shuttle.FS.stat(path, time: :posix),
         :opens <- ShuttleWeb.OpenProbe.verdict(path),
         %File.Stat{type: :regular} <- stat do
      {:ok, path, stat}
    else
      :hangs -> sent_copy(path) || {:unreadable, :timeout}
      {:fails, words} -> sent_copy(path) || {:unreadable, words}
      _missing -> sent_copy(path) || :missing
    end
  end

  # A file's metadata without opening it: its own when this daemon may read
  # it, else its sent copy's, else what is known of it.
  defp info_for(path) do
    case info_stat(path) do
      {:ok, stat} ->
        if ShuttleWeb.OpenProbe.cached(path) == :hangs,
          do: copy_info(path) || Map.put(stat_info(stat), :readable, false),
          else: stat_info(stat)

      {:unreadable, stat} ->
        copy_info(path) || Map.put(stat_info(stat), :readable, false)

      :missing ->
        copy_info(path) || %{exists: false}
    end
  end

  defp copy_info(path) do
    with {:ok, _stored, stat} <- sent_copy(path), do: stat_info(stat)
  end

  defp info_stat(path) do
    case Shuttle.FS.stat(path, time: :posix) do
      {:ok, %File.Stat{type: :regular, access: access} = stat}
      when access in [:read, :read_write] ->
        {:ok, stat}

      {:ok, %File.Stat{type: :regular} = stat} ->
        {:unreadable, stat}

      _ ->
        :missing
    end
  end

  defp stat_info(stat), do: %{exists: true, modified_at: stat.mtime, size: stat.size}

  defp relative_path(conn), do: conn |> put_status(400) |> json(%{error: "path must be absolute"})

  # The newest retained send's copy of `path`, a regular file inside the copy
  # store and no link out of it.
  defp sent_copy(path) do
    with stored when is_binary(stored) <- Shuttle.EventStream.sent_copy(Shuttle.Env.expand(path)),
         {:ok, %File.Stat{type: :regular} = stat} <- Shuttle.FS.lstat(stored, time: :posix) do
      {:ok, stored, stat}
    else
      _ -> nil
    end
  end

  defp unreadable_detail(:timeout),
    do: "opening it did not finish within #{ShuttleWeb.OpenProbe.deadline_ms()} ms"

  defp unreadable_detail(words), do: "opening it failed: #{words}"

  # `file` is the requested path, which names the representation (its content
  # type and media handling), and the source its bytes are read from: the
  # path itself or its sent copy.
  defp serve_with_validators(conn, {path, source} = file, stat) do
    cond do
      stat.size > @digest_limit ->
        metadata = ~s(W/"stat-#{stat.mtime}-#{stat.size}-#{stat.inode}")

        etag =
          case large_digest(conn, path, source, stat) do
            nil -> metadata
            digest -> ~s(W/"sha256-#{digest}")
          end

        serve_representation(conn, file, nil, stat.mtime, stat.size, etag)

      head_request?(conn) ->
        serve_representation(conn, file, nil, stat.mtime, stat.size, nil)

      true ->
        # Hash and serve the same small snapshot, including same-second rewrites.
        case Shuttle.FS.read(source) do
          {:ok, body} ->
            serve_representation(conn, file, body, stat.mtime, byte_size(body), weak_etag(body))

          {:error, _reason} ->
            file_not_found(conn)
        end
    end
  end

  # A large document a reader polls whole is named by its content digest, read
  # once per settled version (`ShuttleWeb.FileDigests`), so an unchanged poll is
  # a 304 instead of the whole file again. Media and ranged reads stay bounded:
  # they use a remembered digest when there is one and never read to make one.
  defp large_digest(conn, path, source, stat) do
    whole_document? =
      not head_request?(conn) and get_req_header(conn, "range") == [] and
        stat.size <= @hash_limit and
        not Map.has_key?(@media_types, String.downcase(Path.extname(path)))

    if whole_document? do
      case ShuttleWeb.FileDigests.digest(source, stat) do
        {:ok, digest} -> digest
        :error -> nil
      end
    else
      ShuttleWeb.FileDigests.lookup(source, stat)
    end
  end

  defp serve_representation(conn, file, body, mtime, size, etag) do
    conn =
      conn
      |> put_resp_header("last-modified", http_date(mtime))
      |> put_resp_header("cache-control", "public, max-age=300")

    conn = if etag, do: put_resp_header(conn, "etag", etag), else: conn

    cond do
      not_modified?(conn, etag, mtime) ->
        send_resp(conn, 304, "")

      head_request?(conn) ->
        send_full(conn, file, nil, size)

      true ->
        case requested_range(conn, etag, mtime, size) do
          {:partial, first, last} -> send_partial(conn, file, body, size, first, last)
          :unsatisfiable -> send_unsatisfiable(conn, file, size)
          :ignore -> send_full(conn, file, body, size)
        end
    end
  end

  defp send_full(conn, {path, source}, body, size) do
    conn =
      conn
      |> representation_headers(path)
      |> put_resp_header("content-length", Integer.to_string(size))

    cond do
      head_request?(conn) -> send_resp(conn, 200, "")
      is_binary(body) -> send_resp(conn, 200, body)
      true -> send_file(conn, 200, source, 0, size)
    end
  end

  defp send_partial(conn, {path, source}, body, size, first, last) do
    length = last - first + 1

    conn =
      conn
      |> representation_headers(path)
      |> put_resp_header("content-range", "bytes #{first}-#{last}/#{size}")
      |> put_resp_header("content-length", Integer.to_string(length))

    if is_binary(body) do
      send_resp(conn, 206, binary_part(body, first, length))
    else
      send_file(conn, 206, source, first, length)
    end
  end

  defp send_unsatisfiable(conn, {path, _source}, size) do
    conn
    |> representation_headers(path)
    |> put_resp_header("content-range", "bytes */#{size}")
    |> put_resp_header("content-length", "0")
    |> send_resp(416, "")
  end

  defp representation_headers(conn, path) do
    conn =
      case Map.fetch(@media_types, String.downcase(Path.extname(path))) do
        {:ok, content_type} -> put_resp_content_type(conn, content_type, nil)
        :error -> put_resp_content_type(conn, MIME.from_path(path))
      end

    # A page loaded into a frame is served with the framed runtime at its head.
    conn =
      if MIME.from_path(path) == "text/html",
        do: put_resp_header(conn, "vary", "sec-fetch-dest"),
        else: conn

    put_resp_header(conn, "accept-ranges", "bytes")
  end

  defp file_not_found(conn), do: conn |> put_status(404) |> json(%{error: "file not found"})

  defp requested_range(conn, etag, mtime, size) do
    case get_req_header(conn, "range") do
      [range] ->
        if if_range_matches?(conn, etag, mtime), do: parse_byte_range(range, size), else: :ignore

      _ ->
        :ignore
    end
  end

  defp if_range_matches?(conn, etag, mtime) do
    case get_req_header(conn, "if-range") do
      [] ->
        true

      [value] ->
        value = String.trim(value)

        if strong_entity_tag?(value) and strong_entity_tag?(etag) do
          value == etag
        else
          case parse_http_date(value) do
            {:ok, date} -> date == mtime
            :error -> false
          end
        end

      _ ->
        false
    end
  end

  defp strong_entity_tag?(tag),
    do: String.starts_with?(tag, "\"") and String.ends_with?(tag, "\"")

  defp parse_http_date(value) do
    case :httpd_util.convert_request_date(String.to_charlist(value)) do
      {{year, month, day}, {hour, minute, second}} = datetime
      when year > 0 and month in 1..12 and day in 1..31 and hour in 0..23 and minute in 0..59 and
             second in 0..60 ->
        gregorian_seconds = :calendar.datetime_to_gregorian_seconds(datetime)
        {:ok, gregorian_seconds - @gregorian_epoch_offset}

      _ ->
        :error
    end
  rescue
    _ -> :error
  catch
    _, _ -> :error
  end

  defp parse_byte_range(range, size) do
    case Regex.run(~r/\Abytes=(\d*)-(\d*)\z/i, String.trim(range)) do
      [_, "", ""] ->
        :ignore

      [_, "", suffix] ->
        suffix_range(String.to_integer(suffix), size)

      [_, first, ""] ->
        first = String.to_integer(first)
        bounded_range(first, first + @range_limit - 1, size)

      [_, first, last] ->
        bounded_range(String.to_integer(first), String.to_integer(last), size)

      _ ->
        :ignore
    end
  end

  defp suffix_range(0, _size), do: :unsatisfiable
  defp suffix_range(_length, 0), do: :unsatisfiable

  defp suffix_range(length, size),
    do: {:partial, max(size - length, 0), size - 1}

  defp bounded_range(first, last, _size) when last < first, do: :ignore

  defp bounded_range(first, last, size) do
    if size == 0 or first >= size do
      :unsatisfiable
    else
      {:partial, first, min(last, size - 1)}
    end
  end

  defp etag_matches?(header, etag) do
    String.split(header, ",")
    |> Enum.any?(fn candidate ->
      candidate = String.trim(candidate)
      candidate == "*" or (etag != nil and weak_tag(candidate) == weak_tag(etag))
    end)
  end

  defp weak_tag("W/" <> tag), do: tag
  defp weak_tag(tag), do: tag

  # Formatted by hand rather than via `:httpd_util.rfc1123_date/1`: that
  # function treats its argument as LOCAL time and converts it to GMT using the
  # node's own offset, which would silently shift a UTC `mtime` — the exact bug
  # this function exists to avoid (verified against a live node: it does not
  # round-trip `:httpd_util.convert_request_date/1`, its own parser).
  defp http_date(mtime) do
    {{year, month, day}, {hour, minute, second}} =
      :calendar.gregorian_seconds_to_datetime(mtime + @gregorian_epoch_offset)

    weekday = :calendar.day_of_the_week(year, month, day)

    :io_lib.format("~s, ~2..0B ~s ~4..0B ~2..0B:~2..0B:~2..0B GMT", [
      elem(@weekdays, weekday - 1),
      day,
      elem(@months, month - 1),
      year,
      hour,
      minute,
      second
    ])
    |> to_string()
  end
end
