defmodule Shuttle.Poller.DocumentCache do
  @moduledoc """
  The poll-cycle document cache for `Shuttle.Poller`.

  It owns how the fiber-document feed is rebuilt each tick (`refresh/3`), how an
  entry is keyed (`cache_key/1`, uid when present else id), and whether a prior
  entry can be reused without rebuilding (`reusable_entry?/3`, mtime, path and
  resolved-block equality).

  ## One walk, not N shell-outs

  The candidate rows the poller already discovered (`shuttle ls` with the
  widened kanban projection — see `Shuttle.FiberDocuments.kanban_fields/0`)
  carry every field a cache entry needs, so an entry is built directly from its
  candidate row via `Shuttle.FiberDocuments.entries_for_fiber/2` — no per-miss
  `felt show`. The mtime predicate stays as a cheap "reuse the already-built
  entry map" optimization; on a slow Lustre login node with 726 Shuttle
  fibers, the tick costs one `shuttle ls` per store and zero stats.

  The cache itself — `document_cache`, `document_cache_stats`,
  `document_cache_ready` — lives on `Shuttle.Poller.State`; the GenServer owns
  state. These functions take the poller state and return plain values (the new
  cache + stats).
  """

  require Logger

  alias Shuttle.FiberDocuments

  @doc """
  Rebuild the document cache from `candidates`, reusing unchanged entries by
  mtime and building the rest directly from their candidate rows. Returns
  `{cache, stats}` where `stats` carries hits/misses/evictions/entries.

  `store_map` is `%{fiber_id => felt_store}`, resolving each candidate to the
  store that physically roots it (so the entry's `felt_store`/`path` are correct).
  """
  def refresh(state, candidates, store_map) do
    previous = state.document_cache

    {cache, stats, changed?} =
      Enum.reduce(candidates, {%{}, %{hits: 0, misses: 0}, false}, fn candidate,
                                                                     {cache_acc, stats, changed?} ->
        key = cache_key(candidate)
        modified_at = Map.get(candidate, "modified_at")
        cached = Map.get(previous, key)

        if reusable_entry?(cached, modified_at, candidate) do
          # mtime-reuse hit: the fiber body is unchanged, but adding/removing a
          # sibling tapestry.html does NOT bump `modified_at`, so reconcile the
          # entry's `:report_path` against the candidate row's native field
          # before reusing (put when the field is present, drop when absent).
          reused = reconcile_report_path(cached, candidate)

          {Map.put(cache_acc, key, reused), Map.update!(stats, :hits, &(&1 + 1)),
           changed? or reused !== cached}
        else
          case build_entry(candidate, store_map) do
            {:ok, entry} ->
              cached = %{modified_at: modified_at, entry: entry}
              {Map.put(cache_acc, key, cached), Map.update!(stats, :misses, &(&1 + 1)), true}

            {:error, reason} ->
              Logger.warning(
                "document cache refresh skipped #{Map.get(candidate, "id", "(unknown)")}: #{inspect(reason)}"
              )

              if cached do
                {Map.put(cache_acc, key, cached), Map.update!(stats, :hits, &(&1 + 1)), changed?}
              else
                {cache_acc, Map.update!(stats, :misses, &(&1 + 1)), true}
              end
          end
        end
      end)

    cache = if not changed? and map_size(cache) == map_size(previous), do: previous, else: cache

    stats =
      stats
      |> Map.put(:evictions, max(map_size(previous) - map_size(cache), 0))
      |> Map.put(:entries, map_size(cache))

    {cache, stats}
  end

  @doc """
  Build a deterministic address index for a finalized document cache.

  Fiber IDs and UIDs take precedence over slugs. Shared aliases resolve to the
  candidate with the lexically smallest fiber ID, then UID and cache key.
  Missing aliases are omitted.
  """
  def index(cache) when is_map(cache), do: cache |> index_with_collisions() |> elem(0)

  @doc false
  def index_with_collisions(cache) when is_map(cache) do
    entries =
      Enum.map(cache, fn {key, %{entry: entry}} ->
        {key, Map.get(entry, :fiber, %{})}
      end)

    identity_candidates = candidates_by_alias(entries, ["id", "uid"])

    identity_index =
      Map.new(identity_candidates, fn {address, candidates} ->
        {address, winner(candidates)}
      end)

    slug_candidates = candidates_by_alias(entries, ["slug"])

    collision_signatures =
      slug_candidates
      |> Enum.filter(fn {_slug, candidates} -> length(candidates) > 1 end)
      |> Map.new(fn {slug, candidates} ->
        signature =
          candidates
          |> Enum.sort_by(&candidate_order/1)
          |> Enum.map(fn {key, fiber} ->
            {Map.get(fiber, "id"), Map.get(fiber, "uid"), key}
          end)

        {slug, signature}
      end)

    index =
      Enum.reduce(slug_candidates, identity_index, fn {slug, candidates}, aliases ->
        Map.put_new(aliases, slug, winner(candidates))
      end)

    {index, collision_signatures}
  end

  defp candidates_by_alias(entries, fields) do
    Enum.reduce(entries, %{}, fn {key, fiber}, aliases ->
      Enum.reduce(fields, aliases, fn field, candidates ->
        case Map.get(fiber, field) do
          nil ->
            candidates

          address ->
            Map.update(candidates, address, [{key, fiber}], &[{key, fiber} | &1])
        end
      end)
    end)
  end

  @doc false
  def collision_transition(previous, current) do
    current = MapSet.new(Enum.map(current, fn {slug, signature} -> {slug, signature} end))
    newly_observed = current |> MapSet.difference(previous) |> Enum.sort()
    {current, newly_observed}
  end

  defp winner(candidates), do: candidates |> Enum.min_by(&candidate_order/1) |> elem(1)

  defp candidate_order({key, fiber}) do
    {sort_value(Map.get(fiber, "id")), sort_value(Map.get(fiber, "uid")), sort_value(key)}
  end

  defp sort_value(value) when is_binary(value), do: {0, value}
  defp sort_value(nil), do: {1, ""}
  defp sort_value(value), do: {2, inspect(value)}

  @doc "Cache key for a candidate/fiber: its uid when present, else its id."
  def cache_key(candidate) do
    case Map.get(candidate, "uid") do
      uid when is_binary(uid) and uid != "" -> uid
      _ -> Map.get(candidate, "id", "")
    end
  end

  # Reconcile a reused entry's `:report_path` against the candidate row's native
  # `report_path` field — the only report signal that changes without a
  # `modified_at` bump. Mirrors `FiberDocuments.entry_for/3` (:field): a present
  # non-empty field names the actual sibling companion;
  # absence means it does not (drop any stale `:report_path`). Keyed off the
  # entry's already-computed `:dir`, so it stats nothing.
  defp reconcile_report_path(%{entry: entry} = cached, candidate) do
    path = Map.get(candidate, "report_path")
    reported? = match?(v when is_binary(v) and v != "", path)
    dir = Map.get(entry, :dir)

    cond do
      reported? and is_binary(dir) ->
        %{cached | entry: Map.put(entry, :report_path, Path.join(dir, Path.basename(path)))}

      not reported? and Map.has_key?(entry, :report_path) ->
        %{cached | entry: Map.delete(entry, :report_path)}

      true ->
        cached
    end
  end

  # A cache hit requires matching mtimes, paths, unreadable marks and resolved
  # blocks: a carried unreadable row keeps its old mtime, and the agent record
  # and a standing constitution's `next_due`/`prev_due` move without a write to
  # the fiber.
  defp reusable_entry?(%{modified_at: modified_at, entry: entry}, modified_at, candidate)
       when is_map(entry) and is_map(candidate) do
    get_in(entry, [:fiber, "path"]) == candidate["path"] and
      get_in(entry, [:fiber, "unreadable"]) == candidate["unreadable"] and
      get_in(entry, [:fiber, "shuttle", "resolved"]) ==
        get_in(candidate, ["shuttle", "resolved"])
  end

  defp reusable_entry?(_, _, _), do: false

  # Build one candidate's document entry directly from its Shuttle-list row. No
  # shell-out and no stat: the row already carries the full kanban projection
  # (including the native `report_path` existence signal), so
  # `FiberDocuments.entries_for_fiber/2` shapes the wire entry in-process.
  defp build_entry(candidate, store_map) do
    id = Map.get(candidate, "id")
    store = if is_binary(id), do: Map.get(store_map, id)

    cond do
      not (is_binary(id) and id != "") ->
        {:error, :missing_id}

      not is_binary(store) ->
        {:error, :missing_store}

      true ->
        case FiberDocuments.entries_for_fiber(store, Map.delete(candidate, "body")) do
          [entry | _] -> {:ok, entry}
          [] -> {:error, :invalid_entry}
        end
    end
  end

  # Merge the Task-built cache over the live cache, preferring a live entry whose
  # `modified_at` is strictly newer (a mid-poll `refresh_document` patch that the
  # Task's pre-mutation snapshot could not see). Only keys the Task build carries
  # are kept — a fiber the Task evicted (deleted / uninstalled) is not
  # resurrected from the live cache.
  @doc false
  def merge(live, task_built) when live === task_built, do: live

  def merge(live, task_built) do
    {changed?, merged} =
      Enum.reduce(task_built, {map_size(live) != map_size(task_built), %{}}, fn {key, task_entry},
                                                                               {changed?, acc} ->
        chosen =
          case Map.get(live, key) do
            %{modified_at: live_mt, entry: live_doc} = live_entry when is_binary(live_mt) ->
              live_path = get_in(live_doc, [:fiber, "path"])
              task_path = get_in(task_entry, [:entry, :fiber, "path"])

              cond do
                live_path == task_path ->
                  if modified_after?(live_mt, Map.get(task_entry, :modified_at)),
                    do: live_entry,
                    else: task_entry

                is_binary(live_path) and Shuttle.FS.exists?(live_path) and
                    is_binary(task_path) and not Shuttle.FS.exists?(task_path) ->
                  live_entry

                true ->
                  task_entry
              end

            _ ->
              task_entry
          end

        entry_changed? =
          changed? or
            case Map.fetch(live, key) do
              {:ok, existing} -> existing != chosen
              :error -> true
            end

        {entry_changed?, Map.put(acc, key, chosen)}
      end)

    if changed?, do: merged, else: live
  end

  @doc false
  # Whether the entry `live` was read from a later version than `other`.
  def later?(%{modified_at: live_mt}, %{modified_at: other_mt}) when is_binary(live_mt),
    do: modified_after?(live_mt, other_mt)

  def later?(_live, _other), do: false

  # Strictly-newer comparison of two ISO8601 mtimes. Parses both so mixed offsets
  # compare correctly; if either is unparseable, prefer the live patch on any
  # difference (it is the more recent disk read).
  defp modified_after?(live_mt, task_mt) do
    with {:ok, live_dt, _} <- DateTime.from_iso8601(live_mt),
         true <- is_binary(task_mt),
         {:ok, task_dt, _} <- DateTime.from_iso8601(task_mt) do
      DateTime.compare(live_dt, task_dt) == :gt
    else
      _ -> live_mt != task_mt
    end
  end
end
