defmodule Shuttle.Poller.Publisher do
  @moduledoc """
  ETS state publication, debounced projection updates, reader-projection
  assembly, and lock-free client lookups for `Shuttle.Poller`.
  """

  require Logger

  alias Shuttle.Poller
  alias Shuttle.Poller.{Snapshot, State}

  @published_state_key :shuttle_poller_published_state

  def initialize_publication(%State{} = state) do
    table = :ets.new(:shuttle_poller_publication, [:set, :protected, read_concurrency: true])
    requests = :atomics.new(1, signed: false)
    cold_feed_logged = :atomics.new(1, signed: false)
    :ets.insert(table, [{:state_request_count, requests}, {:cold_feed_logged, cold_feed_logged}])
    incarnation = Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)
    :persistent_term.put({@published_state_key, state.self_ref}, table)
    :persistent_term.put({@published_state_key, self()}, table)

    state =
      %{state | published_table: table, published_incarnation: incarnation}
      |> sync_document_refs()
      |> publish_projection()

    %{state | published_signature: publication_signature(state)}
  end

  def published_lookup(server, key, default) do
    ref = server_ref(server)

    try do
      table = :persistent_term.get({@published_state_key, ref})

      case :ets.lookup(table, key) do
        [{^key, value}] -> value
        _ -> default
      end
    rescue
      ArgumentError -> default
    catch
      :error, :badarg -> default
    end
  end

  def published_state(server), do: published_lookup(server, :state_map, %{})

  def published_state_response(server \\ Shuttle.Env.server(Poller), if_none_match \\ nil) do
    case published_lookup(server, :state_response, nil) do
      nil ->
        {:error, :unavailable}

      response ->
        age_ms = max(System.monotonic_time(:millisecond) - response.published_at_ms, 0)

        if validator_matches?(if_none_match, response.etag) do
          {:not_modified, Map.put(response, :age_ms, age_ms)}
        else
          {:ok, Map.put(response, :age_ms, age_ms)}
        end
    end
  end

  def published_state_metrics(server \\ Shuttle.Env.server(Poller)) do
    metrics =
      published_lookup(server, :metrics, %{
        publish_count: 0,
        encode_us: 0,
        total_publish_us: 0,
        last_encode_us: 0,
        generation: 0,
        incarnation: nil,
        age_ms: nil
      })

    requests = published_lookup(server, :state_request_count, nil)
    request_count = if requests, do: :atomics.get(requests, 1), else: 0

    metrics
    |> Map.put(:state_request_count, request_count)
    |> maybe_put_publication_age()
  end

  def record_state_request(server \\ Shuttle.Env.server(Poller)) do
    case published_lookup(server, :state_request_count, nil) do
      nil -> :ok
      requests -> :atomics.add(requests, 1, 1)
    end

    :ok
  end

  @doc """
  A term that moves whenever the rows `Poller.cached_fiber_documents/1` starts
  from do, so a reader can tell that nothing changed without copying them. Read
  it before the rows: it is published after them. Nil without a Poller.
  """
  def feed_version(server \\ Shuttle.Env.server(Poller)),
    do: published_lookup(server, :feed_version, nil)

  @doc "The document cache's metadata alone, as it rides every owner feed answer."
  def feed_cache(server \\ Shuttle.Env.server(Poller)),
    do: published_lookup(server, :feed_cache, nil)

  def published_worker_view(_server, nil), do: nil

  def published_worker_view(server, fiber_id),
    do: published_lookup(server, {:worker_view, fiber_id}, nil)

  def log_cold_feed_once(server, %{state: "cold"}) do
    case published_lookup(server, :cold_feed_logged, nil) do
      nil ->
        :ok

      logged ->
        if :atomics.compare_exchange(logged, 1, 0, 1) == :ok do
          Logger.info("owner feed served from COLD document cache (poll not yet warmed)")
        end
    end
  end

  def log_cold_feed_once(_server, _cache), do: :ok

  def publish_after_transition({:noreply, state}, message),
    do: {:noreply, schedule_or_publish(state, message)}

  def publish_after_transition({:reply, reply, state}, message),
    do: {:reply, reply, schedule_or_publish(state, message)}

  def publish_after_transition({:stop, reason, state}, _message),
    do: {:stop, reason, state}

  def publish_after_transition({:stop, reason, reply, state}, _message),
    do: {:stop, reason, reply, state}

  def schedule_or_publish(%State{published_table: nil} = state, _message), do: state

  def schedule_or_publish(%State{} = state, message) do
    state = sync_document_refs(state)
    signature = publication_signature(state)
    state = publish_changed_reader_projections(state)

    if signature === state.published_signature do
      state
    else
      if immediate_publication?(message) do
        if state.published_timer_ref, do: Process.cancel_timer(state.published_timer_ref)
        publish_projection(%{state | published_timer_ref: nil})
      else
        if is_nil(state.published_timer_ref) do
          ref = Process.send_after(self(), :publish_state, state.publish_debounce_ms)
          %{state | published_timer_ref: ref}
        else
          state
        end
      end
    end
  end

  @doc false
  def sync_document_refs(%State{} = state) do
    state
    |> sync_ref(:document_cache, :document_cache_ref, :published_last_doc_cache)
    |> sync_ref(:document_fiber_index, :document_index_ref, :published_last_doc_index)
  end

  defp sync_ref(state, field, ref_field, pdict_key) do
    value = Map.fetch!(state, field)
    ref = Map.fetch!(state, ref_field)

    case Process.get({__MODULE__, pdict_key}) do
      {^value, ^ref} when is_reference(ref) ->
        state

      {^value, tracked_ref} when is_reference(tracked_ref) ->
        Map.put(state, ref_field, tracked_ref)

      previous ->
        next_ref =
          case {ref, previous} do
            {r, {_prev, r}} when is_reference(r) -> make_ref()
            {r, _} when is_reference(r) -> r
            _ -> make_ref()
          end

        Process.put({__MODULE__, pdict_key}, {value, next_ref})
        Map.put(state, ref_field, next_ref)
    end
  end

  def publication_signature(state) do
    Map.take(state, [
      :running,
      :standing_roles,
      :scheduled_messages,
      :pulses,
      :pulse_jobs,
      :orphans,
      :fiber_store_cache,
      :document_cache_ref,
      :notes_only_rows,
      :document_index_ref,
      :document_cache_stats,
      :document_cache_ready,
      :document_cache_partial,
      :document_cache_refreshed_at,
      :document_cache_last_refresh_ms,
      :task_reads,
      :dispatch_failures,
      :worker_observation_seq,
      :resume_loop,
      :boot_quarantine,
      :contract_check,
      :parked_launches,
      :own_host_id,
      :felt_stores,
      :max_concurrent_workers,
      :reconciliation_hold,
      :poll_check_in_progress,
      :poll_stalls,
      :last_poll_stalled_at,
      :stall_timeout_ms,
      :full_scan_budget_ms,
      :discovery
    ])
    |> Map.put(:rex_endpoint, Shuttle.RexEndpoint.report())
  end

  def publish_projection(%State{} = state) do
    state = sync_document_refs(state)
    table = state.published_table
    generation = state.published_generation + 1
    started = System.monotonic_time(:microsecond)
    snapshot = add_poll_health(Snapshot.build_snapshot(state), state)
    state_map = Map.put(snapshot, :running_detail, Snapshot.running_detail(state))
    encode_started = System.monotonic_time(:microsecond)
    state_body = Jason.encode!(state_map)
    encoded_us = System.monotonic_time(:microsecond) - encode_started
    state = publish_changed_reader_projections(state)
    published_at_ms = System.monotonic_time(:millisecond)
    etag = ~s(W/"#{state.published_incarnation}-#{generation}")
    publish_us = System.monotonic_time(:microsecond) - started

    metrics = %{
      incarnation: state.published_incarnation,
      generation: generation,
      publish_count: state.published_count + 1,
      encode_us: state.published_encode_us + encoded_us,
      last_encode_us: encoded_us,
      publish_us: publish_us,
      total_publish_us: state.published_publish_us + publish_us,
      published_at_monotonic_ms: published_at_ms
    }

    response = %{
      body: state_body,
      etag: etag,
      generation: generation,
      published_at_ms: published_at_ms
    }

    :ets.insert(table, [
      {:snapshot, snapshot},
      {:state_map, state_map},
      {:state_body, state_body},
      {:state_response, response},
      {:metrics, metrics}
    ])

    %{
      state
      | published_generation: generation,
        published_count: metrics.publish_count,
        published_encode_us: metrics.encode_us,
        published_publish_us: metrics.total_publish_us,
        published_signature: publication_signature(state)
    }
  end

  def offer_local_feed(%State{document_cache_ready: true} = state) do
    {base, state} = Poller.owner_feed_base(state)
    write_local_feed(state, base)
  end

  def offer_local_feed(state), do: state

  def add_poll_health(snapshot, %State{} = state) do
    snapshot
    |> Map.put(:incarnation, state.daemon_incarnation)
    |> Map.put(:poll_health, %{
      state:
        if(state.reconciliation_hold,
          do: "reconciliation_required",
          else: if(state.poll_check_in_progress, do: "reading", else: "idle")
        ),
      reconciliation_hold: state.reconciliation_hold,
      boot_hold: state.boot_hold,
      stall_timeout_ms: state.stall_timeout_ms,
      full_scan_budget_ms: state.full_scan_budget_ms,
      discovery: discovery_snapshot(state),
      incremental_discovery: %{
        interval_ms: state.change_interval_ms,
        stores: state.change_health
      },
      stalls: state.poll_stalls,
      last_stalled_at: iso8601_or_nil(state.last_poll_stalled_at)
    })
  end

  # The state body is debounced and the reader projections are not, so by the
  # time a change's body is published its projections usually already are. Each
  # projection group updates only when its own signature moves, so a quiet poll
  # tick that only advances cache timestamps skips rebuilding feed inputs,
  # worker views, and fiber views.
  defp publish_changed_reader_projections(state) do
    cache_sig = cache_meta_signature(state)
    feed_sig = feed_signature(state)
    worker_sig = worker_signature(state)
    fiber_sig = state.document_index_ref
    signature = {cache_sig, feed_sig, worker_sig, fiber_sig}

    if signature === state.published_reader_signature do
      state
    else
      {prev_cache, prev_feed, prev_worker, prev_fiber} =
        case state.published_reader_signature do
          {_, _, _, _} = prev -> prev
          _ -> {nil, nil, nil, nil}
        end

      state = if cache_sig !== prev_cache, do: publish_cache_meta(state), else: state

      state =
        if feed_sig !== prev_feed do
          state = publish_feed_projections(state)
          :ets.insert(state.published_table, {:feed_version, make_ref()})
          state
        else
          state
        end

      if worker_sig !== prev_worker, do: publish_worker_views(state)
      if fiber_sig !== prev_fiber, do: publish_fiber_views(state)

      %{state | published_reader_signature: signature}
    end
  end

  defp publish_cache_meta(state) do
    table = state.published_table
    cache_meta = Poller.document_cache_meta(state)
    previous_ready = table_lookup(table, :feed_ready, nil)

    if state.document_cache_ready or previous_ready == true do
      case table_lookup(table, :cold_feed_logged, nil) do
        nil -> :ok
        logged -> :atomics.put(logged, 1, 0)
      end
    end

    :ets.insert(table, [
      {:feed_cache, cache_meta},
      {:feed_ready, state.document_cache_ready}
    ])

    state
  end

  defp publish_feed_projections(state) do
    table = state.published_table

    {base_entries, state} =
      if state.document_cache_ready, do: Poller.owner_feed_base(state), else: {[], state}

    state = write_local_feed(state, base_entries)
    cache_meta = Poller.document_cache_meta(state)

    feed_inputs = %{
      entries: base_entries,
      notes_only_rows: state.notes_only_rows,
      last_known: state.local_feed,
      cache: cache_meta,
      felt_stores: state.felt_stores,
      running: state.running,
      dispatch_failures: state.dispatch_failures,
      pending_results: state.pending_results,
      scheduled_messages: state.scheduled_messages,
      pulses: Poller.pulse_rows(state),
      unreadable: Poller.unreadable_entries(state)
    }

    :ets.insert(table, [
      {:feed_inputs, feed_inputs},
      {:thread_inputs, published_thread_inputs(state)},
      {:fiber_stores, published_fiber_stores(state)},
      {:parked_index, Snapshot.parked_index(state.parked_launches)}
    ])

    state
  end

  defp publish_worker_views(state) do
    table = state.published_table
    binding = Poller.session_bindings()

    worker_entries =
      Enum.map(state.running, fn {runtime_key, worker} ->
        uid = Poller.metadata_uid(worker)
        fiber_id = Poller.fiber_address(worker)

        fiber_document =
          Poller.cached_fiber(state, uid) || Poller.cached_fiber(state, fiber_id) || %{}

        fiber = Map.take(fiber_document, ["shuttle"])
        uuid = Poller.worker_session_uuid(worker, fiber_document)
        current_uuid = if is_binary(uuid), do: Shuttle.SessionBinding.current(binding, uuid)
        tasks = get_in(state.task_reads, [current_uuid, :tasks]) || []

        receiver =
          case {worker[:context_epoch], worker[:context_address]} do
            {epoch, address} when is_integer(epoch) and is_binary(address) ->
              {:ok, address, epoch}

            _ ->
              {:error, :authority_unknown}
          end

        projection = %{worker: worker, fiber: fiber, receiver: receiver, tasks: tasks}
        canonical_aliases = [fiber_id, uid, fiber_document["id"]]
        fallback_aliases = [fiber_document["slug"]]
        {runtime_key, projection, canonical_aliases, fallback_aliases}
      end)

    worker_views =
      Map.new(worker_entries, fn {runtime_key, projection, _, _} -> {runtime_key, projection} end)

    worker_views =
      Enum.reduce(worker_entries, worker_views, fn {_key, projection, canonical_aliases, _},
                                                   views ->
        Enum.reduce(canonical_aliases, views, fn alias_id, aliases ->
          if is_binary(alias_id) and alias_id != "" do
            Map.put_new(aliases, alias_id, projection)
          else
            aliases
          end
        end)
      end)

    worker_views =
      Enum.reduce(worker_entries, worker_views, fn {_key, projection, _, fallback_aliases},
                                                   views ->
        Enum.reduce(fallback_aliases, views, fn alias_id, aliases ->
          if is_binary(alias_id) and alias_id != "" do
            Map.put_new(aliases, alias_id, projection)
          else
            aliases
          end
        end)
      end)

    old_worker_keys = table_lookup(table, :worker_view_keys, MapSet.new())
    new_worker_keys = MapSet.new(Map.keys(worker_views))

    worker_view_objects =
      Enum.map(worker_views, fn {id, projection} -> {{:worker_view, id}, projection} end)

    :ets.insert(table, [{:worker_view_keys, new_worker_keys} | worker_view_objects])

    Enum.each(old_worker_keys, fn id ->
      if not MapSet.member?(new_worker_keys, id), do: :ets.delete(table, {:worker_view, id})
    end)

    :ok
  end

  defp publish_fiber_views(state) do
    table = state.published_table
    old_fiber_keys = table_lookup(table, :fiber_view_keys, MapSet.new())

    fiber_view_objects =
      Enum.map(state.document_fiber_index, fn {fiber_id, fiber} ->
        {{:fiber_view, fiber_id}, Map.take(fiber, ["shuttle"])}
      end)

    new_fiber_keys = MapSet.new(Map.keys(state.document_fiber_index))
    :ets.insert(table, [{:fiber_view_keys, new_fiber_keys} | fiber_view_objects])

    Enum.each(old_fiber_keys, fn fiber_id ->
      if not MapSet.member?(new_fiber_keys, fiber_id),
        do: :ets.delete(table, {:fiber_view, fiber_id})
    end)

    :ok
  end

  defp table_lookup(table, key, default) do
    case :ets.lookup(table, key) do
      [{^key, value}] -> value
      _ -> default
    end
  end

  defp write_local_feed(%State{document_cache_refreshed_at: nil} = state, _base), do: state

  defp write_local_feed(%State{own_host_id: host} = state, base) do
    Shuttle.Poller.LocalFeed.submit(host, base)
    %{state | local_feed: []}
  end

  defp published_fiber_stores(state) do
    for {_key, %{entry: %{fiber: %{"uid" => uid}, felt_store: store}}} <- state.document_cache,
        is_binary(uid),
        into: %{},
        do: {uid, store}
  end

  defp published_thread_inputs(%State{document_cache_ready: false}), do: {:error, :cold}

  defp published_thread_inputs(state) do
    entries =
      Enum.map(state.document_cache, fn {_key, cached} ->
        Poller.pending_entry(cached.entry, state.pending_results)
      end)
      |> Shuttle.Pulse.stamp(Poller.pulse_rows(state))
      |> Poller.stamp_runtime(state.running)
      |> Snapshot.put_dispatch_errors(state.dispatch_failures)

    %{
      entries: entries,
      local_live: MapSet.new(Map.keys(state.running)),
      own_host_id: state.own_host_id
    }
  end

  # What decides the feed's rows. A poll that found nothing new moves only the
  # cache's own times, which are not among them.
  defp feed_signature(state) do
    state
    |> Map.take([
      :running,
      :document_cache_ref,
      :notes_only_rows,
      :document_cache_ready,
      :document_cache_partial,
      :dispatch_failures,
      :pending_results,
      :scheduled_messages,
      :pulses,
      :pulse_jobs,
      :parked_launches,
      :felt_stores,
      :own_host_id
    ])
    |> Map.put(:remembered?, is_nil(state.document_cache_refreshed_at))
    |> Map.put(:unreadable, Poller.unreadable_entries(state))
  end

  defp cache_meta_signature(state) do
    {
      state.document_cache_ready,
      state.document_cache_partial,
      state.document_cache_refreshed_at,
      state.document_cache_last_refresh_ms,
      map_size(state.document_cache)
    }
  end

  defp worker_signature(state) do
    {state.running, state.document_index_ref, state.task_reads}
  end

  defp immediate_publication?(message) do
    case message do
      {:refresh_document, _} -> true
      {:refresh_created_document, _, _} -> true
      {:lifecycle_transition, _, _, _} -> true
      {:dispatch, _, _} -> true
      {:admit_inbox_launch, _} -> true
      {:claim_session, _, _, _} -> true
      {:migrate, _, _, _} -> true
      {:kill_session, _} -> true
      {:kill_terminal, _} -> true
      {:capture, _, _} -> true
      :release_boot_quarantine -> true
      {:release_boot_quarantine, _} -> true
      {:operation_settled, _, _, _} -> true
      {:captured_session, _, _, _, _} -> true
      {:fallback_started, _, _, _} -> true
      {:identity_capture_failed, _, _, _} -> true
      {:retry_identity, _, _} -> true
      {:retry_prepared_dispatch, _, _} -> true
      _ -> false
    end
  end

  defp server_ref(server) when is_pid(server), do: server
  defp server_ref(server) when is_atom(server), do: Process.whereis(server) || server
  defp server_ref(server), do: GenServer.whereis(server) || server

  defp validator_matches?(validators, etag) do
    validators
    |> List.wrap()
    |> Enum.flat_map(&String.split(&1, ","))
    |> Enum.any?(fn validator ->
      validator = String.trim(validator)
      validator == "*" or weak_etag(validator) == weak_etag(etag)
    end)
  end

  defp weak_etag("W/" <> etag), do: etag
  defp weak_etag(etag), do: etag

  defp maybe_put_publication_age(%{published_at_monotonic_ms: at} = metrics)
       when is_integer(at) do
    Map.put(metrics, :age_ms, max(System.monotonic_time(:millisecond) - at, 0))
  end

  defp maybe_put_publication_age(metrics), do: metrics

  defp discovery_snapshot(state) do
    Map.new(state.felt_stores, fn store ->
      info = Map.get(state.discovery, store, %{})

      {store,
       %{
         mode: Map.get(info, :mode, :full),
         last_full_duration_ms: Map.get(info, :last_full_duration_ms),
         last_full_completed_at: epoch_iso(Map.get(info, :last_full_completed_at)),
         next_full_due_at: epoch_iso(Map.get(info, :next_full_due_at)),
         hot_set_size: Map.get(info, :hot_size, 0)
       }}
    end)
  end

  defp epoch_iso(ms) when is_integer(ms),
    do: ms |> DateTime.from_unix!(:millisecond) |> DateTime.to_iso8601()

  defp epoch_iso(_), do: nil

  defp iso8601_or_nil(%DateTime{} = dt), do: DateTime.to_iso8601(dt)
  defp iso8601_or_nil(_), do: nil
end
