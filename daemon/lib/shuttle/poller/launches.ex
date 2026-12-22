defmodule Shuttle.Poller.Launches do
  @moduledoc """
  The launches in flight. Starting a worker can take many seconds (preflight,
  terminal, document stamps), so that work runs in a supervised task and the
  Poller stays answerable; the Poller alone reads and changes its state, before
  the task starts and again when it reports back.

  A launch takes its fiber: a request naming that fiber waits, in order, until
  the launch has ended, as it would have waited behind it in the mailbox.
  Requests whose subject cannot be told, and a poll's observed world, wait for
  every launch: the terminals they read may hold a worker nobody registered yet.
  """

  alias Shuttle.Poller
  alias Shuttle.Poller.State

  # How many launches the poll cycle runs at once. One a person asked for
  # starts whatever is under way.
  @autonomous 4

  @doc """
  Runs `launch.work` in a task and hands its answer to `launch.finish` with the
  state of that moment. `:key` is the runtime key taken, `:fiber_id` its slug,
  `:token` the identity token whose messages wait for registration, and
  `:autonomous` whether the poll cycle started it.
  """
  def start(%State{} = state, launch) do
    callers = Shuttle.Env.callers()
    work = launch.work

    task =
      Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
        Shuttle.Env.adopt_callers(callers)
        work.()
      end)

    launch = launch |> Map.delete(:work) |> Map.put(:task, task)
    %{state | launches: Map.put(state.launches, task.ref, launch)}
  end

  @doc "Whether the poll cycle has to let a launch end before it starts another."
  def full?(%State{} = state) do
    blocked?(state) or
      Enum.count(state.launches, fn {_, launch} -> launch[:autonomous] == true end) >= @autonomous
  end

  def any?(%State{launches: launches}), do: launches != %{}

  @doc "Workers on their way, which hold a slot as the running ones do."
  def workers(%State{} = state),
    do: Enum.count(state.launches, fn {_, launch} -> is_binary(launch.key) end)

  def taken?(%State{} = state, key),
    do: Enum.any?(state.launches, fn {_, launch} -> launch.key == key end)

  @doc "Ends launch `ref`: the launch, the messages that waited for it, the state."
  def pop(%State{} = state, ref) do
    {launch, launches} = Map.pop(state.launches, ref)
    {messages, waiting} = Enum.split_with(state.launch_waiting, &match?({^ref, _}, &1))

    state = %{state | launches: launches, launch_waiting: waiting}
    {launch, Enum.map(messages, &elem(&1, 1)), state}
  end

  @doc "Takes out the requests that waited, oldest first, to be asked again."
  def released(%State{} = state) do
    {messages, requests} = Enum.split_with(state.launch_waiting, &is_reference(elem(&1, 0)))
    {Enum.map(requests, &elem(&1, 1)), %{state | launch_waiting: messages}}
  end

  @doc "Holds `request` until a launch ends, when it is asked again."
  def hold(%State{} = state, request, from) do
    for = if subject(request) == :all, do: :all, else: :request
    wait(state, for, {request, from})
  end

  @doc "Holds a message for launch `ref`."
  def wait(%State{} = state, for, item),
    do: %{state | launch_waiting: state.launch_waiting ++ [{for, item}]}

  @doc "Whether `request` has to wait for a launch in flight."
  def holds?(%State{launches: launches}, _request) when launches == %{}, do: false

  def holds?(%State{} = state, request) do
    cond do
      blocked?(state) and launches?(request) -> true
      subject(request) == :none -> false
      subject(request) == :all -> true
      match?({:capture, _, _}, request) -> taken?(state, subject(request))
      true -> launching?(state, subject(request))
    end
  end

  # Something waits for every launch: none may start ahead of it, or launches
  # that overlap could keep it waiting for ever.
  defp blocked?(state), do: Enum.any?(state.launch_waiting, &match?({:all, _}, &1))

  defp launches?({:dispatch, _, _}), do: true
  defp launches?({:capture, _, _}), do: true
  defp launches?(_), do: false

  defp launching?(state, id) do
    {key, slug} = Poller.resolve_identity(state, id)

    Enum.any?(state.launches, fn {_, launch} ->
      launch.key in [key, id] or launch[:fiber_id] in [slug, id]
    end)
  end

  @doc "The launch whose identity token `message` carries, or nil."
  def awaiting(%State{launches: launches}, message)
      when launches != %{} and is_tuple(message) and tuple_size(message) >= 4 do
    if elem(message, 0) in [
         :dispatched_identity,
         :fallback_started,
         :identity_capture_failed,
         :captured_session
       ] do
      Enum.find_value(launches, fn {ref, launch} ->
        if is_reference(launch[:token]) and launch.token == elem(message, 2), do: ref
      end)
    end
  end

  def awaiting(_state, _message), do: nil

  defp subject({:dispatch, id, _}), do: id
  defp subject({:kill_session, id}), do: id
  defp subject({:admit_inbox_launch, id}), do: id

  defp subject({:lifecycle_transition, _, %{fiber_id: slug} = target, _}),
    do: target[:uid] || slug

  defp subject({:lifecycle_transition, _, id, _}) when is_binary(id), do: id

  defp subject({:capture, _, opts}) do
    case Keyword.get(opts, :message_id) do
      id when is_binary(id) -> {:capture, id}
      _ -> :none
    end
  end

  defp subject({:refresh_document, _}), do: :none
  defp subject({:refresh_created_document, _, _}), do: :none
  defp subject({:release_boot_quarantine, _}), do: :none
  defp subject(:release_boot_quarantine), do: :none
  defp subject(:cpu_memory_measurements), do: :none
  defp subject(_), do: :all

  @doc "Answers `from` once the state its answer describes is published."
  def answer_later(%State{} = state, from, reply),
    do: %{state | launch_answers: [{from, reply} | state.launch_answers]}

  def answer({:noreply, %State{launch_answers: [_ | _] = answers} = state}) do
    for {from, reply} <- Enum.reverse(answers), do: GenServer.reply(from, reply)
    {:noreply, %{state | launch_answers: []}}
  end

  def answer(result), do: result
end
