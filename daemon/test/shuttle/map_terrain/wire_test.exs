defmodule Shuttle.MapTerrain.WireTest do
  use ExUnit.Case, async: true

  alias Shuttle.MapTerrain.Wire

  # atlas ─ field ─ sown (a closed thread) ─ first, second
  #       └ stone
  @tree [
    [-1, "atlas", "Atlas", "", 0, "", 8, 0, 0, 3],
    [0, "field", "The long field", "U1", 2, "open", 9, 0.5, 20_000, 1],
    [1, "sown", "Sown in autumn", "U2", 1, "closed", 27, 0.1, 20_001, 0],
    [2, "first", "First of the rows", "U3", 0, "open", 1, 0.1, 20_002],
    [2, "second", "Second of the rows", "U4", 0, "closed", 3, 0.1, 20_003],
    [0, "stone", "A stone", "U5", 4, "active", 3, 0.9, 20_004]
  ]
  @spans %{
    "atlas" => {0, 5},
    "atlas/field" => {1, 4},
    "atlas/field/sown" => {2, 4},
    "atlas/field/sown/first" => {3, 3},
    "atlas/field/sown/second" => {4, 4},
    "atlas/stone" => {5, 5}
  }

  defp index,
    do: %{nodes: Map.new(@spans, fn {id, {pre, post}} -> {id, %{pre: pre, post: post}} end)}

  defp city(id, uid, fields) do
    Map.merge(
      %{
        "id" => id,
        "uid" => uid,
        "name" => "A name",
        "host" => "umber",
        "kind" => "oneshot",
        "tempered" => true,
        "channel" => nil,
        "isOrchestrator" => false,
        "hasTapestry" => false,
        "state" => "closed"
      },
      fields
    )
  end

  defp payload(changes \\ %{}) do
    Map.merge(
      %{
        "generatedAt" => "2026-12-01T00:00:00Z",
        "continents" => [%{"id" => "atlas"}],
        "cities" => [
          city("atlas/field/sown", "U2", %{}),
          city("atlas/field/sown/second", "U4", %{"tempered" => false, "hasTapestry" => true}),
          city("atlas/stone", "U5", %{"state" => "working"})
        ],
        "tree" => @tree
      },
      changes
    )
  end

  defp sent(payload), do: Wire.body(payload, index()).gzip |> :zlib.gunzip() |> Jason.decode!()

  test "the body names places, and leaves the titles and uids of leaves out" do
    body = sent(payload())

    assert Enum.map(body["tree"], fn [_, _, name, uid | _] -> {name, uid} end) == [
             {"Atlas", ""},
             {"The long field", ""},
             {"Sown in autumn", ""},
             {"", ""},
             {"", ""},
             {"", ""}
           ]

    without = fn tree -> Enum.map(tree, fn [p, s, _, _ | rest] -> [p, s | rest] end) end
    assert without.(body["tree"]) == without.(@tree)
    assert body["continents"] == [%{"id" => "atlas"}]
  end

  test "a closed thread says only what its row does not; an open one says everything" do
    assert [sown, second, stone] = sent(payload())["cities"]
    assert sown == %{"at" => 2, "uid" => "U2", "host" => "umber"}

    assert second == %{
             "at" => 4,
             "uid" => "U4",
             "host" => "umber",
             "tempered" => false,
             "hasTapestry" => true
           }

    assert stone == city("atlas/stone", "U5", %{"state" => "working"})
  end

  defp named(payload, id) do
    with {:ok, body} <- payload |> Wire.names(index()) |> Wire.named(id),
         do: body.gzip |> :zlib.gunzip() |> Jason.decode!() |> Map.fetch!("tree")
  end

  test "names answers for a place with rows that stand by themselves, and for the map with all of them" do
    assert named(payload(), "atlas/field/sown") == [
             [-1, "atlas/field/sown", "Sown in autumn", "U2"],
             [0, "first", "First of the rows", "U3"],
             [0, "second", "Second of the rows", "U4"]
           ]

    assert named(payload(), "atlas/stone") == [[-1, "atlas/stone", "A stone", "U5"]]
    assert named(payload(), nil) == Enum.map(@tree, &Enum.take(&1, 4))
    assert named(payload(), "atlas/nowhere") == :error
  end

  test "a leaf's new title changes the names and not the map, and the time of a build changes neither" do
    renamed =
      List.update_at(@tree, 3, fn [p, s, _name | rest] -> [p, s, "A better title" | rest] end)

    etag = fn changes -> Wire.body(payload(changes), index()).etag end
    assert etag.(%{"tree" => renamed}) == etag.(%{})
    assert etag.(%{"generatedAt" => "2026-12-02T00:00:00Z"}) == etag.(%{})

    names = fn changes, id ->
      {:ok, %{etag: etag}} = changes |> payload() |> Wire.names(index()) |> Wire.named(id)
      etag
    end

    assert names.(%{"tree" => renamed}, "atlas/field") != names.(%{}, "atlas/field")
    assert names.(%{"tree" => renamed}, "atlas/stone") == names.(%{}, "atlas/stone")
  end
end
