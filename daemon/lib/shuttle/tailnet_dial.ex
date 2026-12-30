defmodule Shuttle.TailnetDial do
  @moduledoc """
  Private per-remote HTTPS bridges over tailscaled's LocalAPI unix socket.

  Each URL remote gets an owner-only unix listener in the daemon's
  `<data_dir>/sock` directory. When the daemon uses its default Unix listener,
  that socket shares the same `0700` directory. The bridge accepts only local
  `:httpc` traffic and carries it through a verified TLS connection opened by
  this process over the configured LocalAPI socket.
  """

  use Supervisor
  require Logger

  @table __MODULE__.Table
  @log_ms 30_000
  @repeat_log_ms 3_600_000
  @dynamic_supervisor Shuttle.TailnetDial.DynamicSupervisor

  def start_link(opts \\ []) do
    Supervisor.start_link(__MODULE__, opts, name: __MODULE__)
  end

  @impl true
  def init(opts) do
    children = [
      {DynamicSupervisor, strategy: :one_for_one, name: @dynamic_supervisor},
      {Shuttle.TailnetDial.Reconciler, opts}
    ]

    Supervisor.init(children, strategy: :one_for_all)
  end

  @doc false
  def refresh_now do
    if Process.whereis(Shuttle.TailnetDial.Reconciler) do
      GenServer.call(Shuttle.TailnetDial.Reconciler, :refresh_now, 5_000)
    else
      :ok
    end
  catch
    :exit, _ -> :ok
  end

  @doc false
  def status do
    GenServer.call(Shuttle.TailnetDial.Reconciler, :status, 1_000)
  catch
    :exit, _ ->
      socket = Shuttle.Remotes.tailscale_socket()

      %{
        configured: Shuttle.Remotes.tailscale_socket_configured?(),
        socket: socket,
        socket_source: Shuttle.Remotes.tailscale_socket_source_name(),
        default_socket_refused: Shuttle.Remotes.default_tailscale_socket_refusal(),
        bridges: []
      }
  end

  @doc "The dial bridge socket for a URL host and port, or nil when absent."
  @spec socket_for(String.t(), pos_integer()) :: String.t() | nil
  def socket_for(host, port) do
    case :ets.lookup(@table, {:socket, host, port}) do
      [{{:socket, ^host, ^port}, path}] -> path
      _ -> nil
    end
  rescue
    ArgumentError -> nil
  end

  @doc false
  @spec bridge_pid(String.t()) :: pid() | nil
  def bridge_pid(remote_name) do
    case :ets.lookup(@table, {:bridge, remote_name}) do
      [{{:bridge, ^remote_name}, pid}] -> pid
      _ -> nil
    end
  rescue
    ArgumentError -> nil
  end

  @doc false
  @spec remote_for(String.t(), pos_integer()) :: String.t() | nil
  def remote_for(host, port) do
    case :ets.lookup(@table, {:remote, host, port}) do
      [{{:remote, ^host, ^port}, name}] -> name
      _ -> nil
    end
  rescue
    ArgumentError -> nil
  end

  @doc false
  @spec last_error(String.t()) :: {:tailnet_dial, atom(), term()} | nil
  def last_error(remote_name) do
    case :ets.lookup(@table, {:error, remote_name}) do
      [{{:error, ^remote_name}, {stage, reason}}] -> {:tailnet_dial, stage, reason}
      _ -> nil
    end
  rescue
    ArgumentError -> nil
  end

  @doc false
  def register_bridge(host, port, remote_name, path) do
    :ets.insert(@table, [
      {{:socket, host, port}, path},
      {{:remote, host, port}, remote_name},
      {{:bridge, remote_name}, self()}
    ])

    clear_error(remote_name)
  rescue
    ArgumentError -> :ok
  end

  @doc false
  def unregister_bridge(remote_name, host, port) do
    case :ets.lookup(@table, {:remote, host, port}) do
      [{{:remote, ^host, ^port}, ^remote_name}] ->
        :ets.delete(@table, {:socket, host, port})
        :ets.delete(@table, {:remote, host, port})

      _ ->
        :ok
    end

    :ets.delete(@table, {:bridge, remote_name})
  rescue
    ArgumentError -> :ok
  end

  @doc false
  def clear_error(remote_name) do
    :ets.delete(@table, {:error, remote_name})
  rescue
    ArgumentError -> :ok
  end

  @doc false
  def record_error(remote_name, stage, reason) do
    :ets.insert(@table, {{:error, remote_name}, {stage, reason}})
    log_error(remote_name, stage, reason)
  rescue
    ArgumentError -> :ok
  end

  @doc """
  Where dial bridge sockets live: `$XDG_RUNTIME_DIR/shuttle` when the session
  has a runtime directory, else the data directory. Sockets are ephemeral, and
  a data directory on a root-squashed network home (whose ancestors are owned
  by `nobody`) fails `Shuttle.Host.prepare_unix_socket!/1`'s ancestor check.
  """
  def socket_root do
    case Shuttle.Env.get("XDG_RUNTIME_DIR", "") do
      "/" <> _ = dir ->
        if Shuttle.FS.dir?(dir), do: Path.join(dir, "shuttle"), else: Shuttle.data_dir()

      _ ->
        Shuttle.data_dir()
    end
  end

  @doc false
  def socket_path(remote_name, data_dir \\ socket_root()) do
    Path.join([data_dir, "sock", "dial-#{socket_component(remote_name)}.sock"])
  end

  @doc false
  def profile(remote_name) do
    digest = :crypto.hash(:sha256, remote_name) |> Base.encode16(case: :lower)
    String.to_atom("shuttle_dial_" <> digest)
  end

  defp socket_component(name) when is_binary(name) do
    if byte_size(name) <= 64 and Regex.match?(~r/\A[A-Za-z0-9._-]+\z/, name) do
      "name-" <> name
    else
      digest = :crypto.hash(:sha256, name) |> Base.encode16(case: :lower) |> binary_part(0, 16)
      "hash-" <> digest
    end
  end

  # A machine that is off fails every dial for as long as it is off. The same
  # failure is written once an hour, and a new one at most every 30 seconds.
  defp log_error(remote_name, stage, reason) do
    now = System.monotonic_time(:millisecond)
    key = {:log, remote_name, stage}

    if log_due?(:ets.lookup(@table, key), reason, now) do
      :ets.insert(@table, {key, reason, now})

      Logger.warning(
        "TailnetDial: remote #{remote_name} failed at #{stage}: #{format_reason(reason)}"
      )
    end
  rescue
    ArgumentError -> :ok
  end

  @doc false
  def log_due?([{_key, reason, last}], reason, now), do: now - last >= @repeat_log_ms
  def log_due?([{_key, _other, last}], _reason, now), do: now - last >= @log_ms
  def log_due?([], _reason, _now), do: true

  defp format_reason(reason), do: inspect(reason)
end
