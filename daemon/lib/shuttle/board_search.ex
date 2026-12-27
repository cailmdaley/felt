defmodule Shuttle.BoardSearch do
  @moduledoc """
  Search and filter board posts across this host and its remotes.

  Covers human-facing board records (`post`, `asked`, `closed`, `human`) in both
  directions, including posts received from other people's fleets (`by.person`)
  and posts sent to them (`to.person`), whether or not they were answered,
  cleared, or superseded. Matches words across the post's text, sender,
  recipient, channel, fiber, and each attached file's name and caption.
  """

  alias Shuttle.{
    Board,
    EventStream,
    PersonPosts,
    Poller,
    RemoteTemporalRegistry,
    Threads
  }

  @post_kinds ~w(post asked closed human)
  @default_limit 15
  @max_limit 100

  @doc """
  Search board posts across the fleet's retained board window.

  Options map keys (all optional):
  - `:query` — search words (space-separated AND, quoted phrases, uppercase `OR`)
  - `:person` — match posts from or to this person (case-insensitive)
  - `:channel` — match posts in this channel (case-insensitive, leading `#` ignored)
  - `:since` — duration (`30m`, `96h`, `7d`, `2w`) or ISO-8601 date/datetime
  - `:fiber` — match by fiber UID, exact id/slug, or namespace prefix
  - `:limit` — max hits returned (1..100, default 15)
  - `:now_ms` — reference timestamp in milliseconds (defaults to current UTC time)
  """
  def search(opts \\ %{}) do
    now_ms = Map.get(opts, :now_ms) || System.system_time(:millisecond)

    with {:ok, since_ms} <- parse_since(Map.get(opts, :since, ""), now_ms) do
      reach = now_ms - Board.retention_ms()
      records = fleet_records(reach)
      entries = fleet_entries()
      captions = fleet_captions()
      {:ok, search_records(records, entries, captions, Map.put(opts, :since_ms, since_ms))}
    end
  end

  @doc "Pure search over provided board records, fiber entries, and file captions."
  def search_records(records, entries, captions, opts \\ %{}) do
    query = opts |> Map.get(:query, "") |> to_string() |> String.trim()
    person_filter = opts |> Map.get(:person, "") |> to_string() |> String.trim() |> String.downcase()

    channel_filter =
      opts
      |> Map.get(:channel, "")
      |> to_string()
      |> String.trim()
      |> String.trim_leading("#")
      |> String.downcase()

    fiber_filter = opts |> Map.get(:fiber, "") |> to_string() |> String.trim() |> String.downcase()
    since_ms = Map.get(opts, :since_ms)
    limit = clamp_limit(Map.get(opts, :limit))
    clauses = parse_query(query)
    resolver = build_resolver(entries)

    matched =
      records
      |> dedupe_records()
      |> Enum.filter(&post_record?/1)
      |> Enum.map(&build_hit(&1, resolver, captions))
      |> Enum.filter(fn {at_ms, hit, raw} ->
        (is_nil(since_ms) or at_ms >= since_ms) and
          matches_person?(hit, raw, person_filter) and
          matches_channel?(hit, raw, channel_filter) and
          matches_fiber?(hit, fiber_filter) and
          matches_query?(hit, raw, clauses)
      end)
      |> Enum.sort_by(fn {at_ms, hit, _raw} -> {-at_ms, hit.id} end)
      |> Enum.map(fn {_at_ms, hit, _raw} -> hit end)

    %{
      posts: Enum.take(matched, limit),
      posts_total: length(matched)
    }
  end

  @doc "Parse a relative duration (`7d`, `96h`, `30m`, `2w`) or ISO-8601 date/datetime."
  def parse_since(value, now_ms \\ System.system_time(:millisecond))
  def parse_since(nil, _now_ms), do: {:ok, nil}
  def parse_since("", _now_ms), do: {:ok, nil}

  def parse_since(value, now_ms) when is_binary(value) do
    trimmed = String.trim(value)

    cond do
      trimmed == "" ->
        {:ok, nil}

      match = Regex.run(~r/^(\d+)([mhdw])$/i, trimmed) ->
        [_, n_str, unit] = match
        n = String.to_integer(n_str)

        mult =
          case String.downcase(unit) do
            "m" -> 60_000
            "h" -> 3_600_000
            "d" -> 86_400_000
            "w" -> 7 * 86_400_000
          end

        {:ok, now_ms - n * mult}

      true ->
        case DateTime.from_iso8601(trimmed) do
          {:ok, dt, _offset} ->
            {:ok, DateTime.to_unix(dt, :millisecond)}

          _ ->
            case Date.from_iso8601(trimmed) do
              {:ok, date} ->
                {:ok, dt} = DateTime.new(date, ~T[00:00:00], "Etc/UTC")
                {:ok, DateTime.to_unix(dt, :millisecond)}

              _ ->
                {:error, "since must be a duration (e.g. 7d, 96h) or ISO-8601 date, got #{trimmed}"}
            end
        end
    end
  end

  defp fleet_records(reach) do
    local =
      try do
        Board.all_since(reach)
      catch
        :exit, _ -> []
      end

    remote =
      try do
        RemoteTemporalRegistry.entries_nowait(:board)
        |> Map.values()
        |> Enum.flat_map(& &1.items)
        |> Enum.filter(&(Board.arrived(&1) >= reach))
      catch
        :exit, _ -> []
      end

    local ++ remote
  end

  defp fleet_entries do
    poller_entries =
      try do
        case Poller.thread_inputs() do
          {:ok, {entries, _, _}} -> entries ++ Poller.notes_only_entries()
          _ -> []
        end
      catch
        :exit, _ -> []
      end

    person_entries =
      try do
        PersonPosts.rows(PersonPosts.received(), MapSet.new())
      catch
        :exit, _ -> []
      end

    poller_entries ++ person_entries
  end

  defp fleet_captions do
    local =
      try do
        EventStream.sent_events()
        |> Enum.reduce(%{}, fn event, acc ->
          caption = event_caption(event)
          paths = event_paths(event)

          if is_binary(caption) and caption != "" do
            Enum.reduce(paths, acc, &Map.put(&2, &1, caption))
          else
            acc
          end
        end)
      catch
        :exit, _ -> %{}
      end

    remote =
      try do
        RemoteTemporalRegistry.entries_nowait(:sent_files)
        |> Map.values()
        |> Enum.flat_map(& &1.items)
        |> Enum.reduce(%{}, fn item, acc ->
          case {item["fullPath"], item["caption"]} do
            {path, caption} when is_binary(path) and is_binary(caption) and caption != "" ->
              Map.put(acc, path, caption)

            _ ->
              acc
          end
        end)
      catch
        :exit, _ -> %{}
      end

    Map.merge(remote, local)
  end

  defp event_caption(%{"type" => "file_sent", "caption" => c}) when is_binary(c), do: String.trim(c)
  defp event_caption(%{"toolInput" => %{"caption" => c}}) when is_binary(c), do: String.trim(c)
  defp event_caption(_), do: nil

  defp event_paths(%{"type" => "file_sent", "files" => files}) when is_list(files),
    do: Enum.filter(files, &is_binary/1)

  defp event_paths(%{"toolInput" => %{"files" => files}}) when is_list(files),
    do: Enum.filter(files, &is_binary/1)

  defp event_paths(_), do: []

  defp dedupe_records(records) do
    records
    |> Enum.reduce(%{}, fn record, acc ->
      case record do
        %{"id" => id, "timestamp" => ts} when is_binary(id) and id != "" and is_integer(ts) ->
          Map.update(acc, id, record, fn existing ->
            # Prefer a record that carries received_at or files.
            existing_score = record_richness(existing)
            new_score = record_richness(record)
            if new_score > existing_score, do: record, else: existing
          end)

        _ ->
          acc
      end
    end)
    |> Map.values()
  end

  defp record_richness(r) do
    (if is_integer(r["received_at"]), do: 2, else: 0) +
      (if is_list(r["files"]) and r["files"] != [], do: 1, else: 0)
  end

  defp post_record?(%{"kind" => kind} = r) when kind in @post_kinds do
    nonempty(r["text"]) != nil or (is_list(r["files"]) and r["files"] != [])
  end

  defp post_record?(_), do: false

  defp build_resolver(entries) do
    by_uid =
      Enum.reduce(entries, %{}, fn entry, acc ->
        fiber = entry[:fiber] || entry["fiber"] || %{}
        uid = nonempty(fiber["uid"])
        if uid, do: Map.put_new(acc, uid, entry), else: acc
      end)

    by_slug =
      Enum.reduce(entries, %{}, fn entry, acc ->
        fiber = entry[:fiber] || entry["fiber"] || %{}
        slug = nonempty(fiber["slug"]) || nonempty(fiber["id"]) || nonempty(Threads.address(fiber))
        if slug, do: Map.put_new(acc, slug, entry), else: acc
      end)

    %{by_uid: by_uid, by_slug: by_slug}
  end

  defp lookup_entry(resolver, ref) when is_binary(ref) and ref != "" do
    Map.get(resolver.by_uid, ref) || Map.get(resolver.by_slug, ref)
  end

  defp lookup_entry(_resolver, _ref), do: nil

  defp resolve_channel(record, resolver) do
    by_person = nonempty(get_in(record, ["by", "person"]))

    cond do
      by_person != nil ->
        PersonPosts.display(by_person)

      entry = lookup_entry(resolver, record["fiber"]) ->
        channel_of(entry, resolver, 0) || "#misc"

      true ->
        "#misc"
    end
  end

  defp channel_of(_entry, _resolver, depth) when depth > 20, do: nil

  defp channel_of(entry, resolver, depth) do
    fiber = entry[:fiber] || entry["fiber"] || %{}
    shuttle = fiber["shuttle"] || %{}

    cond do
      ch = nonempty(shuttle["channel"]) ->
        ch

      parent_uid = nonempty(get_in(shuttle, ["thread_parent", "uid"])) ->
        case Map.get(resolver.by_uid, parent_uid) do
          nil -> ancestor_channel(fiber, resolver)
          parent -> channel_of(parent, resolver, depth + 1) || ancestor_channel(fiber, resolver)
        end

      true ->
        ancestor_channel(fiber, resolver)
    end
  end

  defp ancestor_channel(fiber, resolver) do
    slug = nonempty(fiber["slug"]) || nonempty(fiber["id"]) || ""
    parts = String.split(slug, "/", trim: true)

    if length(parts) > 1 do
      (length(parts) - 1)..1//-1
      |> Enum.find_value(fn i ->
        prefix = parts |> Enum.take(i) |> Enum.join("/")

        case Map.get(resolver.by_slug, prefix) do
          nil -> nil
          up -> nonempty(get_in(up[:fiber] || up["fiber"] || %{}, ["shuttle", "channel"]))
        end
      end)
    end
  end

  defp build_hit(record, resolver, captions) do
    at_ms = Board.arrived(record)
    by = record["by"] || %{}
    to = record["to"] || %{}
    subject_entry = lookup_entry(resolver, record["fiber"])
    subject_fiber = if subject_entry, do: subject_entry[:fiber] || subject_entry["fiber"] || %{}, else: %{}

    fiber_id =
      nonempty(by["id"]) ||
        nonempty(subject_fiber["slug"]) ||
        nonempty(subject_fiber["id"]) ||
        nonempty(record["member"]) ||
        nonempty(record["fiber"])

    sender =
      nonempty(by["label"]) ||
        nonempty(by["id"]) ||
        entry_label(lookup_entry(resolver, by["fiber"])) ||
        nonempty(record["actor"]) ||
        fiber_id ||
        nonempty(by["session"]) ||
        "someone"

    recipient =
      cond do
        p = nonempty(to["person"]) -> PersonPosts.display(p)
        l = nonempty(to["label"]) -> l
        f = entry_label(lookup_entry(resolver, to["fiber"])) -> f
        t = nonempty(record["to_member"]) -> t
        true -> nil
      end

    person =
      case nonempty(by["person"]) || nonempty(to["person"]) do
        nil -> nil
        p -> String.downcase(p)
      end

    channel = resolve_channel(record, resolver)
    origin = nonempty(subject_entry && (subject_entry[:origin] || subject_entry["origin"])) || nonempty(record["originName"])

    files =
      record
      |> Map.get("files", [])
      |> List.wrap()
      |> Enum.filter(&(is_binary(&1) and &1 != ""))
      |> Enum.map(fn path ->
        base = %{path: path, name: Path.basename(path)}
        case Map.get(captions, path) do
          c when is_binary(c) and c != "" -> Map.put(base, :caption, c)
          _ -> base
        end
      end)

    time =
      case DateTime.from_unix(at_ms, :millisecond) do
        {:ok, dt} -> DateTime.to_iso8601(dt)
        _ -> ""
      end

    hit =
      %{
        id: record["id"],
        kind: record["kind"],
        time: time,
        sender: sender,
        channel: channel,
        text: record["text"] || "",
        files: files
      }
      |> maybe_put(:to, recipient)
      |> maybe_put(:person, person)
      |> maybe_put(:fiber, fiber_id)
      |> maybe_put(:uid, nonempty(record["fiber"]))
      |> maybe_put(:origin, origin)

    {at_ms, hit, record}
  end

  defp entry_label(nil), do: nil

  defp entry_label(entry) do
    fiber = entry[:fiber] || entry["fiber"] || %{}
    nonempty(fiber["slug"]) || nonempty(fiber["id"]) || nonempty(fiber["name"])
  end

  defp matches_person?(_hit, _raw, ""), do: true

  defp matches_person?(hit, raw, filter) do
    by = raw["by"] || %{}
    to = raw["to"] || %{}

    candidates = [
      hit[:person],
      by["person"],
      to["person"],
      by["label"],
      to["label"]
    ]

    Enum.any?(candidates, fn c ->
      is_binary(c) and String.downcase(c) |> String.contains?(filter)
    end)
  end

  defp matches_channel?(_hit, _raw, ""), do: true

  defp matches_channel?(hit, raw, filter) do
    ch = hit.channel |> String.trim_leading("#") |> String.downcase()
    to_person = raw |> get_in(["to", "person"]) |> to_string() |> String.downcase()
    ch == filter or (to_person != "" and to_person == filter)
  end

  defp matches_fiber?(_hit, ""), do: true

  defp matches_fiber?(hit, filter) do
    uid = hit |> Map.get(:uid, "") |> to_string() |> String.downcase()
    fiber = hit |> Map.get(:fiber, "") |> to_string() |> String.downcase()

    uid == filter or fiber == filter or
      (fiber != "" and String.starts_with?(fiber, filter <> "/"))
  end

  defp matches_query?(_hit, _raw, []), do: true

  defp matches_query?(hit, raw, clauses) do
    by = raw["by"] || %{}

    parts =
      [
        hit.text,
        hit.sender,
        hit[:to],
        hit[:person],
        hit.channel,
        hit[:fiber],
        by["name"],
        by["id"]
      ] ++
        Enum.flat_map(hit.files, fn f -> [f.name, f[:caption]] end)

    haystack =
      parts
      |> Enum.filter(&is_binary/1)
      |> Enum.join("\n")
      |> String.downcase()

    Enum.all?(clauses, fn alternatives ->
      Enum.any?(alternatives, &String.contains?(haystack, &1))
    end)
  end

  # Parse space-separated terms with quoted phrases and uppercase OR:
  # `calum card OR postcard "merry christmas"` -> [["calum"], ["card", "postcard"], ["merry christmas"]]
  defp parse_query(""), do: []

  defp parse_query(query) do
    tokens =
      Regex.scan(~r/"([^"]+)"|(\S+)/, query)
      |> Enum.map(fn
        [_, quoted] -> {:term, String.downcase(quoted)}
        [_, "", "OR"] -> :or
        [_, "", word] -> {:term, String.downcase(word)}
      end)

    tokens
    |> Enum.reduce({[], false}, fn
      :or, {acc, _} ->
        {acc, true}

      {:term, term}, {[], _} ->
        {[[term]], false}

      {:term, term}, {[prev | rest], true} ->
        {[prev ++ [term] | rest], false}

      {:term, term}, {acc, false} ->
        {[[term] | acc], false}
    end)
    |> elem(0)
    |> Enum.reverse()
  end

  defp clamp_limit(n) when is_integer(n) and n > 0, do: min(n, @max_limit)

  defp clamp_limit(s) when is_binary(s) do
    case Integer.parse(s) do
      {n, _} when n > 0 -> min(n, @max_limit)
      _ -> @default_limit
    end
  end

  defp clamp_limit(_), do: @default_limit

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, _key, ""), do: map
  defp maybe_put(map, key, value), do: Map.put(map, key, value)

  defp nonempty(v) when is_binary(v) and v != "", do: v
  defp nonempty(_), do: nil
end
