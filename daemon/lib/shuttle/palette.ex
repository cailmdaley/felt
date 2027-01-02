defmodule Shuttle.Palette do
  @moduledoc """
  Builds the fleet-wide palette for Rex's native `rex.ui.pick` (`GET /api/v1/palette`).

  Combines Desk (when `pages.desk` is enabled), lifecycle actions for the
  currently focused thread (resolved from `fiber_id` or Rex `session_id` /
  `window_id` / `block_id`: a tab bound to one thread names it, and a global
  page's tab names the thread that page reports open, `Shuttle.PageFocus`), and
  channels and threads ordered by attention: waiting on the human first, then
  live workers, then channels, then recent threads, then tempered and discarded
  threads. A thread that ended and awaits review asks nothing, so it stands
  among the recent ones: a store holds hundreds, which would bury the rest.
  """

  alias Shuttle.{FeltStores, Host, Lifecycle, PersonPosts, Poller, RemoteFiberRegistry}
  alias Shuttle.Terminal.RexBindings

  @max_items 2000
  @ulid_re ~r/([0-9A-HJKMNP-TV-Z]{26})/

  @doc """
  Gather live composite fibers, host pages config, and Rex bindings, then
  build the palette payload `%{focused: map() | nil, default_project_dir: String.t() | nil, items: [map()]}`.

  `"show"` picks the part a reader needs, since a store's finished threads far
  outnumber the rest and a phone is sent every item: `"open"` leaves tempered
  and discarded threads out for one item that offers them, `"finished"` gives
  only those, and `"focused"` only the actions on the focused thread.
  """
  @spec fetch(map()) :: %{
          focused: map() | nil,
          default_project_dir: String.t() | nil,
          items: [map()]
        }
  def fetch(params \\ %{}) when is_map(params) do
    fibers = composite_entries()
    desk? = match?({:ok, %{desk: true}}, Host.pages())
    bindings_doc = read_bindings()

    build(fibers,
      desk?: desk?,
      bindings: bindings_doc,
      page_focus: Shuttle.PageFocus.all(),
      show: params["show"],
      default_project_dir: default_project_dir(),
      fiber_id: non_empty(params["fiber_id"]),
      session_id: non_empty(params["session_id"]),
      window_id: non_empty(params["window_id"]),
      block_id: non_empty(params["block_id"])
    )
  end

  @doc """
  Pure builder: given composite fiber entries and options, returns
  `%{focused: map() | nil, default_project_dir: String.t() | nil, items: [map()]}`.
  """
  @spec build([map()], keyword()) :: %{
          focused: map() | nil,
          default_project_dir: String.t() | nil,
          items: [map()]
        }
  def build(entries, opts \\ []) when is_list(entries) do
    desk? = Keyword.get(opts, :desk?, false)
    bindings_doc = Keyword.get(opts, :bindings, %{})
    chosen_roots = MapSet.new(bindings_doc["chosen_roots"] || [])

    normalized = Enum.map(entries, &thread/1)

    focused_entry =
      resolve_focused(
        normalized,
        bindings_doc,
        Keyword.get(opts, :page_focus, %{}),
        Keyword.get(opts, :fiber_id),
        Keyword.get(opts, :session_id),
        Keyword.get(opts, :window_id),
        Keyword.get(opts, :block_id)
      )

    head =
      if(desk?, do: surface_items(), else: []) ++
        [new_thread_item()] ++ focused_actions(focused_entry)

    threads = fn entries ->
      entries
      |> Enum.sort_by(&sort_key(&1, chosen_roots))
      |> Enum.map(&entry_item(&1, chosen_roots))
    end

    items =
      case Keyword.get(opts, :show) do
        "focused" ->
          focused_actions(focused_entry)

        "finished" ->
          normalized |> Enum.filter(&finished?/1) |> threads.() |> Enum.take(@max_items)

        "open" ->
          {finished, open} = Enum.split_with(normalized, &finished?/1)
          last = if finished == [], do: [], else: [finished_item()]
          Enum.take(head ++ threads.(open), @max_items - 1) ++ last

        _ ->
          Enum.take(head ++ threads.(normalized), @max_items)
      end

    %{
      focused: focused_summary(focused_entry),
      default_project_dir: non_empty(Keyword.get(opts, :default_project_dir)),
      items: items
    }
  end

  # ── Data gathering ──

  @doc "Every thread and note of the fleet, each as `thread/1` reads it."
  def threads, do: Enum.map(composite_entries(), &thread/1)

  defp composite_entries do
    local = local_entries()

    remotes =
      RemoteFiberRegistry.feeds()
      |> Enum.flat_map(fn {name, feed} ->
        (feed.fibers || [])
        |> Enum.map(&Map.put(&1, "origin", name))
        |> Lifecycle.stamp()
      end)

    entries = Shuttle.FiberDocuments.without_copies(local ++ remotes)

    live_known =
      for entry <- entries,
          entry_column(entry) not in ["tempered", "discarded"],
          uid = get_in(field(entry, :fiber) || %{}, ["uid"]),
          is_binary(uid) and uid != "",
          into: MapSet.new(),
          do: uid

    entries ++ PersonPosts.rows(PersonPosts.received(), live_known)
  end

  defp entry_column(entry),
    do: field(entry, :column) || Lifecycle.column(field(entry, :fiber) || %{}, field(entry, :runtime) != nil)

  defp local_entries do
    case Poller.cached_fiber_documents(
           felt_stores: FeltStores.configured_stores(),
           notes_only: true
         ) do
      {:ok, %{host: host, fibers: entries}} ->
        Enum.map(entries, &Map.put(&1, :origin, host))

      _ ->
        []
    end
  catch
    :exit, _ -> []
  end

  defp read_bindings do
    case RexBindings.read() do
      {:ok, doc} -> doc
      _ -> %{}
    end
  end

  @doc "First existing configured felt store directory, falling back to `Shuttle.Env.home/0`."
  @spec default_project_dir() :: String.t() | nil
  def default_project_dir do
    FeltStores.configured_stores()
    |> Enum.find_value(fn dir ->
      with trimmed when is_binary(trimmed) <- non_empty(dir),
           true <- Shuttle.FS.dir?(trimmed) do
        trimmed
      else
        _ -> nil
      end
    end) || Shuttle.Env.home()
  end

  # ── Entry normalization ──

  @doc "A composite row as the lists for Rex read it: named, placed, and with its column and turn."
  def thread(entry) do
    fiber = field(entry, :fiber) || %{}
    runtime = field(entry, :runtime)
    live? = runtime != nil
    column = field(entry, :column) || Lifecycle.column(fiber, live?)

    turn =
      field(entry, :turn) ||
        Lifecycle.turn(
          fiber,
          live?,
          runtime,
          field(entry, :dispatch_error),
          System.system_time(:millisecond)
        )

    origin = field(entry, :origin) || get_in(fiber, ["shuttle", "host"])
    from = non_empty(field(entry, :from))
    uid = non_empty(fiber["uid"])

    slug =
      if(from, do: non_empty(field(entry, :path))) ||
        non_empty(fiber["slug"]) || non_empty(fiber["id"]) || uid || ""

    fiber_id = uid || slug
    title = non_empty(fiber["name"]) || slug

    %{
      fiber: fiber,
      uid: uid,
      slug: slug,
      fiber_id: fiber_id,
      title: title,
      origin: origin,
      from: from,
      column: column,
      turn: turn,
      runtime: runtime,
      live?: live?,
      error: field(entry, :dispatch_error) || field(runtime, :launch_error),
      recency_ms: recency_ms(fiber, runtime)
    }
  end

  defp recency_ms(fiber, runtime) do
    # Anyone may have written a notes-only row, so its block has any shape.
    dispatched_at =
      case fiber do
        %{"shuttle" => %{"runtime" => %{"dispatched_at" => at}}} -> at
        _ -> nil
      end

    [
      field(runtime, :last_activity_at),
      field(runtime, :started_at),
      Poller.iso_to_unix_ms(dispatched_at),
      Poller.iso_to_unix_ms(fiber["modified_at"]),
      Poller.iso_to_unix_ms(fiber["closed_at"]),
      Poller.iso_to_unix_ms(fiber["created_at"])
    ]
    |> Enum.map(&to_unix_ms/1)
    |> Enum.filter(&is_integer/1)
    |> Enum.max(fn -> 0 end)
  end

  defp to_unix_ms(%DateTime{} = dt), do: DateTime.to_unix(dt, :millisecond)
  defp to_unix_ms(ms) when is_integer(ms), do: ms
  defp to_unix_ms(iso) when is_binary(iso), do: Poller.iso_to_unix_ms(iso)
  defp to_unix_ms(_), do: nil

  # ── Focused thread resolution ──

  defp resolve_focused(entries, _doc, _focus, fiber_id, _sid, _wid, _bid)
       when is_binary(fiber_id) do
    find_entry(entries, fiber_id)
  end

  defp resolve_focused(entries, doc, focus, nil, sid, wid, bid)
       when is_binary(sid) or is_binary(wid) or is_binary(bid) do
    case lookup_rex_identifier(doc, sid, wid, bid) do
      ident when is_binary(ident) -> find_entry(entries, ident)
      nil -> page_focused(entries, doc, focus, sid, wid, bid)
    end
  end

  defp resolve_focused(_entries, _doc, _focus, _fid, _sid, _wid, _bid), do: nil

  # A global page's tab (`desk`, `map`, `channels` in rex.json) shows many
  # threads; its own report says which one is open there. Only a block or
  # window names the tab: the Desk session alone holds all three.
  defp page_focused(entries, doc, focus, sid, wid, bid) do
    targets = Enum.filter([block: bid, window: wid], fn {_kind, id} -> is_binary(id) end)

    with kind when is_binary(kind) <-
           Enum.find_value(targets, fn target ->
             Enum.find(
               Shuttle.Terminal.RexBindings.surface_keys(),
               &matches_rex_target?(doc[&1], sid, target)
             )
           end),
         %{"fiber_id" => id} = shown <- focus[kind] do
      matches = Enum.filter(entries, &named?(&1, id))
      Enum.find(matches, &(&1.origin == shown["origin"])) || List.first(matches)
    else
      _ -> nil
    end
  end

  # What Rex names most exactly is looked for first, everywhere: the block, then
  # its window. A session alone, with neither, names any of its threads.
  defp lookup_rex_identifier(doc, sid, wid, bid) do
    targets =
      case Enum.filter([block: bid, window: wid], fn {_kind, id} -> is_binary(id) end) do
        [] -> [session: sid]
        targets -> targets
      end

    Enum.find_value(targets, fn target ->
      lookup_place(doc["places"] || %{}, sid, target) ||
        lookup_binding(doc["bindings"] || %{}, sid, target) ||
        lookup_view(doc["views"] || %{}, sid, target)
    end)
  end

  defp lookup_place(places, sid, target) do
    Enum.find_value(places, fn {uid, place} ->
      if matches_rex_target?(place, sid, target), do: uid
    end)
  end

  defp lookup_binding(bindings, sid, target) do
    Enum.find_value(bindings, fn {name, binding} ->
      if matches_rex_target?(binding, sid, target) do
        non_empty(binding["page_uid"]) || non_empty(binding["fiber"]) || extract_uid(name)
      end
    end)
  end

  defp lookup_view(views, sid, target) do
    Enum.find_value(views, fn {root, view} ->
      if matches_rex_target?(view, sid, target) do
        non_empty(view["uid"]) || non_empty(view["fiber"]) || non_empty(root)
      end
    end)
  end

  # Within Rex's session, when it gives one.
  defp matches_rex_target?(entry, sid, target) when is_map(entry) do
    (is_nil(sid) or entry["session_id"] == sid) and
      case target do
        {:block, bid} -> bid in [entry["block_id"], entry["page_block_id"]]
        {:window, wid} -> entry["window_id"] == wid
        {:session, sid} -> entry["session_id"] == sid
      end
  end

  defp matches_rex_target?(_, _, _), do: false

  defp extract_uid(name) when is_binary(name) do
    case Regex.run(@ulid_re, name) do
      [_, uid] -> uid
      _ -> nil
    end
  end

  defp find_entry(entries, ident), do: Enum.find(entries, &named?(&1, ident))

  defp named?(e, ident),
    do: e.uid == ident or e.fiber["id"] == ident or e.slug == ident or e.fiber_id == ident

  # ── Item builders ──

  @surface_items [
    desk: {"All threads across the fleet", "globe"},
    map: {"Interactive archipelago of the fleet", "map"},
    channels: {"What the fleet addressed to you, by channel", "tag"},
    queue: {"What waits on you, one thread at a time", "clock"}
  ]

  # One item per global page (`RexPages.surfaces/0`), in tab order.
  defp surface_items do
    for {kind, title} <- Shuttle.Terminal.RexPages.surfaces() do
      {subtitle, icon} = Keyword.fetch!(@surface_items, kind)
      name = Atom.to_string(kind)

      %{
        id: name,
        kind: name,
        title: title,
        subtitle: subtitle,
        detail: name,
        icon: icon,
        fiber_id: nil,
        origin: nil
      }
    end
  end

  defp new_thread_item do
    %{
      id: "new_thread",
      kind: "new_thread",
      title: "New thread…",
      subtitle: "Start a capture session from a prompt",
      detail: "capture",
      icon: "plus",
      fiber_id: nil,
      origin: nil
    }
  end

  defp finished_item do
    %{
      id: "finished",
      kind: "finished",
      title: "Finished threads…",
      subtitle: "Look among the tempered and discarded",
      detail: "more",
      icon: "document",
      fiber_id: nil,
      origin: nil
    }
  end

  defp finished?(entry), do: entry.column in ["tempered", "discarded"]

  defp focused_summary(nil), do: nil

  defp focused_summary(entry) do
    %{
      fiber_id: entry.fiber_id,
      slug: entry.slug,
      title: entry.title,
      origin: entry.origin,
      column: entry.column,
      live: entry.live?,
      standing: get_in(entry.fiber, ["shuttle", "kind"]) == "standing",
      project_dir: local_project_dir(entry.fiber)
    }
  end

  defp local_project_dir(fiber) do
    case non_empty(get_in(fiber, ["shuttle", "project_dir"])) do
      nil -> nil
      dir -> if Shuttle.FS.dir?(dir), do: dir, else: nil
    end
  end

  defp focused_actions(nil), do: []
  defp focused_actions(%{from: from}) when is_binary(from), do: []

  defp focused_actions(%{column: col} = entry) when col in ["tempered", "discarded"] do
    standing? = get_in(entry.fiber, ["shuttle", "kind"]) == "standing"
    extra = if entry.live?, do: %{stops_worker: true}, else: %{}
    [action_item(entry, "new_session", "New session", "plus", standing?, extra)]
  end

  # A schedule (a standing constitution's cron, a seat's pulse) is paused and
  # resumed by Rest, with no return date, and never closed for review. A
  # pulsed seat between sessions, among the Roles, has no session to temper.
  defp focused_actions(entry) do
    shuttle = entry.fiber["shuttle"] || %{}
    standing? = shuttle["kind"] == "standing"
    pulsed? = not standing? and shuttle["seat"] == true and not is_nil(shuttle["pulse"])
    scheduled? = standing? or pulsed?
    active? = entry.fiber["status"] == "active"

    temper? =
      cond do
        standing? -> active?
        pulsed? -> entry.column != "roles"
        true -> true
      end

    # Ending a standing run's worker is what Temper run is for, and ending a
    # pulsed seat's session what Temper session is for; other stops ask first.
    stops = if entry.live?, do: %{stops_worker: true}, else: %{}
    temper_stops = if entry.live? and not standing? and not (pulsed? and active?), do: stops, else: %{}

    {rest_label, lifecycle} =
      cond do
        not scheduled? -> {"Rest", "rest"}
        active? -> {"Pause schedule", "rest"}
        true -> {"Resume schedule", "resume"}
      end

    [
      if(temper?, do: action_item(entry, "temper", "Temper", "star", standing?, temper_stops)),
      if(not scheduled? and entry.column != "awaiting_review",
        do: action_item(entry, "review", "To review", "clock", standing?, stops)
      ),
      if(entry.column != "resting",
        do:
          action_item(entry, "rest", rest_label, "document", standing?, %{
            scheduled: scheduled?,
            lifecycle: lifecycle
          })
      ),
      action_item(entry, "discard", "Discard", "gear", standing?, stops),
      action_item(entry, "new_session", "New session", "plus", standing?, stops)
    ]
    |> Enum.reject(&is_nil/1)
  end

  defp action_item(entry, action, label, icon, standing?, extra) do
    Map.merge(
      %{
        id: "action:#{action}:#{entry.fiber_id}",
        kind: "action",
        title: "#{label} — #{entry.title}",
        subtitle: subtitle_for(entry.slug, entry.origin),
        detail: "action",
        icon: icon,
        fiber_id: entry.fiber_id,
        origin: entry.origin,
        action: action,
        standing: standing?
      },
      extra
    )
  end

  defp entry_item(entry, chosen_roots) do
    ch? = not finished?(entry) and channel?(entry, chosen_roots)
    kind = if ch?, do: "channel", else: "thread"
    tier = attention_tier(entry, ch?)

    id =
      if entry.from,
        do: "person:#{entry.from}:#{entry.origin || "local"}:#{entry.fiber_id}",
        else: "#{kind}:#{entry.origin || "local"}:#{entry.fiber_id}"

    %{
      id: id,
      kind: kind,
      title: entry.title,
      subtitle: entry_subtitle(entry),
      detail: entry_detail(entry, tier, ch?),
      icon: entry_icon(tier, ch?),
      fiber_id: entry.fiber_id,
      origin: entry.origin
    }
  end

  defp sort_key(entry, chosen_roots) do
    ch? = not finished?(entry) and channel?(entry, chosen_roots)
    tier = attention_tier(entry, ch?)
    {tier, -entry.recency_ms, entry.slug}
  end

  defp attention_tier(entry, ch?) do
    cond do
      entry.column == "tempered" -> 4
      entry.column == "discarded" -> 5
      Lifecycle.yours?(entry.turn) -> 0
      entry.live? -> 1
      ch? -> 2
      true -> 3
    end
  end

  defp channel?(%{from: from}, _chosen_roots) when is_binary(from), do: false

  defp channel?(entry, chosen_roots) do
    shuttle = entry.fiber["shuttle"] || %{}
    declared = non_empty(shuttle["channel"])

    MapSet.member?(chosen_roots, entry.slug) or
      shuttle["seat"] == true or
      (is_binary(declared) and not String.contains?(entry.slug, "/"))
  end

  defp entry_detail(entry, 0, _ch?) do
    cond do
      entry.turn == "question" -> "needs you"
      entry.turn == "blocked" -> "blocked"
      entry.turn == "idle" -> "idle"
      true -> "needs you"
    end
  end

  defp entry_detail(_entry, 1, _ch?), do: "live"
  defp entry_detail(_entry, 2, true), do: "channel"

  defp entry_detail(%{from: from}, _tier, _ch?) when is_binary(from),
    do: "from #{PersonPosts.display(from)}"

  defp entry_detail(entry, _tier, _ch?) do
    case entry.column do
      "in_flight" -> "in flight"
      "awaiting_review" -> "review"
      "orchestrator_review" -> "review"
      "drafts" -> "draft"
      "resting" -> "resting"
      "roles" -> "role"
      other -> other
    end
  end

  defp entry_icon(_tier, true), do: "folder"
  defp entry_icon(0, false), do: "clock"
  defp entry_icon(1, false), do: "terminal"
  defp entry_icon(_, false), do: "document"

  defp entry_subtitle(entry) do
    if entry.title == entry.slug do
      entry.origin || ""
    else
      subtitle_for(entry.slug, entry.origin)
    end
  end

  defp subtitle_for(slug, nil), do: slug
  defp subtitle_for(slug, ""), do: slug
  defp subtitle_for("", origin), do: origin
  defp subtitle_for(slug, origin), do: "#{slug} · #{origin}"

  defp field(nil, _key), do: nil
  defp field(map, key), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))

  defp non_empty(val) when is_binary(val) do
    case String.trim(val) do
      "" -> nil
      trimmed -> trimmed
    end
  end

  defp non_empty(_), do: nil
end
