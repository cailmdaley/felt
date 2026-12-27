defmodule Shuttle.Voice.TranscriptRelay.Worker do
  @moduledoc false
  use GenServer
  require Logger
  alias Shuttle.FileTail

  # "sent" closes too: it is what the transcriber often hears for "send".
  @closing ~r/(?:^\s*|[,;:.!?]\s*)sen[dt][.!?]*\s*$/iu
  @partial_stale_seconds 60
  # Words for a host that cannot be reached are tried again this often, for
  # this long. Their message id keeps a repeat from being typed twice.
  @retry_ms 5_000
  @give_up_ms 600_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts)

  def child_spec(opts),
    do: %{
      id: {__MODULE__, Keyword.fetch!(opts, :file)},
      start: {__MODULE__, :start_link, [opts]},
      restart: :transient
    }

  @impl true
  def init(opts) do
    Process.flag(:trap_exit, true)
    file = Keyword.fetch!(opts, :file)
    {:ok, config} = load(file)

    state = %{
      file: file,
      config: config,
      persisted: config,
      error: nil,
      coordinator: Keyword.fetch!(opts, :coordinator),
      poll_ms: Keyword.get(opts, :poll_ms, 250),
      deliver: fn message ->
        GenServer.call(Keyword.fetch!(opts, :coordinator), {:deliver, message}, :infinity)
      end,
      observe: Keyword.get(opts, :observe, &Shuttle.Recorder.show/0),
      played: Keyword.get(opts, :played, &Shuttle.Speaker.played/0),
      thresholds: Keyword.get(opts, :thresholds, &Shuttle.Voice.Config.thresholds/0),
      cold: Keyword.get(opts, :cold, &Shuttle.Voice.cold?/1),
      closed: Keyword.get(opts, :closed, &Shuttle.Voice.closed?/1),
      clock: Keyword.get(opts, :clock, fn -> System.system_time(:millisecond) end),
      tasks: %{},
      task_handles: %{},
      timer: nil
    }

    send(Keyword.fetch!(opts, :coordinator), {:worker_started, config["launch"], self()})
    send(self(), :poll)
    {:ok, state}
  end

  @impl true
  def handle_call(:status, _from, state) do
    buffer = List.first(state.config["buffers"])

    pending =
      if buffer,
        do: %{
          fiber_id: buffer["fiber_id"],
          words: buffer["words"],
          text: Enum.map_join(buffer["voice_rows"], "\n", &(&1["speaker"] <> " " <> &1["text"]))
        }

    {:reply,
     %{
       pending: pending,
       pending_words: pending_words(state.config),
       sends_in_ms: sends_in_ms(state.config, state),
       last: state.config["last"],
       heard_at: state.config["heard_at"],
       error: state.error
     }, state}
  end

  def handle_call(:discard, _from, state) do
    words = pending_words(state.config)

    config =
      state.config
      |> Map.put("buffers", [])
      |> Map.put("discarded_at", DateTime.to_iso8601(DateTime.utc_now()))

    {:reply, {:ok, words}, persist!(%{state | config: config})}
  end

  @impl true
  def handle_info(:poll, %{error: error} = state) when not is_nil(error),
    do: {:noreply, state}

  def handle_info(:poll, state) do
    protect(state, fn -> poll(state) end)
  end

  def handle_info({:EXIT, _source, _reason}, state), do: {:noreply, state}

  def handle_info({ref, result}, state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    protect(state, fn -> {:noreply, complete(state, ref, result)} end)
  end

  # The task only waits for the coordinator, which answers for a delivery that
  # crashed. The task itself dies when the coordinator goes, as at every daemon
  # stop, so the batch stays to go again: its message id lands it once.
  def handle_info({:DOWN, ref, :process, _pid, _reason}, state) do
    {:noreply,
     %{
       state
       | tasks: Map.delete(state.tasks, ref),
         task_handles: Map.delete(state.task_handles, ref)
     }}
  end

  @impl true
  def terminate(_reason, state) do
    Enum.each(state.task_handles, fn {_, task} -> Task.shutdown(task, :brutal_kill) end)
  end

  defp pending_words(config), do: config["buffers"] |> Enum.map(& &1["words"]) |> Enum.sum()

  defp poll(state) do
    if state.timer, do: Process.cancel_timer(state.timer)
    config = state.config

    next =
      config
      |> read_routes(state)
      |> ingest(state)
      |> flush_due(state)

    state = persist!(%{state | config: next}) |> launch_deliveries()

    if state.config["ended"] and state.config["outbox"] == [] and map_size(state.tasks) == 0 do
      :ok =
        Shuttle.FS.write_atomic(
          state.file,
          Jason.encode!(%{"launch" => state.config["launch"], "completed" => true}) <> "\n"
        )

      {:stop, :normal, state}
    else
      timer = Process.send_after(self(), :poll, state.poll_ms)
      {:noreply, %{state | timer: timer}}
    end
  end

  # A bad durable document is a relay error, not a supervisor restart loop.
  def load(path) do
    with {:ok, bytes} <- Shuttle.FS.read(path),
         {:ok, config} <- Jason.decode(bytes) do
      config = normalize(config)
      validate!(config)
      {:ok, config}
    end
  rescue
    error -> {:error, Exception.message(error)}
  end

  defp validate!(%{"launch" => launch, "completed" => true}) when is_binary(launch), do: :ok

  defp validate!(config) do
    true = is_binary(config["launch"]) and config["launch"] != ""
    true = is_binary(config["transcript"])

    for key <- ~w(json_offset route_offset) do
      true = is_integer(config[key]) and config[key] >= 0
    end

    for key <- ~w(routes buffers outbox), do: true = is_list(config[key])
    Enum.each(config["routes"], &validate_route!/1)

    Enum.each(config["buffers"], fn buffer ->
      true = is_binary(buffer["fiber_id"])
      true = is_list(buffer["voice_rows"])
      true = is_integer(buffer["words"])
    end)

    Enum.each(config["outbox"], fn batch ->
      true = Enum.all?(~w(fiber_id text message_id), &is_binary(batch[&1]))
    end)

    :ok
  end

  defp protect(state, operation) do
    operation.()
  rescue
    error -> degrade(state, Exception.message(error))
  catch
    :exit, reason -> degrade(state, inspect(reason))
  end

  defp degrade(state, error) do
    send(state.coordinator, {:release, state.config["outbox"]})
    {:noreply, %{state | error: error}}
  end

  defp normalize(config) do
    config =
      Map.merge(
        %{
          "json_offset" => 0,
          "route_offset" => 0,
          "routes" => [],
          "buffers" => [],
          "outbox" => [],
          "ended" => false
        },
        config
      )

    Map.update!(config, "routes", &bound_routes(&1, config["started_at"]))
  end

  defp read_routes(%{"ended" => true} = config, _state), do: config

  defp read_routes(%{"routes_path" => path} = config, state) do
    case FileTail.advance(path, config["route_offset"], max_bytes: 65_536) do
      {:append, lines, offset} ->
        routes =
          Enum.reduce(lines, config["routes"], fn line, routes ->
            route = Jason.decode!(line)
            validate_route!(route)
            bound_routes(routes ++ [route], config["started_at"])
          end)

        current = List.last(routes)

        config
        |> Map.put("routes", routes)
        |> Map.put("route_offset", offset)
        |> flush_other_targets(current, state)
        |> read_routes(state)

      _ ->
        config
    end
  end

  defp read_routes(config, _state), do: config

  # Keep the route at capture start and every switch within this capture.
  # Earlier global history cannot own an utterance from this recorder.
  defp bound_routes(routes, nil), do: routes

  defp bound_routes(routes, started_at) do
    at = parse_time!(started_at)

    {before, during} =
      Enum.split_while(routes, &(DateTime.compare(parse_time!(&1["t"]), at) == :lt))

    Enum.take(before, -1) ++ during
  end

  defp validate_route!(route) do
    true = is_map(route) and is_binary(route["fiber_id"])
    %DateTime{} = parse_time!(route["t"])
    :ok
  end

  defp flush_other_targets(config, target, state) do
    Enum.reduce(config["buffers"], config, fn buffer, acc ->
      if same_target?(buffer, target), do: acc, else: flush_buffer(acc, buffer, state)
    end)
  end

  defp ingest(%{"ended" => true} = config, _state), do: config

  defp ingest(config, state) do
    config |> ingest_voice(state) |> maybe_end(state)
  end

  defp json_pending?(config) do
    case Shuttle.FS.stat(Path.rootname(config["transcript"]) <> ".jsonl") do
      {:ok, %{size: size}} -> size > config["json_offset"]
      _ -> false
    end
  end

  defp ingest_voice(config, state) do
    path = Path.rootname(config["transcript"]) <> ".jsonl"

    case FileTail.advance(path, config["json_offset"], max_bytes: 65_536) do
      {:append, lines, offset} ->
        played = state.played.()

        next =
          Enum.reduce(
            lines,
            Map.put(config, "ingested", []),
            &ingest_line(&2, &1, played, state)
          )

        :ok = Shuttle.Voice.Transcript.append(next["ingested"])

        next =
          case next["ingested"] |> Enum.reject(&(&1["recovered"] == true)) |> List.last() do
            %{"t" => t} -> Map.put(next, "heard_at", t)
            nil -> next
          end

        next |> Map.delete("ingested") |> Map.put("json_offset", offset)

      _ ->
        config
    end
  end

  # A line that cannot be read is skipped: the words after it still go out, and
  # hark's own file keeps the line.
  defp ingest_line(config, line, played, state) do
    with {:ok, %{"wall" => wall} = row} when is_binary(wall) <- Jason.decode(line),
         {:ok, at, _} <- DateTime.from_iso8601(row["wall_start"] || wall) do
      case row do
        %{"text" => text, "speaker" => speaker} when is_binary(text) and is_binary(speaker) ->
          if Shuttle.Speaker.echo?(text, heard_over(at, row), played) do
            Logger.info("voice: dropped the speaker's own line, heard back: #{text}")
            config
          else
            add_voice_row(config, at, row, text, speaker, state)
          end

        %{"recovered" => %{"text" => text} = said} when is_binary(text) ->
          add_recovered_row(config, at, wall, said, text)

        row when not is_map_key(row, "text") ->
          config

        _ ->
          skip_line(config)
      end
    else
      _ -> skip_line(config)
    end
  end

  defp skip_line(config) do
    Logger.warning("voice: skipped an unreadable line of #{config["launch"]}'s transcript")
    config
  end

  defp discarded?(%{"discarded_at" => cut}, at) when is_binary(cut),
    do: DateTime.compare(at, parse_time!(cut)) == :lt

  defp discarded?(_config, _at), do: false

  defp route_at(routes, at) do
    Enum.find(
      Enum.reverse(routes),
      &(DateTime.compare(at, parse_time!(&1["t"])) != :lt)
    )
  end

  defp transcript_entry(config, target, t, speaker, text) do
    %{
      "t" => t,
      "speaker" => speaker,
      "text" => text,
      "fiber_id" => target && target["fiber_id"],
      "origin" => target && target["origin"],
      "name" => target && target["name"],
      "slug" => target && target["slug"],
      "launch" => config["launch"]
    }
  end

  # Words recovered from a mute are never routed or delivered: they enter the
  # day transcript at their spoken time, marked recovered.
  defp add_recovered_row(config, at, wall, said, text) do
    target = route_at(config["routes"], at)
    speaker = said["name"] || said["speaker"] || "me"

    entry =
      config
      |> transcript_entry(target, wall, speaker, text)
      |> Map.put("recovered", true)

    Map.update!(config, "ingested", &(&1 ++ [entry]))
  end

  defp add_voice_row(config, at, row, text, speaker, state) do
    target = route_at(config["routes"], at)
    name = row["name"] || speaker
    entry = transcript_entry(config, target, row["wall_start"] || row["wall"], name, text)
    config = Map.update!(config, "ingested", &(&1 ++ [entry]))

    if discarded?(config, at) do
      config
    else
      add_line(config, target, state, %{
        speaker: name,
        text: text,
        t: entry["t"],
        silent_ms: voice_silence(at, row)
      })
    end
  end

  defp parse_time!(value) do
    {:ok, at, _} = DateTime.from_iso8601(value)
    at
  end

  defp add_line(config, nil, _state, _voice), do: config

  defp add_line(config, target, state, voice) do
    target = target |> Map.take(~w(fiber_id origin pinned)) |> Map.put_new("pinned", false)

    buffer =
      Enum.find(config["buffers"], &same_target?(&1, target)) ||
        Map.merge(target, %{"voice_rows" => [], "words" => 0, "last_word_at" => nil})

    words = length(String.split(voice.text))

    buffer =
      buffer
      |> Map.update!(
        "voice_rows",
        &(&1 ++ [%{"speaker" => voice.speaker, "text" => voice.text, "t" => voice.t}])
      )
      |> Map.update!("words", &(&1 + words))

    buffer =
      if words > 0,
        do: Map.put(buffer, "last_word_at", state.clock.() - voice.silent_ms),
        else: buffer

    config =
      Map.put(
        config,
        "buffers",
        Enum.reject(config["buffers"], &same_target?(&1, target)) ++ [buffer]
      )

    threshold = state.thresholds.()

    cond do
      Regex.match?(@closing, voice.text) ->
        make_batch(config, buffer)

      buffer["words"] >= threshold["words"] ->
        flush_buffer(config, buffer, state)

      not same_target?(target, List.last(config["routes"])) ->
        flush_buffer(config, buffer, state)

      true ->
        config
    end
  end

  # Quiet counts from the last spoken word, so time spent finishing the text is
  # part of the wait. Speech still running holds the batch together.
  defp flush_due(config, state) do
    quiet = state.thresholds.()["quiet_seconds"] * 1_000
    speaking = speaking?(config)

    Enum.reduce(config["buffers"], config, fn buffer, acc ->
      if (not speaking and buffer["last_word_at"]) &&
           state.clock.() - buffer["last_word_at"] >= quiet,
         do: flush_buffer(acc, buffer, state),
         else: acc
    end)
  end

  # How long until the quiet gap sends the buffered words; nil with nothing
  # buffered or while speech still runs.
  defp sends_in_ms(config, state) do
    waits =
      for %{"last_word_at" => at} when not is_nil(at) <- config["buffers"],
          do: state.thresholds.()["quiet_seconds"] * 1_000 - (state.clock.() - at)

    if waits != [] and not speaking?(config), do: max(Enum.min(waits), 0)
  end

  # The utterance's span on the wall clock, in ms.
  defp heard_over(at, row) do
    from = DateTime.to_unix(at, :millisecond)

    case row do
      %{"start" => start, "end" => finish} when is_number(start) and is_number(finish) ->
        {from, from + round((finish - start) * 1_000)}

      _ ->
        {from, from}
    end
  end

  defp voice_silence(at, %{"start" => start, "end" => finish}) do
    ended = DateTime.to_unix(at, :millisecond) + round((finish - start) * 1_000)
    max(System.system_time(:millisecond) - ended, 0)
  end

  defp voice_silence(_at, _row), do: 0

  defp speaking?(config) do
    path = Path.rootname(config["transcript"]) <> ".partial"

    with {:ok, %{mtime: mtime}} <- Shuttle.FS.stat(path, time: :posix),
         true <- System.os_time(:second) - mtime < @partial_stale_seconds,
         {:ok, text} <- Shuttle.FS.read(path) do
      String.trim(text) != ""
    else
      _ -> false
    end
  end

  defp flush_all(config, state),
    do: Enum.reduce(config["buffers"], config, &flush_buffer(&2, &1, state))

  defp flush_buffer(config, buffer, state)

  defp flush_buffer(config, %{"words" => 0} = buffer, _state),
    do: Map.put(config, "buffers", Enum.reject(config["buffers"], &same_target?(&1, buffer)))

  # Waking a worker is deliberate: speech to a target with no live worker
  # becomes a batch only when it ended with "send" (a batch made at once by
  # `@closing`), and is otherwise dropped here. A pin wakes its cold worker on
  # the quiet gap, but never reopens a closed fiber. The transcript keeps the
  # dropped words, marked held.
  defp flush_buffer(config, buffer, state) do
    if (buffer["pinned"] and state.closed.(buffer)) or
         (not buffer["pinned"] and state.cold.(buffer)) do
      :ok =
        Shuttle.Voice.Transcript.hold(
          for row <- buffer["voice_rows"] do
            row
            |> Map.take(~w(t speaker text))
            |> Map.merge(Map.take(buffer, ~w(fiber_id origin)))
            |> Map.put("launch", config["launch"])
          end
        )

      Map.put(config, "buffers", Enum.reject(config["buffers"], &same_target?(&1, buffer)))
    else
      make_batch(config, buffer)
    end
  end

  defp make_batch(config, buffer) do
    id =
      :crypto.hash(
        :sha256,
        "#{config["launch"]}:#{Jason.encode!(buffer)}:#{config["sequence"] || 0}"
      )
      |> Base.url_encode64(padding: false)

    rendered = render_rows(buffer["voice_rows"])
    config = Map.put(config, "buffers", Enum.reject(config["buffers"], &same_target?(&1, buffer)))

    # A batch that was only "send" has nothing left to deliver.
    if String.trim(rendered) == "" do
      config
    else
      batch =
        buffer
        |> Map.take(~w(fiber_id origin))
        |> Map.merge(%{
          "text" => rendered <> "\n",
          "message_id" => "voice-" <> id
        })

      config
      |> Map.update!("outbox", &(&1 ++ [batch]))
      |> Map.put("sequence", (config["sequence"] || 0) + 1)
    end
  end

  defp render_rows(rows) do
    rows = unsend(rows)

    {paragraphs, _} =
      Enum.reduce(rows, {[], nil}, fn %{"speaker" => speaker, "text" => text},
                                      {paragraphs, previous} ->
        cond do
          speaker == previous -> {List.update_at(paragraphs, -1, &(&1 <> " " <> text)), speaker}
          true -> {paragraphs ++ [speaker <> ": " <> text], speaker}
        end
      end)

    Enum.join(paragraphs, "\n")
  end

  # A batch that "send" closed reaches the worker without that final word.
  defp unsend(rows) do
    case List.pop_at(rows, -1) do
      {%{"text" => text} = last, rest} ->
        case String.trim(Regex.replace(@closing, text, "")) do
          "" -> rest
          text -> rest ++ [%{last | "text" => text}]
        end

      {nil, rest} ->
        rest
    end
  end

  defp same_target?(nil, _), do: false
  defp same_target?(_, nil), do: false

  defp same_target?(a, b),
    do:
      a["fiber_id"] == b["fiber_id"] and a["origin"] == b["origin"] and
        (a["pinned"] || false) == (b["pinned"] || false)

  defp maybe_end(config, state) do
    case state.observe.() do
      {:ok, %{capture: %{launch: launch, state: phase}}} ->
        cond do
          launch != config["launch"] ->
            end_capture(config, state)

          phase in ["failed", "ended"] ->
            end_capture(config, state)

          true ->
            config
        end

      {:ok, %{capture: nil}} ->
        end_capture(config, state)

      _ ->
        config
    end
  end

  defp end_capture(config, state) do
    # Drain after exit observation, including a final row that arrived during it.
    drained = ingest_voice(config, state)

    if json_pending?(drained) and drained["json_offset"] > config["json_offset"] do
      drained
    else
      # An incomplete suffix stays on disk; no recorder remains to finish it.
      drained
      |> Map.put("ended", true)
      |> flush_all(state)
    end
  end

  defp launch_deliveries(state) do
    busy = Map.values(state.tasks)

    candidates = Enum.uniq_by(state.config["outbox"], &{&1["fiber_id"], &1["origin"]})

    Enum.reduce(candidates, state, fn batch, acc ->
      if batch["message_id"] in busy or waiting?(batch, state) do
        acc
      else
        deliver = state.deliver

        task =
          Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
            deliver.(%{
              fiber_id: batch["fiber_id"],
              origin: batch["origin"],
              text: batch["text"],
              message_id: batch["message_id"]
            })
          end)

        %{
          acc
          | tasks: Map.put(acc.tasks, task.ref, batch["message_id"]),
            task_handles: Map.put(acc.task_handles, task.ref, task)
        }
      end
    end)
  end

  defp complete(state, ref, result) do
    case Map.pop(state.tasks, ref) do
      {nil, _} ->
        state

      {id, tasks} ->
        batch = Enum.find(state.config["outbox"], &(&1["message_id"] == id))

        outcome =
          if match?({:task_exit, _}, result),
            do: :unconfirmed,
            else: delivery_outcome(result)

        retry = if unreachable?(result), do: retry(batch, state)

        if unreachable?(result) and is_nil(retry),
          do: send(state.coordinator, {:release, [batch]})

        outcome = if retry, do: :waiting, else: outcome

        last = %{
          "fiber_id" => batch["fiber_id"],
          "at" => DateTime.to_iso8601(DateTime.utc_now()),
          "status" => Atom.to_string(outcome),
          "origin" => batch["origin"],
          "text" => batch["text"]
        }

        last =
          case outcome do
            :delivered ->
              last

            :unconfirmed ->
              Map.put(
                last,
                "detail",
                "The message may have arrived. The transcript retains the words."
              )

            :waiting ->
              Map.put(
                last,
                "detail",
                held(result) || "#{batch["origin"]} can't be reached; trying again."
              )

            :failed ->
              Map.put(last, "detail", inspect(result))
          end

        :ok = Shuttle.FS.mkdir_p(Shuttle.data_dir())
        :ok = Shuttle.FS.write_atomic(Shuttle.Voice.last_path(), Jason.encode!(last))

        outbox =
          Enum.flat_map(state.config["outbox"], fn batch ->
            if batch["message_id"] == id, do: List.wrap(retry), else: [batch]
          end)

        config = Map.merge(state.config, %{"outbox" => outbox, "last" => last})

        persist!(%{
          state
          | config: config,
            tasks: tasks,
            task_handles: Map.delete(state.task_handles, ref)
        })
    end
  end

  @doc false
  # The batch's host could not be reached. Its message id keeps a repeat from
  # being typed twice.
  def unreachable?(result), do: match?({_, %{reason: "forward_failed"}}, result)

  defp waiting?(%{"retry_at" => at}, state), do: at > state.clock.()
  defp waiting?(_batch, _state), do: false

  # The batch to try again after its host could not be reached; nil once it
  # has been tried for long enough.
  defp retry(batch, state) do
    now = state.clock.()
    since = batch["unreachable_since"] || now

    if now - since < @give_up_ms,
      do: Map.merge(batch, %{"unreachable_since" => since, "retry_at" => now + @retry_ms})
  end

  # The owner's inbox keeps the words and delivers them itself.
  defp held({_, %{held: true, detail: detail}}), do: detail
  defp held({_, %{"held" => true, "detail" => detail}}), do: detail
  defp held(_), do: nil

  defp delivery_outcome({status, body} = result) when status in 200..299 do
    if held(result), do: :waiting, else: delivered(body)
  end

  defp delivery_outcome(_), do: :failed

  defp delivered(body) do
    case Map.fetch(body, :delivered) do
      {:ok, true} ->
        :delivered

      {:ok, nil} ->
        :unconfirmed

      {:ok, false} ->
        :failed

      :error ->
        case Map.fetch(body, "delivered") do
          {:ok, true} -> :delivered
          {:ok, nil} -> :unconfirmed
          _ -> :failed
        end
    end
  end

  defp persist!(%{config: config, persisted: config} = state), do: state

  defp persist!(state) do
    :ok = Shuttle.FS.write_atomic(state.file, Jason.encode!(state.config) <> "\n")
    %{state | persisted: state.config}
  end

  def deliver(%{fiber_id: fiber_id, text: text, origin: origin, message_id: id}) do
    context = %{"message_id" => id, "live_input" => true}
    ShuttleWeb.DeliverController.route(fiber_id, text, origin, "shuttle", context)
  end
end
