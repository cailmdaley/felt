defmodule Shuttle.Terminal.RexBindings do
  @moduledoc "Daemon-owned Rex addresses, atomically persisted under a shared terminal lock."

  def path, do: Path.join([Shuttle.data_dir(), "terminals", "rex.json"])

  def read, do: load(Shuttle.RuntimeDocuments.read(path()))

  defp read_fresh, do: load(Shuttle.FS.read(path()))

  defp load(result) do
    case result do
      {:ok, json} -> decode(json)
      {:error, :enoent} -> {:ok, %{"version" => 1, "server" => nil, "bindings" => %{}}}
      {:error, reason} -> {:error, reason}
    end
  end

  def set_instance(instance) do
    update(&Map.put(&1, "instance", instance))
  end

  def put(name, binding, server) when is_binary(server) do
    update(fn doc ->
      bindings = if doc["server"] in [nil, server], do: doc["bindings"], else: %{}

      bindings =
        Map.reject(bindings, fn {old_name, old} ->
          old_name != name and old["session_id"] == binding["session_id"] and
            old["block_id"] == binding["block_id"]
        end)

      viewers = if doc["server"] in [nil, server], do: doc["viewers"] || %{}, else: %{}
      places = if doc["server"] in [nil, server], do: doc["places"] || %{}, else: %{}
      views = if doc["server"] in [nil, server], do: doc["views"] || %{}, else: %{}

      Map.merge(doc, %{
        "server" => server,
        "bindings" => Map.put(bindings, name, binding),
        "viewers" => viewers,
        "families" => if(doc["server"] in [nil, server], do: doc["families"] || %{}, else: %{}),
        "places" => places,
        "views" => views
      })
      |> then(&if(doc["server"] in [nil, server], do: &1, else: Map.drop(&1, surface_keys())))
    end)
  end

  def put_fiber(name, fiber, observed \\ nil)

  def put_fiber(_name, fiber, %{"fiber" => fiber}) when is_binary(fiber) and fiber != "",
    do: :ok

  def put_fiber(name, fiber, observed) when is_binary(fiber) and fiber != "" do
    update(fn doc ->
      case doc["bindings"][name] do
        nil ->
          doc

        b when observed != nil and b != observed ->
          doc

        b ->
          put_in(doc, ["bindings", name], b |> Map.put("fiber", fiber) |> Map.delete("page_uid"))
      end
    end)
  end

  def put_fiber(_, _, _), do: :ok

  @doc """
  Remove `"page_block_id"` (without setting `"page_closed"`) from every entry in
  `bindings`, `places`, `views`, and global surfaces whose `"page_block_id"` is
  in `block_ids`. Used when upgrading stale `page-holder.sh` panes so the next
  reconcile recreates them with the new script.
  """
  def clear_page_blocks(%MapSet{} = block_ids) do
    if MapSet.size(block_ids) == 0 do
      :ok
    else
      drop_id = fn
        %{"page_block_id" => id} = entry when is_binary(id) ->
          if MapSet.member?(block_ids, id), do: Map.delete(entry, "page_block_id"), else: entry

        entry ->
          entry
      end

      update(fn doc ->
        doc =
          Enum.reduce(["bindings", "places", "views"], doc, fn section, acc ->
            case acc[section] do
              map when is_map(map) ->
                Map.put(acc, section, Map.new(map, fn {k, v} -> {k, drop_id.(v)} end))

              _ ->
                acc
            end
          end)

        Enum.reduce(surface_keys(), doc, fn key, acc ->
          case acc[key] do
            %{"page_block_id" => id} when is_binary(id) ->
              if MapSet.member?(block_ids, id), do: Map.delete(acc, key), else: acc

            _ ->
              acc
          end
        end)
      end)
    end
  end

  @doc """
  Set a binding's page fields when it still equals `observed`: `page_block_id`
  is the page block beside the worker, `page_closed` records that the human
  closed it, and `page_uid` is the fiber uid its page shows when the worker's
  name carries none. A nil value removes the field.
  """
  def put_page(name, observed, fields) do
    update(fn doc ->
      if doc["bindings"][name] == observed do
        b =
          Enum.reduce(fields, observed, fn
            {key, nil}, b -> Map.delete(b, key)
            {key, value}, b -> Map.put(b, key, value)
          end)

        put_in(doc, ["bindings", name], b)
      else
        doc
      end
    end)
  end

  def put_viewer(key, binding, server) do
    update(fn doc ->
      viewers = if doc["server"] in [nil, server], do: doc["viewers"] || %{}, else: %{}

      Map.merge(doc, %{
        "server" => server,
        "bindings" => if(doc["server"] in [nil, server], do: doc["bindings"], else: %{}),
        "families" => if(doc["server"] in [nil, server], do: doc["families"] || %{}, else: %{}),
        "places" => if(doc["server"] in [nil, server], do: doc["places"] || %{}, else: %{}),
        "views" => if(doc["server"] in [nil, server], do: doc["views"] || %{}, else: %{}),
        "viewers" => Map.put(viewers, key, binding)
      })
      |> then(&if(doc["server"] in [nil, server], do: &1, else: Map.drop(&1, surface_keys())))
    end)
  end

  def put_family(family, sid, server) do
    update(fn doc ->
      doc =
        if doc["server"] in [nil, server],
          do: doc,
          else: %{
            "version" => 1,
            "bindings" => %{},
            "viewers" => %{},
            "places" => %{},
            "views" => %{}
          }

      Map.merge(doc, %{
        "server" => server,
        "families" => Map.put(doc["families"] || %{}, family, sid)
      })
    end)
  end

  def put_place(uid, place, server) when is_binary(uid) and is_map(place) and is_binary(server) do
    update(fn doc ->
      doc =
        if doc["server"] in [nil, server],
          do: doc,
          else: %{
            "version" => 1,
            "bindings" => %{},
            "viewers" => %{},
            "families" => %{},
            "views" => %{}
          }

      Map.merge(doc, %{
        "server" => server,
        "places" => Map.put(doc["places"] || %{}, uid, place)
      })
    end)
  end

  @doc """
  Compare-and-set update on `places[uid]`: merges `fields` when the stored
  entry still equals `observed`. A nil value removes the field.
  """
  def update_place(uid, observed, fields) when is_binary(uid) and is_map(fields) do
    update(fn doc ->
      if get_in(doc, ["places", uid]) == observed and is_map(observed) do
        updated =
          Enum.reduce(fields, observed, fn
            {key, nil}, acc -> Map.delete(acc, key)
            {key, value}, acc -> Map.put(acc, key, value)
          end)

        Map.put(doc, "places", Map.put(doc["places"] || %{}, uid, updated))
      else
        doc
      end
    end)
  end

  def delete_place(uid, observed), do: delete_entry("places", uid, observed)

  @doc """
  Record the Rex address of a global page (`RexPages.surfaces/0`) under its
  kind: `"desk"`, or a tab of the Desk session. A tab entry holding only its
  session says the human closed that tab there.
  """
  def put_surface(key, entry, server) when is_map(entry) and is_binary(server) do
    update(fn doc ->
      doc =
        if doc["server"] in [nil, server],
          do: doc,
          else: %{
            "version" => 1,
            "bindings" => %{},
            "viewers" => %{},
            "families" => %{},
            "places" => %{},
            "views" => %{}
          }

      Map.merge(doc, %{"server" => server, key => entry})
    end)
  end

  def delete_surface(key, observed) do
    update(fn doc ->
      if doc[key] == observed, do: Map.delete(doc, key), else: doc
    end)
  end

  @doc "The `rex.json` keys of the global pages."
  def surface_keys, do: Enum.map(Shuttle.Terminal.RexPages.surface_kinds(), &Atom.to_string/1)

  def put_view(family, view, server)
      when is_binary(family) and is_map(view) and is_binary(server) do
    update(fn doc ->
      doc =
        if doc["server"] in [nil, server],
          do: doc,
          else: %{
            "version" => 1,
            "bindings" => %{},
            "viewers" => %{},
            "families" => %{},
            "places" => %{}
          }

      Map.merge(doc, %{
        "server" => server,
        "views" => Map.put(doc["views"] || %{}, family, view)
      })
    end)
  end

  @doc """
  Compare-and-set update on `views[family]`: merges `fields` when the stored
  entry still equals `observed`. A nil value removes the field.
  """
  def update_view(family, observed, fields) when is_binary(family) and is_map(fields) do
    update(fn doc ->
      if get_in(doc, ["views", family]) == observed and is_map(observed) do
        updated =
          Enum.reduce(fields, observed, fn
            {key, nil}, acc -> Map.delete(acc, key)
            {key, value}, acc -> Map.put(acc, key, value)
          end)

        Map.put(doc, "views", Map.put(doc["views"] || %{}, family, updated))
      else
        doc
      end
    end)
  end

  def delete_view(family, observed), do: delete_entry("views", family, observed)

  def put_chosen_roots(roots, server) when is_list(roots) and is_binary(server) do
    update(fn doc ->
      doc =
        if doc["server"] in [nil, server],
          do: doc,
          else: %{
            "version" => 1,
            "bindings" => %{},
            "viewers" => %{},
            "families" => %{},
            "places" => %{},
            "views" => %{}
          }

      Map.merge(doc, %{
        "server" => server,
        "chosen_roots" => roots
      })
    end)
  end

  def delete_family(family, sid) do
    update(fn doc ->
      if get_in(doc, ["families", family]) == sid,
        do: Map.put(doc, "families", Map.delete(doc["families"], family)),
        else: doc
    end)
  end

  def delete_viewer(key, observed), do: delete_entry("viewers", key, observed)

  defp delete_entry(kind, key, observed) do
    update(fn doc ->
      if get_in(doc, [kind, key]) == observed,
        do: Map.put(doc, kind, Map.delete(doc[kind], key)),
        else: doc
    end)
  end

  # Compare with the observed value: a stale session list must not erase a
  # concurrent launch or claim that has installed a different address.
  def delete(name, observed) do
    update(fn doc ->
      if doc["bindings"][name] == observed,
        do: put_in(doc, ["bindings"], Map.delete(doc["bindings"], name)),
        else: doc
    end)
  end

  @doc "Replace the document by `fun` of it, atomically."
  def rewrite(fun), do: update(fun)

  @doc """
  Record the labels Rex shows for session `sid` and its windows (`seen`, by id)
  and return the ids whose label a person gave: one that is neither of the last
  two given here, nor the default Rex restores when a person clears it. A label
  met for the first time counts as given here.
  """
  def see_labels(doc, sid, seen) do
    recorded = get_in(doc, ["labels", sid]) || %{}
    now = seen_labels(recorded, seen)

    named =
      for {id, %{"shown" => shown, "given" => given}} <- now,
          shown not in given and not Regex.match?(~r/^(Window|Session) [0-9a-f]{8}$/, shown),
          into: MapSet.new(),
          do: id

    with :ok <-
           if(now == recorded,
             do: :ok,
             else:
               update(fn doc ->
                 recorded = get_in(doc, ["labels", sid]) || %{}
                 put_labels(doc, sid, seen_labels(recorded, seen))
               end)
           ),
         do: {:ok, named}
  end

  defp seen_labels(recorded, seen) do
    Map.new(seen, fn {id, label} ->
      label = label || ""
      {id, %{"given" => get_in(recorded, [id, "given"]) || [label], "shown" => label}}
    end)
  end

  @doc "Record `label` as given here to `id`, in place of `replaced`."
  def give_label(sid, id, label, replaced) do
    update(fn doc ->
      labels = get_in(doc, ["labels", sid]) || %{}
      given = Enum.uniq([label, replaced || ""])
      put_labels(doc, sid, Map.put(labels, id, %{"given" => given, "shown" => label}))
    end)
  end

  defp put_labels(doc, sid, labels),
    do: Map.put(doc, "labels", Map.put(doc["labels"] || %{}, sid, labels))

  def prune(snapshot, live_ids) do
    update(fn doc ->
      doc =
        if doc["labels"],
          do: Map.update!(doc, "labels", &Map.take(&1, live_ids)),
          else: doc

      doc =
        Enum.reduce(["bindings", "viewers", "places", "views"], doc, fn kind, acc ->
          Enum.reduce(snapshot[kind] || %{}, acc, fn {name, entry}, acc ->
            if entry["session_id"] not in live_ids and get_in(acc, [kind, name]) == entry,
              do: Map.put(acc, kind, Map.delete(acc[kind], name)),
              else: acc
          end)
        end)

      Enum.reduce(surface_keys(), doc, fn key, doc ->
        case snapshot[key] do
          %{"session_id" => sid} = entry when is_binary(sid) ->
            if sid not in live_ids and doc[key] == entry, do: Map.delete(doc, key), else: doc

          _ ->
            doc
        end
      end)
    end)
  end

  defp update(fun) do
    Shuttle.Terminal.with_lock({__MODULE__, path()}, fn ->
      Shuttle.RuntimeDocuments.change(path(), fn ->
        with {:ok, doc} <- read_fresh() do
          updated = fun.(doc)

          if updated == doc do
            :ok
          else
            with :ok <- write(updated) do
              remove_receipts(doc, updated)
              :ok
            end
          end
        end
      end)
    end)
  end

  def pid_path(block),
    do: Path.join([Shuttle.data_dir(), "terminals", "rex-pids", block <> ".pid"])

  defp remove_receipts(before, after_doc) do
    removed = MapSet.difference(block_ids(before), block_ids(after_doc))
    Enum.each(removed, &Shuttle.FS.rm(pid_path(&1)))
  end

  defp block_ids(doc) do
    for kind <- ["bindings", "viewers"],
        {_, binding} <- doc[kind] || %{},
        into: MapSet.new(),
        do: binding["block_id"]
  end

  defp write(doc) do
    target = path()
    tmp = target <> ".#{System.unique_integer([:positive])}.tmp"

    try do
      with :ok <- Shuttle.FS.mkdir_p(Path.dirname(target)),
           :ok <- Shuttle.FS.write(tmp, Jason.encode!(doc)),
           :ok <- Shuttle.FS.chmod(tmp, 0o600),
           :ok <- Shuttle.FS.rename(tmp, target) do
        :ok
      end
    after
      Shuttle.FS.rm(tmp)
    end
  end

  defp valid_viewers?(viewers) when is_map(viewers) do
    Enum.all?(viewers, fn {key, b} ->
      is_binary(key) and
        match?(%{"session_id" => "session:" <> _, "block_id" => "block:" <> _}, b)
    end)
  end

  defp valid_viewers?(_), do: false

  defp valid_families?(families) when is_map(families),
    do:
      Enum.all?(families, fn {root, sid} -> is_binary(root) and match?("session:" <> _, sid) end)

  defp valid_families?(_), do: false

  defp valid_places?(places) when is_map(places) do
    Enum.all?(places, fn {uid, place} ->
      is_binary(uid) and
        match?(
          %{
            "session_id" => "session:" <> _,
            "window_id" => "window:" <> _,
            "family" => family
          }
          when is_binary(family),
          place
        ) and
        match?("block:" <> _, Map.get(place, "page_block_id", "block:")) and
        is_boolean(Map.get(place, "page_closed", false)) and
        (is_nil(place["asked_at"]) or is_binary(place["asked_at"]))
    end)
  end

  defp valid_places?(_), do: false

  defp valid_desk?(nil), do: true

  defp valid_desk?(%{
         "session_id" => "session:" <> _,
         "window_id" => "window:" <> _,
         "page_block_id" => "block:" <> _
       }),
       do: true

  defp valid_desk?(_), do: false

  # A Desk tab: open in a window, or closed by the human in its session.
  defp valid_tab?(nil), do: true

  defp valid_tab?(%{"session_id" => "session:" <> _} = tab) do
    placed = {tab["window_id"], tab["page_block_id"]}

    (match?({"window:" <> _, "block:" <> _}, placed) or placed == {nil, nil}) and
      (is_nil(tab["url"]) or is_binary(tab["url"]))
  end

  defp valid_tab?(_), do: false

  defp valid_views?(views) when is_map(views) do
    Enum.all?(views, fn {root, view} ->
      is_binary(root) and
        match?(
          %{
            "session_id" => "session:" <> _,
            "window_id" => "window:" <> _
          },
          view
        ) and
        match?("block:" <> _, Map.get(view, "page_block_id", "block:")) and
        is_boolean(Map.get(view, "page_closed", false))
    end)
  end

  defp valid_views?(_), do: false

  defp valid_chosen_roots?(nil), do: true
  defp valid_chosen_roots?(roots) when is_list(roots), do: Enum.all?(roots, &is_binary/1)
  defp valid_chosen_roots?(_), do: false

  defp decode(json) do
    with {:ok, %{"version" => 1, "server" => server, "bindings" => bindings} = doc} <-
           Jason.decode(json),
         true <- (is_binary(server) or is_nil(server)) and is_map(bindings),
         true <- valid_viewers?(Map.get(doc, "viewers", %{})),
         true <- valid_families?(Map.get(doc, "families", %{})),
         true <- valid_places?(Map.get(doc, "places", %{})),
         true <- valid_desk?(Map.get(doc, "desk")),
         true <- Enum.all?(surface_keys() -- ["desk"], &valid_tab?(Map.get(doc, &1))),
         true <- valid_views?(Map.get(doc, "views", %{})),
         true <- valid_chosen_roots?(Map.get(doc, "chosen_roots")),
         true <- is_map(Map.get(doc, "labels", %{})),
         true <-
           Enum.all?(bindings, fn {name, binding} ->
             is_binary(name) and
               match?(
                 %{
                   "session_id" => "session:" <> _,
                   "block_id" => "block:" <> _,
                   "created_at" => at
                 }
                 when is_binary(at),
                 binding
               ) and
               match?("block:" <> _, Map.get(binding, "page_block_id", "block:")) and
               is_boolean(Map.get(binding, "page_closed", false))
           end) do
      {:ok, doc}
    else
      _ -> {:error, :invalid_bindings}
    end
  end
end
