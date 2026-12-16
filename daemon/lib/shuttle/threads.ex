defmodule Shuttle.Threads do
  @moduledoc "Constitution containment and owner-local result delivery."

  require Logger

  alias Shuttle.{BoardFamily, Delivery, FiberDocuments, Lifecycle, OriginRouter, Remote}

  @doc """
  Nearest strict ancestor that orchestrates, in the same felt store: one
  carrying a shuttle block and not archived (a tempered or discarded verdict).
  """
  def orchestrator(entry, entries) when is_list(entries), do: orchestrator(entry, index(entries))

  def orchestrator(entry, index) when is_map(index) do
    nearest(Path.dirname(address(entry.fiber)), fn path ->
      Map.get(index, {store_key(entry), path}) || pinned_parent(entry, path, index)
    end)
  end

  @doc """
  The constitution responsible for reviewing a thread's results: the nearest
  strict active, non-archived ancestor in the same store, falling back to the
  nearest non-archived ancestor (dormant review owner) when none is active.
  """
  def review_orchestrator(entry, entries) when is_list(entries),
    do: review_orchestrator(entry, index(entries))

  def review_orchestrator(entry, index) when is_map(index) do
    lookup = fn path ->
      Map.get(index, {store_key(entry), path}) || pinned_parent(entry, path, index)
    end

    nearest_review(Path.dirname(address(entry.fiber)), lookup, nil)
  end

  # A thread may be the only document in its owner's store. Its creation
  # reference supplies lineage until the parent's owner feed is available.
  defp pinned_parent(entry, path, index) do
    case get_in(entry.fiber, ["shuttle", "thread_parent"]) do
      %{"uid" => uid, "slug" => ^path, "host" => _} = ref ->
        Enum.find_value(index, fn {_key, row} ->
          if row.fiber["uid"] == uid, do: row
        end) || unresolved_parent(entry, ref)

      _ ->
        nil
    end
  end

  # The parent a thread's creation reference names, before its owner's
  # document is read.
  defp unresolved_parent(entry, %{"uid" => uid, "slug" => slug, "host" => host} = ref) do
    %{
      felt_store: entry.felt_store,
      unresolved_parent: true,
      fiber: %{
        "uid" => uid,
        "id" => uid,
        "slug" => slug,
        "name" => ref["name"],
        "shuttle" => %{"host" => host}
      }
    }
  end

  defp index(entries), do: Map.new(entries, &{{store_key(&1), address(&1.fiber)}, &1})

  defp capture_parent(entry, index, own_host) do
    case get_in(entry.fiber, ["shuttle", "thread_parent"]) do
      %{"uid" => _, "host" => _, "slug" => _} = ref ->
        unresolved_parent(entry, ref)

      _ ->
        case review_orchestrator(entry, index) do
          nil ->
            nil

          parent ->
            if get_in(parent.fiber, ["shuttle", "host"]) == own_host and
                 active_orchestrator?(parent.fiber),
               do: parent,
               else: Map.put(parent, :unresolved_parent, true)
        end
    end
  end

  defp store_key(entry), do: Map.get(entry, :thread_store, entry.felt_store)

  @doc "Stamp each constitution with its orchestrator's wire id, or null."
  def put_orchestrators(entries), do: stamp(entries, & &1.felt_store)

  @doc """
  Stamp the cross-host board's constitutions with their orchestrators.

  `rows` mixes this host's atom-keyed entries with remote feeds' string-keyed
  rows. Containment is a property of the felt store, whose tree is the same on
  every host while its path is host-local, so rows are indexed by store
  identity: each `{origin, felt_store}` location resolves to the local store
  holding the most of its fibers' uids (`local_stores`, uid => felt_store). A
  location sharing no uid with a local store is a store of its own, and so are
  the `notes_only` rows of any location, whatever uids they carry. The stamp
  replaces any `orchestrator` a remote daemon computed over its own feed.
  """
  def put_board_orchestrators(rows, local_stores) do
    identities =
      rows
      |> Enum.group_by(&location/1, &get_in(field(&1, :fiber), ["uid"]))
      |> Map.new(fn {location, uids} -> {location, identity(location, uids, local_stores)} end)

    stamp(rows, &Map.fetch!(identities, location(&1)))
  end

  defp identity({_origin, _store, true} = notes_only, _uids, _local_stores), do: notes_only

  defp identity(location, uids, local_stores) do
    uids
    |> Enum.flat_map(&List.wrap(Map.get(local_stores, &1)))
    |> Enum.frequencies()
    |> Enum.max_by(fn {_store, count} -> count end, fn -> {location, 0} end)
    |> elem(0)
  end

  defp location(row),
    do: {field(row, :origin), field(row, :felt_store), field(row, :notes_only) == true}

  defp stamp(rows, store_of) do
    index = Map.new(rows, &{{store_of.(&1), address(field(&1, :fiber))}, &1})

    Enum.map(rows, fn row ->
      fiber = field(row, :fiber)

      if is_map(fiber["shuttle"]) do
        store = store_of.(row)
        parent = nearest(Path.dirname(address(fiber)), &Map.get(index, {store, &1}))
        put_field(row, :orchestrator, if(parent, do: field(parent, :fiber)["id"]))
      else
        row
      end
    end)
  end

  # Local entries are atom-keyed; rows decoded from a remote feed are string-keyed.
  defp field(row, key), do: Map.get(row, key, Map.get(row, Atom.to_string(key)))

  defp put_field(row, key, value) when is_map_key(row, key), do: Map.put(row, key, value)
  defp put_field(%{fiber: _} = row, key, value), do: Map.put(row, key, value)
  defp put_field(row, key, value), do: Map.put(row, Atom.to_string(key), value)

  defp nearest(".", _lookup), do: nil
  defp nearest("/", _lookup), do: nil

  defp nearest(path, lookup) do
    entry = lookup.(path)

    if entry && orchestrates?(field(entry, :fiber)),
      do: entry,
      else: nearest(Path.dirname(path), lookup)
  end

  defp nearest_review(".", _lookup, fallback), do: fallback
  defp nearest_review("/", _lookup, fallback), do: fallback

  defp nearest_review(path, lookup, fallback) do
    entry = lookup.(path)

    cond do
      entry && active_orchestrator?(field(entry, :fiber)) ->
        entry

      entry && orchestrates?(field(entry, :fiber)) ->
        nearest_review(Path.dirname(path), lookup, fallback || entry)

      true ->
        nearest_review(Path.dirname(path), lookup, fallback)
    end
  end

  # An archived constitution's work is over: its threads report past it.
  defp orchestrates?(fiber),
    do:
      is_map(fiber["shuttle"]) and
        not (fiber["status"] == "closed" and is_boolean(fiber["tempered"]))

  # A constitution able to act on thread results now: active (including active
  # standing schedules between ticks and active seats), not archived.
  defp active_orchestrator?(fiber),
    do: orchestrates?(fiber) and fiber["status"] == "active"

  def address(fiber), do: fiber["slug"] || fiber["id"]

  @doc """
  Reconcile thread rows with cached owner feeds without doing network I/O. A row
  its owner marks `notes_only` is no thread of anything here.
  """
  def reconcile_owner_feeds(entries, own_host_id, local_store_by_uid, feeds)
      when is_list(entries) and is_map(local_store_by_uid) and is_map(feeds) do
    {local_entries, remote_mirrors} =
      Enum.split_with(entries, fn entry ->
        host = get_in(entry.fiber, ["shuttle", "host"])
        host in [nil, "", own_host_id]
      end)

    mirrored_by_host = Enum.group_by(remote_mirrors, &get_in(&1.fiber, ["shuttle", "host"]))

    hosts = Map.keys(mirrored_by_host) ++ Map.keys(feeds)

    owner_entries =
      hosts
      |> Enum.uniq()
      |> Enum.flat_map(fn host ->
        case Map.get(feeds, host) do
          feed when is_map(feed) ->
            case owner_feed_state(feed) do
              :fresh ->
                feed.fibers
                |> remote_entries(entries, local_store_by_uid, host)
                |> Enum.map(
                  &Map.merge(&1, %{stale: false, host_unreachable: false, owner_feed: true})
                )

              {:incomplete, cache_state} ->
                owner_rows =
                  feed.fibers
                  |> remote_entries(entries, local_store_by_uid, host)
                  |> Enum.map(&unknown_owner_row(&1, cache_state))

                owner_ids = MapSet.new(owner_rows, &entry_identity/1)

                missing_mirrors =
                  (mirrored_by_host[host] || [])
                  |> Enum.reject(&MapSet.member?(owner_ids, entry_identity(&1)))
                  |> Enum.map(&unknown_owner_row(&1, cache_state))

                owner_rows ++ missing_mirrors

              :unavailable ->
                stale_mirrors(mirrored_by_host, host)
            end

          _unavailable ->
            stale_mirrors(mirrored_by_host, host)
        end
      end)

    local_entries ++ owner_entries
  end

  defp owner_feed_state(feed) do
    cache = Map.get(feed, :cache, Map.get(feed, "cache")) || %{}
    cache_state = Map.get(cache, :state, Map.get(cache, "state"))
    last_error = Map.get(feed, :last_error, Map.get(feed, "last_error"))
    stale? = Map.get(feed, :stale, Map.get(feed, "stale", true))

    case cache_state do
      state
      when state in ["cold", "partial"] and (stale? == false or is_nil(last_error)) ->
        {:incomplete, state}

      state when state in [nil, "fresh"] and stale? == false ->
        :fresh

      _ ->
        :unavailable
    end
  end

  defp unknown_owner_row(entry, cache_state) do
    Map.merge(entry, %{
      stale: true,
      host_unreachable: false,
      unknown_owner_state: true,
      owner_cache_state: cache_state
    })
  end

  defp entry_identity(entry), do: entry.fiber["uid"] || address(entry.fiber)

  defp stale_mirrors(mirrored_by_host, host) do
    Enum.map(mirrored_by_host[host] || [], &Map.merge(&1, %{stale: true, host_unreachable: true}))
  end

  defp remote_entries(rows, local_entries, local_store_by_uid, host) when is_list(rows) do
    Enum.flat_map(rows, fn row ->
      fiber = field(row, :fiber)

      if is_map(fiber) and get_in(fiber, ["shuttle", "host"]) == host and
           field(row, :notes_only) != true do
        owner_store = field(row, :felt_store)
        store = local_store_for(fiber, owner_store, local_entries, local_store_by_uid)
        local? = is_binary(store)

        [
          Map.merge(
            %{
              fiber: fiber,
              felt_store: if(local?, do: store, else: owner_store),
              path: field(row, :path),
              pending_results: field(row, :pending_results) || 0,
              dispatch_error: field(row, :dispatch_error),
              runtime: field(row, :runtime)
            },
            if(local?, do: %{}, else: %{thread_store: remote_store_key(host, owner_store)})
          )
        ]
      else
        []
      end
    end)
  end

  defp remote_store_key(host, owner_store), do: {:remote_owner, host, owner_store}

  defp local_store_for(fiber, owner_store, local_entries, local_store_by_uid) do
    case Map.get(local_store_by_uid, fiber["uid"]) do
      store when is_binary(store) -> store
      _ -> store_from_ancestor(fiber, owner_store, local_entries)
    end
  end

  defp store_from_ancestor(fiber, owner_store, local_entries) do
    local_entries
    |> Enum.filter(fn entry ->
      entry.felt_store == owner_store and ancestor?(address(entry.fiber), address(fiber))
    end)
    |> Enum.max_by(&path_depth(address(&1.fiber)), fn -> nil end)
    |> case do
      nil ->
        local_entries
        |> Enum.filter(&ancestor?(address(&1.fiber), address(fiber)))
        |> Enum.group_by(& &1.felt_store)
        |> choose_nearest_store()
        |> case do
          nil ->
            local_entries
            |> Enum.filter(&ancestor?(address(fiber), address(&1.fiber)))
            |> Enum.group_by(& &1.felt_store)
            |> choose_nearest_store()

          store ->
            store
        end

      entry ->
        entry.felt_store
    end
  end

  defp choose_nearest_store(by_store) do
    candidates =
      Enum.flat_map(by_store, fn {store, rows} ->
        depth = rows |> Enum.map(&path_depth(address(&1.fiber))) |> Enum.max(fn -> 0 end)
        [{store, depth}]
      end)

    case Enum.max_by(candidates, &elem(&1, 1), fn -> nil end) do
      {store, depth} when depth > 0 ->
        if Enum.count(candidates, &(elem(&1, 1) == depth)) == 1, do: store

      _ ->
        nil
    end
  end

  defp ancestor?(ancestor, child) when is_binary(ancestor) and is_binary(child) do
    String.starts_with?(child, ancestor <> "/")
  end

  defp ancestor?(_, _), do: false
  defp path_depth(path) when is_binary(path), do: length(String.split(path, "/", trim: true))
  defp path_depth(_), do: 0

  @doc "The current containment relation in fresh, resumed and standing dispatch prompts."
  def prompt(fiber_id, opts) do
    parent =
      nearest_review(
        Path.dirname(fiber_id),
        fn path ->
          with {:ok, output} <-
                 Shuttle.CLI.run_in_store(
                   opts[:felt_store],
                   ["show", path, "--json", "--exact"],
                   Keyword.merge([stderr_to_stdout: false], Keyword.take(opts, [:runner]))
                 ),
               {:ok, %{"shuttle" => block} = fiber} when is_map(block) <- Jason.decode(output) do
            %{fiber: fiber}
          else
            _ -> nil
          end
        end,
        nil
      )

    parent =
      case opts[:threads] do
        {entries, _, _} ->
          case Enum.find(
                 entries,
                 &(address(&1.fiber) == fiber_id and &1.felt_store == opts[:felt_store])
               ) do
            nil ->
              parent

            child ->
              case get_in(child.fiber, ["shuttle", "thread_parent"]) do
                %{"uid" => uid, "host" => host} ->
                  lineage_parent(uid, host, entries, opts[:felt_store]) ||
                    review_orchestrator(child, entries) || parent

                _ ->
                  review_orchestrator(child, entries) || parent
              end
          end

        _ ->
          with {:ok, output} <-
                 Shuttle.CLI.run_in_store(
                   opts[:felt_store],
                   ["show", fiber_id, "--json"],
                   Keyword.take(opts, [:runner])
                 ),
               {:ok, fiber} <- FiberDocuments.decode(output),
               %{"uid" => uid, "host" => host} <-
                 get_in(fiber, ["shuttle", "thread_parent"]) do
            lineage_parent(uid, host, [], opts[:felt_store]) || parent
          else
            _ -> parent
          end
      end

    lineage =
      case parent do
        %{fiber: fiber} ->
          "You are a thread of #{address(fiber)} (#{fiber["name"]}). " <>
            "Your outcome is delivered to that orchestrator when you close or ask; write it for that reader."

        nil ->
          ""
      end

    case opts[:threads] do
      {entries, live, reachable} ->
        [lineage, roster(fiber_id, opts[:felt_store], entries, live, reachable)]

      _ ->
        [lineage]
    end
    |> Enum.reject(&(&1 == ""))
    |> Enum.join("\n\n")
  end

  defp lineage_parent(uid, host, entries, felt_store) do
    case authoritative_orchestrator(uid, host, entries, [felt_store]) do
      {:ok, resolved} -> resolved
      _ -> nil
    end
  end

  @roster_cap 40
  @state_order [
    "Blocked",
    "Unknown",
    "Waiting",
    "To review",
    "For the human",
    "Working",
    "Armed",
    "Draft",
    "Resting"
  ]

  @doc """
  The `## Threads` block for an orchestrator's launch prompt: counts for its
  descendant threads at every depth in board order, then the Blocked, Waiting
  and To review inbox. Threads For the human are counted but not listed: they
  wait on the human. `live` and `reachable` are as `tree/5` takes them.
  """
  def roster(fiber_id, felt_store, entries, live, reachable \\ nil) do
    case tree(fiber_id, felt_store, entries, live, reachable) |> flatten_tree() do
      [] ->
        ""

      threads ->
        {archived, rows} = Enum.split_with(threads, &(&1["state"] == "Archived"))

        groups = Enum.group_by(rows, & &1["state"])

        count_items =
          Enum.flat_map(@state_order, fn state ->
            case Map.get(groups, state, []) do
              [] -> []
              members -> [{state, length(members)}]
            end
          end)

        count_items =
          count_items ++ if(archived == [], do: [], else: [{"Archived", length(archived)}])

        counts = Enum.map(count_items, &count_label(&1, groups))

        summary =
          "## Threads — " <>
            Enum.join(counts, " · ") <>
            " — `shuttle threads #{fiber_id}`"

        {inbox, {_remaining, omitted}} =
          Enum.map_reduce(["Blocked", "Waiting", "To review"], {@roster_cap, 0}, fn state,
                                                                                    {remaining,
                                                                                     omitted_total} ->
            members =
              rows
              |> Enum.filter(&(&1["state"] == state))
              |> Enum.sort_by(& &1["id"])

            if members == [] do
              {[], {remaining, omitted_total}}
            else
              shown = Enum.take(members, remaining)

              lines =
                Enum.map(shown, fn row ->
                  detail =
                    case state do
                      "Blocked" -> single_line(row["dispatch_error"] || "worker blocked")
                      "Waiting" -> single_line(row["ask"] || "(no question)")
                      _ -> first_sentence(row["outcome"])
                    end

                  "- #{relative_id(fiber_id, row["id"])} — #{truncate(detail, 160)}" <>
                    child_count(row)
                end)

              omitted = length(members) - length(shown)

              {["### #{state} (#{length(members)})" | lines],
               {max(remaining - length(shown), 0), omitted_total + omitted}}
            end
          end)

        inbox = List.flatten(inbox)
        inbox = inbox ++ if(omitted > 0, do: ["… and #{omitted} more"], else: [])

        Enum.join([summary | inbox], "\n")
    end
  end

  defp flatten_tree(nodes) do
    Enum.flat_map(nodes, fn node ->
      [node | flatten_tree(node["threads"] || [])]
    end)
  end

  defp relative_id(parent, id), do: String.replace_prefix(id, parent <> "/", "")

  defp count_label({"Armed", count}, groups) do
    unreachable = Enum.count(Map.get(groups, "Armed", []), & &1["host_unreachable"])
    suffix = if unreachable > 0, do: " (#{unreachable} on an unreachable host)", else: ""
    "#{count} armed#{suffix}"
  end

  defp count_label({"Draft", 1}, _groups), do: "1 draft"
  defp count_label({"Draft", count}, _groups), do: "#{count} drafts"
  defp count_label({"To review", count}, _groups), do: "#{count} to review"

  defp count_label({"Unknown", count}, groups) do
    cache_states =
      groups
      |> Map.get("Unknown", [])
      |> Enum.map(& &1["owner_cache_state"])
      |> Enum.reject(&is_nil/1)
      |> Enum.uniq()
      |> Enum.join(", ")

    suffix = if cache_states == "", do: "", else: " (owner cache #{cache_states})"
    "#{count} unknown#{suffix}"
  end

  defp count_label({"Archived", count}, _groups), do: "#{count} archived"
  defp count_label({state, count}, _groups), do: "#{count} #{String.downcase(state)}"

  defp child_count(row) do
    n = unfinished(row["threads"])
    if n > 0, do: " (#{n} #{if(n == 1, do: "thread", else: "threads")})", else: ""
  end

  defp truncate(text, limit) when is_binary(text) do
    if String.length(text) > limit, do: String.slice(text, 0, limit - 1) <> "…", else: text
  end

  defp truncate(_, _), do: "(no outcome yet)"

  defp single_line(text), do: text |> String.replace(~r/\s+/, " ") |> String.trim()

  # The thread badge's count: unfinished threads anywhere below.
  defp unfinished(threads),
    do:
      Enum.sum(
        for t <- threads,
            do: if(t["state"] == "Archived", do: 0, else: 1) + unfinished(t["threads"])
      )

  @doc """
  An orchestrator's threads to every depth, in containment order: one map per
  thread with its `id`, `uid`, `name`, `host`, board `column`, roster `state`,
  `host_unreachable`, full `outcome`, what it rests until (`blocked_on` as
  stored and the `until` name it reads as, both nil when it waits for nothing),
  `pending_results` (`waiting/2`) and its own `threads`. `entries` are the
  reconciled local and owner-feed constitutions; `live` holds the running workers' runtime keys
  (uid, else id) across the fleet; `reachable` is the set of hosts whose
  workers `live` covers (`with_fleet/4`), or nil when the fleet is unknown. An
  Armed thread on a host outside `reachable` is `host_unreachable`.
  """
  def tree(fiber_id, felt_store, entries, live, reachable \\ nil) do
    index = index(entries)
    store = tree_store(fiber_id, felt_store, entries)

    children =
      entries
      |> Enum.filter(&is_map(&1.fiber["shuttle"]))
      |> Enum.group_by(fn entry ->
        case orchestrator(entry, index) do
          nil -> nil
          parent -> {store_key(parent), address(parent.fiber)}
        end
      end)

    grow(children, {store, fiber_id}, {live, reachable, by_uid(entries)})
  end

  defp tree_store(fiber_id, felt_store, entries) do
    case Enum.find(entries, &(address(&1.fiber) == fiber_id and &1.felt_store == felt_store)) do
      nil -> felt_store
      root -> store_key(root)
    end
  end

  defp grow(children, key, {live, reachable, by_uid} = seen) do
    now_ms = System.system_time(:millisecond)

    children
    |> Map.get(key, [])
    |> Enum.sort_by(&address(&1.fiber))
    |> Enum.map(fn %{fiber: fiber} = entry ->
      live? = live?(fiber, live)
      host = get_in(fiber, ["shuttle", "host"])
      runtime = Map.get(entry, :runtime)

      error =
        Map.get(entry, :dispatch_error) ||
          (runtime && (field(runtime, :launch_error) || field(runtime, :identity_error)))

      {column, state} =
        if Map.get(entry, :unknown_owner_state) do
          {"unknown", "Unknown"}
        else
          column = Lifecycle.column(fiber, live?)
          turn = Lifecycle.turn(fiber, live?, runtime, error, now_ms)
          {column, thread_state(fiber, column, turn, live?)}
        end

      blocked = blocked_on(fiber)

      %{
        "id" => address(fiber),
        "uid" => fiber["uid"],
        "name" => fiber["name"],
        "host" => host,
        "column" => column,
        "state" => state,
        "stale" => Map.get(entry, :stale, false),
        "owner_cache_state" => Map.get(entry, :owner_cache_state),
        "host_unreachable" =>
          case Map.fetch(entry, :host_unreachable) do
            {:ok, unavailable?} ->
              unavailable?

            :error ->
              state == "Armed" and is_binary(host) and reachable != nil and
                not MapSet.member?(reachable, host)
          end,
        "outcome" => fiber["outcome"],
        "ask" => get_in(fiber, ["shuttle", "ask", "text"]),
        "dispatch_error" => error,
        "blocked_on" => blocked,
        "until" => blocked && blocker_name(blocked, entry.felt_store, by_uid),
        "pending_results" => waiting(entry, live?),
        "threads" => grow(children, {store_key(entry), address(fiber)}, seen)
      }
    end)
  end

  # The captured host is the authority entry point. It may forward to the
  # current owner, but local mirrors never choose an identity or placement.
  defp resolve_recipient(uid, captured_host, stores, entries) do
    host = owner_feed_host(uid, entries) || captured_host || Shuttle.Poller.own_host_id()
    fetch_authoritative(uid, host, stores, [])
  end

  defp owner_feed_host(uid, entries) do
    Enum.find_value(entries, fn entry ->
      if entry.fiber["uid"] == uid and Map.get(entry, :owner_feed) == true and
           Map.get(entry, :stale) != true and Map.get(entry, :unknown_owner_state) != true do
        get_in(entry.fiber, ["shuttle", "host"])
      end
    end)
  end

  defp fetch_authoritative(uid, host, stores, visited) do
    cond do
      not is_binary(host) or host == "" or host in visited ->
        {:error, :parent_unavailable}

      host == Shuttle.Poller.own_host_id() ->
        case FiberDocuments.get_shuttle(uid, felt_stores: stores) do
          {:ok, %{fibers: [%{notes_only: true}]}} ->
            {:error, :parent_missing}

          {:ok, %{fibers: [%{fiber: %{"uid" => ^uid} = fiber} = entry]}} ->
            current = get_in(fiber, ["shuttle", "host"])

            if current == host,
              do: physical(entry, stores),
              else: fetch_authoritative(uid, current, stores, [host | visited])

          {:ok, %{fibers: []}} ->
            {:error, :parent_missing}

          {:ok, _} ->
            {:error, :ambiguous_parent}

          error ->
            error
        end

      true ->
        remote_recipient(uid, host, stores, visited)
    end
  end

  defp remote_recipient(uid, host, stores, visited) do
    with true <- is_binary(host) and host != "" and host not in visited,
         {:remote, remote} <- OriginRouter.route_host(host),
         {:forwarded, 200, _, body} <-
           OriginRouter.forward_get(remote, "/api/v1/fibers/" <> URI.encode(uid), %{
             "routed" => "1"
           }),
         {:ok, %{"fibers" => [%{"fiber" => %{"uid" => ^uid} = fiber} = row]}} <-
           Jason.decode(body) do
      entry = %{fiber: fiber, felt_store: row["felt_store"], path: row["path"]}
      current = get_in(fiber, ["shuttle", "host"])

      cond do
        row["notes_only"] == true -> {:error, :parent_missing}
        current == host -> {:ok, entry}
        true -> fetch_authoritative(uid, current, stores, [host | visited])
      end
    else
      error -> {:error, {:parent_unavailable, error}}
    end
  end

  # A local document read through a symlinked view of its subtree in another
  # store belongs to the store that physically holds it: the one Discovery
  # inventories it under, and whose key its inbox and worker use.
  defp physical(entry, stores) do
    case Shuttle.FeltStores.owning_store(stores, entry.fiber["path"]) do
      nil -> {:error, :parent_unowned}
      store -> {:ok, %{entry | felt_store: store}}
    end
  end

  # The orchestrator answering for `uid`, read from its owner (the owner feed's
  # host before `host`): the nearest active, non-archived ancestor, falling back
  # to the nearest non-archived ancestor when none is active.
  defp authoritative_orchestrator(uid, host, entries, stores) do
    with {:ok, anchor} <-
           fetch_authoritative(uid, owner_feed_host(uid, entries) || host, stores, []) do
      resolve_orchestrator(anchor, entries, stores, MapSet.new(), nil)
    end
  end

  defp resolve_orchestrator(entry, entries, stores, seen, fallback) do
    uid = entry.fiber["uid"]

    cond do
      not is_binary(uid) or MapSet.member?(seen, uid) ->
        if fallback, do: {:ok, fallback}, else: {:error, :parent_cycle}

      active_orchestrator?(entry.fiber) ->
        {:ok, entry}

      true ->
        fallback = if orchestrates?(entry.fiber), do: fallback || entry, else: fallback
        ref = get_in(entry.fiber, ["shuttle", "thread_parent"])
        seen = MapSet.put(seen, uid)

        up =
          case ref do
            %{"uid" => parent_uid, "host" => host} ->
              with {:ok, parent} <-
                     fetch_authoritative(
                       parent_uid,
                       owner_feed_host(parent_uid, entries) || host,
                       stores,
                       []
                     ),
                   do: resolve_orchestrator(parent, entries, stores, seen, fallback)

            _ ->
              resolve_path_ancestor(entry, entries, stores, seen, fallback)
          end

        case up do
          {:ok, resolved} -> {:ok, resolved}
          {:error, :parent_missing} when not is_nil(fallback) -> {:ok, fallback}
          error -> error
        end
    end
  end

  # A thread without `thread_parent` answers to the nearest active Shuttle-managed
  # fiber above it on its path in its own store, else the nearest non-archived
  # ancestor.
  defp resolve_path_ancestor(entry, entries, stores, seen, fallback) do
    host = get_in(entry.fiber, ["shuttle", "host"])

    entry.fiber
    |> address()
    |> Path.dirname()
    |> Stream.iterate(&Path.dirname/1)
    |> Enum.reduce_while({:error, :parent_missing}, fn
      path, _acc when path in [".", "/"] ->
        {:halt, {:error, :parent_missing}}

      path, _acc ->
        case fetch_address(host, entry.felt_store, path, stores) do
          {:ok, %{fiber: %{"shuttle" => shuttle}} = ancestor} when is_map(shuttle) ->
            case resolve_orchestrator(ancestor, entries, stores, seen, fallback) do
              {:ok, resolved} -> {:halt, {:ok, resolved}}
              {:error, :parent_missing} -> {:cont, {:error, :parent_missing}}
              error -> {:halt, error}
            end

          {:ok, _non_shuttle} ->
            {:cont, {:error, :parent_missing}}

          {:error, :parent_missing} ->
            {:cont, {:error, :parent_missing}}

          error ->
            {:halt, error}
        end
    end)
  end

  # The fiber at `address` on `host`, in `felt_store` when that is this one. A
  # read by address also answers a bare name from anywhere in the store and its
  # mounts, so the answer counts only at the address asked for.
  defp fetch_address(host, felt_store, address, stores) do
    if host == Shuttle.Poller.own_host_id() do
      with {:ok, %{fibers: [entry]}} <-
             FiberDocuments.get_shuttle(address, felt_stores: [felt_store]),
           ^address <- address(entry.fiber),
           {:ok, %{felt_store: ^felt_store}} = found <- physical(entry, stores) do
        found
      else
        _ -> {:error, :parent_missing}
      end
    else
      case OriginRouter.route_host(host) do
        {:remote, remote} ->
          case OriginRouter.forward_get(remote, "/api/v1/fibers/" <> URI.encode(address), %{
                 "routed" => "1"
               }) do
            {:forwarded, 200, _, body} ->
              case Jason.decode(body) do
                {:ok, %{"fibers" => [%{"fiber" => %{"uid" => uid} = fiber} = row]}} ->
                  entry = %{fiber: fiber, felt_store: row["felt_store"], path: row["path"]}
                  current = get_in(fiber, ["shuttle", "host"])

                  cond do
                    address(fiber) != address or row["notes_only"] == true ->
                      {:error, :parent_missing}

                    current == host ->
                      {:ok, entry}

                    true ->
                      fetch_authoritative(uid, current, stores, [host])
                  end

                {:ok, %{"fibers" => []}} ->
                  {:error, :parent_missing}

                other ->
                  {:error, {:parent_unavailable, other}}
              end

            {:forwarded, 404, _, _} ->
              {:error, :parent_missing}

            other ->
              {:error, {:parent_unavailable, other}}
          end

        other ->
          {:error, {:parent_unavailable, other}}
      end
    end
  end

  # The recipient's authoritative document: past an archived parent for an
  # unresolved one, never guessed from a slug; a resolved uid must still
  # name it.
  defp resolve_parent(%{"parent_unresolved" => true} = record, entries, stores) do
    authoritative_orchestrator(
      record["anchor_uid"] || record["parent_uid"],
      record["parent_host"] || Shuttle.Poller.own_host_id(),
      entries,
      stores
    )
  end

  defp resolve_parent(record, entries, stores) do
    uid = record["parent_uid"]

    with uid when is_binary(uid) <- uid,
         {:ok, parent} <- resolve_recipient(uid, record["parent_host"], stores, entries),
         ^uid <- parent.fiber["uid"] do
      {:ok, parent}
    else
      error -> {:error, error}
    end
  end

  @doc """
  What waits for a constitution's next worker: the `pending_results` count the
  poller stamps on its cached entry (`pending_results/2`), or 0 while a worker
  is live, whose mailbox drains at its next hook.
  """
  def waiting(entry, live?), do: if(live?, do: 0, else: Map.get(entry, :pending_results, 0))

  @doc "What a constitution rests until (`shuttle.blocked_on`), or nil."
  def blocked_on(fiber) do
    case get_in(fiber, ["shuttle", "blocked_on"]) do
      value when is_binary(value) and value != "" -> value
      _ -> nil
    end
  end

  @doc """
  The fiber a `blocked_on` value names, or nil when it is free text or names
  nothing this host can read. The poller's cached constitutions answer first;
  any other fiber is read from `felt_store` by its uid through the address
  the daemon last read it at, so a repeat costs one direct `felt show`.
  """
  def blocker(value, felt_store, by_uid) do
    cond do
      not fiber_ref?(value) ->
        nil

      fiber = Map.get(by_uid, String.upcase(value)) || Map.get(by_uid, value) ->
        fiber

      true ->
        case FiberDocuments.get(value, felt_stores: [felt_store]) do
          {:ok, %{fibers: [%{fiber: fiber} | _]}} -> fiber
          _ -> nil
        end
    end
  end

  # A stored uid, or the id of a fiber felt gave none; anything else is text.
  defp fiber_ref?(value),
    do:
      Shuttle.ULID.valid?(String.upcase(value)) or
        (String.contains?(value, "/") and not Regex.match?(~r/\s/u, value))

  defp blocker_name(value, felt_store, by_uid) do
    case blocker(value, felt_store, by_uid) do
      %{} = fiber -> fiber["name"] || address(fiber)
      nil -> value
    end
  end

  defp by_uid(entries) do
    Enum.reduce(entries, %{}, fn %{fiber: fiber}, acc ->
      acc
      |> then(&if(is_binary(fiber["uid"]), do: Map.put(&1, fiber["uid"], fiber), else: &1))
      |> Map.put(address(fiber), fiber)
    end)
  end

  defp live?(fiber, live),
    do: MapSet.member?(live, fiber["uid"] || fiber["id"]) or MapSet.member?(live, address(fiber))

  @doc """
  Widen this host's liveness to the fleet's: `{live, reachable}`, where `live`
  adds the running workers of every remote polled within its staleness window
  and `reachable` is this host with those remotes. `fleet` is the remote
  registry's last report (`%{name => %{remote, last_polled_at, running}}`).
  An empty report means only this host is reachable; remote-armed threads
  are marked host-unreachable until their hosts have a fresh poll.
  Before the first report, `fleet` and `reachable` are nil and host
  reachability is unknown, so threads are not marked host-unreachable.
  """
  def with_fleet(live, own_host, fleet, now \\ DateTime.utc_now())

  def with_fleet(live, _own_host, nil, _now), do: {live, nil}

  def with_fleet(live, own_host, fleet, now) do
    fresh =
      for {name, %{remote: remote, last_polled_at: at, running: running}} <- fleet,
          not Remote.stale?(remote, at, now),
          do: {name, running}

    {Enum.reduce(fresh, live, fn {_name, running}, acc -> MapSet.union(acc, running) end),
     MapSet.new([own_host | Enum.map(fresh, &elem(&1, 0))])}
  end

  @doc """
  A thread's roster state, from its column (`Shuttle.Lifecycle.column/3`) and
  turn (`Shuttle.Lifecycle.turn/5`): a verdict Archived, a closed thread the
  orchestrator reviews To review, a closed run that awaits the human (marked
  for review) For the human, a draft Draft, an active constitution whose turn
  is blocked Blocked, In flight split into Waiting (the human's move), Working
  (a live worker) and Armed (no worker running), and a rest or a seat Resting.
  The board's rails (`ui/src/board/threads.ts` `threadState`) read the same
  column and turn: they draw To review as With orchestrator and For the human
  as To review, and file Armed as Working and Blocked as Waiting.
  """
  def thread_state(fiber, column, turn, live?) do
    cond do
      column in ["tempered", "discarded"] -> "Archived"
      column == "orchestrator_review" -> "To review"
      column == "awaiting_review" -> "For the human"
      column == "drafts" -> "Draft"
      turn == "blocked" and fiber["status"] == "active" -> "Blocked"
      column != "in_flight" -> "Resting"
      Lifecycle.yours?(turn) -> "Waiting"
      live? -> "Working"
      true -> "Armed"
    end
  end

  defp first_sentence(text) when is_binary(text) and text != "" do
    sentence = text |> String.split(~r/(?<=[.!?])\s|\n/, parts: 2) |> hd() |> String.trim()
    if String.length(sentence) > 160, do: String.slice(sentence, 0, 159) <> "…", else: sentence
  end

  defp first_sentence(_), do: "(no outcome yet)"

  @doc """
  Reconcile durable lifecycle signals: capture this poll's publications, route
  what the routing inbox holds, let every owned inbox's worker take what waits
  for it, and escalate unread thread closes for idle active orchestrators. A
  worker stopped at a prompt with no active orchestrator is posted to the human.
  Only a child's owner publishes its results. Answers the routing records still
  waiting, for `pending_results/3`.
  """
  def deliver_results(entries, own_host) do
    capture_results(entries, own_host)
    waiting = route_results(entries)

    # A parent can receive remote results while dormant: its live worker takes
    # them on this poll, and a dormant one is started for a waking result when
    # it may be, even when no child changes during this poll.
    entries
    |> Enum.filter(&(get_in(&1.fiber, ["shuttle", "host"]) == own_host))
    |> Delivery.flush_owned()

    escalate_unread_closes(entries, own_host)
    post_stops(entries, own_host)

    waiting
  end

  @default_unread_close_escalate_ms 3 * 60 * 60 * 1_000

  @doc """
  How long a closed thread awaiting review may go unread by its orchestrator
  before Shuttle starts a fresh session for the orchestrator (ms):
  `SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC` when that is a finite, nonnegative number
  of seconds, else three hours.
  """
  def unread_close_escalation_ms do
    case Shuttle.Env.get("SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC") do
      value when is_binary(value) ->
        case Float.parse(value) do
          {seconds, ""} when seconds >= 0.0 ->
            trunc(seconds * 1_000)

          _ ->
            @default_unread_close_escalate_ms
        end

      _ ->
        @default_unread_close_escalate_ms
    end
  end

  @doc """
  Escalate closed threads awaiting their orchestrator's review whose `closed_at`
  is older than `unread_close_escalation_ms/0` and newer than the orchestrator's
  last turn or dispatch. Each qualifying orchestrator owned by `own_host` —
  active, passing `Delivery.inbox_gate/2`, and neither mid-turn nor active
  inside the window — gets at most one fresh session covering every unread close
  then awaiting review. Because the launch stamps a fresh `dispatched_at` after
  every closed thread it covers, the same close never escalates twice, while a
  refused launch retries automatically once the gate opens. At most one
  orchestrator launches per poll (oldest due close first).
  """
  def escalate_unread_closes(entries, own_host, now \\ DateTime.utc_now()) do
    server = Shuttle.Env.server(Shuttle.Poller)

    if is_pid(GenServer.whereis(server)) do
      index = index(entries)
      now_ms = DateTime.to_unix(now, :millisecond)
      cutoff_ms = now_ms - unread_close_escalation_ms()

      entries
      |> Enum.flat_map(&review_candidate/1)
      |> Enum.reduce(%{}, fn {child, closed_ms}, acc ->
        case review_orchestrator(child, index) do
          %{fiber: fiber} = parent ->
            if get_in(fiber, ["shuttle", "host"]) == own_host and
                 Delivery.inbox_gate(fiber, own_host) == :ok do
              key = Delivery.context_key(parent)

              Map.update(acc, key, {parent, [{child, closed_ms}]}, fn {p, list} ->
                {p, [{child, closed_ms} | list]}
              end)
            else
              acc
            end

          nil ->
            acc
        end
      end)
      |> Map.values()
      |> Enum.flat_map(&prepare_orchestrator_escalation(server, &1, now_ms, cutoff_ms))
      |> Enum.sort_by(fn {oldest_due, parent, _children, _unread, _max_due, _prev} ->
        {oldest_due, address(parent.fiber)}
      end)
      |> Enum.reduce_while(:ok, fn {_oldest_due, parent, children, unread, max_due_ms, previous},
                                   :ok ->
        case launch_unread_close_escalation(
               server,
               parent,
               children,
               unread,
               max_due_ms,
               previous
             ) do
          :halt -> {:halt, :ok}
          :cont -> {:cont, :ok}
        end
      end)
    end

    :ok
  end

  defp review_candidate(entry) do
    fiber = entry.fiber

    with true <- Map.get(entry, :unknown_owner_state) != true,
         true <- Map.get(entry, :stale) != true,
         true <- get_in(fiber, ["shuttle", "kind"]) != "standing",
         true <- Lifecycle.column(fiber, false) == "orchestrator_review",
         closed_ms when is_integer(closed_ms) <- Shuttle.Poller.iso_to_unix_ms(fiber["closed_at"]) do
      [{entry, closed_ms}]
    else
      _ -> []
    end
  end

  defp prepare_orchestrator_escalation(server, {parent, children}, now_ms, cutoff_ms) do
    if Enum.any?(children, fn {_child, closed_ms} -> closed_ms <= cutoff_ms end) do
      case Shuttle.Poller.orchestrator_idle_at(server, parent.fiber, now_ms) do
        {:idle, last_ms, previous} when last_ms <= cutoff_ms ->
          unread =
            children
            |> Enum.filter(fn {_child, closed_ms} -> closed_ms > last_ms end)
            |> Enum.sort_by(&address(elem(&1, 0).fiber))

          due = Enum.filter(unread, fn {_child, closed_ms} -> closed_ms <= cutoff_ms end)

          if due == [] do
            []
          else
            due_stamps = Enum.map(due, &elem(&1, 1))
            [{Enum.min(due_stamps), parent, children, unread, Enum.max(due_stamps), previous}]
          end

        _ ->
          []
      end
    else
      []
    end
  end

  defp launch_unread_close_escalation(server, parent, children, unread, max_due_ms, previous) do
    parent_id = parent.fiber["uid"] || address(parent.fiber)
    prompt = unread_close_prompt(parent, unread, children, previous)

    case Shuttle.Poller.dispatch_fiber(server, parent_id,
           inbox: true,
           inbox_replace: true,
           ad_hoc: true,
           resume_mode: "fresh",
           idle_before_ms: max_due_ms - 1,
           user_message: prompt,
           user_message_from: "shuttle"
         ) do
      {:ok, _} -> :halt
      {:error, :poller_busy} -> :halt
      _ -> :cont
    end
  end

  defp unread_close_prompt(parent, unread, unreviewed, previous) do
    parent_id = address(parent.fiber)

    unread_lines =
      Enum.map(unread, fn {child, _closed_ms} ->
        "- #{relative_id(parent_id, address(child.fiber))} — #{first_sentence(child.fiber["outcome"])}"
      end)

    extra = length(unreviewed) - length(unread)

    extra_line =
      cond do
        extra == 1 ->
          "1 other closed thread also awaits your review (see `## Threads` above)."

        extra > 1 ->
          "#{extra} other closed threads also await your review (see `## Threads` above)."

        true ->
          nil
      end

    previous_line =
      if is_binary(previous) do
        "The previous session #{previous} had been idle; read Status first, " <>
          "then `shuttle show #{previous}` for what it holds that Status does not."
      end

    header =
      case length(unread) do
        1 ->
          "Shuttle started this fresh session because a closed thread awaiting your review has gone unread:"

        _ ->
          "Shuttle started this fresh session because closed threads awaiting your review have gone unread:"
      end

    action =
      "Review each against its Desired State, then temper (`shuttle close <thread> --temper`), " <>
        "discard (`--discard`), or mark it for the human (`--review \"<why>\"`)."

    ([header | unread_lines] ++ [extra_line, action, previous_line])
    |> Enum.reject(&is_nil/1)
    |> Enum.join("\n")
  end

  # The inbox's retention window: it stores no thread publication stamped
  # earlier, so capture never shells one.
  @retention_s 14 * 24 * 60 * 60

  @doc """
  Capture this poll's publications into the routing inbox, in one `shuttle
  inbox thread-put` call: each owned thread's close, ask, handoff, rest,
  verdict and stop at a prompt, and an unblock note for each owned thread whose
  `blocked_on` names a fiber that has closed. Signals older than the retention window are
  skipped before the shell; the inbox refuses those at or before its capture
  baseline, and the first capture of an id fixes its publication.

  Every result reaches the orchestrator as context. A stop at a prompt always
  asks the orchestrator for a turn, whoever asked for the thread. A close or
  ask asks for a turn only from the session that asked for the thread
  (`shuttle.thread_parent.asked_by`): the orchestrator, when its own worker
  asked and routing resolves the result to that fiber; otherwise the asking
  session itself, through an asker notice (`<id>-asker`). A thread nobody
  asked for, and an unblock note, wake no one.
  An unblock note carries its board line, which its entry owes until
  `thread-put` appends it; every call appends each line the routing inbox
  owes, so a line that could not be appended is logged and tried again by the
  next poll, whether or not the thread still waits on its blocker. A refused publication or a failed capture
  is logged, and the next poll captures the same signals again.
  Reading a blocker outside the poller's cache shells felt, so this runs on the
  delivery task, not the poll.
  """
  def capture_results(entries, own_host) do
    now = DateTime.utc_now()

    publish(
      for(
        {{id, alias}, record} <- result_publications(entries, own_host, now),
        do: %{id: id, aliases: [alias], record: record}
      ) ++
        for(
          {{id, alias}, record, board} <- unblock_publications(entries, own_host, now),
          do: %{id: id, aliases: [alias], record: record, board: board}
        )
    )
  end

  defp result_publications(entries, own_host, now) do
    index = index(entries)
    sessions = sessions()

    for entry <- entries,
        get_in(entry.fiber, ["shuttle", "host"]) == own_host,
        parent = capture_parent(entry, index, own_host),
        parent != nil,
        {verb, stamp, text, wake} <- signals(entry.fiber, sessions),
        recent?(stamp, now),
        publication <- result_publication(entry, parent, own_host, verb, stamp, text, wake),
        do: publication
  end

  defp result_publication(entry, parent, own_host, verb, stamp, text, wake) do
    {id, legacy} = ids = publication_ids(entry, {verb, stamp})

    text = bounded("thread #{address(entry.fiber)} #{verb}: #{text}")
    parent_uid = Map.fetch!(parent.fiber, "uid")
    asker = wake == true && asker(entry.fiber)
    own_asker? = is_map(asker) and asker["fiber"] == parent_uid

    record =
      parent
      |> routing_record(own_host, stamp)
      |> Map.merge(%{
        "text" => text,
        "wake" => own_asker? or wake == :orchestrator,
        "signal" => %{
          "uid" => entry.fiber["uid"] || entry.fiber["id"],
          "verb" => verb,
          "stamp" => stamp,
          "owner" => own_host
        }
      })

    # The asking fiber travels with a waking result: routing that resolves
    # past it (an archived asking parent) turns the result quiet and wakes
    # the asking session instead.
    record =
      if own_asker?,
        do: Map.put(record, "asked_by", Map.take(asker, ["session", "fiber"])),
        else: record

    if is_map(asker) and asker["fiber"] != parent_uid do
      told =
        record
        |> Map.take(["owner", "store", "retained_at", "text", "signal"])
        |> Map.put("session", asker["session"])

      [{ids, record}, {{id <> "-asker", legacy <> "-asker"}, told}]
    else
      [{ids, record}]
    end
  end

  defp asker(fiber) do
    case get_in(fiber, ["shuttle", "thread_parent", "asked_by"]) do
      %{"session" => session} = asker when is_binary(session) and session != "" -> asker
      _ -> nil
    end
  end

  # `thread <id> unblocked: <name> closed`, once per close of the blocker. A
  # cleared wait or free text publishes nothing.
  defp unblock_publications(entries, own_host, now) do
    index = index(entries)
    by_uid = by_uid(entries)

    for entry <- entries,
        get_in(entry.fiber, ["shuttle", "host"]) == own_host,
        blocked = blocked_on(entry.fiber),
        blocked != nil and fiber_ref?(blocked),
        parent = capture_parent(entry, index, own_host),
        parent != nil,
        blocker = blocker(blocked, entry.felt_store, by_uid),
        is_map(blocker) and blocker["status"] == "closed",
        stamp = blocker["closed_at"],
        is_binary(stamp) and recent?(stamp, now) do
      thread = entry.fiber["uid"] || entry.fiber["id"]
      blocker_id = blocker["uid"] || address(blocker)
      text = "#{blocker["name"] || address(blocker)} closed"

      {publication_ids(entry, {"unblocked", blocker_id, stamp}),
       parent
       |> routing_record(own_host, stamp)
       |> Map.merge(%{
         "text" => "thread #{address(entry.fiber)} unblocked: #{text}",
         "wake" => false
       }), %{"kind" => "unblocked", "fiber" => thread, "text" => text}}
    end
  end

  # Where a publication captured on `own_host` at `stamp` is routed: its
  # parent as captured, which routing resolves past an unresolved one.
  defp routing_record(parent, own_host, stamp) do
    parent_uid = Map.fetch!(parent.fiber, "uid")

    %{
      "owner" => own_host,
      "store" => parent.felt_store,
      "parent_uid" => parent_uid,
      "parent_host" => get_in(parent.fiber, ["shuttle", "host"]),
      "parent_unresolved" => Map.get(parent, :unresolved_parent, false),
      "anchor_uid" => parent_uid,
      "parent_slug" => address(parent.fiber),
      "retained_at" => stamp
    }
  end

  defp recent?(stamp, now) do
    case DateTime.from_iso8601(stamp) do
      {:ok, time, _} -> DateTime.diff(now, time) <= @retention_s
      _ -> false
    end
  end

  # Each publication is tried; the ones the inbox refused, and board lines
  # that could not be appended, are logged. The call runs on every poll, with
  # nothing to capture too, since it appends the lines the routing inbox owes.
  defp publish(publications) do
    with {:ok, output} <-
           Shuttle.CLI.run(["inbox", "thread-put"],
             input: Jason.encode!(publications),
             input_eof: true,
             stderr_to_stdout: false
           ),
         {:ok, %{"refused" => refused, "board_errors" => board_errors}} <- Jason.decode(output) do
      for %{"id" => id, "error" => error} <- refused,
          do: Logger.warning("Thread capture refused #{id}: #{error}")

      for %{"id" => id, "error" => error} <- board_errors,
          do: Logger.warning("Recording unblock #{id} on board failed: #{error}")

      :ok
    else
      error -> Logger.warning("Thread capture failed: #{inspect(error)}")
    end
  end

  @doc """
  Route every publication the routing inbox holds (`shuttle inbox route`),
  from the recipient's authoritative documents and the signal's fresh
  currency. A local result is placed in its recipient's inbox by the CLI,
  and its recipient's inbox is consumed (`Delivery.flush_owned/1`) before the
  next entry is routed, so a slow handoff never delays it; a remote one is
  forwarded to the owner's `/api/v1/deliver` and settled only on a confirmed
  durable enqueue; an asker notice goes to the asking session's transport and
  settles on any known outcome. An unresolved recipient, an unknown currency
  or an unconfirmed handoff waits for the next poll.

  Answers the records of the entries still waiting, or nil when the routing
  inbox could not be listed.
  """
  def route_results(entries \\ []) do
    with {:ok, output} <- Shuttle.CLI.run(["inbox", "routes"], stderr_to_stdout: false),
         {:ok, publications} when is_list(publications) <- Jason.decode(output) do
      for %{"record" => record} = publication <- publications,
          route_result(publication, entries) == :waiting,
          do: record
    else
      error ->
        Logger.warning("Listing routed thread results failed: #{inspect(error)}")
        nil
    end
  end

  # :settled once this step settled the entry, :waiting otherwise.
  defp route_result(%{"id" => id, "record" => record}, entries) do
    current =
      case current_signal(record, id) do
        {:ok, value} -> to_string(value)
        _ -> "unknown"
      end

    {facts, local} = recipient(record, entries)
    args = ["inbox", "route", id, "--current", current] ++ facts

    with {:ok, output} <- Shuttle.CLI.run(args, stderr_to_stdout: false),
         {:ok, decision} <- Jason.decode(output) do
      case decision do
        # Its worker takes it now, before a later entry's slow handoff.
        %{"action" => "placed"} ->
          entries
          |> Enum.filter(&(local && Delivery.context_key(&1) == Delivery.context_key(local)))
          |> Delivery.flush_owned()

          :settled

        %{"action" => "forward", "record" => routed} ->
          if acknowledged?(forward_result(routed, id)),
            do: settle(id, "forwarded"),
            else: :waiting

        # A 2xx answer is the session transport's recorded outcome, which
        # sending again would only replay; only the daemon's own 502 or 504
        # unknown, where the CLI may not have run, waits for the next poll.
        %{"action" => "session"} ->
          case tell_asker(record, id) do
            {:error, status, _} when status in 400..499 -> settle(id, "undeliverable")
            {:ok, _, %{"status" => "rejected"}} -> settle(id, "undeliverable")
            {:ok, http, _} when http in 200..299 -> settle(id, "delivered")
            {:ok, _, %{"status" => status}} when status != "unknown" -> settle(id, "delivered")
            _ -> :waiting
          end

        %{"action" => "wait"} ->
          :waiting

        _ ->
          :settled
      end
    else
      error ->
        Logger.warning("Routing thread result #{id} failed: #{inspect(error)}")
        :waiting
    end
  end

  # The resolved recipient's routing facts, or none while it is unresolved
  # or for an asker notice, whose recipient is its session, with the
  # recipient when this daemon owns it. Only an owned recipient gets an inbox
  # key; the CLI forwards one without.
  defp recipient(%{"session" => session}, _entries) when is_binary(session), do: {[], nil}

  defp recipient(record, entries) do
    stores = Enum.uniq([record["store"] | Shuttle.FeltStores.configured_stores()])

    case resolve_parent(record, entries, stores) do
      {:ok, parent} ->
        host = get_in(parent.fiber, ["shuttle", "host"])

        resolved =
          %{
            "parent_uid" => parent.fiber["uid"],
            "parent_host" => host,
            "store" => parent.felt_store
          }
          |> then(
            &if(record["parent_unresolved"] == true,
              do: Map.put(&1, "resolved_from_uid", record["anchor_uid"]),
              else: &1
            )
          )

        facts = ["--record", Jason.encode!(resolved)]

        if OriginRouter.local?(host),
          do: {facts ++ ["--key", Delivery.context_key(parent)], parent},
          else: {facts, nil}

      _ ->
        {[], nil}
    end
  end

  defp settle(id, disposition) do
    case Shuttle.CLI.run(["inbox", "settle", id, disposition]) do
      {:ok, _} -> :settled
      _ -> :waiting
    end
  end

  @doc """
  What waits for each constitution this host owns, as `{counts, scheduled}`.
  `counts` is `%{uid_or_id => count}` with zero counts left out: the due
  context its inbox holds that no worker has taken (thread results and
  messages queued for its next worker), plus the results addressed to it among
  `routing`, the routing records `route_results/1` left waiting (nil when it
  could not list them). `scheduled` is `%{uid_or_id => entries}`, its pending
  entries with a delivery time, overdue ones included, where there are any.
  One `shuttle inbox pending` call answers every inbox; a failed call counts
  the routing records alone.
  """
  def pending_results(entries, own_host, routing) do
    owned =
      for entry <- entries,
          is_map(entry.fiber["shuttle"]),
          get_in(entry.fiber, ["shuttle", "host"]) == own_host,
          do: {Delivery.context_key(entry), entry.fiber["uid"] || entry.fiber["id"]}

    {queued, scheduled} =
      with [_ | _] <- owned,
           {:ok, output} <-
             Shuttle.CLI.run(["inbox", "pending" | Enum.map(owned, &elem(&1, 0))],
               stderr_to_stdout: false
             ),
           {:ok, summaries} when is_map(summaries) <- Jason.decode(output) do
        for {key, id} <- owned,
            %{"count" => n, "scheduled" => later} <- [summaries[key]],
            reduce: {%{}, %{}} do
          {queued, scheduled} ->
            {if(n > 0, do: Map.put(queued, id, n), else: queued),
             if(later == [], do: scheduled, else: Map.put(scheduled, id, later))}
        end
      else
        _ -> {%{}, %{}}
      end

    ids = MapSet.new(owned, &elem(&1, 1))

    counts =
      (routing || [])
      |> Enum.map(& &1["parent_uid"])
      |> Enum.filter(&MapSet.member?(ids, &1))
      |> Enum.frequencies()
      |> Map.merge(queued, fn _id, routed, waiting -> routed + waiting end)

    {counts, scheduled}
  end

  # The session that asked for a thread, when it is not the orchestrator's
  # worker, hears the result as a waking message of its own, under the
  # notice's id.
  defp tell_asker(record, id) do
    Shuttle.Messaging.send_message(%{
      "address" => record["session"],
      "text" => record["text"],
      "from" => "shuttle",
      "wake" => true,
      "context_if_busy" => true,
      "message_id" => id
    })
  end

  defp acknowledged?({:forwarded, 202, body}) do
    case Jason.decode(body) do
      {:ok, %{"delivery" => "context", "queued" => true}} -> true
      _ -> false
    end
  end

  defp acknowledged?(_), do: false

  defp forward_result(record, id) do
    case OriginRouter.route_host(record["parent_host"]) do
      {:remote, remote} ->
        OriginRouter.forward(remote, "/api/v1/deliver", %{
          "fiber_id" => record["parent_uid"],
          "text" => record["text"],
          "context_only" => true,
          "wake" => record["wake"],
          "message_id" => id,
          "thread_signal" => record["signal"],
          "retained_at" => record["retained_at"]
        })

      other ->
        other
    end
  end

  defp current_signal(record, id) do
    # Unblock notes have their own dependency semantics; they are not exits.
    if not String.starts_with?(id, "thread-") or
         String.match?(record["text"] || "", ~r/^thread \S+ unblocked: /) do
      {:ok, true}
    else
      signal_current(
        %{"signal" => record["signal"], "message_id" => id, "text" => record["text"]},
        felt_stores: Enum.uniq([record["store"] | Shuttle.FeltStores.configured_stores()])
      )
    end
  end

  @doc "Validate a queued lifecycle notice against its owner's fresh document, never the poll cache."
  def signal_current(params, opts \\ []) do
    signal = params["signal"]
    structured? = is_map(signal) and is_binary(signal["owner"])
    reference = if is_map(signal), do: signal["uid"], else: text_reference(params["text"])
    lookup_opts = if structured?, do: opts, else: Keyword.put(opts, :all_matches, true)

    with ref when is_binary(ref) and ref != "" <- reference,
         {:ok, %{fibers: entries}} <-
           FiberDocuments.get_shuttle(ref, lookup_opts) do
      case entries do
        [] -> missing_signal(params)
        [entry] -> validate_on_owner(entry, params, opts)
        # A text-only notice's slug can name different fibers in different stores. With no
        # unique owner document, deliver the queued notice without validation.
        _ when not structured? -> {:ok, true}
        _ -> {:error, :ambiguous_thread}
      end
    else
      nil -> {:error, :invalid_signal}
      {:error, _} = error -> error
      _ -> {:error, :invalid_signal}
    end
  end

  defp missing_signal(params) do
    # A newly created remote thread need not have reached this mirror yet.
    owner = get_in(params, ["signal", "owner"])
    structured? = is_map(params["signal"]) and is_binary(owner)

    case {structured?, owner, params["forwarded"], OriginRouter.route_host(owner)} do
      {_, host, forwarded, {:remote, remote}} when is_binary(host) and forwarded != true ->
        forward_validation(remote, params)

      {false, _, _, _} ->
        {:ok, true}

      {true, _, true, _} ->
        {:ok, false}

      # A structured signal with a pinned local owner is stale when that
      # owner's authoritative document is missing. Text-only notices without an
      # owner are delivered unvalidated above.
      {true, _, _, :local} ->
        {:ok, false}

      {true, _, _, {:error, _} = error} ->
        error

      {true, _, _, {:remote, _}} ->
        {:error, :owner_changed}
    end
  end

  defp text_reference(text) when is_binary(text) do
    case Regex.run(~r/^thread (\S+) (?:asked|closed|handed off|rested): /, text) do
      [_, ref] -> ref
      _ -> nil
    end
  end

  defp text_reference(_), do: nil

  defp validate_on_owner(entry, params, _opts) do
    owner = get_in(entry.fiber, ["shuttle", "host"])

    case OriginRouter.route_host(owner) do
      :local ->
        {:ok, matches_signal?(entry, params)}

      {:remote, remote} ->
        # One forwarding hop; a stale mirror must not create a routing loop.
        if params["forwarded"] == true do
          {:error, :owner_changed}
        else
          forward_validation(remote, params)
        end

      {:error, _} = error ->
        error
    end
  end

  defp forward_validation(remote, params) do
    with {:forwarded, 200, body} <-
           OriginRouter.forward(
             remote,
             "/api/v1/thread-signals/current",
             Map.put(params, "forwarded", true),
             forward_timeout_ms: 5_000
           ),
         {:ok, %{"current" => current}} when is_boolean(current) <- Jason.decode(body) do
      {:ok, current}
    else
      {:forwarded, 404, _body} -> {:ok, true}
      error -> {:error, {:validation_unavailable, error}}
    end
  end

  defp matches_signal?(entry, params) do
    fiber = entry.fiber

    Enum.any?(signals(fiber, sessions()), fn {verb, stamp, _, _} ->
      case params["signal"] do
        %{"uid" => uid, "verb" => ^verb, "stamp" => ^stamp} ->
          uid == (fiber["uid"] || fiber["id"])

        nil ->
          params["message_id"] in Tuple.to_list(publication_ids(entry, {verb, stamp}))

        _ ->
          false
      end
    end)
  end

  # The inbox refuses text over 64 KiB; a result whose outcome is that long is
  # published cut short rather than refused on every poll.
  @max_text 60_000
  defp bounded(text) when byte_size(text) <= @max_text, do: text

  defp bounded(text) do
    prefix =
      case :unicode.characters_to_binary(binary_part(text, 0, @max_text)) do
        valid when is_binary(valid) -> valid
        {_, valid, _} -> valid
      end

    prefix <> " … (truncated)"
  end

  defp close_verb(%{"tempered" => true}), do: "closed (tempered)"
  defp close_verb(%{"tempered" => false}), do: "closed (discarded)"
  defp close_verb(_), do: "closed"

  defp close_text(fiber) do
    case fiber["tempered"] do
      true -> (fiber["outcome"] || "") <> " (human verdict: tempered)"
      false -> (fiber["outcome"] || "") <> " (human verdict: discarded)"
      _ -> (fiber["outcome"] || "") <> review_clause(fiber)
    end
  end

  # A close that lands in the orchestrator's review says the verdict is theirs.
  defp review_clause(fiber) do
    if Lifecycle.column(fiber, false) == "orchestrator_review",
      do:
        " (the verdict is yours: temper, discard, or shuttle close #{address(fiber)} --review \"<why>\")",
      else: ""
  end

  # How long a worker may sit at a prompt before someone is told. Claude Code
  # answers some prompts itself after two minutes, and goes on.
  @stopped_ms 150_000

  # This host's session phases and the conversation each receiver now carries.
  defp sessions, do: {Shuttle.Poller.session_activity(), Shuttle.Poller.session_bindings()}

  # The worker's stop at a permission or question prompt raised by a tool call.
  # It is current while the session has done nothing since, and is stamped with
  # when it stopped, so one stop is one signal. No hook reports an approval, so
  # a call approved and still running looks the same, and the text says so.
  defp stopped(%{"status" => "closed"}, _sessions), do: []

  defp stopped(fiber, {activity, bindings}) do
    uuid = get_in(fiber, ["shuttle", "runtime", "session_uuid"])

    with true <- is_binary(uuid),
         %{phase: "attention", since: since, call: call} when is_integer(since) <-
           activity[Shuttle.SessionBinding.current(bindings, uuid)],
         true <- System.system_time(:millisecond) - since >= @stopped_ms do
      at = DateTime.from_unix!(since, :millisecond)
      [{"stopped", DateTime.to_iso8601(at), stop_text(fiber, at, call), :orchestrator}]
    else
      _ -> []
    end
  end

  defp stop_text(fiber, at, call) do
    id = address(fiber)

    "#{BoardFamily.stop_opening()} at #{Calendar.strftime(at, "%H:%M UTC")} and has done " <>
      "nothing since. Its last call: #{call}. Unless someone approved that call and it is " <>
      "still running, answer the prompt with `shuttle attach #{id}`, or replace the session " <>
      "with `shuttle message #{id} --fresh \"…\"`."
  end

  # A stop no active orchestrator can act on, top-level work's included, is
  # posted to the human, once: the board holds the post already made for it.
  defp post_stops(entries, own_host) do
    index = index(entries)
    sessions = sessions()

    stops =
      for entry <- entries,
          get_in(entry.fiber, ["shuttle", "host"]) == own_host,
          uid = entry.fiber["uid"],
          [{_, stamp, text, _}] <- [stopped(entry.fiber, sessions)],
          not orchestrated?(entry, index),
          do: {entry, uid, Shuttle.Poller.iso_to_unix_ms(stamp), text}

    if stops != [] do
      posts =
        Shuttle.EventStream.board_records() |> Map.values() |> Enum.filter(&BoardFamily.stop?/1)

      for {entry, uid, since, text} <- stops,
          not Enum.any?(posts, &(&1["fiber"] == uid and &1["timestamp"] >= since)) do
        args = ["post", text, "--fiber", uid, "--to", "human", "--wake"]

        case Shuttle.CLI.run_in_store(entry.felt_store, args) do
          {:ok, _} -> :ok
          error -> Logger.warning("Posting the stop of #{uid} failed: #{inspect(error)}")
        end
      end
    end

    :ok
  end

  # Whether an orchestrator can act on a result now. One this host has not
  # read yet may.
  defp orchestrated?(entry, index) do
    case review_orchestrator(entry, index) do
      nil -> false
      %{unresolved_parent: true} -> true
      parent -> active_orchestrator?(parent.fiber)
    end
  end

  defp signals(fiber, sessions) do
    status = fiber["status"]

    ask =
      case get_in(fiber, ["shuttle", "ask"]) do
        %{"text" => text, "at" => at}
        when is_binary(text) and is_binary(at) and status != "closed" ->
          [{"asked", at, text, true}]

        _ ->
          []
      end

    runtime = get_in(fiber, ["shuttle", "runtime"]) || %{}
    handed = runtime["handed_off_at"]
    exit_verb = runtime["thread_exit_verb"]
    handoff_current? = is_binary(handed) and exit_verb in [nil, "handed off"]

    exit =
      cond do
        fiber["status"] == "closed" && fiber["closed_at"] ->
          [
            {close_verb(fiber), fiber["closed_at"], close_text(fiber),
             not is_boolean(fiber["tempered"]) and
               runtime["quiet_closed_at"] != fiber["closed_at"]}
          ]

        fiber["status"] == "open" && fiber["horizon"] == "stashed" && handed ->
          [{"rested", handed, fiber["outcome"] || "", false}]

        fiber["status"] == "active" && exit_verb == "tempered" && handed ->
          [{"tempered", handed, fiber["outcome"] || "", false}]

        fiber["status"] == "active" && handoff_current? ->
          [{"handed off", handed, fiber["outcome"] || "", false}]

        true ->
          []
      end

    # The publication the orchestrator's own session made (`shuttle rest`,
    # `close` or `ask` on its thread) is not delivered back to it.
    Enum.reject(ask ++ exit ++ stopped(fiber, sessions), fn {_verb, stamp, _text, _wake} ->
      stamp == runtime["orchestrator_acted_at"]
    end)
  end

  # A publication's id and its alias. The id names the signal by its fiber's
  # uid, which survives a move between stores. The alias also names the store
  # holding the thread; a routing inbox may hold the signal under it, and
  # capture treats it as the same publication.
  defp publication_ids(entry, signal) do
    fiber = Tuple.insert_at(signal, 0, entry.fiber["uid"] || entry.fiber["id"])

    {"thread-" <> digest(fiber), "thread-" <> digest(Tuple.insert_at(fiber, 0, entry.felt_store))}
  end

  defp digest(term),
    do: :crypto.hash(:sha256, :erlang.term_to_binary(term)) |> Base.encode16(case: :lower)
end
