defmodule Shuttle.Terminal.RexLayout.Planner do
  @moduledoc """
  Pure desired-state layout planner for Shuttle's Rex sessions, windows, and
  thread page places. Computes desired places, diffs observed vs desired state
  into ordered actions, and models pure state transitions for testing.
  """

  alias Shuttle.{Lifecycle, Poller}
  alias Shuttle.Terminal.RexPages, as: Pages
  alias Shuttle.Terminal.RexTree, as: Tree

  @default_grace_seconds 86_400
  @waiting_mark "● "

  @doc """
  Map pinned channels from board records to their family roots in rail order.
  Pure function.
  """
  def chosen_roots_from_channels(records, fibers, family_fibers \\ nil, own_host_id \\ nil) do
    rows = normalize_fiber_rows(fibers)
    family_rows = if family_fibers, do: normalize_fiber_rows(family_fibers), else: rows
    all_rows = family_rows ++ rows

    pinned =
      for r <- records || [],
          r["kind"] == "pinned" and is_binary(r["text"]) and is_integer(r["timestamp"]),
          reduce: %{} do
        acc -> Map.update(acc, r["text"], r["timestamp"], &max(&1, r["timestamp"]))
      end

    unpinned =
      for r <- records || [],
          r["kind"] == "dismissed" and is_binary(r["text"]),
          reduce: %{} do
        acc ->
          case Regex.run(~r/^pin:(.+):(\d+)$/, r["text"]) do
            [_, key, ms_str] ->
              case Integer.parse(ms_str) do
                {ms, ""} -> Map.update(acc, key, ms, &max(&1, ms))
                _ -> acc
              end

            _ ->
              acc
          end
      end

    active_pinned =
      for {key, at} <- pinned,
          key != "misc",
          at > Map.get(unpinned, key, -1),
          do: key

    order_keys =
      (records || [])
      |> Enum.filter(
        &(&1["kind"] == "ordered" and is_list(&1["keys"]) and is_integer(&1["timestamp"]))
      )
      |> Enum.max_by(& &1["timestamp"], fn -> nil end)
      |> case do
        %{"keys" => keys} -> keys
        _ -> []
      end

    order_index = order_keys |> Enum.with_index() |> Map.new()

    ordered_keys =
      Enum.sort_by(active_pinned, fn key -> {Map.get(order_index, key, -1), key} end)

    by_path =
      for f <- all_rows,
          path = f["slug"] || f["id"],
          is_binary(path) and path != "",
          into: %{},
          do: {path, f}

    roots_by_channel =
      Enum.reduce(rows, %{}, fn fiber, acc ->
        path = fiber["slug"] || fiber["id"]
        host_ok? = own_host_id == nil or get_in(fiber, ["shuttle", "host"]) == own_host_id
        column = Lifecycle.column(fiber, false)

        if is_binary(path) and path != "" and host_ok? and column not in ["tempered", "discarded"] do
          case fiber_channel_key(fiber, path, by_path) do
            nil ->
              acc

            ch_key ->
              root = Tree.family(path, family_rows).family

              Map.update(acc, ch_key, [root], fn list ->
                if root in list, do: list, else: list ++ [root]
              end)
          end
        else
          acc
        end
      end)

    ordered_keys
    |> Enum.flat_map(&Map.get(roots_by_channel, &1, []))
    |> Enum.uniq()
  end

  defp fiber_channel_key(fiber, path, by_path) do
    case declared_channel(fiber) do
      nil ->
        case parent_path(path, by_path) do
          nil -> nil
          parent_p -> fiber_channel_key(by_path[parent_p], parent_p, by_path)
        end

      "misc" ->
        nil

      name ->
        "channel:" <> name
    end
  end

  defp declared_channel(fiber) when is_map(fiber) do
    case get_in(fiber, ["shuttle", "channel"]) do
      ch when is_binary(ch) ->
        trimmed = ch |> String.trim() |> String.downcase()
        if trimmed == "", do: nil, else: trimmed

      _ ->
        nil
    end
  end

  defp declared_channel(_), do: nil

  defp parent_path(path, by_path) do
    case String.split(path, "/") do
      [_] ->
        nil

      parts ->
        candidate = parts |> Enum.drop(-1) |> Enum.join("/")
        if Map.has_key?(by_path, candidate), do: candidate, else: parent_path(candidate, by_path)
    end
  end

  @doc """
  Compute desired family sessions and thread places from fibers, bindings,
  and existing places. Pure function.
  """
  def desired(inputs) when is_map(inputs) do
    fibers_input = Map.get(inputs, :fibers, [])
    family_fibers_input = Map.get(inputs, :family_fibers)
    bindings = Map.get(inputs, :bindings, %{})
    places = Map.get(inputs, :places, %{})
    views = Map.get(inputs, :views, %{})
    chosen_roots = Map.get(inputs, :chosen_roots, []) |> Enum.filter(&is_binary/1) |> Enum.uniq()
    sessions = Map.get(inputs, :sessions)
    now = Map.get(inputs, :now, DateTime.utc_now())
    grace = Map.get(inputs, :grace_seconds, @default_grace_seconds)
    base = Map.get(inputs, :pages_base, "http://127.0.0.1:4000")
    own_host_id = Map.get(inputs, :own_host_id, "local")
    fibers_loaded? = Map.get(inputs, :fibers_loaded?, true)

    rows = normalize_fiber_rows(fibers_input)

    family_rows =
      if family_fibers_input, do: normalize_fiber_rows(family_fibers_input), else: rows

    rows_by_path = fiber_uid_by_path(rows, family_rows)
    host_by_path = fiber_host_by_path(rows, family_rows)
    host_by_uid = fiber_host_by_uid(rows, family_rows)
    live_by_uid = live_family_bindings(bindings, rows_by_path, places, sessions)
    live_places = live_tracked_places(places, sessions)

    closed_verdict_uids =
      for fiber <- rows,
          uid = fiber["uid"] || fiber["id"],
          is_binary(uid) and uid != "",
          effective_column(fiber, live_by_uid[uid]) in ["tempered", "discarded"],
          into: MapSet.new(),
          do: uid

    {from_fibers, waiting_families} =
      rows
      |> Enum.reduce({%{}, MapSet.new()}, fn fiber, {acc, waiting} ->
        uid = fiber["uid"] || fiber["id"]
        path = fiber["slug"] || fiber["id"]

        if is_binary(uid) and uid != "" and is_binary(path) and path != "" and
             owned_or_tracked?(fiber, uid, own_host_id, live_by_uid, live_places) do
          live_entry = live_by_uid[uid]
          live? = live_entry != nil
          column = effective_column(fiber, live_entry)

          if column not in ["tempered", "discarded"] do
            fam = Tree.family(path, family_rows)

            waiting =
              if waiting_on_human?(fiber, column),
                do: MapSet.put(waiting, fam.family),
                else: waiting

            acc =
              if wants_place?(fiber, column, live?, live_places[uid], now, grace) do
                place = live_places[uid] || %{}

                Map.put(acc, uid, %{
                  uid: uid,
                  fiber: path,
                  family: fam.family,
                  depth: fam.depth,
                  url: Pages.url(base, uid, own_host_id),
                  asked_at: place["asked_at"]
                })
              else
                acc
              end

            {acc, waiting}
          else
            {acc, waiting}
          end
        else
          {acc, waiting}
        end
      end)

    # Every live family worker always keeps a place even if the fiber feed hasn't
    # listed it yet — unless the fiber is tempered or discarded.
    with_live =
      Enum.reduce(live_by_uid, from_fibers, fn {uid, {_name, b}}, acc ->
        cond do
          Map.has_key?(acc, uid) ->
            acc

          MapSet.member?(closed_verdict_uids, uid) ->
            acc

          true ->
            fiber_path = b["fiber"] || b["family"]
            place = live_places[uid] || %{}

            Map.put(acc, uid, %{
              uid: uid,
              fiber: fiber_path,
              family: b["family"],
              depth: b["depth"] || 0,
              url: Pages.url(base, uid, own_host_id),
              asked_at: place["asked_at"]
            })
        end
      end)

    # Keep existing live places when the fiber feed is cold, or when recently asked
    # and the fiber wasn't present in the feed (and thus not tempered/discarded).
    fiber_uids = MapSet.new(rows, &(&1["uid"] || &1["id"]))

    places_by_uid =
      Enum.reduce(live_places, with_live, fn {uid, place}, acc ->
        cond do
          Map.has_key?(acc, uid) ->
            acc

          MapSet.member?(closed_verdict_uids, uid) ->
            if on_demand_place?(place, now, grace) do
              keep_existing_place(acc, uid, place, base, own_host_id)
            else
              acc
            end

          not fibers_loaded? ->
            keep_existing_place(acc, uid, place, base, own_host_id)

          owned_elsewhere?(host_by_uid[uid], own_host_id) ->
            acc

          not MapSet.member?(fiber_uids, uid) and recently_asked?(place, now, grace) ->
            keep_existing_place(acc, uid, place, base, own_host_id)

          true ->
            acc
        end
      end)

    grouped_places =
      places_by_uid
      |> Map.values()
      |> Enum.group_by(& &1.family)

    chosen_set = MapSet.new(chosen_roots)

    active_chosen_roots =
      Enum.filter(chosen_roots, fn root ->
        root_uid = rows_by_path[root] || get_in(views, [root, "uid"])
        root_host = host_by_path[root]
        owned_elsewhere? = owned_elsewhere?(root_host, own_host_id)

        not owned_elsewhere? and
          (root_uid == nil or not MapSet.member?(closed_verdict_uids, root_uid))
      end)

    all_family_roots =
      (Map.keys(grouped_places) ++ active_chosen_roots)
      |> Enum.uniq()

    names =
      Tree.names(
        Map.get(inputs, :live_paths, []) ++
          all_family_roots ++ Enum.map(Map.values(places_by_uid), & &1.fiber)
      )

    families =
      Map.new(all_family_roots, fn root ->
        entries = Map.get(grouped_places, root, [])

        ordered =
          entries
          |> Tree.layout(names)
          |> Enum.map(fn entry ->
            entry
            |> Map.put(:window_label, Tree.display_label(entry.label))
            |> Map.delete(:label)
          end)

        waiting? = MapSet.member?(waiting_families, root)
        base_label = Tree.display_label(names[root])
        label = if waiting?, do: @waiting_mark <> base_label, else: base_label

        root_uid = rows_by_path[root] || get_in(views, [root, "uid"])
        root_host = host_by_path[root]

        view =
          if is_binary(root_uid) and root_uid != "" and
               not owned_elsewhere?(root_host, own_host_id) do
            [view_entry] = Tree.layout([%{fiber: root, depth: 0}], names)

            %{
              uid: root_uid,
              fiber: root,
              family: root,
              depth: 0,
              url: Pages.url(base, root_uid, own_host_id),
              window_label: Tree.display_label(view_entry.label)
            }
          else
            nil
          end

        {root,
         %{
           family: root,
           label: label,
           waiting?: waiting?,
           chosen?: MapSet.member?(chosen_set, root),
           view: view,
           places: ordered
         }}
      end)

    places_by_uid =
      for {_root, fam} <- families, dp <- fam.places, into: %{}, do: {dp.uid, dp}

    clear_on_demand_uids =
      if fibers_loaded? do
        for {uid, %{"on_demand" => true}} <- places,
            not MapSet.member?(closed_verdict_uids, uid),
            into: MapSet.new(),
            do: uid
      else
        MapSet.new()
      end

    %{
      families: families,
      names: names,
      places_by_uid: places_by_uid,
      chosen_roots: active_chosen_roots,
      clear_on_demand_uids: clear_on_demand_uids
    }
  end

  defp normalize_fiber_rows(list) do
    Enum.map(list || [], fn
      %{fiber: fiber} -> fiber
      fiber when is_map(fiber) -> fiber
    end)
  end

  # A live worker whose binding was created after a closed fiber's `closed_at`
  # was just reopened or resumed; keep it in flight even if the cached fiber
  # row has not refreshed from disk yet.
  defp effective_column(fiber, live_entry) do
    if binding_launched_after_close?(live_entry, fiber) do
      "in_flight"
    else
      Lifecycle.column(fiber, live_entry != nil)
    end
  end

  defp binding_launched_after_close?({_name, %{"created_at" => created_at}}, fiber)
       when is_binary(created_at) do
    created_ms = Poller.iso_to_unix_ms(created_at)
    closed_ms = Poller.iso_to_unix_ms(fiber["closed_at"] || fiber["closed-at"])

    fiber["status"] == "closed" and is_integer(created_ms) and is_integer(closed_ms) and
      created_ms > closed_ms
  end

  defp binding_launched_after_close?(_, _), do: false

  defp fiber_uid_by_path(rows, family_rows) do
    for fiber <- family_rows ++ rows,
        path = fiber["slug"] || fiber["id"],
        uid = fiber["uid"] || fiber["id"],
        is_binary(path) and path != "" and is_binary(uid) and uid != "",
        into: %{},
        do: {path, uid}
  end

  defp fiber_host_by_path(rows, family_rows) do
    for fiber <- family_rows ++ rows,
        path = fiber["slug"] || fiber["id"],
        host = get_in(fiber, ["shuttle", "host"]),
        is_binary(path) and path != "" and is_binary(host) and host != "",
        into: %{},
        do: {path, host}
  end

  defp fiber_host_by_uid(rows, family_rows) do
    for fiber <- family_rows ++ rows,
        uid = fiber["uid"] || fiber["id"],
        host = get_in(fiber, ["shuttle", "host"]),
        is_binary(uid) and uid != "" and is_binary(host) and host != "",
        into: %{},
        do: {uid, host}
  end

  defp owned_elsewhere?(host, own_host_id) do
    is_binary(own_host_id) and is_binary(host) and host != "" and host != own_host_id
  end

  defp keep_existing_place(acc, uid, place, base, own_host_id) do
    family = place["family"]
    fiber = place["fiber"] || family

    if is_binary(family) and family != "" do
      Map.put(acc, uid, %{
        uid: uid,
        fiber: fiber,
        family: family,
        depth: place["depth"] || 0,
        url: Pages.url(base, uid, own_host_id),
        asked_at: place["asked_at"]
      })
    else
      acc
    end
  end

  defp owned_or_tracked?(fiber, uid, own_host_id, live_by_uid, places) do
    fiber_host = get_in(fiber, ["shuttle", "host"])

    cond do
      own_host_id == nil -> true
      fiber_host == own_host_id -> true
      Map.has_key?(live_by_uid, uid) -> true
      owned_elsewhere?(fiber_host, own_host_id) -> false
      true -> Map.has_key?(places, uid)
    end
  end

  defp waiting_on_human?(fiber, _column) do
    fiber["status"] == "active" and is_map(get_in(fiber, ["shuttle", "ask"]))
  end

  defp wants_place?(fiber, column, live?, place, now, grace) do
    live? or
      waiting_on_human?(fiber, column) or
      recently_asked?(place, now, grace)
  end

  defp recently_asked?(%{"asked_at" => at}, now, grace) when is_binary(at) do
    case DateTime.from_iso8601(at) do
      {:ok, dt, _} -> DateTime.diff(now, dt, :second) < grace
      _ -> false
    end
  end

  defp recently_asked?(_, _, _), do: false

  defp on_demand_place?(%{"on_demand" => true} = place, now, grace),
    do: recently_asked?(place, now, grace)

  defp on_demand_place?(_, _, _), do: false

  defp live_tracked_places(places, nil), do: places || %{}

  defp live_tracked_places(places, sessions) when is_map(sessions) do
    Map.filter(places || %{}, fn {_uid, place} ->
      place_alive?(place, sessions)
    end)
  end

  defp place_alive?(%{"session_id" => sid, "window_id" => wid}, sessions)
       when is_binary(sid) and is_binary(wid) do
    case sessions[sid] do
      nil -> false
      session -> Enum.any?(session.windows, &(&1.window_id == wid))
    end
  end

  defp place_alive?(_, _), do: false

  defp live_family_bindings(bindings, rows_by_path, places, sessions) do
    places_by_win =
      for {uid, p} <- places || %{},
          is_binary(p["session_id"]) and is_binary(p["window_id"]),
          into: %{},
          do: {{p["session_id"], p["window_id"]}, uid}

    places_by_fiber =
      for {uid, p} <- places || %{},
          is_binary(p["fiber"]),
          into: %{},
          do: {p["fiber"], uid}

    Enum.reduce(bindings || %{}, %{}, fn {name, b}, acc ->
      uid = binding_uid(name, b, rows_by_path, places_by_win, places_by_fiber)

      if is_binary(b["family"]) and is_binary(uid) and binding_alive?(b, sessions) do
        Map.put(acc, uid, {name, b})
      else
        acc
      end
    end)
  end

  defp binding_alive?(_b, nil), do: true

  defp binding_alive?(b, sessions) when is_map(sessions) do
    case sessions[b["session_id"]] do
      nil -> false
      session -> Enum.any?(session.blocks, &(&1.block_id == b["block_id"]))
    end
  end

  defp binding_uid(name, b, rows_by_path, places_by_win, places_by_fiber) do
    Shuttle.ULID.from_tmux(name) ||
      b["page_uid"] ||
      (is_binary(b["fiber"]) and rows_by_path[b["fiber"]]) ||
      places_by_win[{b["session_id"], b["window_id"]}] ||
      (is_binary(b["fiber"]) and places_by_fiber[b["fiber"]]) ||
      nil
  end

  @doc """
  Compute the minimal list of actions to bring `observed` to `desired`. Pure function.

  Invariants:
  - Never touches sessions not in `observed.families`.
  - Never closes a chat block, viewer block, or non-page block.
  - Never closes a window containing any non-page block.
  - Never closes the active window of a focused session.
  - Idempotent: `plan(apply_pure(obs, plan(obs, des)), des) == []`.
  """
  def plan(observed, desired) do
    sessions = Map.get(observed, :sessions, %{})
    focused = Map.get(observed, :focused_sessions, MapSet.new())
    families = Map.get(observed, :families, %{})
    bindings = Map.get(observed, :bindings, %{})
    places = Map.get(observed, :places, %{})
    views = Map.get(observed, :views, %{})

    desired_uid_by_path =
      for {uid, dp} <- desired.places_by_uid,
          is_binary(dp.fiber),
          into: %{},
          do: {dp.fiber, uid}

    live_bindings = live_family_bindings(bindings, desired_uid_by_path, places, sessions)

    # 1. Stale family entries (session no longer exists in Rex).
    stale_family_actions =
      for {root, sid} <- Enum.sort(families),
          not Map.has_key?(sessions, sid),
          do: {:delete_family, %{family: root, session_id: sid}}

    live_families = Map.filter(families, fn {_root, sid} -> Map.has_key?(sessions, sid) end)

    # 2. Stale place entries (session or window no longer exists in Rex).
    {stale_place_actions, live_places} =
      places
      |> Enum.sort()
      |> Enum.reduce({[], %{}}, fn {uid, place}, {acts, live} ->
        sid = place["session_id"]
        wid = place["window_id"]
        session = sessions[sid]

        if session != nil and Enum.any?(session.windows, &(&1.window_id == wid)) do
          {acts, Map.put(live, uid, place)}
        else
          {acts ++ [{:delete_place, %{uid: uid, observed: place}}], live}
        end
      end)

    # 2b. Stale view entries (session or window no longer exists in Rex).
    {stale_view_actions, live_views} =
      views
      |> Enum.sort()
      |> Enum.reduce({[], %{}}, fn {root, view}, {acts, live} ->
        sid = view["session_id"]
        wid = view["window_id"]
        session = sessions[sid]

        if session != nil and Enum.any?(session.windows, &(&1.window_id == wid)) do
          {acts, Map.put(live, root, view)}
        else
          {acts ++ [{:delete_view, %{family: root, observed: view}}], live}
        end
      end)

    # 3. Desired families, Tab 1 views & places: create sessions/windows, split
    #    missing pages, record human-closed pages, update labels.
    {desired_actions, keep_pages_by_sid, keep_view_windows_by_sid} =
      desired.families
      |> Enum.sort()
      |> Enum.reduce({[], %{}, %{}}, fn {root, fam}, {acts, keep_map, view_wins_map} ->
        sid = live_families[root]
        session = sid && sessions[sid]
        fam_view = Map.get(fam, :view)

        {view_acts, view_keep_ids, view_wids, created?} =
          if fam_view != nil do
            root_dp = Enum.find(fam.places, &(&1.fiber == root))

            plan_desired_view(
              fam_view,
              root_dp,
              root,
              fam.label,
              sid,
              session,
              live_views[root],
              live_places[fam_view.uid],
              live_bindings[fam_view.uid]
            )
          else
            {[], MapSet.new(), MapSet.new(), false}
          end

        other_places =
          if fam_view != nil,
            do: Enum.reject(fam.places, &(&1.fiber == root)),
            else: fam.places

        {place_acts, place_keep_ids, _created?} =
          Enum.reduce(other_places, {[], MapSet.new(), created?}, fn dp, {f_acts, k_ids, c?} ->
            plan_desired_place(
              dp,
              root,
              fam.label,
              sid,
              session,
              live_places[dp.uid],
              live_bindings[dp.uid],
              c?,
              f_acts,
              k_ids
            )
          end)

        label_act =
          if session != nil and session.label != fam.label and not named?(session) do
            [
              {:set_label,
               %{target: :session, session_id: sid, label: fam.label, replaces: session.label}}
            ]
          else
            []
          end

        keep_ids = MapSet.union(view_keep_ids, place_keep_ids)

        keep_map =
          if sid,
            do: Map.update(keep_map, sid, keep_ids, &MapSet.union(&1, keep_ids)),
            else: keep_map

        view_wins_map =
          if is_binary(sid) and MapSet.size(view_wids) > 0,
            do: Map.update(view_wins_map, sid, view_wids, &MapSet.union(&1, view_wids)),
            else: view_wins_map

        {acts ++ view_acts ++ place_acts ++ label_act, keep_map, view_wins_map}
      end)

    # 4. Close expired place windows (only in Shuttle family sessions, never
    #    protected active windows, never Tab 1 family view windows, never
    #    windows holding non-page blocks).
    shuttle_sids = MapSet.new(Map.values(live_families))

    {close_window_actions, closing_windows_by_sid, protected_pages_by_sid} =
      live_places
      |> Enum.sort()
      |> Enum.reduce({[], %{}, %{}}, fn {uid, place}, {acts, closing, protected} ->
        sid = place["session_id"]
        wid = place["window_id"]
        view_wids = view_wins_for(keep_view_windows_by_sid, sid)

        cond do
          Map.has_key?(desired.places_by_uid, uid) ->
            {acts, closing, protected}

          MapSet.member?(view_wids, wid) ->
            # Window is still the family's Tab 1 view; drop only the expired place entry.
            {acts ++ [{:delete_place, %{uid: uid, observed: place}}], closing, protected}

          not MapSet.member?(shuttle_sids, sid) ->
            {acts, closing, protected}

          true ->
            session = sessions[sid]
            win_blocks = Enum.filter(session.blocks, &(&1.window_id == wid))

            cond do
              protected_active_window?(focused, session, wid) ->
                page_ids =
                  win_blocks
                  |> Enum.filter(&page_block?/1)
                  |> MapSet.new(& &1.block_id)

                {acts, closing, Map.update(protected, sid, page_ids, &MapSet.union(&1, page_ids))}

              Enum.any?(win_blocks, &(not page_block?(&1))) ->
                # Window holds a chat block, viewer, or human shell — never close the window.
                {acts, closing, protected}

              true ->
                act =
                  {:close_window,
                   %{
                     session_id: sid,
                     window_id: wid,
                     uid: uid,
                     family: place["family"],
                     observed: place
                   }}

                closing = Map.update(closing, sid, MapSet.new([wid]), &MapSet.put(&1, wid))
                {acts ++ [act], closing, protected}
            end
        end
      end)

    # 4b. Close expired Tab 1 view windows (families no longer desired).
    {close_view_actions, closing_windows_by_sid, protected_pages_by_sid} =
      live_views
      |> Enum.sort()
      |> Enum.reduce({[], closing_windows_by_sid, protected_pages_by_sid}, fn {root, view},
                                                                              {acts, closing,
                                                                               protected} ->
        sid = view["session_id"]
        wid = view["window_id"]
        fam = desired.families[root]

        cond do
          fam != nil and Map.get(fam, :view) != nil ->
            {acts, closing, protected}

          not MapSet.member?(shuttle_sids, sid) ->
            {acts, closing, protected}

          MapSet.member?(Map.get(closing, sid, MapSet.new()), wid) ->
            {acts ++ [{:delete_view, %{family: root, observed: view}}], closing, protected}

          true ->
            session = sessions[sid]
            win_blocks = Enum.filter(session.blocks, &(&1.window_id == wid))

            cond do
              protected_active_window?(focused, session, wid) ->
                page_ids =
                  win_blocks
                  |> Enum.filter(&page_block?/1)
                  |> MapSet.new(& &1.block_id)

                {acts, closing, Map.update(protected, sid, page_ids, &MapSet.union(&1, page_ids))}

              Enum.any?(win_blocks, &(not page_block?(&1))) ->
                {acts ++ [{:delete_view, %{family: root, observed: view}}], closing, protected}

              true ->
                act =
                  {:close_window,
                   %{
                     session_id: sid,
                     window_id: wid,
                     view_family: root,
                     family: root,
                     observed_view: view
                   }}

                closing = Map.update(closing, sid, MapSet.new([wid]), &MapSet.put(&1, wid))
                {acts ++ [act], closing, protected}
            end
        end
      end)

    # 5. Close stray/unrecorded `rexweb shuttle` page blocks in Shuttle family sessions,
    #    tracking remaining blocks per window so a protected active window is never emptied.
    {close_block_actions, closing_blocks_by_sid} =
      live_families
      |> Enum.sort()
      |> Enum.reduce({[], %{}}, fn {root, sid}, {acts, closing_b} ->
        session = sessions[sid]

        keep =
          MapSet.union(
            keep_pages_by_sid[sid] || MapSet.new(),
            protected_pages_by_sid[sid] || MapSet.new()
          )

        closing_wins = closing_windows_by_sid[sid] || MapSet.new()

        {strays, _planned} =
          Enum.reduce(session.blocks, {[], MapSet.new()}, fn block, {acc, planned} ->
            if page_block?(block) and
                 not MapSet.member?(keep, block.block_id) and
                 not MapSet.member?(closing_wins, block.window_id) and
                 not sole_block_in_protected_window?(focused, session, block, planned) do
              {acc ++ [block.block_id], MapSet.put(planned, block.block_id)}
            else
              {acc, planned}
            end
          end)

        new_acts =
          Enum.map(strays, fn bid ->
            {:close_block, %{session_id: sid, family: root, block_id: bid, reason: :stray_page}}
          end)

        closing_b = Map.put(closing_b, sid, MapSet.new(strays))
        {acts ++ new_acts, closing_b}
      end)

    # 6. Close empty Shuttle family sessions (no desired places, no remaining
    #    windows, no remaining blocks).
    close_session_actions =
      for {root, sid} <- Enum.sort(live_families),
          not Map.has_key?(desired.families, root) do
        session = sessions[sid]
        closing_wins = closing_windows_by_sid[sid] || MapSet.new()
        closing_blks = closing_blocks_by_sid[sid] || MapSet.new()

        remaining_blocks =
          Enum.reject(session.blocks, fn b ->
            MapSet.member?(closing_wins, b.window_id) or MapSet.member?(closing_blks, b.block_id)
          end)

        remaining_windows =
          Enum.filter(session.windows, fn w ->
            not MapSet.member?(closing_wins, w.window_id) and
              Enum.any?(remaining_blocks, &(&1.window_id == w.window_id))
          end)

        if remaining_windows == [] and remaining_blocks == [] do
          {:close_session, %{session_id: sid, family: root}}
        end
      end
      |> Enum.reject(&is_nil/1)

    # 7. Session ordering: applied ONLY when a Shuttle session is created or
    #    the chosen channel set changes, never on a timer.
    created_roots =
      for {:create_session, %{family: root}} <- desired_actions, do: root

    closing_sids =
      for {:close_session, %{session_id: sid}} <- close_session_actions,
          into: MapSet.new(),
          do: sid

    desired_chosen = Map.get(desired, :chosen_roots)
    observed_chosen = Map.get(observed, :chosen_roots)
    chosen_changed? = desired_chosen != nil and observed_chosen != desired_chosen

    order_actions =
      if is_list(Map.get(observed, :session_order)) and
           (created_roots != [] or chosen_changed?) do
        base_order =
          observed.session_order
          |> Enum.reject(&MapSet.member?(closing_sids, &1))

        current_order = base_order ++ Enum.map(created_roots, &{:new, &1})

        families_after =
          live_families
          |> Map.reject(fn {_root, sid} -> MapSet.member?(closing_sids, sid) end)
          |> Map.merge(Map.new(created_roots, &{&1, {:new, &1}}))

        moves =
          plan_session_order(current_order, %{
            desk_sids: List.wrap(Map.get(observed, :desk_session_id)),
            families: families_after,
            chosen_roots: desired_chosen || [],
            retained_sids: Map.get(observed, :retained_session_ids, [])
          })

        record_chosen =
          if chosen_changed?,
            do: [{:record_chosen_roots, %{chosen_roots: desired_chosen}}],
            else: []

        moves ++ record_chosen
      else
        if chosen_changed? and Map.has_key?(observed, :chosen_roots) do
          [{:record_chosen_roots, %{chosen_roots: desired_chosen}}]
        else
          []
        end
      end

    # 4c. Clear stale `on_demand` flags on live places whose fibers are no longer
    #     tempered/discarded, so a later temper/discard closes them immediately.
    clear_on_demand_uids = Map.get(desired, :clear_on_demand_uids, MapSet.new())

    desired_actions =
      Enum.map(desired_actions, fn
        {:update_place, %{uid: uid, fields: fields} = args} = act ->
          if MapSet.member?(clear_on_demand_uids, uid) do
            {:update_place, %{args | fields: Map.put(fields, "on_demand", nil)}}
          else
            act
          end

        act ->
          act
      end)

    handled_place_uids =
      for {op, %{uid: u}} <- desired_actions ++ close_window_actions,
          op in [:update_place, :delete_place, :close_window],
          is_binary(u),
          into: MapSet.new(),
          do: u

    clear_on_demand_actions =
      for {uid, %{"on_demand" => true} = place} <- Enum.sort(live_places),
          MapSet.member?(clear_on_demand_uids, uid),
          not MapSet.member?(handled_place_uids, uid) do
        {:update_place,
         %{
           uid: uid,
           observed_place: place,
           observed_binding: nil,
           binding_name: nil,
           fields: %{"on_demand" => nil}
         }}
      end

    stale_family_actions ++
      stale_place_actions ++
      stale_view_actions ++
      desired_actions ++
      close_window_actions ++
      close_view_actions ++
      clear_on_demand_actions ++
      close_block_actions ++
      close_session_actions ++
      order_actions
  end

  defp view_wins_for(map, sid), do: Map.get(map, sid, MapSet.new())

  @doc """
  Compute the minimal `:move_session` actions to order Rex's sidebar:
  1. Desk (if present)
  2. chosen channels in rail order
  3. other Shuttle family sessions (preserving relative order)
  4. human's own sessions (untouched, keeping their relative order)
  5. retained sessions (Remote Control, Hark) last (preserving relative order)

  Only Desk, Shuttle family, and retained sessions are ever moved; human
  sessions are never touched. Pure function.
  """
  def plan_session_order(current_order, opts) when is_list(current_order) and is_map(opts) do
    present = MapSet.new(current_order)

    desk_sids =
      opts |> Map.get(:desk_sids, []) |> Enum.filter(&MapSet.member?(present, &1)) |> Enum.uniq()

    families = Map.get(opts, :families, %{})
    chosen_roots = Map.get(opts, :chosen_roots, [])

    chosen_sids =
      chosen_roots
      |> Enum.map(&families[&1])
      |> Enum.filter(&(not is_nil(&1) and MapSet.member?(present, &1)))
      |> Enum.uniq()

    desk_and_chosen = MapSet.new(desk_sids ++ chosen_sids)
    all_family_sids = MapSet.new(Map.values(families))

    other_shuttle_sids =
      current_order
      |> Enum.filter(
        &(MapSet.member?(all_family_sids, &1) and not MapSet.member?(desk_and_chosen, &1))
      )
      |> Enum.uniq()

    top = desk_sids ++ chosen_sids ++ other_shuttle_sids
    top_set = MapSet.new(top)

    retained_set =
      opts
      |> Map.get(:retained_sids, [])
      |> Enum.reject(&MapSet.member?(top_set, &1))
      |> MapSet.new()

    retained_sids = Enum.filter(current_order, &MapSet.member?(retained_set, &1))

    # Move any out-of-place Desk/Shuttle sessions into 0..length(top)-1.
    {list_after_top, top_moves} =
      top
      |> Enum.with_index()
      |> Enum.reduce({current_order, []}, fn {sid, target_idx}, {list, moves} ->
        if Enum.at(list, target_idx) == sid do
          {list, moves}
        else
          next_list = move_in_list(list, sid, target_idx)
          {next_list, moves ++ [{:move_session, %{session_id: sid, index: target_idx}}]}
        end
      end)

    # Move retained sessions last if they aren't already at the tail in order.
    tail_moves =
      if retained_sids == [] or Enum.take(list_after_top, -length(retained_sids)) == retained_sids do
        []
      else
        last_idx = length(list_after_top) - 1

        Enum.map(retained_sids, fn sid ->
          {:move_session, %{session_id: sid, index: last_idx}}
        end)
      end

    top_moves ++ tail_moves
  end

  defp move_in_list(list, item, target_idx) do
    without = List.delete(list, item)
    clamped = max(0, min(target_idx, length(without)))
    List.insert_at(without, clamped, item)
  end

  defp plan_desired_view(
         view,
         root_dp,
         root,
         session_label,
         sid,
         session,
         obs_view,
         obs_place,
         binding_entry
       ) do
    existing = find_live_view_window(session, obs_view, obs_place, binding_entry)

    case existing do
      {:ok, wid, win, chat_bid, binding_name} ->
        {page_acts, keep_ids} =
          plan_view_window_page(
            view,
            root_dp,
            root,
            sid,
            session,
            wid,
            obs_view,
            obs_place,
            binding_entry,
            chat_bid,
            binding_name
          )

        label_act = label_window(sid, win, view.window_label)

        {page_acts ++ label_act, keep_ids, MapSet.new([wid]), false}

      :none ->
        if session != nil do
          act = {:new_view_window, %{session_id: sid, family: root, view: view, place: root_dp}}
          {[act], MapSet.new(), MapSet.new(), false}
        else
          act =
            {:create_session, %{family: root, label: session_label, view: view, place: root_dp}}

          {[act], MapSet.new(), MapSet.new(), true}
        end
    end
  end

  defp label_window(sid, win, label) do
    if win.label == label or named?(win) do
      []
    else
      [
        {:set_label,
         %{
           target: :window,
           session_id: sid,
           window_id: win.window_id,
           label: label,
           replaces: win.label
         }}
      ]
    end
  end

  # A label a person gave stays.
  defp named?(observed), do: Map.get(observed, :named?, false)

  defp find_live_view_window(nil, _obs_view, _obs_place, _binding_entry), do: :none

  defp find_live_view_window(session, obs_view, obs_place, binding_entry) do
    {binding_name, binding} = binding_entry || {nil, nil}

    placed_chat =
      if binding && binding["session_id"] == session.session_id do
        Enum.find(
          session.blocks,
          &(&1.block_id == binding["block_id"] and is_binary(&1.window_id))
        )
      end

    wid =
      cond do
        obs_view && obs_view["session_id"] == session.session_id &&
            Enum.any?(session.windows, &(&1.window_id == obs_view["window_id"])) ->
          obs_view["window_id"]

        obs_place && obs_place["session_id"] == session.session_id &&
            Enum.any?(session.windows, &(&1.window_id == obs_place["window_id"])) ->
          obs_place["window_id"]

        placed_chat != nil ->
          placed_chat.window_id

        true ->
          nil
      end

    case wid && Enum.find(session.windows, &(&1.window_id == wid)) do
      nil -> :none
      win -> {:ok, wid, win, placed_chat && placed_chat.block_id, binding_name}
    end
  end

  defp plan_view_window_page(
         view,
         root_dp,
         root,
         sid,
         session,
         wid,
         obs_view,
         obs_place,
         binding_entry,
         chat_bid,
         binding_name
       ) do
    binding = binding_entry && elem(binding_entry, 1)

    recorded_page_id =
      (obs_view && obs_view["page_block_id"]) ||
        (obs_place && obs_place["page_block_id"]) ||
        (binding && binding["page_block_id"])

    page_closed? =
      (is_map(obs_view) and obs_view["page_closed"] == true) or
        (is_map(obs_place) and obs_place["page_closed"] == true) or
        (is_map(binding) and binding["page_closed"] == true)

    live_page =
      recorded_page_id &&
        Enum.find(session.blocks, &(&1.block_id == recorded_page_id and &1.window_id == wid))

    cond do
      live_page != nil ->
        keep_ids = MapSet.new([live_page.block_id])

        view_act =
          if obs_view == nil do
            [
              {:record_view,
               %{
                 family: root,
                 view: %{
                   "session_id" => sid,
                   "window_id" => wid,
                   "page_block_id" => live_page.block_id,
                   "family" => root,
                   "fiber" => root,
                   "uid" => view.uid,
                   "page_closed" => false
                 }
               }}
            ]
          else
            []
          end

        place_act =
          if root_dp != nil and obs_place == nil do
            [
              {:record_place,
               %{
                 uid: root_dp.uid,
                 place: %{
                   "session_id" => sid,
                   "window_id" => wid,
                   "page_block_id" => live_page.block_id,
                   "family" => root,
                   "fiber" => root_dp.fiber,
                   "depth" => root_dp.depth,
                   "asked_at" => root_dp.asked_at,
                   "page_closed" => false
                 }
               }}
            ]
          else
            []
          end

        {view_act ++ place_act, keep_ids}

      recorded_page_id != nil ->
        view_act =
          if obs_view != nil do
            [
              {:update_view,
               %{
                 family: root,
                 observed_view: obs_view,
                 fields: %{"page_block_id" => nil, "page_closed" => true}
               }}
            ]
          else
            []
          end

        place_act =
          if obs_place != nil or (binding_name != nil and binding != nil) do
            [
              {:update_place,
               %{
                 uid: view.uid,
                 observed_place: obs_place,
                 observed_binding: binding,
                 binding_name: binding_name,
                 fields: %{"page_block_id" => nil, "page_closed" => true}
               }}
            ]
          else
            []
          end

        {view_act ++ place_act, MapSet.new()}

      page_closed? ->
        {[], MapSet.new()}

      is_binary(chat_bid) ->
        act =
          {:new_split,
           %{
             session_id: sid,
             window_id: wid,
             anchor_id: chat_bid,
             uid: view.uid,
             url: view.url,
             family: root,
             fiber: root,
             depth: 0,
             asked_at: root_dp && root_dp.asked_at,
             binding_name: binding_name,
             observed_binding: binding,
             record_view?: true,
             record_place?: root_dp != nil
           }}

        {[act], MapSet.new()}

      true ->
        {[], MapSet.new()}
    end
  end

  defp plan_desired_place(
         dp,
         root,
         session_label,
         sid,
         session,
         place,
         binding_entry,
         created?,
         acts,
         keep_ids
       ) do
    existing = find_live_window(session, place, binding_entry)

    case existing do
      {:ok, wid, win, chat_bid, binding_name} ->
        {page_acts, keep_ids} =
          plan_window_page(
            dp,
            root,
            sid,
            session,
            wid,
            place,
            binding_entry,
            chat_bid,
            binding_name,
            keep_ids
          )

        label_act = label_window(sid, win, dp.window_label)

        {acts ++ page_acts ++ label_act, keep_ids, created?}

      :none ->
        cond do
          session != nil ->
            act = {:new_window, %{session_id: sid, family: root, place: dp}}
            {acts ++ [act], keep_ids, created?}

          created? ->
            act = {:new_window, %{session_id: {:new, root}, family: root, place: dp}}
            {acts ++ [act], keep_ids, true}

          true ->
            act = {:create_session, %{family: root, label: session_label, place: dp}}
            {acts ++ [act], keep_ids, true}
        end
    end
  end

  defp find_live_window(nil, _place, _binding_entry), do: :none

  defp find_live_window(session, place, binding_entry) do
    {binding_name, binding} = binding_entry || {nil, nil}

    placed_chat =
      if binding && binding["session_id"] == session.session_id do
        Enum.find(
          session.blocks,
          &(&1.block_id == binding["block_id"] and is_binary(&1.window_id))
        )
      end

    wid =
      cond do
        place && place["session_id"] == session.session_id &&
            Enum.any?(session.windows, &(&1.window_id == place["window_id"])) ->
          place["window_id"]

        placed_chat != nil ->
          placed_chat.window_id

        true ->
          nil
      end

    case wid && Enum.find(session.windows, &(&1.window_id == wid)) do
      nil -> :none
      win -> {:ok, wid, win, placed_chat && placed_chat.block_id, binding_name}
    end
  end

  defp plan_window_page(
         dp,
         root,
         sid,
         session,
         wid,
         place,
         binding_entry,
         chat_bid,
         binding_name,
         keep_ids
       ) do
    binding = binding_entry && elem(binding_entry, 1)
    recorded_page_id = (place && place["page_block_id"]) || (binding && binding["page_block_id"])

    page_closed? =
      (is_map(place) and place["page_closed"] == true) or
        (is_map(binding) and binding["page_closed"] == true)

    live_page =
      recorded_page_id &&
        Enum.find(session.blocks, &(&1.block_id == recorded_page_id and &1.window_id == wid))

    cond do
      live_page != nil ->
        keep_ids = MapSet.put(keep_ids, live_page.block_id)

        record_act =
          if place == nil do
            [
              {:record_place,
               %{
                 uid: dp.uid,
                 place: %{
                   "session_id" => sid,
                   "window_id" => wid,
                   "page_block_id" => live_page.block_id,
                   "family" => root,
                   "fiber" => dp.fiber,
                   "depth" => dp.depth,
                   "asked_at" => dp.asked_at,
                   "page_closed" => false
                 }
               }}
            ]
          else
            []
          end

        {record_act, keep_ids}

      recorded_page_id != nil ->
        # The human closed the page block; record `page_closed: true` and do not re-add it.
        act =
          {:update_place,
           %{
             uid: dp.uid,
             observed_place: place,
             observed_binding: binding,
             binding_name: binding_name,
             fields: %{"page_block_id" => nil, "page_closed" => true}
           }}

        {[act], keep_ids}

      page_closed? ->
        {[], keep_ids}

      is_binary(chat_bid) ->
        act =
          {:new_split,
           %{
             session_id: sid,
             window_id: wid,
             anchor_id: chat_bid,
             uid: dp.uid,
             url: dp.url,
             family: root,
             fiber: dp.fiber,
             depth: dp.depth,
             asked_at: dp.asked_at,
             binding_name: binding_name,
             observed_binding: binding
           }}

        {[act], keep_ids}

      true ->
        {[], keep_ids}
    end
  end

  defp protected_active_window?(focused, session, wid) do
    MapSet.member?(focused, session.session_id) and session.active_window_id == wid
  end

  defp sole_block_in_protected_window?(focused, session, block, planned_closed) do
    is_binary(block.window_id) and
      protected_active_window?(focused, session, block.window_id) and
      Enum.count(session.blocks, fn b ->
        b.window_id == block.window_id and not MapSet.member?(planned_closed, b.block_id)
      end) <= 1
  end

  defp page_block?(%{label: label}), do: label == Pages.label()
  defp page_block?(%{"label" => label}), do: label == Pages.label()
  defp page_block?(_), do: false

  @doc """
  Purely apply `actions` to an `observed` state. Used to test planner
  properties (idempotence and safety invariants) without I/O.
  """
  def apply_pure(observed, actions) do
    {result, _meta} =
      Enum.reduce(actions, {observed, %{next_id: 1, created: %{}}}, fn action, {obs, meta} ->
        apply_pure_one(action, obs, meta)
      end)

    result
  end

  defp apply_pure_one({:delete_family, %{family: root}}, obs, meta) do
    {update_in(obs, [:families], &Map.delete(&1 || %{}, root)), meta}
  end

  defp apply_pure_one({:delete_place, %{uid: uid}}, obs, meta) do
    {update_in(obs, [:places], &Map.delete(&1 || %{}, uid)), meta}
  end

  defp apply_pure_one({:delete_view, %{family: root}}, obs, meta) do
    {update_in(obs, [:views], &Map.delete(&1 || %{}, root)), meta}
  end

  defp apply_pure_one({:record_place, %{uid: uid, place: place}}, obs, meta) do
    {put_in(obs, [:places, uid], place), meta}
  end

  defp apply_pure_one({:record_view, %{family: root, view: view}}, obs, meta) do
    obs = Map.put_new(obs, :views, %{})
    {put_in(obs, [:views, root], view), meta}
  end

  defp apply_pure_one({:update_view, %{family: root, fields: fields}}, obs, meta) do
    obs =
      if get_in(obs, [:views, root]) do
        update_in(obs, [:views, root], &merge_fields(&1, fields))
      else
        obs
      end

    {obs, meta}
  end

  defp apply_pure_one({:record_chosen_roots, %{chosen_roots: roots}}, obs, meta) do
    {Map.put(obs, :chosen_roots, roots), meta}
  end

  defp apply_pure_one({:move_session, %{session_id: sid_ref, index: idx}}, obs, meta) do
    sid = resolve_sid(sid_ref, meta.created)

    obs =
      if is_list(obs[:session_order]) do
        Map.update!(obs, :session_order, &move_in_list(&1, sid, idx))
      else
        obs
      end

    {obs, meta}
  end

  defp apply_pure_one(
         {:update_place, %{uid: uid, binding_name: bname, fields: fields}},
         obs,
         meta
       ) do
    obs =
      if get_in(obs, [:places, uid]) do
        update_in(obs, [:places, uid], &merge_fields(&1, fields))
      else
        obs
      end

    obs =
      if bname && get_in(obs, [:bindings, bname]) do
        update_in(obs, [:bindings, bname], &merge_fields(&1, fields))
      else
        obs
      end

    {obs, meta}
  end

  defp apply_pure_one({:create_session, %{family: root, label: label} = args}, obs, meta) do
    n = meta.next_id
    sid = "session:sim-#{n}"
    wid = "window:sim-#{n}"
    bid = "block:sim-page-#{n}"
    view = Map.get(args, :view)
    dp = Map.get(args, :place)
    win_label = (view && view.window_label) || (dp && dp.window_label) || ""

    session = %{
      session_id: sid,
      label: label,
      active_window_id: wid,
      windows: [%{window_id: wid, label: win_label, block_ids: [bid]}],
      blocks: [%{block_id: bid, label: Pages.label(), window_id: wid, placement: "placed"}]
    }

    obs =
      obs
      |> put_in([:sessions, sid], session)
      |> put_in([:families, root], sid)

    obs =
      if view != nil do
        obs
        |> Map.put_new(:views, %{})
        |> put_in([:views, root], view_record(sid, wid, bid, view))
      else
        obs
      end

    obs =
      if dp != nil do
        put_in(obs, [:places, dp.uid], place_record(sid, wid, bid, dp))
      else
        obs
      end

    obs =
      if is_list(obs[:session_order]) do
        Map.update!(obs, :session_order, &(&1 ++ [sid]))
      else
        obs
      end

    {obs, %{meta | next_id: n + 1, created: Map.put(meta.created, root, sid)}}
  end

  defp apply_pure_one(
         {:new_view_window, %{session_id: sid_ref, family: root, view: view} = args},
         obs,
         meta
       ) do
    sid = resolve_sid(sid_ref, meta.created)
    dp = Map.get(args, :place)
    n = meta.next_id
    wid = "window:sim-#{n}"
    bid = "block:sim-page-#{n}"

    win = %{window_id: wid, label: view.window_label, block_ids: [bid]}
    blk = %{block_id: bid, label: Pages.label(), window_id: wid, placement: "placed"}

    obs =
      obs
      |> update_in([:sessions, sid, :windows], &[win | &1])
      |> update_in([:sessions, sid, :blocks], &(&1 ++ [blk]))
      |> Map.put_new(:views, %{})
      |> put_in([:views, root], view_record(sid, wid, bid, view))

    obs =
      if dp != nil do
        put_in(obs, [:places, dp.uid], place_record(sid, wid, bid, dp))
      else
        obs
      end

    {obs, %{meta | next_id: n + 1}}
  end

  defp apply_pure_one({:new_window, %{session_id: sid_ref, family: root, place: dp}}, obs, meta) do
    sid = resolve_sid(sid_ref, meta.created)
    n = meta.next_id
    wid = "window:sim-#{n}"
    bid = "block:sim-page-#{n}"

    win = %{window_id: wid, label: dp.window_label, block_ids: [bid]}
    blk = %{block_id: bid, label: Pages.label(), window_id: wid, placement: "placed"}

    place = %{
      "session_id" => sid,
      "window_id" => wid,
      "page_block_id" => bid,
      "family" => root,
      "fiber" => dp.fiber,
      "depth" => dp.depth,
      "asked_at" => dp.asked_at,
      "page_closed" => false
    }

    obs =
      obs
      |> update_in([:sessions, sid, :windows], &(&1 ++ [win]))
      |> update_in([:sessions, sid, :blocks], &(&1 ++ [blk]))
      |> put_in([:places, dp.uid], place)

    {obs, %{meta | next_id: n + 1}}
  end

  defp apply_pure_one(
         {:new_split,
          %{
            session_id: sid,
            window_id: wid,
            uid: uid,
            family: root,
            fiber: fiber,
            depth: depth,
            asked_at: asked_at,
            binding_name: bname
          } = args},
         obs,
         meta
       ) do
    n = meta.next_id
    bid = "block:sim-page-#{n}"
    blk = %{block_id: bid, label: Pages.label(), window_id: wid, placement: "placed"}

    place = %{
      "session_id" => sid,
      "window_id" => wid,
      "page_block_id" => bid,
      "family" => root,
      "fiber" => fiber,
      "depth" => depth,
      "asked_at" => asked_at,
      "page_closed" => false
    }

    obs =
      obs
      |> update_in([:sessions, sid, :blocks], &(&1 ++ [blk]))
      |> update_in([:sessions, sid, :windows], fn wins ->
        Enum.map(wins, fn w ->
          if w.window_id == wid, do: %{w | block_ids: w.block_ids ++ [bid]}, else: w
        end)
      end)

    obs =
      if Map.get(args, :record_place?, true) do
        put_in(obs, [:places, uid], place)
      else
        obs
      end

    obs =
      if Map.get(args, :record_view?, false) do
        obs
        |> Map.put_new(:views, %{})
        |> put_in([:views, root], %{
          "session_id" => sid,
          "window_id" => wid,
          "page_block_id" => bid,
          "family" => root,
          "fiber" => fiber,
          "uid" => uid,
          "page_closed" => false
        })
      else
        obs
      end

    obs =
      if bname && get_in(obs, [:bindings, bname]) do
        put_in(obs, [:bindings, bname, "page_block_id"], bid)
      else
        obs
      end

    {obs, %{meta | next_id: n + 1}}
  end

  defp apply_pure_one({:close_block, %{session_id: sid, block_id: bid}}, obs, meta) do
    drop_page = fn
      %{"page_block_id" => ^bid} = entry -> Map.delete(entry, "page_block_id")
      entry -> entry
    end

    obs =
      obs
      |> update_in([:sessions, sid, :blocks], &Enum.reject(&1, fn b -> b.block_id == bid end))
      |> update_in([:sessions, sid, :windows], fn wins ->
        wins
        |> Enum.map(&%{&1 | block_ids: List.delete(&1.block_ids, bid)})
        |> Enum.reject(&(&1.block_ids == []))
      end)
      |> update_in([:bindings], fn m -> Map.new(m || %{}, fn {k, v} -> {k, drop_page.(v)} end) end)
      |> update_in([:places], fn m -> Map.new(m || %{}, fn {k, v} -> {k, drop_page.(v)} end) end)
      |> update_in([:views], fn m -> Map.new(m || %{}, fn {k, v} -> {k, drop_page.(v)} end) end)

    {obs, meta}
  end

  defp apply_pure_one({:close_window, %{session_id: sid, window_id: wid} = args}, obs, meta) do
    obs =
      obs
      |> update_in([:sessions, sid, :windows], &Enum.reject(&1, fn w -> w.window_id == wid end))
      |> update_in([:sessions, sid, :blocks], &Enum.reject(&1, fn b -> b.window_id == wid end))

    obs =
      if uid = Map.get(args, :uid),
        do: update_in(obs, [:places], &Map.delete(&1 || %{}, uid)),
        else: obs

    obs =
      if root = Map.get(args, :view_family),
        do: update_in(obs, [:views], &Map.delete(&1 || %{}, root)),
        else: obs

    {obs, meta}
  end

  defp apply_pure_one({:close_session, %{session_id: sid, family: root}}, obs, meta) do
    obs =
      obs
      |> update_in([:sessions], &Map.delete(&1, sid))
      |> update_in([:families], &Map.delete(&1 || %{}, root))
      |> update_in([:views], &Map.delete(&1 || %{}, root))

    obs =
      if is_list(obs[:session_order]),
        do: Map.update!(obs, :session_order, &List.delete(&1, sid)),
        else: obs

    {obs, meta}
  end

  defp apply_pure_one({:set_label, %{target: :session, session_id: sid, label: label}}, obs, meta) do
    {put_in(obs, [:sessions, sid, :label], label), meta}
  end

  defp apply_pure_one(
         {:set_label, %{target: :window, session_id: sid, window_id: wid, label: label}},
         obs,
         meta
       ) do
    obs =
      update_in(obs, [:sessions, sid, :windows], fn wins ->
        Enum.map(wins, fn w -> if w.window_id == wid, do: %{w | label: label}, else: w end)
      end)

    {obs, meta}
  end

  defp resolve_sid({:new, root}, created), do: Map.fetch!(created, root)
  defp resolve_sid(sid, _created), do: sid

  defp merge_fields(map, fields) do
    Enum.reduce(fields, map, fn
      {k, nil}, acc -> Map.delete(acc, k)
      {k, v}, acc -> Map.put(acc, k, v)
    end)
  end

  @doc false
  def place_record(sid, wid, bid, dp) do
    %{
      "session_id" => sid,
      "window_id" => wid,
      "page_block_id" => bid,
      "family" => dp.family,
      "fiber" => dp.fiber,
      "depth" => dp.depth,
      "asked_at" => dp.asked_at,
      "page_closed" => false
    }
  end

  @doc false
  def view_record(sid, wid, bid, view) do
    %{
      "session_id" => sid,
      "window_id" => wid,
      "page_block_id" => bid,
      "family" => view.family,
      "fiber" => view.fiber,
      "uid" => view.uid,
      "page_closed" => false
    }
  end
end
