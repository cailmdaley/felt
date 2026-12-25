defmodule Shuttle.Quota do
  @moduledoc """
  What is left of each subscription, kept ready so that a launch never waits
  for it.

  The allowances belong to the account, not to a host, and some hosts cannot
  read them. Each daemon reads what it can (`shuttle quota --json`) in the
  background and serves its own reading as `quota` in its `/api/v1/state`
  snapshot; `reading/1` takes, for each provider, the newest one this daemon or
  any remote of `Shuttle.RemoteRegistry` got an answer to. A daemon whose
  remotes already hold fresh answers asks nobody, so a fleet does not multiply
  the calls.
  """

  use GenServer
  require Logger

  alias Shuttle.{RegistryCommon, RemoteRegistry}

  @boot_delay_ms 5_000
  @interval_ms 15 * 60_000
  @probe_timeout_ms 45_000
  # Older than this, a reading says nothing about now.
  @stale_s 12 * 3_600

  @providers ~w(claude antigravity copilot)
  @answered ~w(ok low exhausted)

  def start_link(opts \\ []) do
    # `name: nil` starts an unnamed instance, which tests find by scope.
    case Keyword.get(opts, :name, __MODULE__) do
      nil -> GenServer.start_link(__MODULE__, opts)
      name -> GenServer.start_link(__MODULE__, opts, name: name)
    end
  end

  @doc "This host's own last reading, as `shuttle quota --json` printed it, or nil."
  @spec own(GenServer.server()) :: map() | nil
  def own(server \\ Shuttle.Env.server(__MODULE__)) do
    RegistryCommon.read_published(__MODULE__, server, nil, fn table ->
      case :ets.lookup(table, :own) do
        [{:own, report}] -> report
        [] -> nil
      end
    end)
  end

  @doc """
  The newest answer per provider across the fleet, in the shape of
  `shuttle quota --json`; empty when nobody has one. Reads memory only.
  """
  @spec reading(GenServer.server()) :: map()
  def reading(server \\ Shuttle.Env.server(__MODULE__)) do
    server |> answers(@stale_s) |> Map.new(fn {provider, {_at, answer}} -> {provider, answer} end)
  end

  @doc "`provider`'s newest answer and when it was read (ms), or nil."
  @spec answer(String.t(), GenServer.server()) :: {integer(), map()} | nil
  def answer(provider, server \\ Shuttle.Env.server(__MODULE__)) do
    with {at, answer} <- answers(server, @stale_s)[provider],
         do: {DateTime.to_unix(at, :millisecond), answer}
  end

  # `provider => {checked_at, answer}` for the answers at most `max_age_s` old.
  defp answers(server, max_age_s) do
    now = DateTime.utc_now()

    remotes =
      for {_name, entry} <- RemoteRegistry.snapshots(Shuttle.Env.server(RemoteRegistry)),
          do: get_in(entry, [:snapshot, "quota"])

    for %{"checked_at" => stamp} = report <- [own(server) | remotes],
        is_binary(stamp),
        {:ok, at, _} <- [DateTime.from_iso8601(stamp)],
        DateTime.diff(now, at) <= max_age_s,
        provider <- @providers,
        %{"status" => status} = answer when status in @answered <- [report[provider]],
        reduce: %{} do
      acc ->
        Map.update(acc, provider, {at, answer}, fn {known, _} = held ->
          if DateTime.after?(at, known), do: {at, answer}, else: held
        end)
    end
  end

  @impl true
  def init(opts) do
    state = %{
      table: RegistryCommon.publish_table(__MODULE__, &DateTime.utc_now/0),
      runner: Keyword.get(opts, :runner, Shuttle.Runner.Default),
      interval_ms: Keyword.get(opts, :interval_ms, @interval_ms),
      task: nil
    }

    Process.send_after(self(), :read, Keyword.get(opts, :boot_delay_ms, @boot_delay_ms))
    {:ok, state}
  end

  @impl true
  def handle_info(:read, %{task: nil} = state) do
    Process.send_after(self(), :read, state.interval_ms)
    # Short of the interval, so that this daemon's own last reading is not fresh.
    fresh = answers(self(), div(state.interval_ms, 1_000) - 60)

    if Enum.all?(~w(claude antigravity), &is_map_key(fresh, &1)) do
      {:noreply, state}
    else
      callers = Shuttle.Env.callers()

      task =
        Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
          Shuttle.Env.adopt_callers(callers)
          probe(state.runner)
        end)

      {:noreply, %{state | task: task.ref}}
    end
  end

  def handle_info(:read, state) do
    Process.send_after(self(), :read, state.interval_ms)
    {:noreply, state}
  end

  def handle_info({ref, result}, %{task: ref} = state) do
    Process.demonitor(ref, [:flush])

    case result do
      {:ok, report} -> :ets.insert(state.table, {:own, report})
      {:error, reason} -> Logger.info("Quota: no reading (#{reason}); the last one stands")
    end

    {:noreply, %{state | task: nil}}
  end

  def handle_info({:DOWN, ref, :process, _pid, _reason}, %{task: ref} = state),
    do: {:noreply, %{state | task: nil}}

  def handle_info(_message, state), do: {:noreply, state}

  defp probe(runner) do
    case Shuttle.CLI.run(["quota", "--json"],
           runner: runner,
           timeout_ms: @probe_timeout_ms,
           stderr_to_stdout: false
         ) do
      {:ok, output} ->
        case Jason.decode(output) do
          {:ok, %{"checked_at" => _} = report} -> {:ok, report}
          _ -> {:error, "unreadable report"}
        end

      {:command_error, status, _output} ->
        {:error, "shuttle quota exited #{inspect(status)}"}

      {:error, reason} ->
        {:error, inspect(reason)}
    end
  end
end
