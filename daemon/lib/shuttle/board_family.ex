defmodule Shuttle.BoardFamily do
  @moduledoc "Resolve board records against the current constitution tree."

  alias Shuttle.{Board, EventStream, SessionBinding, SessionLedger, Threads}

  @doc "Build a session index from cached worker identities and receiver succession."
  def session_index(entries, own_host, bindings \\ EventStream.session_bindings()) do
    runtime =
      Enum.reduce(entries, %{}, fn entry, acc ->
        fiber = entry.fiber
        host = get_in(fiber, ["shuttle", "host"])
        session = get_in(fiber, ["shuttle", "runtime", "session_uuid"])
        uid = fiber["uid"] || Threads.address(fiber)
        harness = normalize_harness(get_in(fiber, ["shuttle", "resolved", "agent", "cli"]))

        if is_binary(host) and is_binary(session) and session != "" and is_binary(harness) do
          current =
            if host == own_host, do: SessionBinding.current(bindings, session), else: session

          acc |> Map.put({host, harness, session}, uid) |> Map.put({host, harness, current}, uid)
        else
          acc
        end
      end)

    local = SessionLedger.pairings(own_host, :all)

    refs = index(entries)

    Enum.reduce(local, runtime, fn {session, pairing}, acc ->
      uid = pairing["fiber_uid"] || pairing["fiber"]
      entry = find(refs, uid)

      harness =
        normalize_harness(
          pairing["harness"] ||
            if(entry, do: get_in(entry.fiber, ["shuttle", "resolved", "agent", "cli"]))
        )

      current = SessionBinding.current(bindings, session)

      if harness do
        acc
        |> Map.put({own_host, harness, session}, uid)
        |> Map.put({own_host, harness, current}, uid)
      else
        acc
      end
    end)
  end

  @doc "Precompute the lookup and root maps for a fiber list so many family reads can share them."
  def index_entries(entries) do
    by_ref = index(entries)
    tree = Map.new(entries, &{key(&1), &1})
    roots = Enum.reduce(entries, %{}, fn entry, acc -> elem(root(entry, tree, acc), 1) end)
    %{by_ref: by_ref, tree: tree, roots: roots}
  end

  @doc "Resolve the viewer before reading board records."
  def prepare(entries, sessions, own_host, params) do
    entries |> index_entries() |> prepare_indexed(sessions, own_host, params)
  end

  @doc "Resolve the viewer against a precomputed `index_entries/1` map."
  def prepare_indexed(%{by_ref: by_ref, tree: tree, roots: roots}, sessions, own_host, params) do
    all? = params["all"] == "true"

    named =
      if params["fiber"] not in [nil, ""],
        do: params["fiber"],
        else: resolve_session(params["session"], own_host, sessions)

    viewer = find(by_ref, named)

    if not all? and is_nil(viewer) do
      nil
    else
      root = if viewer, do: Map.fetch!(roots, key(viewer))

      %{
        by_ref: by_ref,
        tree: tree,
        roots: roots,
        root: root,
        viewer: viewer,
        requested_viewer: find(by_ref, params["viewer"]) || viewer,
        all?: all?,
        sessions: sessions,
        host: own_host
      }
    end
  end

  @doc "Compose a family view from cached entries, records and session bindings."
  def compose(entries, records, sessions, own_host, params) do
    case prepare(entries, sessions, own_host, params) do
      nil -> %{family: nil, viewer: nil, records: []}
      context -> compose_prepared(context, records)
    end
  end

  @doc "Compose records against a prepared family and its memoized ancestry."
  def compose_prepared(context, records, opts \\ []) do
    %{
      by_ref: by_ref,
      tree: tree,
      roots: roots,
      root: root,
      viewer: viewer,
      requested_viewer: requested_viewer,
      all?: all?,
      sessions: sessions,
      host: own_host
    } = context

    sort_by_timestamp? = Keyword.get(opts, :order) == :timestamp

    rows =
      records
      |> Enum.reject(&(&1["kind"] in ["dismissed", "pinned", "ordered", "decision", "skeptic"]))
      |> Enum.reduce(%{}, fn record, acc ->
        case record do
          %{"id" => id, "timestamp" => ts} when is_binary(id) and is_integer(ts) ->
            Map.put_new(acc, id, record)

          _ ->
            acc
        end
      end)
      |> Map.values()
      |> Enum.map(&resolve_record(&1, own_host, sessions))
      |> Enum.filter(fn record ->
        all? or
          Enum.any?(
            [record["fiber"], get_in(record, ["by", "fiber"]), get_in(record, ["to", "fiber"])],
            fn ref ->
              case find(by_ref, ref) do
                nil -> false
                entry -> same?(Map.fetch!(roots, key(entry)), root)
              end
            end
          )
      end)
      |> Enum.map(&decorate(&1, by_ref, tree, roots, requested_viewer))
      |> Enum.sort_by(fn record ->
        key =
          if sort_by_timestamp?,
            do: record["timestamp"],
            else: record["received_at"] || record["timestamp"]

        {key, record["id"]}
      end)

    %{family: family(root), viewer: if(viewer, do: viewer.fiber["uid"]), records: rows}
  end

  # What a fiber says to someone: the newest stands for it and supersedes the rest.
  @lines ~w(post asked closed)
  # What handles a line addressed to the human: their reply, an answer, a
  # cleared question, a rest, a tempered standing run.
  @handled ~w(human answered cleared rested run_tempered)

  @doc """
  Each fiber whose line waits on the human, as `uid => %{"id", "at"}` of that
  line. A fiber's line is its newest post, question or close, other than the
  daemon's own post for a stop at a prompt or a post marked `no_reply`; it waits when it
  is addressed to a person (a `to` with a label and no fiber or session) and
  nothing has handled it since: a human line or answer to that fiber, a
  cleared question, a rest, a tempered run, or the human's clear of its line (a `dismissed`
  `clear:<uid>:<ms>` reaching the line's time, not voided by an
  `unclear:<uid>:<ms>` made after it). Pass every record in the board's reach.

  A post to another person (`to.person`) is on their board and no line here.
  A post from one is that person's line: it supersedes nothing the fiber's own
  worker said, and waits when no line of the worker's does. What the human did
  before it arrived did not answer it, however long ago it was written.
  """
  def waiting(records) do
    records = Enum.filter(records, &(is_binary(&1["id"]) and is_integer(&1["timestamp"])))
    order = &{&1["timestamp"], &1["id"]}

    latest =
      records
      |> Enum.filter(
        &(&1["kind"] in @lines and not stop?(&1) and &1["no_reply"] != true and
            nonempty(&1["fiber"]) != nil and
            nonempty(get_in(&1, ["to", "person"])) == nil)
      )
      |> Enum.group_by(&{&1["fiber"], nonempty(get_in(&1, ["by", "person"]))})
      # Own lines (no person) sort last, so they win the map built below.
      |> Enum.sort_by(fn {{uid, person}, _lines} -> {uid, person == nil, person} end)
      |> Enum.map(fn {{uid, _person}, lines} -> {uid, Enum.max_by(lines, order)} end)

    handled =
      records
      |> Enum.filter(&(&1["kind"] in @handled and nonempty(&1["fiber"])))
      |> Enum.group_by(& &1["fiber"], order)
      |> Map.new(fn {uid, stamps} -> {uid, Enum.max(stamps)} end)

    # Each host that took a post up says when; the human could read it from the first.
    arrivals =
      for %{"received_at" => at} = record when is_integer(at) <- records,
          Board.from_person?(record),
          reduce: %{},
          do: (acc -> Map.update(acc, record["id"], at, &min(&1, at)))

    said = &{Map.get(arrivals, &1["id"], &1["timestamp"]), &1["id"]}
    cleared = cleared_to(records)

    for {uid, line} <- latest,
        person?(line["to"]),
        not (Map.has_key?(handled, uid) and Map.fetch!(handled, uid) > said.(line)),
        Map.get(cleared, uid, -1) < line["timestamp"],
        into: %{},
        do: {uid, %{"id" => line["id"], "at" => line["timestamp"]}}
  end

  @doc """
  What the human has read, as `key => %{"here" => ms, "elsewhere" => ms}` from
  the `dismissed` records `read:<key>:<ms>`. A key is a channel's
  (`channel:<name>`, `misc`), read up to a line's arrival, or a fiber's uid,
  whose line is read up to its time: it still waits (`waiting/1`), and no longer
  counts as unread. `here` was marked through this daemon, so its time is on this
  daemon's arrival clock; `elsewhere` came from another host's. An
  `unread:<key>:<ms>` voids the marks up to its time made before it, wherever
  either was written.

  A mark lives as long as its record, which is never older than what it covers,
  so nothing read comes back into the board's reach.
  """
  def read_marks(records) do
    for {key, record, at} <- standing(records, "read"), reduce: %{} do
      acc ->
        slot = if is_integer(record["received_at"]), do: "elsewhere", else: "here"
        Map.update(acc, key, %{slot => at}, &Map.update(&1, slot, at, fn was -> max(was, at) end))
    end
  end

  @doc "Whether a dismissal's text is a read mark (`read_marks/1`)."
  def read_mark?(text), do: is_binary(text) and text =~ ~r/^(read|unread):.+:\d+$/

  @stop_opening "The worker stopped at a prompt in its terminal"

  @doc "How the daemon's post for a worker stopped at a prompt opens (`Shuttle.Threads`)."
  def stop_opening, do: @stop_opening

  @silent_opening "The worker's turn has reported nothing"

  @doc "How the daemon's post for a worker silent inside a turn opens (`Shuttle.Threads`)."
  def silent_opening, do: @silent_opening

  @unanswered_opening "The worker never answered the message"

  @doc "How the daemon's post for a message that met no reply opens (`Shuttle.Threads`)."
  def unanswered_opening, do: @unanswered_opening

  @doc """
  Whether a record is the daemon's post for a worker stopped in a turn. It
  tells the human once and is no line of its fiber's: the card shows the stop
  for as long as it lasts.
  """
  def stop?(%{"kind" => "post", "text" => @stop_opening <> _}), do: true
  def stop?(%{"kind" => "post", "text" => @silent_opening <> _}), do: true
  def stop?(%{"kind" => "post", "text" => @unanswered_opening <> _}), do: true
  def stop?(_record), do: false

  @doc "Whether a board `to` party addresses a person (not a fiber or session)."
  def person?(%{} = to),
    do:
      nonempty(to["label"]) != nil and nonempty(to["fiber"]) == nil and
        nonempty(to["session"]) == nil

  def person?(_), do: false

  @doc """
  Latest reversible human decisions across the board's reach, grouped as
  `%{fiber_uid => %{decision_id => decision_map}}`. The newest `{timestamp, id}`
  wins per `{fiber, decision_id}`; an empty `choice` clears that decision.
  """
  def decisions(records) do
    records
    |> Enum.filter(fn
      %{
        "kind" => "decision",
        "id" => id,
        "timestamp" => ts,
        "fiber" => fiber,
        "decision" => %{"id" => did}
      }
      when is_binary(id) and is_integer(ts) and is_binary(fiber) and fiber != "" and
             is_binary(did) and did != "" ->
        true

      _ ->
        false
    end)
    |> Enum.group_by(&{&1["fiber"], get_in(&1, ["decision", "id"])})
    |> Enum.reduce(%{}, fn {{fiber, did}, group}, acc ->
      latest = Enum.max_by(group, &{&1["timestamp"], &1["id"]})
      d = latest["decision"]
      choice = nonempty(d["choice"])

      if choice == nil do
        acc
      else
        item =
          %{
            "id" => did,
            "choice" => choice,
            "kind" => nonempty(d["kind"]) || "choice",
            "delivered" => d["delivered"] == true,
            "at" => latest["timestamp"]
          }
          |> put_nonempty("label", d["label"])
          |> put_nonempty("value", d["value"])
          |> put_nonempty("note", d["note"])
          |> put_nonempty("mode", d["mode"])
          |> put_true("default", d["default"])

        Map.update(acc, fiber, %{did => item}, &Map.put(&1, did, item))
      end
    end)
  end

  @doc """
  Latest on-demand cross-family skeptic verdict per fiber across the board's reach,
  as `%{fiber_uid => %{verdict, holes, alternative, challenger, content_hash, at}}`.
  """
  def skeptic(records) do
    records
    |> Enum.filter(fn record ->
      record["kind"] == "skeptic" and is_binary(record["id"]) and is_integer(record["timestamp"]) and
        nonempty(record["fiber"]) != nil and skeptic_verdict(record) != nil
    end)
    |> Enum.group_by(& &1["fiber"])
    |> Map.new(fn {fiber, group} ->
      latest = Enum.max_by(group, &{&1["timestamp"], &1["id"]})
      sk = if is_map(latest["skeptic"]), do: latest["skeptic"], else: latest
      holes =
        case sk["holes"] do
          list when is_list(list) -> Enum.filter(list, &(is_binary(&1) and String.trim(&1) != ""))
          _ -> []
        end

      item =
        %{
          "verdict" => skeptic_verdict(latest),
          "holes" => holes,
          "alternative" => nonempty(sk["alternative"]) || "",
          "challenger" => nonempty(sk["challenger"]) || "",
          "at" => latest["timestamp"]
        }
        |> put_nonempty("content_hash", sk["content_hash"])

      {fiber, item}
    end)
  end

  @doc """
  Correction links across the board's reach, as `%{old_record_id => new_record_id}`.
  When multiple records correct the same prior record, the newest wins.
  """
  def superseded_by(records) do
    records
    |> Enum.filter(fn record ->
      is_binary(record["id"]) and is_integer(record["timestamp"]) and
        nonempty(record["corrects"]) != nil
    end)
    |> Enum.group_by(& &1["corrects"])
    |> Map.new(fn {old_id, group} ->
      latest = Enum.max_by(group, &{&1["timestamp"], &1["id"]})
      {old_id, latest["id"]}
    end)
  end

  defp skeptic_verdict(%{"skeptic" => %{"verdict" => v}}), do: nonempty(v)
  defp skeptic_verdict(%{"verdict" => v}), do: nonempty(v)
  defp skeptic_verdict(_), do: nil

  defp put_nonempty(map, key, value) do
    case nonempty(value) do
      nil -> map
      text -> Map.put(map, key, text)
    end
  end

  defp put_true(map, key, true), do: Map.put(map, key, true)
  defp put_true(map, _key, _), do: map

  # Each fiber's line stands cleared up to its newest clear.
  defp cleared_to(records) do
    for {uid, _record, at} <- standing(records, "clear"), reduce: %{} do
      acc -> Map.update(acc, uid, at, &max(&1, at))
    end
  end

  # The `<verb>:<key>:<ms>` dismissals in force, each `{key, record, ms}`. An
  # `un<verb>` voids those made before it that reach no later than it does, so
  # the same mark made again after its undo stands.
  defp standing(records, verb) do
    marks =
      for %{"kind" => "dismissed", "text" => text} = record when is_binary(text) <- records,
          [_, said, key, ms] <- [Regex.run(~r/^(#{verb}|un#{verb}):(.+):(\d+)$/, text)],
          do: {said, key, record, String.to_integer(ms)}

    undos =
      for({"un" <> _, key, record, at} <- marks, do: {key, {made(record), at}})
      |> Enum.group_by(&elem(&1, 0), &elem(&1, 1))

    for {^verb, key, record, at} <- marks,
        not Enum.any?(Map.get(undos, key, []), fn {undone, to} ->
          undone > made(record) and to >= at
        end),
        do: {key, record, at}
  end

  defp made(record), do: {record["timestamp"], record["id"]}

  defp index(entries) do
    Enum.reduce(entries, %{}, fn entry, acc ->
      fiber = entry.fiber
      refs = [fiber["uid"], fiber["id"], fiber["slug"], Threads.address(fiber)]

      Enum.reduce(refs, acc, fn ref, m ->
        if is_binary(ref) and ref != "", do: Map.put(m, ref, entry), else: m
      end)
    end)
  end

  defp find(index, ref), do: Map.get(index, ref)

  defp same?(a, b),
    do: a.felt_store == b.felt_store and Threads.address(a.fiber) == Threads.address(b.fiber)

  defp key(entry), do: {entry.felt_store, Threads.address(entry.fiber)}

  defp root(entry, tree, roots) do
    case Map.fetch(roots, key(entry)) do
      {:ok, root} ->
        {root, roots}

      :error ->
        {root, roots} =
          case Threads.orchestrator(entry, tree) do
            nil -> {entry, roots}
            # Two fibers can name each other as parent; the walk ends where it began.
            parent -> root(parent, tree, Map.put(roots, key(entry), entry))
          end

        {root, Map.put(roots, key(entry), root)}
    end
  end

  defp family(nil), do: nil

  defp family(entry) do
    fiber = entry.fiber
    id = Threads.address(fiber)
    %{root_uid: fiber["uid"], root_id: id, name: fiber["name"], label: Path.basename(id)}
  end

  defp resolve_record(record, own_host, sessions) do
    record =
      Enum.reduce(["by", "to"], record, fn key, acc ->
        case acc[key] do
          %{} = party -> Map.put(acc, key, resolve_party(party, own_host, sessions))
          nil -> acc
          _ -> Map.delete(acc, key)
        end
      end)

    if record["fiber"] in [nil, ""] do
      fiber =
        nonempty(get_in(record, ["to", "fiber"])) || nonempty(get_in(record, ["by", "fiber"]))

      if fiber in [nil, ""], do: record, else: Map.put(record, "fiber", fiber)
    else
      record
    end
  end

  defp resolve_party(party, own_host, sessions) do
    if party["fiber"] in [nil, ""] do
      case resolve_session(party["session"], own_host, sessions) do
        nil -> party
        uid -> Map.put(party, "fiber", uid)
      end
    else
      party
    end
  end

  defp resolve_session("shuttle://" <> _ = address, _host, sessions) do
    case URI.parse(address) do
      %URI{host: host, path: path} when is_binary(host) and is_binary(path) ->
        case String.split(String.trim_leading(path, "/"), "/", parts: 2) do
          [harness, native] when harness != "" and native != "" ->
            Map.get(sessions, {host, normalize_harness(harness), URI.decode(native)})

          _ ->
            nil
        end

      _ ->
        nil
    end
  end

  defp resolve_session(session, host, sessions) when is_binary(session) do
    case String.split(session, ":", parts: 2) do
      [harness, native] when harness != "" and native != "" ->
        Map.get(sessions, {host, normalize_harness(harness), native})

      _ ->
        nil
    end
  end

  defp resolve_session(_, _, _), do: nil

  defp normalize_harness(value) when is_binary(value) do
    if Shuttle.Harness.supported?(value), do: Shuttle.Harness.normalize(value)
  end

  defp normalize_harness(_), do: nil

  defp member(index, roots, ref) do
    case find(index, ref) do
      nil ->
        nil

      entry ->
        root = Map.fetch!(roots, key(entry))
        parent = Path.dirname(Threads.address(root.fiber))
        id = Threads.address(entry.fiber)
        if parent == ".", do: id, else: String.replace_prefix(id, parent <> "/", "")
    end
  end

  defp decorate(record, index, tree, roots, viewer) do
    by = record["by"] || %{}
    to = record["to"] || %{}
    subject = find(index, record["fiber"])
    viewer_uid = if viewer, do: viewer.fiber["uid"]
    by_entry = find(index, by["fiber"])
    to_entry = find(index, to["fiber"])

    actor =
      nonempty(by["label"]) || member(index, roots, by["fiber"]) || short_session(by["session"]) ||
        "someone"

    parent = if subject, do: Threads.orchestrator(subject, tree)

    subject_viewer = viewer_uid != nil and subject != nil and subject.fiber["uid"] == viewer_uid
    actor_viewer = viewer_uid != nil and by_entry != nil and by_entry.fiber["uid"] == viewer_uid
    # Another person wrote it, so the fiber's own worker has not heard it.
    received = nonempty(by["person"]) != nil

    recipient_viewer =
      viewer_uid != nil and to_entry != nil and to_entry.fiber["uid"] == viewer_uid

    silent_clear = record["kind"] == "cleared" and subject_viewer and not actor_viewer

    delivered =
      not silent_clear and not received and viewer_uid != nil and
        (subject_viewer or actor_viewer or recipient_viewer or
           (record["kind"] in ~w(asked closed handed_off rested unblocked) and parent != nil and
              parent.fiber["uid"] == viewer_uid))

    record
    |> Map.put("member", member(index, roots, record["fiber"]))
    |> Map.put("to_member", member(index, roots, to["fiber"]))
    |> Map.put("actor", actor)
    |> Map.put("delivered", delivered)
  end

  defp nonempty(value) when is_binary(value) and value != "", do: value
  defp nonempty(_), do: nil

  defp short_session(value) when is_binary(value) and value != "" do
    case URI.parse(value) do
      %URI{scheme: "shuttle", path: path} when is_binary(path) -> String.trim_leading(path, "/")
      _ -> value
    end
  end

  defp short_session(_), do: nil
end
