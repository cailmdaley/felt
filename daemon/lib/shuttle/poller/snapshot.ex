defmodule Shuttle.Poller.Snapshot do
  @moduledoc """
  Read-only serialization of `Shuttle.Poller` state into the wire shapes the
  `:4000` API and the kanban feed consume.

  Worker projection derives wire fields and runtime presentation from the
  poller's terminal-worker state. Other inputs come from the poller `State` (or a slice of it), and the
  functions return plain maps/lists. The wire shape is load-bearing — API and
  kanban consumers depend on it byte-for-byte — so changes here must preserve
  it exactly.

  The identity helpers it shares with the rest of the poller (`fiber_address/1`,
  `metadata_uid/1`) live in `Shuttle.Poller`; `standing_role_snapshots/3` lives
  in `Shuttle.Poller.StandingRoles`.
  """

  require Shuttle.Dispatcher

  alias Shuttle.Poller
  alias Shuttle.Poller.StandingRoles
  alias Shuttle.Poller.State

  # The `runtime` fields a session's activity gives (`activity_fields/1`).
  @activity_fields [:phase, :phase_since, :quiet_since, :unanswered_since]

  @spec build_snapshot(State.t()) :: map()
  def build_snapshot(state) do
    now = DateTime.utc_now()
    now_ms = DateTime.to_unix(now, :millisecond)

    eligible =
      Enum.map(state.running, fn {_runtime_key, meta} ->
        fiber_id = Poller.fiber_address(meta)

        meta
        |> worker_fields()
        |> Map.merge(%{
          fiber_id: fiber_id,
          uid: Poller.metadata_uid(meta),
          felt_store: Map.get(state.fiber_store_cache, fiber_id) || Map.get(meta, :felt_store),
          last_activity_at: DateTime.to_unix(meta.last_activity_at, :millisecond),
          runtime_seconds: Poller.runtime_seconds(meta.started_at, now)
        })
      end)

    dispatch_blocked =
      Enum.map(state.dispatch_failures, fn {_runtime_key, entry} ->
        %{
          # `dispatch_failures` is keyed by runtime key (uid); the entry carries
          # the slug + uid so the row exposes both, unchanged in wire shape.
          fiber_id: entry.fiber_id,
          uid: Map.get(entry, :uid),
          reason: dispatch_error(entry.reason),
          attempts: entry.attempts,
          attempted_at: DateTime.to_unix(entry.attempted_at, :millisecond),
          first_attempted_at: DateTime.to_unix(entry.first_attempted_at, :millisecond)
        }
      end)

    # Open resume-loop breakers surface as blocked rows too, so the board shows a
    # fiber paused by the breaker (and why) instead of it silently going idle.
    loop_blocked =
      state.resume_loop
      |> Map.values()
      |> Enum.filter(&match?(%DateTime{}, &1.opened_at))
      |> Enum.map(fn entry ->
        %{
          fiber_id: entry.fiber_id,
          uid: Map.get(entry, :uid),
          reason: "resume_loop (#{entry.count} rapid exits)",
          attempts: entry.count,
          attempted_at: DateTime.to_unix(entry.opened_at, :millisecond),
          first_attempted_at: DateTime.to_unix(entry.opened_at, :millisecond)
        }
      end)

    blocked = dispatch_blocked ++ loop_blocked

    # Autonomous dispatches the boot quarantine (or a contract skew) is
    # withholding — all of them, resumes included. First-class rows, not
    # `blocked`: nothing failed — the daemon is deliberately withholding
    # autonomous dispatch authority until a human releases it (quarantine) or
    # installs a matching CLI (skew). The kanban reads `boot_quarantine`/
    # `contract_skew` for its banner and these rows for the per-fiber
    # "parked" badge. Skew takes reason precedence when both are true — it's
    # the more actionable signal (quarantine self-explains via its own
    # release button; skew needs the CLI/daemon pair fixed first, and clears
    # when the next contract check matches).
    pending_reason =
      if state.contract_check.ok,
        do: "boot quarantine — awaiting release",
        else: "contract skew — #{state.contract_check.reason}"

    pending_launch =
      Enum.map(state.parked_launches, fn {_runtime_key, entry} ->
        %{
          fiber_id: entry.fiber_id,
          uid: entry.uid,
          reason: pending_reason,
          parked_at: DateTime.to_unix(entry.parked_at, :millisecond)
        }
      end)

    %{
      poll_at: now_ms,
      # Reflect the dispatch-filter identity, not just :inet.gethostname().
      # When SHUTTLE_HOST is set this matches the host operators read in logs
      # and use to author `shuttle.host:` pins on fibers.
      host: state.own_host_id,
      # What this daemon IS, not just what it is doing. It rides the snapshot
      # so a hub's `/state/composite` answers "which host is on which build"
      # from the one fetch it already makes — the question every fleet deploy
      # ends on — without a `/version` round trip per host.
      build: Shuttle.BuildStamp.stamp(),
      # The address another machine's Rex app adds for this host, carried the
      # same way so the hub's fleet view shows it per host.
      rex_endpoint: Shuttle.RexEndpoint.report(),
      # What this host last read of the subscriptions, for the hosts that
      # cannot read them (`Shuttle.Quota`).
      quota: Shuttle.Quota.own(),
      # The other people this daemon hands posts and messages to, so the
      # fleet's other hosts know to send theirs through it (`Shuttle.Crossing`).
      doorways: Shuttle.People.doorways() |> Map.keys() |> Enum.sort(),
      felt_stores: state.felt_stores,
      eligible: with_office(eligible, state),
      blocked: with_office(blocked, state),
      boot_quarantine: state.boot_quarantine,
      # The `shuttle contract` reading — always present (not just on skew)
      # so /api/v1/state and /api/v1/version show "what we expect" and "what
      # we saw" even when they match, and `error` when the latest check could
      # not run.
      contract: Map.take(state.contract_check, [:expected, :observed, :ok, :reason, :error]),
      pending_launch: with_office(pending_launch, state),
      orphans: with_office(state.orphans, state),
      standing_roles:
        state.standing_roles
        |> StandingRoles.standing_role_snapshots(now, state)
        |> with_office(state),
      pulses: Poller.pulse_rows(state),
      claimed_count: map_size(state.running),
      max_concurrent:
        if(state.max_concurrent_workers == :infinity, do: nil, else: state.max_concurrent_workers),
      # The refresh's hit/miss/eviction/entry counts plus the feed envelope's
      # freshness fields (its `entries` is the live cache size; the stats'
      # count from the last refresh is the one reported here).
      document_cache:
        state
        |> Poller.document_cache_meta()
        |> Map.delete(:entries)
        |> Map.merge(state.document_cache_stats)
        |> stringify_keys()
    }
  end

  defp with_office(rows, state) do
    Enum.map(rows, fn row ->
      fiber =
        Poller.cached_fiber(state, Map.get(row, :uid)) ||
          Poller.cached_fiber(state, row.fiber_id) || %{}
      role = get_in(fiber, ["shuttle", "role"])

      Map.merge(row, %{
        role: if(is_binary(role), do: role, else: nil),
        seat: get_in(fiber, ["shuttle", "seat"]) === true
      })
    end)
  end

  @doc "Each running worker as `/api/v1/state` details it."
  @spec running_detail(State.t()) :: [map()]
  def running_detail(state) do
    Enum.map(state.running, fn {runtime_key, meta} ->
      %{
        runtime_key: runtime_key,
        fiber_id: Poller.fiber_address(meta),
        pid: inspect(meta.pid),
        session: meta.session,
        agent_id: meta.agent_id,
        started_at: DateTime.to_unix(meta.started_at, :millisecond),
        last_activity_at: DateTime.to_unix(meta.last_activity_at, :millisecond)
      }
    end)
  end

  @doc """
  Builds the `runtime_key | uid | fiber_id => payload` index for the running
  workers, keyed under every identifier a feed entry might carry so a uid-less
  fiber still matches.
  """
  def runtime_index(running, activity) do
    Enum.reduce(running, %{}, fn {runtime_key, meta}, acc ->
      payload = runtime_payload(meta, activity)

      [runtime_key, Poller.metadata_uid(meta), Poller.fiber_address(meta)]
      |> Enum.filter(&(is_binary(&1) and &1 != ""))
      |> Enum.reduce(acc, fn key, a -> Map.put_new(a, key, payload) end)
    end)
  end

  @doc "Owner-served dispatch failures, independent of worker liveness."
  def put_dispatch_errors(entries, failures) do
    index =
      Enum.reduce(failures, %{}, fn {key, failure}, acc ->
        if Map.get(failure, :waiting, false) do
          acc
        else
          error = dispatch_error(failure.reason)

          Enum.reduce([key, failure.fiber_id, failure[:uid]], acc, fn id, result ->
            if is_binary(id),
              do: Map.put(result, id, error),
              else: result
          end)
        end
      end)

    Enum.map(entries, fn entry ->
      case index_match(entry.fiber, index) do
        nil -> entry
        error -> Map.put(entry, :dispatch_error, error)
      end
    end)
  end

  defp dispatch_error(reason), do: format_block_reason(reason)

  @doc """
  Stamps a feed entry with its `:runtime` payload if the runtime index has a
  match under the fiber's uid/slug/id; otherwise returns the entry unchanged.
  """
  def put_runtime(
        %{fiber: fiber} = entry,
        index,
        activity \\ %{},
        binding \\ Shuttle.SessionBinding.new()
      ) do
    fiber
    |> index_match(index)
    |> case do
      nil ->
        entry

      payload ->
        payload =
          if payload.surface == "cli" do
            uuid =
              Shuttle.SessionBinding.current(
                binding,
                if(Map.get(payload, :identity_pending, false),
                  do: nil,
                  else:
                    payload.session_uuid || get_in(fiber, ["shuttle", "runtime", "session_uuid"])
                )
              )

            payload = Map.put(payload, :session_uuid, uuid)

            cond do
              Map.get(payload, :identity_pending, false) ->
                Map.put(
                  payload,
                  :phase,
                  if(payload[:identity_error], do: "identity_failed", else: "identity_pending")
                )

              Map.has_key?(activity, uuid) ->
                payload
                |> Map.drop(@activity_fields)
                |> Map.merge(activity_fields(Map.fetch!(activity, uuid), uuid))

              true ->
                Map.drop(payload, @activity_fields)
            end
          else
            payload
          end

        Map.put(entry, :runtime, payload |> put_session_link(fiber) |> put_swarm(fiber))
    end
  end

  @doc """
  Builds the `fiber_id | uid => held payload` index for boot-quarantine-parked
  launches, keyed under every identifier a feed entry might carry (the same
  scheme as `runtime_index/2`) so the owning host's per-fiber feed can stamp
  `held` on a card without any board-side global-state lookup.
  """
  def parked_index(parked_launches) do
    Enum.reduce(parked_launches, %{}, fn {_runtime_key, entry}, acc ->
      payload = %{parked_at: DateTime.to_unix(entry.parked_at, :millisecond)}

      [entry.fiber_id, entry.uid]
      |> Enum.filter(&(is_binary(&1) and &1 != ""))
      |> Enum.reduce(acc, fn key, a -> Map.put_new(a, key, payload) end)
    end)
  end

  @doc """
  Stamps a feed entry with `held: true` (and its `held_since` timestamp) when the
  parked index has a match under the fiber's uid/slug/id; otherwise returns the
  entry unchanged. The card renders "held by boot quarantine" — distinct from the
  running `:runtime` overlay and from an idle-active card.
  """
  def put_held(%{fiber: fiber} = entry, index) do
    fiber
    |> index_match(index)
    |> case do
      nil -> entry
      %{parked_at: at} -> entry |> Map.put(:held, true) |> Map.put(:held_since, at)
    end
  end

  # Where a phone opens this worker: the claude.ai bridge URL of the session
  # named by the fiber's own `shuttle.runtime.session_uuid` (the transcript is
  # on this host — the owner stamps its own rows). Omitted when the session was
  # never bridged, so a viewer renders a stamp rather than a link to nowhere.
  defp put_session_link(payload, fiber) do
    uuid = payload.session_uuid || get_in(fiber, ["shuttle", "runtime", "session_uuid"])

    case uuid do
      uuid when is_binary(uuid) and uuid != "" ->
        case Shuttle.SessionLink.cached_url(uuid) do
          url when is_binary(url) -> Map.put(payload, :session_link, url)
          nil -> payload
        end

      _ ->
        payload
    end
  end

  # Compact Antigravity native /swarm summary for a live coordinator session.
  # Non-swarm sessions hit a single raw stat and return nil immediately.
  defp put_swarm(payload, fiber) do
    uuid = payload.session_uuid || get_in(fiber, ["shuttle", "runtime", "session_uuid"])

    case uuid do
      uuid when is_binary(uuid) and uuid != "" ->
        case Shuttle.Swarm.summary(uuid) do
          summary when is_map(summary) -> Map.put(payload, :swarm, summary)
          nil -> payload
        end

      _ ->
        payload
    end
  end

  # The first index hit under any identifier a feed entry's fiber might carry.
  defp index_match(fiber, index) do
    [Map.get(fiber, "uid"), Map.get(fiber, "slug"), Map.get(fiber, "id")]
    |> Enum.find_value(fn k -> is_binary(k) and k != "" and Map.get(index, k) end)
  end

  # The worker fields the `eligible` snapshot row and the feed's `runtime`
  # payload share, so the two agree on shape. The payload's presence is the
  # viewer's liveness signal and `state` qualifies it; `tmux_session` is only
  defp worker_fields(meta) do
    backend = Shuttle.WorkerBackend.wire(meta.session)
    error = Map.get(meta, :launch_error) || Map.get(meta, :start_stall)

    %{
      tmux_session: backend.tmux_session,
      surface: backend.surface,
      terminal: backend.terminal,
      rex_session: Shuttle.Terminal.RexTree.worker_session_label(meta.session),
      session_uuid: Map.get(meta, :session_uuid),
      agent: Map.get(meta, :agent_id),
      state: if(error, do: "blocked", else: Map.get(meta, :state, "running")),
      launch_error: error,
      run_id: Map.get(meta, :run_id),
      started_at: DateTime.to_unix(meta.started_at, :millisecond)
    }
    |> put_identity(meta)
  end

  defp put_identity(payload, meta) do
    pending =
      payload.surface == "cli" and Map.has_key?(meta, :session_uuid) and meta.session_uuid == nil

    payload = Map.put(payload, :identity_pending, pending)

    cond do
      pending and meta[:identity_error] ->
        payload
        |> Map.put(:identity_error, meta.identity_error)
        |> Map.put(:phase, "identity_failed")

      pending ->
        Map.put(payload, :phase, "identity_pending")

      true ->
        payload
    end
  end

  # The feed's `runtime` payload: the shared worker fields plus activity.
  #
  # Activity comes from the tracker keyed by this worker's harness UUID. A
  # worker with no tracker record yet (just dispatched, no hook event) carries
  # none, and the board reads its age from `started_at`.
  defp runtime_payload(meta, activity) do
    base = worker_fields(meta)

    activity_id = Map.get(meta, :session_uuid)

    case Map.get(activity, activity_id) do
      %{phase: _} = record -> Map.merge(base, activity_fields(record, activity_id))
      _ -> base
    end
  end

  # A working worker silent this long is quiet: the board says so.
  @quiet_after_ms 10 * 60_000

  # What the feed says of a session's activity: its phase category
  # ("attention" / "waiting" / "working"), `phase_since`, the instant it entered
  # that phase, and, for a working session with no hook event for
  # `@quiet_after_ms`, `quiet_since`, the instant of its last event. A message
  # still unanswered after a wake is `unanswered_since` it was sent. Every
  # field moves on a transition, never with each tool call, so the feeds that
  # carry them keep their validators while a worker works.
  defp activity_fields(%{phase: phase, since: since, last_event_at: at} = activity, uuid) do
    fields = %{phase: phase, phase_since: since}
    now = System.system_time(:millisecond)

    fields =
      if phase == "working" and now - at >= @quiet_after_ms,
        do: Map.put(fields, :quiet_since, at),
        else: fields

    case Shuttle.IdleWake.unanswered_since(uuid, activity, now) do
      nil -> fields
      asked -> Map.put(fields, :unanswered_since, asked)
    end
  end

  defp stringify_keys(value) when is_map(value) do
    Map.new(value, fn {key, value} -> {to_string(key), value} end)
  end

  # Stringifies dispatch-failure reasons for the snapshot. Atoms become their
  # name (':missing_session_id' is more useful in the UI than the raw atom);
  # strings pass through; everything else falls back to inspect/1.

  # A dispatch preflight refusal carries its own operator-facing message — the
  # one thing a stranger needs on the board to fix their install. Show the
  # message, not the tuple.
  defp format_block_reason({:launch_reserved, reservation}),
    do: Shuttle.Terminal.LaunchAttempts.message(reservation)

  defp format_block_reason({tag, message}) when Shuttle.Dispatcher.refusal?(tag, message),
    do: message

  defp format_block_reason({:arm_refused, %{message: message}}),
    do: "start refused: #{message}"

  defp format_block_reason(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp format_block_reason(reason) when is_binary(reason), do: reason
  defp format_block_reason(reason), do: inspect(reason)
end
