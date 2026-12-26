defmodule Shuttle.Threads do
  @moduledoc "Constitution containment and owner-local result delivery."

  require Logger

  alias Shuttle.{FiberDocuments, Lifecycle, OriginRouter, Remote}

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
  @doc false
  def unresolved_parent(entry, %{"uid" => uid, "slug" => slug, "host" => host} = ref) do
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

  @doc false
  def index(entries), do: Map.new(entries, &{{store_key(&1), address(&1.fiber)}, &1})

  @doc false
  def capture_parent(entry, index, own_host) do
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
  @doc false
  def active_orchestrator?(fiber),
    do: orchestrates?(fiber) and fiber["status"] == "active"

  def address(fiber), do: fiber["slug"] || fiber["id"]

  @doc """
  Reconcile thread rows with cached owner feeds without doing network I/O. An
  unavailable owner's threads keep their last known state, `stale` and
  `host_unreachable`. A row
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
                feed
                |> Map.get(:fibers)
                |> remote_entries(entries, local_store_by_uid, host)
                |> last_known(mirrored_by_host[host] || [])
            end

          _unavailable ->
            last_known([], mirrored_by_host[host] || [])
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

  # An unavailable owner's rows, each in the newer of two states: the one its
  # feed last served and the local Git copy. A close the owner never committed
  # is in the feed alone; one it pushed after the last poll is in Git alone. A
  # feed row without a local copy stays out, since its fiber may have moved to
  # another host.
  defp last_known(feed_rows, mirrors) do
    by_id = Map.new(feed_rows, &{entry_identity(&1), Map.delete(&1, :runtime)})

    Enum.map(mirrors, fn mirror ->
      served = by_id[entry_identity(mirror)]
      newer = if served && acted_ms(served) >= acted_ms(mirror), do: served, else: mirror
      Map.merge(newer, %{stale: true, host_unreachable: true})
    end)
  end

  # When a constitution last changed state, by the stamps its document carries.
  defp acted_ms(%{fiber: fiber}) do
    runtime = get_in(fiber, ["shuttle", "runtime"]) || %{}

    [
      fiber["closed_at"],
      fiber["outcome_at"],
      runtime["dispatched_at"],
      runtime["handed_off_at"],
      runtime["orchestrator_acted_at"]
    ]
    |> Enum.map(&(Shuttle.Poller.iso_to_unix_ms(&1) || 0))
    |> Enum.max()
  end

  defp remote_entries(nil, _local_entries, _local_store_by_uid, _host), do: []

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

  defp check_ancestor_starts_work(%{"path" => path} = fiber)
       when is_binary(path) and path != "",
       do: Shuttle.FeltStores.check_starts_work(fiber)

  defp check_ancestor_starts_work(_fiber), do: :ok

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
               {:ok, %{"shuttle" => block} = fiber} when is_map(block) <- Jason.decode(output),
               :ok <- check_ancestor_starts_work(fiber) do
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
  wait on the human. Another person's threads are one count after the others,
  whatever their state. `live` and `reachable` are as `tree/5` takes them.
  """
  def roster(fiber_id, felt_store, entries, live, reachable \\ nil) do
    case tree(fiber_id, felt_store, entries, live, reachable) |> flatten_tree() do
      [] ->
        ""

      threads ->
        {archived, rows} = Enum.split_with(threads, &(&1["state"] == "Archived"))

        {rows, theirs} = Enum.split_with(rows, &is_nil(&1["person"]))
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

        others =
          for {person, n} <- Enum.frequencies_by(theirs, & &1["person"]),
              do: "#{n} of #{person}'s"

        counts = Enum.map(count_items, &count_label(&1, groups)) ++ others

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

  @doc false
  def relative_id(parent, id), do: String.replace_prefix(id, parent <> "/", "")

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
  Armed thread on a host outside `reachable` is `host_unreachable`. `person` is
  set on a thread that answers to someone other than the orchestrator does, by
  their roles.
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

    other =
      other_person(
        Enum.find(entries, &(store_key(&1) == store and address(&1.fiber) == fiber_id)),
        entries
      )

    grow(children, {store, fiber_id}, {live, reachable, by_uid(entries), other})
  end

  # Who a fiber answers to, when that is not who `root` does. A role of one
  # segment is a person's own desk or an office with nobody named, so it counts
  # only for someone another role names as `<office>/<person>`.
  defp other_person(root, entries) do
    people =
      for %{fiber: %{"shuttle" => %{"role" => office, "person" => person}}} <- entries,
          person != office,
          into: MapSet.new(),
          do: person

    person = fn fiber ->
      name = get_in(fiber, ["shuttle", "person"])
      if name in people, do: name
    end

    own = root && person.(root.fiber)
    fn fiber -> if own && person.(fiber) != own, do: person.(fiber) end
  end

  defp tree_store(fiber_id, felt_store, entries) do
    case Enum.find(entries, &(address(&1.fiber) == fiber_id and &1.felt_store == felt_store)) do
      nil -> felt_store
      root -> store_key(root)
    end
  end

  defp grow(children, key, {live, reachable, by_uid, other} = seen) do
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
        "person" => other.(fiber),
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
  @doc false
  def resolve_parent(%{"parent_unresolved" => true} = record, entries, stores) do
    authoritative_orchestrator(
      record["anchor_uid"] || record["parent_uid"],
      record["parent_host"] || Shuttle.Poller.own_host_id(),
      entries,
      stores
    )
  end

  @doc false
  def resolve_parent(record, entries, stores) do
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
  @doc false
  def fiber_ref?(value),
    do:
      Shuttle.ULID.valid?(String.upcase(value)) or
        (String.contains?(value, "/") and not Regex.match?(~r/\s/u, value))

  defp blocker_name(value, felt_store, by_uid) do
    case blocker(value, felt_store, by_uid) do
      %{} = fiber -> fiber["name"] || address(fiber)
      nil -> value
    end
  end

  @doc false
  def by_uid(entries) do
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
  and `reachable` is this host with those remotes. `fleet` is
  `Shuttle.RemoteRegistry.fleet/1`.
  An empty fleet means only this host is reachable; remote-armed threads
  are marked host-unreachable until their hosts have a fresh poll.
  Before the registry's first sweep, `fleet` and `reachable` are nil and host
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

  @doc false
  def first_sentence(text) when is_binary(text) and text != "" do
    sentence = text |> String.split(~r/(?<=[.!?])\s|\n/, parts: 2) |> hd() |> String.trim()
    if String.length(sentence) > 160, do: String.slice(sentence, 0, 159) <> "…", else: sentence
  end

  @doc false
  def first_sentence(_), do: "(no outcome yet)"

  alias Shuttle.Threads.Results

  defdelegate deliver_results(entries, own_host), to: Results
  defdelegate unread_close_escalation_ms(), to: Results
  defdelegate escalate_unread_closes(entries, own_host, now \\ DateTime.utc_now()), to: Results
  defdelegate capture_results(entries, own_host), to: Results
  defdelegate route_results(entries \\ []), to: Results
  defdelegate pending_results(entries, own_host, routing), to: Results
  defdelegate signal_current(params, opts \\ []), to: Results
end
