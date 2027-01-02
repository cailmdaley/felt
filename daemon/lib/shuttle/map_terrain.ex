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
  and stale-while-revalidate background refresh. Each build is also written to
  `map-terrain.snapshot` under the data dir, so a restarted daemon answers with
  the last map it drew and refreshes behind it instead of building while the
  reader waits.
  """

  require Logger

  alias Shuttle.{Env, FeltStores, FS, Lifecycle, Lock, Poller, RemoteFiberRegistry}
  alias Shuttle.MapTerrain.{Citations, Discovery, Findings, Wire}

  @table :shuttle_map_terrain_cache
  @slots [:payload, :index, :body, :names, :findings]
  # Bump when the payload or index changes shape: an older file is then ignored.
  @snapshot_version 4
  @ttl_ms 120_000
  @day_ms 86_400_000
  @ulid_re ~r/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i
  @ulid_alphabet "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
  @base_guild MapSet.new(["roles", "practices"])
  @default_display %{"guild" => "Practices & Roles", "shoals" => "Unfiled Shoals"}
  @flag_fiber 1
  @flag_thread 2
  @flag_decision 4
  @flag_directory 8
  @flag_tempered 16
  @flag_untended 32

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
  - Cold miss: serves the snapshot of the last build as stale when this daemon
    has one for the same stores and map config, else builds synchronously behind
    `Shuttle.Lock`.
  """
  @spec fetch(keyword()) :: {:ok, map()} | {:error, term()}
  def fetch(opts \\ []) do
    with {:ok, payload, _state} <- fetch_cached(:payload, opts), do: {:ok, payload}
  end

  @doc """
  Return the terrain payload as it travels (`Shuttle.MapTerrain.Wire`):
  `%{gzip: bytes, etag: validator}`, encoded once per build, with `:fresh` or
  `:stale`. A stale answer has a refresh running behind it, so asking again
  shortly gets the newer one.
  """
  @spec fetch_body(keyword()) ::
          {:ok, %{gzip: binary(), etag: String.t()}, :fresh | :stale} | {:error, term()}
  def fetch_body(opts \\ []), do: fetch_cached(:body, opts)

  @doc """
  Return the titles and uids the terrain body leaves out, for the subtree at
  `id`, or for the whole map when it is nil.
  """
  @spec names(String.t() | nil, keyword()) ::
          {:ok, %{gzip: binary(), etag: String.t()}} | {:error, term()}
  def names(id, opts \\ []) do
    with {:ok, names, _state} <- fetch_cached(:names, opts),
         :error <- Wire.named(names, id),
         do: {:error, :not_found}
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
        Citations.query_citers(index, id, scope)

      :error ->
        case fetch_cached(:index, opts) do
          {:ok, index, _state} -> Citations.query_citers(index, id, scope)
          error -> error
        end
    end
  end

  @doc "The id of every fiber on the map by its uid."
  @spec uids(keyword()) :: {:ok, %{String.t() => String.t()}} | {:error, term()}
  def uids(opts \\ []) do
    with {:ok, index, _state} <- fetch_cached(:index, opts) do
      {:ok, for({id, %{uid: uid}} when is_binary(uid) <- index.fiber_meta, into: %{}, do: {uid, id})}
    end
  end

  @doc "What the notes on the map found (`Shuttle.MapTerrain.Findings`), as it travels."
  @spec findings(keyword()) :: {:ok, %{gzip: binary(), etag: String.t()}} | {:error, term()}
  def findings(opts \\ []) do
    with {:ok, body, _state} <- fetch_cached(:findings, opts), do: {:ok, body}
  end

  defp fetch_cached(slot, opts) when slot in @slots do
    key = cache_key()
    ttl_ms = Keyword.get(opts, :ttl_ms, @ttl_ms)

    with :miss <- serve_cached(slot, key, opts, ttl_ms) do
      Lock.transaction({__MODULE__, key}, fn ->
        with :miss <- serve_cached(slot, key, opts, ttl_ms),
             :miss <- serve_snapshot(slot, key, opts, ttl_ms),
             now = mono_now(opts),
             {:ok, built} <- build_and_store(key, now, opts) do
          {:ok, Map.fetch!(built, slot), :fresh}
        end
      end)
    end
  end

  defp serve_cached(slot, key, opts, ttl_ms) do
    case lookup_cache(slot, key, mono_now(opts), ttl_ms) do
      {:fresh, value} ->
        {:ok, value, :fresh}

      {:stale, value} ->
        maybe_refresh_async(key, opts, ttl_ms)
        {:ok, value, :stale}

      :miss ->
        :miss
    end
  end

  defp serve_snapshot(slot, key, opts, ttl_ms) do
    with {:ok, built} <- read_snapshot(snapshot_fingerprint(opts)) do
      put_cache(key, mono_now(opts) - ttl_ms, built)
      maybe_refresh_async(key, opts, ttl_ms)
      {:ok, Map.fetch!(built, slot), :stale}
    end
  end

  defp mono_now(opts),
    do: Keyword.get_lazy(opts, :monotonic_ms, fn -> System.monotonic_time(:millisecond) end)

  defp build_and_store(key, now, opts) do
    with {:ok, payload, index} <- build_with_index(opts) do
      built = %{
        payload: payload,
        index: index,
        body: Wire.body(payload, index),
        names: Wire.names(payload, index),
        findings: Wire.answer(index.findings)
      }

      put_cache(key, now, built)
      write_snapshot(snapshot_fingerprint(opts), built)
      {:ok, built}
    end
  end

  @doc "Clear the scoped terrain cache and its snapshot."
  @spec clear_cache() :: :ok
  def clear_cache do
    key = cache_key()

    try do
      for slot <- [:inflight | @slots], do: :ets.delete(@table, {slot, key})
    rescue
      ArgumentError -> :ok
    end

    Citations.clear_file_links_cache(@table, key)
    FS.rm(snapshot_path())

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
    config = Keyword.get_lazy(opts, :map_config, &Discovery.load_map_config/0)
    excludes = config |> Map.get(:exclude, []) |> Discovery.normalize_excludes()
    stores = Keyword.get_lazy(opts, :stores, &Discovery.active_base_stores/0)

    {live_by_uid, origins} =
      Keyword.get_lazy(opts, :composite, fn -> load_composite(now_ms) end)

    named = Keyword.get_lazy(opts, :named_stores, fn -> FeltStores.named_stores(stores) end)

    with {:ok, {all_rows, candidates, mount_prefixes, own_persons, places}} <-
           Discovery.collect_stores(stores, named, excludes, opts) do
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

  defp put_cache(key, ts, built) do
    :ets.insert(@table, for(slot <- @slots, do: {{slot, key}, ts, Map.fetch!(built, slot)}))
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
            now_inside = mono_now(opts)

            if cache_fresh?(key, now_inside, ttl_ms) do
              :ok
            else
              case build_and_store(key, now_inside, opts) do
                {:ok, _built} ->
                  :ok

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

  # ── Snapshot ──

  defp snapshot_path, do: Path.join(Shuttle.data_dir(), "map-terrain.snapshot")

  # What the file has to have been built from to be served: another set of
  # stores, or an edited exclude list, must not show the old map.
  defp snapshot_fingerprint(opts) do
    stores = Keyword.get_lazy(opts, :stores, &Discovery.active_base_stores/0)
    config = Keyword.get_lazy(opts, :map_config, &Discovery.load_map_config/0)
    :crypto.hash(:sha256, :erlang.term_to_binary({stores, config}, [:deterministic]))
  end

  defp read_snapshot(fingerprint) do
    # `:safe` refuses atoms this VM has not met; these modules name them all.
    Code.ensure_loaded(Citations)
    Code.ensure_loaded(Wire)

    with {:ok, bytes} <- FS.read(snapshot_path()),
         {@snapshot_version, ^fingerprint,
          %{payload: %{}, index: %{}, body: %{}, names: %{}, findings: %{}} =
            built} <-
           :erlang.binary_to_term(bytes, [:safe]) do
      {:ok, built}
    else
      _ -> :miss
    end
  rescue
    ArgumentError -> :miss
  end

  defp write_snapshot(fingerprint, built) do
    bytes = :erlang.term_to_binary({@snapshot_version, fingerprint, built}, compressed: 1)
    path = snapshot_path()

    with :ok <- FS.mkdir_p(Path.dirname(path)),
         :ok <- FS.write_atomic(path, bytes) do
      :ok
    else
      {:error, reason} ->
        Logger.warning("Shuttle.MapTerrain: cannot write #{path}: #{inspect(reason)}")
    end
  end

  @doc false
  defdelegate read_felt_person(repo_root), to: Discovery

  @doc false
  defdelegate parse_felt_person(content), to: Discovery

  @doc false
  defdelegate load_gitignore(path), to: Shuttle.MapTerrain.Gitignore

  @doc false
  defdelegate parse_gitignore(content), to: Shuttle.MapTerrain.Gitignore

  @doc false
  defdelegate ignored?(rel_path, rules), to: Shuttle.MapTerrain.Gitignore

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

  # Reading every fiber's text is most of a build, so it is split over half the
  # schedulers: the rest go on serving the board. Answers come back in order.
  defp extract_all_links(allowed, extract) do
    workers = max(1, div(System.schedulers_online(), 2))
    chunk = max(1, ceil(length(allowed) / (workers * 4)))

    allowed
    |> Enum.chunk_every(chunk)
    |> Task.async_stream(&Enum.map(&1, extract), max_concurrency: workers, timeout: :infinity)
    |> Enum.flat_map(fn {:ok, links} -> links end)
  end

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
      |> Discovery.string_list()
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
      Citations.build_tree_structure(active_allowed, mount_prefixes, root_to_continent, &root_of/2)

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

    init_cache()
    link_cache_key = cache_key()

    links =
      extract_all_links(active_allowed, fn %{row: r, file: file} = candidate ->
        Citations.extract_links(
          r,
          file,
          allowed_ids,
          slugs,
          mount_prefixes,
          places,
          excludes,
          {@table, link_cache_key, Map.get(candidate, :stamp)}
        )
      end)

    Citations.prune_file_links_cache(
      @table,
      link_cache_key,
      MapSet.new(active_allowed, & &1.file)
    )

    final =
      Enum.reduce(Enum.zip(active_allowed, links), state, fn {candidate, targets}, acc ->
        %{row: r, file: file, store_name: store_name, shared?: shared?} = candidate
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

        fiber_label = whole_name(r["name"] || last_segment(id))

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

                if Citations.external_citer?(src_node, dst_node) do
                  reverse_edges =
                    Map.update(link_acc.reverse_edges, target, [id], &[id | &1])

                  start_dir = if(dst_node.is_directory, do: dst_node.id, else: dst_node.parent_id)

                  dir_citer_sets =
                    Citations.record_dir_citers(
                      start_dir,
                      src_node,
                      id,
                      tree_nodes,
                      link_acc.dir_citer_sets
                    )

                  tree_links =
                    Citations.maybe_record_deep_sibling_link(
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
              "name" => whole_name(r["name"] || last_segment(id)),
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
                if(is_tempered, do: @flag_tempered, else: 0) +
                if(r["untended"] == true, do: @flag_untended, else: 0)

            raw_name =
              if node.parent_idx == -1 do
                cont_names[id] || short_name(r["name"], last_segment(id))
              else
                trimmed = whole_name(r["name"])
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
      "mapConfig" => %{"quiet" => Map.get(config, :quiet, [])},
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
      fiber_meta: fiber_meta_with_citers,
      findings: Findings.read(Enum.map(active_allowed, & &1.row), now_ms)
    }

    {payload, citers_index}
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

  # The dates in the note travel with it. A clone or a move to another machine
  # resets the file's, so that one speaks only for a row without the others.
  defp fiber_timestamp(row, shared?, now_ms) do
    case parse_iso_ms(row["touched_at"]) do
      0 -> file_timestamp(row, shared?, now_ms)
      touched -> touched
    end
  end

  defp file_timestamp(row, shared?, now_ms) do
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

  # A name travels whole: the map cuts it where it has no room. Past this length
  # it is a request somebody typed, which is no name.
  @name_most 300

  defp whole_name(name) do
    name = name |> to_string() |> String.split() |> Enum.join(" ")

    if String.length(name) > @name_most,
      do: String.slice(name, 0, @name_most - 1) <> "…",
      else: name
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
