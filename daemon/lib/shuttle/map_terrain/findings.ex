defmodule Shuttle.MapTerrain.Findings do
  @moduledoc """
  What the notes on the Fleet Map leave open and lately found, for
  `GET /api/v1/map/findings`: the questions they ask (`felt asks`) that no
  attempt has answered (`felt tried`), and what the latest of them conclude.

      {"questions": [{"text": "What biases the shear?", "asks": ["a/c"]}],
       "found": [{"note": "a/b", "at": 1798098610347, "says": "…"}]}

  A question is its words, without case or punctuation, as in felt
  (`QuestionKey`). Threads are left out of `found`: the map says what became of
  those from their state.
  """

  @day_ms 86_400_000
  # A return after a longer absence than this lists the latest of what it missed.
  @found_days 14
  @says 280

  @spec read([map()], integer()) :: map()
  def read(rows, now_ms) do
    %{"questions" => questions(rows), "found" => found(rows, now_ms - @found_days * @day_ms)}
  end

  defp questions(rows) do
    answered =
      for row <- rows,
          %{"question" => q, "answered" => "yes"} when is_binary(q) <- list(row["tried"]),
          into: MapSet.new(),
          do: key(q)

    asked =
      for row <- rows,
          q when is_binary(q) <- list(row["asks"]),
          key = key(q),
          key != "" and key not in answered,
          do: {key, q, row["id"]}

    asked
    |> Enum.group_by(&elem(&1, 0))
    |> Enum.sort()
    |> Enum.map(fn {_key, [{_, text, _} | _] = lines} ->
      %{"text" => text, "asks" => lines |> Enum.map(&elem(&1, 2)) |> Enum.uniq()}
    end)
  end

  defp found(rows, since) do
    for %{"id" => id, "outcome" => says} = row <- rows,
        is_binary(says) and says != "" and not is_map(row["shuttle"]),
        at = born(row["created_at"]),
        at >= since do
      %{"note" => id, "at" => at, "says" => short(says)}
    end
    |> Enum.sort_by(&{-&1["at"], &1["note"]})
  end

  defp born(at) when is_binary(at) do
    case DateTime.from_iso8601(at) do
      {:ok, dt, _offset} -> DateTime.to_unix(dt, :millisecond)
      _ -> 0
    end
  end

  defp born(_), do: 0

  defp short(text) do
    text = text |> String.split() |> Enum.join(" ")
    if String.length(text) > @says, do: String.slice(text, 0, @says - 1) <> "…", else: text
  end

  defp key(question),
    do: ~r/[\p{L}\p{N}]+/u |> Regex.scan(String.downcase(question)) |> Enum.join(" ")

  defp list(items) when is_list(items), do: items
  defp list(_), do: []
end
