defmodule Shuttle.RexFocus do
  @moduledoc """
  Follows Rex's focused tab and routes the spoken-time voice target
  (`Shuttle.Voice.target/1`) while voice listens.

  macOS accessibility window titles identify the app's selected tab across
  sessions, read through `~/.local/bin/shuttle-rex-title`, which holds the
  Accessibility grant so deploys can't invalidate it. Titles route while Rex or
  RexWeb (`dev.coey.rexweb`) is frontmost, and returning to the front
  re-asserts the focused fiber. `lsappinfo` tracks the frontmost app without a
  grant: one read when the watch begins, then its `listen` stream of frontmost
  changes.

  Other hosts, and macOS without that grant, follow Rex's event stream:
  `active_window_changed` tracks tab switches within a session and
  `block_owner_changed` (`reason: "take"`) tracks session switches as a Rex
  client claims the visible window's blocks. When the stream starts, an
  asynchronous probe checks blocks currently owned by connected Rex app clients
  so voice picks up an already-viewed session without waiting for the next
  switch.

  A phone reading a thread on another host is seen only by that host's server.
  A recorder on the stream therefore renews a watch on every other daemon, which
  follows its own stream for the recorder and reports the phone's thread to it
  (`Shuttle.RexFocus.Phone`).

  Windows and blocks map through `rex.json` (`bindings`, `places`, `views`,
  `desk`): worker and thread tabs target their fiber, a family Tab 1 view
  targets the family root, and the `Desk` session leaves the voice target
  unchanged.
  """
  use GenServer
  alias Shuttle.RexFocus.Phone

  # A watch outlives two missed renewals, then ends by itself.
  @watch_renew_ms 25_000
  @watch_seconds 75

  # The phone's old server may lag a moment behind its new one.
  @away_tries 5
  @away_wait_ms 400

  # The stdin reader owns a streaming CLI's lifetime (Rex events, the frontmost
  # listener) even if the BEAM exits without running terminate/2. Rex events
  # exits on server disconnect; wait then reaps the reader too. This wrapper
  # never starts or stops the Rex server.
  @stream """
  exec 2>/dev/null 3<&0
  "$@" 3<&- &
  child=$!
  (while read -r line; do :; done; kill -TERM "$child" 2>/dev/null) <&3 3<&- &
  guard=$!
  exec 3<&-
  trap 'kill -TERM "$child" "$guard" 2>/dev/null; wait' EXIT
  wait "$child"
  """

  def start_link(opts \\ []),
    do: GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))

  @doc "Follow this host's Rex for `recorder` for `seconds`, telling it where the phone is."
  def watch(recorder, seconds, server \\ Shuttle.Env.server(__MODULE__)),
    do: GenServer.cast(server, {:watch, recorder, seconds})

  @doc "The phone took `target` on another host: move the voice there once it has left this one."
  def phone_took(target, server \\ Shuttle.Env.server(__MODULE__)),
    do: GenServer.cast(server, {:phone_took, target})

  @impl true
  def init(opts) do
    Process.flag(:trap_exit, true)

    state = %{
      port: nil,
      discard: false,
      title: Keyword.get(opts, :title, if(Shuttle.Rex.macos?(), do: &read_title/0)),
      front?: Keyword.get(opts, :front?, &rex_front?/0),
      front_events: Keyword.get(opts, :front_events, &front_events/0),
      front: nil,
      front_port: nil,
      ticks: 0,
      slow_every: Keyword.get(opts, :slow_every, 8),
      last_front: nil,
      last_title: nil,
      last_bindings: nil,
      last_target: nil,
      title_ready: false,
      warning: :unset,
      warning_receiver:
        Keyword.get(opts, :warning_receiver, fn ->
          GenServer.whereis(Shuttle.Env.server(Shuttle.Voice))
        end),
      warn: Keyword.get(opts, :warn, &Shuttle.Voice.focus_error/1),
      poll_ms: Keyword.get(opts, :poll_ms, 250),
      active?: Keyword.get(opts, :active?, &listening?/0),
      command: Keyword.get(opts, :command, &command/0),
      bindings: Keyword.get(opts, :bindings, &Shuttle.Terminal.RexBindings.read/0),
      fibers: Keyword.get(opts, :fibers, &Shuttle.ServedFibers.all/0),
      initial_owner: Keyword.get(opts, :initial_owner, &initial_owner_target/2),
      initial_owner_ref: nil,
      target: Keyword.get(opts, :target, &Shuttle.Voice.target/1),
      # Watching for a recorder elsewhere: `{recorder, until_ms}`.
      watch: nil,
      # Phone moves are numbered as they are seen; `moved` is the newest one
      # applied, so a slower check of an older move cannot undo it.
      seen: 0,
      moved: 0,
      renewed: nil,
      renew: Keyword.get(opts, :renew, fn -> Phone.watch(@watch_seconds) end),
      phone_on?: Keyword.get(opts, :phone_on?, &Phone.on?/1),
      phone_away?: Keyword.get(opts, :phone_away?, &Phone.away?/0),
      initial_phone: Keyword.get(opts, :initial_phone, &initial_phone_target/2),
      tell: Keyword.get(opts, :tell, &Phone.tell/2)
    }

    send(self(), :tick)
    {:ok, warning(state, nil)}
  end

  @impl true
  def handle_info(:tick, state) do
    state = %{state | ticks: state.ticks + 1}

    state =
      case mode(state) do
        :listening ->
          state = poll_title(%{state | watch: nil})
          if state.title_ready, do: stop_stream(state), else: state |> ensure_stream() |> renew()

        {:watching, _} ->
          state |> reset() |> ensure_stream()

        :off ->
          %{state | watch: nil} |> stop_stream() |> reset()
      end

    Process.send_after(self(), :tick, state.poll_ms)
    {:noreply, state}
  end

  def handle_info({port, {:data, {:eol, line}}}, %{front_port: port} = state) do
    if String.contains?(line, "kLSNotifyBecameFrontmost"),
      do: {:noreply, %{state | front: rex_front_line?(line)}},
      else: {:noreply, state}
  end

  def handle_info({port, {:exit_status, _}}, %{front_port: port} = state),
    do: {:noreply, %{state | front_port: nil, front: nil}}

  def handle_info({:EXIT, port, _}, %{front_port: port} = state),
    do: {:noreply, %{state | front_port: nil, front: nil}}

  def handle_info({port, {:data, {:noeol, _}}}, %{port: port} = state),
    do: {:noreply, %{state | discard: true}}

  def handle_info({port, {:data, {:eol, line}}}, %{port: port} = state) do
    state =
      if not state.discard and not state.title_ready do
        with {:ok, event} <- Jason.decode(line),
             true <- focus_event?(event),
             mode when mode != :off <- mode(state),
             {:ok, bindings} <- state.bindings.(),
             target when not is_nil(target) <- target(event, bindings, state.fibers.()) do
          follow(%{state | initial_owner_ref: nil}, mode, target, event["payload"]["session_id"])
        else
          _ -> state
        end
      else
        state
      end

    {:noreply, %{state | discard: false}}
  end

  def handle_info({:initial_owner_target, ref, target}, %{initial_owner_ref: ref} = state)
      when not is_nil(ref) do
    if not is_nil(target) and not state.title_ready do
      case mode(state) do
        :listening -> state.target.(target)
        {:watching, recorder} -> Task.start(fn -> state.tell.(recorder, target) end)
        :off -> :ok
      end
    end

    {:noreply, %{state | initial_owner_ref: nil}}
  end

  def handle_info({:initial_owner_target, _ref, _target}, state), do: {:noreply, state}

  def handle_info({:phone_checked, seen, target}, %{moved: moved} = state) when seen > moved do
    case mode(state) do
      :listening -> if not state.title_ready, do: state.target.(target)
      {:watching, recorder} -> Task.start(fn -> state.tell.(recorder, target) end)
      :off -> :ok
    end

    {:noreply, %{state | moved: seen}}
  end

  def handle_info({:phone_checked, _seen, _target}, state), do: {:noreply, state}

  def handle_info({port, {:exit_status, _}}, %{port: port} = state),
    do: {:noreply, %{state | port: nil, discard: false, initial_owner_ref: nil}}

  def handle_info({:EXIT, port, _}, %{port: port} = state),
    do: {:noreply, %{state | port: nil, discard: false, initial_owner_ref: nil}}

  # Closing a port can leave its exit receipt already queued.
  def handle_info({port, _}, state) when is_port(port), do: {:noreply, state}
  def handle_info({:EXIT, port, _}, state) when is_port(port), do: {:noreply, state}

  @impl true
  def handle_cast({:watch, recorder, seconds}, state),
    do:
      {:noreply,
       if(rex?(), do: %{state | watch: {recorder, now() + seconds * 1_000}}, else: state)}

  def handle_cast({:phone_took, target}, state) do
    if mode(state) == :listening and not state.title_ready do
      away? = state.phone_away?
      {:noreply, check_phone(state, target, fn -> eventually_away?(away?, @away_tries) end)}
    else
      {:noreply, state}
    end
  end

  # The recorder follows its own server's focus at once. A watching host first
  # checks that a phone, and not a worker or a desktop app, opened the session.
  defp follow(state, :listening, target, _sid) do
    state.target.(target)
    %{state | moved: state.seen}
  end

  defp follow(state, {:watching, _}, target, sid) do
    on? = state.phone_on?
    check_phone(state, target, fn -> on?.(sid) end)
  end

  defp check_phone(state, target, check) do
    seen = state.seen + 1
    parent = self()
    Task.start(fn -> if check.(), do: send(parent, {:phone_checked, seen, target}) end)
    %{state | seen: seen}
  end

  defp eventually_away?(_away?, 0), do: false

  defp eventually_away?(away?, tries) do
    away?.() or
      (
        Process.sleep(@away_wait_ms)
        eventually_away?(away?, tries - 1)
      )
  end

  defp mode(state) do
    cond do
      state.active?.() ->
        :listening

      match?({_, _}, state.watch) and now() < elem(state.watch, 1) ->
        {:watching, elem(state.watch, 0)}

      true ->
        :off
    end
  end

  defp renew(state) do
    if is_nil(state.renewed) or now() - state.renewed >= @watch_renew_ms do
      state.renew.()
      %{state | renewed: now()}
    else
      state
    end
  end

  defp reset(state) do
    state
    |> stop_front()
    |> warning(nil)
    |> Map.merge(%{
      last_front: nil,
      last_title: nil,
      last_bindings: nil,
      last_target: nil,
      title_ready: false,
      renewed: nil
    })
  end

  defp now, do: System.monotonic_time(:millisecond)

  @impl true
  def terminate(_reason, state), do: state |> stop_stream() |> stop_front() |> warning(nil)

  defp focus_event?(%{
         "type" => "session_event",
         "payload" => %{
           "session_id" => sid,
           "event" => %{"type" => "active_window_changed", "payload" => %{"window_id" => wid}}
         }
       })
       when is_binary(sid) and is_binary(wid),
       do: true

  defp focus_event?(%{
         "type" => "session_event",
         "payload" => %{
           "session_id" => sid,
           "event" => %{
             "type" => "block_owner_changed",
             "payload" => %{"block_id" => bid, "owner" => owner, "reason" => "take"}
           }
         }
       })
       when is_binary(sid) and is_binary(bid) and is_binary(owner) and owner != "",
       do: true

  defp focus_event?(_), do: false

  @doc false
  def target(
        %{
          "type" => "session_event",
          "payload" => %{
            "session_id" => sid,
            "event" => %{"type" => "active_window_changed", "payload" => %{"window_id" => wid}}
          }
        },
        doc,
        fibers
      )
      when is_map(doc) and is_binary(sid) and is_binary(wid) do
    match_doc(doc, sid, fibers, &(&1["window_id"] == wid))
  end

  def target(
        %{
          "type" => "session_event",
          "payload" => %{
            "session_id" => sid,
            "event" => %{
              "type" => "block_owner_changed",
              "payload" => %{"block_id" => bid, "owner" => owner, "reason" => "take"}
            }
          }
        },
        doc,
        fibers
      )
      when is_map(doc) and is_binary(sid) and is_binary(bid) and is_binary(owner) and owner != "" do
    block_target(doc, sid, bid, fibers)
  end

  def target(_, _, _), do: nil

  defp block_target(doc, sid, bid, fibers)
       when is_map(doc) and is_binary(sid) and is_binary(bid) do
    match_doc(doc, sid, fibers, &(bid in [&1["block_id"], &1["page_block_id"]]))
  end

  defp block_target(_, _, _, _), do: nil

  @doc false
  def resolve_owned_target(clients, views_by_session, doc, fibers)
      when is_list(clients) and is_map(doc) and is_list(fibers) do
    app_clients = connected_app_clients(clients)

    if MapSet.size(app_clients) == 0 do
      nil
    else
      targets =
        for {sid, %{"windows" => windows} = view} <- views_by_session,
            is_binary(sid) and is_list(windows),
            %{"layers" => layers} <- active_windows(view, windows),
            is_list(layers),
            %{"blocks" => blocks} <- layers,
            is_list(blocks),
            %{"block_id" => bid, "owner" => owner} <- blocks,
            is_binary(bid) and MapSet.member?(app_clients, owner),
            target = block_target(doc, sid, bid, fibers),
            not is_nil(target),
            do: target

      case Enum.uniq_by(targets, &target_identity/1) do
        [target] -> target
        _ -> nil
      end
    end
  end

  def resolve_owned_target(_, _, _, _), do: nil

  defp active_windows(%{"active_window_id" => wid}, windows)
       when is_binary(wid) and wid != "" do
    case Enum.filter(windows, &(&1["window_id"] == wid)) do
      [_ | _] = active -> active
      [] -> windows
    end
  end

  defp active_windows(_view, windows), do: windows

  defp initial_phone_target(doc, fibers), do: initial_owner_target(doc, fibers, &Phone.clients/1)

  defp initial_owner_target(doc, fibers, clients \\ &Shuttle.Rex.clients/1) do
    runner = Shuttle.Env.app(:rex_runner, Shuttle.Runner.Default)

    case tracked_sessions(doc) do
      [] ->
        nil

      sessions ->
        with {:ok, clients} <- clients.(runner),
             true <- MapSet.size(connected_app_clients(clients)) > 0 do
          views_by_session =
            for sid <- sessions,
                {:ok, view} <- [Shuttle.Rex.view(runner, sid)],
                into: %{},
                do: {sid, view}

          resolve_owned_target(clients, views_by_session, doc, fibers)
        else
          _ -> nil
        end
    end
  end

  defp connected_app_clients(clients) do
    for %{"client_id" => id} = client <- clients,
        is_binary(id) and id != "",
        Shuttle.Rex.connected_app?(client),
        into: MapSet.new(),
        do: id
  end

  defp tracked_sessions(doc) when is_map(doc) do
    desk_sid = get_in(doc, ["desk", "session_id"])

    for section <- ["bindings", "places", "views"],
        entries when is_map(entries) <- [doc[section]],
        {_, %{"session_id" => sid}} <- entries,
        is_binary(sid) and sid != "" and sid != desk_sid,
        uniq: true,
        do: sid
  end

  defp tracked_sessions(_), do: []

  defp match_doc(doc, sid, fibers, match?) when is_map(doc) and is_binary(sid) do
    if get_in(doc, ["desk", "session_id"]) == sid do
      nil
    else
      find_binding(doc["bindings"], sid, match?, fibers) ||
        find_place(doc["places"], sid, match?, fibers) ||
        find_view(doc["views"], sid, match?, fibers)
    end
  end

  defp match_doc(_, _, _, _), do: nil

  defp find_binding(bindings, sid, match?, fibers) when is_map(bindings) do
    case Enum.find(bindings, fn {_, b} -> b["session_id"] == sid and match?.(b) end) do
      {_, %{"fiber" => id}} -> fiber_target(id, fibers)
      _ -> nil
    end
  end

  defp find_binding(_, _, _, _), do: nil

  defp find_place(places, sid, match?, fibers) when is_map(places) do
    case Enum.find(places, fn {_, p} -> p["session_id"] == sid and match?.(p) end) do
      {uid, place} ->
        fiber_target(uid, fibers) || (place["fiber"] && fiber_target(place["fiber"], fibers))

      _ ->
        nil
    end
  end

  defp find_place(_, _, _, _), do: nil

  defp find_view(views, sid, match?, fibers) when is_map(views) do
    case Enum.find(views, fn {_, v} -> v["session_id"] == sid and match?.(v) end) do
      {root, view} ->
        (view["uid"] && fiber_target(view["uid"], fibers)) ||
          fiber_target(view["fiber"] || root, fibers)

      _ ->
        nil
    end
  end

  defp find_view(_, _, _, _), do: nil

  @doc """
  The constitution a Rex window title names. Local `bindings`, `places` and
  `views` from `rex.json` map worker tabs, thread places and family Tab 1 views
  to their fibers; the `Desk` session leaves the target unchanged. A worker on
  another host is matched by the labels its own daemon projects from the fiber
  tree, which the served fibers carry with their `shuttle.host`.
  """
  def title_target(title, doc, fibers, own_host \\ Shuttle.Poller.own_host_id()) do
    if desk_title?(title) do
      nil
    else
      # Several windows or records on one fiber share a title and name the same constitution.
      case title_entries(title, doc, fibers) |> Enum.uniq_by(& &1.fiber) do
        [entry] -> fiber_target(entry.id, fibers) || fiber_target(entry.fiber, fibers)
        _ -> remote_title_target(title, fibers, own_host)
      end
    end
  end

  defp desk_title?(title) do
    norm = normalize_title(title)
    norm == "Desk - Desk" or String.ends_with?(norm, " - Desk")
  end

  defp remote_title_target(title, fibers, own_host) do
    alias Shuttle.Terminal.RexTree
    title = normalize_title(title)

    matches =
      fibers
      |> Enum.filter(fn fiber ->
        host = get_in(fiber, ["shuttle", "host"])
        path = fiber["slug"] || fiber["id"]

        is_binary(host) and host != own_host and is_binary(path) and
          Enum.any?(RexTree.readings(path), &String.contains?(title, String.slice(&1, 0, 100)))
      end)
      |> Enum.uniq_by(&{&1["uid"] || &1["id"], &1["shuttle"]["host"]})
      |> Enum.filter(fn fiber ->
        title in remote_titles(fiber, fibers)
      end)

    # Copies of one fiber on two hosts share a title; its live copy is the
    # worker. Of two live fibers a title fits, it names the one whose path ends
    # that way: a generic leaf is dropped only where no live path does.
    active = Enum.filter(matches, &(&1["status"] == "active"))
    [window | _] = String.split(title, " - ", parts: 2)

    ending =
      Enum.filter(
        active,
        &String.ends_with?("/" <> (&1["slug"] || &1["id"]), "/" <> bare(window))
      )

    case Enum.find([matches, active, ending], &match?([_], &1)) do
      [fiber] -> fiber_target(fiber["uid"] || fiber["id"], [fiber])
      nil -> nil
    end
  end

  defp title_entries(title, doc, fibers) when is_map(doc) do
    alias Shuttle.Terminal.RexTree
    norm = normalize_title(title)

    binding_entries =
      for {_, %{"fiber" => fiber, "family" => family} = b} <- doc["bindings"] || %{},
          is_binary(fiber) and is_binary(family) do
        title_entry(b, fiber, fiber, family, b["depth"] || 0)
      end

    place_entries =
      for {uid, %{"family" => family} = p} <- doc["places"] || %{},
          is_binary(family),
          fiber = p["fiber"] || fiber_path(uid, fibers),
          is_binary(fiber) do
        depth = p["depth"] || RexTree.family(fiber, fibers).depth
        title_entry(p, uid, fiber, family, depth)
      end

    view_entries =
      for {root, v} <- doc["views"] || %{},
          is_binary(root) and is_map(v) do
        family = v["family"] || root
        fiber = v["fiber"] || root
        title_entry(v, v["uid"] || fiber, fiber, family, 0)
      end

    entries = binding_entries ++ place_entries ++ view_entries

    names =
      RexTree.names(Enum.flat_map(entries, &[&1.fiber, &1.family]) ++ RexTree.live_paths(doc))

    # What Rex shows, a person's name included, else the name it is about to show.
    shown = fn entry, id, label ->
      get_in(doc, ["labels", entry.session_id || "", id || "", "shown"]) ||
        RexTree.display_label(label)
    end

    entries
    |> RexTree.layout(names)
    |> Enum.filter(fn entry ->
      window = shown.(entry, entry.window_id, entry.label)
      session = shown.(entry, entry.session_id, names[entry.family])
      norm == normalize_title(window <> " - " <> session)
    end)
  end

  defp title_entries(_, _, _), do: []

  defp title_entry(recorded, id, fiber, family, depth) do
    %{
      id: id,
      fiber: fiber,
      family: family,
      depth: depth,
      session_id: recorded["session_id"],
      window_id: recorded["window_id"]
    }
  end

  defp fiber_path(uid, fibers) do
    case Enum.find(fibers, &(uid in [&1["uid"], &1["id"], &1["slug"]])) do
      %{} = f -> f["slug"] || f["id"]
      _ -> nil
    end
  end

  # Every title a worker's own daemon could give its window, normalized as
  # titles are: which name it shows depends on what else is live there.
  defp remote_titles(fiber, fibers) do
    alias Shuttle.Terminal.RexTree
    family = RexTree.family(fiber["slug"] || fiber["id"], fibers)

    for name <- RexTree.readings(family.fiber),
        [%{label: label}] = RexTree.layout([family], %{family.fiber => name}),
        session <- RexTree.readings(family.family),
        do:
          normalize_title(RexTree.display_label(label)) <>
            " - " <> normalize_title(RexTree.display_label(session))
  end

  defp bare(window), do: String.replace(window, ~r/^[\s└]+/u, "")

  defp normalize_title(title) do
    title
    |> String.replace("\u2060", "")
    |> String.trim()
    |> strip_session_mark()
  end

  defp strip_session_mark("● " <> rest), do: rest
  defp strip_session_mark(title), do: String.replace(title, " - ● ", " - ")

  defp fiber_target(id, fibers) do
    case Enum.find(fibers, &(id in [&1["id"], &1["uid"], &1["slug"]])) do
      %{"shuttle" => shuttle} = fiber when is_map(shuttle) and map_size(shuttle) > 0 ->
        %{"fiber_id" => fiber["uid"] || id, "origin" => shuttle["host"], "name" => fiber["name"]}

      _ ->
        nil
    end
  end

  defp poll_title(%{title: nil} = state), do: state

  defp poll_title(state) do
    state = track_front(state)
    front = state.front

    if state.title_ready and not front,
      do: %{state | last_front: false},
      else: observe_title(state, front)
  end

  defp observe_title(state, front) do
    case state.title.() do
      {:ok, title} ->
        raised = front and state.last_front != true
        state = state |> warning(nil) |> Map.merge(%{title_ready: true, last_front: front})

        if not front or String.trim(title) == "" or desk_title?(title) do
          state
        else
          case state.bindings.() do
            {:ok, bindings} ->
              retry = is_nil(state.last_target) and rem(state.ticks, state.slow_every) == 0

              if raised or title != state.last_title or bindings != state.last_bindings or retry do
                target = title_target(title, bindings, state.fibers.())
                identity = target_identity(target)

                if target &&
                     (raised or title != state.last_title or identity != state.last_target) do
                  state.target.(target)
                end

                %{state | last_title: title, last_bindings: bindings, last_target: identity}
              else
                state
              end

            {:error, _} ->
              state
          end
        end

      {:error, reason} ->
        message =
          case reason do
            :accessibility ->
              "Rex session following needs macOS Accessibility: run ~/.local/bin/shuttle-rex-title --prompt and allow it. Following tab changes only."

            :no_helper ->
              "Rex session following needs ~/.local/bin/shuttle-rex-title; run make cli-install in a felt checkout. Following tab changes only."

            :unavailable ->
              "Rex window title unavailable; following tab changes only."
          end

        state
        |> warning(message)
        |> Map.put(:title_ready, false)
    end
  end

  defp target_identity(nil), do: nil
  defp target_identity(target), do: {target["fiber_id"], target["origin"]}

  defp warning(state, message) do
    delivery = {message, state.warning_receiver.()}

    if delivery == state.warning do
      state
    else
      state.warn.(message)
      %{state | warning: delivery}
    end
  end

  @doc false
  def read_title(runner \\ Shuttle.Runner.Default, helper \\ title_helper()) do
    if Shuttle.FS.exists?(helper) do
      case runner.cmd(helper, [], timeout_ms: 1_500, max_output_bytes: 4_096) do
        {title, 0} -> {:ok, String.trim_trailing(title, "\n")}
        {_, 3} -> {:error, :accessibility}
        _ -> {:error, :unavailable}
      end
    else
      {:error, :no_helper}
    end
  end

  # An unreadable frontmost app counts as Rex, so routing falls back to title changes.
  @doc false
  def rex_front?(runner \\ Shuttle.Runner.Default) do
    lsappinfo = &runner.cmd("/usr/bin/lsappinfo", &1, timeout_ms: 1_500, max_output_bytes: 4_096)

    with {front, 0} <- lsappinfo.(["front"]),
         {out, 0} <- lsappinfo.(["info", "-only", "bundleid", String.trim(front)]) do
      out =~ ~s{bundleID="com.superlogical.rex} or out =~ ~s{bundleID="dev.coey.rexweb}
    else
      _ -> true
    end
  end

  defp rex_front_line?(line) do
    line =~ ~s("CFBundleIdentifier"="com.superlogical.rex) or
      line =~ ~s("CFBundleIdentifier"="dev.coey.rexweb)
  end

  defp title_helper, do: Path.join(Shuttle.Env.home(), ".local/bin/shuttle-rex-title")

  defp listening?, do: rex?() and Shuttle.Voice.snapshot().enabled

  defp rex?, do: Shuttle.Terminal.primary() == Shuttle.Terminal.Rex

  defp command do
    case Shuttle.Rex.bin() do
      nil -> nil
      bin -> {bin, Shuttle.Rex.flags() ++ ["events", "--all", "--json"]}
    end
  end

  defp ensure_stream(%{port: port} = state) when is_port(port), do: state
  defp ensure_stream(state), do: start_stream(state)

  defp start_stream(state) do
    case state.command.() do
      nil ->
        state

      {bin, args} ->
        %{state | port: open_stream(bin, args), discard: false}
        |> start_initial_owner()
    end
  end

  defp start_initial_owner(%{initial_owner: nil} = state),
    do: %{state | initial_owner_ref: nil}

  defp start_initial_owner(state) do
    ref = make_ref()
    parent = self()
    bindings = state.bindings
    fibers = state.fibers

    initial_owner =
      if mode(state) == :listening, do: state.initial_owner, else: state.initial_phone

    Task.start(fn ->
      target =
        case bindings.() do
          {:ok, doc} -> initial_owner.(doc, fibers.())
          _ -> nil
        end

      send(parent, {:initial_owner_target, ref, target})
    end)

    %{state | initial_owner_ref: ref}
  end

  defp stop_stream(%{port: nil, initial_owner_ref: nil} = state), do: state

  defp stop_stream(state) do
    if is_port(state.port), do: close(state.port)
    %{state | port: nil, discard: false, initial_owner_ref: nil}
  end

  # The frontmost app is read once as its listener starts, then follows the
  # listener's lines. Without a listener it is read on every tick.
  defp track_front(%{front_port: port} = state) when is_port(port), do: state

  defp track_front(state) do
    case state.front_events.() do
      nil -> %{state | front: state.front?.()}
      {bin, args} -> %{state | front_port: open_stream(bin, args), front: state.front?.()}
    end
  end

  defp stop_front(%{front_port: nil} = state), do: %{state | front: nil}

  defp stop_front(state) do
    close(state.front_port)
    %{state | front_port: nil, front: nil}
  end

  defp front_events, do: {"/usr/bin/lsappinfo", ["listen", "+becameFrontmost", "forever"]}

  defp open_stream(bin, args) do
    Port.open({:spawn_executable, Shuttle.Env.find_executable("sh")}, [
      :binary,
      :exit_status,
      :use_stdio,
      :hide,
      {:line, 65_536},
      {:args, ["-c", @stream, "sh", bin | args]}
    ])
  end

  defp close(port), do: if(Port.info(port), do: Port.close(port))
end
