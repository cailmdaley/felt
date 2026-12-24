defmodule Shuttle.Terminal.Rex do
  @moduledoc "Rex worker windows addressed by immutable session/window/block bindings."
  @behaviour Shuttle.Terminal.Backend

  require Logger
  import Shuttle.RunScript, only: [shell_single_quote: 1]
  alias Shuttle.{Env, Rex, WorkerProcess}
  alias Shuttle.Terminal.RexBindings, as: Bindings
  alias Shuttle.Terminal.RexLayout, as: Layout
  alias Shuttle.Terminal.RexTree, as: Tree
  alias Shuttle.Terminal.RexPages, as: Pages
  alias Shuttle.Terminal.LaunchAttempts

  defp pages_enabled?, do: match?({:ok, _}, Shuttle.Host.pages())

  @impl true
  def id, do: "rex"
  @impl true
  def available?, do: Rex.bin() != nil

  @doc "Check configuration separately from uncertain worker liveness."
  def require_config do
    cond do
      Rex.bin() == nil ->
        unavailable("Rex executable not found; check SHUTTLE_REX_BIN")

      true ->
        case Bindings.read() do
          {:ok, _} -> :ok
          {:error, reason} -> unavailable("Cannot read #{Bindings.path()}: #{inspect(reason)}")
        end
    end
  end

  @doc "Local configuration health; this check never starts or queries the Rex server."
  def health do
    case require_config() do
      :ok ->
        %{state: "configured", available: true, reason: nil}

      {:error, {:rex_server_unavailable, message}} ->
        %{state: "unavailable", available: false, reason: message}
    end
  end

  @impl true
  def ensure_ready(runner) do
    case maintain_server(runner) do
      {:ok, _identity} -> :ok
      {:error, {:rex_server_unavailable, _message}} = error -> error
      {:error, _reason} -> :ok
    end
  end

  defp maintain_server(runner) do
    with :ok <- require_config(), do: ensure_server(runner)
  end

  # A server Shuttle had to start local-only gets its remote endpoint back
  # here, once per poll at most a minute apart (`Shuttle.RexEndpoint`). The
  # stop and restart hold the server lock, so a concurrent caller that finds
  # the server absent waits for the restart instead of starting a second one.
  defp maintain_endpoint(runner) do
    with {:ok, identity} <- maintain_server(runner) do
      server_lock(fn ->
        case Shuttle.RexEndpoint.refresh(runner, identity) do
          :ok ->
            {:ok, identity}

          :restart ->
            Shuttle.RexEndpoint.forget()

            with {:ok, identity} <- maintain_server(runner) do
              # A restarted server that fell back again is recorded as such
              # (`RexEndpoint.fell_back/0`), so this refresh does not stop it;
              # if it ever did, the server is started rather than left down.
              case Shuttle.RexEndpoint.refresh(runner, identity) do
                :ok -> {:ok, identity}
                :restart -> maintain_server(runner)
              end
            end
        end
      end)
    end
  end

  defp server_lock(fun),
    do: Shuttle.Terminal.with_lock({__MODULE__, Bindings.path(), :server}, fun)

  defp ensure_server(runner) do
    case Rex.whoami(runner) do
      {:ok, identity} ->
        with :ok <- reconcile(runner, identity), do: {:ok, identity}

      {:error, :server_absent} ->
        server_lock(fn -> start_absent_server(runner) end)

      {:error, reason} ->
        {:error, reason}
    end
  end

  # Under the server lock: another caller may have started it meanwhile.
  defp start_absent_server(runner) do
    case Rex.whoami(runner) do
      {:ok, identity} ->
        with :ok <- reconcile(runner, identity), do: {:ok, identity}

      {:error, :server_absent} ->
        with :ok <- start_server(runner),
             {:ok, identity} <- await(fn -> Rex.whoami(runner) end, 10_000) do
          with :ok <- reconcile(runner, identity), do: {:ok, identity}
        else
          error -> unavailable("Rex server is unavailable: #{inspect(error)}")
        end

      {:error, reason} ->
        {:error, reason}
    end
  end

  @doc "Retire stale bindings, viewers, and places when the Rex server's instance_id changes."
  def reconcile(runner, %{"instance_id" => instance}) when is_binary(instance) do
    Shuttle.Terminal.with_lock({__MODULE__, Bindings.path(), :instance}, fn ->
      with {:ok, doc} <- Bindings.read(),
           :ok <- reconcile_instance(runner, doc, instance) do
        if doc["server"] && doc["instance"] != instance,
          do: Bindings.set_instance(instance),
          else: :ok
      end
    end)
  end

  def reconcile(_, _), do: :ok

  defp reconcile_instance(_, %{"instance" => instance}, instance), do: :ok
  defp reconcile_instance(_, doc, _) when not is_map_key(doc, "instance"), do: :ok
  defp reconcile_instance(_, %{"instance" => nil}, _), do: :ok

  defp reconcile_instance(runner, doc, _) do
    with :ok <-
           Enum.reduce_while(["bindings", "viewers"], :ok, fn kind, :ok ->
             Enum.reduce_while(doc[kind] || %{}, :ok, fn {key, binding}, :ok ->
               result =
                 with :ok <- retire_stale_window(runner, binding) do
                   if kind == "bindings",
                     do: Bindings.delete(key, binding),
                     else: Bindings.delete_viewer(key, binding)
                 end

               if result == :ok, do: {:cont, :ok}, else: {:halt, result}
             end)
             |> then(fn result -> if result == :ok, do: {:cont, :ok}, else: {:halt, result} end)
           end) do
      with :ok <-
             Enum.reduce_while(doc["places"] || %{}, :ok, fn {uid, place}, :ok ->
               result =
                 with :ok <- close_stale_window(runner, place),
                      :ok <- Bindings.delete_place(uid, place) do
                   :ok
                 end

               if result == :ok, do: {:cont, :ok}, else: {:halt, result}
             end),
           :ok <-
             Enum.reduce_while(doc["views"] || %{}, :ok, fn {root, view}, :ok ->
               result =
                 with :ok <- close_stale_window(runner, Map.put_new(view, "family", root)),
                      :ok <- Bindings.delete_view(root, view) do
                   :ok
                 end

               if result == :ok, do: {:cont, :ok}, else: {:halt, result}
             end) do
        retire_stale_desk(runner, doc)
      end
    end
  end

  # The global pages' windows, the tabs before the Desk, then the sessions
  # they leave empty.
  defp retire_stale_desk(runner, doc) do
    entries =
      for key <- Enum.reverse(Bindings.surface_keys()), is_map(doc[key]), do: {key, doc[key]}

    if entries == [] do
      :ok
    else
      family_lock(:desk, fn ->
        sids =
          entries
          |> Enum.map(fn {_, entry} -> entry["session_id"] end)
          |> Enum.filter(&is_binary/1)
          |> Enum.uniq()

        with :ok <-
               Enum.reduce_while(entries, :ok, fn {key, entry}, :ok ->
                 result =
                   with :ok <- close_stale_window(runner, entry),
                        do: Bindings.delete_surface(key, entry)

                 if result == :ok, do: {:cont, :ok}, else: {:halt, result}
               end) do
          Enum.reduce_while(sids, :ok, fn sid, :ok ->
            case destroy_if_empty(runner, sid) do
              :ok -> {:cont, :ok}
              error -> {:halt, error}
            end
          end)
        end
      end)
    end
  end

  defp destroy_if_empty(runner, sid) do
    case Rex.blocks(runner, sid) do
      {:ok, []} ->
        Rex.gone_ok(Rex.destroy(runner, sid))

      {:ok, _} ->
        :ok

      {:error, :not_found} ->
        :ok

      error ->
        error
    end
  end

  # A worker placed again after hiding lives in a window other than the one it
  # launched in; retire the window its block is in now, page and all.
  defp retire_stale_window(runner, binding) do
    case Rex.blocks(runner, binding["session_id"]) do
      {:ok, blocks} ->
        block = Enum.find(blocks, &(&1["block_id"] == binding["block_id"]))

        case (block && block["window_id"]) || binding["window_id"] do
          wid when is_binary(wid) ->
            close_stale_window(runner, Map.put(binding, "window_id", wid))

          nil when block == nil ->
            :ok

          nil ->
            {:error, :unknown}
        end

      {:error, :not_found} ->
        :ok

      error ->
        error
    end
  end

  defp close_stale_window(runner, %{"family" => root, "session_id" => sid, "window_id" => wid})
       when is_binary(root) and is_binary(sid) and is_binary(wid) do
    family_lock(root, fn ->
      with :ok <- Rex.gone_ok(Rex.close_window(runner, sid, wid)),
           do: cleanup_family_now(runner, root, sid)
    end)
  end

  defp close_stale_window(runner, %{"session_id" => sid, "window_id" => wid})
       when is_binary(sid) and is_binary(wid) do
    Rex.gone_ok(Rex.close_window(runner, sid, wid))
  end

  defp close_stale_window(_, _), do: :ok

  defp start_server(runner) do
    if Rex.macos?() do
      case runner.cmd("open", ["-g", "-b", "com.superlogical.rex"], stderr_to_stdout: true) do
        {_, 0} -> :ok
        error -> {:error, error}
      end
    else
      dir = Path.join(Shuttle.data_dir(), "rex")

      with :ok <- Shuttle.FS.mkdir_p(dir),
           :ok <- Shuttle.FS.chmod(dir, 0o700) do
        # Shuttle restores workers itself; a block Rex restored holds a bare
        # shell under the worker's label and would pass for the live worker.
        args = ["server", "start", "--state-dir", Path.join(dir, "state"), "--restore=false"]

        {extra, label} =
          case Shuttle.Host.rex_tailscale_hostname() do
            nil ->
              socket = Shuttle.Remotes.tailscale_socket()
              tailnet = if socket, do: ["--tailscaled-socket", socket], else: []
              {tailnet ++ ["--extra-listen", "tailnet://:7297"], "Rex tailnet listener"}

            hostname ->
              {["--tailscale", "--tailscale-hostname", hostname], "Rex embedded Tailscale"}
          end

        case Rex.command(runner, args ++ extra) do
          {:ok, _} ->
            :ok

          {:error, reason} ->
            Logger.warning("#{label} unavailable; starting local-only server: #{inspect(reason)}")
            Shuttle.RexEndpoint.fell_back()

            case Rex.command(runner, args) do
              {:ok, _} -> :ok
              error -> error
            end
        end
      end
    end
  end

  defp unavailable(message), do: {:error, {:rex_server_unavailable, message}}

  @impl true
  def launch(runner, name, cwd, script_path, opts) do
    with :ok <- valid_label(name),
         {:ok, %{"host_id" => server} = identity} <- Rex.whoami(runner),
         :ok <- reconcile(runner, identity),
         {:ok, family} <- Tree.resolve(opts[:fiber] || Tree.fiber_for(name), opts) do
      uid = Shuttle.ULID.from_tmux(name) || (family && family.uid)

      spec =
        create_spec(name, cwd, script_path, Keyword.put(opts, :fiber, family && family.fiber))
        |> Pages.with_page(uid)

      case in_family(
             runner,
             family,
             name,
             spec,
             server,
             fn binding ->
               with :ok <- Bindings.put(name, binding, server),
                    :ok <- Bindings.set_instance(identity["instance_id"]),
                    do: LaunchAttempts.commit_binding(name, script_path)
             end,
             %{script: script_path, instance: identity["instance_id"], uid: uid}
           ) do
        {:ok, _} -> :ok
        error -> error
      end
    else
      {:error, message} when is_binary(message) -> {:error, message}
      error -> {:error, "Rex launch failed: #{inspect(error)}"}
    end
  end

  def create_spec(name, cwd, script_path, opts \\ []) do
    label = block_label(name, opts[:fiber])

    %{
      "label" => label,
      "initial_windows" => [
        %{
          "window_label" => label,
          "layout" => %{
            "block" => %{
              "flavor" => "com.superlogical.terminal.shell",
              "label" => label,
              "options" => %{
                "shell" => "none",
                "command" => ["bash", "-l", script_path],
                "cwd" => cwd,
                "size" => Keyword.get(opts, :size, %{"columns" => 160, "rows" => 48}),
                "exit" => %{"on_completion" => true, "quick_exit_threshold_ms" => 0}
              }
            }
          }
        }
      ]
    }
  end

  defp created_binding(%{
         "session_id" => "session:" <> _ = sid,
         "initial_windows" => [window]
       }),
       do: window_binding(sid, window)

  defp created_binding(_), do: {:error, {:unknown, :invalid_create_reply}}

  # The worker's block comes first in its window's layout; a page follows it.
  defp window_binding(sid, %{
         "window_id" => "window:" <> _ = wid,
         "block_ids" => ["block:" <> _ = bid | page]
       }) do
    b = Map.put(binding(sid, bid), "window_id", wid)

    case page do
      [] -> {:ok, b}
      ["block:" <> _ = page] -> {:ok, Map.put(b, "page_block_id", page)}
      _ -> {:error, {:unknown, :invalid_window_reply}}
    end
  end

  defp window_binding(_, _), do: {:error, {:unknown, :invalid_window_reply}}

  @doc "Serialize changes to one family's Rex session."
  def family_lock(root, fun),
    do: Shuttle.Terminal.with_lock({__MODULE__, Bindings.path(), :family, root}, fun)

  # `spec` comes with the Rex request options its creation needs.
  @doc false
  def in_family(runner, family, name, {spec, rex_opts}, server, store, launch \\ nil) do
    root = if family, do: family.family, else: name

    family_lock(root, fn ->
      with {:ok, doc} <- Bindings.read(),
           {:ok, sessions} <- Rex.sessions(runner) do
        sid = if doc["server"] == server, do: get_in(doc, ["families", root])
        existing = sid && Enum.any?(sessions, &(&1["session_id"] == sid))
        [window] = spec["initial_windows"]

        entry =
          if family, do: Map.merge(family, %{session_id: sid}), else: %{fiber: name, depth: 0}

        names = Tree.names([entry.fiber, root | Tree.live_paths(doc)])
        [entry] = Tree.layout([entry], names)

        window =
          if family,
            do: Map.put(window, "window_label", Tree.display_label(entry.label)),
            else: window

        uid = launch && launch[:uid]

        reused_place =
          if pages_enabled?() and is_binary(uid) do
            case Layout.place_for(runner, uid: uid, doc: doc, sessions: sessions, server: server) do
              {:ok, place} -> place
              :none -> nil
            end
          end

        prepared =
          if launch do
            intent = %{
              "server" => server,
              "instance" => launch.instance,
              "family" => root,
              "depth" => entry.depth,
              "fiber" => if(family, do: family.fiber),
              "scope" => if(reused_place || existing, do: "window", else: "session"),
              "session_id" =>
                if(reused_place, do: reused_place["session_id"], else: if(existing, do: sid))
            }

            LaunchAttempts.prepare_binding(name, launch.script, intent)
          else
            :ok
          end

        result =
          with :ok <- prepared do
            cond do
              reused_place != nil ->
                chat_layout = chat_block_layout(window["layout"])

                with {:ok, %{"block_ids" => ["block:" <> _ = chat_bid]}} <-
                       Rex.call(
                         runner,
                         "session.new_split",
                         %{
                           "anchor_id" => reused_place["page_block_id"],
                           "direction" => "horizontal",
                           "side" => "before",
                           "ratio" => 0.5,
                           "layout" => chat_layout,
                           "focus" => false
                         },
                         [session: reused_place["session_id"]] ++ rex_opts
                       ) do
                  b =
                    binding(reused_place["session_id"], chat_bid)
                    |> Map.put("window_id", reused_place["window_id"])
                    |> Map.put("page_block_id", reused_place["page_block_id"])

                  {:ok, b, false}
                else
                  {:ok, _} -> {:error, {:unknown, :invalid_split_reply}}
                  error -> error
                end

              existing ->
                with {:ok, reply} <- Rex.new_window(runner, sid, window, rex_opts),
                     {:ok, b} <- window_binding(sid, reply) do
                  if pages_enabled?() and family != nil and family.fiber == root do
                    _ = Rex.move_window_first(runner, sid, b["window_id"])
                  end

                  {:ok, b, false}
                end

              true ->
                spec = %{
                  spec
                  | "label" =>
                      if(family,
                        do: Tree.display_label(names[root]),
                        else: spec["label"]
                      ),
                    "initial_windows" => [window]
                }

                with {:ok, reply} <- Rex.create(runner, spec, rex_opts),
                     {:ok, b} <- created_binding(reply) do
                  case Bindings.put_family(root, b["session_id"], server) do
                    :ok ->
                      {:ok, b, true}

                    error ->
                      launch_cleanup(error, fn -> Rex.destroy(runner, b["session_id"]) end)
                  end
                end
            end
          end

        with {:ok, b, created_session?} <- result do
          b = Map.merge(b, %{"family" => root, "depth" => entry.depth})
          b = if family, do: Map.put(b, "fiber", family.fiber), else: b

          b =
            if is_binary(uid) and Shuttle.ULID.from_tmux(name) == nil,
              do: Map.put(b, "page_uid", uid),
              else: b

          case store.(b) do
            :ok ->
              if pages_enabled?() and is_binary(uid) and is_binary(b["page_block_id"]) do
                place = %{
                  "session_id" => b["session_id"],
                  "window_id" => b["window_id"],
                  "page_block_id" => b["page_block_id"],
                  "family" => root,
                  "fiber" => b["fiber"] || root,
                  "depth" => entry.depth,
                  "asked_at" => reused_place && reused_place["asked_at"],
                  "page_closed" => false
                }

                Bindings.put_place(uid, place, server)
              end

              {:ok, b, created_session?}

            error ->
              result =
                launch_cleanup(error, fn ->
                  if reused_place != nil do
                    Rex.call(runner, "block.close", %{"block_id" => b["block_id"]},
                      session: b["session_id"]
                    )
                  else
                    Rex.close_window(runner, b["session_id"], b["window_id"])
                  end
                end)

              if reused_place == nil, do: cleanup_family(runner, root, b["session_id"])
              result
          end
        end
      else
        error -> {:error, "Rex launch preparation failed: #{inspect(error)}"}
      end
    end)
    |> keep_retained_last(runner)
  end

  defp chat_block_layout(%{"split" => %{"before" => chat}}), do: chat
  defp chat_block_layout(layout), do: layout

  # A new family session's binding is stored; the retained sessions move below it.
  defp keep_retained_last({:ok, b, true}, runner) do
    Shuttle.RetainedTerminal.keep_last(runner)
    {:ok, b}
  end

  defp keep_retained_last({:ok, b, _}, _runner), do: {:ok, b}
  defp keep_retained_last(error, _runner), do: error

  defp launch_cleanup(error, cleanup) do
    case cleanup.() do
      {:ok, _} -> error
      {:error, reason} when reason in [:not_found, :server_absent] -> error
      failure -> {:error, {:unknown, "Rex launch cleanup was not confirmed: #{inspect(failure)}"}}
    end
  end

  @impl true
  def probe(runner, name) do
    if linux_worker_script_alive?(name) do
      :present
    else
      case locate(runner, name) do
        {:ok, _} -> :present
        {:error, reason} when reason in [:not_found, :server_absent] -> :absent
        {:error, _} -> :unknown
      end
    end
  end

  # A worker's run script stays alive while its foreground harness command
  # runs. On Linux, its receipt and /proc command line give a positive local
  # liveness answer without starting rex for every watcher heartbeat.
  defp linux_worker_script_alive?(name) do
    with {:unix, :linux} <- Env.app(:os_type) || :os.type(),
         false <- Shuttle.Terminal.native_ref?(name),
         {:ok, doc} <- Bindings.read(),
         %{"block_id" => bid} <- doc["bindings"][name],
         {:ok, receipt} <- Shuttle.FS.read(pid_path(bid)),
         {:ok, pid} <- receipt_pid(receipt, bid),
         {:ok, cmdline} <-
           Shuttle.FS.read(
             Path.join([Env.app(:proc_root, "/proc"), Integer.to_string(pid), "cmdline"])
           ),
         args when args != "" <- String.replace(cmdline, <<0>>, " "),
         proc = %{pid: pid, ppid: 0, args: args},
         %{} <- WorkerProcess.session_process([proc], name) do
      true
    else
      _ -> false
    end
  end

  @doc "Resolve a live address once for both backend lookup and reveal."
  def locate(runner, name) do
    before = current_binding(name)
    result = resolve(runner, name, live_window: true)

    if match?({:error, reason} when reason in [:not_found, :server_absent], result) and
         before != current_binding(name),
       do: Shuttle.Terminal.RexTree.refresh(runner)

    result
  end

  defp current_binding(name) do
    case Bindings.read() do
      {:ok, doc} -> doc["bindings"][name]
      {:error, _} -> nil
    end
  end

  @impl true
  def list(runner) do
    with {:ok, _identity} <- maintain_endpoint(runner),
         {:ok, doc} <- Bindings.read(),
         :ok <- sweep(runner),
         {:ok, sessions} <- Rex.sessions(runner),
         :ok <- prune_bindings(runner, doc, Enum.map(sessions, & &1["session_id"])) do
      list_worker_blocks(runner, doc, sessions)
    else
      {:error, :server_absent} -> {:ok, []}
      _ -> {:error, :unknown}
    end
  end

  # A family session may outlive any individual worker. Only its block
  # inventory proves a binding live; an unavailable inventory proves nothing.
  defp list_worker_blocks(runner, doc, sessions) do
    Enum.reduce_while(sessions, {:ok, []}, fn s, {:ok, names} ->
      case Rex.blocks(runner, s["session_id"]) do
        {:ok, blocks} ->
          ids = MapSet.new(blocks, & &1["block_id"])

          bound =
            for {name, b} <- doc["bindings"],
                b["session_id"] == s["session_id"],
                MapSet.member?(ids, b["block_id"]),
                do: name

          labels =
            for %{"label" => label} <- blocks,
                Shuttle.Dispatcher.shuttle_session?(label),
                do: label

          {:cont, {:ok, Enum.uniq(names ++ bound ++ labels)}}

        {:error, :not_found} ->
          {:cont, {:ok, names}}

        {:error, reason} ->
          Logger.warning(
            "Cannot inventory Rex worker blocks for #{s["session_id"]} (#{inspect(s["label"])}): #{inspect(reason)}"
          )

          {:halt, {:error, :unknown}}
      end
    end)
  end

  defp prune_bindings(runner, snapshot, live_ids) do
    with :ok <- Bindings.prune(snapshot, live_ids),
         {:ok, current} <- Bindings.read() do
      if current != snapshot, do: Shuttle.Terminal.RexTree.refresh(runner)
      :ok
    end
  end

  @impl true
  def close(runner, name) do
    with {:ok, b} <- resolve(runner, name),
         false <- b["recovered"] == true do
      close_owned(runner, name, b)
    else
      {:error, reason} when reason in [:server_absent, :not_found] -> :absent
      true -> {:error, "Refusing to destroy a Rex session recovered only by block label"}
      error -> {:error, "Rex close failed: #{inspect(error)}"}
    end
  end

  defp close_owned(runner, name, %{"family" => root} = b) do
    family_lock(root, fn ->
      case close_view(runner, b) do
        {:ok, _} ->
          with :ok <- cleanup_family(runner, root, b["session_id"]),
               do: close_binding(name, b, :ok)

        {:error, reason} when reason in [:server_absent, :not_found] ->
          close_binding(name, b, :absent)

        error ->
          {:error, "Rex close failed: #{inspect(error)}"}
      end
    end)
  end

  defp close_owned(runner, name, %{"session_owned" => false} = b) do
    case close_view(runner, b) do
      {:ok, _} -> close_binding(name, b, :ok)
      {:error, :not_found} -> close_binding(name, b, :absent)
      error -> {:error, "Rex close failed: #{inspect(error)}"}
    end
  end

  defp close_owned(runner, name, b) do
    case Rex.destroy(runner, b["session_id"]) do
      {:ok, _} ->
        close_binding(name, b, :ok)

      {:error, reason} when reason in [:server_absent, :not_found] ->
        close_binding(name, b, :absent)

      error ->
        {:error, "Rex close failed: #{inspect(error)}"}
    end
  end

  # A binding's saved window is where its worker launched; hiding and placing
  # move the block, so a close acts on the window Rex reports for it now. A
  # placed worker closes with its window; a hidden one has none, and closing
  # its block ends its program.
  defp close_view(runner, b) do
    with {:ok, blocks} <- Rex.blocks(runner, b["session_id"]) do
      case Enum.find(blocks, &(&1["block_id"] == b["block_id"])) do
        nil ->
          {:error, :not_found}

        %{"window_id" => wid} when is_binary(wid) ->
          if pages_enabled?() and is_binary(b["family"]) do
            Rex.call(runner, "block.close", %{"block_id" => b["block_id"]},
              session: b["session_id"]
            )
          else
            Rex.close_window(runner, b["session_id"], wid)
          end

        _hidden ->
          Rex.call(runner, "block.close", %{"block_id" => b["block_id"]},
            session: b["session_id"]
          )
      end
    end
  end

  # The block keeps running the human's shell; only Shuttle's hold on it ends.
  # The relabel matters: a block still labelled as the worker would be
  # recovered under that name again at the next probe.
  @impl true
  def release(runner, name, released_as) do
    with {:ok, b} <- resolve(runner, name),
         :ok <- rename_labels(runner, b, released_as) do
      close_binding(name, b, :ok)
    else
      {:error, reason} when reason in [:server_absent, :not_found] -> :absent
      error -> {:error, "Rex release failed: #{inspect(error)}"}
    end
  end

  @doc "Retire empty daemon-created family sessions after observed worker or viewer exits."
  def sweep(runner) do
    with {:ok, doc} <- Bindings.read(),
         :ok <- retire_viewers(runner, doc) do
      Enum.reduce_while(doc["families"] || %{}, :ok, fn {root, sid}, :ok ->
        case family_lock(root, fn -> cleanup_family(runner, root, sid) end) do
          :ok -> {:cont, :ok}
          error -> {:halt, error}
        end
      end)
    end
  end

  defp retire_viewers(runner, doc) do
    Enum.reduce_while(doc["viewers"] || %{}, :ok, fn {key, b}, :ok ->
      result =
        case Rex.blocks(runner, b["session_id"]) do
          {:ok, blocks} ->
            if Enum.any?(blocks, &(&1["block_id"] == b["block_id"])) do
              :ok
            else
              with :ok <- retire_viewer_session(runner, b, blocks),
                   do: Bindings.delete_viewer(key, b)
            end

          {:error, :not_found} ->
            Bindings.delete_viewer(key, b)

          error ->
            error
        end

      case result do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  defp retire_viewer_session(runner, b, []) when not is_map_key(b, "family") do
    case Rex.windows(runner, b["session_id"]) do
      {:ok, []} ->
        Rex.gone_ok(Rex.destroy(runner, b["session_id"]))

      {:ok, _} ->
        :ok

      error ->
        error
    end
  end

  defp retire_viewer_session(_, _, _), do: :ok

  defp cleanup_family(runner, root, sid) do
    with {:ok, doc} <- Bindings.read() do
      has_place? =
        pages_enabled?() and
          Enum.any?(doc["places"] || %{}, fn {_, p} -> p["family"] == root end)

      if has_place? do
        :ok
      else
        cleanup_family_now(runner, root, sid)
      end
    end
  end

  defp cleanup_family_now(runner, root, sid) do
    with {:ok, doc} <- Bindings.read() do
      if get_in(doc, ["families", root]) == sid do
        case Rex.windows(runner, sid) do
          {:ok, []} ->
            case Rex.blocks(runner, sid) do
              {:ok, []} ->
                with {:ok, _} <- Rex.destroy(runner, sid), do: Bindings.delete_family(root, sid)

              {:ok, _} ->
                :ok

              error ->
                error
            end

          {:ok, _} ->
            :ok

          {:error, :not_found} ->
            Bindings.delete_family(root, sid)

          error ->
            error
        end
      else
        :ok
      end
    end
  end

  defp close_binding(name, b, result) do
    case Bindings.delete(name, b) do
      :ok -> result
      error -> {:error, "Rex binding removal failed: #{inspect(error)}"}
    end
  end

  @impl true
  def paste(runner, name, text) do
    with {:ok, b} <- resolve(runner, name),
         :later <- submit_at_once(runner, name, b, text),
         {:paste, {:ok, _}} <- {:paste, Rex.paste(runner, b["session_id"], b["block_id"], text)},
         :ok <- Process.sleep(Env.app(:paste_submit_delay_ms, 400)),
         {:submit, {:ok, _}} <-
           {:submit, Rex.send_key(runner, b["session_id"], b["block_id"], "enter")} do
      :ok
    else
      :ok ->
        :ok

      # Rex refused the paste outright: no block or no server took the text.
      {:paste, {:error, reason} = error} when reason in [:not_found, :server_absent] ->
        {:error, "Rex paste failed: #{inspect(error)}"}

      {step, error} when step in [:paste, :submit] ->
        {:error, {:unknown, "Rex paste failed: #{inspect(error)}"}}

      error ->
        {:error, "Rex paste failed: #{inspect(error)}"}
    end
  end

  # `:later` when nothing was typed and the paste and its Enter go separately:
  # the harness is unknown or has not been seen to take both at once, or Rex
  # has no such call (or no such block, which the paste then reports).
  defp submit_at_once(runner, name, b, text) do
    harness = (Shuttle.SessionLedger.latest_for_terminal(name) || %{})["harness"]

    if Shuttle.Harness.call(harness, :submits_at_once?, [], false) do
      case Rex.submit(runner, b["session_id"], b["block_id"], text) do
        {:ok, _} -> :ok
        {:error, :not_found} -> :later
        error -> {:paste, error}
      end
    else
      :later
    end
  end

  @impl true
  def capture(runner, name) do
    with {:ok, b} <- resolve(runner, name) do
      Rex.command(runner, ["capture", "-s", b["session_id"], "-b", b["block_id"], "--trim"])
    end
  end

  @impl true
  def send_keys(runner, name, keys) do
    with {:ok, b} <- resolve(runner, name),
         {:ok, _} <-
           Rex.command(
             runner,
             ["send-key", "-s", b["session_id"], "-b", b["block_id"]] ++
               Enum.map(keys, &to_string/1)
           ) do
      :ok
    end
  end

  @impl true
  def rename(_runner, name, name), do: :ok
  def rename(runner, from, to), do: rename(runner, from, to, [])

  @doc "Rename a captured native session with an explicit worker block during journal recovery."
  def rename(runner, from, to, opts) do
    Shuttle.Terminal.with_lock(to, fn -> rename_locked(runner, from, to, opts) end)
  end

  defp rename_locked(runner, from, to, opts) do
    Shuttle.Terminal.with_lock({__MODULE__, :rename}, fn ->
      with :ok <- valid_label(to),
           {:ok, source} <- rename_source(runner, from, opts),
           {:ok, bound?} <- target_free(runner, to, source) do
        if bound? and opts == [] do
          :ok
        else
          write_rename(runner, from, to, source)
        end
      else
        _ -> {:error, :rename_failed}
      end
    end)
  end

  defp write_rename(runner, from, to, source) do
    with :ok <- rename_labels(runner, source, to),
         :ok <- store(runner, to, source),
         :ok <- remove_old_binding(from, to, source) do
      :ok
    else
      _ -> {:error, :rename_failed}
    end
  end

  defp rename_labels(runner, %{"family" => _} = source, to) do
    case Rex.call(
           runner,
           "session.set_block_label",
           %{"block_id" => source["block_id"], "label" => worker_label(to)},
           session: source["session_id"]
         ) do
      {:ok, _} -> :ok
      error -> error
    end
  end

  defp rename_labels(runner, source, to),
    do: Rex.set_labels(runner, source["session_id"], source["block_id"], worker_label(to))

  defp rename_source(runner, "session:" <> _ = sid, block_id: "block:" <> _ = bid) do
    with {:ok, b} <- native_binding(runner, sid, bid), do: live_block(runner, nil, b)
  end

  defp rename_source(runner, from, []), do: resolve(runner, from)

  defp target_free(runner, name, source) do
    with {:ok, doc} <- Bindings.read(),
         {:ok, sessions} <- Rex.sessions(runner),
         {:ok, blocks} <- Rex.blocks(runner, source["session_id"]) do
      sid = source["session_id"]
      live = Enum.map(sessions, & &1["session_id"])
      b = doc["bindings"][name]

      # A captured session is one ownership unit. Family windows are separate
      # units, so a sibling's binding cannot prevent a window-local rename.
      owned_block? =
        Enum.any?(doc["bindings"], fn {_, owned} ->
          owned["session_id"] == sid and owned["block_id"] != source["block_id"] and
            (source["family"] == nil or owned["window_id"] == source["window_id"]) and
            Enum.any?(blocks, &(&1["block_id"] == owned["block_id"]))
        end)

      conflict =
        owned_block? or
          (b != nil and b["session_id"] in live and
             (b["session_id"] != sid or b["block_id"] != source["block_id"])) or
          Enum.any?(sessions, &(&1["label"] == worker_label(name) and &1["session_id"] != sid))

      if conflict,
        do: {:error, :rename_failed},
        else:
          {:ok,
           b != nil and
             Map.take(b, ~w(session_id block_id)) == Map.take(source, ~w(session_id block_id))}
    end
  end

  defp remove_old_binding(name, name, _), do: :ok
  defp remove_old_binding(from, _, b), do: Bindings.delete(from, b)

  @impl true
  def owns_pane?(runner, "session:" <> _ = sid, "block:" <> _ = pane) do
    case Rex.blocks(runner, sid) do
      {:ok, blocks} -> Enum.any?(blocks, &(&1["block_id"] == pane))
      _ -> false
    end
  end

  def owns_pane?(runner, name, "block:" <> _ = pane) do
    with {:ok, b} <- resolve(runner, name),
         {:ok, blocks} <- Rex.blocks(runner, b["session_id"]) do
      Enum.any?(blocks, &(&1["block_id"] == pane))
    else
      _ -> false
    end
  end

  def owns_pane?(_, _, _), do: false

  @doc "Resolve a live immutable address without requiring a worker PID receipt."
  def address(runner, name) do
    with {:ok, b} <- resolve(runner, name), do: {:ok, Map.take(b, ~w(session_id block_id))}
  end

  @impl true
  def identity(runner, name) do
    with {:ok, b} <- address(runner, name),
         {:ok, procs} <- WorkerProcess.scan(runner),
         {:ok, pid} <- worker_pid(name, b, procs) do
      {:ok, Map.take(b, ["session_id", "block_id"]) |> Map.put("child_pid", pid)}
    else
      _ -> {:error, :backend_unobservable}
    end
  end

  defp worker_pid(_name, b, procs) do
    with {:ok, receipt} <- Shuttle.FS.read(pid_path(b["block_id"])),
         {:ok, pid} <- receipt_pid(receipt, b["block_id"]),
         true <- Enum.any?(procs, &(&1.pid == pid)) do
      {:ok, pid}
    else
      _ -> {:error, :backend_unobservable}
    end
  end

  defp pid_path(block), do: Bindings.pid_path(block)

  # A run script's receipt names its pid first and its block last.
  defp receipt_pid(receipt, bid) do
    lines = String.split(String.trim(receipt), "\n")

    with ^bid <- List.last(lines),
         {pid, ""} when pid > 0 <- Integer.parse(hd(lines)) do
      {:ok, pid}
    else
      _ -> :error
    end
  end

  alias Shuttle.Terminal.Rex.Viewer

  defdelegate reveal(name, host), to: Viewer
  defdelegate reveal_binding(runner, binding, opts \\ []), to: Viewer
  defdelegate hide(runner, sid, bid), to: Viewer
  defdelegate place(runner, sid, block), to: Viewer
  defdelegate select_binding(runner, binding, opts \\ []), to: Viewer
  defdelegate select_viewer(runner, label), to: Viewer
  defdelegate reveal_tmux(name, host, destination, opts \\ []), to: Viewer
  defdelegate viewer(runner, label, argv, opts \\ []), to: Viewer
  defdelegate activate_app(runner), to: Viewer

  @impl true
  def script(_name) do
    executable = shell_single_quote(Rex.bin() || "rex")
    flags = Enum.map_join(Rex.flags(), " ", &shell_single_quote/1)

    block = ~s(-s "${REX_SESSION:-$REX_BLOCK}" -b "$REX_BLOCK")

    %{
      wait_for_viewer: "",
      passthrough: "",
      answer_resume_warning:
        Shuttle.Terminal.Backend.answer_resume_warning(
          "#{executable} #{flags} capture #{block} --trim",
          "#{executable} #{flags} send-key #{block} enter"
        ),
      env:
        "unset TMUX TMUX_PANE\n" <>
          Rex.environment_script() <>
          "( umask 077 && mkdir -p #{shell_single_quote(Path.dirname(pid_path("block")))} && printf '%s\\n' \"$$\" \"$REX_BLOCK\" > #{shell_single_quote(Path.dirname(pid_path("block")))}/\"$REX_BLOCK.pid\" ) || true\n"
    }
  end

  @impl true
  def unreachable_hint(_, _), do: "the Rex server cannot see it; check `rex server status`"

  defp resolve(runner, name, opts \\ [])

  defp resolve(runner, "block:" <> _ = bid, opts) do
    with {:ok,
          %{
            "results" => [
              %{"status" => "resolved", "target" => %{"session_id" => sid, "block_id" => ^bid}}
            ]
          }} <- Rex.call(runner, "target.resolve", %{"kinds" => ["block"], "queries" => [bid]}) do
      with {:ok, b} <- native_binding(runner, sid, bid), do: live_block(runner, nil, b, opts)
    else
      {:ok, %{"results" => [%{"status" => "not_found"}]}} -> {:error, :not_found}
      {:ok, _} -> {:error, :unknown}
      error -> error
    end
  end

  defp resolve(runner, "session:" <> _ = sid, opts) do
    with {:ok, doc} <- Bindings.read() do
      case Enum.filter(doc["bindings"], fn {_, b} -> b["session_id"] == sid end) do
        [{name, b}] -> live_block(runner, name, b, opts)
        [] -> recover_block(runner, nil, sid)
        _ -> {:error, :unknown}
      end
    end
  end

  defp resolve(runner, name, opts) do
    with {:ok, doc} <- Bindings.read() do
      case doc["bindings"][name] do
        nil -> recover_name(runner, name)
        b -> resolve_bound(runner, name, b, opts)
      end
    end
  end

  defp recover_name(runner, name) do
    with {:ok, sessions} <- Rex.sessions(runner), do: recover_label(runner, name, sessions)
  end

  # A successful block inventory proves the session exists too. Only a missing
  # session needs a fleet-wide label scan; transport uncertainty keeps its binding.
  defp resolve_bound(runner, name, b, opts) do
    with {:ok, b} <- upgrade_pending_binding(runner, name, b) do
      case live_block(runner, name, b, opts) do
        {:error, :not_found} = absent ->
          if current_binding(name) == b do
            with :ok <- Bindings.delete(name, b), do: recover_name(runner, name)
          else
            absent
          end

        result ->
          result
      end
    end
  end

  defp native_binding(runner, sid, bid) do
    with {:ok, doc} <- Bindings.read(),
         {:ok, blocks} <- Rex.blocks(runner, sid) do
      known =
        Enum.find_value(doc["bindings"], fn {_, b} ->
          if b["session_id"] == sid and b["block_id"] == bid, do: b
        end)

      block = Enum.find(blocks, &(&1["block_id"] == bid))
      b = known || Map.put(binding(sid, bid), "session_owned", false)

      {:ok,
       if(block && block["window_id"], do: Map.put(b, "window_id", block["window_id"]), else: b)}
    end
  end

  defp recover_label(runner, name, sessions) do
    # Session labels are display only; only the worker block is a recovery index.
    candidates =
      Enum.reduce_while(sessions, [], fn s, acc ->
        case Rex.blocks(runner, s["session_id"]) do
          {:ok, blocks} ->
            if Enum.any?(blocks, &(&1["label"] == worker_label(name))),
              do: {:cont, [s | acc]},
              else: {:cont, acc}

          _ ->
            {:halt, :unknown}
        end
      end)

    case candidates do
      :unknown ->
        {:error, :unknown}

      [] ->
        {:error, :not_found}

      [%{"session_id" => sid}] ->
        recover_block(runner, name, sid)

      duplicates ->
        Logger.warning(
          "Ambiguous Rex worker #{name}: #{Enum.map_join(duplicates, ", ", & &1["session_id"])}"
        )

        {:error, :unknown}
    end
  end

  defp upgrade_pending_binding(_runner, _name, b) when not is_map_key(b, "recovered"),
    do: {:ok, b}

  defp upgrade_pending_binding(runner, name, b) do
    with {:ok, %{"rex" => intent, "script" => script}} <- LaunchAttempts.get(name),
         %{"server" => server, "instance" => instance, "family" => root, "scope" => scope} <-
           intent,
         true <- is_binary(instance) and scope in ["session", "window"],
         true <- scope == "session" or intent["session_id"] == b["session_id"],
         {:ok, %{"host_id" => ^server, "instance_id" => ^instance}} <- Rex.whoami(runner),
         {:ok, procs} <- WorkerProcess.scan(runner),
         {:ok, pid} <- worker_pid(name, b, procs),
         %{pid: ^pid} <-
           WorkerProcess.script_process(Enum.filter(procs, &(&1.pid == pid)), script) do
      family_lock(root, fn ->
        with {:ok, doc} <- Bindings.read(),
             true <- doc["server"] in [nil, server] and doc["instance"] in [nil, instance],
             true <- get_in(doc, ["families", root]) in [nil, b["session_id"]] do
          owned =
            b
            |> Map.drop(["recovered", "session_owned"])
            |> Map.merge(Map.take(intent, ["family", "depth", "fiber"]))

          with :ok <- Bindings.put_family(root, b["session_id"], server),
               :ok <- Bindings.put(name, owned, server),
               :ok <- Bindings.set_instance(instance),
               :ok <- LaunchAttempts.commit_binding(name, script),
               do: {:ok, owned}
        else
          false -> {:ok, b}
          error -> error
        end
      end)
    else
      _ -> {:ok, b}
    end
  end

  defp recover_block(runner, name, sid) do
    with {:ok, blocks} <- Rex.blocks(runner, sid) do
      # Native claims may select a sole human pane. Name recovery requires
      # the worker block's label, never an unrelated remaining pane.
      matching =
        if name,
          do: Enum.filter(blocks, &(&1["label"] == worker_label(name))),
          else: Enum.reject(blocks, &Pages.page?/1)

      case matching do
        [%{"block_id" => bid} = block] ->
          b = binding(sid, bid)
          b = if block["window_id"], do: Map.put(b, "window_id", block["window_id"]), else: b
          b = Map.put(b, "session_owned", false)

          if name do
            b = Map.put(b, "recovered", true)

            with {:ok, b} <- upgrade_pending_binding(runner, name, b),
                 :ok <- store(runner, name, b),
                 do: {:ok, b}
          else
            {:ok, b}
          end

        [] when name != nil or blocks == [] ->
          {:error, :not_found}

        _ ->
          {:error, :unknown}
      end
    end
  end

  defp destroy_empty(runner, sid) do
    case Rex.destroy(runner, sid) do
      {:ok, _} -> {:error, :not_found}
      {:error, reason} when reason in [:not_found, :server_absent] -> {:error, :not_found}
      error -> error
    end
  end

  defp live_block(runner, name, b, opts \\ []) do
    with {:ok, blocks} <- Rex.blocks(runner, b["session_id"]) do
      if block = Enum.find(blocks, &(&1["block_id"] == b["block_id"])) do
        {:ok, if(opts[:live_window], do: Map.put(b, "window_id", block["window_id"]), else: b)}
      else
        if is_binary(b["family"]) and is_binary(b["window_id"]) and name != nil do
          if pages_enabled?() do
            # With pages on, the worker owned only its chat block; the [page] tab stays.
            with :ok <- Bindings.delete(name, b), do: {:error, :not_found}
          else
            with :ok <- retire_worker_window(runner, b),
                 :ok <- Bindings.delete(name, b),
                 do: {:error, :not_found}
          end
        else
          missing_block(runner, name, b, blocks)
        end
      end
    end
  end

  defp retire_worker_window(runner, b) do
    if pages_enabled?() do
      Rex.gone_ok(
        Rex.call(runner, "block.close", %{"block_id" => b["block_id"]}, session: b["session_id"])
      )
    else
      family_lock(b["family"], fn ->
        with :ok <- Rex.gone_ok(Rex.close_window(runner, b["session_id"], b["window_id"])),
             do: cleanup_family(runner, b["family"], b["session_id"])
      end)
    end
  end

  defp missing_block(runner, name, b, blocks) do
    if blocks == [] and name != nil do
      with {:error, :not_found} <- retire_empty(runner, b),
           :ok <- Bindings.delete(name, b) do
        {:error, :not_found}
      end
    else
      # Only the block label can recover a worker; unrelated human panes
      # are neither adopted nor destroyed after its address is retired.
      with :ok <- if(name, do: Bindings.delete(name, b), else: :ok),
           do: {:error, :not_found}
    end
  end

  defp retire_empty(runner, %{"family" => root} = b) do
    with :ok <- family_lock(root, fn -> cleanup_family(runner, root, b["session_id"]) end),
         do: {:error, :not_found}
  end

  defp retire_empty(_runner, %{"session_owned" => false}), do: {:error, :not_found}
  defp retire_empty(_runner, %{"recovered" => true}), do: {:error, :not_found}
  defp retire_empty(runner, b), do: destroy_empty(runner, b["session_id"])

  defp store(runner, name, b) do
    with {:ok, %{"host_id" => server} = identity} <- Rex.whoami(runner),
         :ok <- reconcile(runner, identity),
         :ok <- Bindings.put(name, b, server),
         do: Bindings.set_instance(identity["instance_id"])
  end

  defp binding(sid, bid),
    do: %{
      "session_id" => sid,
      "block_id" => bid,
      "created_at" => DateTime.utc_now() |> DateTime.to_iso8601()
    }

  @doc """
  The label a terminal's block carries: a worker's bounded recovery index, or
  for a resumed conversation its fiber's leaf, so Rex shows what it is. A
  resumed conversation is recovered through its binding alone.
  """
  def block_label("resume-" <> _, fiber) when is_binary(fiber) and fiber != "",
    do: fiber |> String.split("/") |> List.last() |> worker_label()

  def block_label(name, _fiber), do: worker_label(name)

  @doc "A bounded block recovery index, distinct from the full durable worker name."
  def worker_label(name) do
    if String.length(name) < 128,
      do: name,
      else: String.slice(name, 0, 94) <> "~" <> label_hash(name)
  end

  @doc false
  def label_hash(label),
    do: :crypto.hash(:sha256, label) |> Base.encode16(case: :lower) |> String.slice(0, 32)

  @doc false
  def valid_label(name) do
    if Regex.match?(~r/[\p{Cc}]/u, name),
      do: {:error, "Rex worker label must contain no control characters"},
      else: :ok
  end

  @doc false
  def await(fun, timeout), do: await_until(fun, System.monotonic_time(:millisecond) + timeout)

  defp await_until(fun, deadline) do
    case fun.() do
      {:ok, _} = result ->
        result

      error ->
        if System.monotonic_time(:millisecond) < deadline do
          Process.sleep(100)
          await_until(fun, deadline)
        else
          error
        end
    end
  end
end
