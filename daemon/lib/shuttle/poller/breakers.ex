defmodule Shuttle.Poller.Breakers do
  @moduledoc """
  Resume-loop circuit breaker, preflight cooldown, and dispatch-failure tracking
  for `Shuttle.Poller`.

  All functions are pure or read-only transforms over `Shuttle.Poller.State`,
  called synchronously inside the Poller GenServer.
  """

  require Logger

  alias Shuttle.Poller
  alias Shuttle.Poller.State

  @resume_loop_rapid_exit_threshold_ms 90_000
  @resume_loop_max_rapid_exits 5
  @resume_loop_cooldown_ms 600_000
  @preflight_cooldown_ms 300_000
  @dispatch_failure_cooldown_ms 300_000

  def note_worker_lifetime(%State{} = state, runtime_key, fiber, meta) do
    if worker_lifetime_ms(meta) >= @resume_loop_rapid_exit_threshold_ms do
      %{state | resume_loop: Map.delete(state.resume_loop, runtime_key)}
    else
      bump_resume_loop(state, runtime_key, fiber)
    end
  end

  def note_inbox_run_exit(%State{} = state, runtime_key, fiber, meta) do
    if Shuttle.Continuation.clean_handoff_since_dispatch?(fiber) and
         not messages_left_waiting?(state, meta, fiber),
       do: clear_resume_loop(state, runtime_key),
       else: note_worker_lifetime(state, runtime_key, fiber, meta)
  end

  def bump_resume_loop(%State{} = state, runtime_key, fiber) do
    now = DateTime.utc_now()

    entry =
      Map.get(state.resume_loop, runtime_key, %{
        count: 0,
        opened_at: nil,
        fiber_id: Poller.fiber_address(fiber),
        uid: Poller.metadata_uid(fiber)
      })

    count = entry.count + 1
    tripping? = count >= @resume_loop_max_rapid_exits

    if tripping? do
      Logger.warning(
        "Resume-loop breaker open for #{Poller.fiber_address(fiber)}: #{count} consecutive rapid " <>
          "worker exits (each < #{div(@resume_loop_rapid_exit_threshold_ms, 1000)}s) — pausing " <>
          "autonomous dispatch for #{div(@resume_loop_cooldown_ms, 60_000)}m (force-dispatch to override)"
      )
    end

    opened_at = if tripping?, do: now, else: entry.opened_at

    %{
      state
      | resume_loop:
          Map.put(state.resume_loop, runtime_key, %{entry | count: count, opened_at: opened_at})
    }
  end

  def resume_loop_open?(%State{} = state, runtime_key) do
    case Map.get(state.resume_loop, runtime_key) do
      %{opened_at: %DateTime{} = opened} ->
        DateTime.diff(DateTime.utc_now(), opened, :millisecond) < @resume_loop_cooldown_ms

      _ ->
        false
    end
  end

  def clear_resume_loop(%State{} = state, runtime_key) do
    %{state | resume_loop: Map.delete(state.resume_loop, runtime_key)}
  end

  def preflight_cooldown_open?(%State{} = state, runtime_key) do
    case Map.get(state.dispatch_failures, runtime_key) do
      %{reason: {tag, _detail}, attempted_at: %DateTime{} = at}
      when tag in [
             :uid_missing,
             :wrapper_unresolved,
             :work_dir_missing,
             :project_dir_missing,
             :tmux_server_unavailable,
             :transcript_held,
             :never_began
           ] ->
        DateTime.diff(DateTime.utc_now(), at, :millisecond) < @preflight_cooldown_ms

      _ ->
        false
    end
  end

  def dispatch_failure_cooldown_open?(state, runtime_key) do
    case Map.get(state.dispatch_failures, runtime_key) do
      %{reason: {:backend_not_ready, _}} ->
        false

      %{attempts: attempts, attempted_at: %DateTime{} = at} when attempts >= 2 ->
        DateTime.diff(DateTime.utc_now(), at, :millisecond) < @dispatch_failure_cooldown_ms

      _ ->
        false
    end
  end

  def record_dispatch_failure(%State{} = state, fiber, reason) do
    now = DateTime.utc_now()
    runtime_key = Poller.runtime_key_for_fiber(fiber)
    slug = Poller.fiber_address(fiber)
    uid = Poller.metadata_uid(fiber)

    previous = Map.get(state.dispatch_failures, runtime_key)

    entry =
      if previous && dispatch_failure_key(previous.reason) == dispatch_failure_key(reason) do
        %{previous | reason: reason, attempts: previous.attempts + 1, attempted_at: now}
      else
        %{
          reason: reason,
          attempts: 1,
          attempted_at: now,
          first_attempted_at: now,
          fiber_id: slug,
          uid: uid
        }
      end

    # Dependency readiness is a retryable wait, not a failed launch.
    entry =
      case reason do
        {:backend_not_ready, _} ->
          Map.merge(entry, %{attempts: 0, waiting: true, retryable: true})

        _ ->
          entry
      end

    %{state | dispatch_failures: Map.put(state.dispatch_failures, runtime_key, entry)}
  end

  # Display age changes between polls; durable reservation facts identify the hold.
  def dispatch_failure_key({:launch_reserved, info}),
    do: {:launch_reserved, Map.delete(info, "age_seconds")}

  def dispatch_failure_key(reason), do: reason

  defp messages_left_waiting?(state, meta, fiber) do
    started = Map.get(meta, :started_at)
    key = Poller.context_receiver_key(state, meta, fiber)

    with {:ok, output} <-
           Shuttle.CLI.run(["inbox", "ls", key, "--json"], stderr_to_stdout: false),
         {:ok, entries} when is_list(entries) <- Jason.decode(output) do
      Enum.any?(entries, fn entry ->
        entry["turn"] != "none" and
          (not match?(%DateTime{}, started) or
             (not_after?(entry["queued_at"], started) and
                not_after?(entry["not_before"], started)))
      end)
    else
      _ -> true
    end
  end

  defp not_after?(stamp, started) do
    case DateTime.from_iso8601(to_string(stamp)) do
      {:ok, at, _} -> DateTime.compare(at, started) != :gt
      _ -> true
    end
  end

  defp worker_lifetime_ms(meta) do
    case Map.get(meta, :started_at) do
      %DateTime{} = started -> max(0, DateTime.diff(DateTime.utc_now(), started, :millisecond))
      _ -> @resume_loop_rapid_exit_threshold_ms
    end
  end
end
