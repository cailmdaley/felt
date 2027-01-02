defmodule Shuttle.MapTerrain.Citations do
  @moduledoc """
  Tree-structure indexing, lineage-aware citation counting, deep-sibling links,
  and wikilink/dependency extraction for `Shuttle.MapTerrain`.
  """

  alias Shuttle.{FeltStores, FS}
  alias Shuttle.MapTerrain.Discovery

  @frontmatter_re ~r/\A---\s*\r?\n(.*?)\r?\n---\s*(?:\r?\n|\z)/s
  @fenced_code_re ~r/^\s*(```+|~~~+)[^\n]*\n[\s\S]*?^\s*\1[^\n]*(?:\n|$)/m
  @inline_code_re ~r/`[^`\n]*`/
  @wikilink_re ~r/\[\[([^\]\n]+)\]\]/

  def build_tree_structure(active_allowed, mount_prefixes, root_to_continent, root_of_fn) do
    {roots_set, children_map, segments_map} =
      Enum.reduce(active_allowed, {MapSet.new(), %{}, %{}}, fn %{row: r},
                                                               {roots, children, segs} ->
        id = r["id"]
        root = root_of_fn.(id, mount_prefixes)
        continent = root_to_continent[root]
        chain = tree_chain(id, root, continent)

        roots = MapSet.put(roots, continent)
        segs = Map.put_new(segs, continent, continent)

        {children, segs} =
          Enum.reduce(chain, {children, segs}, fn {parent_id, child_id, seg}, {ch, sg} ->
            ch = Map.update(ch, parent_id, MapSet.new([child_id]), &MapSet.put(&1, child_id))
            sg = Map.put_new(sg, child_id, seg)
            {ch, sg}
          end)

        {roots, children, segs}
      end)

    sorted_roots = roots_set |> MapSet.to_list() |> Enum.sort()

    {order_rev, nodes, _next_pre} =
      Enum.reduce(sorted_roots, {[], %{}, 0}, fn root_id, acc ->
        dfs_tree(root_id, nil, -1, 0, root_id, children_map, segments_map, acc)
      end)

    {Enum.reverse(order_rev), nodes}
  end

  def external_citer?(src_node, scope_node), do: not lineal_pre?(src_node, scope_node)

  def record_dir_citers(nil, _src_node, _src_id, _nodes, sets), do: sets

  def record_dir_citers(dir_id, src_node, src_id, nodes, sets) do
    dir_node = Map.fetch!(nodes, dir_id)

    if external_citer?(src_node, dir_node) do
      sets = Map.update(sets, dir_id, MapSet.new([src_id]), &MapSet.put(&1, src_id))
      record_dir_citers(dir_node.parent_id, src_node, src_id, nodes, sets)
    else
      sets
    end
  end

  def maybe_record_deep_sibling_link(src_node, dst_node, nodes, tree_links) do
    if src_node.continent != dst_node.continent do
      tree_links
    else
      case find_sibling_pair(src_node, dst_node, nodes) do
        {lca_depth, sib_a, sib_b} when lca_depth >= 1 ->
          node_a = Map.fetch!(nodes, sib_a)
          node_b = Map.fetch!(nodes, sib_b)

          if node_a.is_directory and node_b.is_directory do
            Map.update(tree_links, ordered_pair(sib_a, sib_b), 1, &(&1 + 1))
          else
            tree_links
          end

        _ ->
          tree_links
      end
    end
  end

  def query_citers(index, id, scope) do
    case Map.get(index.nodes, id) do
      nil ->
        {:error, :not_found}

      target_node ->
        as_dir? = target_node.is_directory and scope != "fiber"

        counts =
          if as_dir? do
            Enum.reduce(target_node.pre..target_node.post, %{}, fn pre, acc ->
              t_id = elem(index.nodes_by_pre, pre)
              add_external_citers(acc, t_id, target_node, index)
            end)
          else
            add_external_citers(%{}, id, target_node, index)
          end

        list =
          counts
          |> Enum.map(fn {src_id, count} ->
            meta = Map.fetch!(index.fiber_meta, src_id)

            %{
              "id" => src_id,
              "name" => meta.name,
              "uid" => meta.uid,
              "host" => meta.host,
              "state" => meta.state,
              "isThread" => meta.is_thread,
              "citers" => meta.own_citers,
              "count" => count
            }
          end)
          |> Enum.sort_by(fn c -> {-c["citers"], -c["count"], c["id"]} end)

        {:ok,
         %{
           "id" => id,
           "isDirectory" => as_dir?,
           "total" => length(list),
           "citers" => list
         }}
    end
  end

  def extract_links(row, file, allowed_ids, slugs, mount_prefixes, places, excludes, cache \\ nil) do
    source = row["id"]

    raw_targets =
      file_wikilinks(file, cache) ++
        depends_on_targets(row["depends_on"]) ++
        input_targets(row["inputs"])

    Enum.reduce(raw_targets, MapSet.new(), fn raw, acc ->
      case resolve_target(raw, source, allowed_ids, slugs, mount_prefixes, places, excludes) do
        nil -> acc
        ^source -> acc
        resolved -> MapSet.put(acc, resolved)
      end
    end)
  end

  @doc false
  def prune_file_links_cache(table, cache_key, %MapSet{} = live_files) do
    cached_files =
      :ets.select(table, [{{{{:file_links, cache_key}, :"$1"}, :_, :_}, [], [:"$1"]}])

    Enum.each(cached_files, fn file ->
      unless MapSet.member?(live_files, file) do
        :ets.delete(table, {{:file_links, cache_key}, file})
      end
    end)

    :ok
  rescue
    ArgumentError -> :ok
  end

  @doc false
  def clear_file_links_cache(table, cache_key) do
    :ets.select_delete(table, [{{{{:file_links, cache_key}, :_}, :_, :_}, [], [true]}])
    :ok
  rescue
    ArgumentError -> :ok
  end

  defp file_wikilinks(file, nil), do: read_file_wikilinks(file)

  defp file_wikilinks(file, {table, cache_key}),
    do: file_wikilinks(file, {table, cache_key, nil})

  defp file_wikilinks(file, {table, cache_key, pre_stamp}) do
    stamp_result =
      case pre_stamp do
        {_mtime, _ctime, _size, _inode} = stamp ->
          {:ok, stamp}

        nil ->
          case FS.stat(file, time: :posix) do
            {:ok, %File.Stat{mtime: mtime, ctime: ctime, size: size, inode: inode}} ->
              {:ok, {mtime, ctime, size, inode}}

            {:error, _} ->
              :error
          end
      end

    case stamp_result do
      {:ok, stamp} ->
        ets_key = {{:file_links, cache_key}, file}

        case lookup_file_links(table, ets_key, stamp) do
          {:ok, targets} ->
            targets

          :miss ->
            targets = read_file_wikilinks(file)
            put_file_links(table, ets_key, stamp, targets)
            targets
        end

      :error ->
        []
    end
  end

  defp lookup_file_links(table, ets_key, stamp) do
    case :ets.lookup(table, ets_key) do
      [{^ets_key, ^stamp, targets}] -> {:ok, targets}
      _ -> :miss
    end
  rescue
    ArgumentError -> :miss
  end

  defp put_file_links(table, ets_key, stamp, targets) do
    :ets.insert(table, {ets_key, stamp, targets})
  rescue
    ArgumentError -> :ok
  end

  defp read_file_wikilinks(file) do
    {fm_text, body_text} =
      case FS.read(file) do
        {:ok, raw} ->
          case Regex.run(@frontmatter_re, raw) do
            [full, fm] ->
              rest = binary_part(raw, byte_size(full), byte_size(raw) - byte_size(full))
              {fm, strip_code(rest)}

            _ ->
              {"", strip_code(raw)}
          end

        {:error, _} ->
          {"", ""}
      end

    (wikilink_targets(body_text) ++ wikilink_targets(fm_text))
    |> Enum.map(&:binary.copy/1)
  end

  defp tree_chain(id, _root, continent) when id == continent, do: []

  defp tree_chain(id, root, continent) do
    if String.starts_with?(id, continent <> "/") do
      cont_parts = String.split(continent, "/")
      rest = id |> String.split("/") |> Enum.drop(length(cont_parts))
      build_segments_chain(continent, rest, [])
    else
      root_parts = String.split(root, "/")
      rest = id |> String.split("/") |> Enum.drop(length(root_parts))
      first = {continent, root, "/" <> root}
      [first | build_segments_chain(root, rest, [])]
    end
  end

  defp build_segments_chain(_parent, [], acc), do: Enum.reverse(acc)

  defp build_segments_chain(parent, [seg | rest], acc) do
    child = parent <> "/" <> seg
    build_segments_chain(child, rest, [{parent, child, seg} | acc])
  end

  defp dfs_tree(
         id,
         parent_id,
         parent_idx,
         depth,
         continent,
         children_map,
         segments_map,
         {order_rev, nodes, pre}
       ) do
    kids =
      children_map
      |> Map.get(id, MapSet.new())
      |> MapSet.to_list()
      |> Enum.sort()

    {order_rev, nodes, after_pre} =
      Enum.reduce(kids, {[id | order_rev], nodes, pre + 1}, fn kid, acc ->
        dfs_tree(kid, id, pre, depth + 1, continent, children_map, segments_map, acc)
      end)

    post = after_pre - 1

    node = %{
      id: id,
      parent_id: parent_id,
      parent_idx: parent_idx,
      segment: Map.fetch!(segments_map, id),
      continent: continent,
      depth: depth,
      pre: pre,
      post: post,
      is_directory: post > pre
    }

    {order_rev, Map.put(nodes, id, node), after_pre}
  end

  defp in_subtree?(node, ancestor), do: ancestor.pre <= node.pre and node.pre <= ancestor.post
  defp lineal_pre?(a, b), do: in_subtree?(a, b) or in_subtree?(b, a)

  defp find_sibling_pair(a, b, nodes) do
    {a, b} = align_depth(a, b, nodes)
    climb_to_siblings(a, b, nodes)
  end

  defp align_depth(a, b, nodes) when a.depth > b.depth,
    do: align_depth(Map.fetch!(nodes, a.parent_id), b, nodes)

  defp align_depth(a, b, nodes) when b.depth > a.depth,
    do: align_depth(a, Map.fetch!(nodes, b.parent_id), nodes)

  defp align_depth(a, b, _nodes), do: {a, b}

  defp climb_to_siblings(a, b, _nodes) when a.id == b.id, do: nil
  defp climb_to_siblings(a, b, _nodes) when a.parent_id == nil or b.parent_id == nil, do: nil

  defp climb_to_siblings(a, b, _nodes) when a.parent_id == b.parent_id,
    do: {a.depth - 1, a.id, b.id}

  defp climb_to_siblings(a, b, nodes) do
    climb_to_siblings(Map.fetch!(nodes, a.parent_id), Map.fetch!(nodes, b.parent_id), nodes)
  end

  defp add_external_citers(acc, target_id, scope_node, index) do
    index.reverse_edges
    |> Map.get(target_id, [])
    |> Enum.reduce(acc, fn src_id, counts ->
      src_node = Map.fetch!(index.nodes, src_id)

      if external_citer?(src_node, scope_node) do
        Map.update(counts, src_id, 1, &(&1 + 1))
      else
        counts
      end
    end)
  end

  defp strip_code(text) do
    text
    |> then(&Regex.replace(@fenced_code_re, &1, ""))
    |> then(&Regex.replace(@inline_code_re, &1, ""))
  end

  defp wikilink_targets(""), do: []

  defp wikilink_targets(text) do
    Regex.scan(@wikilink_re, text, capture: :all_but_first)
    |> List.flatten()
  end

  defp depends_on_targets(list) when is_list(list), do: Enum.filter(list, &is_binary/1)
  defp depends_on_targets(_), do: []

  defp input_targets(list) when is_list(list) do
    Enum.flat_map(list, fn
      s when is_binary(s) ->
        [s]

      %{} = inp ->
        [inp["from"], inp["source"], inp["id"]] |> Enum.filter(&is_binary/1)

      _ ->
        []
    end)
  end

  defp input_targets(_), do: []

  defp resolve_target(raw, source, allowed_ids, slugs, mount_prefixes, places, excludes) do
    t =
      raw
      |> to_string()
      |> String.trim()
      |> String.split("|", parts: 2)
      |> List.first("")
      |> String.split("#", parts: 2)
      |> List.first("")
      |> String.trim()
      |> String.replace(~r/\.md$/, "")
      |> String.replace(~r/^\.?\//, "")

    qualified = FeltStores.split_ref(t)

    cond do
      t == "" or Discovery.excluded?(t, excludes) or ".." in String.split(t, "/") ->
        nil

      qualified != nil ->
        {name, path} = qualified
        id = if prefix = places[name], do: Discovery.under(prefix, path)
        if MapSet.member?(allowed_ids, id), do: id

      true ->
        source_mount =
          case String.split(source, "/", parts: 2) do
            [first, _] -> if MapSet.member?(mount_prefixes, first), do: first, else: nil
            _ -> nil
          end

        candidates =
          if(source_mount, do: ["#{source_mount}/#{t}"], else: []) ++
            [t] ++
            Enum.map(mount_prefixes, &"#{&1}/#{t}")

        case Enum.find(candidates, &MapSet.member?(allowed_ids, &1)) do
          nil ->
            case Map.get(slugs, t) do
              [single] -> if MapSet.member?(allowed_ids, single), do: single, else: nil
              _ -> nil
            end

          found ->
            found
        end
    end
  end

  defp ordered_pair(a, b) when a <= b, do: {a, b}
  defp ordered_pair(a, b), do: {b, a}
end
