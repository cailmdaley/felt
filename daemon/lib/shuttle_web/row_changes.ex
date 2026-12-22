defmodule ShuttleWeb.RowChanges do
  @moduledoc """
  A polled feed told as what changed in it. Each feed served is remembered by
  its ETag as one hash per row, so a reader that names the feed it holds is sent
  the rows that feed lacks, and runs of the ones it has.
  """
  alias Shuttle.RuntimeCache

  # Longer than the slowest visible page waits between reads (a minute): each
  # read, an unchanged one included, remembers its feed again.
  @remembered_ms 150_000

  @doc "One hash per row, for `remember/2` and `since/3`."
  def hashes(rows), do: Enum.map(rows, &hash/1)

  # Half of a SHA-256: a row taken for another would never be corrected.
  defp hash(row) do
    <<hash::binary-size(16), _::binary>> =
      :crypto.hash(:sha256, :erlang.term_to_binary(row, [:deterministic]))

    hash
  end

  def remember(etag, hashes),
    do: RuntimeCache.put({__MODULE__, etag}, IO.iodata_to_binary(hashes), @remembered_ms)

  @doc """
  `rows` in order over the feed `etag` names, each part a new row or a run
  `[start, count]` of that feed's rows; `:unknown` when that feed is forgotten.
  """
  def since(etag, rows, hashes) do
    case RuntimeCache.peek({__MODULE__, etag}) do
      {:ok, held} ->
        at = for(<<hash::binary-size(16) <- held>>, do: hash) |> Enum.with_index() |> Map.new()

        {:ok,
         rows
         |> Enum.zip_reduce(hashes, [], fn row, hash, parts -> part(at[hash], row, parts) end)
         |> Enum.reverse()}

      :miss ->
        :unknown
    end
  end

  # `parts` newest first.
  defp part(nil, row, parts), do: [row | parts]

  defp part(at, _row, [[start, count] | parts]) when at == start + count,
    do: [[start, count + 1] | parts]

  defp part(at, _row, parts), do: [[at, 1] | parts]
end
