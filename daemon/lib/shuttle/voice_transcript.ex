defmodule Shuttle.Voice.Transcript do
  @moduledoc "The recorder-local day transcript, including unrouted and discarded speech."

  def directory, do: Path.join(Shuttle.data_dir(), "transcripts")

  def today do
    {date, _} = :calendar.local_time()
    date |> Date.from_erl!() |> Date.to_iso8601()
  end

  def local_time(iso) do
    {:ok, at, _} = DateTime.from_iso8601(iso)
    {_date, time} = :calendar.system_time_to_local_time(DateTime.to_unix(at), :second)
    time |> Time.from_erl!() |> Time.to_iso8601()
  end

  defp date(iso) do
    {:ok, at, _} = DateTime.from_iso8601(iso)
    {date, _time} = :calendar.system_time_to_local_time(DateTime.to_unix(at), :second)
    date |> Date.from_erl!() |> Date.to_iso8601()
  end

  def append(rows) do
    for {day, rows} <- Enum.group_by(rows, &date(&1["t"])) do
      path = Path.join(directory(), day <> ".jsonl")

      Shuttle.Lock.transaction({__MODULE__, path}, fn ->
        :ok = Shuttle.FS.mkdir_p(directory())
        bytes = read_tail(path)
        existing = decode_rows(bytes)
        # Replaying a relay checkpoint must not duplicate the day's speech.
        known = MapSet.new(existing)
        fresh = Enum.reject(rows, &MapSet.member?(known, &1))

        if fresh != [] do
          separator = if bytes != "" and not String.ends_with?(bytes, "\n"), do: "\n", else: ""

          :ok =
            Shuttle.FS.write(path, [separator, Enum.map(fresh, &(Jason.encode!(&1) <> "\n"))], [
              :append
            ])
        end
      end)
    end

    :ok
  end

  @doc """
  Marks appended rows held: routed to a card with no live session and dropped
  without "send", so they reached nobody. Each mark is a line of its own, the
  row with `held: true`, which `read/1` folds into the row it names.
  """
  def hold(rows), do: append(Enum.map(rows, &Map.put(&1, "held", true)))

  def read(params \\ %{}) do
    day = params["date"] || today()

    with {:ok, _} <- Date.from_iso8601(day),
         {:ok, since} <- since(params["since"]) do
      fibers = fiber_ids(params["fiber"])

      rows =
        directory()
        |> Path.join(day <> ".jsonl")
        |> read_rows()
        |> fold_held()
        |> Enum.filter(fn row ->
          (is_nil(fibers) or row["fiber_id"] in fibers or
             (is_binary(row["fiber_id"]) and Path.basename(row["fiber_id"]) in fibers)) and
            (is_nil(since) or local_time(row["t"]) >= since)
        end)
        |> Enum.sort_by(&spoken_instant/1, DateTime)

      {:ok, %{date: day, rows: rows}}
    else
      _ -> {:error, "date must be YYYY-MM-DD and since must be HH:MM[:SS]"}
    end
  end

  defp fiber_ids(fiber) when fiber in [nil, ""], do: nil

  defp fiber_ids(fiber) do
    served = Shuttle.Env.app(:voice_fibers, &Shuttle.ServedFibers.all/0)
    aliases = fn f -> Enum.reject([f["uid"], f["id"], f["slug"]], &is_nil/1) end

    [
      fiber
      | Enum.flat_map(served.(), fn f ->
          if Enum.any?(aliases.(f), &(fiber in [&1, Path.basename(&1)])),
            do: aliases.(f),
            else: []
        end)
    ]
  end

  defp since(nil), do: {:ok, nil}

  defp since(value) when is_binary(value) do
    value = if byte_size(value) == 5, do: value <> ":00", else: value
    with {:ok, time} <- Time.from_iso8601(value), do: {:ok, Time.to_iso8601(time)}
  end

  defp fold_held(rows) do
    {marks, rows} = Enum.split_with(rows, &(&1["held"] == true))
    held = MapSet.new(marks, &utterance/1)

    Enum.map(rows, fn row ->
      if MapSet.member?(held, utterance(row)), do: Map.put(row, "held", true), else: row
    end)
  end

  defp utterance(row), do: Map.take(row, ~w(launch t speaker text))

  defp spoken_instant(row) do
    {:ok, at, _} = DateTime.from_iso8601(row["t"])
    at
  end

  defp read_rows(path), do: path |> read_bytes() |> decode_rows()

  defp decode_rows(bytes) do
    for line <- String.split(bytes, "\n", trim: true),
        {:ok, row} when is_map(row) <- [Jason.decode(line)],
        do: row
  end

  # A relay poll consumes at most 64 KB; four such chunks cover checkpoint replay.
  defp read_tail(path) do
    case Shuttle.FS.open(path, [:read, :binary]) do
      {:ok, file} ->
        try do
          {:ok, size} = Shuttle.FS.position(file, :eof)
          offset = max(size - 262_144, 0)

          bytes =
            case Shuttle.FS.pread(file, offset, 262_144) do
              {:ok, bytes} -> bytes
              :eof -> ""
            end

          if offset > 0, do: bytes |> String.split("\n", parts: 2) |> List.last(), else: bytes
        after
          Shuttle.FS.close(file)
        end

      {:error, :enoent} ->
        ""

      {:error, reason} ->
        raise File.Error, reason: reason, action: "read transcript tail", path: path
    end
  end

  defp read_bytes(path) do
    case Shuttle.FS.read(path) do
      {:ok, bytes} -> bytes
      {:error, :enoent} -> ""
      {:error, reason} -> raise File.Error, reason: reason, action: "read transcript", path: path
    end
  end
end
