defmodule Shuttle.MapTerrain.Findings do
  @moduledoc """
  What the notes on the Fleet Map found, for `GET /api/v1/map/findings`: every
  question they tried or leave open (`felt tried`, `felt asks`), and what the
  latest of them conclude.

      {"questions": [{"text": "What biases the shear?",
                      "tried": [{"note": "a/b", "what": "Smooth the model",
                                 "answered": "partly", "how": "…", "at": "2026-10-26"}],
                      "asks": ["a/c"]}],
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
    tried = for row <- rows, %{"question" => q} = t <- list(row["tried"]), do: {q, {row["id"], t}}
    asks = for row <- rows, q <- list(row["asks"]), do: {q, row["id"]}

    (tried ++ asks)
    |> Enum.filter(fn {q, _} -> is_binary(q) and key(q) != "" end)
    |> Enum.group_by(fn {q, _} -> key(q) end)
    |> Enum.sort()
    |> Enum.map(fn {_key, [{text, _} | _] = lines} ->
      %{
        "text" => text,
        "tried" =>
          for(
            {_, {id, t}} <- lines,
            do: t |> Map.take(~w(what answered how at)) |> Map.put("note", id)
          )
          |> Enum.sort_by(&{&1["at"] || "", &1["note"]}),
        "asks" => for({_, id} when is_binary(id) <- lines, do: id) |> Enum.uniq()
      }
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
