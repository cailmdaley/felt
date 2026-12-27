defmodule Shuttle.Harness.Claude do
  @moduledoc """
  Claude Code. The daemon assigns the conversation id (`--session-id`), the
  prompt arrives on stdin, and effort is `--effort`. Its transcript is one
  JSONL file per conversation under the projects root, with task lists kept
  beside it in the tasks root.
  """

  @behaviour Shuttle.Harness

  alias Shuttle.{Agents, FeltStores, HarnessPaths, Realpath, TranscriptUsage}

  @statuses ~w(pending in_progress completed)

  @impl true
  def name, do: "claude"
  @impl true
  def ledger_name, do: "claude-code"
  @impl true
  def binary, do: "claude"
  @impl true
  def idle_signal?, do: true
  @impl true
  def interrupts?, do: true
  @impl true
  def receiver_succession?, do: true
  @impl true
  def resume_fallback, do: :fresh
  @impl true
  def identity, do: "assigned"
  @impl true
  def takes_paste?, do: false
  # Seen with 2.1.357, a one-line and a 30-line paste.
  @impl true
  def submits_at_once?, do: true
  @impl true
  def composer(screen), do: Shuttle.Terminal.Composer.ruled(screen, "❯")

  # Claude Code asks whether to trust a folder it has not been opened in, and
  # asks every time in the home folder, with "No, exit" selected; the human or
  # orchestrator who chose the project_dir already trusted it. The question's
  # wording varies between versions, so the dialog is known by its Yes option.
  @trust_option ~r/^(❯\s*)?(\d+[.)]\s*)?Yes, I trust this folder/u

  # The arrow keys from the selected option to Yes, then Enter. The dialog's
  # footer must follow both: a composer below a dialog scrolled away has the
  # last ❯ and no footer under it, so nothing is typed into it.
  @impl true
  def startup_answer(screen) do
    lines = Shuttle.Terminal.screen_tail(screen)
    yes = last_index(lines, &(&1 =~ @trust_option))
    selected = last_index(lines, &String.starts_with?(&1, "❯"))

    if yes && selected && confirm_below?(lines, max(yes, selected)) do
      arrow = if yes > selected, do: :down, else: :up
      List.duplicate(arrow, abs(yes - selected)) ++ [:enter]
    else
      []
    end
  end

  defp last_index(lines, match?) do
    lines
    |> Enum.with_index()
    |> Enum.reduce(nil, fn {line, i}, last -> if match?.(line), do: i, else: last end)
  end

  # Joined, so a footer wrapped by a narrow terminal still reads whole.
  defp confirm_below?(lines, index) do
    lines |> Enum.drop(index + 1) |> Enum.join(" ") |> String.downcase() =~ "enter to confirm"
  end

  # Claude may be a shell function sourced by bash -l, so the wrapper runs as
  # the script's command word. The prompt goes in on stdin.
  @impl true
  def launch_command(agent, prompt, opts) do
    session_flag =
      case Keyword.get(opts, :session_id) do
        nil -> ""
        id -> "--session-id #{Agents.shell_escape(id)} "
      end

    "#{agent.wrapper} #{session_flag}#{settings(agent, opts)}#{flags(agent)} <<< #{Agents.shell_escape(prompt)}"
  end

  @impl true
  def resume_command(agent, session_id, prompt, opts) do
    base =
      "#{agent.wrapper} #{settings(agent, opts)}#{flags(agent)} --resume #{Agents.shell_escape(session_id)}"

    if prompt == "", do: base, else: "#{base} <<< #{Agents.shell_escape(prompt)}"
  end

  # Settings for this session only. Ultracode is a setting beside the effort
  # level: `--effort ultracode` would start the session at xhigh.
  defp settings(agent, opts) do
    settings =
      store_dirs(opts)
      |> Map.merge(if agent[:ultracode] == true, do: %{"ultracode" => true}, else: %{})

    if settings == %{},
      do: "",
      else: "--settings #{Agents.shell_escape(Jason.encode!(settings))} "
  end

  # A project's `.felt` is usually a symlink into a store, and Claude Code stops
  # at a permission prompt, in auto mode too, for a shell command whose path
  # leads through a link out of its working directories. The stores are added as
  # working directories by settings for this session; `--add-dir` would ask at
  # every launch whether a directory never opened is trusted. Both spellings of
  # each store are named: Claude Code follows no link at a directory it is given.
  defp store_dirs(opts) do
    dirs =
      opts
      |> Keyword.get_lazy(:felt_stores, &FeltStores.configured_stores/0)
      |> Enum.flat_map(&[&1, real(&1)])
      |> Enum.uniq()

    if dirs == [], do: %{}, else: %{"permissions" => %{"additionalDirectories" => dirs}}
  end

  defp real(dir) do
    case Realpath.resolve(dir) do
      {:ok, path} -> path
      {:error, _} -> dir
    end
  end

  defp flags(agent) do
    effort = Agents.effort(agent)

    Agents.flags(agent,
      headless: agent[:headless] == true,
      effort: effort && "--effort #{Agents.shell_escape(effort)}"
    )
  end

  @impl true
  def find_session(_work_dir, _dispatched_after, _opts), do: :error

  @impl true
  def transcript_root(opts), do: HarnessPaths.claude_projects_root(opts)

  @impl true
  def transcript_globs(session, opts),
    do: [Path.join(HarnessPaths.claude_projects_root(opts), "*/#{session}.jsonl")]

  @impl true
  def usage_entries(%{"isSidechain" => true}), do: []

  def usage_entries(%{"type" => "system", "subtype" => "compact_boundary"} = record),
    do: [
      TranscriptUsage.reset(
        record,
        TranscriptUsage.count(record["compactMetadata"]["postTokens"])
      )
    ]

  # A `<synthetic>` record is Claude Code's own stand-in reply; no model read a prompt for it.
  def usage_entries(%{"type" => "assistant", "message" => %{"model" => "<synthetic>"}}), do: []

  def usage_entries(%{"type" => "assistant", "message" => %{"usage" => %{} = u}} = r) do
    read = u["cache_read_input_tokens"]
    write = u["cache_creation_input_tokens"]

    [
      %{
        kind: :usage,
        at: TranscriptUsage.time(r),
        context: TranscriptUsage.sum([u["input_tokens"], read, write]),
        cached: TranscriptUsage.count(read),
        cache: %{
          read: TranscriptUsage.count(read) || 0,
          write: TranscriptUsage.count(write) || 0,
          hour_write: TranscriptUsage.count(u["cache_creation"]["ephemeral_1h_input_tokens"]) || 0
        }
      }
    ]
  end

  def usage_entries(_record), do: []

  # The human's interrupt is a user entry whose text opens
  # `[Request interrupted by user`.
  @impl true
  def turn_record(%{"isSidechain" => true}), do: nil

  def turn_record(%{"type" => "user", "message" => %{"content" => content}} = record) do
    if interrupt_text?(content) and is_binary(record["uuid"]),
      do: Shuttle.InterruptWatcher.interrupted(record["uuid"], record["timestamp"]),
      else: :other
  end

  def turn_record(%{"type" => "assistant"}), do: :other
  def turn_record(_record), do: nil

  defp interrupt_text?(content) when is_binary(content),
    do: String.starts_with?(content, "[Request interrupted by user")

  defp interrupt_text?([%{"type" => "text", "text" => text} | _]), do: interrupt_text?(text)
  defp interrupt_text?(_content), do: false

  # Claude Code keeps a conversation's task list as one JSON file per task.
  @impl true
  def tasks(session, _previous, opts) do
    tasks =
      Path.join([HarnessPaths.claude_tasks_root(opts), session, "*.json"])
      |> Shuttle.FS.wildcard()
      |> Enum.flat_map(fn path ->
        with {:ok, bytes} <- Shuttle.FS.read(path),
             {:ok, %{"id" => id, "subject" => subject, "status" => status} = task} <-
               Jason.decode(bytes),
             true <- is_binary(id) and is_binary(subject) and status in @statuses do
          [
            %{
              id: id,
              subject: subject,
              status: status,
              activeForm: active_form(task["activeForm"])
            }
          ]
        else
          _ -> []
        end
      end)
      |> Enum.uniq_by(& &1.id)
      |> Enum.sort_by(&order(&1.id))

    {tasks, %{}}
  end

  defp active_form(text) when is_binary(text), do: text
  defp active_form(_), do: nil

  defp order(id) do
    case Integer.parse(id) do
      {n, ""} -> {0, n, id}
      _ -> {1, 0, id}
    end
  end

  # The first cwd whose project-directory name is the transcript's own: a
  # conversation that changed directory records others later.
  @impl true
  def transcript_cwd(path) do
    slug = path |> Path.dirname() |> Path.basename()

    Shuttle.Transcript.head_values(path, ["cwd"])
    |> Enum.find(fn cwd -> is_binary(cwd) and slug(cwd) == slug end)
  end

  @doc "Claude Code's project-directory name for a working directory."
  def slug(cwd), do: String.replace(cwd, ~r/[^A-Za-z0-9]/, "-")
end
