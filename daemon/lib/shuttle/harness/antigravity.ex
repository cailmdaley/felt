defmodule Shuttle.Harness.Antigravity do
  @moduledoc """
  Google's Antigravity CLI (`agy`). It cannot be handed a conversation id, so
  the daemon reads the one it chose from agy's own files: the process holds
  `presence/<id>.lock` for the conversation it has open, and each conversation
  has a transcript under `brain/<id>/`. Hooks are no evidence here: agy runs
  none for a conversation it opened before Google's service answered with its
  feature flags. The prompt is `-i`'s argument, effort is the model slug's suffix
  (`gemini-4-neon-high`), and `--settings` answers the first-run questions for
  this session only. It reads `AGENTS.md`/`GEMINI.md`, not `CLAUDE.md`.
  """

  @behaviour Shuttle.Harness

  alias Shuttle.{Agents, EventStream, FileTail, HarnessPaths, TranscriptUsage, WorkerProcess}

  # The stream tail read for a conversation's session start.
  @events_tail_bytes 4_194_304

  @impl true
  def name, do: "antigravity"
  @impl true
  def ledger_name, do: "antigravity"
  @impl true
  def binary, do: "agy"
  @impl true
  def idle_signal?, do: true
  @impl true
  def interrupts?, do: false
  # A resumed conversation keeps its id in a new process and fires no
  # SessionStart, so its events join by id alone, as Codex's do.
  @impl true
  def receiver_succession?, do: false
  @impl true
  def resume_fallback, do: :none
  @impl true
  def identity, do: "reported"
  @impl true
  def takes_paste?, do: true
  @impl true
  def submits_at_once?, do: true
  @impl true
  def composer(screen) do
    Shuttle.Terminal.Composer.ruled(screen, ">",
      below_box?: &status_panel?/2,
      blocked_footer?: &modal_footer?/1
    )
  end

  # Active-items tray rows sit between full-width rules below the input box:
  # background commands/timers (`● [HH:MM:SS] ...`), subagents (`● Agent(...)`),
  # and swarms (`● Swarm(...) · alt+s board`, `✓ Swarm(...) · alt+x dismiss`,
  # `⚠ 5 members fai… · alt+s board · alt+x dismiss`). Narrow panes drop the
  # right-hand footer to `? for shortcuts`, so panel markers stand on their own.
  @tray_glyph ~r/^\s*[●○✓✗⚠⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s/u
  @tray_row ~r/^\s*(?:[●○✓✗⚠⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+(?:\[\d{2}:\d{2}:\d{2}\]\s|(?:Agent|Swarm|Workflow)\(|\d+\s+members?\s+fai|\S+\s+failed\b|Swarm\b)|Swarm\b.*(?:✓\s*done|\balt\+s\s+board\b|\balt\+x\s+dismiss\b))/u
  @tray_chrome ~r/\balt\+s\s+board\b|\balt\+x\s+dismiss\b/i
  @tray_footer ~r/\btask\(s\)|\/tasks\b|\bsubagents?\b|\/agents\b|\balt\+s\s+board\b|\balt\+x\s+dismiss\b/i

  defp status_panel?(panel, footer) do
    non_empty = for {text, _} <- panel, String.trim(text) != "", do: text

    case non_empty do
      [] ->
        false

      [first | _] ->
        not Enum.any?(non_empty, &(&1 =~ ~r/^\s*[>!]/)) and
          (first =~ @tray_row or
             (first =~ @tray_glyph and
                (Enum.any?(non_empty, &(&1 =~ @tray_chrome)) or
                   Enum.any?(footer, fn {text, _} -> text =~ @tray_footer end))))
    end
  end

  # An interactive menu drawn under the bottom rule (such as the quota-limit
  # picker) takes Enter itself even while the dimmed input box stays visible
  # above it; refuse to read the box as empty until the menu is closed.
  defp modal_footer?(footer) do
    Enum.any?(footer, fn {text, _} ->
      text =~ ~r/^\s*Quota limit reached\b/i or
        text =~ ~r/\bKeyboard:.*\b(?:enter|esc)\b/i or
        text =~ ~r/↑\/↓\s+navigate\b.*\b(?:enter|esc)\b/iu
    end)
  end
  # At its quota limit agy ends the turn on a menu with "Add AI credits"
  # selected, which a pasted message's Enter would choose. The menu stays after
  # the quota resets. Its footer must stand at the bottom of the screen, so the
  # same words quoted in a conversation are not a dialog.
  @impl true
  def dialog_answer(screen), do: if(quota_dialog(screen), do: [:escape], else: [])

  # The last line names the model in use, under the menu and under the prompt.
  @impl true
  def quota_stop(screen) do
    if footer = quota_dialog(screen) || quota_notice(screen),
      do: if(footer =~ ~r/Claude|GPT/, do: "claude_gpt", else: "gemini")
  end

  # Closing the menu leaves the notice as the last thing said, above the prompt
  # (and any status or swarm panel) and the footer.
  defp quota_notice(screen) do
    lines = screen |> Shuttle.Terminal.screen_tail() |> Enum.reject(&(&1 =~ ~r/^─+$/u))

    {said, prompt} =
      case Enum.find_index(Enum.reverse(lines), &(&1 =~ ~r/^>(?:\s|$)/)) do
        nil -> Enum.split(lines, -2)
        rev_idx -> Enum.split(lines, length(lines) - rev_idx - 1)
      end

    if List.last(said, "") =~ ~r/^Error ID: /i and
         said |> Enum.take(-8) |> Enum.any?(&(&1 =~ ~r/You've reached your .*quota limit/iu)),
       do: List.last(prompt)
  end

  defp quota_dialog(screen) do
    lines = Shuttle.Terminal.screen_tail(screen)
    footer = lines |> Enum.take(-3) |> Enum.join(" ")

    if Enum.any?(lines, &(&1 =~ ~r/^(?:>\s*)?(?:Add|Use) AI credits$|^Quota limit reached\b/i)) and
         footer =~ ~r/\besc\s+close\b/i,
       do: footer
  end

  @impl true
  def resume_args(session), do: ["--conversation", session]

  @impl true
  def launch_command(agent, prompt, opts),
    do: "#{agent.wrapper} #{flags(agent, opts)} -i #{Agents.shell_escape(prompt)}"

  @impl true
  def resume_command(agent, session_id, prompt, opts) do
    base =
      "#{agent.wrapper} #{flags(agent, opts)} --conversation #{Agents.shell_escape(session_id)}"

    if prompt == "", do: base, else: "#{base} -i #{Agents.shell_escape(prompt)}"
  end

  defp flags(agent, opts) do
    model =
      case {agent.model, Agents.effort(agent)} do
        {model, effort} when is_binary(model) and is_binary(effort) -> "#{model}-#{effort}"
        {model, _} -> model
      end

    "#{Agents.flags(agent, model: model)} --settings #{Agents.shell_escape(Jason.encode!(settings(opts)))}"
  end

  # Per-session settings, never written to agy's own settings file: no
  # alternate screen (the terminal backend keeps scrollback), the working
  # directory trusted, artifacts never held for review, and no feedback survey,
  # which draws over the prompt and reads as text the human has typed.
  defp settings(opts) do
    trusted = for dir <- [Keyword.get(opts, :work_dir)], is_binary(dir), do: dir

    Jason.OrderedObject.new([
      {"altScreenMode", "never"},
      {"trustedWorkspaces", trusted},
      {"artifactReviewPolicy", "always-proceed"},
      {"showFeedbackSurvey", false}
    ])
  end

  # The conversation the worker's own agy has open, else the newest whose first
  # line is this dispatch's prompt.
  @impl true
  def find_session(_work_dir, dispatched_after, opts) do
    exclude = Keyword.get(opts, :exclude, MapSet.new())

    with {:ok, id} <- open_conversation(opts),
         false <- MapSet.member?(exclude, id) do
      {:ok, id}
    else
      _ -> prompted_conversation(dispatched_after, opts[:fiber_id], exclude)
    end
  end

  @doc """
  Conversation IDs currently locked by running `agy` processes in `procs`,
  or `:unknown` when open files could not be read.
  """
  def locked_conversations(procs, runner \\ nil) when is_list(procs) do
    case agy_pids(procs) do
      [] ->
        MapSet.new()

      pids ->
        case locked(pids, runner) do
          ids when is_list(ids) -> MapSet.new(ids)
          :unknown -> :unknown
        end
    end
  end

  # agy keeps one lock, for the conversation on its screen: /clear and /resume
  # move it. A worker's descendants may include an agy of its own, whose
  # conversation another fiber's prompt or none began.
  @impl true
  def open_conversation(opts) do
    case is_binary(opts[:session]) and (opts[:procs] || WorkerProcess.scan(opts[:runner])) do
      {:ok, procs} ->
        # Finding a worker's processes reads the whole table; a known
        # conversation some agy still holds needs none of that. Callers
        # checking many workers pass `:locked` from `locked_conversations/2`
        # to share one process-table scan across all of them.
        known = opts[:known]

        if is_binary(known) and
             locked_member?(
               Keyword.get_lazy(opts, :locked, fn ->
                 locked_conversations(procs, opts[:runner])
               end),
               known
             ),
           do: {:ok, known},
           else: worker_conversation(procs, opts)

      _ ->
        :unknown
    end
  end

  defp agy_pids(procs) do
    for %{pid: pid, args: args} <- procs, args =~ ~r"^(\S*/)?agy(\s|$)", do: pid
  end

  defp locked_member?(%MapSet{} = set, known), do: MapSet.member?(set, known)
  defp locked_member?(list, known) when is_list(list), do: known in list
  defp locked_member?(_, _known), do: false

  defp locked(pids, runner) do
    case WorkerProcess.open_files(pids, runner) do
      {:ok, files} ->
        for path <- files,
            [_, id] <- [Regex.run(~r"/presence/([0-9a-f-]{36})\.lock$", path)],
            uniq: true,
            do: id

      :unknown ->
        :unknown
    end
  end

  defp worker_conversation(procs, opts) do
    with pids = WorkerProcess.descendant_pids(procs, opts[:session]),
         false <- Enum.empty?(pids),
         locked when is_list(locked) <- locked(pids, opts[:runner]) do
      begun = Enum.filter(locked, &transcript/1)

      case {begun, Enum.find(begun, &mentions?(&1, opts[:fiber_id]))} do
        {[], _} -> :none
        {_, id} when is_binary(id) -> {:ok, id}
        {[id], _} -> {:ok, id}
        _ -> :unknown
      end
    else
      _ -> :unknown
    end
  end

  defp prompted_conversation(dispatched_after, fiber_id, exclude) do
    since = DateTime.add(dispatched_after, -5, :second)
    root = transcript_root([])

    started =
      for {:ok, ids} <- [Shuttle.FS.ls(root)],
          id <- ids,
          not MapSet.member?(exclude, id),
          path = transcript(id),
          {:ok, %{mtime: mtime}} <- [Shuttle.FS.stat(path)],
          NaiveDateTime.compare(NaiveDateTime.from_erl!(mtime), since) != :lt,
          {:ok, at} <- [started_at(path)],
          DateTime.compare(at, since) != :lt,
          mentions?(id, fiber_id),
          do: {DateTime.to_unix(at, :microsecond), id}

    case Enum.max(started, fn -> nil end) do
      {_, id} -> {:ok, id}
      nil -> :error
    end
  end

  # The first step's stamp comes before its text, so the head of the line is enough.
  defp started_at(path) do
    with {:ok, {:ok, head}} <- Shuttle.FS.open(path, [:read, :binary], &Shuttle.FS.read(&1, 512)),
         [_, stamp] <- Regex.run(~r/"created_at":"([^"]+)"/, head),
         {:ok, at, _} <- DateTime.from_iso8601(stamp) do
      {:ok, at}
    else
      _ -> :error
    end
  end

  defp transcript(id), do: Enum.find(transcript_globs(id, []), &Shuttle.FS.regular?/1)

  # This harness's session starts on the event stream, newest first: the live
  # file's tail, then (read only when the caller gets that far) the rotated
  # file's. Only lines naming a session start are decoded.
  defp session_starts do
    live = EventStream.default_events_file()

    [live, EventStream.rotated(live)]
    |> Stream.flat_map(fn path ->
      {lines, _whole?} = FileTail.last_lines(path, @events_tail_bytes)
      Enum.reverse(lines)
    end)
    |> Stream.filter(&String.contains?(&1, "session_start"))
    |> Stream.map(&EventStream.decode/1)
    |> Stream.filter(&match?(%{"type" => "session_start", "harness" => "antigravity"}, &1))
  end

  # Match only the conversation's initial prompt (line 1) so an orchestrator
  # mentioning a child fiber in a later turn or tool output cannot be claimed
  # by that child.
  defp mentions?(id, fiber_id),
    do: Shuttle.Harness.initial_prompt_names_fiber?("antigravity", id, fiber_id)

  @impl true
  def transcript_root(opts), do: HarnessPaths.antigravity_brain_root(opts)

  # The untruncated transcript first, the truncated copy when it stands alone.
  @impl true
  def transcript_globs(session, opts) do
    logs =
      Path.join([HarnessPaths.antigravity_brain_root(opts), session, ".system_generated", "logs"])

    [Path.join(logs, "transcript_full.jsonl"), Path.join(logs, "transcript.jsonl")]
  end

  # Empirical implicit prompt-cache survival for Gemini/Neon on Antigravity (~30 min).
  @cache_ttl_ms 1_800_000

  # A model step counts its fresh input and its cache reads apart.
  @impl true
  def usage_entries(
        %{"source" => "MODEL", "type" => "PLANNER_RESPONSE", "input_tokens" => input} = step
      ) do
    read = step["cache_read_tokens"]
    context = TranscriptUsage.sum([input, read || 0])

    [
      %{
        kind: :usage,
        at: TranscriptUsage.time(%{"timestamp" => step["created_at"]}),
        context: context,
        cached: TranscriptUsage.count(read),
        cache: if(is_number(context) and context > 0, do: %{ttl: @cache_ttl_ms}, else: nil)
      }
    ]
  end

  def usage_entries(_step), do: []

  @impl true
  def turn_record(_step), do: nil

  @impl true
  def tasks(_session, _previous, _opts), do: {[], %{}}

  # The transcript records no working directory; the conversation's session
  # start on the event stream does.
  @impl true
  def transcript_cwd(path) do
    id = path |> Path.dirname() |> Path.dirname() |> Path.dirname() |> Path.basename()

    Enum.find_value(session_starts(), fn
      %{"sessionId" => ^id, "cwd" => cwd} when is_binary(cwd) and cwd != "" -> cwd
      _ -> nil
    end)
  end
end
