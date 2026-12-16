defmodule Shuttle.MapTerrain do
  @moduledoc """
  Builds and caches the Fleet Map terrain payload (`GET /api/v1/map/terrain`).

  Scans configured base felt stores via `shuttle ls`, filters out
  `.gitignore`-matched paths in pure Elixir and optional `exclude` entries from
  `~/.config/shuttle/map.json`, overlays live cross-host worker state from the
  Poller and `Shuttle.RemoteFiberRegistry`, rolls up subtrees in shared stores
  that contain no fibers belonging to this checkout's `felt.person` into one
  continent per other person, and aggregates fibers, wikilinks, and
  constitutions into continents, areas, links, and cities.

  The first configured store's fibers stand at their own ids. Every other store
  felt names (`felt stores`) stands under its name, as a store mounted there by
  a symlink does.

  Cached in the named ETS table `:shuttle_map_terrain_cache` with a 120 s TTL
  and stale-while-revalidate background refresh.
  """

  require Logger

  alias Shuttle.{CLI, Env, FeltStores, FS, Lifecycle, Lock, Poller, Realpath, RemoteFiberRegistry}

  @table :shuttle_map_terrain_cache
  @ttl_ms 120_000
  @ls_timeout_ms 30_000
  @day_ms 86_400_000
  @json_fields "id,uid,name,status,tempered,shuttle,role,seat,created_at,modified_at,horizon,tags,report_path,inputs,depends_on"
  @ulid_re ~r/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i
  @ulid_alphabet "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
  @base_guild MapSet.new(["roles", "practices", "commons"])
  @default_display %{"guild" => "Guild & Commons", "shoals" => "Unfiled Shoals"}
  @frontmatter_re ~r/\A---\s*\r?\n(.*?)\r?\n---\s*(?:\r?\n|\z)/s
  @fenced_code_re ~r/^\s*(```+|~~~+)[^\n]*\n[\s\S]*?^\s*\1[^\n]*(?:\n|$)/m
  @inline_code_re ~r/`[^`\n]*`/
  @wikilink_re ~r/\[\[([^\]\n]+)\]\]/
  @max_nested_substore_depth 4
  @flag_fiber 1
  @flag_thread 2
  @flag_decision 4
  @flag_directory 8
  @flag_tempered 16

  @doc false
  def init_cache do
    case :ets.whereis(@table) do
      :undefined ->
        try do
          :ets.new(@table, [:named_table, :public, :set, read_concurrency: true])
        rescue
          ArgumentError -> @table
        end

      _tid ->
        @table
    end
  end

  @doc """
  Return the cached terrain payload.

  - Fresh (`age < 120s`): returns `{:ok, payload}` immediately.
  - Stale (`age >= 120s`): returns `{:ok, stale_payload}` immediately and spawns
    a coalesced background refresh task to update the ETS entry.
  - Cold miss: builds synchronously behind `Shuttle.Lock`.
  """
  @spec fetch(keyword()) :: {:ok, map()} | {:error, term()}
  def fetch(opts \\ []) do
    fetch_cached(:payload, opts)
  end

  @doc """
  Return citing fibers for a fiber or directory `id`, counted by the same
  lineage-excluding predicate used in the terrain payload.

  Pass `scope: "fiber"` to return direct citers of a directory's own index
  fiber rather than its subtree.
  """
  @spec citers(String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def citers(id, opts \\ []) when is_binary(id) do
    scope = Keyword.get(opts, :scope)

    case Keyword.fetch(opts, :index) do
      {:ok, index} ->
        query_citers(index, id, scope)

      :error ->
        case fetch_cached(:index, opts) do
          {:ok, index} -> query_citers(index, id, scope)
          error -> error
        end
    end
  end

  defp fetch_cached(slot, opts) when slot in [:payload, :index] do
    key = cache_key()
    ttl_ms = Keyword.get(opts, :ttl_ms, @ttl_ms)
    mono_now = Keyword.get_lazy(opts, :monotonic_ms, fn -> System.monotonic_time(:millisecond) end)

    case lookup_cache(slot, key, mono_now, ttl_ms) do
      {:fresh, value} ->
        {:ok, value}

      {:stale, value} ->
        maybe_refresh_async(key, opts, ttl_ms)
        {:ok, value}

      :miss ->
        Lock.transaction({__MODULE__, key}, fn ->
          now_inside =
            Keyword.get_lazy(opts, :monotonic_ms, fn -> System.monotonic_time(:millisecond) end)

          case lookup_cache(slot, key, now_inside, ttl_ms) do
            {:fresh, value} ->
              {:ok, value}

            {:stale, value} ->
              maybe_refresh_async(key, opts, ttl_ms)
              {:ok, value}

            :miss ->
              case build_with_index(opts) do
                {:ok, payload, index} ->
                  put_cache(key, now_inside, payload, index)
                  {:ok, if(slot == :payload, do: payload, else: index)}

                error ->
                  error
              end
          end
        end)
    end
  end

  @doc "Clear the scoped terrain cache."
  @spec clear_cache() :: :ok
  def clear_cache do
    key = cache_key()

    try do
      :ets.delete(@table, {:payload, key})
      :ets.delete(@table, {:index, key})
      :ets.delete(@table, {:inflight, key})
    rescue
      ArgumentError -> :ok
    end

    :ok
  end

  @doc "Build a fresh terrain payload without reading or writing the cache."
  @spec build(keyword()) :: {:ok, map()} | {:error, term()}
  def build(opts \\ []) do
    case build_with_index(opts) do
      {:ok, payload, _index} -> {:ok, payload}
      error -> error
    end
  end

  @doc false
  @spec build_with_index(keyword()) :: {:ok, map(), map()} | {:error, term()}
  def build_with_index(opts \\ []) do
    now_dt = Keyword.get_lazy(opts, :now, &DateTime.utc_now/0)
    now_ms = DateTime.to_unix(now_dt, :millisecond)
    config = Keyword.get_lazy(opts, :map_config, &load_map_config/0)
    excludes = config |> Map.get(:exclude, []) |> normalize_excludes()
    stores = Keyword.get_lazy(opts, :stores, &active_base_stores/0)

    {live_by_uid, origins} =
      Keyword.get_lazy(opts, :composite, fn -> load_composite(now_ms) end)

    named = Keyword.get_lazy(opts, :named_stores, fn -> FeltStores.named_stores(stores) end)

    with {:ok, {all_rows, candidates, mount_prefixes, own_persons, places}} <-
           collect_stores(stores, named, excludes, opts) do
      allowed =
        candidates
        |> Enum.uniq_by(& &1.file)
        |> Enum.uniq_by(& &1.row["id"])
        |> Enum.sort_by(& &1.row["id"])

      {payload, index} =
        assemble(
          all_rows,
          allowed,
          mount_prefixes,
          own_persons,
          places,
          excludes,
          live_by_uid,
          origins,
          config,
          now_dt,
          now_ms
        )

      {:ok, payload, index}
    end
  end

  # ── Cache ──

  defp cache_key, do: Env.scope_key({__MODULE__, :cache})

  defp lookup_cache(slot, key, mono_now, ttl_ms) do
    case :ets.lookup(@table, {slot, key}) do
      [{{^slot, ^key}, ts, value}] when is_integer(ts) ->
        if mono_now - ts < ttl_ms, do: {:fresh, value}, else: {:stale, value}

      _ ->
        :miss
    end
  rescue
    ArgumentError -> :miss
  end

  defp cache_fresh?(key, mono_now, ttl_ms) do
    case :ets.lookup_element(@table, {:payload, key}, 2) do
      ts when is_integer(ts) -> mono_now - ts < ttl_ms
      _ -> false
    end
  rescue
    ArgumentError -> false
  end

  defp put_cache(key, ts, payload, index) do
    :ets.insert(@table, [{{:payload, key}, ts, payload}, {{:index, key}, ts, index}])
    :ok
  rescue
    ArgumentError -> :ok
  end

  defp claim_inflight(key) do
    :ets.insert_new(@table, {{:inflight, key}, true})
  rescue
    ArgumentError -> false
  end

  defp clear_inflight(key) do
    :ets.delete(@table, {:inflight, key})
    :ok
  rescue
    ArgumentError -> :ok
  end

  defp maybe_refresh_async(key, opts, ttl_ms) do
    if claim_inflight(key) do
      callers = Env.callers()
      on_refresh = Keyword.get(opts, :on_refresh)

      Task.start(fn ->
        Env.adopt_callers(callers)

        try do
          Lock.transaction({__MODULE__, key}, fn ->
            now_inside =
              Keyword.get_lazy(opts, :monotonic_ms, fn ->
                System.monotonic_time(:millisecond)
              end)

            if cache_fresh?(key, now_inside, ttl_ms) do
              :ok
            else
              case build_with_index(opts) do
                {:ok, payload, index} ->
                  put_cache(key, now_inside, payload, index)

                {:error, reason} ->
                  Logger.warning(
                    "Shuttle.MapTerrain: background refresh failed: #{inspect(reason)}"
                  )
              end
            end
          end)
        after
          clear_inflight(key)
          if is_function(on_refresh, 0), do: on_refresh.()
        end
      end)
    end

    :ok
  end

  # ── Optional map.json config ──

  defp map_config_path do
    case Env.get("SHUTTLE_MAP_CONFIG") do
      path when is_binary(path) and path != "" -> Env.expand(path)
      _ -> Env.expand("~/.config/shuttle/map.json")
    end
  end

  defp load_map_config do
    empty = %{
      merge: %{},
      display: %{},
      seas: %{},
      pins: %{},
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
              seas: map_or_empty(map["seas"]),
              pins: map_or_empty(map["pins"]),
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

  defp string_map(map) when is_map(map) do
    for {k, v} <- map, is_binary(k) and is_binary(v), into: %{}, do: {k, v}
  end

  defp string_map(_), do: %{}

  defp string_list(list) when is_list(list) do
    list
    |> Enum.filter(&is_binary/1)
    |> Enum.map(&(&1 |> String.trim() |> String.trim("/")))
    |> Enum.reject(&(&1 == ""))
    |> Enum.uniq()
  end

  defp string_list(_), do: []

  defp normalize_excludes(list) when is_list(list) do
    list
    |> Enum.filter(&is_binary/1)
    |> Enum.map(&(&1 |> String.trim() |> String.trim("/") |> String.downcase()))
    |> Enum.reject(&(&1 == ""))
    |> Enum.uniq()
  end

  defp normalize_excludes(_), do: []

  defp map_or_empty(map) when is_map(map), do: map
  defp map_or_empty(_), do: %{}

  # ── Store enumeration & allowlisting ──

  defp active_base_stores do
    FeltStores.configured_base_stores()
    |> Enum.map(&Env.expand/1)
    |> Enum.reject(fn store ->
      FS.protected?(store) or FS.protected?(FeltStores.store_felt_realpath(store))
    end)
    |> Enum.uniq_by(&FeltStores.store_felt_realpath/1)
  end

  # `places` in the answer says where each named store's fibers stand: their ids'
  # prefix, "" for the first store's.
  defp collect_stores(stores, named, excludes, opts) do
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
              roots = [{root, name || ""} | Enum.map(substores, &{&1.felt_real, under(name, &1.mount)})]

              candidates =
                Enum.reduce(rows, [], fn row, acc ->
                  case allowlist_row(row, base_ctx, substores, excludes) do
                    {:ok, candidate} ->
                      row = place(row, name)
                      if excluded?(row["id"], excludes), do: acc, else: [%{candidate | row: row} | acc]

                    :skip ->
                      acc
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

  defp place(%{"id" => id} = row, name) when is_binary(id), do: %{row | "id" => under(name, id)}
  defp place(row, _name), do: row

  defp under(prefix, id) when prefix in [nil, ""], do: id
  defp under(prefix, id), do: prefix <> "/" <> id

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

  @doc false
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

  @doc false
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
      repo_rules: load_gitignore(Path.join(repo_root, ".gitignore")),
      felt_rules: load_gitignore(Path.join(felt_real, ".gitignore")),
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
          repo_rules: load_gitignore(Path.join(repo_root, ".gitignore")),
          felt_rules:
            if(real == repo_root, do: [], else: load_gitignore(Path.join(real, ".gitignore"))),
          shared?: top_level?,
          top_level?: top_level?
        }
      ]
    else
      _ -> []
    end
  end

  defp allowlist_row(%{"id" => id} = row, base_ctx, substores, excludes)
       when is_binary(id) and id != "" do
    parts = String.split(id, "/")

    cond do
      excluded?(id, excludes) ->
        :skip

      Enum.any?(parts, &(&1 in ["", ".", ".."])) ->
        :skip

      true ->
        with {:ok, path} <- locate_fiber_file(base_ctx.felt_real, id),
             {:ok, real} <- Realpath.resolve(path),
             {:ok, owner} <- owning_context(real, base_ctx, substores),
             rel_repo <- Path.relative_to(real, owner.repo_root),
             rel_felt <- Path.relative_to(real, owner.felt_real),
             false <- excluded?(rel_repo, excludes),
             false <- excluded?(rel_felt, excludes),
             false <- ignored?(rel_repo, owner.repo_rules),
             false <- ignored?(rel_felt, owner.felt_rules) do
          {:ok,
           %{
             row: row,
             file: real,
             store_name: owner.store_name,
             shared?: owner.shared?
           }}
        else
          _ -> :skip
        end
    end
  end

  defp allowlist_row(_row, _base_ctx, _substores, _excludes), do: :skip

  defp locate_fiber_file(felt_real, id) do
    leaf = Path.basename(id)
    folder_file = Path.join([felt_real, id, leaf <> ".md"])
    flat_file = Path.join(felt_real, id <> ".md")

    cond do
      FS.regular?(folder_file) -> {:ok, folder_file}
      FS.regular?(flat_file) -> {:ok, flat_file}
      true -> :error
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

  defp excluded?(_path, []), do: false

  defp excluded?(path, excludes) when is_binary(path) do
    haystack = "/" <> (path |> String.trim("/") |> String.downcase()) <> "/"
    Enum.any?(excludes, &String.contains?(haystack, "/" <> &1 <> "/"))
  end

  defp excluded?(_, _), do: false

  # ── Pure-Elixir .gitignore matching ──

  @doc false
  def load_gitignore(path) do
    case FS.read(path) do
      {:ok, content} -> parse_gitignore(content)
      {:error, _} -> []
    end
  end

  @doc false
  def parse_gitignore(content) when is_binary(content) do
    content
    |> String.split("\n")
    |> Enum.reduce([], fn raw_line, acc ->
      line = raw_line |> String.trim_trailing("\r") |> strip_trailing_unescaped_spaces()

      cond do
        line == "" or String.starts_with?(line, "#") ->
          acc

        true ->
          {negated?, rest} =
            case line do
              "!" <> r -> {true, r}
              "\\!" <> r -> {false, "!" <> r}
              "\\#" <> r -> {false, "#" <> r}
              other -> {false, other}
            end

          {dir_only?, pattern} =
            if String.ends_with?(rest, "/") do
              {true, String.trim_trailing(rest, "/")}
            else
              {false, rest}
            end

          if pattern == "" do
            acc
          else
            {anchored?, normalized} =
              case pattern do
                "/" <> r -> {true, r}
                r -> {String.contains?(r, "/"), r}
              end

            case compile_gitignore_glob(normalized) do
              {:ok, regex} ->
                [
                  %{
                    negated?: negated?,
                    dir_only?: dir_only?,
                    anchored?: anchored?,
                    regex: regex
                  }
                  | acc
                ]

              {:error, reason} ->
                Logger.warning(
                  "Shuttle.MapTerrain: failed to compile .gitignore pattern #{inspect(line)} (#{inspect(reason)}); failing closed"
                )

                if negated? do
                  acc
                else
                  [
                    %{
                      negated?: false,
                      dir_only?: false,
                      anchored?: false,
                      regex: ~r/\A.*\z/s
                    }
                    | acc
                  ]
                end
            end
          end
      end
    end)
    |> Enum.reverse()
  end

  @doc false
  def ignored?(_rel_path, []), do: false

  def ignored?(rel_path, rules) when is_binary(rel_path) and is_list(rules) do
    normalized = String.trim_leading(rel_path, "/")
    dirs = ancestor_dirs(normalized)

    if Enum.any?(dirs, &path_ignored?(&1, true, rules)) do
      true
    else
      path_ignored?(normalized, false, rules)
    end
  end

  defp path_ignored?(path, is_dir?, rules) do
    basename = Path.basename(path)

    Enum.reduce(rules, false, fn rule, ignored_so_far ->
      if rule.dir_only? and not is_dir? do
        ignored_so_far
      else
        target = if rule.anchored?, do: path, else: basename

        if Regex.match?(rule.regex, target) do
          not rule.negated?
        else
          ignored_so_far
        end
      end
    end)
  end

  defp ancestor_dirs(rel_path) do
    case String.split(rel_path, "/") do
      [_file] ->
        []

      parts ->
        parts
        |> Enum.drop(-1)
        |> Enum.scan(fn seg, acc -> acc <> "/" <> seg end)
    end
  end

  defp strip_trailing_unescaped_spaces(line) do
    case Regex.run(~r/^(.*?)(\s+)$/, line) do
      [_, prefix, _spaces] ->
        if String.ends_with?(prefix, "\\") do
          line
        else
          prefix
        end

      _ ->
        line
    end
  end

  defp compile_gitignore_glob(pattern) do
    regex_str = "\\A" <> glob_to_regex(pattern) <> "\\z"

    case Regex.compile(regex_str) do
      {:ok, regex} -> {:ok, regex}
      {:error, reason} -> {:error, reason}
    end
  end

  defp glob_to_regex(pattern), do: glob_chars(pattern, [])

  defp glob_chars("", acc), do: acc |> Enum.reverse() |> IO.iodata_to_binary()
  defp glob_chars("**/" <> rest, acc), do: glob_chars(rest, ["(?:.*/)?" | acc])
  defp glob_chars("/**" <> rest, acc), do: glob_chars(rest, ["(?:/.*)?" | acc])
  defp glob_chars("**" <> rest, acc), do: glob_chars(rest, [".*" | acc])
  defp glob_chars("*" <> rest, acc), do: glob_chars(rest, ["[^/]*" | acc])
  defp glob_chars("?" <> rest, acc), do: glob_chars(rest, ["[^/]" | acc])

  defp glob_chars("\\" <> <<c::utf8, rest::binary>>, acc) do
    glob_chars(rest, [Regex.escape(<<c::utf8>>) | acc])
  end

  defp glob_chars("[" <> rest, acc) do
    case parse_char_class(rest) do
      {:ok, class_regex, remaining} -> glob_chars(remaining, [class_regex | acc])
      :error -> glob_chars(rest, ["\\[" | acc])
    end
  end

  defp glob_chars(<<c::utf8, rest::binary>>, acc) do
    glob_chars(rest, [Regex.escape(<<c::utf8>>) | acc])
  end

  defp parse_char_class(str) do
    {negated, after_neg} =
      case str do
        "!" <> r -> {"^", r}
        "^" <> r -> {"^", r}
        r -> {"", r}
      end

    {initial_items, scan_str} =
      case after_neg do
        "]" <> r -> {[{:escaped, "]"}], r}
        r -> {[], r}
      end

    case scan_char_class(scan_str, initial_items) do
      {:ok, [], _remaining} ->
        :error

      {:ok, items, remaining} ->
        body = items |> Enum.reverse() |> format_class_items([])
        {:ok, "[" <> negated <> body <> "]", remaining}

      :error ->
        :error
    end
  end

  defp scan_char_class("", _acc), do: :error
  defp scan_char_class("]" <> rest, acc), do: {:ok, acc, rest}

  defp scan_char_class("\\" <> <<c::utf8, rest::binary>>, acc),
    do: scan_char_class(rest, [{:escaped, <<c::utf8>>} | acc])

  defp scan_char_class(<<c::utf8, rest::binary>>, acc),
    do: scan_char_class(rest, [{:char, <<c::utf8>>} | acc])

  defp format_class_items([], acc), do: acc |> Enum.reverse() |> IO.iodata_to_binary()

  defp format_class_items([{:char, a}, {:char, "-"}, {:char, b} | rest], acc) do
    format_class_items(rest, [escape_class_char(a) <> "-" <> escape_class_char(b) | acc])
  end

  defp format_class_items([{_, ch} | rest], acc) do
    format_class_items(rest, [escape_class_char(ch) | acc])
  end

  defp escape_class_char("\\"), do: "\\\\"
  defp escape_class_char("]"), do: "\\]"
  defp escape_class_char("["), do: "\\["
  defp escape_class_char("^"), do: "\\^"
  defp escape_class_char("-"), do: "\\-"
  defp escape_class_char(ch), do: ch

  # ── Live composite overlay ──

  defp load_composite(now_ms) do
    {local_host, local_entries, local_stale} = local_poller_feed()

    remote_feeds =
      try do
        RemoteFiberRegistry.feeds()
      catch
        :exit, _ -> %{}
      end

    remote_entries =
      Enum.flat_map(remote_feeds, fn {name, feed} ->
        (feed.fibers || [])
        |> Enum.map(&Map.put(&1, "origin", name))
        |> Lifecycle.stamp()
      end)

    all_entries =
      Shuttle.FiberDocuments.without_copies(
        Enum.map(local_entries, &Map.put(&1, :origin, local_host)) ++ remote_entries
      )

    live_by_uid =
      Enum.reduce(all_entries, %{}, fn entry, acc ->
        fiber = field(entry, :fiber) || %{}
        uid = fiber["uid"]
        runtime = field(entry, :runtime)
        live? = runtime != nil
        column = field(entry, :column) || Lifecycle.column(fiber, live?)

        if is_binary(uid) and uid != "" and is_binary(column) and column != "" do
          turn =
            field(entry, :turn) ||
              Lifecycle.turn(fiber, live?, runtime, field(entry, :dispatch_error), now_ms)

          origin = field(entry, :origin) || get_in(fiber, ["shuttle", "host"])
          rex_session = field(runtime, :rex_session)

          Map.put(acc, uid, %{
            column: column,
            turn: turn,
            origin: origin,
            rex_session: rex_session
          })
        else
          acc
        end
      end)

    origins =
      remote_feeds
      |> Map.new(fn {name, feed} ->
        {name, %{"stale" => !!feed.stale, "fibers" => length(feed.fibers || [])}}
      end)
      |> then(fn map ->
        if is_binary(local_host) and local_host != "" do
          Map.put(map, local_host, %{"stale" => local_stale, "fibers" => length(local_entries)})
        else
          map
        end
      end)

    {live_by_uid, origins}
  end

  defp local_poller_feed do
    case Poller.cached_fiber_documents(
           felt_stores: FeltStores.configured_stores(),
           notes_only: true
         ) do
      {:ok, %{host: host, fibers: entries} = body} ->
        stale? =
          case Map.get(body, :cache) do
            %{state: state} -> state != "fresh"
            _ -> false
          end

        {host, entries, stale?}

      _ ->
        {safe_own_host_id(), [], true}
    end
  catch
    :exit, _ -> {safe_own_host_id(), [], true}
  end

  defp safe_own_host_id do
    Poller.own_host_id()
  rescue
    _ -> nil
  catch
    :exit, _ -> nil
  end

  defp field(nil, _key), do: nil
  defp field(map, key), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))

  # ── Assembly ──

  defp assemble(
         all_rows,
         allowed,
         mount_prefixes,
         own_persons,
         places,
         excludes,
         live_by_uid,
         origins,
         config,
         now_dt,
         now_ms
       ) do
    allowed_ids = MapSet.new(allowed, & &1.row["id"])
    by_id = Map.new(allowed, &{&1.row["id"], &1})

    base_guild =
      config
      |> Map.get(:guild_roots, [])
      |> string_list()
      |> Enum.reduce(@base_guild, &MapSet.put(&2, &1))

    guild_roots =
      Enum.reduce(mount_prefixes, base_guild, fn mount, acc ->
        acc
        |> MapSet.put("#{mount}/roles")
        |> MapSet.put("#{mount}/practices")
        |> MapSet.put("#{mount}/#{mount}")
      end)

    known_people =
      Enum.reduce(own_persons, %{}, fn {mount, person}, acc ->
        Map.put(acc, mount, MapSet.new([person]))
      end)

    known_people =
      Enum.reduce(allowed, known_people, fn %{row: r}, acc ->
        mount = mount_of(root_of(r["id"], mount_prefixes), mount_prefixes)

        with true <- not is_nil(mount),
             [_office, person] <- role_segments(row_role(r)) do
          Map.update(acc, mount, MapSet.new([person]), &MapSet.put(&1, person))
        else
          _ -> acc
        end
      end)

    {root_size, root_cities, root_people} =
      Enum.reduce(allowed, {%{}, %{}, %{}}, fn %{row: r}, {sizes, cities, people} ->
        root = root_of(r["id"], mount_prefixes)
        mount = mount_of(root, mount_prefixes)
        sizes = Map.update(sizes, root, 1, &(&1 + 1))

        cities =
          case r["shuttle"] do
            %{} -> Map.update(cities, root, 1, &(&1 + 1))
            _ -> cities
          end

        people_in_mount = if mount, do: Map.get(known_people, mount, MapSet.new()), else: MapSet.new()

        people =
          case if(mount, do: role_person(row_role(r), people_in_mount)) do
            nil ->
              people

            person ->
              Map.update(people, root, MapSet.new([person]), &MapSet.put(&1, person))
          end

        {sizes, cities, people}
      end)

    root_to_continent =
      Map.new(Map.keys(root_size), fn root ->
        {root,
         classify_continent(
           root,
           mount_prefixes,
           guild_roots,
           root_size,
           root_cities,
           root_people,
           own_persons,
           by_id,
           config
         )}
      end)
      |> stabilize_root_continents()

    dropped =
      for {root, nil} <- root_to_continent, into: MapSet.new(), do: root

    slugs =
      Enum.reduce(all_rows, %{}, fn row, acc ->
        case row["id"] do
          id when is_binary(id) and id != "" ->
            slug = last_segment(id)
            Map.update(acc, slug, [id], &[id | &1])

          _ ->
            acc
        end
      end)
      |> Map.new(fn {slug, list} -> {slug, Enum.uniq(list)} end)

    active_allowed =
      Enum.reject(allowed, fn %{row: r} ->
        MapSet.member?(dropped, root_of(r["id"], mount_prefixes))
      end)

    {tree_order, tree_nodes} =
      build_tree_structure(active_allowed, mount_prefixes, root_to_continent)

    state = %{
      continents: %{},
      areas: %{},
      cities: [],
      area_links: %{},
      domain_links: %{},
      tree_links: %{},
      reverse_edges: %{},
      dir_citer_sets: %{},
      fiber_decay: %{},
      fiber_meta: %{},
      cont_top_areas: %{},
      area_top_children: %{},
      cont_recency: %{},
      area_recency: %{},
      cont_decisions: %{},
      area_decisions: %{}
    }

    final =
      Enum.reduce(active_allowed, state, fn %{row: r, file: file, store_name: store_name, shared?: shared?},
                                            acc ->
        id = r["id"]
        root = root_of(id, mount_prefixes)
        continent = root_to_continent[root]
        area = area_of(id, root, continent)
        parts = String.split(id, "/")
        root_depth = length(String.split(root, "/"))
        area_depth_base = length(String.split(area, "/"))
        rel_depth = max(0, length(parts) - root_depth)
        area_depth = max(0, length(parts) - area_depth_base)
        ts = fiber_timestamp(r, shared?, now_ms)
        decay = :math.exp(-max(0, now_ms - ts) / (21 * @day_ms))

        decision? =
          is_list(r["tags"]) and Enum.any?(r["tags"], &Regex.match?(~r/decision/i, to_string(&1)))

        acc =
          if decision? do
            acc
            |> update_in([:area_decisions], &Map.update(&1, area, 1, fn n -> n + 1 end))
            |> update_in([:cont_decisions], &Map.update(&1, continent, 1, fn n -> n + 1 end))
          else
            acc
          end

        cont_entry =
          Map.get(acc.continents, continent, %{
            id: continent,
            name: nil,
            total: 0,
            all_shared: true,
            cities: 0,
            stores: MapSet.new(),
            max_depth: 0
          })

        cont_name =
          if id == root and not Map.has_key?(config.display, continent) and continent == root do
            short_name(r["name"], last_segment(root))
          else
            cont_entry.name
          end

        cont_entry = %{
          cont_entry
          | total: cont_entry.total + 1,
            all_shared: cont_entry.all_shared and shared?,
            stores: MapSet.put(cont_entry.stores, store_name),
            max_depth: max(cont_entry.max_depth, rel_depth),
            name: cont_name
        }

        area_entry =
          Map.get(acc.areas, area, %{
            id: area,
            name: nil,
            continent: continent,
            mass: 0,
            shared: shared?,
            cities: 0,
            max_depth: 0,
            sample_fibers: [],
            all_fibers: []
          })

        fiber_label =
          (r["name"] || last_segment(id))
          |> to_string()
          |> String.trim()
          |> String.slice(0, 56)

        display_fiber_name = if(fiber_label == "", do: last_segment(id), else: fiber_label)
        sample_label = String.slice(fiber_label, 0, 48)

        sample_fibers =
          if length(area_entry.sample_fibers) < 8 and sample_label != "" and
               sample_label not in area_entry.sample_fibers do
            area_entry.sample_fibers ++ [sample_label]
          else
            area_entry.sample_fibers
          end

        fiber_item = %{
          id: id,
          name: display_fiber_name,
          status: r["status"] || "open"
        }

        area_name =
          if id == area do
            Map.get(config.display, area) || short_name(r["name"], last_segment(area))
          else
            area_entry.name
          end

        area_entry = %{
          area_entry
          | mass: area_entry.mass + 1,
            max_depth: max(area_entry.max_depth, area_depth),
            sample_fibers: sample_fibers,
            all_fibers: [fiber_item | area_entry.all_fibers],
            name: area_name
        }

        sub_parts =
          id
          |> String.slice(String.length(area)..-1//1)
          |> String.trim_leading("/")
          |> String.split("/", trim: true)

        acc = %{
          acc
          | continents: Map.put(acc.continents, continent, cont_entry),
            areas: Map.put(acc.areas, area, area_entry),
            fiber_decay: Map.put(acc.fiber_decay, id, decay),
            cont_recency: update_recency(acc.cont_recency, continent, decay, ts),
            area_recency: update_recency(acc.area_recency, area, decay, ts),
            cont_top_areas:
              Map.update(acc.cont_top_areas, continent, MapSet.new([area]), &MapSet.put(&1, area)),
            area_top_children:
              case sub_parts do
                [child | _] ->
                  Map.update(acc.area_top_children, area, MapSet.new([child]), &MapSet.put(&1, child))

                [] ->
                  acc.area_top_children
              end
        }

        targets = extract_links(r, file, allowed_ids, slugs, mount_prefixes, places, excludes)
        src_node = Map.fetch!(tree_nodes, id)

        acc =
          Enum.reduce(targets, acc, fn target, link_acc ->
            case Map.get(tree_nodes, target) do
              nil ->
                link_acc

              dst_node ->
                troot = root_of(target, mount_prefixes)
                tc = root_to_continent[troot]
                ta = area_of(target, troot, tc)

                link_acc =
                  cond do
                    tc == continent and ta != area ->
                      key = ordered_pair(area, ta)
                      %{link_acc | area_links: Map.update(link_acc.area_links, key, 1, &(&1 + 1))}

                    tc != continent ->
                      key = ordered_pair(continent, tc)
                      %{link_acc | domain_links: Map.update(link_acc.domain_links, key, 1, &(&1 + 1))}

                    true ->
                      link_acc
                  end

                if external_citer?(src_node, dst_node) do
                  reverse_edges =
                    Map.update(link_acc.reverse_edges, target, [id], &[id | &1])

                  start_dir = if(dst_node.is_directory, do: dst_node.id, else: dst_node.parent_id)

                  dir_citer_sets =
                    record_dir_citers(
                      start_dir,
                      src_node,
                      id,
                      tree_nodes,
                      link_acc.dir_citer_sets
                    )

                  tree_links =
                    maybe_record_deep_sibling_link(
                      src_node,
                      dst_node,
                      tree_nodes,
                      link_acc.tree_links
                    )

                  %{
                    link_acc
                    | reverse_edges: reverse_edges,
                      dir_citer_sets: dir_citer_sets,
                      tree_links: tree_links
                  }
                else
                  link_acc
                end
            end
          end)

        case r["shuttle"] do
          %{} = s ->
            l = live_by_uid[r["uid"]]
            parent = find_shuttle_parent(parts, by_id)
            origin = (l && l.origin) || s["host"]
            st = city_state(l && l.column, l && l.turn, r["status"], r["horizon"], s["kind"], s["ask"])

            tempered? =
              not (
                (l != nil and l.column == "discarded") or
                  r["tempered"] == false or
                  (is_list(r["tags"]) and "discarded" in r["tags"])
              )

            city = %{
              "id" => id,
              "uid" => r["uid"],
              "name" =>
                (r["name"] || last_segment(id)) |> to_string() |> String.slice(0, 72),
              "continent" => continent,
              "area" => area,
              "parent" => parent,
              "depth" => rel_depth,
              "state" => st,
              "tempered" => tempered?,
              "column" => l && l.column,
              "turn" => l && l.turn,
              "live" => l != nil,
              "host" => origin,
              "origin" => origin,
              "agent" => s["agent"],
              "kind" => s["kind"] || "oneshot",
              "channel" => s["channel"],
              "isOrchestrator" =>
                s["role"] == "orchestrator" or truthy?(s["seat"]) or truthy?(r["seat"]),
              "rexSession" => l && l.rex_session,
              "hasTapestry" =>
                truthy?(r["report_path"]) or
                  FS.exists?(Path.join(Path.dirname(file), "tapestry.html")),
              "createdAt" => valid_iso_or_nil(r["created_at"])
            }

            meta = %{
              name: city["name"],
              uid: r["uid"],
              host: origin,
              state: st,
              is_thread: true
            }

            %{
              acc
              | continents:
                  Map.update!(acc.continents, continent, &%{&1 | cities: &1.cities + 1}),
                areas: Map.update!(acc.areas, area, &%{&1 | cities: &1.cities + 1}),
                cities: [city | acc.cities],
                fiber_meta: Map.put(acc.fiber_meta, id, meta)
            }

          _ ->
            meta = %{
              name: display_fiber_name,
              uid: r["uid"],
              host: nil,
              state: r["status"] || "open",
              is_thread: false
            }

            %{acc | fiber_meta: Map.put(acc.fiber_meta, id, meta)}
        end
      end)

    own_citers =
      Map.new(final.reverse_edges, fn {target, sources} -> {target, length(sources)} end)

    subtree_citers_for = fn id ->
      case Map.get(tree_nodes, id) do
        %{is_directory: true} ->
          case Map.get(final.dir_citer_sets, id) do
            nil -> 0
            set -> MapSet.size(set)
          end

        _ ->
          Map.get(own_citers, id, 0)
      end
    end

    cont_names =
      Map.new(final.continents, fn {cid, c} ->
        name =
          Map.get(config.display, cid) ||
            Map.get(@default_display, cid) ||
            c.name ||
            short_name(nil, last_segment(cid))

        {cid, name}
      end)

    continents =
      final.continents
      |> Map.values()
      |> Enum.map(fn c ->
        cr = Map.get(final.cont_recency, c.id, %{weight: 0.0, last_ms: 0})
        kind = continent_kind(c.id)

        %{
          "id" => c.id,
          "name" => cont_names[c.id],
          "kind" => kind,
          "shared" => c.total > 0 and c.all_shared and kind == "project",
          "stores" => c.stores |> MapSet.to_list() |> Enum.sort(),
          "total" => c.total,
          "cities" => c.cities,
          "citedBy" => subtree_citers_for.(c.id),
          "maxDepth" => max(c.max_depth, 1),
          "topLevelBreadth" => max(MapSet.size(Map.get(final.cont_top_areas, c.id, MapSet.new())), 1),
          "decisionCount" => Map.get(final.cont_decisions, c.id, 0),
          "recentRatio" => Float.round(min(1.0, cr.weight / max(1, c.total)), 3),
          "lastUpdated" => ms_to_iso(cr.last_ms)
        }
        |> Map.merge(identity_fields(by_id, c.id))
      end)
      |> Enum.sort_by(& &1["id"])

    areas =
      final.areas
      |> Map.values()
      |> Enum.map(fn a ->
        ar = Map.get(final.area_recency, a.id, %{weight: 0.0, last_ms: 0})

        name =
          Map.get(config.display, a.id) ||
            a.name ||
            short_name(nil, last_segment(a.id))

        fiber_items =
          a.all_fibers
          |> Enum.map(fn f ->
            %{
              "id" => f.id,
              "name" => f.name,
              "status" => f.status,
              "citedBy" => Map.get(own_citers, f.id, 0)
            }
          end)
          |> Enum.sort_by(fn f -> {-f["citedBy"], f["id"]} end)
          |> Enum.take(24)

        %{
          "id" => a.id,
          "name" => name,
          "continent" => a.continent,
          "mass" => a.mass,
          "shared" => a.shared,
          "cities" => a.cities,
          "citedBy" => subtree_citers_for.(a.id),
          "maxDepth" => a.max_depth,
          "topLevelBreadth" =>
            max(MapSet.size(Map.get(final.area_top_children, a.id, MapSet.new())), 1),
          "decisionCount" => Map.get(final.area_decisions, a.id, 0),
          "recentRatio" => Float.round(min(1.0, ar.weight / max(1, a.mass)), 3),
          "lastUpdated" => ms_to_iso(ar.last_ms),
          "sampleFibers" => a.sample_fibers,
          "fiberItems" => fiber_items
        }
        |> Map.merge(identity_fields(by_id, a.id))
      end)
      |> Enum.sort_by(& &1["id"])

    area_links =
      final.area_links
      |> Enum.filter(fn {_k, w} -> w >= 2 end)
      |> Enum.map(fn {{a, b}, w} -> %{"a" => a, "b" => b, "w" => w} end)
      |> Enum.sort_by(&{&1["a"], &1["b"]})

    domain_links =
      final.domain_links
      |> Enum.map(fn {{a, b}, w} -> %{"a" => a, "b" => b, "w" => w} end)
      |> Enum.sort_by(&{&1["a"], &1["b"]})

    cities =
      final.cities
      |> Enum.map(&Map.put(&1, "citedBy", Map.get(own_citers, &1["id"], 0)))
      |> Enum.sort_by(& &1["id"])

    tree_rows =
      Enum.map(tree_order, fn id ->
        node = Map.fetch!(tree_nodes, id)
        entry = Map.get(by_id, id)
        is_fiber = entry != nil
        is_dir = node.is_directory

        {name, uid, status, flags, recency, born_day} =
          if is_fiber do
            r = entry.row
            uid_val = if is_binary(r["uid"]), do: r["uid"], else: ""
            created = parse_iso_ms(r["created_at"])
            born_ms = if created > 0, do: created, else: ulid_ms(uid_val)
            bday = if born_ms > 0, do: div(born_ms, @day_ms), else: 0
            decay = Map.get(final.fiber_decay, id, 0.0)

            is_thread = is_map(r["shuttle"])

            is_decision =
              is_list(r["tags"]) and
                Enum.any?(r["tags"], &Regex.match?(~r/decision/i, to_string(&1)))

            is_tempered =
              is_thread and
                not (
                  (live_by_uid[uid_val] != nil and live_by_uid[uid_val].column == "discarded") or
                    r["tempered"] == false or
                    (is_list(r["tags"]) and "discarded" in r["tags"])
                )

            f_bits =
              @flag_fiber +
                if(is_thread, do: @flag_thread, else: 0) +
                if(is_decision, do: @flag_decision, else: 0) +
                if(is_dir, do: @flag_directory, else: 0) +
                if(is_tempered, do: @flag_tempered, else: 0)

            raw_name =
              if node.parent_idx == -1 do
                cont_names[id] || short_name(r["name"], last_segment(id))
              else
                trimmed = (r["name"] || "") |> to_string() |> String.trim() |> String.slice(0, 56)
                if trimmed != "", do: trimmed, else: short_name(nil, last_segment(id))
              end

            {raw_name, uid_val, r["status"] || "open", f_bits, Float.round(decay, 3), bday}
          else
            f_bits = if(is_dir, do: @flag_directory, else: 0)

            raw_name =
              if node.parent_idx == -1 do
                cont_names[id] || short_name(nil, last_segment(id))
              else
                Map.get(config.display, id) || short_name(nil, last_segment(id))
              end

            {raw_name, "", "", f_bits, 0, 0}
          end

        own_c = Map.get(own_citers, id, 0)

        if is_dir do
          [
            node.parent_idx,
            node.segment,
            name,
            uid,
            own_c,
            status,
            flags,
            recency,
            born_day,
            subtree_citers_for.(id)
          ]
        else
          [node.parent_idx, node.segment, name, uid, own_c, status, flags, recency, born_day]
        end
      end)

    tree_links =
      final.tree_links
      |> Enum.filter(fn {_k, w} -> w >= 2 end)
      |> Enum.map(fn {{a, b}, w} -> [tree_nodes[a].pre, tree_nodes[b].pre, w] end)
      |> Enum.sort()

    payload = %{
      "generatedAt" => DateTime.to_iso8601(now_dt),
      "origins" => origins,
      "mapConfig" => %{
        "seas" => config.seas,
        "pins" => config.pins
      },
      "continents" => continents,
      "areas" => areas,
      "areaLinks" => area_links,
      "domainLinks" => domain_links,
      "cities" => cities,
      "tree" => tree_rows,
      "treeLinks" => tree_links
    }

    fiber_meta_with_citers =
      Map.new(final.fiber_meta, fn {fid, meta} ->
        {fid, Map.put(meta, :own_citers, Map.get(own_citers, fid, 0))}
      end)

    citers_index = %{
      nodes: tree_nodes,
      nodes_by_pre: List.to_tuple(tree_order),
      reverse_edges: final.reverse_edges,
      fiber_meta: fiber_meta_with_citers
    }

    {payload, citers_index}
  end

  # ── Tree & lineage-aware citation index ──

  defp build_tree_structure(active_allowed, mount_prefixes, root_to_continent) do
    {roots_set, children_map, segments_map} =
      Enum.reduce(active_allowed, {MapSet.new(), %{}, %{}}, fn %{row: r},
                                                               {roots, children, segs} ->
        id = r["id"]
        root = root_of(id, mount_prefixes)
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

  defp dfs_tree(id, parent_id, parent_idx, depth, continent, children_map, segments_map, {order_rev, nodes, pre}) do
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

  defp external_citer?(src_node, scope_node), do: not lineal_pre?(src_node, scope_node)

  defp record_dir_citers(nil, _src_node, _src_id, _nodes, sets), do: sets

  defp record_dir_citers(dir_id, src_node, src_id, nodes, sets) do
    dir_node = Map.fetch!(nodes, dir_id)

    if external_citer?(src_node, dir_node) do
      sets = Map.update(sets, dir_id, MapSet.new([src_id]), &MapSet.put(&1, src_id))
      record_dir_citers(dir_node.parent_id, src_node, src_id, nodes, sets)
    else
      sets
    end
  end

  defp maybe_record_deep_sibling_link(src_node, dst_node, nodes, tree_links) do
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

  defp query_citers(index, id, scope) do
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

  # ── Geography & classification helpers ──

  defp root_of(id, mount_prefixes) do
    case String.split(id, "/") do
      [first, second | _] ->
        if MapSet.member?(mount_prefixes, first), do: "#{first}/#{second}", else: first

      [first] ->
        first
    end
  end

  defp mount_of(root, mount_prefixes) do
    first = root |> String.split("/") |> List.first("")
    if MapSet.member?(mount_prefixes, first), do: first, else: nil
  end

  defp shared_root?(root, mount_prefixes), do: mount_of(root, mount_prefixes) != nil

  defp row_role(%{"role" => role}) when is_binary(role) and role != "", do: role

  defp row_role(%{"shuttle" => %{"role" => office, "person" => person}})
       when is_binary(person) and person != "" do
    if is_binary(office) and office != "" and office != person, do: "#{office}/#{person}", else: person
  end

  defp row_role(%{"shuttle" => %{"person" => person}}) when is_binary(person) and person != "",
    do: person

  defp row_role(_), do: nil

  defp role_segments(role) when is_binary(role) do
    role |> String.trim() |> String.downcase() |> String.split("/", trim: true)
  end

  defp role_segments(_), do: []

  # Person named by a fiber's role (`<office>/<person>` -> person; bare `<person>` -> person
  # only when already known as a person in this mount). Any other bare segment is an office.
  defp role_person(role, known_people) do
    case role_segments(role) do
      [_office, person] -> person
      [single] -> if MapSet.member?(known_people, single), do: single, else: nil
      _ -> nil
    end
  end

  defp classify_continent(
         root,
         mount_prefixes,
         guild_roots,
         root_size,
         root_cities,
         root_people,
         own_persons,
         by_id,
         config
       ) do
    cond do
      MapSet.member?(guild_roots, root) ->
        "guild"

      Map.has_key?(config.merge, root) ->
        config.merge[root]

      target = ownership_rollup_target(root, mount_prefixes, root_people, own_persons) ->
        target

      Map.get(root_size, root, 0) <= 4 and Map.get(root_cities, root, 0) == 0 ->
        tags =
          case Map.get(by_id, root) do
            %{row: %{"tags" => t}} when is_list(t) -> t
            _ -> []
          end

        if not shared_root?(root, mount_prefixes) and "task" in tags do
          nil
        else
          "shoals"
        end

      true ->
        root
    end
  end

  defp ownership_rollup_target(root, mount_prefixes, root_people, own_persons) do
    mount = mount_of(root, mount_prefixes)
    own_person = mount && Map.get(own_persons, mount)
    people = Map.get(root_people, root, MapSet.new())

    case {own_person, MapSet.to_list(people)} do
      {own, [other]} when is_binary(own) and other != own -> "#{mount}/#{other}"
      _ -> nil
    end
  end

  defp stabilize_root_continents(root_to_continent) do
    targets =
      for {_root, cont} <- root_to_continent, is_binary(cont), into: MapSet.new(), do: cont

    updated =
      Map.new(root_to_continent, fn
        {root, cont} when is_binary(cont) and cont != root ->
          if MapSet.member?(targets, root), do: {root, root}, else: {root, cont}

        pair ->
          pair
      end)

    if updated == root_to_continent, do: updated, else: stabilize_root_continents(updated)
  end

  defp area_of(id, root, continent) do
    if root != continent do
      root
    else
      depth = length(String.split(root, "/"))
      parts = String.split(id, "/")

      if length(parts) > depth do
        parts |> Enum.take(depth + 1) |> Enum.join("/")
      else
        root
      end
    end
  end

  defp continent_kind("guild"), do: "guild"
  defp continent_kind("shoals"), do: "shoals"
  defp continent_kind(_), do: "project"

  @doc false
  def city_state(column, turn, status, horizon, kind, ask \\ nil) do
    cond do
      is_binary(column) and column != "" ->
        cond do
          column in ["tempered", "discarded"] -> "closed"
          turn in ["question", "blocked"] or (status == "active" and has_active_ask?(ask)) -> "ask"
          column == "awaiting_review" -> "review"
          column == "in_flight" -> "working"
          column == "drafts" -> "draft"
          true -> "resting"
        end

      status == "closed" ->
        "closed"

      status == "active" and has_active_ask?(ask) ->
        "ask"

      horizon == "stashed" or kind == "standing" or status == "active" ->
        "resting"

      true ->
        "draft"
    end
  end

  defp has_active_ask?(text) when is_binary(text), do: String.trim(text) != ""
  defp has_active_ask?(%{"text" => text}) when is_binary(text), do: String.trim(text) != ""
  defp has_active_ask?(_), do: false

  defp find_shuttle_parent(parts, by_id) when length(parts) > 1 do
    Enum.find_value((length(parts) - 1)..1//-1, fn idx ->
      candidate = parts |> Enum.take(idx) |> Enum.join("/")

      case Map.get(by_id, candidate) do
        %{row: %{"shuttle" => %{}}} -> candidate
        _ -> nil
      end
    end)
  end

  defp find_shuttle_parent(_parts, _by_id), do: nil

  # ── Wikilink & dependency extraction ──

  defp extract_links(row, file, allowed_ids, slugs, mount_prefixes, places, excludes) do
    source = row["id"]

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

    raw_targets =
      wikilink_targets(body_text) ++
        wikilink_targets(fm_text) ++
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
      t == "" or excluded?(t, excludes) or ".." in String.split(t, "/") ->
        nil

      qualified != nil ->
        {name, path} = qualified
        id = if prefix = places[name], do: under(prefix, path)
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

  # ── Timestamps, names, and formatting ──

  # A region's identity on the map: the uid of the fiber at its path, which
  # survives moves and renames, and when that fiber was born (its created-at,
  # else the time in its ULID). Each field is emitted independently when known;
  # a region with no fiber of its own has neither.
  defp identity_fields(by_id, id) do
    case Map.get(by_id, id) do
      %{row: row} ->
        uid = row["uid"]
        created = parse_iso_ms(row["created_at"])
        born = if created > 0, do: created, else: ulid_ms(uid)
        fields = if is_binary(uid) and uid != "", do: %{"uid" => uid}, else: %{}

        case ms_to_iso(born) do
          nil -> fields
          iso -> Map.put(fields, "bornAt", iso)
        end

      _ ->
        %{}
    end
  end

  defp fiber_timestamp(row, shared?, now_ms) do
    valid_created = parse_iso_ms(row["created_at"])
    ulid_ts = ulid_ms(row["uid"])
    base_created = max(valid_created, ulid_ts)
    valid_mod = parse_iso_ms(row["modified_at"])

    trusted_mod =
      if not shared? do
        valid_mod
      else
        if valid_mod > 0 and (now_ms - valid_mod <= 7 * @day_ms or base_created == 0),
          do: valid_mod,
          else: 0
      end

    ts = max(base_created, trusted_mod)
    if ts > 0, do: ts, else: now_ms - 90 * @day_ms
  end

  defp parse_iso_ms(val) when is_binary(val) do
    if String.starts_with?(val, "0001") do
      0
    else
      case DateTime.from_iso8601(val) do
        {:ok, dt, _} -> DateTime.to_unix(dt, :millisecond)
        _ -> 0
      end
    end
  end

  defp parse_iso_ms(_), do: 0

  defp valid_iso_or_nil(val) when is_binary(val) and val != "" do
    if String.starts_with?(val, "0001"), do: nil, else: val
  end

  defp valid_iso_or_nil(_), do: nil

  defp ulid_ms(uid) when is_binary(uid) do
    if Regex.match?(@ulid_re, uid) do
      uid
      |> String.slice(0, 10)
      |> String.upcase()
      |> String.to_charlist()
      |> Enum.reduce(0, fn ch, acc ->
        idx =
          case :binary.match(@ulid_alphabet, <<ch>>) do
            {pos, 1} -> pos
            :nomatch -> 0
          end

        acc * 32 + idx
      end)
    else
      0
    end
  end

  defp ulid_ms(_), do: 0

  @doc false
  def ms_to_iso(ms) when is_integer(ms) and ms > 0 do
    case DateTime.from_unix(ms, :millisecond) do
      {:ok, dt} -> DateTime.to_iso8601(dt)
      _ -> nil
    end
  end

  def ms_to_iso(_), do: nil

  defp update_recency(map, key, decay, ts) do
    Map.update(map, key, %{weight: decay, last_ms: ts}, fn cur ->
      %{weight: cur.weight + decay, last_ms: max(cur.last_ms, ts)}
    end)
  end

  defp short_name(name, slug) do
    first =
      (name || "")
      |> to_string()
      |> String.split(~r/ — | – |: /)
      |> List.first("")
      |> String.trim()

    title =
      slug
      |> String.replace(~r/[-_]+/, " ")
      |> String.split(" ")
      |> Enum.map_join(" ", fn
        "" -> ""
        word -> String.upcase(String.slice(word, 0, 1)) <> String.slice(word, 1..-1//1)
      end)

    norm_slug = slug |> String.replace(~r/[-_]/, " ") |> String.downcase()

    if first != "" and String.length(first) <= 26 and String.downcase(first) != norm_slug do
      first
    else
      title
    end
  end

  defp last_segment(path), do: path |> String.split("/") |> List.last("")
  defp ordered_pair(a, b) when a <= b, do: {a, b}
  defp ordered_pair(a, b), do: {b, a}

  defp truthy?(val) when val in [nil, false, ""], do: false
  defp truthy?(_), do: true
end
