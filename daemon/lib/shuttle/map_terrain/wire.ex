defmodule Shuttle.MapTerrain.Wire do
  @moduledoc """
  The Fleet Map terrain as it travels.

  A large store is mostly leaves nobody opens in one visit. So `body/2` sends
  what the land is made of and leaves out what only a reader needs: a leaf's
  title and uid, and everything about a closed thread that its `tree` row
  already says. `names/2` holds the titles and uids it left out, which `named/2`
  answers for one place at a time.
  """

  # What a closed thread is unless it says otherwise.
  @usual %{
    "kind" => "oneshot",
    "tempered" => true,
    "channel" => nil,
    "isOrchestrator" => false,
    "hasTapestry" => false
  }

  @doc """
  The gzipped payload and its validator. The validator covers what is sent but
  for `generatedAt`, so an unchanged map keeps it across rebuilds and restarts.
  """
  @spec body(map(), map()) :: %{gzip: binary(), etag: String.t()}
  def body(payload, index) do
    wire = %{
      payload
      | "cities" => Enum.map(payload["cities"], &city(&1, index.nodes)),
        "tree" => Enum.map(payload["tree"], &row/1)
    }

    %{gzip: gzip(wire), etag: wire |> Map.delete("generatedAt") |> validator()}
  end

  @doc "What `named/2` answers from: every row's title and uid, and the rows each place holds."
  @spec names(map(), map()) :: map()
  def names(payload, index) do
    %{
      rows: Enum.map(payload["tree"], &Enum.take(&1, 4)),
      spans: Map.new(index.nodes, fn {id, node} -> {id, {node.pre, node.post}} end)
    }
  end

  @doc """
  The gzipped titles and uids of the subtree at `id`, or of the whole map for
  `nil`, and their validator. Rows open as the terrain's do, `[parent, segment,
  title, uid]`, and stand by themselves: the first is the place asked for, whose
  segment is its id.
  """
  @spec named(map(), String.t() | nil) :: {:ok, %{gzip: binary(), etag: String.t()}} | :error
  def named(names, nil), do: {:ok, answer(%{"tree" => names.rows})}

  def named(names, id) do
    with {:ok, {pre, post}} <- Map.fetch(names.spans, id) do
      [[_parent, _segment | place] | within] = Enum.slice(names.rows, pre..post)
      rows = [[-1, id | place] | Enum.map(within, fn [up | row] -> [up - pre | row] end)]
      {:ok, answer(%{"tree" => rows})}
    end
  end

  @doc "`term` as JSON, gzipped, and its validator."
  @spec answer(map()) :: %{gzip: binary(), etag: String.t()}
  def answer(term), do: %{gzip: gzip(term), etag: validator(term)}

  # A directory, whose row ends with its subtree's citers, is a place with a name on the map.
  defp row([parent, segment, name, _uid, citers, status, flags, recency, born, subtree_citers]),
    do: [parent, segment, name, "", citers, status, flags, recency, born, subtree_citers]

  defp row([parent, segment, _name, _uid | rest]), do: [parent, segment, "", "" | rest]

  defp city(%{"state" => "closed"} = city, nodes) do
    said = for {key, usual} <- @usual, city[key] != usual, into: %{}, do: {key, city[key]}

    %{"at" => nodes[city["id"]].pre, "uid" => city["uid"], "host" => city["host"]}
    |> Map.merge(said)
  end

  defp city(city, _nodes), do: city

  defp gzip(term), do: term |> Jason.encode_to_iodata!() |> :zlib.gzip()

  defp validator(term) do
    digest = :crypto.hash(:sha256, :erlang.term_to_binary(term, [:deterministic]))
    ~s(W/"#{digest |> Base.encode16(case: :lower) |> binary_part(0, 32)}")
  end
end
