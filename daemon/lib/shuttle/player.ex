defmodule Shuttle.Player do
  @moduledoc """
  The program that plays a wav on this host, and whether anyone can hear it.

  macOS plays through afplay. Linux plays through paplay, on the default sink of
  its PulseAudio or PipeWire server. A headless host's default sink is a null
  one until something brings it a speaker, as Rex does while a phone listens
  ("Rex Speaker"), so on Linux `heard?/0` can change from one line to the next.
  A phone that drops off can leave Rex Speaker behind as the default, so that
  sink counts only while an app is connected to Rex.
  """
  alias Shuttle.Rex

  @rex_sink "rex_speaker"

  # paplay keeps up to two seconds ahead of the listener by default, which a
  # stop would throw away.
  @latency_ms 200

  @doc "Whether this host can render a line and play it."
  def available? do
    case program() do
      nil -> false
      "afplay" -> true
      # A server alone is common on Linux; only a host that can render speaks.
      "paplay" -> Enum.all?(["pocket-tts", "ffmpeg"], &Shuttle.Env.find_executable/1)
    end
  end

  @doc "Whether a line played now reaches a speaker."
  def heard? do
    case program() do
      nil -> false
      "afplay" -> true
      "paplay" -> listened?(sink())
    end
  end

  defp listened?(nil), do: false

  # A failed read proves nothing about the listener, so the sink stands.
  defp listened?(@rex_sink) do
    runner = Shuttle.Env.app(:rex_runner, Shuttle.Runner.Default)

    case Rex.clients(runner, timeout_ms: 2_000) do
      {:ok, clients} -> Enum.any?(clients, &Rex.connected_app?/1)
      _ -> true
    end
  end

  defp listened?(_), do: true

  @doc "Start playing `path`; the port sends `{port, {:exit_status, status}}` at its end."
  def play(path) do
    {name, args} =
      case program() do
        "paplay" ->
          {"paplay", ["--latency-msec=#{@latency_ms}", "--device=#{sink() || "@DEFAULT_SINK@"}"]}

        _ ->
          {"afplay", []}
      end

    executable = Shuttle.Env.find_executable(name) || name
    Port.open({:spawn_executable, executable}, [:exit_status, args: args ++ [path]])
  end

  @doc "Stop players an earlier daemon left playing files in `dir`."
  # `pkill -f` reads the argv of every process on the host and hangs on one that
  # cannot be read, so a host without a player never runs it.
  def silence(dir) do
    case program() do
      nil -> :ok
      "afplay" -> Shuttle.Env.cmd("pkill", ["-f", "afplay #{dir}/"])
      "paplay" -> Shuttle.Env.cmd("pkill", ["-f", "paplay .* #{dir}/"])
    end

    :ok
  end

  defp program do
    cond do
      Shuttle.Env.find_executable("afplay") -> "afplay"
      Shuttle.Env.find_executable("paplay") && pulse_socket?() -> "paplay"
      true -> nil
    end
  end

  @doc "Whether a PulseAudio or PipeWire server answers for this user."
  def pulse_socket? do
    case Shuttle.Env.get("PULSE_SERVER") do
      server when is_binary(server) and server != "" ->
        true

      _ ->
        runtime = Shuttle.Env.get("XDG_RUNTIME_DIR")

        is_binary(runtime) and runtime != "" and
          Shuttle.FS.exists?(Path.join([runtime, "pulse", "native"]))
    end
  end

  # The default sink, nil when it is the null one a server keeps for want of a
  # speaker. The server can be wedged, so the question is timed.
  defp sink do
    with {out, 0} <-
           Shuttle.Env.cmd("timeout", ["2", "pactl", "info"],
             env: [{"LC_ALL", "C"}],
             stderr_to_stdout: true
           ),
         [_, name] when name not in ["auto_null", "n/a"] <-
           Regex.run(~r/^Default Sink: (\S+)/m, out) do
      name
    else
      _ -> nil
    end
  rescue
    ErlangError -> nil
  end
end
