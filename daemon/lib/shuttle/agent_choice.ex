defmodule Shuttle.AgentChoice do
  @moduledoc """
  The agents a launch may run, best first.

  A block that names an agent has one candidate. One that names none
  (`shuttle.resolved.agent.chosen`) is Shuttle's to choose at each fresh launch:
  `shuttle agents choose` ranks the candidates by `Shuttle.Quota.reading/0`, and
  the dispatcher takes the first whose harness can start. A resumed conversation
  stays in the harness that holds it.

  Two things steer the ranking. A launch that takes over from an earlier worker
  prefers the other family (`--after`). A session the human talks to prefers the
  registry's talking agent (`--talk`): one they open themselves, or the
  successor of one they wrote to, by the family board's record of their lines.
  """

  require Logger

  alias Shuttle.{Agents, Continuation, Dispatcher}

  @choose_timeout_ms 5_000

  @doc "Whether the fiber leaves its agent to Shuttle."
  @spec chosen?(map()) :: boolean()
  def chosen?(fiber), do: get_in(fiber, ["shuttle", "resolved", "agent", "chosen"]) == true

  @doc """
  The candidates for launching `fiber`, whose resolved agent is `agent`, with
  the dispatcher's resume `intent` and dispatch `opts`. `:session_agent` names
  the agent of a session the human picked to resume; when it no longer
  resolves there is no candidate, since another harness cannot open the session.
  """
  @spec candidates(map(), map(), term(), keyword()) :: [map()]
  def candidates(fiber, agent, intent, opts) do
    cond do
      not chosen?(fiber) -> [agent]
      match?({:previous, _}, intent) -> session_agent(fiber, agent, opts)
      true -> choose(launch_args(fiber, opts), axes(fiber), opts[:runner]) || [agent]
    end
  end

  @doc "The candidates for a new conversation with the human that has no fiber yet."
  @spec for_capture(keyword(), module()) :: {:ok, [map()]} | {:error, term()}
  def for_capture(axes, runner) do
    case rank(["--talk"], axes, runner) do
      {:ok, agents} ->
        {:ok, agents}

      {:command_error, status, output} when is_integer(status) ->
        {:error, {:invalid_axes, output}}

      other ->
        {:error, "shuttle agents choose failed: #{inspect(other)}"}
    end
  end

  defp session_agent(fiber, agent, opts) do
    case opts[:session_agent] do
      nil ->
        [agent]

      # The fiber's axes were not set for this agent in particular, so one that
      # refuses them runs without.
      id ->
        Enum.find_value([axes(fiber), []], [], fn axes ->
          case Dispatcher.resolve_agent_axes(id, axes, opts[:runner]) do
            {:ok, resolved} -> [resolved]
            _ -> nil
          end
        end)
    end
  end

  defp axes(fiber) do
    block = fiber["shuttle"]
    [effort: block["effort"], chrome: block["chrome"], ultracode: block["ultracode"]]
  end

  defp launch_args(fiber, opts) do
    opened? = opened_by_human?(opts)
    ran = get_in(fiber, ["shuttle", "runtime", "agent"])

    if(opened? or wrote_to?(fiber), do: ["--talk"], else: []) ++
      if(is_binary(ran) and not opened?, do: ["--after", ran], else: []) ++
      if(opts[:avoid_agent], do: ["--avoid", opts[:avoid_agent]], else: [])
  end

  # The launch carries the human's own words, or is their "New session". An
  # inbox wake or a pulse carries a note of Shuttle's; when the inbox holds
  # their words, `wrote_to?/1` finds them.
  defp opened_by_human?(opts) do
    is_nil(opts[:user_message_from]) and opts[:inbox] != true and
      opts[:resume_mode] != "pulse" and
      (is_binary(opts[:user_message]) or
         (opts[:force] == true and opts[:resume_mode] == "fresh"))
  end

  defp wrote_to?(fiber) do
    case Continuation.dispatched_at(fiber) do
      nil ->
        false

      at ->
        at
        |> DateTime.to_unix(:millisecond)
        |> Shuttle.Board.all_since(Shuttle.Env.server(Shuttle.EventStream))
        |> Enum.any?(&(&1["kind"] == "human" and &1["fiber"] == fiber["uid"]))
    end
  catch
    # A stream that is down leaves the question open; the launch goes on.
    :exit, _ -> false
  end

  defp choose(args, axes, runner) do
    case rank(args, axes, runner) do
      {:ok, agents} ->
        agents

      other ->
        Logger.warning("Agent not chosen (#{inspect(other)}); running the one the fiber resolves")
        nil
    end
  end

  defp rank(args, axes, runner) do
    args =
      ["agents", "choose", "--json", "--reading", Jason.encode!(Shuttle.Quota.reading())] ++
        args ++ Dispatcher.axis_args(axes)

    with {:ok, output} <- Shuttle.CLI.run(args, runner: runner, timeout_ms: @choose_timeout_ms),
         {:ok, %{"agents" => [_ | _] = agents} = choice} <- Jason.decode(output) do
      Logger.info("Shuttle chose #{hd(agents)["id"]}: #{choice["why"]}")
      {:ok, Enum.map(agents, &Agents.from_resolved/1)}
    end
  end
end
