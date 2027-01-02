defmodule Shuttle.Board do
  @moduledoc "The retained host-local family-board records in the event stream."

  alias Shuttle.EventStream

  @retention_ms 14 * 24 * 60 * 60 * 1_000

  @doc "How far back the board reaches: its records, and the thread marks it serves."
  def retention_ms, do: @retention_ms

  @doc "Fold a valid board record by its fleet-wide identity."
  def fold(records, %{"type" => "board", "id" => id, "timestamp" => ts} = record)
      when is_binary(id) and id != "" and is_integer(ts),
      do: Map.put(records, id, record)

  def fold(records, _event), do: records

  @doc "Discard records outside the retained window, returning `records` unchanged when none expire."
  def prune(records, _now) when map_size(records) == 0, do: records

  def prune(records, now) do
    cutoff = now - @retention_ms

    :maps.fold(
      fn id, record, acc ->
        if record["timestamp"] < cutoff, do: Map.delete(acc, id), else: acc
      end,
      records,
      records
    )
  end

  @doc "The earliest record timestamp in `records`, or `nil` when empty."
  def oldest_timestamp(records) when map_size(records) == 0, do: nil

  def oldest_timestamp(records) do
    :maps.fold(
      fn _id, %{"timestamp" => ts}, earliest ->
        if is_nil(earliest) or ts < earliest, do: ts, else: earliest
      end,
      nil,
      records
    )
  end

  @doc """
  When a record reached its board: another person's post some time after they
  wrote it, any other record as it was written.
  """
  def arrived(record), do: record["received_at"] || record["timestamp"]

  @doc "Whether a record is a post from another person of a shared store (`Shuttle.PersonPosts`)."
  def from_person?(%{"kind" => "post", "fiber" => uid, "by" => %{"person" => person}})
      when is_binary(uid) and uid != "" and is_binary(person) and person != "",
      do: true

  def from_person?(_record), do: false

  @doc "Records that arrived at or after a timestamp, oldest first."
  def since(records, since_ms) when is_map(records) do
    records
    |> Map.values()
    |> Enum.filter(&(arrived(&1) >= since_ms))
    |> Enum.sort_by(&{&1["timestamp"], &1["id"]})
  end

  @doc "Read the local projection after catching up with the stream."
  def all_since(since_ms, stream \\ EventStream),
    do: stream |> EventStream.board_records() |> since(since_ms)
end
