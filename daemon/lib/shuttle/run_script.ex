defmodule Shuttle.RunScript do
  @moduledoc """
  Shell script assembly shared by worker dispatch (`Shuttle.Dispatcher`) and
  interactive session resume (`Shuttle.SessionResume`).

  Every shell the daemon launches in a terminal backend scrubs the release's
  bundled ERTS and any inherited harness session identity before invoking the
  target command.
  """

  alias Shuttle.Terminal

  @doc """
  POSIX single-quote a value for safe interpolation into a bash `export` line.
  """
  def shell_single_quote(value) do
    "'" <> String.replace(value, "'", "'\\''") <> "'"
  end

  @doc "Return an `export SHUTTLE_FIBER_PATH=...` line when a fiber path is present."
  def fiber_path_export(path) when is_binary(path) and path != "",
    do: "export SHUTTLE_FIBER_PATH=#{shell_single_quote(path)}\n"

  def fiber_path_export(_), do: ""

  @doc """
  Build the bash script that wraps a dispatched worker command with start/exit
  banners, an optional answer to Claude's resume warning, and viewer readiness gating.
  """
  def build_worker_script(fiber_id, command, agent_id, opts \\ []) do
    answer_resume_warning = Keyword.get(opts, :answer_resume_warning, false)
    session = Keyword.get(opts, :session, "")
    headless = Keyword.get(opts, :headless, false)
    display_fiber_id = Keyword.get(opts, :display_fiber_id, fiber_id)
    terminal = Keyword.get_lazy(opts, :terminal, &Terminal.primary/0)
    snippets = terminal.script(session)
    terminal_session = Keyword.get(opts, :terminal_session, session)

    fiber_key_block = fiber_path_export(Keyword.get(opts, :fiber_path))

    resume_warning_block =
      if answer_resume_warning and session != "", do: snippets.answer_resume_warning, else: ""

    wait_for_client_block =
      if session != "" and not headless, do: snippets.wait_for_viewer, else: ""

    """
    #!/bin/bash
    set -e
    trap 'rm -f "$0"' EXIT

    export SHUTTLE_TERMINAL_SESSION=#{shell_single_quote(terminal_session)}
    #{snippets.env}#{erts_scrub_block(Keyword.get_lazy(opts, :release_root, &release_root/0))}#{snippets.passthrough}#{fiber_key_block}#{wait_for_client_block}
    echo ""
    echo "Shuttle worker — #{display_fiber_id} — agent=#{agent_id} — $(date '+%H:%M:%S')"

    #{resume_warning_block}#{command}

    echo ""
    echo "Shuttle worker exited (agent=#{agent_id})"
    """
  end

  @doc """
  Build the bash script for an interactive session resume. A failed resume
  pauses so the terminal shows why instead of closing immediately.
  """
  def build_resume_script(plan) do
    snippets = Terminal.primary().script(plan.tmux)

    """
    #!/bin/bash
    trap 'rm -f "$0"' EXIT

    #{snippets.env}#{erts_scrub_block()}#{snippets.passthrough}#{fiber_path_export(Map.get(plan, :fiber_path))}#{snippets.wait_for_viewer}
    #{plan.command} || {
      status=$?
      echo ""
      echo "resume of #{plan.session} exited $status"
      read -r -p "press enter to close " _
    }
    """
  end

  @doc """
  Scrub the daemon's bundled Erlang release (ERTS) and any inherited harness
  session identity variables out of a bash shell's environment.
  """
  def erts_scrub_block(root \\ release_root()) do
    path_filter =
      case root do
        r when is_binary(r) and r != "" ->
          """
          PATH=$(printf '%s' "$PATH" | tr ':' '\\n' \\
            | awk -v r=#{shell_single_quote(r)} '$0 != r && index($0, r "/") != 1' \\
            | paste -sd: -)
          export PATH
          """

        _ ->
          ""
      end

    """
    unset ROOTDIR BINDIR PROGNAME EMU ESCRIPT_NAME
    #{path_filter}unset RELEASE_ROOT RELEASE_SYS_CONFIG RELEASE_TMP RELEASE_VSN RELEASE_NAME \\
          RELEASE_NODE RELEASE_COOKIE RELEASE_MODE RELEASE_BOOT_SCRIPT \\
          RELEASE_BOOT_SCRIPT_CLEAN RELEASE_DISTRIBUTION RELEASE_PROG RELEASE_COMMAND
    unset AI_AGENT PI_SESSION_ID CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID CODEX_THREAD_ID ${!ANTIGRAVITY_@}
    """
  end

  @doc "Enable tmux pane passthrough so raw terminal controls reach the outer terminal."
  def passthrough_block do
    ~S([ -n "${TMUX_PANE:-}" ] && tmux set-option -p -t "$TMUX_PANE" allow-passthrough on 2>/dev/null || true) <>
      "\n"
  end

  @doc "Return the root of the running Mix release, or nil under Mix."
  def release_root do
    if Code.ensure_loaded?(Mix), do: nil, else: to_string(:code.root_dir())
  end
end
