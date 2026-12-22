defmodule Shuttle.Terminal.RexLayout do
  @moduledoc """
  Desired-state layout planner and executor for Shuttle's Rex sessions,
  windows, and thread page places.

  When `pages.enabled` is on, each thread gets a **place** — one Rex window
  holding its thread page pane, with a live worker's chat block split on the
  left (`[chat | page]`). A thread has a desired place while it has a live
  worker, waits on the human (ask or review), or was gone to (`asked_at`)
  within the grace window (24 h). Tempered and discarded threads drop their
  places unless explicitly opened on demand (`on_demand: true`) within the
  grace window.

  `desired/1` and `plan/2` are pure functions. `plan/2` never closes a chat
  block, never touches non-Shuttle sessions or human blocks, and never closes
  the active window of a focused session.
  """

  import Kernel, except: [apply: 2, apply: 3]

  require Logger

  alias Shuttle.{
    Board,
    FiberDocuments,
    Lifecycle,
    Poller,
    RemoteTemporalRegistry,
    Rex,
    RetainedTerminal
  }

  alias Shuttle.Terminal.Rex, as: Backend
  alias Shuttle.Terminal.RexBindings, as: Bindings
  alias Shuttle.Terminal.RexPages, as: Pages
  alias Shuttle.Terminal.RexTree, as: Tree

  @default_grace_seconds 86_400

  alias Shuttle.Terminal.RexLayout.Planner

  defdelegate chosen_roots_from_channels(records, fibers, family_fibers \\ nil, own_host_id \\ nil),
    to: Planner

  defdelegate desired(inputs), to: Planner
  defdelegate plan(observed, desired), to: Planner
  defdelegate plan_session_order(current_order, opts), to: Planner
  defdelegate apply_pure(observed, actions), to: Planner

  defp resolve_sid({:new, root}, created), do: Map.fetch!(created, root)
  defp resolve_sid(sid, _created), do: sid

  # --- Effectful observation, execution, and entry points ---

  @doc "Observe Rex sessions, Shuttle family windows/blocks, focused sessions, and rex.json."
  def observe(runner) do
    with {:ok, doc} <- Bindings.read(),
         {:ok, raw_sessions} <- Rex.sessions(runner) do
      families = doc["families"] || %{}
      shuttle_sids = MapSet.new(Map.values(families))
      focused = observe_focused_sessions(runner, raw_sessions)

      sessions_result =
        Enum.reduce_while(raw_sessions, {:ok, %{}}, fn s, {:ok, acc} ->
          sid = s["session_id"]

          if MapSet.member?(shuttle_sids, sid) do
            case observe_session(runner, sid, s["label"] || "") do
              {:ok, observed_session} -> {:cont, {:ok, Map.put(acc, sid, observed_session)}}
              {:error, :not_found} -> {:cont, {:ok, acc}}
              error -> {:halt, error}
            end
          else
            {:cont,
             {:ok,
              Map.put(acc, sid, %{
                session_id: sid,
                label: s["label"] || "",
                active_window_id: nil,
                windows: [],
                blocks: []
              })}}
          end
        end)

      with {:ok, sessions} <- sessions_result do
        {:ok,
         %{
           server: doc["server"],
           sessions: sessions,
           session_order: Enum.map(raw_sessions, & &1["session_id"]),
           desk_session_id: get_in(doc, ["desk", "session_id"]),
           focused_sessions: focused,
           families: families,
           bindings: doc["bindings"] || %{},
           viewers: doc["viewers"] || %{},
           places: doc["places"] || %{},
           views: doc["views"] || %{},
           chosen_roots: doc["chosen_roots"],
           retained_session_ids: RetainedTerminal.session_ids()
         }}
      end
    end
  end

  # `raw_sessions` was listed before the lock. A session gone since then answers
  # not_found to its own read; one made since then is listed again.
  defp observe_family(runner, root, focused, raw_sessions) do
    with {:ok, doc} <- Bindings.read(),
         sid = get_in(doc, ["families", root]),
         listed? = is_nil(sid) or Enum.any?(raw_sessions, &(&1["session_id"] == sid)),
         {:ok, raw_sessions} <- if(listed?, do: {:ok, raw_sessions}, else: Rex.sessions(runner)) do
      raw = sid && Enum.find(raw_sessions, &(&1["session_id"] == sid))

      sessions_result =
        if raw do
          case observe_session(runner, sid, raw["label"] || "") do
            {:ok, observed_session} -> {:ok, %{sid => observed_session}}
            {:error, :not_found} -> {:ok, %{}}
            error -> error
          end
        else
          {:ok, %{}}
        end

      with {:ok, sessions} <- sessions_result do
        families = if sid, do: %{root => sid}, else: %{}

        bindings =
          Map.filter(doc["bindings"] || %{}, fn {_k, b} ->
            b["family"] == root or (sid != nil and b["session_id"] == sid)
          end)

        places =
          Map.filter(doc["places"] || %{}, fn {_uid, p} ->
            p["family"] == root or (sid != nil and p["session_id"] == sid)
          end)

        views =
          Map.filter(doc["views"] || %{}, fn {fam, v} ->
            fam == root or (sid != nil and v["session_id"] == sid)
          end)

        {:ok,
         %{
           server: doc["server"],
           sessions: sessions,
           focused_sessions: focused,
           families: families,
           bindings: bindings,
           viewers: doc["viewers"] || %{},
           places: places,
           views: views
         }}
      end
    end
  end

  defp observe_session(runner, sid, label) do
    with {:ok, view} <- Rex.call(runner, "session.view", %{}, session: sid),
         {:ok, blocks} <- Rex.blocks(runner, sid) do
      norm_blocks =
        Enum.map(blocks, fn b ->
          %{
            block_id: b["block_id"],
            label: b["label"],
            window_id: b["window_id"],
            placement: b["placement"] || if(b["window_id"], do: "placed", else: "detached")
          }
        end)

      norm_windows =
        Enum.map(view["windows"] || [], fn w ->
          wid = w["window_id"]
          bids = for b <- norm_blocks, b.window_id == wid, do: b.block_id
          %{window_id: wid, label: w["label"] || "", block_ids: bids}
        end)

      {:ok,
       %{
         session_id: sid,
         label: label,
         active_window_id: view["active_window_id"],
         windows: norm_windows,
         blocks: norm_blocks
       }}
    end
  end

  defp observe_focused_sessions(runner, raw_sessions) do
    from_sessions =
      for s <- raw_sessions,
          s["attached"] == true or
            (is_integer(s["attached_clients"]) and s["attached_clients"] > 0),
          into: MapSet.new(),
          do: s["session_id"]

    from_clients =
      case Rex.command(runner, ["client", "ls", "--json"]) do
        {:ok, output} ->
          case Jason.decode(output) do
            {:ok, %{"clients" => clients}} when is_list(clients) ->
              for c <- clients,
                  match?(%{"info" => %{"kind" => "app"}}, c),
                  sid <- client_sessions(c),
                  into: MapSet.new(),
                  do: sid

            _ ->
              MapSet.new()
          end

        _ ->
          MapSet.new()
      end

    MapSet.union(from_sessions, from_clients)
  end

  defp client_sessions(client) do
    direct =
      [client["focused_session_id"], client["session_id"]]
      |> Enum.filter(&is_binary/1)

    attached =
      case client["attached_sessions"] do
        list when is_list(list) -> Enum.filter(list, &is_binary/1)
        _ -> []
      end

    direct ++ attached
  end

  @doc "Execute a list of planned actions against `runner`."
  def apply(runner, actions, opts \\ []) do
    server = Keyword.get(opts, :server)
    locked? = Keyword.get(opts, :locked?, false)

    result =
      Enum.reduce_while(
        actions,
        {:ok, %{created: %{}, server: server, any_created?: false}},
        fn action, {:ok, state} ->
          case apply_one(runner, action, state, locked?) do
            {:ok, next_state} -> {:cont, {:ok, next_state}}
            error -> {:halt, error}
          end
        end
      )

    case result do
      {:ok, %{any_created?: true}} ->
        unless locked?, do: RetainedTerminal.keep_last(runner)
        if locked?, do: {:ok, :created}, else: :ok

      {:ok, _} ->
        if locked?, do: {:ok, :unchanged}, else: :ok

      error ->
        error
    end
  end

  defp maybe_lock(true, _root, fun), do: fun.()
  defp maybe_lock(false, nil, fun), do: fun.()
  defp maybe_lock(false, root, fun), do: Backend.family_lock(root, fun)

  defp apply_one(_runner, {:delete_family, %{family: root, session_id: sid}}, state, _locked?) do
    with :ok <- Bindings.delete_family(root, sid), do: {:ok, state}
  end

  defp apply_one(_runner, {:delete_place, %{uid: uid, observed: observed}}, state, _locked?) do
    with :ok <- Bindings.delete_place(uid, observed), do: {:ok, state}
  end

  defp apply_one(_runner, {:delete_view, %{family: root, observed: observed}}, state, _locked?) do
    with :ok <- Bindings.delete_view(root, observed), do: {:ok, state}
  end

  defp apply_one(runner, {:record_place, %{uid: uid, place: place}}, state, _locked?) do
    with {:ok, server, state} <- ensure_server_id(runner, state),
         :ok <- Bindings.put_place(uid, place, server) do
      {:ok, state}
    end
  end

  defp apply_one(runner, {:record_view, %{family: root, view: view}}, state, _locked?) do
    with {:ok, server, state} <- ensure_server_id(runner, state),
         :ok <- Bindings.put_view(root, view, server) do
      {:ok, state}
    end
  end

  defp apply_one(
         _runner,
         {:update_view, %{family: root, observed_view: obs_view, fields: fields}},
         state,
         _locked?
       ) do
    with :ok <- if(obs_view, do: Bindings.update_view(root, obs_view, fields), else: :ok),
         do: {:ok, state}
  end

  defp apply_one(runner, {:record_chosen_roots, %{chosen_roots: roots}}, state, _locked?) do
    with {:ok, server, state} <- ensure_server_id(runner, state),
         :ok <- Bindings.put_chosen_roots(roots, server) do
      {:ok, state}
    end
  end

  defp apply_one(runner, {:move_session, %{session_id: sid_ref, index: idx}}, state, _locked?) do
    sid = resolve_sid(sid_ref, state.created)

    case Rex.command(runner, ["session", "move", sid, "--index", Integer.to_string(idx + 1)]) do
      {:ok, _} -> {:ok, state}
      {:error, :not_found} -> {:ok, state}
      error -> error
    end
  end

  defp apply_one(
         _runner,
         {:update_place,
          %{
            uid: uid,
            observed_place: obs_place,
            observed_binding: obs_binding,
            binding_name: bname,
            fields: fields
          }},
         state,
         _locked?
       ) do
    with :ok <- if(obs_place, do: Bindings.update_place(uid, obs_place, fields), else: :ok),
         :ok <-
           if(bname && obs_binding, do: Bindings.put_page(bname, obs_binding, fields), else: :ok) do
      {:ok, state}
    end
  end

  defp apply_one(
         runner,
         {:create_session, %{family: root, label: label} = args},
         state,
         locked?
       ) do
    view = Map.get(args, :view)
    dp = Map.get(args, :place)
    target = view || dp

    maybe_lock(locked?, root, fn ->
      with {:ok, server, state} <- ensure_server_id(runner, state),
           {:ok, page_blk} <- Pages.page_block(target.url),
           spec = %{
             "label" => label,
             "initial_windows" => [
               %{
                 "window_label" => target.window_label,
                 "layout" => %{"block" => page_blk}
               }
             ]
           },
           {:ok,
            %{
              "session_id" => "session:" <> _ = sid,
              "initial_windows" => [
                %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}
              ]
            }} <- Rex.create(runner, spec, timeout_ms: Pages.launch_timeout_ms()),
           :ok <- Bindings.put_family(root, sid, server),
           :ok <-
             if(view != nil,
               do: Bindings.put_view(root, view_record(sid, wid, bid, view), server),
               else: :ok
             ),
           :ok <-
             if(dp != nil,
               do: Bindings.put_place(dp.uid, place_record(sid, wid, bid, dp), server),
               else: :ok
             ) do
        {:ok, %{state | created: Map.put(state.created, root, sid), any_created?: true}}
      else
        {:ok, reply} ->
          {:error, {:unknown, "invalid Rex session.create reply: #{inspect(reply)}"}}

        error ->
          error
      end
    end)
  end

  defp apply_one(
         runner,
         {:new_view_window, %{session_id: sid_ref, family: root, view: view} = args},
         state,
         locked?
       ) do
    sid = resolve_sid(sid_ref, state.created)
    dp = Map.get(args, :place)

    maybe_lock(locked?, root, fn ->
      with {:ok, server, state} <- ensure_server_id(runner, state),
           {:ok, page_blk} <- Pages.page_block(view.url),
           spec = %{"window_label" => view.window_label, "layout" => %{"block" => page_blk}},
           {:ok, %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}} <-
             Rex.new_window(runner, sid, spec, timeout_ms: Pages.launch_timeout_ms()),
           :ok <- move_window_first(runner, sid, wid),
           :ok <- Bindings.put_view(root, view_record(sid, wid, bid, view), server),
           :ok <-
             if(dp != nil,
               do: Bindings.put_place(dp.uid, place_record(sid, wid, bid, dp), server),
               else: :ok
             ) do
        {:ok, state}
      else
        {:ok, reply} -> {:error, {:unknown, "invalid Rex new_window reply: #{inspect(reply)}"}}
        error -> error
      end
    end)
  end

  defp apply_one(
         runner,
         {:new_window, %{session_id: sid_ref, family: root, place: dp}},
         state,
         locked?
       ) do
    sid = resolve_sid(sid_ref, state.created)

    maybe_lock(locked?, root, fn ->
      with {:ok, server, state} <- ensure_server_id(runner, state),
           {:ok, page_blk} <- Pages.page_block(dp.url),
           spec = %{"window_label" => dp.window_label, "layout" => %{"block" => page_blk}},
           {:ok, %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}} <-
             Rex.new_window(runner, sid, spec, timeout_ms: Pages.launch_timeout_ms()),
           place = place_record(sid, wid, bid, dp),
           :ok <- Bindings.put_place(dp.uid, place, server) do
        {:ok, state}
      else
        {:ok, reply} -> {:error, {:unknown, "invalid Rex new_window reply: #{inspect(reply)}"}}
        error -> error
      end
    end)
  end

  defp apply_one(
         runner,
         {:new_split,
          %{
            session_id: sid,
            window_id: wid,
            anchor_id: anchor_id,
            uid: uid,
            url: url,
            family: root,
            fiber: fiber,
            depth: depth,
            asked_at: asked_at,
            binding_name: bname,
            observed_binding: obs_binding
          } = args},
         state,
         locked?
       ) do
    maybe_lock(locked?, root, fn ->
      with {:ok, server, state} <- ensure_server_id(runner, state),
           {:ok, page_blk} <- Pages.page_block(url),
           {:ok, %{"block_ids" => ["block:" <> _ = page_id]}} <-
             Rex.call(
               runner,
               "session.new_split",
               %{
                 "anchor_id" => anchor_id,
                 "direction" => "horizontal",
                 "side" => "after",
                 "ratio" => 0.5,
                 "layout" => %{"block" => page_blk},
                 "focus" => false
               },
               session: sid,
               timeout_ms: Pages.split_timeout_ms()
             ),
           place = %{
             "session_id" => sid,
             "window_id" => wid,
             "page_block_id" => page_id,
             "family" => root,
             "fiber" => fiber,
             "depth" => depth,
             "asked_at" => asked_at,
             "page_closed" => false
           },
           :ok <-
             if(Map.get(args, :record_place?, true),
               do: Bindings.put_place(uid, place, server),
               else: :ok
             ),
           :ok <-
             if(Map.get(args, :record_view?, false),
               do:
                 Bindings.put_view(
                   root,
                   %{
                     "session_id" => sid,
                     "window_id" => wid,
                     "page_block_id" => page_id,
                     "family" => root,
                     "fiber" => fiber,
                     "uid" => uid,
                     "page_closed" => false
                   },
                   server
                 ),
               else: :ok
             ),
           :ok <-
             if(bname && obs_binding,
               do: Bindings.put_page(bname, obs_binding, %{"page_block_id" => page_id}),
               else: :ok
             ) do
        {:ok, state}
      else
        {:ok, reply} -> {:error, {:unknown, "invalid Rex split reply: #{inspect(reply)}"}}
        error -> error
      end
    end)
  end

  defp apply_one(runner, {:close_block, %{session_id: sid, block_id: bid} = args}, state, locked?) do
    maybe_lock(locked?, args[:family], fn ->
      result =
        case Rex.call(runner, "block.close", %{"block_id" => bid}, session: sid) do
          {:ok, _} -> :ok
          {:error, :not_found} -> :ok
          error -> error
        end

      with :ok <- result,
           :ok <- Bindings.clear_page_blocks(MapSet.new([bid])) do
        {:ok, state}
      end
    end)
  end

  defp apply_one(
         runner,
         {:close_window, %{session_id: sid, window_id: wid, family: root} = args},
         state,
         locked?
       ) do
    maybe_lock(locked?, root, fn ->
      result =
        case Rex.close_window(runner, sid, wid) do
          {:ok, _} -> :ok
          {:error, :not_found} -> :ok
          error -> error
        end

      with :ok <- result,
           :ok <-
             if(args[:uid] && args[:observed],
               do: Bindings.delete_place(args[:uid], args[:observed]),
               else: :ok
             ),
           :ok <-
             if(args[:view_family] && args[:observed_view],
               do: Bindings.delete_view(args[:view_family], args[:observed_view]),
               else: :ok
             ) do
        {:ok, state}
      end
    end)
  end

  defp apply_one(runner, {:close_session, %{session_id: sid, family: root}}, state, locked?) do
    maybe_lock(locked?, root, fn ->
      result =
        case Rex.destroy(runner, sid) do
          {:ok, _} -> :ok
          {:error, :not_found} -> :ok
          error -> error
        end

      with :ok <- result,
           :ok <- Bindings.delete_family(root, sid) do
        {:ok, state}
      end
    end)
  end

  defp apply_one(
         runner,
         {:set_label, %{target: :session, session_id: sid, label: label}},
         state,
         _locked?
       ) do
    case Rex.call(runner, "session.set_label", %{"label" => label}, session: sid) do
      {:ok, _} -> {:ok, state}
      {:error, :not_found} -> {:ok, state}
      error -> error
    end
  end

  defp apply_one(
         runner,
         {:set_label, %{target: :window, session_id: sid, window_id: wid, label: label}},
         state,
         _locked?
       ) do
    case Rex.call(runner, "session.set_window_label", %{"window_id" => wid, "label" => label},
           session: sid
         ) do
      {:ok, _} -> {:ok, state}
      {:error, :not_found} -> {:ok, state}
      error -> error
    end
  end

  defp ensure_server_id(_runner, %{server: server} = state) when is_binary(server),
    do: {:ok, server, state}

  defp ensure_server_id(runner, state) do
    with {:ok, %{"host_id" => server}} <- Rex.whoami(runner) do
      {:ok, server, %{state | server: server}}
    end
  end

  defp place_record(sid, wid, bid, dp), do: Planner.place_record(sid, wid, bid, dp)
  defp view_record(sid, wid, bid, view), do: Planner.view_record(sid, wid, bid, view)

  @doc """
  Reconcile Rex's Shuttle family sessions and thread places with desired state.
  Each family is observed, planned, and mutated atomically under its
  `family_lock/2`, eliminating TOCTOU races with concurrent launches.
  """
  def reconcile(runner, opts \\ []) do
    case Shuttle.Host.pages() do
      {:ok, %{base: base, desk: desk?}} ->
        {fibers, fibers_loaded?} = load_fibers(opts)
        family_fibers = load_family_fibers(opts, fibers)
        now = Keyword.get(opts, :now, DateTime.utc_now())
        grace = Keyword.get(opts, :grace_seconds, @default_grace_seconds)
        own_host_id = Keyword.get(opts, :own_host_id, Poller.own_host_id())

        with {:ok, %{"host_id" => server} = identity} <- Rex.whoami(runner),
             :ok <- Backend.reconcile(runner, identity),
             :ok <- Pages.upgrade_stale_holders(runner),
             {:ok, doc} <- Bindings.read(),
             {:ok, raw_sessions} <- Rex.sessions(runner) do
          chosen_roots =
            cond do
              Keyword.has_key?(opts, :chosen_roots) -> Keyword.fetch!(opts, :chosen_roots)
              not fibers_loaded? -> doc["chosen_roots"] || []
              true -> load_chosen_roots(fibers, family_fibers, own_host_id)
            end

          focused = observe_focused_sessions(runner, raw_sessions)

          # Discover all candidate family roots across rex.json and desired fibers.
          seed_desired =
            desired(%{
              fibers: fibers,
              family_fibers: family_fibers,
              fibers_loaded?: fibers_loaded?,
              bindings: doc["bindings"] || %{},
              places: doc["places"] || %{},
              views: doc["views"] || %{},
              chosen_roots: chosen_roots,
              now: now,
              grace_seconds: grace,
              pages_base: base,
              own_host_id: own_host_id
            })

          roots =
            (Map.keys(doc["families"] || %{}) ++
               Map.keys(doc["views"] || %{}) ++
               Enum.map(Map.values(doc["places"] || %{}), & &1["family"]) ++
               Map.keys(seed_desired.families))
            |> Enum.filter(&is_binary/1)
            |> Enum.uniq()
            |> Enum.sort()

          result =
            Enum.reduce_while(roots, {:ok, false}, fn root, {:ok, any_created?} ->
              fam_result =
                Backend.family_lock(root, fn ->
                  with {:ok, observed} <- observe_family(runner, root, focused, raw_sessions) do
                    des_all =
                      desired(%{
                        fibers: fibers,
                        family_fibers: family_fibers,
                        fibers_loaded?: fibers_loaded?,
                        bindings: observed.bindings,
                        places: observed.places,
                        views: observed.views,
                        chosen_roots: chosen_roots,
                        sessions: observed.sessions,
                        now: now,
                        grace_seconds: grace,
                        pages_base: base,
                        own_host_id: own_host_id
                      })

                    des_root = scope_desired(des_all, root)
                    actions = plan(observed, des_root)

                    apply(runner, actions,
                      server: observed.server || server,
                      locked?: true
                    )
                  end
                end)

              case fam_result do
                {:ok, :created} -> {:cont, {:ok, true}}
                {:ok, :unchanged} -> {:cont, {:ok, any_created?}}
                error -> {:halt, error}
              end
            end)

          chosen_changed? =
            seed_desired.chosen_roots != doc["chosen_roots"] and
              not (seed_desired.chosen_roots == [] and doc["chosen_roots"] == nil)

          with {:ok, family_created?} <- result,
               {:ok, desk_created?} <- reconcile_desk(runner, server, identity, base, desk?) do
            if family_created? or desk_created? or chosen_changed? do
              apply_session_order(runner, server, seed_desired.chosen_roots, opts)
            end

            :ok
          end
        end

      nil ->
        with {:ok, _} <- remove_desk(runner), do: Pages.reconcile(runner)

      {:error, message} ->
        {:error, [message]}
    end
  end

  @doc """
  Ensure a global page (`RexPages.surfaces/0`) stands in Rex's Desk session,
  reopening a tab the human closed, and return its binding.
  """
  def ensure_surface(runner, kind) do
    case Shuttle.Host.pages() do
      {:ok, %{base: base, desk: true}} ->
        with {:ok, %{"host_id" => server} = identity} <- Rex.whoami(runner),
             :ok <- Backend.reconcile(runner, identity),
             {:ok, _} <- reconcile_desk(runner, server, identity, base, true, kind),
             {:ok, doc} <- Bindings.read() do
          case doc[Atom.to_string(kind)] do
            %{"session_id" => _, "window_id" => "window:" <> _} = entry -> {:ok, entry}
            _ -> {:error, {:unavailable, kind}}
          end
        end

      {:error, message} ->
        {:error, message}

      _ ->
        {:error, :desk_disabled}
    end
  end

  # The Desk session holds every global page: the Desk as its first window,
  # the others (`desk_tabs/0`) as tabs after it. A tab the human closed stays
  # closed in that session until `reopen` names it or the session is new.
  defp reconcile_desk(runner, server, identity, base, enabled?, reopen \\ nil)

  defp reconcile_desk(runner, server, identity, base, true, reopen) do
    Backend.family_lock(:desk, fn ->
      with {:ok, doc} <- Bindings.read(),
           {:ok, raw_sessions} <- Rex.sessions(runner) do
        desk = if doc["server"] in [nil, server], do: doc["desk"], else: nil
        sid = desk && desk["session_id"]
        session_alive? = is_binary(sid) and Enum.any?(raw_sessions, &(&1["session_id"] == sid))

        desk_result =
          if session_alive? do
            case Rex.blocks(runner, sid) do
              {:ok, blocks} ->
                if Enum.any?(
                     blocks,
                     &(&1["block_id"] == desk["page_block_id"] and
                         &1["window_id"] == desk["window_id"])
                   ) do
                  {:ok, sid, false, blocks}
                else
                  case restore_desk_window(runner, sid, server, identity, base) do
                    {:ok, new_sid, created?} ->
                      {:ok, new_sid, created?, if(created?, do: [], else: blocks)}

                    error ->
                      error
                  end
                end

              {:error, :not_found} ->
                with {:ok, new_sid} <- create_desk_session(runner, server, identity, base),
                     do: {:ok, new_sid, true, []}

              error ->
                error
            end
          else
            with {:ok, new_sid} <- create_desk_session(runner, server, identity, base),
                 do: {:ok, new_sid, true, []}
          end

        with {:ok, desk_sid, created?, blocks} <- desk_result,
             :ok <-
               each_ok(desk_tabs(), fn kind ->
                 ensure_tab(
                   runner,
                   kind,
                   desk_sid,
                   doc,
                   server,
                   identity,
                   base,
                   blocks,
                   kind == reopen
                 )
               end) do
          {:ok, created?}
        end
      end
    end)
  end

  defp reconcile_desk(runner, _server, _identity, _base, false, _reopen), do: remove_desk(runner)

  defp desk_tabs, do: Pages.surface_kinds() -- [:desk]

  defp ensure_tab(runner, kind, sid, doc, server, identity, base, blocks, reopen?) do
    key = Atom.to_string(kind)
    entry = if doc["server"] in [nil, server], do: doc[key], else: nil
    here? = is_map(entry) and entry["session_id"] == sid

    cond do
      here? and
          Enum.any?(
            blocks,
            &(&1["block_id"] == entry["page_block_id"] and &1["window_id"] == entry["window_id"])
          ) ->
        :ok

      here? and reopen? ->
        open_tab(runner, kind, sid, server, identity, base)

      # Closed by the human in this session.
      here? and is_nil(entry["window_id"]) ->
        :ok

      # Its window is gone: the human closed it; remember that for this session.
      here? ->
        Bindings.put_surface(key, %{"session_id" => sid}, server)

      true ->
        open_tab(runner, kind, sid, server, identity, base)
    end
  end

  defp open_tab(runner, kind, sid, server, identity, base) do
    url = Pages.surface_url(base, kind)

    with {:ok, page_blk} <- Pages.page_block(url),
         spec = %{"window_label" => surface_label(kind), "layout" => %{"block" => page_blk}},
         {:ok, %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}} <-
           Rex.new_window(runner, sid, spec, timeout_ms: Pages.launch_timeout_ms()),
         entry = %{"session_id" => sid, "window_id" => wid, "page_block_id" => bid, "url" => url},
         :ok <- Bindings.put_surface(Atom.to_string(kind), entry, server),
         :ok <- maybe_set_instance(identity) do
      :ok
    else
      {:ok, reply} -> {:error, {:unknown, "invalid Rex new_window reply: #{inspect(reply)}"}}
      error -> error
    end
  end

  defp surface_label(kind), do: Keyword.fetch!(Pages.surfaces(), kind)

  defp create_desk_session(runner, server, identity, base) do
    with {:ok, page_blk} <- Pages.page_block(Pages.surface_url(base, :desk)),
         spec = %{
           "label" => "Desk",
           "initial_windows" => [
             %{"window_label" => surface_label(:desk), "layout" => %{"block" => page_blk}}
           ]
         },
         {:ok,
          %{
            "session_id" => "session:" <> _ = sid,
            "initial_windows" => [
              %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}
            ]
          }} <- Rex.create(runner, spec, timeout_ms: Pages.launch_timeout_ms()),
         :ok <- move_desk_first(runner, sid),
         desk = %{"session_id" => sid, "window_id" => wid, "page_block_id" => bid},
         :ok <- Bindings.put_surface("desk", desk, server),
         :ok <- maybe_set_instance(identity) do
      {:ok, sid}
    else
      {:ok, reply} -> {:error, {:unknown, "invalid Rex session.create reply: #{inspect(reply)}"}}
      error -> error
    end
  end

  defp restore_desk_window(runner, sid, server, identity, base) do
    with {:ok, page_blk} <- Pages.page_block(Pages.surface_url(base, :desk)),
         spec = %{"window_label" => surface_label(:desk), "layout" => %{"block" => page_blk}},
         {:ok, %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}} <-
           Rex.new_window(runner, sid, spec, timeout_ms: Pages.launch_timeout_ms()),
         desk = %{"session_id" => sid, "window_id" => wid, "page_block_id" => bid},
         :ok <- Bindings.put_surface("desk", desk, server),
         :ok <- maybe_set_instance(identity) do
      {:ok, sid, false}
    else
      {:error, :not_found} ->
        with {:ok, new_sid} <- create_desk_session(runner, server, identity, base),
             do: {:ok, new_sid, true}

      {:ok, reply} ->
        {:error, {:unknown, "invalid Rex new_window reply: #{inspect(reply)}"}}

      error ->
        error
    end
  end

  # Close every global page's window, the tabs before the Desk, then the
  # sessions they leave empty.
  defp remove_desk(runner) do
    Backend.family_lock(:desk, fn ->
      with {:ok, doc} <- Bindings.read() do
        entries =
          for key <- Enum.reverse(Bindings.surface_keys()), is_map(doc[key]), do: {key, doc[key]}

        sids =
          entries
          |> Enum.map(fn {_, entry} -> entry["session_id"] end)
          |> Enum.filter(&is_binary/1)
          |> Enum.uniq()

        with :ok <-
               each_ok(entries, fn {key, entry} -> remove_surface_window(runner, key, entry) end),
             :ok <- each_ok(sids, &destroy_empty_desk(runner, &1)) do
          {:ok, false}
        end
      end
    end)
  end

  defp remove_surface_window(runner, key, %{"session_id" => sid, "window_id" => wid} = entry)
       when is_binary(wid) do
    with :ok <- close_window_if_present(runner, sid, wid),
         do: Bindings.delete_surface(key, entry)
  end

  defp remove_surface_window(_runner, key, entry), do: Bindings.delete_surface(key, entry)

  defp each_ok(items, fun) do
    Enum.reduce_while(items, :ok, fn item, :ok ->
      case fun.(item) do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  @doc """
  Close the Rex place window for `identifier` (a fiber uid or slug) when it
  holds nothing but pages, and drop its place entry from `rex.json`. A window
  that is another fiber's Tab 1 family view stays; the fiber's own view
  closes with its entry. The window closes even while the human looks at it:
  this is the human's own close of the thread. Best-effort; returns `:ok` when
  no place exists.
  """
  @spec close_place(module(), String.t()) :: :ok
  def close_place(runner, identifier) when is_binary(identifier) and identifier != "" do
    with {:ok, doc} <- Bindings.read(),
         {uid, place} <- find_place_entry(doc["places"] || %{}, identifier) do
      sid = place["session_id"]
      wid = place["window_id"]

      view =
        Enum.find(doc["views"] || %{}, fn {_root, v} ->
          v["session_id"] == sid and v["window_id"] == wid
        end)

      own_view? = match?({_, %{"uid" => ^uid}}, view)

      if view == nil or own_view? do
        with {:ok, blocks} <- Rex.blocks(runner, sid),
             true <- Enum.all?(blocks, &(&1["window_id"] != wid or raw_page_block?(&1))),
             :ok <- close_window_if_present(runner, sid, wid),
             true <- own_view? do
          {root, entry} = view
          Bindings.delete_view(root, entry)
        end
      end

      _ = Bindings.delete_place(uid, place)
      :ok
    else
      _ -> :ok
    end
  end

  def close_place(_runner, _identifier), do: :ok

  defp find_place_entry(places, identifier) when is_map(places) do
    case Map.fetch(places, identifier) do
      {:ok, place} ->
        {identifier, place}

      :error ->
        Enum.find(places, fn {_uid, place} ->
          is_map(place) and place["fiber"] == identifier
        end)
    end
  end

  defp raw_page_block?(%{"label" => label}) when is_binary(label) do
    label == "rexweb" or String.starts_with?(label, "rexweb ")
  end

  defp raw_page_block?(_), do: false

  defp close_window_if_present(runner, sid, wid) do
    case Rex.close_window(runner, sid, wid) do
      {:ok, _} -> :ok
      {:error, :not_found} -> :ok
      error -> error
    end
  end

  defp destroy_empty_desk(runner, sid) do
    case Rex.blocks(runner, sid) do
      {:ok, []} ->
        case Rex.destroy(runner, sid) do
          {:ok, _} -> :ok
          {:error, :not_found} -> :ok
          error -> error
        end

      {:ok, _} ->
        :ok

      {:error, :not_found} ->
        :ok

      error ->
        error
    end
  end

  defp move_desk_first(runner, sid) do
    case Rex.command(runner, ["session", "move", sid, "--index", "1"]) do
      {:ok, _} -> :ok
      error -> Logger.warning("Cannot move Desk session to index 1: #{inspect(error)}")
    end

    :ok
  end

  defp maybe_set_instance(%{"instance_id" => instance}) when is_binary(instance),
    do: Bindings.set_instance(instance)

  defp maybe_set_instance(_), do: :ok

  defp apply_session_order(runner, server, chosen_roots, opts) do
    with {:ok, doc} <- Bindings.read(),
         {:ok, raw_sessions} <- Rex.sessions(runner) do
      current_order = Enum.map(raw_sessions, & &1["session_id"])

      desk_sids =
        case Keyword.get(opts, :desk_session_id) || get_in(doc, ["desk", "session_id"]) do
          sid when is_binary(sid) -> [sid]
          _ -> for s <- raw_sessions, s["label"] == "Desk", do: s["session_id"]
        end

      retained_sids =
        Keyword.get_lazy(opts, :retained_session_ids, fn -> RetainedTerminal.session_ids() end)

      moves =
        plan_session_order(current_order, %{
          desk_sids: desk_sids,
          families: doc["families"] || %{},
          chosen_roots: chosen_roots,
          retained_sids: retained_sids
        })

      Enum.each(moves, fn {:move_session, %{session_id: sid, index: idx}} ->
        case Rex.command(runner, ["session", "move", sid, "--index", Integer.to_string(idx + 1)]) do
          {:ok, _} -> :ok
          {:error, :not_found} -> :ok
          error -> Logger.warning("Rex session move failed for #{sid}: #{inspect(error)}")
        end
      end)

      if chosen_roots != doc["chosen_roots"] do
        Bindings.put_chosen_roots(chosen_roots, server)
      end
    end
  end

  defp load_chosen_roots(fibers, family_fibers, own_host_id) do
    reach = Board.retention_ms()
    since = System.system_time(:millisecond) - reach

    local =
      try do
        Board.all_since(since)
      catch
        :exit, _ -> []
      end

    remote =
      try do
        RemoteTemporalRegistry.entries_nowait(:board)
        |> Map.values()
        |> Enum.flat_map(& &1.items)
        |> Enum.filter(&(is_integer(&1["received_at"]) and &1["received_at"] >= since))
      catch
        :exit, _ -> []
      end

    chosen_roots_from_channels(local ++ remote, fibers, family_fibers, own_host_id)
  rescue
    _ -> []
  end

  defp scope_desired(desired, root) do
    clear_uids = Map.get(desired, :clear_on_demand_uids, MapSet.new())

    case Map.fetch(desired.families, root) do
      {:ok, fam} ->
        places_by_uid = Map.new(fam.places, &{&1.uid, &1})

        %{
          families: %{root => fam},
          places_by_uid: places_by_uid,
          clear_on_demand_uids: clear_uids
        }

      :error ->
        %{families: %{}, places_by_uid: %{}, clear_on_demand_uids: clear_uids}
    end
  end

  defp load_fibers(opts) do
    case Keyword.fetch(opts, :fibers) do
      {:ok, list} ->
        {list, Keyword.get(opts, :fibers_loaded?, true)}

      :error ->
        case Poller.cached_fiber_documents(felt_stores: Shuttle.FeltStores.configured_stores()) do
          {:ok, %{fibers: entries} = result} ->
            cache_state =
              get_in(result, [:cache, :state]) ||
                get_in(result, [:cache, "state"]) ||
                Map.get(result, :state)

            if cache_state in ["cold", :cold], do: {[], false}, else: {entries, true}

          _ ->
            {[], false}
        end
    end
  end

  defp load_family_fibers(opts, fallback_fibers) do
    case Keyword.fetch(opts, :family_fibers) do
      {:ok, list} ->
        list

      :error ->
        with [] <- Tree.cached_rows(),
             {:ok, %{fibers: entries}} <-
               FiberDocuments.list(felt_stores: Shuttle.FeltStores.configured_stores()) do
          entries
        else
          [_ | _] = rows -> rows
          _ -> fallback_fibers
        end
    end
  end

  @doc """
  Find an existing live place for `uid` whose session, window, and page block
  are all still alive in Rex, so a worker launch can split its chat block
  into the left of that window (`side: "before"`).

  Called under `family_lock/2` by `Shuttle.Terminal.Rex`.
  """
  def place_for(runner, opts) when is_map(opts) or is_list(opts) do
    uid = opts[:uid]
    doc = opts[:doc]
    sessions = opts[:sessions]
    server = opts[:server]

    candidate =
      if is_binary(uid) and doc["server"] in [nil, server] do
        get_in(doc, ["places", uid]) ||
          Enum.find_value(doc["views"] || %{}, fn {_root, view} ->
            if view["uid"] == uid, do: view
          end)
      end

    with %{"session_id" => sid, "window_id" => wid, "page_block_id" => page_bid} = place <-
           candidate,
         true <- is_binary(page_bid),
         true <- Enum.any?(sessions, &(&1["session_id"] == sid)),
         {:ok, blocks} <- Rex.blocks(runner, sid),
         true <-
           Enum.any?(blocks, &(&1["block_id"] == page_bid and &1["window_id"] == wid)) do
      {:ok, place}
    else
      _ -> :none
    end
  end

  @doc """
  Ensure a `[page]` place exists for `fiber`, creating its family session or
  window if needed, restoring a closed page block if the window is still open,
  and stamping `asked_at`. Used by `Shuttle.Go` when a quiet thread is opened.
  """
  def ensure_place(runner, fiber, opts \\ []) when is_map(fiber) do
    uid = fiber["uid"] || fiber["id"]
    path = fiber["slug"] || fiber["id"]

    with {:ok, %{base: base}} <- Shuttle.Host.pages(),
         true <- is_binary(uid) and uid != "" and is_binary(path) and path != "",
         {:ok, family} <- Shuttle.OpenTrace.step(:family, fn -> Tree.resolve(path, opts) end),
         {:ok, %{"host_id" => server} = identity} <- Rex.whoami(runner),
         :ok <- Backend.reconcile(runner, identity) do
      root = (family && family.family) || path
      depth = (family && family.depth) || 0
      [entry] = Tree.layout([%{fiber: path, depth: depth}])
      window_label = Tree.display_label(entry.label)
      session_label = Tree.display_label(Tree.session_label(root))
      url = Pages.url(base, uid, Keyword.get(opts, :own_host_id, Poller.own_host_id()))
      now_iso = Keyword.get(opts, :now, DateTime.utc_now()) |> DateTime.to_iso8601()
      on_demand? = Lifecycle.column(fiber, false) in ["tempered", "discarded"]

      result =
        Backend.family_lock(root, fn ->
          with {:ok, doc} <- Bindings.read(),
               {:ok, sessions} <- Rex.sessions(runner) do
            existing_place =
              if doc["server"] in [nil, server] do
                get_in(doc, ["places", uid]) ||
                  if(path == root, do: get_in(doc, ["views", root]), else: nil)
              else
                nil
              end

            case live_existing_place(runner, sessions, existing_place) do
              {:ok, place, :page_live} ->
                updated =
                  place
                  |> Map.put("asked_at", now_iso)
                  |> Map.put("page_closed", false)
                  |> Map.put("fiber", path)
                  |> Map.put("depth", depth)
                  |> maybe_put_on_demand(on_demand?)

                with :ok <- Bindings.put_place(uid, updated, server),
                     :ok <- sync_root_view(doc, root, path, uid, updated, server),
                     :ok <- Bindings.set_instance(identity["instance_id"]) do
                  {:ok, updated, false}
                end

              {:ok, place, {:restore_page, anchor_bid}} ->
                restore_page_in_place(
                  runner,
                  doc,
                  server,
                  identity,
                  uid,
                  root,
                  place,
                  anchor_bid,
                  path,
                  depth,
                  url,
                  now_iso,
                  on_demand?
                )

              :none ->
                create_page_place(
                  runner,
                  doc,
                  sessions,
                  server,
                  identity,
                  uid,
                  root,
                  path,
                  depth,
                  session_label,
                  window_label,
                  url,
                  now_iso,
                  on_demand?
                )
            end
          end
        end)

      case result do
        {:ok, place, true} ->
          chosen_roots =
            Keyword.get_lazy(opts, :chosen_roots, fn ->
              case Bindings.read() do
                {:ok, %{"chosen_roots" => roots}} when is_list(roots) -> roots
                _ -> []
              end
            end)

          apply_session_order(runner, server, chosen_roots, opts)
          {:ok, place}

        {:ok, place, false} ->
          {:ok, place}

        error ->
          error
      end
    else
      nil -> {:error, :pages_disabled}
      false -> {:error, :invalid_fiber}
      error -> error
    end
  end

  defp live_existing_place(_runner, _sessions, nil), do: :none

  defp live_existing_place(runner, sessions, %{"session_id" => sid, "window_id" => wid} = place) do
    if Enum.any?(sessions, &(&1["session_id"] == sid)) do
      with {:ok, windows} <- Rex.windows(runner, sid),
           true <- Enum.any?(windows, &(&1["window_id"] == wid)),
           {:ok, blocks} <- Rex.blocks(runner, sid) do
        win_blocks = Enum.filter(blocks, &(&1["window_id"] == wid))
        page_bid = place["page_block_id"]

        cond do
          is_binary(page_bid) and Enum.any?(win_blocks, &(&1["block_id"] == page_bid)) ->
            {:ok, place, :page_live}

          anchor = Enum.find(win_blocks, &is_binary(&1["block_id"])) ->
            {:ok, place, {:restore_page, anchor["block_id"]}}

          true ->
            :none
        end
      else
        _ -> :none
      end
    else
      :none
    end
  end

  defp restore_page_in_place(
         runner,
         doc,
         server,
         identity,
         uid,
         root,
         place,
         anchor_bid,
         path,
         depth,
         url,
         now_iso,
         on_demand?
       ) do
    sid = place["session_id"]
    wid = place["window_id"]

    with {:ok, page_blk} <- Pages.page_block(url),
         {:ok, %{"block_ids" => ["block:" <> _ = page_id]}} <-
           Rex.call(
             runner,
             "session.new_split",
             %{
               "anchor_id" => anchor_bid,
               "direction" => "horizontal",
               "side" => "after",
               "ratio" => 0.5,
               "layout" => %{"block" => page_blk},
               "focus" => false
             },
             session: sid,
             timeout_ms: Pages.split_timeout_ms()
           ) do
      updated =
        place
        |> Map.put("page_block_id", page_id)
        |> Map.put("page_closed", false)
        |> Map.put("asked_at", now_iso)
        |> Map.put("fiber", path)
        |> Map.put("depth", depth)
        |> maybe_put_on_demand(on_demand?)

      matching_binding =
        Enum.find(doc["bindings"] || %{}, fn {_, b} ->
          b["session_id"] == sid and b["window_id"] == wid
        end)

      with :ok <- Bindings.put_place(uid, updated, server),
           :ok <- sync_root_view(doc, root, path, uid, updated, server),
           :ok <- restore_binding_page(matching_binding, page_id),
           :ok <- Bindings.set_instance(identity["instance_id"]) do
        {:ok, updated, false}
      end
    else
      {:ok, reply} -> {:error, {:unknown, "invalid Rex split reply: #{inspect(reply)}"}}
      error -> error
    end
  end

  defp sync_root_view(doc, root, path, uid, place, server) do
    view_entry = get_in(doc, ["views", root])

    if path == root or
         (is_map(view_entry) and view_entry["session_id"] == place["session_id"] and
            view_entry["window_id"] == place["window_id"]) do
      view = %{
        "session_id" => place["session_id"],
        "window_id" => place["window_id"],
        "page_block_id" => place["page_block_id"],
        "family" => root,
        "fiber" => root,
        "uid" => uid,
        "page_closed" => false
      }

      Bindings.put_view(root, view, server)
    else
      :ok
    end
  end

  defp move_window_first(runner, sid, wid) do
    case Rex.move_window(runner, sid, wid, 0) do
      {:ok, _} -> :ok
      {:error, :not_found} -> :ok
      error -> Logger.warning("Cannot move family view window #{wid} to Tab 1: #{inspect(error)}")
    end

    :ok
  end

  defp restore_binding_page({bname, b}, page_id),
    do: Bindings.put_page(bname, b, %{"page_block_id" => page_id, "page_closed" => false})

  defp restore_binding_page(nil, _page_id), do: :ok

  defp create_page_place(
         runner,
         doc,
         sessions,
         server,
         identity,
         uid,
         root,
         path,
         depth,
         session_label,
         window_label,
         url,
         now_iso,
         on_demand?
       ) do
    sid = if doc["server"] == server, do: get_in(doc, ["families", root])
    existing_session? = sid != nil and Enum.any?(sessions, &(&1["session_id"] == sid))

    with {:ok, page_blk} <- Pages.page_block(url) do
      window_spec = %{"window_label" => window_label, "layout" => %{"block" => page_blk}}

      created =
        if existing_session? do
          with {:ok, %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}} <-
                 Rex.new_window(runner, sid, window_spec, timeout_ms: Pages.launch_timeout_ms()),
               :ok <- if(path == root, do: move_window_first(runner, sid, wid), else: :ok) do
            {:ok, sid, wid, bid, false}
          else
            {:ok, reply} ->
              {:error, {:unknown, "invalid Rex new_window reply: #{inspect(reply)}"}}

            error ->
              error
          end
        else
          spec = %{"label" => session_label, "initial_windows" => [window_spec]}

          with {:ok,
                %{
                  "session_id" => "session:" <> _ = new_sid,
                  "initial_windows" => [
                    %{"window_id" => "window:" <> _ = wid, "block_ids" => ["block:" <> _ = bid]}
                  ]
                }} <- Rex.create(runner, spec, timeout_ms: Pages.launch_timeout_ms()),
               :ok <- Bindings.put_family(root, new_sid, server) do
            {:ok, new_sid, wid, bid, true}
          else
            {:ok, reply} -> {:error, {:unknown, "invalid Rex create reply: #{inspect(reply)}"}}
            error -> error
          end
        end

      with {:ok, place_sid, wid, bid, new_session?} <- created do
        place =
          %{
            "session_id" => place_sid,
            "window_id" => wid,
            "page_block_id" => bid,
            "family" => root,
            "fiber" => path,
            "depth" => depth,
            "asked_at" => now_iso,
            "page_closed" => false
          }
          |> maybe_put_on_demand(on_demand?)

        with :ok <- Bindings.put_place(uid, place, server),
             :ok <- sync_root_view(doc, root, path, uid, place, server),
             :ok <- Bindings.set_instance(identity["instance_id"]) do
          {:ok, place, new_session?}
        end
      end
    end
  end

  defp maybe_put_on_demand(place, true), do: Map.put(place, "on_demand", true)
  defp maybe_put_on_demand(place, false), do: Map.delete(place, "on_demand")
end
