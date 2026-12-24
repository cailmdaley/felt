defmodule Shuttle.Visits do
  @moduledoc """
  Where agents went from one note to the next — `~/.shuttle/visits.jsonl`, this
  host's record of which session opened which fiber.

  `shuttle hook event` writes it (internal/shuttlecli/hook_visit.go), one line
  per fiber a tool call opens:

      {"at":1798098610347,"session":"0883ade1-…","agent":"a41…",
       "note":"01KTCA2CG0FB27BDJX3K8G21FP","via":"show"}

  `agent` is there for a subagent, which walks a path of its own. A fiber the
  hook could not place without a listing has `ref`, what the call named it, in
  place of `note`, its uid. `place/2` settles those against the ids of a map.

  A **step** is two different notes opened one after the other by one agent. A
  path between two notes is as worn as the sessions that took it are many, so
  steps are counted in sessions, week by week, and both directions are one.
  """

  @week_ms 604_800_000
  # Weeks after which a step counts half.
  @half_life 4

  @typedoc "Two notes, each a uid or a ref, and the sessions that went between them."
  @type step :: [String.t() | pos_integer()]

  @spec default_path() :: String.t()
  def default_path, do: Shuttle.state_path("SHUTTLE_VISITS_FILE", "visits.jsonl")

  @doc """
  This host's steps, `%{"week" => w, "steps" => [[a, b, sessions], …]}` for each
  week that has any. `week` counts from the epoch.
  """
  @spec weeks(String.t()) :: [%{String.t() => integer() | [step()]}]
  def weeks(path \\ default_path()) do
    path
    |> Shuttle.Ledger.read_window(0, nil, "session", "visits")
    |> Enum.reduce({%{}, %{}}, fn visit, {last, steps} ->
      walker = {visit["session"], visit["agent"]}
      note = visit["note"] || visit["ref"]

      steps =
        case last do
          %{^walker => from} when from != note and is_binary(note) ->
            key = {div(visit["at"], @week_ms), min(from, note), max(from, note)}

            Map.update(
              steps,
              key,
              MapSet.new([visit["session"]]),
              &MapSet.put(&1, visit["session"])
            )

          _ ->
            steps
        end

      {if(is_binary(note), do: Map.put(last, walker, note), else: last), steps}
    end)
    |> elem(1)
    |> Enum.group_by(fn {{week, _, _}, _} -> week end, fn {{_, a, b}, who} ->
      [a, b, MapSet.size(who)]
    end)
    |> Enum.sort()
    |> Enum.map(fn {week, steps} -> %{"week" => week, "steps" => Enum.sort(steps)} end)
  end

  @doc """
  Several hosts' weeks as one, on the notes of a map: `uids` gives each uid its
  id. Notes come once, and a step names them by position, `[week, a, b,
  sessions]`. A step to a note the map does not hold is left out.
  """
  @spec place([map()], %{String.t() => String.t()}) :: %{
          notes: [String.t()],
          steps: [[integer()]]
        }
  def place(weeks, uids) do
    by_leaf = uids |> Map.values() |> Enum.group_by(&(&1 |> String.split("/") |> List.last()))

    names =
      for(%{"steps" => steps} <- weeks, [a, b, _] <- steps, name <- [a, b], do: name)
      |> Enum.uniq()
      |> Map.new(&{&1, uids[&1] || by_name(&1, by_leaf)})

    counted =
      for %{"week" => week, "steps" => steps} <- weeks,
          [a, b, n] <- steps,
          a = names[a],
          b = names[b],
          a != b,
          reduce: %{} do
        acc -> Map.update(acc, {week, min(a, b), max(a, b)}, n, &(&1 + n))
      end

    notes =
      counted |> Enum.flat_map(fn {{_, a, b}, _} -> [a, b] end) |> Enum.uniq() |> Enum.sort()

    at = notes |> Enum.with_index() |> Map.new()

    steps =
      counted |> Enum.map(fn {{week, a, b}, n} -> [week, at[a], at[b], n] end) |> Enum.sort()

    %{notes: notes, steps: steps}
  end

  @doc """
  Where the steps from the place `id` lead, most worn first: each note outside it
  as `[note, sessions, worn, known, week]`. `worn` counts the sessions, half as
  much for every #{@half_life} weeks since, and `known` is the same over every
  step to that note from anywhere, so a note all agents read from everywhere can
  be told from one that belongs here. `week` is the last one it was walked.

  The notes above `id` are left out: the way up a folder is no news.
  """
  @spec from(%{notes: [String.t()], steps: [[integer()]]}, String.t(), integer()) :: [list()]
  def from(%{notes: notes, steps: steps}, id, this_week) do
    names = List.to_tuple(notes)

    kinds =
      notes
      |> Enum.map(fn note ->
        cond do
          note == id or String.starts_with?(note, id <> "/") -> :inside
          String.starts_with?(id, note <> "/") -> :above
          true -> :outside
        end
      end)
      |> List.to_tuple()

    {ways, known} =
      Enum.reduce(steps, {%{}, %{}}, fn [week, a, b, n], {ways, known} ->
        worn = n * :math.pow(0.5, max(0, this_week - week) / @half_life)

        known =
          known |> Map.update(a, worn, &(&1 + worn)) |> Map.update(b, worn, &(&1 + worn))

        case {elem(kinds, a), elem(kinds, b)} do
          {:inside, :outside} -> {wear(ways, b, n, worn, week), known}
          {:outside, :inside} -> {wear(ways, a, n, worn, week), known}
          _ -> {ways, known}
        end
      end)

    ways
    |> Enum.map(fn {note, {n, worn, week}} ->
      [elem(names, note), n, Float.round(worn, 3), Float.round(known[note], 3), week]
    end)
    |> Enum.sort_by(fn [note, _, worn | _] -> {-worn, note} end)
  end

  defp wear(ways, note, n, worn, week) do
    Map.update(ways, note, {n, worn, week}, fn {m, w, last} ->
      {m + n, w + worn, max(last, week)}
    end)
  end

  @doc "The week `at` falls in, counted from the epoch."
  @spec week(integer()) :: integer()
  def week(at), do: div(at, @week_ms)

  # A ref is an id, its end (a view's id, or a slug), or a named store's
  # `store:id`. One that several notes answer to names none of them.
  defp by_name(ref, by_leaf) do
    ref = ref |> String.replace(":", "/", global: false) |> String.trim("/")
    held = Map.get(by_leaf, ref |> String.split("/") |> List.last(), [])

    cond do
      ref in held -> ref
      match?([_], ends = Enum.filter(held, &String.ends_with?(&1, "/" <> ref))) -> hd(ends)
      true -> nil
    end
  end
end
