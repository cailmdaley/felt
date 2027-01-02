defmodule Shuttle.Now do
  @moduledoc """
  What the human would want next, across the fleet, in one short list
  (`GET /api/v1/now`), read and answered in Rex's `shuttle_now` action.

  A thread appears once, under the first of these that holds for it:

    * `question`: it asks something, or stopped on a prompt
    * `blocked`: it could not start, or its worker is blocked
    * `said`: its newest line to the human is unhandled (`BoardFamily.waiting/1`)
    * `running`: a worker is on it
    * `stopped`: its worker ended a turn in the last day
    * `finished`: it closed in the last day

  A tempered or discarded thread is settled and has no place here.

  Each kind is newest first. `text` is what to read, plain: the question, the
  reason, the line, and for the last three the newest line the thread wrote, else
  its outcome. `answerable` is false where words cannot answer, as at a prompt
  in the terminal. `clear` is the dismissal that marks a line read. `files` are
  the newest few it sent in the last week.

  `starts` is what a new thread would likely want beside it: the agents that
  threads of the last two weeks ran, each with its host and the model it runs
  there, most used first.
  """

  alias Shuttle.{
    Board,
    BoardFamily,
    Lifecycle,
    Palette,
    PersonPosts,
    Poller,
    RemoteTemporalRegistry,
    SentFiles
  }

  @recent_ms 24 * 3_600_000
  @recent_max 12
  @files_ms 7 * 24 * 3_600_000
  @files_max 3
  @starts_ms 14 * 24 * 3_600_000
  @starts_max 6
  @running ~w(working starting no-signal)
  @blocked "Its worker is blocked, or never answered its last message."
  @prompt "It stopped at a prompt in its terminal."

  @spec fetch() :: %{items: [map()], starts: [map()], host: String.t(), now: integer()}
  def fetch do
    now = System.system_time(:millisecond)
    reach = now - Board.retention_ms()

    records =
      Board.all_since(reach) ++
        Enum.filter(remote_items(:board), &(Board.arrived(&1) >= reach))

    sent_since = now - @files_ms

    sent =
      Enum.map(SentFiles.all_since(sent_since), &{&1.uid, &1.fullPath, &1.timestamp}) ++
        for(
          %{"uid" => uid, "fullPath" => path, "timestamp" => at} <- remote_items(:sent_files),
          is_integer(at) and at >= sent_since,
          do: {uid, path, at}
        )

    threads = Palette.threads()

    %{
      items: build(threads, records, now, sent),
      starts: starts(threads, now),
      host: Poller.own_host_id(),
      now: now
    }
  end

  defp remote_items(feed),
    do:
      feed |> RemoteTemporalRegistry.entries_nowait() |> Map.values() |> Enum.flat_map(& &1.items)

  @doc """
  Pure builder over `Shuttle.Palette.thread/1` rows, board records and the sent
  files, each `{uid, path, sent_at}`.
  """
  @spec build([map()], [map()], integer(), [{String.t(), String.t(), integer()}]) :: [map()]
  def build(threads, records, now, sent \\ []) do
    by_id = Map.new(records, &{&1["id"], &1})
    waiting = BoardFamily.waiting(records)
    decisions = BoardFamily.decisions(records)
    skeptic = BoardFamily.skeptic(records)
    newest = newest_lines(records)
    files = newest_files(sent)

    items =
      threads
      |> Enum.map(fn thread ->
        line = with %{"id" => id} <- waiting[thread.uid], do: by_id[id]

        with %{} = built <- item(thread, line, newest[thread.uid], now) do
          built
          |> Map.put(:files, merge_files(line_files(line), Map.get(files, built.fiber_id, [])))
          |> maybe_put(:options, line_options(line))
          |> maybe_put(:decisions, Map.get(decisions, thread.uid))
          |> maybe_put(:skeptic, Map.get(skeptic, thread.uid))
        end
      end)
      |> Enum.reject(&is_nil/1)
      |> Enum.group_by(& &1.kind)

    sorted = fn kinds ->
      kinds |> Enum.flat_map(&Map.get(items, &1, [])) |> Enum.sort_by(&{-&1.at, &1.fiber_id})
    end

    sorted.(["question", "blocked"]) ++
      sorted.(["said"]) ++
      sorted.(["running"]) ++ Enum.take(sorted.(["stopped", "finished"]), @recent_max)
  end

  @doc "The agents recent threads ran, each `%{agent, origin, model}`, most used first."
  @spec starts([map()], integer()) :: [
          %{agent: String.t(), origin: String.t(), model: String.t() | nil}
        ]
  def starts(threads, now) do
    for(
      %{fiber: %{"shuttle" => %{"agent" => agent} = block}, origin: origin, recency_ms: at} <-
        threads,
      is_binary(agent) and agent != "" and is_binary(origin) and now - at <= @starts_ms,
      do: {{agent, origin}, at, get_in(block, ["resolved", "agent", "model_name"])}
    )
    |> Enum.group_by(&elem(&1, 0))
    |> Enum.map(fn {pair, runs} -> {pair, length(runs), Enum.max_by(runs, &elem(&1, 1))} end)
    |> Enum.sort_by(fn {pair, count, {_pair, at, _model}} -> {-count, -at, pair} end)
    |> Enum.take(@starts_max)
    |> Enum.map(fn {{agent, origin}, _count, {_pair, _at, model}} ->
      %{agent: agent, origin: origin, model: model}
    end)
  end

  defp item(thread, line, newest, now) do
    last = text(newest) || plain(thread.fiber["outcome"])

    cond do
      thread.column in ["tempered", "discarded"] ->
        nil

      thread.turn == "question" ->
        ask = if Lifecycle.asking?(thread.fiber), do: thread.fiber["shuttle"]["ask"]
        asked_at = ask && Poller.iso_to_unix_ms(ask["at"])

        thread
        |> row("question", plain(ask && ask["text"]) || @prompt, asked_at || thread.recency_ms)
        |> Map.put(:answerable, ask != nil)

      thread.turn == "blocked" ->
        row(thread, "blocked", plain(thread.error) || @blocked, thread.recency_ms)

      line != nil ->
        thread
        |> row("said", said_text(line) || last, line["timestamp"])
        |> Map.put(:clear, "clear:#{thread.uid}:#{line["timestamp"]}")

      thread.turn in @running ->
        row(thread, "running", last, thread.recency_ms)

      thread.turn == "idle" and recent?(thread.recency_ms, now) ->
        row(thread, "stopped", last, thread.recency_ms)

      is_map(thread.fiber["shuttle"]) and recent?(closed_at(thread), now) ->
        row(thread, "finished", last, closed_at(thread))

      true ->
        nil
    end
  end

  defp row(thread, kind, text, at) do
    %{
      kind: kind,
      name: thread.title,
      text: text,
      at: at,
      fiber_id: thread.fiber_id,
      slug: thread.slug,
      origin: thread.origin,
      answerable: true,
      clear: nil
    }
  end

  defp newest_lines(records) do
    records
    |> Enum.filter(
      &(&1["kind"] in ["post", "closed"] and is_binary(&1["fiber"]) and
          is_integer(&1["timestamp"]) and not BoardFamily.stop?(&1) and
          not Board.from_person?(&1))
    )
    |> Enum.group_by(& &1["fiber"])
    |> Map.new(fn {uid, lines} -> {uid, Enum.max_by(lines, & &1["timestamp"])} end)
  end

  defp newest_files(sent) do
    sent
    |> Enum.sort_by(fn {_uid, _path, at} -> -at end)
    |> Enum.uniq_by(fn {uid, path, _at} -> {uid, path} end)
    |> Enum.group_by(&elem(&1, 0), fn {_uid, path, _at} ->
      %{name: Path.basename(path), path: path}
    end)
    |> Map.new(fn {uid, files} -> {uid, Enum.take(files, @files_max)} end)
  end

  defp closed_at(%{fiber: %{"status" => "closed", "closed_at" => at}}) when is_binary(at),
    do: Poller.iso_to_unix_ms(at)

  defp closed_at(_thread), do: nil

  defp recent?(at, now), do: is_integer(at) and now - at <= @recent_ms

  defp text(%{"text" => text}), do: plain(text)
  defp text(_record), do: nil

  defp said_text(line) do
    body = text(line)

    if Board.from_person?(line) do
      from =
        case get_in(line, ["by", "label"]) do
          label when is_binary(label) and label != "" -> label
          _ -> PersonPosts.display(get_in(line, ["by", "person"]))
        end

      if body, do: "#{from}: #{body}", else: from
    else
      body
    end
  end

  defp line_files(%{"files" => files}) when is_list(files) do
    for path <- files, is_binary(path) and path != "", do: %{name: Path.basename(path), path: path}
  end

  defp line_files(_line), do: []

  defp line_options(%{"options" => options}) when is_list(options) and options != [], do: options
  defp line_options(_line), do: nil

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, key, value), do: Map.put(map, key, value)

  defp merge_files(attached, sent) do
    (attached ++ sent)
    |> Enum.uniq_by(& &1.path)
    |> Enum.take(@files_max)
  end

  # Rex shows a row as it is, so the marks of Markdown would only be in the way.
  defp plain(text) when is_binary(text) do
    text
    |> String.replace(~r/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/u, "\\1")
    |> String.replace(~r/!?\[([^\]]*)\]\([^)\s]*\)/u, "\\1")
    |> String.replace(~r/^\#{1,6}\s+/mu, "")
    |> String.replace(~r/\*\*|`/u, "")
    |> String.trim()
    |> case do
      "" -> nil
      plain -> plain
    end
  end

  defp plain(_text), do: nil
end
