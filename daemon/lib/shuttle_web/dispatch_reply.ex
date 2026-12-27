defmodule ShuttleWeb.DispatchReply do
  @moduledoc """
  The HTTP status and JSON body for a local `Shuttle.Poller.dispatch_fiber/2`
  result. `/dispatch` and `/deliver` both launch through the Poller and answer
  with the same envelope, so a client reads one vocabulary of launch outcomes.
  """

  require Shuttle.Dispatcher

  @spec render(String.t(), term()) :: {pos_integer(), map()}
  def render(fiber_id, {:duplicate, id, disposition}),
    do:
      {200,
       %{
         dispatched: false,
         duplicate: true,
         disposition: disposition,
         fiber_id: fiber_id,
         message_id: id
       }}

  # The human's line went to another person's board; no worker was involved.
  def render(fiber_id, {:posted, person}),
    do: {200, %{dispatched: false, posted: true, fiber_id: fiber_id, to: person}}

  def render(fiber_id, {:error, {:post_failed, message}}),
    do: {502, %{dispatched: false, fiber_id: fiber_id, error: message}}

  def render(fiber_id, {:error, {:inbox_record, error}}),
    do:
      {422,
       %{dispatched: false, fiber_id: fiber_id, reason: "inbox_record", error: inspect(error)}}

  def render(fiber_id, {:held, detail}),
    do: {202, %{dispatched: false, held: true, fiber_id: fiber_id, message: detail}}

  def render(fiber_id, {:error, {:composer_held, refusal}}),
    do:
      {422,
       %{
         dispatched: false,
         reason: "composer_held",
         fiber_id: fiber_id,
         message: "Not sent: #{refusal}. Send or clear it there, then send this again."
       }}

  def render(fiber_id, {:ok, session}) do
    # A forced dispatch may have re-armed the doc (status:active). Re-read it
    # into the document cache so the board's post-dispatch refetch moves the
    # card to inFlight immediately rather than after the next poll.
    Shuttle.Poller.refresh_document(fiber_id)

    # WHICH session this dispatch started. The tmux session name is
    # `<leaf>-<uid>-shuttle` — keyed on the FIBER's uid, so it is byte-for-byte
    # identical before and after a fresh dispatch and cannot distinguish the
    # new session from the one it replaced. The runtime UUID can: it is
    # stamped synchronously at launch for a Claude worker, and the refresh
    # above just re-read it off disk. `nil` for a Pi worker (scraped
    # and backfilled seconds later) — a client then falls back to comparing
    # against the value it saw before dispatching.
    {200,
     Map.merge(
       %{
         dispatched: true,
         fiber_id: fiber_id,
         session_uuid: Shuttle.Poller.session_uuid(fiber_id)
       },
       Shuttle.WorkerBackend.wire(session)
     )}
  end

  def render(fiber_id, {:error, {:fiber_not_found, message}}),
    do: {404, %{dispatched: false, reason: "fiber_not_found", fiber_id: fiber_id, error: message}}

  def render(fiber_id, {:error, {:backend_not_ready, message}}) do
    {503,
     %{
       dispatched: false,
       waiting: true,
       retryable: true,
       fiber_id: fiber_id,
       reason: "backend_not_ready",
       message: message
     }}
  end

  def render(fiber_id, {:error, {:launch_reserved, reservation}}) do
    {409,
     %{
       dispatched: false,
       reason: "launch_reserved",
       fiber_id: fiber_id,
       reservation: reservation,
       message: Shuttle.Terminal.LaunchAttempts.message(reservation)
     }}
  end

  def render(fiber_id, {:error, :no_live_worker}),
    do:
      {422,
       %{
         dispatched: false,
         reason: "no_live_worker",
         fiber_id: fiber_id,
         message: "No live worker. Start or resume one from the composer before sending a review."
       }}

  def render(fiber_id, {:error, :already_running}), do: {409, already_running_body(fiber_id)}

  def render(fiber_id, {:error, reason}) when reason in [:closed, :not_active],
    do:
      render(
        fiber_id,
        {:error, {:not_eligible, if(reason == :closed, do: :closed, else: :disabled)}}
      )

  def render(fiber_id, {:error, :not_eligible}),
    do: {422, %{dispatched: false, reason: "not_eligible", fiber_id: fiber_id}}

  def render(fiber_id, {:error, {:not_eligible, detail}}) do
    {422,
     Map.merge(
       %{dispatched: false, reason: "not_eligible", fiber_id: fiber_id},
       ineligible_detail(detail)
     )}
  end

  # A forced start that could not arm its fiber, so no worker spawned.
  # `message` is the refusal (the Shuttle CLI's own words when it refused);
  # `host` is this daemon, where any command the message names has to run;
  # `needs` names the block field a human must supply to retry
  # (`"project_dir"`, sent back as the dispatch's `project_dir`).
  def render(fiber_id, {:error, {:arm_refused, %{message: message} = failure}}) do
    {422,
     %{
       dispatched: false,
       reason: "arm_refused",
       fiber_id: fiber_id,
       host: Shuttle.Poller.own_host_id(),
       message: message
     }
     |> put_present(:needs, Map.get(failure, :needs))}
  end

  # A dispatch preflight refused before anything spawned
  # (`Shuttle.Dispatcher.refusal?/2`): the agent's wrapper does not resolve in
  # the login bash the worker launches through, the work directory is not on
  # this host, (macOS) there is no tmux server the daemon is allowed to fork
  # under, or the session a resume targets is still open in another process.
  # None is a server fault, so 422 with the message that names the thing and
  # the fix. No worker was spawned.
  def render(fiber_id, {:error, {tag, message}}) when Shuttle.Dispatcher.refusal?(tag, message) do
    {422,
     %{
       dispatched: false,
       reason: to_string(tag),
       fiber_id: fiber_id,
       message: message
     }}
  end

  # A loaded host's Poller can take longer than the call allows to reach a
  # launch. The request stays in its queue and runs when the Poller gets there,
  # so it is accepted, not failed: sending it again would launch twice.
  def render(fiber_id, {:error, :poller_busy}) do
    {202,
     %{
       dispatched: false,
       queued: true,
       reason: "poller_busy",
       fiber_id: fiber_id,
       message:
         "Queued: the owning daemon's poller is busy and did not reach this launch within " <>
           "#{div(Shuttle.Poller.dispatch_call_timeout_ms(), 1000)}s. It launches when the " <>
           "poller gets to it; do not send it again."
     }}
  end

  def render(fiber_id, {:error, reason}),
    do: {500, %{dispatched: false, reason: inspect(reason), fiber_id: fiber_id}}

  defp already_running_body(fiber_id) do
    base = %{dispatched: false, reason: "already_running", fiber_id: fiber_id}

    case Shuttle.Poller.worker_status(fiber_id) do
      %{session: session} = worker when is_binary(session) and session != "" ->
        Map.merge(Map.merge(base, Shuttle.WorkerBackend.wire(session)), %{
          agent: Map.get(worker, :agent_id),
          started_at: maybe_unix_ms(Map.get(worker, :started_at)),
          last_activity_at: maybe_unix_ms(Map.get(worker, :last_activity_at))
        })

      _ ->
        base
    end
  end

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  defp maybe_unix_ms(%DateTime{} = dt), do: DateTime.to_unix(dt, :millisecond)
  defp maybe_unix_ms(_), do: nil

  # Turns a structured ineligibility detail into a stable `detail` code plus a
  # human `message`. The kanban renders `detail` to accurate copy and falls
  # back to `message`.
  defp ineligible_detail({:homed_elsewhere, fiber_host, own_host}) do
    %{
      detail: "homed_elsewhere",
      fiber_host: fiber_host,
      daemon_host: own_host,
      message:
        "This fiber is homed on #{describe_host(fiber_host)} and can only run there. " <>
          "The daemon that received this dispatch is #{describe_host(own_host)}."
    }
  end

  defp ineligible_detail({:project_dir_missing, dir}) do
    %{
      detail: "project_dir_missing",
      project_dir: dir,
      message:
        "The fiber's project_dir (#{describe_host(dir)}) does not exist on the owning host."
    }
  end

  defp ineligible_detail({:unreadable, path, error}) do
    %{
      detail: "unreadable",
      message:
        "#{describe_host(path)} no longer parses (#{error}); fix its frontmatter before dispatching."
    }
  end

  defp ineligible_detail(:disabled),
    do: %{detail: "disabled", message: "Draft — set status: active to allow dispatch."}

  defp ineligible_detail(:closed),
    do: %{detail: "closed", message: "Fiber is closed — reopen it before dispatching."}

  defp ineligible_detail(:no_shuttle_block),
    do: %{detail: "no_shuttle_block", message: "Fiber has no shuttle: block to dispatch."}

  defp ineligible_detail(:not_due_or_blocked),
    do: %{
      detail: "not_due_or_blocked",
      message: "Not currently dispatchable — not yet due, or held by another gate."
    }

  defp ineligible_detail(other),
    do: %{detail: to_string(other)}

  defp describe_host(value) when is_binary(value) and value != "", do: value
  defp describe_host(_), do: "(unset)"
end
