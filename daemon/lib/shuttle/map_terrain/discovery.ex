defmodule Shuttle.MapTerrain.Discovery do
  @moduledoc """
  Store enumeration, `map.json` config loading, substore discovery, `.gitignore`
  allowlisting, and `felt.person` git-config resolution for `Shuttle.MapTerrain`.
  """

  require Logger

  alias Shuttle.{CLI, Env, FeltStores, FS, Realpath}
  alias Shuttle.MapTerrain.Gitignore

  @ls_timeout_ms 30_000
  @json_fields "id,uid,name,status,tempered,shuttle,role,seat,created_at,touched_at,modified_at,untended,horizon,tags,report_path,inputs,depends_on,tried,asks,outcome"
  @max_nested_substore_depth 4

  def load_map_config do
    empty = %{
      merge: %{},
      display: %{},
      quiet: [],
      exclude: [],
      guild_roots: []
    }

    path = map_config_path()

    case FS.read(path) do
      {:ok, content} ->
        case Jason.decode(content) do
          {:ok, map} when is_map(map) ->
            %{
              merge: string_map(map["merge"]),
              display: string_map(map["display"]),
              quiet: string_list(map["quiet"]),
              exclude: normalize_excludes(map["exclude"]),
              guild_roots: string_list(map["guild_roots"])
            }

          _ ->
            Logger.warning("Shuttle.MapTerrain: ignoring malformed JSON in #{path}")
            empty
        end

      {:error, :enoent} ->
        empty

      {:error, reason} ->
        Logger.warning("Shuttle.MapTerrain: cannot read #{path}: #{inspect(reason)}")
        empty
    end
  end

  def normalize_excludes(list) when is_list(list) do
    list
    |> Enum.filter(&is_binary/1)
    |> Enum.map(&(&1 |> String.trim() |> String.trim("/") |> String.downcase()))
    |> Enum.reject(&(&1 == ""))
    |> Enum.uniq()
  end

  def normalize_excludes(_), do: []

  def active_base_stores do
    FeltStores.configured_base_stores()
    |> Enum.map(&Env.expand/1)
    |> Enum.reject(fn store ->
      FS.protected?(store) or FS.protected?(FeltStores.store_felt_realpath(store))
    end)
    |> Enum.uniq_by(&FeltStores.store_felt_realpath/1)
  end

  # `places` in the answer says where each named store's fibers stand: their ids'
  # prefix, "" for the first store's.
  def collect_stores(stores, named, excludes, opts) do
    cli_opts =
      [timeout_ms: @ls_timeout_ms, stderr_to_stdout: false] ++
        if(opts[:runner], do: [runner: opts[:runner]], else: [])

    empty = {[], [], MapSet.new(), %{}, [], 0, nil}

    {rows, cands, mounts, own_persons, roots, ok_count, last_error} =
      Enum.reduce(Enum.with_index(stores), empty, fn {store, position},
                                                     {rows_acc, cand_acc, mounts_acc, persons_acc,
                                                      roots_acc, ok_n, err_acc} = acc ->
        expanded = Env.expand(store)
        root = FeltStores.store_felt_realpath(expanded)
        name = if position > 0, do: Enum.find_value(named, fn {n, r} -> if r == root, do: n end)

        # A store an earlier one mounts is drawn there already.
        if FS.protected?(expanded) or FS.protected?(root) or List.keymember?(roots_acc, root, 0) do
          acc
        else
          case list_store(expanded, cli_opts) do
            {:ok, rows} ->
              {base_ctx, substores} = inspect_store(expanded, excludes)

              {base_ctx, mounted} =
                if name do
                  ctx = %{base_ctx | store_name: name, shared?: true}
                  {ctx, [Map.merge(ctx, %{mount: name, top_level?: true})]}
                else
                  {base_ctx, substores}
                end

              top_mounts = for s <- mounted, s.top_level?, into: MapSet.new(), do: s.mount
              persons = collect_own_persons(mounted, persons_acc)

              roots = [
                {root, name || ""} | Enum.map(substores, &{&1.felt_real, under(name, &1.mount)})
              ]

              {candidates, _dirs} =
                Enum.reduce(rows, {[], %{}}, fn row, {acc, dirs} ->
                  case allowlist_row(row, base_ctx, substores, excludes, dirs) do
                    {{:ok, candidate}, dirs} ->
                      row = place(row, name)

                      if excluded?(row["id"], excludes),
                        do: {acc, dirs},
                        else: {[%{candidate | row: row} | acc], dirs}

                    {:skip, dirs} ->
                      {acc, dirs}
                  end
                end)

              {rows_acc ++ Enum.map(rows, &place(&1, name)),
               cand_acc ++ Enum.reverse(candidates), MapSet.union(mounts_acc, top_mounts), persons,
               roots_acc ++ roots, ok_n + 1, err_acc}

            {:error, reason} ->
              Logger.warning("Shuttle.MapTerrain: skipping store #{expanded}: #{inspect(reason)}")
              {rows_acc, cand_acc, mounts_acc, persons_acc, roots_acc, ok_n, reason}
          end
        end
      end)

    if ok_count == 0 and last_error != nil do
      {:error, last_error}
    else
      places =
        for {name, root} <- named, {_, prefix} <- [List.keyfind(roots, root, 0)], into: %{} do
          {name, prefix}
        end

      {:ok, {rows, cands, mounts, own_persons, places}}
    end
  end

  def under(prefix, id) when prefix in [nil, ""], do: id
  def under(prefix, id), do: prefix <> "/" <> id

  def excluded?(_path, []), do: false

  def excluded?(path, excludes) when is_binary(path) do
    haystack = "/" <> (path |> String.trim("/") |> String.downcase()) <> "/"
    Enum.any?(excludes, &String.contains?(haystack, "/" <> &1 <> "/"))
  end

  def excluded?(_, _), do: false

  def read_felt_person(repo_root) when is_binary(repo_root) do
    repo_root
    |> git_config_paths()
    |> Enum.reduce(nil, fn path, acc ->
      case FS.read(path) do
        {:ok, content} -> parse_felt_person(content) || acc
        _ -> acc
      end
    end)
  end

  def parse_felt_person(content) when is_binary(content) do
    content
    |> String.split("\n")
    |> Enum.reduce({false, nil}, fn raw_line, {in_felt?, found} ->
      line = raw_line |> String.trim_trailing("\r") |> String.trim()

      cond do
        line == "" or String.starts_with?(line, "#") or String.starts_with?(line, ";") ->
          {in_felt?, found}

        String.starts_with?(line, "[") ->
          case Regex.run(~r/\A\[\s*([^\s\]"]+)\s*\]/, line) do
            [_, section] -> {String.downcase(section) == "felt", found}
            _ -> {false, found}
          end

        in_felt? ->
          case Regex.run(~r/\Aperson\s*=\s*(.+)\z/i, line) do
            [_, raw_val] ->
              case clean_git_config_value(raw_val) do
                "" -> {true, found}
                person -> {true, String.downcase(person)}
              end

            _ ->
              {true, found}
          end

        true ->
          {false, found}
      end
    end)
    |> elem(1)
  end

  defp map_config_path do
    case Env.get("SHUTTLE_MAP_CONFIG") do
      path when is_binary(path) and path != "" -> Env.expand(path)
      _ -> Env.expand("~/.config/shuttle/map.json")
    end
  end

  defp string_map(map) when is_map(map) do
    for {k, v} <- map, is_binary(k) and is_binary(v), into: %{}, do: {k, v}
  end

  defp string_map(_), do: %{}

  def string_list(list) when is_list(list) do
    list
    |> Enum.filter(&is_binary/1)
    |> Enum.map(&(&1 |> String.trim() |> String.trim("/")))
    |> Enum.reject(&(&1 == ""))
    |> Enum.uniq()
  end

  def string_list(_), do: []

  defp place(%{"id" => id} = row, name) when is_binary(id), do: %{row | "id" => under(name, id)}
  defp place(row, _name), do: row

  defp collect_own_persons(substores, acc) do
    Enum.reduce(substores, acc, fn sub, map ->
      if sub.top_level? do
        case read_felt_person(sub.repo_root) do
          nil -> map
          person -> Map.put(map, sub.mount, person)
        end
      else
        map
      end
    end)
  end

  defp git_config_paths(dir) do
    dot_git = Path.join(dir, ".git")

    cond do
      FS.dir?(dot_git) ->
        [Path.join(dot_git, "config")]

      FS.regular?(dot_git) ->
        case read_gitdir(dot_git, dir) do
          nil ->
            []

          gitdir ->
            common = read_commondir(gitdir) || gitdir
            [Path.join(common, "config"), Path.join(gitdir, "config.worktree")] |> Enum.uniq()
        end

      true ->
        parent = Path.dirname(dir)
        if parent == dir, do: [], else: git_config_paths(parent)
    end
  end

  defp read_gitdir(dot_git, repo_dir) do
    with {:ok, content} <- FS.read(dot_git),
         [_, raw] <- Regex.run(~r/\Agitdir:\s*(.+?)\s*\z/m, content) do
      Path.expand(raw, repo_dir)
    else
      _ -> nil
    end
  end

  defp read_commondir(gitdir) do
    with {:ok, content} <- FS.read(Path.join(gitdir, "commondir")),
         raw when raw != "" <- String.trim(content) do
      Path.expand(raw, gitdir)
    else
      _ -> nil
    end
  end

  defp clean_git_config_value(raw) do
    raw
    |> strip_git_comment(false, false, [])
    |> String.trim()
    |> unquote_git_value()
  end

  defp strip_git_comment(<<>>, _in_quote, _escaped, acc),
    do: acc |> Enum.reverse() |> IO.iodata_to_binary()

  defp strip_git_comment(<<?\\, ch, rest::binary>>, true, false, acc),
    do: strip_git_comment(rest, true, false, [ch, ?\\ | acc])

  defp strip_git_comment(<<?", rest::binary>>, in_quote, false, acc),
    do: strip_git_comment(rest, not in_quote, false, [?" | acc])

  defp strip_git_comment(<<ch, _rest::binary>>, false, false, acc) when ch in [?#, ?;],
    do: acc |> Enum.reverse() |> IO.iodata_to_binary()

  defp strip_git_comment(<<ch, rest::binary>>, in_quote, _escaped, acc),
    do: strip_git_comment(rest, in_quote, false, [ch | acc])

  defp unquote_git_value(val) do
    if String.starts_with?(val, "\"") and String.ends_with?(val, "\"") and byte_size(val) >= 2 do
      val
      |> binary_part(1, byte_size(val) - 2)
      |> String.replace("\\\"", "\"")
      |> String.replace("\\\\", "\\")
    else
      val
    end
  end

  defp list_store(store, cli_opts) do
    args = ["-C", store, "ls", "--json", "-s", "all", "--json-field", @json_fields]

    case CLI.run(args, cli_opts) do
      {:ok, output} ->
        case Jason.decode(output) do
          {:ok, rows} when is_list(rows) -> {:ok, rows}
          {:ok, _} -> {:error, :unexpected_json_shape}
          {:error, reason} -> {:error, {:invalid_json, reason}}
        end

      {:command_error, status, output} ->
        {:error, {:command_error, status, String.slice(output, 0, 200)}}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp inspect_store(store, excludes) do
    felt_real = FeltStores.store_felt_realpath(store)
    repo_root = repo_root_for(felt_real)

    base_ctx = %{
      store_name: Path.basename(repo_root),
      felt_real: felt_real,
      repo_root: repo_root,
      repo_rules: Gitignore.load_gitignore(Path.join(repo_root, ".gitignore")),
      felt_rules: Gitignore.load_gitignore(Path.join(felt_real, ".gitignore")),
      shared?: false
    }

    substores = discover_substores(felt_real, felt_real, "", 0, excludes)
    {base_ctx, substores}
  end

  defp repo_root_for(felt_real) do
    if Path.basename(felt_real) == ".felt", do: Path.dirname(felt_real), else: felt_real
  end

  # Top-level symlinks under `<store>/.felt/` are mounted shared substores
  # (`shared?: true`). Deeper symlinks resolving to a `.felt` directory are
  # project substores (`shared?: false`). Neither follows symlinks while walking.
  defp discover_substores(dir, store_felt_real, prefix, depth, excludes)
       when depth < @max_nested_substore_depth do
    case FS.ls(dir) do
      {:ok, names} ->
        Enum.flat_map(names, fn name ->
          rel = if prefix == "", do: name, else: prefix <> "/" <> name

          cond do
            String.starts_with?(name, ".") or excluded?(rel, excludes) ->
              []

            true ->
              full = Path.join(dir, name)

              case FS.lstat(full) do
                {:ok, %File.Stat{type: :symlink}} ->
                  maybe_substore(full, rel, store_felt_real, depth == 0)

                {:ok, %File.Stat{type: :directory}} ->
                  discover_substores(full, store_felt_real, rel, depth + 1, excludes)

                _ ->
                  []
              end
          end
        end)

      {:error, _} ->
        []
    end
  end

  defp discover_substores(_dir, _store_felt_real, _prefix, _depth, _excludes), do: []

  defp maybe_substore(link_path, mount_rel, store_felt_real, top_level?) do
    with {:ok, real} <- Realpath.resolve(link_path),
         true <- FS.dir?(real),
         false <- FS.protected?(real),
         false <- inside?(real, store_felt_real),
         true <- top_level? or Path.basename(real) == ".felt" do
      repo_root = repo_root_for(real)

      [
        %{
          mount: mount_rel,
          store_name: if(top_level?, do: mount_rel, else: Path.basename(repo_root)),
          felt_real: real,
          repo_root: repo_root,
          repo_rules: Gitignore.load_gitignore(Path.join(repo_root, ".gitignore")),
          felt_rules:
            if(real == repo_root,
              do: [],
              else: Gitignore.load_gitignore(Path.join(real, ".gitignore"))
            ),
          shared?: top_level?,
          top_level?: top_level?
        }
      ]
    else
      _ -> []
    end
  end

  # `dirs` holds the real path of each directory resolved so far.
  defp allowlist_row(%{"id" => id} = row, base_ctx, substores, excludes, dirs)
       when is_binary(id) and id != "" do
    with false <- excluded?(id, excludes),
         false <- Enum.any?(String.split(id, "/"), &(&1 in ["", ".", ".."])),
         {:ok, path, stamp} <- locate_fiber_file(base_ctx.felt_real, id),
         {{:ok, real}, dirs} <- realpath_under(path, base_ctx.felt_real, dirs) do
      {allow_file(row, real, stamp, base_ctx, substores, excludes), dirs}
    else
      {{:error, _}, dirs} -> {:skip, dirs}
      _ -> {:skip, dirs}
    end
  end

  defp allowlist_row(_row, _base_ctx, _substores, _excludes, dirs), do: {:skip, dirs}

  defp allow_file(row, real, stamp, base_ctx, substores, excludes) do
    with {:ok, owner} <- owning_context(real, base_ctx, substores),
         rel_repo = Path.relative_to(real, owner.repo_root),
         rel_felt = Path.relative_to(real, owner.felt_real),
         false <- excluded?(rel_repo, excludes),
         false <- excluded?(rel_felt, excludes),
         false <- Gitignore.ignored?(rel_repo, owner.repo_rules),
         false <- Gitignore.ignored?(rel_felt, owner.felt_rules) do
      {:ok,
       %{
         row: row,
         file: real,
         stamp: stamp,
         store_name: owner.store_name,
         shared?: owner.shared?
       }}
    else
      _ -> :skip
    end
  end

  # `Realpath.resolve/1` for a path under the already real `root`, probing each
  # directory once however many fibers it holds.
  defp realpath_under(root, root, dirs), do: {{:ok, root}, dirs}

  defp realpath_under(path, root, dirs) do
    case dirs do
      %{^path => real} ->
        {{:ok, real}, dirs}

      _ ->
        with {{:ok, parent}, dirs} <- realpath_under(Path.dirname(path), root, dirs) do
          candidate = Path.join(parent, Path.basename(path))

          resolved =
            case FS.read_link(candidate) do
              {:ok, _target} -> Realpath.resolve(candidate)
              {:error, _} -> {:ok, candidate}
            end

          case resolved do
            {:ok, real} -> {resolved, Map.put(dirs, path, real)}
            {:error, _} -> {resolved, dirs}
          end
        end
    end
  end

  defp locate_fiber_file(felt_real, id) do
    leaf = Path.basename(id)
    folder_file = Path.join([felt_real, id, leaf <> ".md"])
    flat_file = Path.join(felt_real, id <> ".md")

    case stat_regular(folder_file) do
      {:ok, stamp} ->
        {:ok, folder_file, stamp}

      :error ->
        case stat_regular(flat_file) do
          {:ok, stamp} -> {:ok, flat_file, stamp}
          :error -> :error
        end
    end
  end

  defp stat_regular(path) do
    case FS.stat(path, time: :posix) do
      {:ok, %File.Stat{type: :regular, mtime: mtime, ctime: ctime, size: size, inode: inode}} ->
        {:ok, {mtime, ctime, size, inode}}

      _ ->
        :error
    end
  end

  defp owning_context(real, base_ctx, substores) do
    case Enum.find(substores, &inside?(real, &1.felt_real)) do
      nil ->
        if inside?(real, base_ctx.felt_real), do: {:ok, base_ctx}, else: :error

      sub ->
        {:ok, sub}
    end
  end

  defp inside?(path, prefix), do: path == prefix or String.starts_with?(path, prefix <> "/")
end
