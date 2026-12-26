defmodule Shuttle.Voice do
  @moduledoc """
  Owns the live voice switch, spoken-time route journal and recorder reconciliation.

  A meeting is Listen pinned to one card with system audio transcribed too. It
  ends when Listen stops, when Listen follows again, after twenty minutes in
  which no track was heard, or when the card's fiber closes, which releases any
  pin.
  """
  use GenServer
  require Logger
  alias Shuttle.{Recorder, Voice.Config}

  @monitor_ms 250

  def start_link(opts \\ []),
    do: GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))

  @doc """
  The full state with the live recording's drafts. Readers never wait on
  Voice: it publishes its state to a table after every message it handles, and
  the drafts are read here, in the caller, so a relay slow to answer slows this
  read alone.
  """
  def show(opts \\ []), do: opts |> server() |> published_view() |> live()

  @doc "The switch, state and target alone, cheap enough to read on every Rex poll."
  def snapshot(opts \\ []), do: put_mode(published_view(server(opts)).snapshot)

  @doc "Delivers `{:voice_target, target}` to the calling process on every new route."
  def subscribe, do: Registry.register(__MODULE__.Streams, :target, nil)
  def cold?(target), do: Shuttle.Voice.Target.cold?(target)
  def closed?(target), do: Shuttle.Voice.Target.closed?(target)

  def update(params, opts \\ []) do
    with {:ok, view} <- GenServer.call(server(opts), {:update, params}, 30_000),
         do: {:ok, live(view)}
  end

  @doc "Off or starting unmuted keeps Listen unmuted; otherwise toggles the mic mute."
  def toggle(opts \\ []), do: update(GenServer.call(server(opts), :toggle), opts)

  @doc """
  Drops the live recording's words said but not yet sent, returning the state
  with `discarded`, the number of words dropped.
  """
  def discard(opts \\ []) do
    server = server(opts)
    view = published_view(server)

    words =
      case view.launch do
        nil -> {:ok, 0}
        launch -> view.discard.(launch)
      end

    case words do
      {:ok, words} ->
        GenServer.cast(server, {:discarded, view.launch})
        view = put_in(published_view(server).snapshot.pending, nil)
        {:ok, view |> live() |> Map.put(:discarded, words)}

      {:error, reason} ->
        {:error, inspect(reason)}
    end
  end

  @doc """
  Asks the live recording to transcribe the speech it holds from while the mic
  was muted. The words never go to a worker: they enter today's transcript
  marked `recovered: true`.
  """
  def recover(opts \\ []) do
    with :ok <- GenServer.call(server(opts), :recover), do: {:ok, show(opts)}
  end

  @doc "Route to `params` while Follow me is on; otherwise a no-op."
  def target(params, opts \\ []) do
    with {:ok, view} <- GenServer.call(server(opts), {:target, params, DateTime.utc_now()}),
         do: {:ok, live(view)}
  end

  @doc "Rex focus's warning, seen by readers once Voice has handled it."
  def focus_error(message, opts \\ []),
    do: GenServer.cast(server(opts), {:focus_error, message})

  defp server(opts), do: Keyword.get(opts, :server, Shuttle.Env.server(__MODULE__))

  # The table carries the server's registered name and dies with it, so a read
  # while Voice is down exits as a call to a missing process would.
  defp published_view(server) do
    [{:view, view}] = :ets.lookup(table_name(server), :view)
    view
  rescue
    _ in [ArgumentError, MatchError] -> exit({:noproc, {__MODULE__, :published_view, [server]}})
  end

  defp table_name(pid) when is_pid(pid) do
    case Process.info(pid, :registered_name) do
      {:registered_name, name} when is_atom(name) -> name
      _ -> exit({:noproc, {__MODULE__, :published_view, [pid]}})
    end
  end

  defp table_name(name), do: name
  def routes_path, do: Path.join(Shuttle.data_dir(), "voice-routes.jsonl")
  def last_path, do: Path.join(Shuttle.data_dir(), "voice-last.json")

  @impl true
  def init(opts) do
    Process.flag(:trap_exit, true)
    routes_path = Keyword.get(opts, :routes_path, routes_path())
    {target, route_bytes, route_error} = restore_routes(routes_path)

    state = %{
      table:
        :ets.new(Keyword.get(opts, :name, __MODULE__), [
          :named_table,
          :protected,
          read_concurrency: true
        ]),
      target: target,
      viewed: nil,
      source: nil,
      task: nil,
      retry: new_retry(),
      configured_enabled: nil,
      idle_key: nil,
      idle: false,
      preview_pin: nil,
      capture_error: nil,
      focus_error: nil,
      route_error: route_error,
      clock: Keyword.get(opts, :clock, fn -> System.monotonic_time(:millisecond) end),
      queue: [],
      routes_path: routes_path,
      route_bytes: route_bytes,
      poll_ms: Keyword.get(opts, :poll_ms, 1_000),
      reconcile: Keyword.get(opts, :reconcile, &Recorder.reconcile_voice/2),
      capture_opts: Keyword.get(opts, :capture_opts, []),
      relay: Keyword.get(opts, :relay, &start_relay/2),
      monitor: Keyword.get(opts, :monitor, &monitor/1),
      discard: Keyword.get(opts, :discard, &Shuttle.Voice.TranscriptRelay.discard/1),
      launch: nil,
      observed_at: nil,
      wall: Keyword.get(opts, :wall, fn -> System.system_time(:millisecond) end),
      meeting_idle_ms: Keyword.get(opts, :meeting_idle_ms, 20 * 60_000),
      meeting_since: nil,
      heard_at: nil,
      snapshot: %{
        available: false,
        sources: [],
        enabled: false,
        follow: true,
        system_audio: false,
        words: 200,
        quiet_seconds: 15,
        pinned_quiet_seconds: 120,
        source: "desktop",
        launch: nil,
        muted: Recorder.voice_muted?(Keyword.get(opts, :capture_opts, [])),
        state: if(route_error, do: "failed", else: "off"),
        target: target,
        cold: false,
        pending: nil,
        preview: nil,
        last: read_last(),
        error: route_error
      }
    }

    send(self(), :tick)
    {:ok, publish(state)}
  end

  # Every message ends by publishing the state readers see, and one that holds
  # Voice past a second says so in the log.
  @impl true
  def handle_call(message, from, state),
    do: timed(message, fn -> call(message, from, state) end)

  @impl true
  def handle_cast(message, state), do: timed(message, fn -> cast(message, state) end)

  @impl true
  def handle_info(message, state), do: timed(message, fn -> info(message, state) end)

  @slow_ms 1_000

  defp timed(message, handle) do
    {us, result} = :timer.tc(handle)

    if us >= @slow_ms * 1_000,
      do:
        Logger.warning("voice: #{inspect(message, limit: 5)} held Voice for #{div(us, 1_000)} ms")

    case result do
      {:reply, reply, state} -> {:reply, reply, publish(state)}
      {:noreply, state} -> {:noreply, publish(state)}
    end
  end

  defp publish(state) do
    :ets.insert(state.table, {:view, view(state, state.snapshot)})
    state
  end

  defp call(:toggle, _from, state) do
    plan =
      case put_mode(state.snapshot) do
        %{enabled: true, state: "starting", muted: false} ->
          %{"enabled" => true, "muted" => false}

        %{enabled: true, muted: muted} ->
          %{"muted" => not muted}

        %{mode: "off"} ->
          %{"enabled" => true, "muted" => false}
      end

    {:reply, plan, state}
  end

  defp call(:recover, _from, %{launch: launch, snapshot: %{state: "listening"}} = state)
       when is_binary(launch),
       do: {:reply, Recorder.recover_voice(launch, state.capture_opts), state}

  defp call(:recover, _from, state),
    do: {:reply, {:error, "Listen is not recording"}, state}

  defp call({:target, %{"fiber_id" => id} = params, received_at}, _from, state)
       when is_binary(id) and id != "" do
    origin = params["origin"]
    state = %{state | viewed: params}

    case route_check(state, origin) do
      :not_following ->
        {:reply, {:ok, view(state, state.snapshot)}, state}

      {:error, {:routes, reason}} ->
        {:reply, {:error, reason}, state}

      {:error, {:unknown_origin, host}} ->
        {:reply, {:error, Shuttle.OriginRouter.unknown_origin_message(host)}, state}

      _ ->
        case write_target(state, params, received_at) do
          {:ok, state} -> {:reply, {:ok, view(state, state.snapshot)}, state}
          {:error, reason} -> {:reply, {:error, reason}, state}
        end
    end
  end

  defp call({:target, _, _}, _from, state),
    do: {:reply, {:error, "fiber_id is required"}, state}

  defp call({:update, params}, from, state) do
    params = if params["meeting"] == true, do: meeting_params(params, state), else: params

    with :ok <- validate_update(params, state),
         :ok <-
           Config.validate(
             Map.take(params, ~w(words quiet_seconds pinned_quiet_seconds speech_minutes))
           ) do
      {:noreply, enqueue(state, {params, from})}
    else
      {:error, reason} -> {:reply, {:error, reason}, state}
    end
  end

  # `meeting: true` starts one on the target, unmuted; `meeting: false` ends
  # the current one, following again, and is a no-op outside a meeting. The end
  # resolves when its queued operation runs, against the settings of that moment.
  defp meeting_params(%{"meeting" => true} = params, _state) do
    params
    |> Map.delete("meeting")
    |> Map.merge(%{
      "enabled" => true,
      "muted" => false,
      "follow" => false,
      "system_audio" => true
    })
  end

  defp meeting_params(%{"meeting" => false} = params, state) do
    params = Map.delete(params, "meeting")

    if state.snapshot.system_audio,
      do: Map.merge(params, %{"system_audio" => false, "follow" => true}),
      else: params
  end

  defp meeting_params(params, _state), do: params

  defp validate_update(params, state) do
    cond do
      Enum.any?(
        ~w(enabled muted follow system_audio meeting),
        &(Map.has_key?(params, &1) and not is_boolean(params[&1]))
      ) ->
        {:error, "enabled, muted, follow, system_audio and meeting must be booleans"}

      Map.has_key?(params, "viewing") and
          not match?(%{"fiber_id" => id} when is_binary(id) and id != "", params["viewing"]) ->
        {:error, "viewing.fiber_id is required"}

      Map.has_key?(params, "source") and params["source"] not in ~w(desktop phone) ->
        {:error, "source must be desktop or phone"}

      Map.has_key?(params, "target") and
          not match?(%{"fiber_id" => id} when is_binary(id) and id != "", params["target"]) ->
        {:error, "target.fiber_id is required"}

      Map.has_key?(params, "target") and params["follow"] != false ->
        {:error, "target requires follow: false"}

      params["system_audio"] == true and
          not (Map.get(params, "enabled", state.snapshot.enabled) and
                 Map.get(params, "follow", state.snapshot.follow) == false and
                   not is_nil(params["target"] || state.target)) ->
        {:error, "system audio is a meeting: Listen on, pinned to a card (meeting: true, target)"}

      params["follow"] == false and not is_nil(params["target"] || state.target) and
          closed?(params["target"] || state.target) ->
        {:error, "the card is closed: pin Listen or start a meeting on an open card"}

      true ->
        :ok
    end
  end

  # `viewing` is the thread on screen where the control was pressed. Following
  # starts there, since Rex may not say which of its tabs is in front.
  defp update_target(state, params) do
    state = if params["viewing"], do: %{state | viewed: params["viewing"]}, else: state

    target =
      cond do
        params["target"] -> params["target"]
        Map.has_key?(params, "follow") and params["follow"] -> followed(state)
        Map.has_key?(params, "follow") -> state.target
        params["viewing"] && state.snapshot.follow -> followed(state)
        true -> nil
      end

    state =
      if Map.has_key?(params, "follow"),
        do: %{state | snapshot: %{state.snapshot | follow: params["follow"]}},
        else: state

    if target do
      with :ok <- check_origin(target["origin"]),
           do: write_target(state, target, DateTime.utc_now())
    else
      {:ok, state}
    end
  end

  # Following routes to the card in view, or stays on the current one when the
  # card in view is on a host this daemon cannot reach.
  defp followed(%{viewed: viewed} = state) when not is_nil(viewed),
    do: if(check_origin(viewed["origin"]) == :ok, do: viewed, else: state.target)

  defp followed(state), do: state.target

  defp check_origin(origin) do
    case Shuttle.OriginRouter.route_host(origin) do
      {:error, {:unknown_origin, host}} ->
        {:error, Shuttle.OriginRouter.unknown_origin_message(host)}

      _ ->
        :ok
    end
  end

  defp write_target(state, params, received_at) do
    id = params["fiber_id"]
    origin = params["origin"]

    if state.route_error do
      {:error, state.route_error}
    else
      fiber = target_fiber(id, origin) || %{}

      target = %{
        "fiber_id" => id,
        "slug" => fiber["slug"] || fiber["id"] || params["slug"] || id,
        "origin" => origin || get_in(fiber, ["shuttle", "host"]) || Shuttle.Poller.own_host_id(),
        "pinned" => not state.snapshot.follow,
        "name" =>
          fiber["name"] || params["name"] || known_name(state.target, id) ||
            Path.basename(id)
      }

      target =
        if params["source"], do: Map.put(target, "source", params["source"]), else: target

      row = Map.put(target, "t", DateTime.to_iso8601(received_at))

      case append_route(state.routes_path, state.route_bytes, row) do
        {:ok, route_bytes} ->
          Shuttle.Voice.TranscriptRelay.targets_changed()
          cold = target_cold?(state.snapshot.enabled, target)

          Registry.dispatch(__MODULE__.Streams, :target, fn entries ->
            for {pid, _} <- entries, do: send(pid, {:voice_target, Map.put(target, "cold", cold)})
          end)

          state = %{
            state
            | target: target,
              route_bytes: route_bytes,
              snapshot: %{state.snapshot | target: target, cold: cold}
          }

          {:ok, state}

        {:error, reason} ->
          {:error, inspect(reason)}
      end
    end
  end

  defp route_check(%{route_error: reason}, _origin) when not is_nil(reason),
    do: {:error, {:routes, reason}}

  defp route_check(state, origin) do
    if following?(state), do: Shuttle.OriginRouter.route_host(origin), else: :not_following
  end

  defp following?(state) do
    state.snapshot.enabled and state.snapshot.follow
  end

  # What a caller needs to read, or discard, the live drafts itself, away from
  # this process.
  defp view(state, snapshot) do
    %{
      snapshot: snapshot,
      launch: state.launch,
      monitor: state.monitor,
      discard: state.discard,
      capture_opts: state.capture_opts,
      focus_error: state.focus_error
    }
  end

  defp live(%{snapshot: snapshot} = view) do
    preview =
      if snapshot.enabled && not snapshot.muted && snapshot.state == "listening",
        do: snapshot.preview

    snapshot
    |> Map.put(:preview, preview)
    |> Map.put(:level, Recorder.mic_level(view.capture_opts))
    |> Map.put(:muted_speech, muted_speech(snapshot, view))
    |> Map.update!(:error, &(&1 || view.focus_error))
    |> put_mode()
    |> put_pending_words(view)
  end

  # Only a recorder listening now, whose process a tick has just seen alive.
  defp muted_speech(%{state: "listening"}, %{launch: launch} = view) when is_binary(launch),
    do: Recorder.held_speech(launch, view.capture_opts)

  defp muted_speech(_snapshot, _view), do: nil

  # What the live recording's relay holds unsent, read from the relay each time:
  # the words of its finished lines, and how long until the quiet gap sends them.
  defp put_pending_words(snapshot, %{launch: nil}),
    do: Map.merge(snapshot, %{pending_words: 0, sends_in_ms: nil})

  defp put_pending_words(snapshot, view) do
    status =
      case view.monitor.(view.launch) do
        %{pending_words: _} = status -> status
        _ -> %{pending_words: (snapshot[:pending] || %{})[:words] || 0}
      end

    Map.merge(snapshot, %{
      pending_words: Map.get(status, :pending_words, 0),
      sends_in_ms: Map.get(status, :sends_in_ms)
    })
  end

  # Words to a cold target are dropped unless they end with "send". A pin wakes
  # its card's worker without "send" unless the card is closed. The snapshot
  # keeps `cold` beside the target it was computed for, and serves it on the
  # destination, so a client never pairs one card's coldness with another card.
  defp target_cold?(enabled, target),
    do:
      enabled and not is_nil(target) and
        if(target["pinned"] == true, do: closed?(target), else: cold?(target))

  defp put_mode(%{enabled: true} = snapshot) do
    destination =
      snapshot.target &&
        snapshot.target
        |> Map.take(~w(fiber_id name origin))
        |> Map.put("cold", snapshot.cold)

    mode =
      cond do
        snapshot.system_audio -> "meeting"
        snapshot.follow -> "following"
        true -> "pinned"
      end

    snapshot
    |> Map.delete(:cold)
    |> Map.merge(%{mode: mode, destination: destination, paused: snapshot.muted})
  end

  defp put_mode(snapshot),
    do:
      snapshot
      |> Map.delete(:cold)
      |> Map.merge(%{mode: "off", destination: nil, paused: false})

  defp cast({:focus_error, message}, state), do: {:noreply, %{state | focus_error: message}}

  # Only the recording whose words were dropped: a later one keeps its own.
  defp cast({:discarded, launch}, %{launch: launch} = state),
    do: {:noreply, %{state | snapshot: %{state.snapshot | pending: nil}}}

  defp cast({:discarded, _launch}, state), do: {:noreply, state}

  defp info(:tick, state) do
    Process.send_after(self(), :tick, state.poll_ms)
    state = name_target(state)

    cond do
      state.task ->
        {:noreply, state}

      meeting_idle?(state) ->
        Logger.info(
          "voice: ended the meeting on #{(state.target || %{})["fiber_id"]}: nothing heard for #{div(state.meeting_idle_ms, 60_000)} min"
        )

        {:noreply, enqueue(state, {%{"system_audio" => false, "follow" => true}, nil})}

      pinned_target_closed?(state) ->
        Logger.info(
          "voice: ended the #{if state.snapshot.system_audio, do: "meeting", else: "pin"} on #{state.target["fiber_id"]}: fiber closed"
        )

        {:noreply, enqueue(state, {%{"system_audio" => false, "follow" => true}, nil})}

      true ->
        {:noreply, enqueue(state, {%{}, nil})}
    end
  end

  defp info({ref, result}, %{task: {%Task{ref: ref}, from, meeting_ended}} = state) do
    Process.demonitor(ref, [:flush])
    finish_task(state, from, meeting_ended, result)
  end

  defp info(
         {:DOWN, ref, :process, _pid, {:timeout, _}},
         %{task: {%Task{ref: ref}, from, meeting_ended}} = state
       ),
       do: finish_task(state, from, meeting_ended, :timeout)

  defp info(
         {:DOWN, ref, :process, _pid, reason},
         %{task: {%Task{ref: ref}, from, meeting_ended}} = state
       ),
       do:
         finish_task(
           state,
           from,
           meeting_ended,
           {:error, "voice reconciliation exited: #{inspect(reason)}"}
         )

  # Trapping exits, it also hears from the ports its helpers open and close.
  defp info({:EXIT, _source, :normal}, state), do: {:noreply, state}

  @impl true
  def terminate(_reason, %{task: {task, _, _}}), do: Task.shutdown(task, :brutal_kill)
  def terminate(_reason, _state), do: :ok

  defp meeting_idle?(%{meeting_since: since} = state) when is_integer(since),
    do: state.wall.() - max(since, state.heard_at || since) >= state.meeting_idle_ms

  defp meeting_idle?(_state), do: false

  # The pin persists in the settings while Listen is off, so it is released
  # when its fiber closes whether Listen is on or off.
  defp pinned_target_closed?(state),
    do:
      is_nil(state.route_error) and not state.snapshot.follow and not is_nil(state.target) and
        closed?(state.target)

  defp finish_task(state, from, meeting_ended, result) do
    state =
      case result do
        {:ok, next} ->
          Map.merge(
            state,
            Map.take(next, [
              :retry,
              :configured_enabled,
              :idle,
              :idle_key,
              :capture_error,
              :preview_pin,
              :source,
              :launch,
              :observed_at,
              :heard_at
            ])
          )

        _ ->
          state
      end

    {reply, snapshot} =
      case result do
        {:ok, next} ->
          # A target routed while the task ran keeps the coldness computed
          # for it, so the snapshot never pairs the new card with the old one's.
          snapshot =
            if next.snapshot.target == state.target,
              do: next.snapshot,
              else: %{next.snapshot | target: state.target, cold: state.snapshot.cold}

          {{:ok, snapshot}, snapshot}

        :timeout ->
          {{:error, "voice reconciliation timed out"}, state.snapshot}

        {:error, reason} ->
          settings =
            case Config.read() do
              {:ok, settings} ->
                settings

              _ ->
                %{
                  "enabled" => false,
                  "follow" => state.snapshot.follow,
                  "system_audio" => state.snapshot.system_audio
                }
            end

          snapshot = %{
            state.snapshot
            | enabled: settings["enabled"],
              follow: settings["follow"],
              system_audio: settings["system_audio"],
              muted: Recorder.voice_muted?(state.capture_opts),
              state: "failed",
              error: inspect(reason)
          }

          {{:error, inspect(reason)}, snapshot}
      end

    reply =
      case reply do
        {:ok, snapshot} ->
          snapshot = if meeting_ended, do: Map.put(snapshot, :meeting_ended, true), else: snapshot
          {:ok, view(state, snapshot)}

        error ->
          error
      end

    meeting_since =
      if snapshot.system_audio, do: state.meeting_since || state.wall.()

    # Published before the reply, so the caller's next read sees its write.
    state = publish(%{state | task: nil, snapshot: snapshot, meeting_since: meeting_since})
    if from, do: GenServer.reply(from, reply)

    case state.queue do
      [] -> {:noreply, state}
      [next | rest] -> {:noreply, enqueue(%{state | queue: rest}, next)}
    end
  end

  defp enqueue(%{task: task} = state, operation) when not is_nil(task),
    do: %{state | queue: state.queue ++ [operation]}

  defp enqueue(state, {params, from}) do
    meeting_ended = params["meeting"] == false and state.snapshot.system_audio
    params = meeting_params(params, state)

    with :ok <-
           Config.update(
             Map.take(
               params,
               ~w(enabled follow system_audio words quiet_seconds pinned_quiet_seconds speech_minutes)
             )
           ),
         state <- %{
           state
           | snapshot:
               Map.merge(
                 state.snapshot,
                 Map.new(Map.take(params, ~w(enabled follow system_audio)), fn {key, value} ->
                   {String.to_existing_atom(key), value}
                 end)
               ),
             meeting_since:
               if(params["system_audio"] == true, do: state.wall.(), else: state.meeting_since)
         },
         {:ok, state} <- update_target(state, params) do
      launch_update(state, params, from, meeting_ended)
    else
      {:error, reason} ->
        if from, do: GenServer.reply(from, {:error, reason})

        case state.queue do
          [] -> state
          [next | rest] -> enqueue(%{state | queue: rest}, next)
        end
    end
  end

  defp launch_update(state, params, from, meeting_ended) do
    task =
      Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
        with :ok <-
               if(Map.has_key?(params, "muted"),
                 do: Recorder.mute_voice(params["muted"], state.capture_opts),
                 else: :ok
               ) do
          state =
            cond do
              params["enabled"] == false ->
                %{state | source: nil}

              params["source"] ->
                %{state | source: params["source"], idle: false}

              params["enabled"] == true and "desktop" in state.snapshot.sources ->
                %{state | source: "desktop", idle: false}

              true ->
                state
            end

          {:ok, reconcile(state)}
        end
      end)

    %{state | task: {task, from, meeting_ended}}
  end

  defp reconcile(state) do
    case Config.read() do
      {:ok, settings} ->
        enabled = settings["enabled"]

        state =
          if state.configured_enabled != enabled,
            do: %{state | retry: new_retry(), configured_enabled: enabled, idle: false},
            else: state

        if state.route_error do
          fail_off(state, state.route_error)
        else
          state = %{
            state
            | snapshot:
                Map.merge(state.snapshot, %{
                  follow: settings["follow"],
                  system_audio: settings["system_audio"],
                  words: settings["words"],
                  quiet_seconds: settings["quiet_seconds"],
                  pinned_quiet_seconds: settings["pinned_quiet_seconds"]
                })
          }

          reconcile_capture(state, enabled)
        end

      {:error, reason} ->
        fail_off(state, "invalid voice settings: #{inspect(reason)}")
    end
  end

  defp fail_off(state, reason) do
    next = reconcile_capture(state, false)
    stop_error = if next.snapshot.state == "failed", do: next.snapshot.error
    error = if stop_error, do: "#{reason}; recorder: #{stop_error}", else: reason
    %{next | snapshot: %{next.snapshot | enabled: false, state: "failed", error: error}}
  end

  defp reconcile_capture(state, enabled) do
    key = Recorder.voice_observation_key(state.capture_opts)

    state = %{
      state
      | snapshot: %{
          state.snapshot
          | muted: Recorder.voice_muted?(state.capture_opts),
            preview: nil,
            last: read_last() || state.snapshot.last
        }
    }

    if not enabled and state.idle and key == state.idle_key do
      %{
        state
        | snapshot: %{
            state.snapshot
            | enabled: false,
              state: if(state.capture_error, do: "failed", else: "off"),
              error: state.capture_error
          }
      }
    else
      observe_capture(state, enabled, key)
    end
  end

  defp observe_capture(state, enabled, key) do
    now = state.clock.()
    retry = state.retry
    allowed = not retry.latched and (is_nil(retry.at) or now >= retry.at)

    opts =
      Keyword.merge(state.capture_opts,
        voice_start: allowed,
        restart_voice: allowed and not is_nil(retry.at),
        system_audio: state.snapshot.system_audio
      )

    opts = if state.source, do: Keyword.put(opts, :source, state.source), else: opts

    case state.reconcile.(enabled, opts) do
      {:ok, observed} ->
        row = observed.capture
        voice = not is_nil(row) and row[:kind] == "voice"
        retry = track_retry(retry, row, now)

        relay_result =
          if voice and row.state != "failed" and is_binary(row[:transcript]),
            do: state.relay.(row, state.routes_path),
            else: :ok

        status =
          case relay_result do
            {:error, reason} ->
              %{pending: nil, last: nil, error: inspect(reason)}

            _ when voice ->
              case state.monitor.(row.launch) do
                :timeout -> Map.take(state.snapshot, [:pending, :last, :error])
                status -> status
              end

            _ ->
              %{pending: nil, last: nil}
          end

        relay_error = Map.get(status, :error)

        phase =
          cond do
            not enabled -> "off"
            row && row.state == "failed" -> "failed"
            retry.latched or not is_nil(retry.at) -> "failed"
            relay_error -> "failed"
            row && row.state == "live" -> "listening"
            true -> "starting"
          end

        error =
          cond do
            retry.latched -> "voice repeatedly crashed; toggle enabled off and on to retry"
            voice && row[:error] -> row[:error]
            not is_nil(retry.at) and is_nil(row) -> state.snapshot.error
            true -> relay_error
          end

        words =
          if voice && enabled && row.state == "live" &&
               not Recorder.voice_muted?(state.capture_opts),
             do: read_preview(row[:transcript])

        preview_pin = pin_preview(state.preview_pin, words, row, state.target)

        snapshot = %{
          available: observed.available,
          sources: observed[:sources] || [],
          enabled: enabled,
          follow: state.snapshot.follow,
          system_audio: state.snapshot.system_audio,
          words: state.snapshot.words,
          quiet_seconds: state.snapshot.quiet_seconds,
          pinned_quiet_seconds: state.snapshot.pinned_quiet_seconds,
          source: if(row && row[:phone], do: "phone", else: state.source || "desktop"),
          launch: row && row.launch,
          muted: Recorder.voice_muted?(state.capture_opts),
          state: phase,
          target: state.target,
          cold: target_cold?(enabled, state.target),
          pending: status.pending,
          preview:
            if(words && preview_pin && preview_pin.target,
              do: Map.merge(Map.take(preview_pin.target, ~w(fiber_id origin)), words)
            ),
          last: status.last || read_last() || state.snapshot.last,
          error: error
        }

        %{
          state
          | snapshot: snapshot,
            retry: retry,
            preview_pin: preview_pin,
            source:
              cond do
                not enabled -> nil
                row && row.state != "starting" -> snapshot.source
                true -> state.source
              end,
            launch: if(row && not match?({:error, _}, relay_result), do: row.launch),
            observed_at: now,
            heard_at: heard_ms(status[:heard_at]) || state.heard_at,
            idle: is_nil(row) or not enabled,
            idle_key: key,
            capture_error: nil
        }

      {:error, reason} ->
        retry = if enabled and allowed, do: failed_retry(retry, now), else: retry

        %{
          state
          | retry: retry,
            launch: nil,
            observed_at: now,
            idle: not enabled and elem(key, 0) == {:error, :enoent},
            idle_key: key,
            capture_error: inspect(reason),
            snapshot: %{
              state.snapshot
              | enabled: enabled,
                muted: Recorder.voice_muted?(state.capture_opts),
                state: "failed",
                error:
                  if(retry.latched,
                    do:
                      "voice repeatedly failed; toggle enabled off and on to retry: #{inspect(reason)}",
                    else: inspect(reason)
                  )
            }
        }
    end
  end

  defp heard_ms(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, at, _} -> DateTime.to_unix(at, :millisecond)
      _ -> nil
    end
  end

  defp heard_ms(_), do: nil

  # A preview belongs to the line in progress: the worker in view when its first
  # words appeared, until the transcript gains a finished line.
  defp pin_preview(_pin, nil, _row, _target), do: nil

  defp pin_preview(pin, _words, row, target) do
    finished = finished_size(row[:transcript])

    if pin && pin.finished == finished,
      do: pin,
      else: %{target: target, finished: finished}
  end

  defp finished_size(path) do
    case Shuttle.FS.stat(path) do
      {:ok, %{size: size}} -> size
      _ -> nil
    end
  end

  defp read_preview(path) when is_binary(path) do
    case Shuttle.FS.read(Path.rootname(path) <> ".partial") do
      {:ok, text} -> if String.trim(text) != "", do: %{"text" => String.trim(text)}
      _ -> nil
    end
  end

  defp read_preview(_), do: nil

  defp new_retry,
    do: %{failures: 0, at: nil, latched: false, launch: nil, started: nil, failed: nil}

  defp track_retry(%{latched: true} = retry, _row, _now), do: retry

  defp track_retry(retry, %{kind: "voice", state: "failed", launch: launch}, now) do
    if retry.failed == launch do
      retry
    else
      retry =
        if retry.launch == launch and not is_nil(retry.started) and now - retry.started >= 30_000,
          do: new_retry(),
          else: retry

      %{failed_retry(retry, now) | failed: launch}
    end
  end

  defp track_retry(retry, %{kind: "voice", launch: launch}, now) do
    cond do
      retry.launch != launch -> %{retry | launch: launch, started: now, at: nil}
      now - retry.started >= 30_000 -> %{new_retry() | launch: launch, started: now}
      true -> retry
    end
  end

  defp track_retry(retry, _row, _now), do: retry

  defp failed_retry(retry, now) do
    failures = min(retry.failures + 1, 5)
    delay = min(1_000 * Integer.pow(2, failures - 1), 30_000)
    %{retry | failures: failures, at: now + delay, latched: failures >= 5}
  end

  defp restore_routes(path) do
    case Shuttle.FS.read(path) do
      {:ok, contents} -> restore_readable_routes(path, contents)
      {:error, :enoent} -> {nil, 0, nil}
      {:error, reason} -> {nil, 0, "voice route recovery failed: #{inspect(reason)}"}
    end
  end

  defp restore_readable_routes(path, contents) do
    bytes =
      case :binary.matches(contents, "\n") do
        [] -> 0
        matches -> elem(List.last(matches), 0) + 1
      end

    lines = contents |> binary_part(0, bytes) |> String.split("\n", trim: true)

    decoded =
      Enum.reduce_while(lines, {:ok, nil}, fn line, _ ->
        case Jason.decode(line) do
          {:ok, %{"fiber_id" => id} = row} when is_binary(id) and id != "" ->
            {:cont, {:ok, Map.take(row, ~w(fiber_id origin name slug pinned))}}

          _ ->
            {:halt, {:error, "invalid voice route journal"}}
        end
      end)

    with {:ok, target} <- decoded,
         :ok <- truncate_routes(path, bytes) do
      {target, bytes, nil}
    else
      {:error, reason} -> {nil, bytes, "voice route recovery failed: #{inspect(reason)}"}
    end
  end

  # A target named only by its id (a served-fiber lookup that missed when it
  # was set, or a journal row written so) is named again once the fiber is served.
  defp name_target(%{target: %{"fiber_id" => id} = target} = state) do
    with true <- target["name"] in [nil, "", id, Path.basename(id)],
         name when is_binary(name) <- target_name(id, target["origin"]) do
      target = Map.put(target, "name", name)
      %{state | target: target, snapshot: %{state.snapshot | target: target}}
    else
      _ -> state
    end
  end

  defp name_target(state), do: state

  defp known_name(%{"fiber_id" => id, "name" => name}, id) when is_binary(name) and name != "",
    do: if(name in [id, Path.basename(id)], do: nil, else: name)

  defp known_name(_target, _id), do: nil

  defp target_name(id, origin), do: (target_fiber(id, origin) || %{})["name"]

  defp target_fiber(id, origin) do
    fibers =
      Shuttle.Env.app(:voice_fibers, fn ->
        Shuttle.ServedFibers.all(&Shuttle.RemoteFiberRegistry.cached_feeds/0)
      end)

    Enum.find_value(fibers.(), fn fiber ->
      if id in [fiber["uid"], fiber["id"], fiber["slug"]] and
           (origin in [nil, ""] or get_in(fiber, ["shuttle", "host"]) == origin),
         do: fiber
    end)
  end

  defp start_relay(row, routes_path) do
    row = row |> Map.put(:kind, "voice") |> Map.put(:routes_path, routes_path)
    Shuttle.Voice.TranscriptRelay.start(row)
  end

  # The relay can be slow while it checks a target's terminal, so a reader
  # waits briefly and falls back to what Voice last saw.
  defp monitor(launch), do: Shuttle.Voice.TranscriptRelay.status(launch, timeout: @monitor_ms)

  defp read_last do
    with {:ok, bytes} <- Shuttle.FS.read(last_path()),
         {:ok, last} <- Jason.decode(bytes),
         do: last,
         else: (_ -> nil)
  end

  defp truncate_routes(path, offset) do
    case Shuttle.FS.open(path, [:read, :write, :binary]) do
      {:ok, fd} ->
        try do
          with {:ok, _} <- Shuttle.FS.position(fd, offset), do: Shuttle.FS.truncate(fd)
        after
          Shuttle.FS.close(fd)
        end

      {:error, :enoent} ->
        :ok

      error ->
        error
    end
  end

  defp append_route(path, offset, row) do
    bytes = Jason.encode!(row) <> "\n"

    with :ok <- Shuttle.FS.mkdir_p(Path.dirname(path)),
         {:ok, fd} <- Shuttle.FS.open(path, [:read, :write, :binary]) do
      try do
        with {:ok, _} <- Shuttle.FS.position(fd, offset),
             :ok <- Shuttle.FS.truncate(fd),
             :ok <- Shuttle.FS.write(fd, bytes),
             :ok <- Shuttle.FS.sync(fd),
             do: {:ok, offset + byte_size(bytes)}
      after
        Shuttle.FS.close(fd)
      end
    end
  end
end
