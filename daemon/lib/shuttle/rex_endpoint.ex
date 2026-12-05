defmodule Shuttle.RexEndpoint do
  @moduledoc """
  The address another machine's Rex app adds for this host's Rex server, and
  the repair of a Linux server Shuttle started without one.

  Each poll that finds the server present calls `refresh/1`, which at most once
  a minute reads `server.status` and reports one of:

    * `tailscale` — embedded Tailscale serves HTTPS; `url` is that address.
    * `tailscale_pending` — embedded Tailscale is on but not serving yet
      (`detail` names its state, such as `needs_login`).
    * `tailnet_listener` — the `tailnet://` listener is up; `url` is
      `http://<this node's tailnet name>:<port>`.
    * `local_only` — the server accepts only its Unix socket, so no other
      machine can add it.
    * `unreported` — this Rex does not report its listeners.
    * `unknown` — the server's status could not be read.

  A Linux server that is `local_only` while this host asks for a remote
  endpoint is repaired without ending sessions. With `rex_tailscale_hostname`,
  embedded Tailscale is turned on at runtime. Otherwise, once tailscaled is
  running, the server is stopped with `if_idle`, which Rex refuses atomically
  while it holds any session or other client, and `refresh/1` returns
  `:restart` so the caller starts it again with the listener.
  """

  require Logger
  alias Shuttle.{Rex, RuntimeCache, TailnetPeers}

  @key {__MODULE__, :report}
  @gave_up {__MODULE__, :gave_up}
  @interval_ms 60_000
  @keep_ms 3_600_000

  @type report :: %{state: String.t(), url: String.t() | nil, detail: String.t() | nil}

  @doc "The last observed report, or nil before the first observation."
  @spec report() :: report() | nil
  def report do
    case RuntimeCache.peek(@key) do
      {:ok, entry} -> Map.take(entry, [:state, :url, :detail])
      :miss -> nil
    end
  end

  @doc """
  Observe the present server when the last observation is a minute old. With
  `repair: false`, a local-only server is reported but left alone; a server
  restarted once by this daemon that comes back local-only is never stopped
  again.
  """
  @spec refresh(module(), keyword()) :: :ok | :restart
  def refresh(runner, opts \\ []) do
    now = System.monotonic_time(:millisecond)

    case RuntimeCache.peek(@key) do
      {:ok, %{at: at}} when now - at < @interval_ms ->
        :ok

      _ ->
        {report, result} = observe(runner, Keyword.get(opts, :repair, true))
        RuntimeCache.put(@key, Map.put(report, :at, now), @keep_ms)
        result
    end
  end

  @doc "Forget the last observation, so the next refresh observes at once."
  def forget, do: RuntimeCache.delete(@key)

  defp observe(runner, repair?) do
    case Rex.call(runner, "server.status", %{}) do
      {:ok, status} ->
        report = classify(status)
        given_up = RuntimeCache.peek(@gave_up) == {:ok, status["instance_id"]}

        cond do
          report.state != "local_only" or Rex.macos?() ->
            {report, :ok}

          repair? and not given_up ->
            repair(runner, report)

          true ->
            RuntimeCache.put(@gave_up, status["instance_id"], @keep_ms * 24)

            {%{
               report
               | detail:
                   "restarted once, but Rex came back without the listener; see the daemon log"
             }, :ok}
        end

      {:error, reason} ->
        {%{state: "unknown", url: nil, detail: inspect(reason)}, :ok}
    end
  end

  @doc false
  def classify(status) do
    ts = status["tailscale"] || %{}
    state = ts["state"]

    cond do
      state == "running" and get_in(ts, ["https", "state"]) == "available" and
          is_binary(get_in(ts, ["https", "url"])) ->
        %{state: "tailscale", url: get_in(ts, ["https", "url"]), detail: nil}

      is_binary(state) and state not in ["", "disabled"] ->
        %{state: "tailscale_pending", url: nil, detail: "embedded Tailscale is #{state}"}

      not is_list(status["listeners"]) ->
        %{state: "unreported", url: nil, detail: "this Rex does not report its listeners"}

      port = tailnet_port(status["listeners"]) ->
        case self_dns_name() do
          {:ok, name} -> %{state: "tailnet_listener", url: "http://#{name}:#{port}", detail: nil}
          {:error, why} -> %{state: "tailnet_listener", url: nil, detail: why}
        end

      true ->
        %{state: "local_only", url: nil, detail: "the server has no tailnet listener"}
    end
  end

  defp tailnet_port(listeners) do
    Enum.find_value(listeners, fn
      %{"transport" => "tailscale", "endpoint" => "tailnet://" <> address} ->
        case String.split(address, ":") |> List.last() do
          "" -> nil
          port -> port
        end

      _ ->
        nil
    end)
  end

  defp self_dns_name do
    case TailnetPeers.read_status() do
      {:ok, %{"Self" => %{"DNSName" => name}}, _via} when is_binary(name) and name != "" ->
        {:ok, String.trim_trailing(name, ".")}

      {:ok, _, _} ->
        {:error, "tailscaled reports no name for this node"}

      {:error, _via, why} ->
        {:error, why}
    end
  end

  defp repair(runner, report) do
    case Shuttle.Host.rex_tailscale_hostname() do
      nil -> restart_with_listener(runner, report)
      hostname -> enable_tailscale(runner, hostname, report)
    end
  end

  defp enable_tailscale(runner, hostname, report) do
    case Rex.call(runner, "server.tailscale.enable", %{"hostname" => hostname}) do
      {:ok, _} ->
        Logger.info("Rex server was local-only; turned on embedded Tailscale as #{hostname}")

        case Rex.call(runner, "server.status", %{}) do
          {:ok, status} -> {classify(status), :ok}
          _ -> {report, :ok}
        end

      {:error, reason} ->
        {%{report | detail: "turning on embedded Tailscale failed: #{reason_text(reason)}"}, :ok}
    end
  end

  defp restart_with_listener(runner, report) do
    case TailnetPeers.read_status() do
      {:ok, %{"BackendState" => "Running"}, _via} ->
        case Rex.call(runner, "server.stop", %{"if_idle" => true}) do
          {:ok, _} ->
            Logger.info(
              "Rex server was local-only and idle; restarting it with the tailnet listener"
            )

            await_absent(runner, System.monotonic_time(:millisecond) + 5_000)
            {report, :restart}

          {:error, reason} ->
            {%{
               report
               | detail: "it restarts with the listener once idle: #{reason_text(reason)}"
             }, :ok}
        end

      {:ok, %{"BackendState" => state}, _via} ->
        {%{report | detail: "tailscaled is #{state}"}, :ok}

      {:ok, _, _} ->
        {%{report | detail: "tailscaled reports no state"}, :ok}

      {:error, _via, why} ->
        {%{report | detail: why}, :ok}
    end
  end

  defp await_absent(runner, deadline) do
    case Rex.whoami(runner) do
      {:error, :server_absent} ->
        :ok

      _ ->
        if System.monotonic_time(:millisecond) < deadline do
          Process.sleep(100)
          await_absent(runner, deadline)
        else
          :ok
        end
    end
  end

  defp reason_text({_tag, message}) when is_binary(message), do: String.trim(message)
  defp reason_text(reason), do: inspect(reason)
end
