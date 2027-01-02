defmodule Shuttle.Harness.Pi do
  @moduledoc """
  Pi. Its conversation id is reported after launch, by the session file it
  writes in the working directory's folder under the sessions root; the
  prompt is an argument and effort a `:level` suffix on the model. Its
  extension reports Stop when Pi settles; its transcript records no interrupt.
  """

  @behaviour Shuttle.Harness

  alias Shuttle.{Agents, HarnessPaths, TranscriptUsage}

  @impl true
  def name, do: "pi"
  @impl true
  def ledger_name, do: "pi"
  @impl true
  def binary, do: "pi"
  @impl true
  def idle_signal?, do: true
  @impl true
  def interrupts?, do: false
  @impl true
  def receiver_succession?, do: true
  @impl true
  def resume_fallback, do: :recapture
  @impl true
  def identity, do: "reported"
  @impl true
  def takes_paste?, do: false
  @impl true
  def submits_at_once?, do: false
  @impl true
  def composer(screen), do: Shuttle.Terminal.Composer.ruled(screen, "", labeled_top?: true)

  # Never stdin: piped stdin switches pi from interactive to print mode, so the
  # prompt is the positional `[messages...]` argument.
  @impl true
  def launch_command(agent, prompt, _opts),
    do: "#{agent.wrapper} #{flags(agent)} #{Agents.shell_escape(prompt)}"

  # A UUID prefix is enough for `--session`.
  @impl true
  def resume_command(agent, session_id, prompt, _opts) do
    base = "#{agent.wrapper} #{flags(agent)} --session #{Agents.shell_escape(session_id)}"
    if prompt == "", do: base, else: "#{base} #{Agents.shell_escape(prompt)}"
  end

  # `--approve` trusts the project for this run: whoever chose the project_dir
  # already did, and Pi's first-visit question would hold the prompt unread.
  defp flags(agent) do
    model =
      case {agent.model, Agents.effort(agent)} do
        {model, effort} when is_binary(model) and is_binary(effort) -> "#{model}:#{effort}"
        {model, _} -> model
      end

    "--approve #{Agents.flags(agent, model: model)}"
  end

  # Candidates are sorted newest first by their ISO-stamped basenames; the
  # first line is a `session` header naming the id, cwd and start time.
  @impl true
  def find_session(work_dir, dispatched_after, opts) do
    dir = HarnessPaths.pi_sessions_dir(work_dir)

    case Shuttle.FS.ls(dir) do
      {:ok, files} -> files |> Enum.sort(:desc) |> Enum.map(&Path.join(dir, &1))
      {:error, _} -> []
    end
    |> Shuttle.Harness.scan_session_files(&header/1, work_dir, dispatched_after, opts)
  end

  defp header(%{"type" => "session"} = event), do: {:ok, event}
  defp header(_), do: :error

  @impl true
  def transcript_root(opts), do: HarnessPaths.pi_sessions_root(opts)

  @impl true
  def transcript_globs(session, opts),
    do: [Path.join(HarnessPaths.pi_sessions_root(opts), "*/*#{session}.jsonl")]

  @impl true
  def usage_entries(%{"type" => type} = record) when type in ["compaction", "context_edit"],
    do: [TranscriptUsage.reset(record, nil)]

  def usage_entries(%{"type" => "message", "message" => %{"role" => "assistant"} = message} = r) do
    case message do
      %{"stopReason" => reason} when reason in ["error", "aborted"] ->
        []

      %{"usage" => %{} = u} ->
        context = TranscriptUsage.sum([u["input"], u["cacheRead"], u["cacheWrite"]])

        [
          %{
            kind: :usage,
            at: TranscriptUsage.time(r),
            context: context,
            cached: TranscriptUsage.count(u["cacheRead"])
          }
        ]

      _ ->
        []
    end
  end

  def usage_entries(_record), do: []

  @impl true
  def turn_record(_record), do: nil

  @impl true
  def tasks(_session, _previous, _opts), do: {[], %{}}

  @impl true
  def transcript_cwd(path),
    do: Shuttle.Transcript.head_values(path, ["cwd"]) |> Enum.find(&is_binary/1)

  # A Pi launch whose provider sign-in has expired writes a session file and
  # one assistant record with `stopReason: "error"`, empty content, and zero
  # tokens. Classify turns at or after `started_at` (with 5s clock tolerance)
  # so a failed first turn is retried as unbegun rather than sitting Waiting.
  @impl true
  def first_turn_status(session, %DateTime{} = started_at, opts) when is_binary(session) do
    earliest = DateTime.add(started_at, -5, :second)

    paths =
      session
      |> transcript_globs(opts)
      |> Enum.flat_map(&Shuttle.FS.wildcard/1)

    case paths do
      [] ->
        :unknown

      [path | _] ->
        case Shuttle.FS.read(path) do
          {:ok, body} -> classify_first_turn(body, earliest)
          _ -> :unknown
        end
    end
  end

  def first_turn_status(_session, _started_at, _opts), do: :unknown

  defp classify_first_turn(body, earliest) do
    body
    |> String.split("\n", trim: true)
    |> Enum.reduce_while(:unknown, fn line, acc ->
      case decode_assistant(line) do
        nil ->
          {:cont, acc}

        {record, msg} ->
          cond do
            not zero_token_error?(msg) ->
              # Any non-error / non-zero-token assistant turn anywhere in the
              # transcript means this conversation already began in an earlier turn.
              {:halt, :begun}

            record_at_or_after?(record, earliest) ->
              {:cont, {:failed, error_reason(msg)}}

            true ->
              {:cont, acc}
          end
      end
    end)
  end

  defp decode_assistant(line) do
    if String.contains?(line, ~s("role":"assistant")) do
      case Jason.decode(line) do
        {:ok, %{"type" => "message", "message" => %{"role" => "assistant"} = msg} = record} ->
          {record, msg}

        _ ->
          nil
      end
    end
  end

  defp record_at_or_after?(%{"timestamp" => stamp}, earliest) when is_binary(stamp) do
    case DateTime.from_iso8601(stamp) do
      {:ok, at, _} -> DateTime.compare(at, earliest) != :lt
      _ -> true
    end
  end

  defp record_at_or_after?(_record, _earliest), do: true

  defp zero_token_error?(%{"stopReason" => "error"} = msg) do
    empty_content? = msg["content"] in [nil, [], ""]
    empty_content? and zero_tokens?(msg["usage"])
  end

  defp zero_token_error?(_msg), do: false

  defp zero_tokens?(nil), do: true

  defp zero_tokens?(%{} = usage) do
    Enum.all?(~w(input output cacheRead cacheWrite totalTokens), fn key ->
      (usage[key] || 0) == 0
    end)
  end

  defp zero_tokens?(_), do: false

  defp error_reason(%{"errorMessage" => msg}) when is_binary(msg) and msg != "" do
    msg |> String.trim() |> String.slice(0, 300)
  end

  defp error_reason(_), do: "first turn failed with zero tokens"
end
