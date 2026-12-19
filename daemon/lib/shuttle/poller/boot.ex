defmodule Shuttle.Poller.Boot do
  @moduledoc """
  Daemon boot heartbeat recording, crash-loop verdict evaluation, and
  quarantine auto-release helpers for `Shuttle.Poller`.
  """

  require Logger

  alias Shuttle.DaemonHeartbeat

  def boot_ring(state, {:ok, hb}),
    do: DaemonHeartbeat.push_boot(hb["boots"] || [], state.daemon_booted_at)

  def boot_ring(state, {:error, _}), do: [state.daemon_booted_at]

  def record_boot(state) do
    DaemonHeartbeat.write(state.daemon_heartbeat_file,
      booted_at: state.daemon_booted_at,
      listen: Shuttle.listen(),
      host: state.own_host_id,
      node: DaemonHeartbeat.node_name(),
      held: state.boot_quarantine,
      boots: state.daemon_boots
    )
  end

  def judge_previous_incarnation(%{boot_quarantine: false}, _previous, _recorded), do: nil

  def judge_previous_incarnation(_state, _previous, {:error, reason}),
    do: {:hold, "could not record this boot in the daemon heartbeat (#{inspect(reason)})"}

  def judge_previous_incarnation(state, previous, :ok) do
    DaemonHeartbeat.verdict(previous, %{
      now_ms: state.daemon_booted_at,
      listen: Shuttle.listen(),
      host: state.own_host_id,
      node: DaemonHeartbeat.node_name()
    })
  end

  def apply_boot_verdict(%{boot_verdict: nil} = state), do: state
  def apply_boot_verdict(%{adopted?: false} = state), do: state

  def apply_boot_verdict(%{boot_quarantine: false} = state),
    do: %{state | boot_verdict: nil}

  def apply_boot_verdict(%{boot_verdict: {:release, reason}} = state) do
    Logger.info("boot quarantine auto-released (#{reason}); fresh dispatch resumes")
    %{state | boot_quarantine: false, parked_launches: %{}, boot_verdict: nil}
  end

  def apply_boot_verdict(%{boot_verdict: {:hold, reason}} = state) do
    Logger.info("boot quarantine held (#{reason}); awaiting `shuttle daemon release`")
    %{state | boot_verdict: nil}
  end

  def write_daemon_heartbeat(%{daemon_heartbeat_writer: pid} = state) when is_pid(pid) do
    if Process.alive?(pid),
      do: schedule_daemon_heartbeat(state),
      else: write_daemon_heartbeat(%{state | daemon_heartbeat_writer: nil})
  end

  def write_daemon_heartbeat(state) do
    state |> record_daemon_heartbeat() |> schedule_daemon_heartbeat()
  end

  def record_daemon_heartbeat(state) do
    pid =
      DaemonHeartbeat.write_async(state.daemon_heartbeat_file,
        booted_at: state.daemon_booted_at,
        listen: Shuttle.listen(),
        host: state.own_host_id,
        node: DaemonHeartbeat.node_name(),
        held: state.boot_quarantine,
        boots: state.daemon_boots
      )

    %{state | daemon_heartbeat_writer: pid}
  end

  def schedule_daemon_heartbeat(%{daemon_heartbeat_interval_ms: interval} = state)
      when is_integer(interval) and interval > 0 do
    Process.send_after(self(), :write_daemon_heartbeat, interval)
    state
  end

  def schedule_daemon_heartbeat(state), do: state
end
