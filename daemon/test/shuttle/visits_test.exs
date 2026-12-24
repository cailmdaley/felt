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

  test "the ways out of a place are worn by recent sessions, and leave out what is in it or above it" do
    placed = %{
      notes: ["p", "p/a", "p/a/x", "p/a/y", "p/ab", "q", "roles"],
      steps: [
        # above, inside, and beside with a name that starts alike
        [10, 0, 2, 9],
        [10, 2, 3, 9],
        [2, 2, 4, 4],
        [10, 1, 4, 1],
        [10, 3, 5, 3],
        # what everyone reads, from elsewhere as well
        [10, 2, 6, 1],
        [10, 5, 6, 7]
      ]
    }

    assert Visits.from(placed, "p/a", 10) == [
             ["q", 3, 3.0, 10.0, 10],
             ["p/ab", 5, 2.0, 2.0, 10],
             ["roles", 1, 1.0, 8.0, 10]
           ]

    assert Visits.from(placed, "nowhere", 10) == []
  end
end
