defmodule Shuttle.Terminal.RexTree do
  @moduledoc "Constitution families and best-effort projection onto Rex sessions and windows."

  require Logger
  alias Shuttle.{Rex, SessionLedger, Terminal}
  alias Shuttle.Terminal.RexBindings, as: Bindings

  @doc "The family of the fiber at path `fiber` among `fibers`: its topmost constitution ancestor, resting or not, and its depth below it."
  def family(fiber, fibers) do
    ancestors =
      fibers
      |> Enum.filter(fn row ->
        path = row["slug"] || row["id"]
        is_binary(path) and String.starts_with?(fiber, path <> "/") and constitution?(row)
      end)
      |> Enum.map(&(&1["slug"] || &1["id"]))
      |> Enum.uniq()
      |> Enum.sort_by(&length(String.split(&1, "/")))

    %{fiber: fiber, family: List.first(ancestors) || fiber, depth: length(ancestors)}
  end

  defp constitution?(row), do: is_map(row["shuttle"])

  @doc """
  Resolve a fiber's family, with its `uid` when it has one. A constitution's
  ancestors that count are constitutions too, so the Poller's cache of every
  Shuttle fiber in the stores answers without reading them; a fiber that cache
  doesn't hold, or a cold cache, reads the stores' listing instead. An
  unreadable tree cannot authorize a different family.
  """
  def resolve(fiber, opts \\ [])
  def resolve(nil, _opts), do: {:ok, nil}

  def resolve(fiber, opts) do
    cached = cached_rows(opts)

    if row = find(cached, fiber) do
      {:ok, resolved(fiber, row, cached)}
    else
      stores = if opts[:felt_store], do: [felt_stores: [opts[:felt_store]]], else: []

      with {:ok, %{fibers: entries}} <- Shuttle.FiberDocuments.list(stores) do
        rows = Enum.map(entries, & &1.fiber)
        {:ok, resolved(fiber, find(rows, fiber), rows)}
      end
    end
  end

  @doc "The Shuttle fibers the Poller last listed in the stores (only `opts[:felt_store]`'s when given), or `[]` while it has none."
  def cached_rows(opts \\ []) do
    case Shuttle.Poller.shuttle_fibers() do
      {:ok, entries} ->
        for %{fiber: fiber} = entry <- entries,
            opts[:felt_store] in [nil, entry[:felt_store]],
            do: fiber

      {:error, _} ->
        []
    end
  end

  defp find(rows, fiber),
    do: Enum.find(rows, &((&1["slug"] || &1["id"]) == fiber or &1["id"] == fiber))

  defp resolved(fiber, row, rows) do
    path = if row, do: row["slug"] || row["id"], else: fiber
    Map.put(family(path, rows), :uid, row && row["uid"])
  end

  # Leaves that say what kind of thread this is and not which one.
  @generic_leaves ["orchestrator"]

  @doc """
  The name Rex shows for each of the fiber paths `paths`, no two alike: the
  shortest end of the path that no other one ends in. A generic leaf gives way
  to its parent (`unions/shapes/orchestrator` is `shapes`) unless another path
  could be read that way, and then takes a parent segment along
  (`shapes/orchestrator`).
  """
  def names(paths) do
    paths = Enum.uniq(paths)
    parents = paths |> Enum.map(&generic_parent/1) |> Enum.reject(&is_nil/1)
    ends = paths |> Enum.flat_map(&ends/1) |> Enum.frequencies()
    parent_ends = parents |> Enum.flat_map(&ends/1) |> Enum.frequencies()

    Map.new(paths, fn path ->
      own = Enum.filter(ends(path), &(ends[&1] == 1))

      name =
        case generic_parent(path) do
          nil ->
            List.first(own)

          parent ->
            Enum.find(ends(parent), &(ends[&1] == nil and parent_ends[&1] == 1)) ||
              Enum.find(own, &String.contains?(&1, "/"))
        end

      {path, name || path}
    end)
  end

  @doc "Every name `names/1` could give `path`, whatever else is live."
  def readings(path) do
    parent = generic_parent(path)
    ends(path) ++ if(parent, do: ends(parent), else: [])
  end

  # The ends of a path, shortest first.
  defp ends(path) do
    path
    |> String.split("/")
    |> Enum.reverse()
    |> Enum.scan(fn segment, tail -> segment <> "/" <> tail end)
  end

  defp generic_parent(path) do
    case path |> String.split("/") |> Enum.split(-1) do
      {[_ | _] = parent, [leaf]} when leaf in @generic_leaves -> Enum.join(parent, "/")
      _ -> nil
    end
  end

  @doc "The fiber paths `rex.json` holds: its workers, viewers and places, and the families they stand in."
  def live_paths(doc) do
    entries =
      for kind <- ["bindings", "viewers", "places"], {_, b} <- doc[kind] || %{}, do: b["fiber"]

    (entries ++ Map.keys(doc["families"] || %{}) ++ Map.keys(doc["views"] || %{}))
    |> Enum.filter(&(is_binary(&1) and &1 != ""))
    |> Enum.uniq()
  end

  @doc "The Rex session label a worker's family session carries, or nil when it has no family binding."
  def worker_session_label(name) do
    case Bindings.read() do
      {:ok, %{"bindings" => %{^name => %{"family" => family}}} = doc} when is_binary(family) ->
        names([family | live_paths(doc)])[family]

      _ ->
        nil
    end
  end

  @doc """
  Move `rex.json` to where the fiber tree holds its fibers now, matched by uid:
  a renamed or moved fiber's worker, viewer, place and view take its new path,
  and a renamed family root takes its session along. A fiber moved out of its
  family keeps the family it was launched in. `true` when anything moved.
  """
  def follow(rows \\ cached_rows()) do
    with [_ | _] <- rows,
         {:ok, doc} <- Bindings.read(),
         false <- followed(doc, rows) == doc,
         :ok <- Bindings.rewrite(&followed(&1, rows)) do
      true
    else
      _ -> false
    end
  end

  defp followed(doc, rows) do
    paths =
      for row <- rows,
          uid = row["uid"],
          path = row["slug"] || row["id"],
          is_binary(uid) and is_binary(path),
          reduce: %{},
          do: (acc -> Map.update(acc, uid, [path], &[path | &1]))

    now = fn uid, path ->
      case paths[uid] do
        [first | _] = held -> if path in held, do: path, else: first
        nil -> path
      end
    end

    entries =
      for kind <- ["bindings", "viewers", "places"],
          {key, b} <- doc[kind] || %{},
          is_binary(b["fiber"]),
          do: {kind, key, b, entry_uid(kind, key, b, doc)}

    root_uids =
      Map.merge(
        for(
          {_, _, %{"fiber" => path, "family" => path}, uid} <- entries,
          into: %{},
          do: {path, uid}
        ),
        for({root, %{"uid" => uid}} <- doc["views"] || %{}, into: %{}, do: {root, uid})
      )

    families = doc["families"] || %{}

    renamed =
      for {root, uid} <- root_uids,
          new = now.(uid, root),
          new != root and not Map.has_key?(families, new) and family(new, rows).family == new,
          into: %{},
          do: {root, new}

    root_of = &Map.get(renamed, &1, &1)
    rekey = &Map.new(&1, fn {root, value} -> {root_of.(root), value} end)

    doc =
      Enum.reduce(entries, doc, fn {kind, key, b, uid}, doc ->
        moved = move(b, now.(uid, b["fiber"]), root_of.(b["family"]), rows)
        if moved == b, do: doc, else: put_in(doc, [kind, key], moved)
      end)

    if renamed == %{} do
      doc
    else
      views =
        for {root, view} <- doc["views"] || %{},
            new = root_of.(root),
            into: %{},
            do: {new, if(new == root, do: view, else: %{view | "fiber" => new, "family" => new})}

      Map.merge(doc, %{"families" => rekey.(families), "views" => views})
    end
  end

  defp move(%{"fiber" => fiber, "family" => root} = b, fiber, root, _rows), do: b

  defp move(b, fiber, root, rows) do
    b = Map.put(b, "fiber", fiber)

    case family(fiber, rows) do
      %{family: ^root, depth: depth} -> Map.merge(b, %{"family" => root, "depth" => depth})
      _ when is_binary(root) -> Map.put(b, "family", root)
      _ -> b
    end
  end

  defp entry_uid("places", uid, _, _), do: uid

  defp entry_uid(_, name, b, doc) do
    Shuttle.ULID.from_tmux(name |> String.split("@") |> hd()) || b["page_uid"] ||
      Enum.find_value(doc["places"] || %{}, fn {uid, place} ->
        if is_binary(b["window_id"]) and
             {place["session_id"], place["window_id"]} == {b["session_id"], b["window_id"]},
           do: uid
      end)
  end

  @doc """
  Order tabs by fiber path, with deterministic ties; label each by its name in
  `names` (`names/1` over every live path), indented by constitution depth.
  """
  def layout(entries, names) do
    entries
    |> Enum.sort_by(
      &{String.split(&1.fiber, "/"), Map.get(&1, :suffix, ""), Map.get(&1, :window_id, "")}
    )
    |> Enum.map(fn entry ->
      depth = Map.get(entry, :depth, 0)
      prefix = if depth == 0, do: "", else: String.duplicate("\u2003", depth - 1) <> "└ "

      Map.put(
        entry,
        :label,
        prefix <> Map.fetch!(names, entry.fiber) <> Map.get(entry, :suffix, "")
      )
    end)
  end

  @doc "Resolve a worker's path from structural ledger identity, never its display label."
  def fiber_for(name) do
    case SessionLedger.latest_for_terminal(name) do
      %{"fiber" => fiber} -> fiber
      nil -> nil
    end
  end

  def fiber_for(name, records) do
    uid = Shuttle.ULID.from_tmux(name)

    records
    |> Enum.reverse()
    |> Enum.filter(&is_map/1)
    |> Enum.find_value(fn row ->
      session = if is_binary(row["session"]), do: row["session"], else: ""

      if is_binary(row["fiber"]) and row["fiber"] != "" and
           (row["tmux"] == name or
              (uid != nil and row["uid"] == uid) or
              name == "resume-" <> session) do
        row["fiber"]
      end
    end)
  end

  @doc """
  Follow the fibers to their current paths, retire empty family sessions,
  relabel Rex's sessions and windows to the fiber tree, and ask `Shuttle.RexView` to reconcile the workers' pages. Display
  only: a failed projection cannot invalidate a successful terminal mutation.
  """
  def refresh(runner) do
    result =
      Terminal.with_lock({__MODULE__, :projection}, fn ->
        follow()

        with :ok <- Shuttle.Terminal.Rex.sweep(runner),
             {:ok, doc} <- Bindings.read(),
             {:ok, sessions} <- Rex.sessions(runner),
             {:ok, entries} <- live_entries(runner, doc, sessions) do
          names = names(Enum.map(entries, & &1.fiber) ++ live_paths(doc))
          project(runner, doc, layout(entries, names), names, sessions)
        end
      end)

    case result do
      :ok -> :ok
      {:error, reason} -> Logger.warning("Rex fiber tree refresh failed: #{inspect(reason)}")
    end

    Shuttle.RexView.reconcile_pages()
    :ok
  end

  defp live_entries(runner, doc, sessions) do
    ids = MapSet.new(sessions, & &1["session_id"])

    workers =
      for {name, b} <- doc["bindings"],
          fiber = b["fiber"] || resolve_fiber(name, b),
          is_binary(fiber) and fiber != "",
          do: Map.merge(b, %{"fiber" => fiber, "suffix" => "", "name" => name})

    viewers = Map.values(doc["viewers"] || %{})

    Enum.reduce_while(workers ++ viewers, {:ok, []}, fn b, {:ok, acc} ->
      if MapSet.member?(ids, b["session_id"]) do
        case Rex.blocks(runner, b["session_id"]) do
          {:ok, blocks} ->
            if Enum.any?(blocks, &(&1["block_id"] == b["block_id"])) and
                 is_binary(b["fiber"]) and b["fiber"] != "" do
              block = Enum.find(blocks, &(&1["block_id"] == b["block_id"]))

              root =
                b["family"] ||
                  Enum.find_value(doc["families"] || %{}, fn {root, sid} ->
                    if sid == b["session_id"], do: root
                  end)

              depth =
                case b["depth"] do
                  nil ->
                    case resolve(b["fiber"]) do
                      {:ok, %{depth: depth}} -> depth
                      _ -> 0
                    end

                  depth ->
                    depth
                end

              entry = %{
                fiber: b["fiber"],
                session_id: b["session_id"],
                window_id: block["window_id"],
                block_id: b["block_id"],
                block_label: block["label"],
                name: b["name"],
                family: root,
                depth: depth,
                suffix: b["suffix"] || ""
              }

              {:cont, {:ok, [entry | acc]}}
            else
              {:cont, {:ok, acc}}
            end

          {:error, :not_found} ->
            {:cont, {:ok, acc}}

          error ->
            {:halt, error}
        end
      else
        {:cont, {:ok, acc}}
      end
    end)
  end

  defp resolve_fiber(name, binding) do
    fiber = fiber_for(name)
    Bindings.put_fiber(name, fiber, binding)
    fiber
  end

  defp project(runner, doc, entries, names, sessions) do
    labels = Map.new(sessions, &{&1["session_id"], &1["label"]})

    entries
    |> Enum.group_by(& &1.session_id)
    |> Enum.reduce_while(:ok, fn {sid, windows}, :ok ->
      # A binding without a family keeps its physical placement; its session
      # shows its fiber's name.
      label = display_label(names[hd(windows).family || hd(windows).fiber])

      pages_on? = match?({:ok, _}, Shuttle.Host.pages())

      result =
        with {:ok, view} <- Rex.windows(runner, sid),
             seen = Map.new(view, &{&1["window_id"], &1["label"]}),
             {:ok, named} <- Bindings.see_labels(doc, sid, Map.put(seen, sid, labels[sid])),
             {:ok, _} <-
               if(pages_on? or label == labels[sid] or sid in named,
                 do: {:ok, %{}},
                 else: set_label(runner, sid, sid, label, labels[sid])
               ),
             :ok <- relabel_windows(runner, sid, windows, seen, named),
             :ok <- relabel_blocks(runner, sid, windows) do
          if pages_on? do
            :ok
          else
            desired = windows |> Enum.map(& &1.window_id) |> Enum.reject(&is_nil/1) |> Enum.uniq()
            current = Enum.map(view, & &1["window_id"])

            if desired == Enum.take(current, -length(desired)) do
              :ok
            else
              each(desired, fn wid ->
                Rex.call(runner, "session.move_window", %{"window_id" => wid}, session: sid)
              end)
            end
          end
        end

      case result do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  # A resumed conversation's pane names its fiber; a worker's keeps its recovery index.
  defp relabel_blocks(runner, sid, entries) do
    each(Enum.filter(entries, &is_binary(&1.name)), fn e ->
      label = Shuttle.Terminal.Rex.block_label(e.name, e.fiber)

      if e.block_label == label,
        do: {:ok, %{}},
        else:
          Rex.call(
            runner,
            "session.set_block_label",
            %{"block_id" => e.block_id, "label" => label},
            session: sid
          )
    end)
  end

  defp relabel_windows(runner, sid, entries, labels, named) do
    each(Enum.filter(entries, &is_binary(&1.window_id)), fn e ->
      label = display_label(e.label, e.suffix)

      if labels[e.window_id] == label or e.window_id in named,
        do: {:ok, %{}},
        else: set_label(runner, sid, e.window_id, label, labels[e.window_id])
    end)
  end

  @doc """
  Give a session (`id` is `sid`) or one of its windows its label. `rex.json`
  records it first, beside the label it replaces, so a name neither of them
  explains is a person's (`RexBindings.see_labels/3`).
  """
  def set_label(runner, sid, id, label, replaced) do
    with :ok <- Bindings.give_label(sid, id, label, replaced) do
      if id == sid,
        do: Rex.call(runner, "session.set_label", %{"label" => label}, session: sid),
        else:
          Rex.call(runner, "session.set_window_label", %{"window_id" => id, "label" => label},
            session: sid
          )
    end
  end

  def display_label(label, suffix \\ "") do
    # Rex trims leading whitespace; a word joiner protects the em spaces.
    label = if String.starts_with?(label, "\u2003"), do: "\u2060" <> label, else: label
    compact(label, suffix)
  end

  defp compact(label, suffix) do
    if String.length(label) <= 127 do
      label
    else
      hash = :crypto.hash(:sha256, label) |> Base.encode16(case: :lower) |> String.slice(0, 16)

      suffix =
        if String.length(suffix) > 64,
          do: String.slice(suffix, 0, 47) <> "~" <> hash,
          else: suffix

      String.slice(label, 0, 110 - String.length(suffix)) <> "~" <> hash <> suffix
    end
  end

  defp each(entries, fun) do
    Enum.reduce_while(entries, :ok, fn entry, :ok ->
      case fun.(entry) do
        {:ok, _} -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end
end
