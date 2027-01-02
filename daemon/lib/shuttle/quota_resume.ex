defmodule Shuttle.QuotaResume do
  @moduledoc """
  Continues a worker whose turn its subscription's limit cut short, once the
  limit has reset. host.json `"resume_after_quota": false` turns it off.

  A harness that stops on a limit says so on its screen
  (`c:Shuttle.Harness.quota_stop/1`), and the screen keeps saying it after the
  reset, so the quota readings decide when: the first one taken after the turn
  ended that shows room again. Each reading looks at a stopped worker's screen
  once. A human's conversation is continued too, since its turn was cut off as
  any other's was.

  The entry forces a turn in the same conversation, however large and cold: the
  worker was stopped in the middle, and what it was doing is written nowhere
  else. Its id names the turn that was cut short, so one turn is continued once.
  """

  alias Shuttle.{Delivery, EventStream, Harness, Host, Poller, Quota, SessionBinding, Terminal}
  alias Shuttle.Threads

  require Logger

  # A sliver left would stop the worker again within a few steps.
  @room_percent 5

  @doc """
  Continue each cut-off worker among `entries` that `own_host` owns. `done`
  holds the ids of looks taken and entries stored; answers it with this pass's.
  """
  def run(entries, own_host, done, runner) do
    ended = EventStream.ended_turns()

    if ended != %{} and Host.resume_after_quota?() do
      for entry <- entries,
          worker = Poller.live_worker(entry.fiber["uid"] || Threads.address(entry.fiber)),
          is_binary(worker[:session_uuid]),
          Harness.call(worker.cli, :quota_stop, [""], :never) != :never,
          at = ended[SessionBinding.current(Poller.session_bindings(), worker.session_uuid)],
          {read_at, answer} <- [Quota.answer(Harness.normalize(worker.cli || ""))],
          read_at > at,
          id = "quota-#{worker.session_uuid}-#{at}",
          look = {id, read_at},
          id not in done and look not in done,
          Delivery.inbox_gate(entry.fiber, own_host) == :ok,
          seen = resume(entry, worker, answer, id, runner),
          into: done,
          do: if(seen == :resumed, do: id, else: look)
    else
      done
    end
  end

  # `:resumed`, `:looked`, or nil to try again on the next poll.
  defp resume(entry, worker, answer, id, runner) do
    with {:ok, screen} <- Terminal.capture(runner, worker.session),
         group when is_binary(group) <- Harness.call(worker.cli, :quota_stop, [screen], nil),
         true <- room?(answer, group),
         {:ok, _} <-
           Delivery.context(entry, text(), id, turn: "force", derived: true) do
      Logger.info("Quota: #{Threads.address(entry.fiber)} continues after its limit reset")
      :resumed
    else
      {:error, reason} ->
        Logger.warning("Quota: could not continue #{id}: #{inspect(reason)}")
        nil

      _ ->
        :looked
    end
  end

  defp room?(answer, group) do
    windows = for %{"key" => ^group, "windows" => windows} <- answer["groups"] || [], do: windows

    case List.flatten(windows) do
      [] -> false
      windows -> Enum.all?(windows, &((&1["remaining_percent"] || 100) > @room_percent))
    end
  end

  defp text do
    "The subscription's limit stopped you in the middle of a turn, and it has reset. Go on from " <>
      "where you were. Subagents and commands you had started on the same subscription may have " <>
      "stopped with you, so check them. Messages sent to you meanwhile may have gone unanswered. " <>
      "First write where you stand into Status, because the next stop comes without warning."
  end
end
