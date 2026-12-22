defmodule Shuttle.Terminal.Rex.Viewer do
  @moduledoc """
  Reveal, hide, place, select, and display-only tmux viewer operations for
  `Shuttle.Terminal.Rex`.
  """

  require Logger
  import Shuttle.RunScript, only: [shell_single_quote: 1]

  alias Shuttle.{Env, Rex}
  alias Shuttle.Terminal.Rex, as: Backend
  alias Shuttle.Terminal.RexBindings, as: Bindings
  alias Shuttle.Terminal.RexPages, as: Pages
  alias Shuttle.Terminal.RexTree, as: Tree

  def reveal(name, _host), do: reveal_with(Env.app(:rex_runner, Shuttle.Runner.Default), name)

  defp reveal_with(runner, name) do
    with {:ok, b} <- Backend.locate(runner, name) do
      reveal_binding(runner, b)
    else
      error -> open_error(error)
    end
  end

  @doc "Reveal the exact address returned by locate/2 without another inventory scan."
  def reveal_binding(runner, binding, opts \\ [])

  def reveal_binding(runner, %{"window_id" => wid} = b, opts) when is_binary(wid),
    do: reveal_session(runner, b["session_id"], wid, opts)

  def reveal_binding(runner, b, opts) do
    with {:ok, blocks} <- Rex.blocks(runner, b["session_id"]),
         {:ok, wid} <-
           window_for(runner, b, Enum.find(blocks, &(&1["block_id"] == b["block_id"]))) do
      reveal_session(runner, b["session_id"], wid, opts)
    else
      error -> open_error(error)
    end
  end

  defp window_for(_runner, _b, nil), do: {:error, :not_found}
  defp window_for(_runner, _b, %{"window_id" => wid}) when is_binary(wid), do: {:ok, wid}
  defp window_for(runner, b, block), do: place(runner, b["session_id"], block)

  @doc """
  Take a worker's block out of view and close its page: its window closes with
  them and its program keeps running. `place/3` (through an open) puts it back
  in a window of its own, where the next page reconcile gives it a page again.
  """
  def hide(runner, sid, bid) do
    with {:ok, _} = hidden <-
           Rex.call(runner, "session.detach_block", %{"block_id" => bid}, session: sid),
         :ok <- Pages.close_for(runner, sid, bid),
         do: hidden
  end

  @doc """
  Put a hidden block back in a window of its own. Rex places a detached block
  only beside a placed one, so a placeholder window holds the spot until the
  block is beside it, then closes. The tree refresh gives the window its label
  and place among the family's tabs.
  """
  def place(runner, sid, block) do
    holder = %{
      "window_label" => block["label"],
      "layout" => %{
        "block" => %{
          "flavor" => "com.superlogical.terminal.shell",
          "options" => %{"shell" => "none", "command" => ["sleep", "60"]}
        }
      }
    }

    with {:ok, %{"window_id" => wid, "block_ids" => [placeholder]}} <-
           Rex.new_window(runner, sid, holder),
         {:ok, _} <-
           Rex.call(
             runner,
             "session.move_block",
             %{"block_id" => block["block_id"], "anchor_block_id" => placeholder},
             session: sid
           ),
         {:ok, _} <- Rex.call(runner, "block.close", %{"block_id" => placeholder}, session: sid) do
      Tree.refresh(runner)
      {:ok, wid}
    end
  end

  @doc """
  Select a located worker's window in an app client already attached,
  launching nothing; a worker hidden from the view gets its own window back
  first. `{:ok, true}` when the app moved. `opts` choose the client
  (`Shuttle.Rex.app_client/2`).
  """
  def select_binding(runner, binding, opts \\ [])

  def select_binding(runner, %{"window_id" => wid} = b, opts) when is_binary(wid),
    do: select_existing(runner, b["session_id"], wid, opts)

  # A hidden worker's own window comes back for a click: no program starts.
  def select_binding(runner, b, opts) do
    with {:ok, blocks} <- Rex.blocks(runner, b["session_id"]),
         {:ok, wid} <-
           window_for(runner, b, Enum.find(blocks, &(&1["block_id"] == b["block_id"]))) do
      select_existing(runner, b["session_id"], wid, opts)
    else
      {:error, reason} when reason in [:not_found, :server_absent] -> {:ok, false}
      error -> open_error(error)
    end
  end

  @doc "Select the live viewer of a tmux worker by its `name@host` label, creating none."
  def select_viewer(runner, label) do
    with {:ok, doc} <- Bindings.read(),
         b when is_map(b) <- get_in(doc, ["viewers", label]),
         {:ok, true} <- viewer_alive(runner, b) do
      select_existing(runner, b["session_id"], b["window_id"])
    else
      nil -> {:ok, false}
      {:ok, false} -> {:ok, false}
      {:error, :server_absent} -> {:ok, false}
      error -> open_error(error)
    end
  end

  @doc "Open or focus a display-only Rex viewer for a local or remote tmux worker."
  def reveal_tmux(name, host, destination, opts \\ []) do
    runner = Env.app(:rex_runner, Shuttle.Runner.Default)
    label = name <> "@" <> (host || "tmux")

    with :ok <- Backend.ensure_ready(runner),
         {:ok, argv} <- viewer_command(name, destination),
         {:ok, sid} <- viewer(runner, label, argv, opts) do
      with {:ok, doc} <- Bindings.read(),
           do: reveal_session(runner, sid, get_in(doc, ["viewers", label, "window_id"]), opts)
    else
      {:error, message} when is_binary(message) -> {:error, message}
      error -> open_error(error)
    end
  end

  @doc false
  def viewer(runner, label, argv, opts \\ []) do
    if Regex.match?(~r/[\p{Cc}]/u, label) do
      {:error, "Rex viewer label must contain no control characters"}
    else
      result = viewer_locked(runner, label, viewer_label(label), argv, opts)
      if match?({:ok, _}, result), do: Tree.refresh(runner)
      result
    end
  end

  @doc "Activate the Rex app on a macOS display."
  def activate_app(runner) do
    if Rex.macos?() do
      Shuttle.OpenTrace.step(:activate, fn ->
        case runner.cmd("open", ["-b", "com.superlogical.rex"], stderr_to_stdout: true) do
          {_, 0} -> :ok
          error -> {:error, error}
        end
      end)
    else
      :ok
    end
  end

  # `quiet: true` selects without activating the app.
  defp reveal_session(runner, sid, wid, opts) do
    alias Shuttle.OpenTrace

    with {:ok, client} <- OpenTrace.step(:app_client, fn -> ensure_app_client(runner, opts) end),
         {:ok, _} <- OpenTrace.step(:select, fn -> Rex.select(runner, client, sid, wid) end),
         :ok <- if(opts[:quiet], do: :ok, else: activate_app(runner)) do
      :ok
    else
      {:error, :no_app_client} = error -> error
      error -> open_error(error)
    end
  end

  defp select_existing(runner, sid, wid, opts \\ []) do
    alias Shuttle.OpenTrace

    with {:ok, client} <- OpenTrace.step(:app_client, fn -> Rex.app_client(runner, opts) end),
         {:ok, _} <- OpenTrace.step(:select, fn -> Rex.select(runner, client, sid, wid) end) do
      {:ok, true}
    else
      {:error, reason} when reason in [:not_found, :server_absent] -> {:ok, false}
      error -> open_error(error)
    end
  end

  defp open_error(reason) do
    Logger.warning("Rex terminal open failed: #{inspect(reason)}")
    {:error, "Cannot open Rex terminal. " <> open_reason(reason)}
  end

  defp open_reason({:error, reason}), do: open_reason(reason)
  defp open_reason({:unknown, message}) when is_binary(message), do: String.trim(message)
  defp open_reason({:rex_server_unavailable, message}), do: message
  defp open_reason(:server_absent), do: "Open Rex and grant Rex Server access."
  defp open_reason(:not_found), do: "The terminal is no longer available."

  defp open_reason({message, _status}) when is_binary(message) and message != "",
    do: String.trim(message)

  defp open_reason(_),
    do: "Rex did not confirm the requested terminal. Check its daemon log for details."

  defp viewer_command(name, nil) do
    case Env.find_executable("tmux") do
      nil -> {:error, "tmux executable not found for the local Rex viewer"}
      executable -> {:ok, [executable, "attach", "-t", "=" <> name]}
    end
  end

  defp viewer_command(name, destination) do
    # ssh joins its command arguments before the remote shell parses them.
    # Quote that shell's target as well as the viewer's local argv.
    remote = Enum.map_join(["tmux", "attach", "-t", "=" <> name], " ", &shell_single_quote/1)
    {:ok, ["ssh", "-tt", "--", destination, remote]}
  end

  # The tmux target is not a Rex label: adding a host suffix can exceed Rex's
  # label budget. Keep the destination visible and hash the full identity so
  # workers whose long names share a prefix still have distinct viewers.
  defp viewer_label(label) do
    if String.length(label) < 128 do
      label
    else
      {name, suffix} =
        case Regex.run(~r/^(.*)(@[^@]*)$/u, label) do
          [_, name, suffix] -> {name, suffix}
          nil -> {label, "@viewer"}
        end

      suffix =
        if String.length(suffix) > 64,
          do: String.slice(suffix, 0, 31) <> "~" <> Backend.label_hash(suffix),
          else: suffix

      String.slice(name, 0, 127 - String.length(suffix) - 33) <>
        "~" <> Backend.label_hash(label) <> suffix
    end
  end

  defp viewer_locked(runner, key, label, argv, opts) do
    Shuttle.Terminal.with_lock({Backend, :viewer, key}, fn ->
      with :ok <- Backend.valid_label(label),
           {:ok, %{"host_id" => server} = identity} <- Rex.whoami(runner),
           :ok <- Backend.reconcile(runner, identity),
           {:ok, _} <- Rex.sessions(runner),
           :ok <- Backend.sweep(runner),
           {:ok, doc} <- Bindings.read() do
        b = if doc["server"] == server, do: get_in(doc, ["viewers", key])

        case viewer_alive(runner, b) do
          {:ok, true} -> {:ok, b["session_id"]}
          {:ok, false} -> create_viewer(runner, key, label, argv, opts, b, server, identity)
          error -> error
        end
      end
    end)
  end

  defp viewer_alive(_, nil), do: {:ok, false}

  defp viewer_alive(runner, b) do
    case Rex.blocks(runner, b["session_id"]) do
      {:ok, blocks} -> {:ok, Enum.any?(blocks, &(&1["block_id"] == b["block_id"]))}
      {:error, :not_found} -> {:ok, false}
      error -> error
    end
  end

  defp create_viewer(runner, key, label, argv, opts, old, server, identity) do
    suffix =
      case Regex.run(~r/@([^@]*)$/u, key) do
        [_, host] -> " @" <> host
        nil -> ""
      end

    script =
      "unset TMUX TMUX_PANE\n" <>
        Rex.environment_script() <>
        Enum.map_join(argv, " ", &shell_single_quote/1) <> "\n"

    spec =
      Backend.create_spec(label, Env.home(), "", [])
      |> put_in(["initial_windows", Access.at(0), "layout", "block", "options", "command"], [
        "bash",
        "-c",
        script
      ])

    with {:ok, family} <- Tree.resolve(opts[:fiber] || (old && old["fiber"]), opts),
         {:ok, b} <-
           Backend.in_family(runner, family, key, {spec, []}, server, fn b ->
             with :ok <- Bindings.put_viewer(key, Map.put(b, "suffix", suffix), server),
                  do: Bindings.set_instance(identity["instance_id"])
           end) do
      {:ok, b["session_id"]}
    end
  end

  # A quiet open launches a closed app behind the frontmost one.
  defp ensure_app_client(runner, opts) do
    case Rex.app_client(runner) do
      {:error, :not_found} ->
        if Rex.macos?() do
          open = if opts[:quiet], do: ["-g", "-b"], else: ["-b"]

          case runner.cmd("open", open ++ ["com.superlogical.rex"], stderr_to_stdout: true) do
            {_, 0} -> Backend.await(fn -> Rex.app_client(runner) end, 5_000)
            error -> {:error, {:unknown, inspect(error)}}
          end
        else
          {:error, :no_app_client}
        end

      result ->
        result
    end
  end
end
