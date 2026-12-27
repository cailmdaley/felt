defmodule Shuttle.Terminal.Tmux do
  @moduledoc "Tmux terminal primitives, including exact-name probes and interactive script snippets."
  @behaviour Shuttle.Terminal.Backend

  @absence_markers [
    "can't find session",
    "can’t find session",
    "no such session",
    "session not found",
    "no server running",
    "no current session",
    "no current target",
    "error connecting"
  ]

  @impl true
  def id, do: "tmux"

  @impl true
  def available?, do: Shuttle.Env.find_executable("tmux") != nil

  @impl true
  def ensure_ready(runner), do: Shuttle.TmuxServer.ensure_available(runner)

  @impl true
  def launch(runner, name, cwd, script_path, _opts) do
    args =
      ["new-session", "-d", "-s", name] ++
        Shuttle.Terminal.RuntimeEnv.tmux_args() ++ ["-c", cwd, "bash", "-l", script_path]

    case runner.cmd("tmux", args, stderr_to_stdout: true) do
      {_, 0} ->
        :ok

      {output, status} when status in [:timeout, :output_limit] ->
        {:error, {:unknown, "tmux failed: #{output}"}}

      {output, _} ->
        {:error, "tmux failed: #{output}"}
    end
  end

  @impl true
  def probe(runner, name) do
    with {:ok, target} <- name_target(runner, name) do
      case runner.cmd("tmux", ["has-session", "-t", target], stderr_to_stdout: true) do
        {_, 0} -> :present
        {output, _} -> if absence_message?(output), do: :absent, else: :unknown
      end
    else
      :absent -> :absent
      {:error, _} -> :unknown
    end
  end

  @impl true
  def list(runner) do
    case runner.cmd("tmux", ["ls", "-F", "\#{session_name}"], stderr_to_stdout: true) do
      {output, 0} ->
        {:ok, output |> String.split("\n", trim: true) |> Enum.map(&String.trim/1)}

      {_, :timeout} ->
        {:error, :unknown}

      {output, _} ->
        if absence_message?(output), do: {:ok, []}, else: {:error, :unknown}
    end
  end

  @impl true
  def close(runner, name) do
    with {:ok, target} <- name_target(runner, name) do
      case runner.cmd("tmux", ["kill-session", "-t", target], stderr_to_stdout: true) do
        {_, 0} -> :ok
        {output, _} -> if absence_message?(output), do: :absent, else: {:error, output}
      end
    end
  end

  @impl true
  def release(runner, name, released_as) do
    case rename(runner, name, released_as) do
      :ok ->
        :ok

      {:error, _} ->
        if probe(runner, name) == :absent, do: :absent, else: {:error, "tmux: rename failed"}
    end
  end

  @doc """
  Paste one multiline message with bracketed paste, then submit after the harness takes it.
  A failure from the paste onward is `{:error, {:unknown, reason}}`.
  """
  @impl true
  def paste(runner, session, text, submit_at_once?) when is_binary(text) do
    with {:ok, target} <- pane_target(runner, session) do
      paste_target(runner, target, text, submit_at_once?)
    else
      :absent -> {:error, "tmux: session not found"}
      {:error, _} = error -> error
    end
  end

  defp paste_target(runner, target, text, submit_at_once?) do
    buffer = "shuttle-paste-" <> Base.encode16(:crypto.strong_rand_bytes(12), case: :lower)
    path = Path.join(System.tmp_dir() || "/tmp", buffer)

    try do
      with :ok <- Shuttle.FS.write_private(path, text),
           runner.cmd("tmux", ["send-keys", "-t", target, "-X", "cancel"],
             stderr_to_stdout: true
           ),
           {_, 0} <-
             runner.cmd("tmux", ["load-buffer", "-b", buffer, path], stderr_to_stdout: true) do
        submit_buffer(runner, target, buffer, submit_at_once?)
      else
        {:error, reason} ->
          {:error, "cannot write the message: #{Shuttle.FS.format_error(reason)}"}

        {output, _status} ->
          {:error, tmux_error(output)}
      end
    after
      Shuttle.FS.rm(path)
    end
  end

  # From paste-buffer on, a failure cannot show that the composer stayed empty.
  defp submit_buffer(runner, target, buffer, submit_at_once?) do
    paste = ["paste-buffer", "-p", "-d", "-b", buffer, "-t", target]
    enter = ["send-keys", "-t", target, "Enter"]

    if submit_at_once?,
      do: submit_keys(runner, paste ++ [";" | enter]),
      else: submit_later(runner, paste, enter)
  end

  defp submit_keys(runner, args) do
    case runner.cmd("tmux", args, stderr_to_stdout: true) do
      {_, 0} -> :ok
      {output, _status} -> {:error, {:unknown, tmux_error(output)}}
    end
  end

  defp submit_later(runner, paste, enter) do
    with :ok <- submit_keys(runner, paste),
         :ok <- Process.sleep(Shuttle.Env.app(:paste_submit_delay_ms, 400)),
         do: submit_keys(runner, enter)
  end

  @impl true
  def capture(runner, session, format) do
    styled = if format == :styled, do: ["-e"], else: []

    with {:ok, target} <- pane_target(runner, session),
         {screen, 0} <-
           runner.cmd("tmux", ["capture-pane", "-p"] ++ styled ++ ["-t", target],
             stderr_to_stdout: true
           ) do
      {:ok, screen}
    else
      :absent -> {:error, "tmux: session not found"}
      {:error, _} = error -> error
      {output, _status} -> {:error, tmux_error(output)}
    end
  end

  @impl true
  def send_keys(runner, session, keys) do
    names = Enum.map(keys, &%{up: "Up", down: "Down", enter: "Enter", escape: "Escape"}[&1])

    with {:ok, target} <- pane_target(runner, session),
         {_, 0} <- runner.cmd("tmux", ["send-keys", "-t", target | names], stderr_to_stdout: true) do
      :ok
    else
      :absent -> {:error, "tmux: session not found"}
      {:error, _} = error -> error
      {output, _status} -> {:error, tmux_error(output)}
    end
  end

  defp tmux_error(output), do: "tmux: " <> String.trim(to_string(output))

  @impl true
  def rename(_runner, name, name), do: :ok

  def rename(runner, from, to) do
    with {:ok, target} <- name_target(runner, from) do
      rename_target(runner, target, to)
    else
      _ -> {:error, :rename_failed}
    end
  end

  # tmux resolves $N as an ID even with an exact-name prefix. A literal
  # dollar-prefixed name must first resolve through the session table.
  defp name_target(runner, "$" <> _ = name) do
    case runner.cmd("tmux", ["ls", "-F", "\#{session_id}\t\#{session_name}"],
           stderr_to_stdout: true
         ) do
      {output, 0} ->
        output
        |> String.split("\n", trim: true)
        |> Enum.map(&String.split(&1, "\t", parts: 2))
        |> Enum.find_value(:absent, fn
          [id, ^name] -> {:ok, id}
          _ -> nil
        end)

      {output, _} ->
        if absence_message?(output), do: :absent, else: {:error, output}
    end
  end

  defp name_target(_runner, name), do: {:ok, "=" <> name}

  defp pane_target(runner, "$" <> _ = name), do: name_target(runner, name)
  defp pane_target(_runner, name), do: {:ok, "=" <> name <> ":"}

  @doc "Rename by a captured immutable session ID, independent of its current name."
  def rename_session_id(runner, session_id, to), do: rename_target(runner, session_id, to)

  defp rename_target(runner, target, to) do
    case runner.cmd("tmux", ["rename-session", "-t", target, to], stderr_to_stdout: true) do
      {_, 0} -> :ok
      _ -> {:error, :rename_failed}
    end
  end

  @impl true
  def owns_pane?(runner, name, pane) do
    case runner.cmd("tmux", ["display-message", "-p", "-t", pane, "\#{session_name}"],
           stderr_to_stdout: true
         ) do
      {output, 0} -> String.trim(output) == name
      _ -> false
    end
  end

  @impl true
  def identity(runner, name) do
    format = "\#{session_id}\t\#{session_created}\t\#{pane_id}\t\#{pane_pid}"

    with {:ok, target} <- name_target(runner, name) do
      case runner.cmd("tmux", ["list-panes", "-s", "-t", target, "-F", format],
             stderr_to_stdout: true
           ) do
        {output, 0} ->
          lines = String.split(String.trim(output), "\n", trim: true)

          if lines != [] and
               Enum.all?(lines, &Regex.match?(~r/^\$[0-9]+\t[0-9]+\t%[0-9]+\t[1-9][0-9]*$/, &1)),
             do: {:ok, %{"panes" => Enum.sort(lines)}},
             else: {:error, :backend_unobservable}

        _ ->
          {:error, :backend_unobservable}
      end
    else
      _ -> {:error, :backend_unobservable}
    end
  end

  @impl true
  def script(name) do
    # Detached tmux starts at its default size, and scrollback does not reflow.
    # Wait up to 10s for a human-sized, non-control client before drawing.
    # Two processes a look: bash itself keeps the time and reads the answer.
    wait = ~s"""
    WAIT_DEADLINE=$((SECONDS + 10))
    while [ "$SECONDS" -lt "$WAIT_DEADLINE" ]; do
      if modes=$(tmux list-clients -t '=#{name}' -F '\#{client_control_mode}' 2>/dev/null) &&
        [[ " ${modes//$'\\n'/ } " == *" 0 "* ]]; then
        break
      fi
      sleep 0.5
    done
    """

    %{
      wait_for_viewer: wait,
      answer_resume_warning:
        Shuttle.Terminal.Backend.answer_resume_warning(
          "tmux capture-pane -p -t '=#{name}:'",
          "tmux send-keys -t '=#{name}:' Enter"
        ),
      env: "",
      passthrough: Shuttle.Dispatcher.passthrough_block()
    }
  end

  @impl true
  def unreachable_hint(procs, proc) do
    server = Shuttle.WorkerProcess.tmux_server(procs, proc)

    "its tmux server is unreachable from this daemon: either the server listens under a " <>
      "different TMUX_TMPDIR than the daemon's, or its socket was deleted. " <>
      "Holding it as present; if the socket was deleted, " <>
      Shuttle.WorkerProcess.recovery_hint(server)
  end

  @doc "Positive tmux absence evidence, distinct from a failed or timed-out command."
  def absence_message?(output) do
    down = String.downcase(to_string(output))
    Enum.any?(@absence_markers, &String.contains?(down, &1))
  end
end
