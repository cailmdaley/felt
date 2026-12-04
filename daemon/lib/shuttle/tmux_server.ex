defmodule Shuttle.TmuxServer do
  @moduledoc """
  Guards macOS tmux workers from being forked under the Shuttle daemon's
  launchd coalition.

  Rex hosts run workers and auxiliary services in Rex blocks. This module only
  prepares tmux when tmux is the selected worker backend. On macOS, a human's
  terminal must start the tmux server so macOS privacy (TCC) charges workers to
  that terminal rather than to the daemon binary.
  """

  @type presence :: :present | :absent | :unknown
  @anchor "shuttle-anchor"

  @spec ensure_available(module()) :: :ok | {:error, {:tmux_server_unavailable, String.t()}}
  def ensure_available(runner) do
    if Shuttle.Terminal.primary() == Shuttle.Terminal.Tmux and os_type() == {:unix, :darwin} do
      ensure_darwin(runner)
    else
      :ok
    end
  end

  defp ensure_darwin(runner) do
    case presence(runner) do
      :present -> disarm_exit_empty(runner)
      :unknown -> :ok
      :absent -> {:error, {:tmux_server_unavailable, refusal_message()}}
    end
  end

  @doc """
  Whether a tmux server is running on this host.

  `:present` on exit 0; `:absent` only on a non-zero exit whose output is one of
  tmux's own absence messages; `:unknown` for every other failure, including a timeout.
  """
  @spec presence(module()) :: presence()
  def presence(runner) do
    case runner.cmd("tmux", ["ls", "-F", "\#{session_name}"], stderr_to_stdout: true) do
      {_output, 0} ->
        :present

      {_output, :timeout} ->
        :unknown

      {output, _status} ->
        if Shuttle.Terminal.Tmux.absence_message?(output), do: :absent, else: :unknown
    end
  end

  @spec disarm_exit_empty(module()) :: :ok
  defp disarm_exit_empty(runner) do
    runner.cmd("tmux", ["set-option", "-s", "exit-empty", "off"], stderr_to_stdout: true)
    :ok
  end

  @doc "The operator-facing refusal, rendered verbatim on every failure surface."
  @spec refusal_message() :: String.t()
  def refusal_message do
    "No tmux server is running on this machine. On macOS the daemon must never start the " <>
      "tmux server itself: every process under it — the worker, its shells, its tools — " <>
      "would be charged to the daemon's binary by macOS privacy (TCC), so each one raises " <>
      "an \"erlexec wants to access data from other apps\" prompt and the daemon cannot hold " <>
      "those grants. Start a tmux server from a terminal (`tmux new-session -d -s #{@anchor}`), " <>
      "then dispatch again."
  end

  defp os_type, do: Shuttle.Env.app(:os_type) || :os.type()
end
