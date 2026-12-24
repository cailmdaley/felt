defmodule Shuttle.VisitsTest do
  use ExUnit.Case, async: true
  import Shuttle.Test.Ledgers

  alias Shuttle.Visits

  @week 604_800_000
  @moduletag :tmp_dir

  defp visit(at, session, note, more \\ %{}),
    do: Map.merge(%{"at" => at, "session" => session, "note" => note, "via" => "show"}, more)

  test "steps are counted in sessions, by week, whichever way they went", %{tmp_dir: dir} do
    path = Path.join(dir, "visits.jsonl")

    write_jsonl!(path, [
      visit(1, "s1", "A"),
      # Another walker's visit in between breaks no step, and a subagent's is its own.
      visit(2, "s2", "C"),
      visit(3, "s1", "Z", %{"agent" => "sub"}),
      visit(4, "s1", "B"),
      visit(5, "s1", "B"),
      visit(6, "s1", "A"),
      visit(7, "s2", "B"),
      visit(8, "s2", "A"),
      visit(@week + 1, "s2", "slug") |> Map.delete("note") |> Map.put("ref", "slug"),
      %{"at" => @week + 2, "session" => "s2"}
    ])

    assert Visits.weeks(path) == [
             %{"week" => 0, "steps" => [["A", "B", 2], ["B", "C", 1]]},
             %{"week" => 1, "steps" => [["A", "slug", 1]]}
           ]

    assert Visits.weeks(path <> ".missing") == []
  end

  test "steps of several hosts add up on the map's own ids" do
    uids = %{"A" => "pando/a", "B" => "pando/a/b", "C" => "pando/c/same", "D" => "loom/same"}

    weeks = [
      %{"week" => 1, "steps" => [["A", "B", 2], ["A", "gone", 1], ["A", "same", 1]]},
      %{"week" => 1, "steps" => [["B", "a", 1], ["pando:a", "a/b", 1], ["B", "b", 5]]},
      %{"week" => 2, "steps" => [["c/same", "A", 1], ["loom/same", "D", 9]]}
    ]

    assert Visits.place(weeks, uids) == %{
             notes: ["pando/a", "pando/a/b", "pando/c/same"],
             steps: [[1, 0, 1, 4], [2, 0, 2, 1]]
           }
  end
end
