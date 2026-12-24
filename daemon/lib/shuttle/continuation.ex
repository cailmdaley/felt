defmodule Shuttle.Continuation do
  @moduledoc """
  Worker-continuation signals, carried in the fiber's `shuttle:` frontmatter
  block — the substrate for clean-exit detection and resume-vs-fresh decisions.

  The runtime fields live under `shuttle.runtime` (nested, machine-managed),
  written at the two natural moments and read straight off the polled fiber map:

    * `shuttle.runtime.session_uuid` + `shuttle.runtime.dispatched_at`
      (+ `shuttle.runtime.run_id` for standing) — **written by the daemon at
      dispatch** (`write_dispatch/4`). The daemon holds the session UUID
      (claude: the `--session-id` it generated; codex/pi: scraped from the
      JSONL), so nothing is plumbed to the worker.
    * `shuttle.runtime.agent` — the agent that launch runs, written with them.
      A block that names no agent resumes in it (`Shuttle.AgentChoice`).
    * `shuttle.runtime.handed_off_at` — **written by the WORKER at clean exit**
      via `shuttle handoff`, and by human acceptance or force rearm in the
      same locked write as the status. The current run's exit verb distinguishes
      worker handoff from human rearm.

  The fields are **per-host by nature** but safe in git: only the owning host
  (`shuttle.host`) dispatches or resumes a fiber, so `session_uuid` is written
  and read by the same host; the git-sync to other hosts is inert (they ignore
  non-owned fibers). Reassigning `host` leaves the session's transcript on the
  old host, so the new owner finds none and starts fresh.

  ## Shuttle owns the nested write

  Shuttle updates `shuttle.runtime` through its YAML-aware writer. The daemon
  never edits the nested structure with text surgery; it shells `shuttle
  mark-runtime`. Writers here take a `runner`, the fiber's felt store, and its
  store-scoped id, instead of editing the `.md` directly.

  ## Reading: nested only

  Readers read ONLY `shuttle.runtime.<key>`. No code writes a flat runtime
  key, and reading one too would let a stale flat key shadow a
  since-written-but-since-cleared nested one. A fiber carrying only flat keys
  reads as having no continuation state (the safe default: absent
  `dispatched_at` treats as fresh).

  ## Continuation decision

  When a fiber's tmux session is gone, the daemon reads these fields off the
  freshly-polled fiber (`shuttle show -j` carries the whole `shuttle:` block):

    * `handed_off_at` present AND `handed_off_at >= dispatched_at` → **fresh**.
    * absent `dispatched_at` → treat as **fresh** (safe default).
    * otherwise (dispatched, no newer handoff) the session died without handing
      off. A transcript on this host that does not predate the dispatch →
      **resume `session_uuid`**; absent → **fresh**, naming the cut-off session.
      A transcript predating the dispatch belongs to a predecessor → **fresh**.

  A fresh `dispatched_at` at redispatch naturally supersedes a stale
  `handed_off_at` (the new dispatch is newer than the old handoff), so nothing
  needs clearing.

  Timestamps are **RFC3339 UTC**: the Elixir writer emits
  `DateTime.to_iso8601(DateTime.utc_now())` (`…Z`), the Go writer
  `time.Now().UTC().Format(time.RFC3339Nano)`; both parse identically via
  `DateTime.from_iso8601/1`, and the comparison is on the wire value, so
  sub-second precision is exact.
  """

  require Logger

  @doc """
  The transcript of `session` on this host, as `%{path, mtime}` (`mtime` a UTC
  `DateTime`), or `nil` when no harness here wrote one. One resolve through
  `Shuttle.Transcript.path/2` and one stat.
  """
  @spec transcript_stat(String.t(), keyword()) :: %{path: String.t(), mtime: DateTime.t()} | nil
  def transcript_stat(session, opts \\ []) when is_binary(session) do
    with path when is_binary(path) <- Shuttle.Transcript.path(session, opts),
         {:ok, %File.Stat{mtime: mtime}} <- Shuttle.FS.stat(path, time: :posix) do
      %{path: path, mtime: DateTime.from_unix!(mtime)}
    else
      _ -> nil
    end
  end

  @doc """
  True iff `transcript` was last written before the fiber's `dispatched_at`
  (compared to the second, the precision of a file mtime): the session id in
  the marker is not the one that dispatch launched. A codex/pi launch stamps
  `dispatched_at` at once but its own session id only when the scrape
  backfills it, so until then the marker still names the predecessor.
  """
  @spec predates_dispatch?(%{mtime: DateTime.t()} | nil, map()) :: boolean()
  def predates_dispatch?(%{mtime: %DateTime{} = mtime}, fiber) do
    case dispatched_at(fiber) do
      nil -> false
      dispatched -> DateTime.compare(mtime, DateTime.truncate(dispatched, :second)) == :lt
    end
  end

  def predates_dispatch?(_transcript, _fiber), do: false

  # ── readers (pure, over the polled fiber map) ────────────────────────────────

  # The `shuttle:` block of a polled fiber map, or `%{}` when absent.
  defp shuttle_block(fiber) when is_map(fiber) do
    case Map.get(fiber, "shuttle") do
      block when is_map(block) -> block
      _ -> %{}
    end
  end

  @doc "A dispatch stamp or harness identity is evidence of a prior launch, even before UUID capture."
  def launch_evidence?(fiber) do
    block = shuttle_block(fiber)

    Enum.any?(["dispatched_at", "session_uuid"], fn field ->
      case runtime_field(block, field) do
        value when is_binary(value) and value != "" -> true
        _ -> false
      end
    end)
  end

  @doc "`shuttle.runtime.dispatched_at` as a `DateTime`, or `nil`."
  @spec dispatched_at(map()) :: DateTime.t() | nil
  def dispatched_at(fiber),
    do: fiber |> shuttle_block() |> runtime_field("dispatched_at") |> parse_iso()

  @doc "`shuttle.runtime.handed_off_at` as a `DateTime`, or `nil`."
  @spec handed_off_at(map()) :: DateTime.t() | nil
  def handed_off_at(fiber),
    do: fiber |> shuttle_block() |> runtime_field("handed_off_at") |> parse_iso()

  @doc """
  `shuttle.runtime.run_id` as a string, or `nil` when absent/empty. Stamped by
  the daemon at dispatch; an ad-hoc (force-dispatched extra) run carries an
  `adhoc-<ms>` id (`StandingRole.ad_hoc_run_id/1`), a scheduled run a cron
  timestamp label.
  """
  @spec run_id(map()) :: String.t() | nil
  def run_id(fiber) do
    case fiber |> shuttle_block() |> runtime_field("run_id") do
      id when is_binary(id) and id != "" -> id
      _ -> nil
    end
  end

  @doc """
  The resumable session UUID — `shuttle.runtime.session_uuid`, or `nil` when
  absent/empty. The sole structured home for the resume id.
  """
  @spec resumable_session_id(map()) :: String.t() | nil
  def resumable_session_id(fiber) do
    case fiber |> shuttle_block() |> runtime_field("session_uuid") do
      uuid when is_binary(uuid) and uuid != "" -> uuid
      _ -> nil
    end
  end

  @doc """
  True iff the worker handed off cleanly since the last dispatch: `handed_off_at`
  exists and is `>= dispatched_at`. The autonomous fresh signal.

  Defaults to clean (true) when there is no `dispatched_at` — uncertainty never
  forces a surprising mid-transcript resume. With a `dispatched_at` but no newer
  `handed_off_at` → false: the session ended without a handoff, and the
  dispatcher weighs its transcript (`Dispatcher.check_resume_intent/2`).
  """
  @spec clean_handoff_since_dispatch?(map()) :: boolean()
  def clean_handoff_since_dispatch?(fiber) do
    case dispatched_at(fiber) do
      nil ->
        true

      dispatch_dt ->
        case handed_off_at(fiber) do
          nil -> false
          handoff_dt -> DateTime.compare(handoff_dt, dispatch_dt) != :lt
        end
    end
  end

  @doc """
  True when durable runtime markers identify an interrupted worker whose
  conversation transcript is present on this host.

  A re-homed constitution still carries the old host's `session_uuid` and
  `dispatched_at` with no local transcript, so it is not restorable here and
  starts fresh instead of looping on an unopenable session. Presence alone is
  checked (not mtime vs `dispatched_at`) so a quietly restored idle worker that
  never took a new turn before a second reboot is still restored rather than
  abandoned.

  Options:
    * `:transcript` — `fn session_id -> %{path, mtime} | nil end`, the
      transcript lookup (default `&transcript_stat/1`).
  """
  @spec restoration?(map(), keyword()) :: boolean()
  def restoration?(fiber, opts \\ []) do
    lookup = Keyword.get(opts, :transcript, &transcript_stat/1)

    with false <- clean_handoff_since_dispatch?(fiber),
         session_id when is_binary(session_id) <- resumable_session_id(fiber),
         %{} <- lookup.(session_id) do
      true
    else
      _ -> false
    end
  end

  # Nested-only. A non-map `runtime:` (degenerate/null) reads as absent —
  # no flat fallback (see the moduledoc's "Reading: nested only" section).
  defp runtime_field(shuttle, key) do
    case shuttle do
      %{"runtime" => runtime} when is_map(runtime) -> Map.get(runtime, key)
      _ -> nil
    end
  end

  # ── writers (shell `shuttle mark-runtime`) ──────────────────────────────

  @doc """
  Stamp the dispatch runtime fields into a fiber's `shuttle.runtime` block:
  `{session_uuid, dispatched_at, run_id, agent}`, by shelling
  `shuttle -C <felt_store> mark-runtime`. `fiber_id` is the id scoped to
  `felt_store` — the same pair the dispatch read the fiber with — so Shuttle
  resolves it from that store.

  `dispatched_at` is set to now (RFC3339 UTC) unless the caller supplied one.
  `session_uuid` is passed on every dispatch. An unknown fresh UUID clears the
  predecessor, so no phase or resume identity is borrowed during capture. `run_id` is passed
  only when present (a plain oneshot omits it).

  Best-effort: a non-zero `shuttle` exit is logged, not raised, so it can
  never block dispatch. A missing `felt_store`/`fiber_id` is a no-op (the fiber then
  reads as a fresh dispatch — the safe default).
  """
  @spec write_dispatch(module(), String.t(), String.t(), map()) :: :ok | {:error, term()}
  def write_dispatch(runner, felt_store, fiber_id, fields)
      when is_binary(felt_store) and felt_store != "" and is_binary(fiber_id) and fiber_id != "" and
             is_map(fields) do
    flags =
      [{"--dispatched-at", Map.get(fields, :dispatched_at) || iso_now()}]
      |> Kernel.++([{"--session", Map.get(fields, :session_uuid) || ""}])
      |> add_flag("--run-id", Map.get(fields, :run_id))
      |> add_flag("--agent", Map.get(fields, :agent))

    mark_runtime(runner, felt_store, fiber_id, flags)
  end

  def write_dispatch(_runner, _felt_store, _fiber_id, _fields), do: :ok

  @doc """
  Backfill `shuttle.runtime.session_uuid` into an ALREADY-STAMPED marker,
  without touching `dispatched_at` (or `run_id`) — the codex/pi path, where
  `write_dispatch/4` already stamped the dispatch boundary synchronously at
  launch and the session UUID is only scraped from the harness's JSONL
  afterward. Shells `shuttle mark-runtime --session <uuid>` with no
  `--dispatched-at` flag; `mark-runtime` only writes fields whose flag is
  present, so the boundary written at launch is left untouched.
  """
  @spec backfill_session_uuid(module(), String.t(), String.t(), String.t()) ::
          :ok | {:error, term()}
  def backfill_session_uuid(runner, felt_store, fiber_id, uuid)
      when is_binary(felt_store) and felt_store != "" and is_binary(fiber_id) and fiber_id != "" and
             is_binary(uuid) do
    mark_runtime(runner, felt_store, fiber_id, [{"--session", uuid}])
  end

  def backfill_session_uuid(_runner, _felt_store, _fiber_id, _uuid), do: :ok

  @doc """
  Stamp `shuttle.runtime.handed_off_at = now` — the clean-exit / human-re-arm
  signal — by shelling `shuttle mark-runtime --handed-off-at`
  (`-C felt_store`). The worker's own exit uses `shuttle handoff`; standing
  lifecycle transitions use `LifecycleStore` to write status and conclusion
  atomically. This helper stamps only the runtime conclusion.
  """
  @spec mark_handed_off(module(), String.t(), String.t()) :: :ok | {:error, term()}
  def mark_handed_off(runner, felt_store, fiber_id)
      when is_binary(felt_store) and felt_store != "" and is_binary(fiber_id) and fiber_id != "" do
    mark_runtime(runner, felt_store, fiber_id, [
      {"--handed-off-at", iso_now()},
      {"--thread-exit-verb", "rearmed"}
    ])
  end

  def mark_handed_off(_runner, _felt_store, _fiber_id), do: :ok

  # ── internals ────────────────────────────────────────────────────────────────

  # Shell `shuttle -C <felt_store> mark-runtime <fiber_id> <flags...>` through
  # the one audited write helper (`Shuttle.CLI`). `flags` is a list of
  # `{flag, value}` pairs, already filtered to non-empty. Shuttle resolves its
  # own host from local state, so no `--host` override is passed; see
  # `Shuttle.CLI`'s moduledoc.
  defp mark_runtime(runner, felt_store, fiber_id, flags) do
    args = Enum.flat_map(flags, fn {f, v} -> [f, v] end)

    case Shuttle.CLI.run_lifecycle("mark-runtime", fiber_id, args,
           runner: runner,
           felt_store: felt_store
         ) do
      {:ok, _output} ->
        :ok

      {:command_error, status, output} ->
        reason = "shuttle mark-runtime exited #{status}: #{String.trim(to_string(output))}"
        Logger.warning("Continuation: #{reason} (fiber=#{fiber_id}, store=#{felt_store})")
        {:error, reason}

      {:error, reason} ->
        Logger.warning(
          "Continuation: shuttle mark-runtime raised #{inspect(reason)} " <>
            "(fiber=#{fiber_id}, store=#{felt_store})"
        )

        {:error, reason}
    end
  end

  # Append a `{flag, value}` pair for an OPTIONAL field: only when the caller
  # supplied a non-nil, non-empty value. Keeps `--session` / `--run-id` off the
  # command line when there is nothing to write.
  defp add_flag(flags, _flag, value) when value in [nil, ""], do: flags
  defp add_flag(flags, flag, value) when is_binary(value), do: flags ++ [{flag, value}]
  defp add_flag(flags, flag, value), do: flags ++ [{flag, to_string(value)}]

  defp iso_now, do: DateTime.to_iso8601(DateTime.utc_now())

  defp parse_iso(value) when is_binary(value) do
    case DateTime.from_iso8601(value) do
      {:ok, dt, _offset} -> dt
      _ -> nil
    end
  end

  defp parse_iso(_), do: nil
end
