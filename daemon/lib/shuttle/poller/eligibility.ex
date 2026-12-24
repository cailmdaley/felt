defmodule Shuttle.Poller.Eligibility do
  @moduledoc """
  Pure dispatch eligibility predicates, boot-quarantine launch parking, host
  ownership checks, candidate sorting, and `project_dir` validation for
  `Shuttle.Poller`.
  """

  alias Shuttle.{Dispatcher, Poller}
  alias Shuttle.Poller.{Breakers, Discovery, StandingRoles, State}

  require Dispatcher

  def filter_eligible(candidates, state) do
    Enum.filter(candidates, &eligible?(&1, state))
  end

  def park_autonomous_launches(dispatchable, %State{} = state) do
    now = DateTime.utc_now()

    {resume, fresh} =
      Enum.split_with(dispatchable, fn fiber ->
        key = Poller.runtime_key_for_fiber(fiber)

        (MapSet.member?(state.was_running, key) and not Shuttle.Pulse.tempered_session?(fiber)) or
          (state.contract_check.ok and
             (restores?(fiber, state) or
                StandingRoles.standing_role_due?(fiber) or
                Shuttle.Pulse.due?(state.pulses[key], now)))
      end)

    inbox =
      for {key, %{inbox: true} = entry} <- state.parked_launches,
          not Map.has_key?(state.running, key),
          into: %{},
          do: {key, entry}

    parked =
      Map.new(fresh, fn fiber ->
        key = Poller.runtime_key_for_fiber(fiber)

        {key,
         Map.get(state.parked_launches, key) ||
           %{fiber_id: Poller.fiber_address(fiber), uid: Poller.metadata_uid(fiber), parked_at: now}}
      end)

    {resume, %{state | parked_launches: Map.merge(inbox, parked)}}
  end

  def standing?(fiber), do: Poller.fiber_kind(fiber) == "standing"

  @doc "Whether an autonomous launch reopens the fiber's interrupted conversation."
  def restores?(fiber, state) do
    if standing?(fiber),
      do: StandingRoles.reopens?(state, fiber),
      else: Shuttle.Continuation.restoration?(fiber)
  end

  # Pure over frontmatter and runtime maps (no filesystem stat, avoiding TCC
  # prompts on macOS file-provider directories for parked/closed fibers), but
  # for the transcript of a standing run that ended without a handoff.
  def eligible?(fiber, state) do
    shuttle = Map.get(fiber, "shuttle")
    status = Map.get(fiber, "status", "")
    fiber_id = Map.get(fiber, "id", "")
    runtime_key = Poller.runtime_key_for_fiber(fiber)

    cond do
      not host_owned?(shuttle, state.own_host_id) ->
        false

      Discovery.unreadable?(fiber) ->
        false

      status != "active" ->
        false

      Poller.tracked?(state, fiber_id, runtime_key) ->
        false

      Shuttle.Pulse.dormant_wait?(fiber, state.pulses[runtime_key], DateTime.utc_now()) ->
        false

      Breakers.resume_loop_open?(state, runtime_key) ->
        false

      Breakers.preflight_cooldown_open?(state, runtime_key) or
          Breakers.dispatch_failure_cooldown_open?(state, runtime_key) ->
        false

      Poller.block_kind(shuttle) == "standing" ->
        StandingRoles.standing_role_due?(fiber) or StandingRoles.reopens?(state, fiber)

      true ->
        true
    end
  end

  # The store's permission comes last: in a signed store it runs Git, and the
  # rest reads frontmatter and runtime maps.
  def dispatch_eligible?(fiber, state, opts) do
    cond do
      Keyword.get(opts, :force, false) ->
        force_dispatch_eligible?(fiber, state) and
          Shuttle.FeltStores.check_starts_work(fiber) == :ok

      # `inbox_gate/2` ends with the store's permission.
      Keyword.get(opts, :inbox, false) ->
        not Discovery.unreadable?(fiber) and
          Shuttle.Delivery.inbox_gate(fiber, state.own_host_id) == :ok

      true ->
        eligible?(fiber, state) and Shuttle.FeltStores.check_starts_work(fiber) == :ok
    end
  end

  def force_dispatch_eligible?(fiber, state) do
    host_owned?(Map.get(fiber, "shuttle"), state.own_host_id) and not Discovery.unreadable?(fiber)
  end

  def dispatch_ineligible_reason(fiber, state, opts) do
    if Keyword.get(opts, :inbox, false) and not Keyword.get(opts, :force, false) do
      if Discovery.unreadable?(fiber) do
        {:not_eligible, {:unreadable, Map.get(fiber, "path"), fiber["unreadable"]}}
      else
        # The gate can open between the refusal and this second look.
        case Shuttle.Delivery.inbox_gate(fiber, state.own_host_id) do
          {:error, reason} -> reason
          :ok -> {:not_eligible, :not_due_or_blocked}
        end
      end
    else
      forced_or_plain_ineligible_reason(fiber, state, opts)
    end
  end

  def host_owned?(shuttle, own_host_id) when is_map(shuttle) do
    case Map.get(shuttle, "host") do
      host when is_binary(host) and host != "" -> host == own_host_id
      _ -> false
    end
  end

  def host_owned?(_, _), do: false

  def declared_project_dir(shuttle) when is_map(shuttle) do
    case Map.get(shuttle, "project_dir") do
      dir when is_binary(dir) and dir != "" -> Shuttle.Env.expand(dir)
      _ -> nil
    end
  end

  def declared_project_dir(_), do: nil

  def project_dir_for_dispatch(fiber) do
    declared = declared_project_dir(Map.get(fiber, "shuttle"))

    cond do
      is_nil(declared) -> {:ok, nil}
      Shuttle.FS.dir?(declared) -> {:ok, declared}
      true -> {:error, {:project_dir_missing, declared}}
    end
  end

  def agent_id_from_fiber(fiber) when is_map(fiber) do
    get_in(fiber, ["shuttle", "resolved", "agent", "id"]) ||
      get_in(fiber, ["shuttle", "agent"]) || "unknown"
  end

  def sort_candidates(candidates) do
    Enum.sort_by(candidates, fn fiber ->
      {created_at_key(Map.get(fiber, "created_at")), Map.get(fiber, "id", "")}
    end)
  end

  def iso_to_unix_ms(iso) when is_binary(iso) and iso != "" do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _offset} -> DateTime.to_unix(dt, :millisecond)
      _ -> nil
    end
  end

  def iso_to_unix_ms(_), do: nil

  defp forced_or_plain_ineligible_reason(fiber, state, opts) do
    shuttle = Map.get(fiber, "shuttle")
    status = Map.get(fiber, "status", "")
    forced? = Keyword.get(opts, :force, false)

    remembered = if forced?, do: nil, else: remembered_preflight_refusal(state, fiber)

    cond do
      Discovery.unreadable?(fiber) and
          (not is_map(shuttle) or host_owned?(shuttle, state.own_host_id)) ->
        {:not_eligible, {:unreadable, Map.get(fiber, "path"), fiber["unreadable"]}}

      not is_map(shuttle) ->
        {:not_eligible, :no_shuttle_block}

      not host_owned?(shuttle, state.own_host_id) ->
        {:not_eligible, {:homed_elsewhere, Map.get(shuttle, "host"), state.own_host_id}}

      (starts_work = Shuttle.FeltStores.check_starts_work(fiber)) != :ok ->
        {:error, refusal} = starts_work
        refusal

      not forced? and status == "closed" ->
        {:not_eligible, :closed}

      not forced? and status != "active" ->
        {:not_eligible, :disabled}

      remembered != nil ->
        remembered

      true ->
        {:not_eligible, :not_due_or_blocked}
    end
  end

  defp remembered_preflight_refusal(%State{} = state, fiber) do
    runtime_key = Poller.runtime_key_for_fiber(fiber)

    if Breakers.preflight_cooldown_open?(state, runtime_key) do
      case Map.get(state.dispatch_failures, runtime_key) do
        %{reason: {tag, message}} when Dispatcher.refusal?(tag, message) ->
          {tag, message}

        %{reason: {:project_dir_missing, _dir} = reason} ->
          {:not_eligible, reason}

        _ ->
          nil
      end
    end
  end

  defp created_at_key(value) do
    case iso_to_unix_ms(value) do
      ms when is_integer(ms) -> {1, ms}
      _ -> {0, 0}
    end
  end
end
