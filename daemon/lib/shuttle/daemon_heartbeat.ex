defmodule Shuttle.DaemonHeartbeat do
  @moduledoc """
  The daemon's own liveness record on disk, and the boot-time verdict it
  supports: *was the incarnation before this one healthy?*

  ## What it is for

  `Shuttle.Poller`'s boot quarantine parks every genuinely-fresh autonomous
  dispatch on each (re)start until this verdict, or a human running `shuttle
  daemon release`, lifts it. The danger it guards against is a daemon that
  keeps dying — a crash loop on an overloaded login node, a release that fails
  minutes into every boot — and re-dispatches every armed, workerless fiber on
  each restart: a burst of redundant, token-burning launches per crash.

  An ordinary restart carries no such danger. A deploy, `make restart`, a
  supervisor bounce, a kernel CPU-rlimit SIGKILL respawned seconds later, a
  laptop coming back from a reboot: each follows a daemon that ran well and had
  its dispatch authority. The verdict releases those and holds only what looks
  like trouble. Workers that were running restore on every boot regardless
  (durable continuation markers), so the verdict decides fresh work alone.

  ## Shape

  One JSON object, rewritten whole every 10s of uptime and at once when the
  hold is released (write-temp-then-rename, so a kill mid-write leaves the
  previous complete file rather than a truncated one):

      {"v":1,
       "at":1764500000000,         # wall clock of THIS write, epoch ms
       "booted_at":1764499000000,  # when the writing incarnation booted
       "host":"…", "node":"…",     # its own_host_id and OS node name
       "listen":"127.0.0.1:4000",  # the daemon's listener identity
       "held":false,               # was its boot quarantine still on?
       "boots":[…,1764499000000]}  # ring of recent boot times, newest last

  Writes run in a writer linked to the Poller (`write_async/2`), are
  best-effort and never raise: the Poller must not die, stall or log-spam
  because a filesystem misbehaved. The *first* write happens at boot, before the
  verdict, which is what makes the crash-loop brake work — an incarnation that
  dies two seconds in still leaves its own `booted_at` behind, and a boot that
  cannot write it holds. `Shuttle.Poller` reads the previous record before
  that write replaces it.

  ## The conditions for an automatic release

  `verdict/2` releases the quarantine only when all of these hold. Anything
  else — a missing file, a truncated one, a key of the wrong type or missing —
  **holds**: with no record, the daemon knows nothing about the incarnation
  before it (a first boot, a wiped data dir), and a human releases it once.

  1. **This daemon's own record** — the record's `host` equals this daemon's
     `own_host_id`, its `node` equals this machine's node name, and its
     `listen` matches this daemon's listener identity. `~/.shuttle` can sit on
     a `$HOME` shared by several login nodes that all carry the same fleet host
     id, and another listener can share a data dir; their records say nothing
     about this daemon's history.

  2. **Released** — the record says `held: false`. An incarnation that was
     still held when it last wrote never had its parked work released, by a
     human or by this verdict; a restart must not launder that hold into a
     release. A hold the crash-loop brake set therefore stands until a human
     lifts it.

  3. **Not a crash loop** — two brakes, coarse and fine:

       * the previous incarnation lived at least 90_000 ms
         (`at - booted_at`), the same number `Shuttle.Poller`'s resume-loop
         breaker calls a healthy run: below it, the daemon is dying faster than
         it can do useful work and a human should look;
       * at most 3 boots, this one included, in the preceding 600_000 ms
         (the resume-loop cooldown's window), counted from the `boots` ring
         plus the boot being judged. The first brake only measures the
         incarnation that wrote last; the ring bounds churn across several,
         including the pattern where each incarnation lives just over the
         threshold.

  A contract skew and a reconciliation hold are independent gates: each parks
  fresh work on its own and clears by its own route, whatever this verdict
  said.
  """

  require Logger

  @version 1

  # Write cadence. Ten seconds is cheap (one small rename per tick) and bounds
  # how much of the previous incarnation's run length a hard kill can hide.
  @default_write_interval_ms 10_000

  # "The previous incarnation was a healthy run." Mirrors
  # `Shuttle.Poller`'s @resume_loop_rapid_exit_threshold_ms — the codebase
  # already calls 90s the line between a real run and instant death, and the
  # same reasoning applies to the daemon itself: a config-, port- or
  # stack-level failure dies in seconds, while a daemon that ran its course
  # (a deploy, an rlimit kill after minutes of CPU) lived longer.
  @min_healthy_run_ms 90_000

  # Churn bound: at most 3 boots in 10 minutes, counting the boot being judged
  # (the ring holds only previous boots; this one is appended after the
  # verdict). The window is the resume-loop cooldown (@resume_loop_cooldown_ms),
  # for the same reason it was chosen there — long enough that a genuine loop
  # cannot hide inside it, short enough that yesterday's incident does not hold
  # today's work. Three allows this boot plus two earlier ones (say two
  # deploys) while refusing a daemon that is coming back every few minutes.
  @crash_loop_window_ms 600_000
  @max_boots_in_window 3

  # How many boot times the ring keeps. Enough to answer the window question
  # above with room to spare; the file stays one short line.
  @boots_ring_size 8

  @type record :: %{String.t() => term()}
  @type verdict :: {:release, String.t()} | {:hold, String.t()}

  @doc """
  The heartbeat path: `heartbeat.json` in `Shuttle.data_dir/0`
  (`$SHUTTLE_DATA_DIR`, default `~/.shuttle`). Derived from the data dir alone,
  so every daemon sharing a data dir shares the file (the verdict tells their
  records apart by listener, host and node).
  """
  @spec default_path() :: String.t()
  def default_path do
    Path.join(Shuttle.data_dir(), "heartbeat.json")
  end

  @spec default_write_interval_ms() :: pos_integer()
  def default_write_interval_ms, do: @default_write_interval_ms

  @doc """
  Read the heartbeat left by the previous incarnation.

  `{:ok, record}` only for a file that parses into an object carrying a numeric
  `at` and `booted_at`; everything else is `{:error, reason}` and the caller
  holds. Never raises.
  """
  @spec read(String.t()) :: {:ok, record()} | {:error, term()}
  def read(path) when is_binary(path) do
    with {:ok, body} <- Shuttle.FS.read(path),
         {:ok, %{} = json} <- Jason.decode(body),
         {:ok, at} <- fetch_ms(json, "at"),
         {:ok, booted_at} <- fetch_ms(json, "booted_at") do
      {:ok,
       %{
         "v" => json["v"],
         "at" => at,
         "booted_at" => booted_at,
         "listen" => string_or_nil(json["listen"]),
         "host" => string_or_nil(json["host"]),
         "node" => string_or_nil(json["node"]),
         "held" => json["held"],
         "boots" => ms_list(json["boots"])
       }}
    else
      {:error, reason} -> {:error, reason}
      {:ok, _not_an_object} -> {:error, :malformed}
    end
  rescue
    # A heartbeat read can never be the reason the daemon fails to boot.
    error -> {:error, error}
  end

  @doc """
  Write the heartbeat for this incarnation.

  `boots` is the ring to persist, newest last. Never raises: a failed write
  logs at debug and answers `{:error, reason}`. The periodic writer retries at
  its next tick; a boot whose own record fails holds its quarantine
  (`Shuttle.Poller`), since the crash-loop brake could not count it.
  """
  @spec write(String.t(), keyword()) :: :ok | {:error, term()}
  def write(path, opts) when is_binary(path) and is_list(opts) do
    record = %{
      "v" => @version,
      "at" => Keyword.get(opts, :at, System.system_time(:millisecond)),
      "booted_at" => Keyword.fetch!(opts, :booted_at),
      "listen" => Keyword.get(opts, :listen),
      "host" => Keyword.get(opts, :host),
      "node" => Keyword.get(opts, :node),
      "held" => Keyword.get(opts, :held),
      "boots" => Keyword.get(opts, :boots, [])
    }

    tmp = path <> ".tmp"

    with {:ok, body} <- Jason.encode(record),
         :ok <- write_heartbeat(tmp, body),
         :ok <- Shuttle.FS.rename(tmp, path) do
      :ok
    else
      {:error, reason} ->
        Logger.debug("daemon heartbeat write failed (#{path}): #{inspect(reason)}")
        _ = Shuttle.FS.rm(tmp)
        {:error, reason}
    end
  rescue
    error ->
      Logger.debug("daemon heartbeat write raised (#{path}): #{inspect(error)}")
      {:error, error}
  end

  defp write_heartbeat(path, body) do
    case Shuttle.FS.write(path, body) do
      {:error, :enoent} ->
        with :ok <- Shuttle.FS.mkdir_p(Path.dirname(path)), do: Shuttle.FS.write(path, body)

      result ->
        result
    end
  end

  @doc """
  Write the heartbeat off the caller's process, returning the writer's pid.

  The caller (the Poller's liveness tick) keeps the timer, because handling the
  tick is what proves the daemon alive; the write itself runs in a linked
  process so a slow filesystem never stalls the Poller, and the writer dies
  with it. The caller skips a tick while its previous writer is still alive, so
  writers never pile up behind a stalled filesystem.
  """
  @spec write_async(String.t(), keyword()) :: pid()
  def write_async(path, opts) when is_binary(path) and is_list(opts) do
    {:ok, pid} = Task.start_link(fn -> write(path, opts) end)
    pid
  end

  @doc """
  Append `boot_at` to `boots`, keeping the newest `#{@boots_ring_size}`.
  """
  @spec push_boot([integer()], integer()) :: [integer()]
  def push_boot(boots, boot_at) when is_list(boots) and is_integer(boot_at) do
    (boots ++ [boot_at]) |> Enum.take(-@boots_ring_size)
  end

  @doc """
  The boot-time verdict: may this daemon release its own boot quarantine?

  `observed` is what this daemon established for itself, never what the file
  claims:

    * `:now_ms` — wall clock at this boot, epoch ms;
    * `:host` — this daemon's `own_host_id`;
    * `:node` — this machine's OS node name (`node_name/0`);
    * `:listen` — this daemon's listener identity (`Shuttle.listen/0`).

  Returns `{:release, reason}` or `{:hold, reason}`; the reason is logged.
  """
  @spec verdict({:ok, record()} | {:error, term()}, map()) :: verdict()
  def verdict(read_result, observed)

  # No usable heartbeat means the daemon knows nothing about the incarnation
  # before it: the first boot, a wiped data dir, a truncated or garbage file.
  def verdict({:error, reason}, _observed),
    do: {:hold, "no usable daemon heartbeat (#{inspect(reason)})"}

  def verdict({:ok, hb}, %{now_ms: now_ms} = observed) do
    previous_run_ms = hb["at"] - hb["booted_at"]
    recent_boots = 1 + Enum.count(hb["boots"] || [], &(now_ms - &1 <= @crash_loop_window_ms))

    cond do
      not is_binary(hb["listen"]) or hb["listen"] != Map.get(observed, :listen) ->
        {:hold, "daemon heartbeat has no matching listener identity"}

      hb["host"] != Map.get(observed, :host) or hb["node"] != Map.get(observed, :node) ->
        {:hold,
         "daemon heartbeat was written by host #{inspect(hb["host"])} on node " <>
           "#{inspect(hb["node"])}, not this daemon (host #{inspect(Map.get(observed, :host))} " <>
           "on node #{inspect(Map.get(observed, :node))})"}

      # A record without the stamp holds too.
      hb["held"] != false ->
        {:hold, "the previous incarnation was still quarantined (held: #{inspect(hb["held"])})"}

      previous_run_ms < @min_healthy_run_ms ->
        {:hold,
         "previous daemon incarnation lived #{previous_run_ms}ms " <>
           "(< #{@min_healthy_run_ms}ms); looks like a crash loop"}

      recent_boots > @max_boots_in_window ->
        {:hold,
         "#{recent_boots} daemon boots, this one included, in the last " <>
           "#{div(@crash_loop_window_ms, 60_000)}m " <>
           "(> #{@max_boots_in_window}); looks like a crash loop"}

      true ->
        {:release, "healthy restart: previous incarnation ran #{previous_run_ms}ms, released"}
    end
  end

  @doc """
  This machine's OS node name. The heartbeat's `host` is the fleet identity
  (`own_host_id`), which several login nodes sharing one `$HOME` can all carry;
  the node name is what tells their heartbeats apart.
  """
  @spec node_name() :: String.t() | nil
  def node_name do
    case :inet.gethostname() do
      {:ok, name} -> to_string(name)
      _ -> nil
    end
  end

  # ── Parsing ──

  defp fetch_ms(json, key) do
    case Map.get(json, key) do
      value when is_integer(value) -> {:ok, value}
      value when is_float(value) -> {:ok, trunc(value)}
      _ -> {:error, {:malformed, key}}
    end
  end

  defp string_or_nil(value) when is_binary(value), do: value
  defp string_or_nil(_), do: nil

  defp ms_list(value) when is_list(value), do: Enum.filter(value, &is_integer/1)
  defp ms_list(_), do: []
end
