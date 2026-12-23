defmodule Shuttle.WorkerProcess do
  @moduledoc """
  Worker liveness from the process table: the worker is its processes, and
  tmux is only a view onto them.

  tmux answers "is the session there?" by connecting to its server's socket
  (`/tmp/tmux-<uid>/default`). When that socket file is deleted while the
  server lives, every tmux command answers "no server running" although every
  worker is still running under the orphaned server. Read as death, that
  answer resumes each fiber onto the transcript its live worker still holds —
  two harness processes interleaving one conversation in one worktree. This
  module is how the daemon tells the two apart.

  Holder evidence starts with the process table of the daemon's own uid
  (`/proc` on Linux, `ps` elsewhere):

    * **The run script.** Every tmux session the daemon starts runs
      `bash -l <tmp>/shuttle-run-<session>.<n>.sh` (`script_path/1`). The
      script never `exec`s, so that bash — and the path in its argv — lives as
      long as the worker does. The process table alone therefore names every
      session with a live worker, across daemon restarts and with no daemon
      state (`session_process/2`, `sessions/1`). tmux session names never
      contain `.` (tmux rewrites it), so `<session>.<n>` parses unambiguously.
    * **The harness session id.** A worker's harness carries its session
      uuid as an argv token (`claude --session-id <uuid>`, `claude --resume
      <uuid>`, `codex resume <uuid>`, `pi --session <uuid>`), so
      `holder/2` finds whichever process holds a transcript open — including a
      worker whose run script predates the naming above.
    * **The hook receiver.** A local live receiver registration binds fresh
      embedded Codex argv to its session only when its start token matches a
      kernel lifetime observation through `shuttle process-identity`.

  A scan that fails (non-zero exit, timeout, no uid) is `{:error, :unknown}`.
  `Shuttle.Terminal` retains assignments with launch evidence on uncertainty;
  it does not infer a worker's existence from a failed scan.
  """

  require Logger

  @type proc :: %{pid: integer(), ppid: integer(), args: String.t()}

  @script_prefix "shuttle-run-"
  @scan_timeout_ms 10_000
  @warn_every_ms 600_000
  @session_flags ["--resume", "--session-id", "--session", "resume", "--conversation"]

  @doc """
  A fresh run-script path for tmux session `session`:
  `<tmp>/shuttle-run-<session>.<n>.sh`.
  """
  @spec script_path(String.t()) :: String.t()
  def script_path(session) when is_binary(session) do
    Path.join(
      System.tmp_dir() || "/tmp",
      "#{@script_prefix}#{session}.#{:binary.decode_unsigned(:crypto.strong_rand_bytes(12))}.sh"
    )
  end

  @doc """
  The processes of this daemon's uid. On Linux the daemon walks `/proc`
  itself; elsewhere `ps -ww -o pid=,ppid=,args= -U <uid>`. `ps` walks every
  process on the host, which on a loaded shared login node outlasts its
  timeout. `{:error, :unknown}` when the scan cannot answer.
  """
  @spec scan(module()) :: {:ok, [proc()]} | {:error, :unknown}
  def scan(runner) do
    with {:ok, uid} <- own_uid(),
         {:ok, procs} <- scan_as(runner, uid) do
      {:ok, procs}
    else
      failure ->
        warn_once(:scan_failed, fn ->
          "Process scan failed (#{inspect(failure)}); tmux absence is read as " <>
            "uncertain, so no worker is declared dead or resumed on it"
        end)

        {:error, :unknown}
    end
  end

  defp scan_as(runner, uid) do
    root = Shuttle.Env.app(:proc_root, "/proc")

    if proc?() do
      proc_scan(root, String.to_integer(uid))
    else
      case runner.cmd("ps", ["-ww", "-o", "pid=,ppid=,args=", "-U", uid],
             stderr_to_stdout: true,
             timeout_ms: @scan_timeout_ms
           ) do
        {output, 0} -> {:ok, parse(output)}
        failure -> failure
      end
    end
  end

  # A process in uninterruptible sleep can block a read of its argv; it is
  # listed with no args rather than read. The walk as a whole is bounded.
  @doc false
  def proc_scan(root, uid) do
    task =
      Task.async(fn ->
        with {:ok, entries} <- Shuttle.FS.ls(root) do
          {:ok, Enum.flat_map(entries, &proc_entry(root, &1, uid))}
        end
      end)

    case Task.yield(task, @scan_timeout_ms) || Task.shutdown(task, :brutal_kill) do
      {:ok, {:ok, procs}} -> {:ok, procs}
      other -> {:proc_scan_failed, other}
    end
  end

  defp proc_entry(root, entry, uid) do
    dir = Path.join(root, entry)

    with {pid, ""} <- Integer.parse(entry),
         {:ok, %{uid: ^uid}} <- Shuttle.FS.stat(dir),
         {:ok, stat} <- Shuttle.FS.read(Path.join(dir, "stat")),
         [state, ppid | _] when state not in ["Z", "X", "x"] <-
           stat |> String.split(") ") |> List.last() |> String.split(" "),
         {ppid, ""} <- Integer.parse(ppid) do
      [%{pid: pid, ppid: ppid, args: proc_args(dir, state)}]
    else
      _ -> []
    end
  end

  defp proc_args(_dir, "D"), do: ""

  defp proc_args(dir, _state) do
    case Shuttle.FS.read(Path.join(dir, "cmdline")) do
      {:ok, raw} -> raw |> String.replace(<<0>>, " ") |> String.trim()
      _ -> ""
    end
  end

  @doc false
  @spec parse(String.t()) :: [proc()]
  def parse(output) do
    output
    |> to_string()
    |> String.split("\n", trim: true)
    |> Enum.flat_map(fn line ->
      case Regex.run(~r/^\s*(\d+)\s+(\d+)\s+(.*)$/, line) do
        [_, pid, ppid, args] ->
          [%{pid: String.to_integer(pid), ppid: String.to_integer(ppid), args: args}]

        _ ->
          []
      end
    end)
  end

  @doc "Find a launch's exact script token, independent of its current assignment."
  def script_process(procs, script) when is_binary(script) do
    token = Path.basename(script)

    Enum.find(procs, fn proc ->
      not tmux?(proc) and match?({^token, _}, script_token(proc.args))
    end)
  end

  @doc "The live process running tmux session `session`'s run script, or nil."
  @spec session_process([proc()], String.t()) :: proc() | nil
  def session_process(procs, session) do
    Enum.find(procs, &(script_session(&1) == session))
  end

  @doc "All PIDs descending from `session`'s run-script process (including itself)."
  @spec descendant_pids([proc()], String.t()) :: MapSet.t(integer())
  def descendant_pids(procs, session) when is_binary(session) do
    case session_process(procs, session) do
      nil ->
        MapSet.new()

      %{pid: root_pid} ->
        by_parent = Enum.group_by(procs, & &1.ppid, & &1.pid)
        collect_descendants([root_pid], by_parent, MapSet.new([root_pid]))
    end
  end

  def descendant_pids(_procs, _session), do: MapSet.new()

  defp collect_descendants([], _by_parent, seen), do: seen

  defp collect_descendants([pid | rest], by_parent, seen) do
    children =
      by_parent
      |> Map.get(pid, [])
      |> Enum.reject(&MapSet.member?(seen, &1))

    seen = Enum.reduce(children, seen, &MapSet.put(&2, &1))
    collect_descendants(children ++ rest, by_parent, seen)
  end

  @doc """
  The paths `pids` hold open: `/proc/<pid>/fd` on Linux, `lsof` elsewhere, and
  `:unknown` when neither answers.
  """
  @spec open_files(Enumerable.t(integer()), module()) :: {:ok, [String.t()]} | :unknown
  def open_files(pids, runner) do
    root = Shuttle.Env.app(:proc_root, "/proc")

    if proc?() do
      proc_open_files(root, pids)
    else
      case runner.cmd("lsof", ["-nP", "-a", "-p", Enum.join(pids, ","), "-Fn"],
             timeout_ms: @scan_timeout_ms
           ) do
        # lsof exits 1 when one of several pids has gone, and still lists the rest.
        {"p" <> _ = output, _status} ->
          {:ok, for("n" <> path <- String.split(output, "\n"), do: path)}

        _ ->
          :unknown
      end
    end
  end

  defp proc_open_files(root, pids) do
    listed =
      for pid <- pids,
          dir = Path.join([root, to_string(pid), "fd"]),
          {:ok, fds} <- [Shuttle.FS.ls(dir)],
          do: Enum.map(fds, &Path.join(dir, &1))

    if listed == [],
      do: :unknown,
      else:
        {:ok, for(fd <- Enum.concat(listed), {:ok, path} <- [Shuttle.FS.read_link(fd)], do: path)}
  end

  @doc "Whether this host's processes are read from `/proc`."
  def proc? do
    Shuttle.Env.app(:proc_scan, true) and
      (Shuttle.Env.app(:os_type) || :os.type()) == {:unix, :linux} and
      Shuttle.FS.dir?(Shuttle.Env.app(:proc_root, "/proc"))
  end

  @doc """
  Every shuttle worker session (`Shuttle.Dispatcher.shuttle_session?/1`) with a
  live run script, deduplicated.
  """
  @spec sessions([proc()]) :: [String.t()]
  def sessions(procs) do
    procs
    |> Enum.map(&script_session/1)
    |> Enum.filter(&(is_binary(&1) and Shuttle.Dispatcher.shuttle_session?(&1)))
    |> Enum.uniq()
  end

  @doc """
  The process whose argv opens harness session `uuid`, or nil: the uuid as the
  value of a harness session flag (`--resume <uuid>`, `--session-id <uuid>`,
  `--session <uuid>`, `resume <uuid>`, or `--flag=<uuid>`). A uuid that merely
  appears as a word — inside a prompt argument naming a previous session, or
  a shell command line — does not hold the transcript.

  A hook receiver without a UUID in argv must match its kernel start token.
  An unobservable receiver lifetime returns `{:error, :unknown}`.
  """
  @spec holder([proc()], String.t(), module()) :: proc() | nil | {:error, :unknown}
  def holder(procs, uuid, runner \\ Shuttle.Runner.Default)

  def holder(procs, uuid, runner) when is_binary(uuid) and uuid != "" do
    Enum.find(procs, fn %{args: args} = proc ->
      not tmux?(proc) and
        args
        |> String.split()
        |> Enum.chunk_every(2, 1, [nil])
        |> Enum.any?(fn
          [flag, ^uuid] when flag in @session_flags -> true
          [token, _] -> String.starts_with?(token, "--") and String.ends_with?(token, "=" <> uuid)
        end)
    end) || bound_holder(procs, uuid, runner)
  end

  def holder(_procs, _uuid, _runner), do: nil

  @doc """
  The harness process inside terminal `session` that runs `binary` with the
  argument pair `resume` (Codex's `["resume", uuid]`, Antigravity's
  `["--conversation", uuid]`), or nil.
  """
  def resumed_process(procs, session, binary, resume)
      when is_binary(session) and is_binary(binary) and is_list(resume) do
    worker = session_process(procs, session)

    Enum.find(procs, fn %{args: args} = proc ->
      tokens = String.split(args)

      not is_nil(worker) and not tmux?(proc) and
        Path.basename(List.first(tokens) || "") == binary and
        Enum.any?(Enum.chunk_every(tokens, 2, 1, [nil]), &(&1 == resume)) and
        descends_from?(procs, proc, worker.pid)
    end)
  end

  def resumed_process(_procs, _session, _binary, _resume), do: nil

  defp descends_from?(procs, %{pid: pid}, ancestor) when pid != ancestor do
    case Enum.find(procs, &(&1.pid == pid)) do
      %{ppid: ^ancestor} -> true
      %{ppid: parent} when parent != pid -> descends_from?(procs, %{pid: parent}, ancestor)
      _ -> false
    end
  end

  defp descends_from?(_procs, _proc, _ancestor), do: false

  defp bound_holder(procs, uuid, runner) do
    row = Shuttle.SessionLedger.latest_for_session(uuid)

    script_holder =
      with %{"host" => host, "tmux" => tmux} when is_binary(tmux) <- row,
           true <- host == Shuttle.Poller.own_host_id(),
           %{"session" => ^uuid} <- Shuttle.SessionLedger.latest_for_tmux(tmux, host) do
        session_process(procs, tmux)
      else
        _ -> nil
      end

    script_holder || hook_holder(procs, uuid, runner)
  end

  # The live receiver hooks registered for `uuid`, for a harness whose
  # receiver carries one conversation for its life (Codex, Antigravity). A
  # receiver that succeeds to another conversation (Claude, Pi) leaves the
  # first one's registration standing, so it names no holder.
  defp hook_holder(procs, uuid, runner) do
    key = :crypto.hash(:sha256, uuid) |> Base.encode16(case: :lower)

    Shuttle.Harness.modules()
    |> Enum.reject(& &1.receiver_succession?())
    |> Enum.find_value(&mailbox_holder(procs, uuid, &1.name(), key, runner))
  end

  defp mailbox_holder(procs, uuid, harness, key, runner) do
    path = Path.join([Shuttle.data_dir(), "mailboxes", harness, key, "receiver.json"])

    with {:ok, bytes} <- Shuttle.FS.read(path),
         {:ok, %{"id" => ^uuid, "host" => host, "pid" => pid} = reg} <- Jason.decode(bytes),
         true <- host == Shuttle.Poller.own_host_id() and reg["ended"] != true,
         %{} = proc <- Enum.find(procs, &(&1.pid == pid)) do
      receiver_holder(proc, reg["start"], runner)
    else
      {:error, :enoent} -> nil
      {:error, _reason} -> {:error, :unknown}
      _ -> nil
    end
  end

  defp receiver_holder(proc, start, runner) when is_binary(start) and start != "" do
    with {:ok, output} <-
           Shuttle.CLI.run(["process-identity", Integer.to_string(proc.pid)],
             runner: runner,
             timeout_ms: 2_000
           ),
         {:ok, identity} <- Jason.decode(output) do
      case identity do
        %{"status" => "present", "start" => ^start} -> proc
        %{"status" => "present", "start" => actual} when is_binary(actual) and actual != "" -> nil
        %{"status" => "gone"} -> nil
        _ -> {:error, :unknown}
      end
    else
      _ -> {:error, :unknown}
    end
  end

  defp receiver_holder(_proc, _start, _runner), do: {:error, :unknown}

  @doc """
  `:ok` when no process of this uid holds harness session `uuid`; otherwise a
  refusal saying what is true and what to do. `{:held, message}` names the
  process; `{:unknown, message}` says the scan or lifetime is unobservable — uncertainty
  counts as held, since a second harness process on one transcript
  interleaves it.
  """
  @spec check_free(module(), String.t()) ::
          :ok | {:error, {:held, String.t()} | {:unknown, String.t()}}
  def check_free(runner, uuid) do
    case scan(runner) do
      {:ok, procs} ->
        case holder(procs, uuid, runner) do
          nil ->
            :ok

          {:error, :unknown} ->
            unknown_holder(uuid)

          proc ->
            server = tmux_server(procs, proc)

            {:error,
             {:held,
              "session #{uuid} is still open in a running process (pid #{proc.pid}) that no " <>
                "tmux session shuttle can see holds — typically a worker whose tmux socket " <>
                "was deleted under a live server. To recover it, " <>
                recovery_hint(server) <>
                "; or stop pid #{proc.pid} to let the session be resumed."}}
        end

      {:error, :unknown} ->
        unknown_holder(uuid)
    end
  end

  defp unknown_holder(uuid) do
    {:error,
     {:unknown,
      "could not check whether a running process still holds session #{uuid} " <>
        "(the process scan or receiver lifetime could not be verified), so it is not resumed; " <>
        "the next attempt checks again."}}
  end

  @doc """
  The pid of the tmux server `proc` runs under — the nearest ancestor whose
  command is tmux — or nil.
  """
  @spec tmux_server([proc()], proc()) :: integer() | nil
  def tmux_server(procs, proc) do
    by_pid = Map.new(procs, &{&1.pid, &1})
    climb(by_pid, Map.get(by_pid, proc.ppid), 32)
  end

  defp climb(_by_pid, nil, _depth), do: nil
  defp climb(_by_pid, _proc, 0), do: nil

  defp climb(by_pid, proc, depth) do
    if tmux?(proc),
      do: proc.pid,
      else: climb(by_pid, Map.get(by_pid, proc.ppid), depth - 1)
  end

  # A tmux process — client or server. A server forked by `new-session` keeps
  # that client's argv (Linux and macOS alike), run-script path included, for
  # its whole life; it is never itself a worker.
  defp tmux?(%{args: args}) do
    command = args |> String.split() |> List.first("") |> Path.basename()
    command == "tmux" or String.starts_with?(command, "tmux:")
  end

  @doc """
  How to get a live worker back into tmux's view: `kill -USR1 <server>` makes
  the tmux server recreate its socket when the path is free.
  """
  @spec recovery_hint(integer() | nil) :: String.t()
  def recovery_hint(nil),
    do:
      "send SIGUSR1 to the tmux server it runs under (`kill -USR1 <tmux server pid>`) " <>
        "so tmux recreates its socket"

  def recovery_hint(server),
    do: "run `kill -USR1 #{server}` so that tmux server recreates its socket"

  @doc """
  Logs `message` (a string or a 0-arity function building one) at warning
  level at most once per ten minutes per `key` — for conditions the watcher
  re-observes every few seconds.
  """
  @spec warn_once(term(), String.t() | (-> String.t())) :: :ok
  def warn_once(key, message) do
    now = System.monotonic_time(:millisecond)
    term_key = {__MODULE__, :warned, key}

    case :persistent_term.get(term_key, nil) do
      at when is_integer(at) and now - at < @warn_every_ms ->
        :ok

      _ ->
        :persistent_term.put(term_key, now)
        Logger.warning(if is_function(message, 0), do: message.(), else: message)
    end
  end

  # The session named by a `…/shuttle-run-<session>.<n>.sh` token in argv.
  defp script_session(%{args: args} = proc) do
    if tmux?(proc), do: nil, else: script_session_in(args)
  end

  defp script_session_in(args) do
    case script_token(args) do
      {token, session} ->
        case Shuttle.RuntimeDocuments.read(alias_path(token)) do
          {:ok, name} when name != "" -> name
          _ -> session
        end

      _ ->
        nil
    end
  end

  defp script_token(args) do
    case Regex.run(~r{(?:^|[\s/])(shuttle-run-([^\s/.]+)\.\d+\.sh)(?:\s|$)}, args) do
      [_, token, session] -> {token, session}
      _ -> nil
    end
  end

  # Bind the immutable script token, not its reused source session name. A
  # successor's fresh script must never inherit the moved worker's assignment.
  def migration_aliases(procs, old, new) do
    for proc <- procs,
        not tmux?(proc),
        script_session(proc) == old,
        {token, _} <- [script_token(proc.args)],
        uniq: true do
      path = alias_path(token)
      {path, Shuttle.FS.read(path), new}
    end
  end

  @doc "Resolve a claimant's immutable script before changing its terminal label."
  def claim_aliases(runner, source, canonical) do
    procs =
      case scan(runner) do
        {:ok, procs} -> procs
        {:error, :unknown} -> []
      end

    reserved =
      case Shuttle.Terminal.LaunchAttempts.get(source) do
        {:ok, %{"script" => script}} -> [%{args: "bash -l " <> script}]
        _ -> []
      end

    migration_aliases(procs ++ reserved, source, canonical)
  end

  @doc "An alias persisted while the immutable script still names its source assignment."
  def interrupted_claim?(runner, source, canonical) do
    case scan(runner) do
      {:ok, procs} ->
        Enum.any?(procs, fn proc ->
          case script_token(proc.args) do
            {_, ^source} -> not tmux?(proc) and script_session(proc) == canonical
            _ -> false
          end
        end)

      {:error, :unknown} ->
        false
    end
  end

  def write_migration_aliases(aliases) do
    Enum.reduce_while(aliases, :ok, fn {path, _, new}, :ok ->
      case write_alias(path, new) do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  def restore_migration_aliases(aliases) do
    Enum.reduce_while(aliases, :ok, fn {path, previous, _}, :ok ->
      result =
        case previous do
          {:ok, old} ->
            write_alias(path, old)

          {:error, :enoent} ->
            Shuttle.RuntimeDocuments.change(path, fn ->
              case Shuttle.FS.rm(path) do
                {:error, :enoent} -> :ok
                result -> result
              end
            end)

          error ->
            error
        end

      case result do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  defp alias_path(token) do
    Path.join([Shuttle.data_dir(), "worker-script-bindings", token])
  end

  defp write_alias(path, value) do
    Shuttle.RuntimeDocuments.change(path, fn ->
      tmp = path <> ".#{System.unique_integer([:positive])}.tmp"

      with :ok <- Shuttle.FS.mkdir_p(Path.dirname(path)),
           :ok <- Shuttle.FS.write(tmp, value),
           :ok <- Shuttle.FS.rename(tmp, path) do
        :ok
      else
        error ->
          Shuttle.FS.rm(tmp)
          error
      end
    end)
  end

  defp own_uid do
    case :persistent_term.get({__MODULE__, :uid}, nil) do
      nil ->
        case Shuttle.Env.cmd("id", ["-u"], stderr_to_stdout: true) do
          {out, 0} ->
            uid = String.trim(out)
            :persistent_term.put({__MODULE__, :uid}, uid)
            {:ok, uid}

          failure ->
            {:error, {:id_failed, failure}}
        end

      uid ->
        {:ok, uid}
    end
  rescue
    error -> {:error, error}
  end
end
