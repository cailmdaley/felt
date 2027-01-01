defmodule ShuttleWeb.FileCopies do
  @moduledoc """
  This host's copies of other hosts' files, so that showing one again costs one
  small request instead of the whole file.

  A file relayed whole is kept with its owner's ETag, which names its bytes. The
  next request for it asks the owner with `If-None-Match`, and a 304 is answered
  from the copy: a file rewritten in place is never shown stale. Requests for a
  file already on its way wait for that one transfer. Ranges, refusals and files
  without an ETag pass through and keep nothing.

  Copies live in `cache/files` under the daemon's data directory, private to the
  user. Past `@keep_bytes` the oldest go.
  """

  alias Shuttle.{FS, OriginRouter, RuntimeCache, SingleFlight}

  @largest_bytes 64 * 1024 * 1024
  @keep_bytes 256 * 1024 * 1024
  @prune_every_ms 10 * 60 * 1_000

  @doc """
  The whole file at `path` on `remote`, as `OriginRouter.forward_file_get/5`
  answers it. With no copy here the owner gets `validators`, the reader's own
  conditional headers, and its 304 is theirs.
  """
  def get(remote, path, validators \\ []) do
    file = copy_path(remote, path)
    copy = read(file)
    asked = if copy, do: [{"if-none-match", copy.etag}], else: validators

    SingleFlight.run({__MODULE__, file, asked}, fn ->
      case OriginRouter.forward_file_get(remote, "/api/v1/file", %{"path" => path}, asked) do
        {:forwarded, 304, _headers, _type, _body} when copy != nil ->
          {:forwarded, 200, copy.headers, copy.type, copy.body}

        {:forwarded, 200, headers, type, body} = answer ->
          keep(file, headers, type, body)
          answer

        other ->
          other
      end
    end)
  end

  defp keep(file, headers, type, body) do
    with etag when is_binary(etag) <- header(headers, "etag"),
         true <- byte_size(body) <= @largest_bytes,
         :ok <- FS.mkdir_p(dir()),
         :ok <- FS.chmod(dir(), 0o700),
         copy = %{etag: etag, headers: headers, type: type, body: body},
         :ok <- FS.write_atomic(file, :erlang.term_to_binary(copy)) do
      RuntimeCache.fetch({__MODULE__, :pruned}, @prune_every_ms, &prune/0)
    end
  end

  defp read(file) do
    case FS.read(file) do
      {:ok, bytes} -> :erlang.binary_to_term(bytes, [:safe])
      _ -> nil
    end
  end

  @doc false
  def prune(keep_bytes \\ @keep_bytes) do
    {:ok, names} = FS.ls(dir())

    copies =
      for name <- names,
          file = Path.join(dir(), name),
          {:ok, stat} <- [FS.stat(file, time: :posix)],
          do: {stat.mtime, stat.size, file}

    copies
    |> Enum.sort(:desc)
    |> Enum.reduce(0, fn {_, size, file}, kept ->
      if kept + size > keep_bytes, do: FS.rm(file)
      kept + size
    end)
  end

  defp copy_path(remote, path) do
    name = :crypto.hash(:sha256, [remote.name, 0, path]) |> Base.encode16(case: :lower)
    Path.join(dir(), name)
  end

  defp dir, do: Path.join([Shuttle.data_dir(), "cache", "files"])

  defp header(headers, name),
    do: Enum.find_value(headers, fn {k, v} -> if String.downcase(k) == name, do: v end)
end
