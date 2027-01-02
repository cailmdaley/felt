defmodule Shuttle.Harness do
  @moduledoc """
  The verbs the daemon calls on an agent harness, one module per harness.

  What a harness *is* — how its identity is learned, how messages reach it,
  whether it reports idle — is the Go registry's table of facts
  (`internal/harness`), carried on every resolved agent record under
  `"harness"`. Each module also answers the facts the daemon needs by name
  (`identity/0`, `idle_signal?/0`, ...), for a site that holds only a
  harness's name (a session-ledger row, an event-stream line) or a record
  without facts; the conformance test holds those answers to the Go table.
  What a harness *does* lives here too: the command lines that launch and
  resume it, and the readers of its transcript.

  `daemon/test/fixtures/harnesses/` is the conformance fixture set: the Go
  table and, per harness, a fixed agent record with its expected command lines
  and a recorded transcript with what each reader makes of it. Both suites
  run every module against it. `docs/dev/harnesses.md` describes the contract.
  """

  @type agent :: Shuttle.Agents.agent_record()

  @doc "The canonical name, as agent records' `cli` and addresses spell it."
  @callback name() :: String.t()
  @doc "The spelling session-ledger rows and event-stream lines use."
  @callback ledger_name() :: String.t()
  @doc "The executable a record without a wrapper runs."
  @callback binary() :: String.t()

  @doc """
  The shell command that starts a conversation with `prompt` as its first
  turn. `opts`: `:session_id` (a conversation id the harness takes up front)
  and `:work_dir`.
  """
  @callback launch_command(agent(), String.t(), keyword()) :: String.t()
  @doc "The shell command that reopens conversation `session_id`, with `prompt` as the next turn when it is not blank."
  @callback resume_command(agent(), String.t(), String.t(), keyword()) :: String.t()

  @doc """
  Finds the conversation a worker launched at `dispatched_after` in `work_dir`
  started, for a harness whose identity is reported after launch: `{:ok, id}`,
  or `:error` until it can be found. `opts` carries `:fiber_id`.
  """
  @callback find_session(String.t(), DateTime.t(), keyword()) :: {:ok, String.t()} | :error

  @doc "Usage entries in one decoded transcript record (`Shuttle.TranscriptUsage`)."
  @callback usage_entries(map()) :: [map()]
  @doc """
  Whether one decoded transcript record moves the turn: `{:interrupted, id,
  at_ms}` when the human interrupted it, `:other` for any other turn record,
  nil for a record that says nothing about the turn (`Shuttle.InterruptWatcher`).
  """
  @callback turn_record(map()) :: {:interrupted, String.t(), integer()} | :other | nil
  @doc "The conversation's own task list and the cursor for the next read (`read_tasks/4`)."
  @callback tasks(String.t(), map(), keyword()) :: {[map()], map()}
  @doc "The working directory a transcript at `path` records (`Shuttle.SessionResume`)."
  @callback transcript_cwd(String.t()) :: String.t() | nil
  @doc "The root of the harness's transcript tree (`Shuttle.HarnessPaths`)."
  @callback transcript_root(keyword()) :: String.t()
  @doc "Wildcards for conversation `session`'s transcript, the preferred file first."
  @callback transcript_globs(String.t(), keyword()) :: [String.t()]

  @doc "Whether the hooks report the human's turn: what pulse and idle-only wakes need."
  @callback idle_signal?() :: boolean()
  @doc "Whether `turn_record/1` can read the human's interrupt from the transcript."
  @callback interrupts?() :: boolean()
  @doc """
  Whether one receiver process carries one conversation at a time, so a new
  receiver's session start succeeds the old one (`Shuttle.SessionBinding`).
  """
  @callback receiver_succession?() :: boolean()
  @doc """
  What a failed resume falls back to: `:fresh` (a new conversation under the
  same assigned id), `:recapture` (a new conversation whose id is captured
  again), or `:none` (the worker stays visibly blocked).
  """
  @callback resume_fallback() :: :fresh | :recapture | :none
  @doc "How the conversation id is learned: `\"assigned\"` at launch or `\"reported\"` after it."
  @callback identity() :: String.t()
  @doc "Whether a message reaches an idle worker typed into its terminal (`/api/v1/sessions/input`)."
  @callback takes_paste?() :: boolean()
  @doc """
  Whether an Enter written together with a paste submits it. Some terminal
  programs read an Enter that close to a paste as a new line; true only for a
  harness seen to submit.
  """
  @callback submits_at_once?() :: boolean()
  @doc """
  For a harness that takes pasted input, the argument pair a process resuming
  conversation `session` carries, by which the daemon finds a receiver no hook
  has registered yet (`/api/v1/sessions/receiver`).
  """
  @callback resume_args(String.t()) :: [String.t()]
  @doc """
  The keys that answer a startup prompt the harness stops at before its first
  turn, read from the bottom of its terminal `screen`, or `[]` when the screen
  shows none the daemon answers.
  """
  @callback startup_answer(String.t()) :: [:up | :down | :enter]
  @doc """
  The keys that close a dialog standing over an idle worker's composer, read
  from its terminal `screen` before a message is pasted, or `[]` when none does.
  """
  @callback dialog_answer(String.t()) :: [:escape]
  @doc """
  What the box the human types in holds, read from the terminal's styled
  `screen` before anything is pasted into it (`Shuttle.Terminal.Composer`).
  """
  @callback composer(String.t()) :: Shuttle.Terminal.Composer.t()
  @doc """
  The quota group (a `key` of `Shuttle.Quota`'s answer for this harness) whose
  limit ended the last turn, read from the terminal `screen`, or nil.
  """
  @callback quota_stop(String.t()) :: String.t() | nil
  @doc """
  The conversation the harness process under a worker's terminal has open now,
  for a harness whose files say so: `{:ok, id}` once it has a transcript,
  `:none` when the process is up and no open conversation has begun, `:unknown`
  when the processes do not say. `opts` carries `:session` (the terminal),
  `:fiber_id`, `:runner`, and when the caller has them, `:procs` and the
  conversation `:known` to be the worker's.
  """
  @callback open_conversation(keyword()) :: {:ok, String.t()} | :none | :unknown
  @doc """
  Inspect a session's transcript for whether its first turn since `started_at`
  succeeded (`:begun`), failed with zero tokens (`{:failed, reason}`), or has
  no assistant record yet (`:unknown`). Implemented by harnesses whose failed
  first turn still writes a session file (such as Pi).
  """
  @callback first_turn_status(String.t(), DateTime.t(), keyword()) ::
              :begun | {:failed, String.t()} | :unknown
  @optional_callbacks resume_args: 1,
                      startup_answer: 1,
                      dialog_answer: 1,
                      quota_stop: 1,
                      open_conversation: 1,
                      first_turn_status: 3

  @modules [
    Shuttle.Harness.Claude,
    Shuttle.Harness.Codex,
    Shuttle.Harness.Pi,
    Shuttle.Harness.Antigravity
  ]

  @doc "Every harness module."
  def modules, do: @modules

  @doc "The module for a canonical or ledger spelling, or nil."
  @spec module(String.t() | nil) :: module() | nil
  def module(name) when is_binary(name),
    do: Enum.find(@modules, &(&1.name() == name or &1.ledger_name() == name))

  def module(_), do: nil

  @doc "Normalize a known ledger or registry spelling to its canonical name; unknown names pass through."
  @spec normalize(String.t()) :: String.t()
  def normalize(name) when is_binary(name) do
    case module(name) do
      nil -> name
      mod -> mod.name()
    end
  end

  @doc "The ledger spelling of a known harness, or nil."
  @spec ledger_name(String.t() | nil) :: String.t() | nil
  def ledger_name(name) do
    case module(name) do
      nil -> nil
      mod -> mod.ledger_name()
    end
  end

  @doc "True when name is a spelling of one of Shuttle's harnesses."
  @spec supported?(term()) :: boolean()
  def supported?(name), do: module(name) != nil

  @doc "Whether the named harness's processes show which conversation they have open."
  def shows_conversation?(name) do
    mod = module(name)
    mod != nil and Code.ensure_loaded?(mod) and function_exported?(mod, :open_conversation, 1)
  end

  @doc "The named harness's `c:open_conversation/1`; `:unknown` for one that does not show it."
  def open_conversation(name, opts),
    do: if(shows_conversation?(name), do: module(name).open_conversation(opts), else: :unknown)

  @doc "Whether the named harness inspects transcripts for zero-token first-turn errors."
  def checks_first_turn?(name) do
    mod = module(name)
    mod != nil and Code.ensure_loaded?(mod) and function_exported?(mod, :first_turn_status, 3)
  end

  @doc "The named harness's `c:first_turn_status/3`; `:unknown` when unimplemented."
  def first_turn_status(name, session, started_at, opts \\ []) do
    if checks_first_turn?(name) and is_binary(session) and match?(%DateTime{}, started_at),
      do: module(name).first_turn_status(session, started_at, opts),
      else: :unknown
  end

  @doc "Whether the named harness reports the human's turn; false for an unknown one."
  def idle_signal?(name), do: call(name, :idle_signal?, [], false)

  @doc """
  The id in the first of `paths` whose header (its first line, as `header`
  reads it) names `work_dir` and a start no earlier than five seconds before
  the dispatch, and whose opening prompt carries the dispatch's fiber line
  (`opts[:fiber_id]`), so concurrent workers sharing a checkout cannot borrow
  one another's identity. The prompt lands about a second after the header, so
  the caller retries.
  """
  @spec scan_session_files(
          [String.t()],
          (map() -> {:ok, map()} | :error),
          String.t(),
          DateTime.t(),
          keyword()
        ) ::
          {:ok, String.t()} | :error
  def scan_session_files(paths, header, work_dir, dispatched_after, opts) do
    fiber_id = Keyword.fetch!(opts, :fiber_id)
    exclude = Keyword.get(opts, :exclude, MapSet.new())
    earliest = DateTime.add(dispatched_after, -5, :second)

    Enum.find_value(paths, :error, fn path ->
      with [first | _] = lines <- opening_lines(path),
           {:ok, record} <- Jason.decode(first),
           {:ok, %{"cwd" => cwd, "timestamp" => stamp, "id" => id}}
           when is_binary(cwd) and is_binary(stamp) and is_binary(id) and id != "" <-
             header.(record),
           false <- MapSet.member?(exclude, id),
           {:ok, started_at, _} <- DateTime.from_iso8601(stamp),
           true <- same_directory?(cwd, work_dir),
           true <- DateTime.compare(started_at, earliest) != :lt,
           true <- lines |> opening_prompt(2) |> names_fiber?(fiber_id) do
        {:ok, id}
      else
        _ -> nil
      end
    end)
  end

  @doc """
  Whether `content` carries the dispatch prompt's line for `fiber_id`, the id
  whole: `Fiber: a/b` ends at whitespace, a JSON escape's backslash (`\\n` in
  an encoded transcript), a quote, a sentence's closing `.`, or the end. So
  `a/b` does not match the prompt of a concurrently started `a/b-review`,
  `a/b.c` or `a/bé`.
  """
  @spec names_fiber?(String.t(), String.t()) :: boolean()
  def names_fiber?(content, fiber_id),
    do: Regex.match?(~r/Fiber: #{Regex.escape(fiber_id)}\.?(?=[\s\\"]|$)/u, content)

  # Pi's file opens with its header, the model, the thinking level and a system
  # prompt of up to some 60 kB before the first user message.
  @opening_bytes 262_144
  @opening_lines 10

  defp opening_lines(path) do
    case Shuttle.FS.open(path, [:read, :binary], &Shuttle.FS.read(&1, @opening_bytes)) do
      {:ok, {:ok, head}} -> head |> String.split("\n") |> Enum.take(@opening_lines)
      _ -> []
    end
  end

  # The first user message, where a record names its role; else the first `count`
  # lines, which hold the prompt in the harnesses that write no preamble.
  defp opening_prompt(lines, count) do
    Enum.find(lines, fn line ->
      match?({:ok, %{"message" => %{"role" => "user"}}}, Jason.decode(line))
    end) || lines |> Enum.take(count) |> Enum.join("\n")
  end

  @doc """
  Whether `session`'s initial user prompt carries `Fiber: <fiber_id>`, reading
  only the head of the transcript (its first user message; where records name no
  role, line 1 for Antigravity and lines 1–2 for header-prefixed harnesses) so
  later tool output or subagent context cannot match and large transcripts are
  never read whole.
  """
  @spec initial_prompt_names_fiber?(String.t() | nil, String.t(), String.t()) :: boolean()
  def initial_prompt_names_fiber?(cli, session, fiber_id)
      when is_binary(session) and session != "" and is_binary(fiber_id) and fiber_id != "" do
    case module(cli) do
      nil ->
        false

      mod ->
        max_lines = if normalize(cli) == "antigravity", do: 1, else: 2

        session
        |> mod.transcript_globs([])
        |> Enum.flat_map(&Shuttle.FS.wildcard/1)
        |> Enum.any?(fn path ->
          path |> opening_lines() |> opening_prompt(max_lines) |> names_fiber?(fiber_id)
        end)
    end
  end

  def initial_prompt_names_fiber?(_cli, _session, _fiber_id), do: false

  @doc "Whether two working directories are the same once expanded and their symlinks resolved."
  def same_directory?(left, right) do
    Shuttle.HarnessPaths.real_path(Shuttle.Env.expand(left)) ==
      Shuttle.HarnessPaths.real_path(Shuttle.Env.expand(right))
  end

  @doc "Read one conversation's task list, returning its ordered tasks and the next read's cursor."
  def read_tasks(cli, session, previous \\ %{}, opts \\ []) do
    if Shuttle.Transcript.valid_session?(session),
      do: call(cli, :tasks, [session, previous, opts], {[], %{}}),
      else: {[], %{}}
  end

  @doc false
  def call(name, verb, args, default) do
    case module(name) do
      nil ->
        default

      mod ->
        if Code.ensure_loaded?(mod) and function_exported?(mod, verb, length(args)),
          do: apply(mod, verb, args),
          else: default
    end
  end
end
