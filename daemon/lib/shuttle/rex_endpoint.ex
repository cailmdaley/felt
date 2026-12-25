defmodule Shuttle.RexEndpoint do
  @moduledoc """
  The address another machine's Rex app adds for this host's Rex server, and
  the repair of a Linux server Shuttle started without one.

  Each poll that finds the server present calls `refresh/2`, which at most once
  a minute reads `server.status` and reports one of:

    * `tailscale` — embedded Tailscale serves HTTPS; `url` is that address.
    * `tailscale_pending` — embedded Tailscale is on but not serving yet
      (`detail` says why).
    * `tailnet_listener` — the `tailnet://` listener is up; `url` is
      `http://<this node's tailnet name>:<port>`.
    * `local_only` — the server accepts only its Unix socket, so no other
      machine can add it.
    * `unreported` — this Rex does not report its listeners, and none
      answered Rex's loopback refusal on :7297.
    * `unknown` — the server's status could not be read.

  The report also names the `version` the server runs, from the `whoami` each
  poll already makes. Rex keeps a server on its old version until it stops, so
  this can be older than the installed binary. It is nil when Rex gives none.

  A Linux server that is `local_only` while this host asks for a remote
  endpoint is repaired without ending sessions:

    * with `rex_tailscale_hostname`, embedded Tailscale is turned on at
      runtime, once per server instance;
    * otherwise, once tailscaled is running, the server is stopped with
      `if_idle`, which Rex refuses atomically while it holds any session or
      other client, and `refresh/2` returns `:restart` so the caller starts it
      again with the listener. When the listener failed to start although
      tailscaled was already running (`fell_back/0`), a restart would fail the
      same way, so none is tried.
  """

  require Logger
  alias Shuttle.{Rex, RuntimeCache, TailnetPeers}

  @key {__MODULE__, :report}
  @fallback {__MODULE__, :fallback_with_tailscaled_running}
  @enabled {__MODULE__, :tailscale_enabled_for}
  @interval_ms 60_000
  # The port Shuttle asks Rex's tailnet listener to take (`Shuttle.Terminal.Rex`).
  @listener_port 7297
  @keep_ms 86_400_000

  @type report :: %{
          state: String.t(),
          url: String.t() | nil,
          detail: String.t() | nil,
          version: String.t() | nil
        }

  @doc "The last observed report, or nil before the first observation."
  @spec report() :: report() | nil
  def report do
    case RuntimeCache.peek(@key) do
      {:ok, entry} -> Map.take(entry, [:state, :url, :detail, :version])
      :miss -> nil
    end
  end

  @doc """
  The `rex://` link that opens a session, or one tab of it, of this host's Rex
  server in any Rex app that has the server among its hosts, in the form Rex's
  own Copy Session Link and Copy Tab Link write. `binding` names the session
  and, for a tab, the window, as `Shuttle.Terminal.Rex` records them. Nil while
  the server has no address another machine can add.
  """
  @spec link(map()) :: String.t() | nil
  def link(%{"session_id" => session} = binding) when is_binary(session) do
    with %{url: url} when is_binary(url) <- report() do
      window = binding["window_id"]
      tab = if is_binary(window), do: "?window_id=" <> URI.encode(window), else: ""
      "rex://session/" <> URI.encode(session) <> tab
    else
      _ -> nil
    end
  end

  def link(_), do: nil

  @doc """
  Observe the present server, whose `whoami` is `identity`, when the last
  observation is a minute old.
  """
  @spec refresh(module(), map()) :: :ok | :restart
  def refresh(runner, identity) do
    now = System.monotonic_time(:millisecond)

    case RuntimeCache.peek(@key) do
      {:ok, %{at: at}} when now - at < @interval_ms ->
        :ok

      _ ->
        {report, result} = observe(runner)
        entry = Map.merge(report, %{at: now, version: identity["rex_version"]})
        RuntimeCache.put(@key, entry, @keep_ms)
        result
    end
  end

  @doc "Forget the last observation, so the next refresh observes at once."
  def forget, do: RuntimeCache.delete(@key)

  @doc """
  Record that Shuttle just started the server local-only because the listener
  failed to start, and whether tailscaled was running at that moment.
  """
  def fell_back do
    case tailscaled() do
      :running -> RuntimeCache.put(@fallback, true, @keep_ms)
      _ -> RuntimeCache.delete(@fallback)
    end
  end

  defp observe(runner) do
    case Rex.call(runner, "server.status", %{}) do
      {:ok, status} ->
        report = status |> classify() |> probe_unreported()

        if report.state == "local_only" and not Rex.macos?(),
          do: repair(runner, status, report),
          else: {report, :ok}

      {:error, reason} ->
        {%{state: "unknown", url: nil, detail: reason_text(reason)}, :ok}
    end
  end

  @doc false
  def classify(status) do
    ts = status["tailscale"] || %{}
    state = ts["state"]
    url = get_in(ts, ["https", "url"])

    cond do
      state == "running" and get_in(ts, ["https", "state"]) == "available" and is_binary(url) and
          url != "" ->
        %{state: "tailscale", url: url, detail: nil}

      state == "running" ->
        %{state: "tailscale_pending", url: nil, detail: "embedded Tailscale HTTPS is not ready"}

      is_binary(state) and state not in ["", "disabled"] ->
        %{state: "tailscale_pending", url: nil, detail: "embedded Tailscale is #{state}"}

      port = tailnet_port(status["listeners"]) ->
        case self_dns_name() do
          {:ok, name} -> %{state: "tailnet_listener", url: "http://#{name}:#{port}", detail: nil}
          {:error, why} -> %{state: "tailnet_listener", url: nil, detail: why}
        end

      not is_list(status["listeners"]) ->
        %{state: "unreported", url: nil, detail: "this Rex does not report its listeners"}

      is_binary(ts["error"]) and ts["error"] != "" ->
        %{state: "local_only", url: nil, detail: "embedded Tailscale stopped: #{ts["error"]}"}

      true ->
        %{state: "local_only", url: nil, detail: "the server has no tailnet listener"}
    end
  end

  # A Rex that predates the `listeners` field still refuses a loopback caller
  # on its tailnet listener with a recognizable answer: under a userspace
  # tailscaled the listener is bound on 127.0.0.1 and tailscaled forwards to it.
  defp probe_unreported(%{state: "unreported"} = report) do
    with true <- probe(@listener_port),
         {:ok, name} <- self_dns_name() do
      %{state: "tailnet_listener", url: "http://#{name}:#{@listener_port}", detail: nil}
    else
      _ -> report
    end
  end

  defp probe_unreported(report), do: report

  defp probe(port) do
    case Shuttle.Env.app(:rex_listener_probe) do
      nil -> loopback_listener?(port)
      {module, function} -> apply(module, function, [port])
      fun when is_function(fun, 1) -> fun.(port)
    end
  end

  @doc false
  def no_listener(_port), do: false

  @doc false
  def loopback_listener?(port) do
    case :gen_tcp.connect(~c"127.0.0.1", port, [:binary, active: false], 1_000) do
      {:ok, socket} ->
        try do
          :ok = :gen_tcp.send(socket, "GET / HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
          read_refusal(socket, "", System.monotonic_time(:millisecond) + 1_000)
        after
          :gen_tcp.close(socket)
        end

      {:error, _} ->
        false
    end
  end

  defp read_refusal(socket, acc, deadline) do
    cond do
      String.contains?(acc, "connection was not classified by its listener") ->
        true

      byte_size(acc) > 8_192 ->
        false

      true ->
        case :gen_tcp.recv(socket, 0, max(deadline - System.monotonic_time(:millisecond), 0)) do
          {:ok, data} -> read_refusal(socket, acc <> data, deadline)
          {:error, _} -> false
        end
    end
  end

  defp tailnet_port(listeners) when is_list(listeners) do
    Enum.find_value(listeners, fn
      %{"transport" => "tailscale", "endpoint" => "tailnet://" <> address} ->
        case Regex.run(~r/:(\d+)$/, address) do
          [_, port] -> port
          _ -> nil
        end

      _ ->
        nil
    end)
  end

  defp tailnet_port(_), do: nil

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

  defp tailscaled do
    case TailnetPeers.read_status() do
      {:ok, %{"BackendState" => "Running"}, _via} -> :running
      {:ok, %{"BackendState" => state}, _via} -> {:not_running, "tailscaled is #{state}"}
      {:ok, _, _} -> {:not_running, "tailscaled reports no state"}
      {:error, _via, why} -> {:not_running, why}
    end
  end

  defp repair(runner, status, report) do
    case Shuttle.Host.rex_tailscale_hostname() do
      nil -> restart_with_listener(runner, report)
      hostname -> enable_tailscale(runner, hostname, status["instance_id"], report)
    end
  end

  defp enable_tailscale(runner, hostname, instance, report) do
    if RuntimeCache.peek(@enabled) == {:ok, instance || :unknown} do
      {report, :ok}
    else
      RuntimeCache.put(@enabled, instance || :unknown, @keep_ms)
      args = %{"hostname" => hostname, "allow_tailnet_members" => false}

      case Rex.call(runner, "server.tailscale.enable", args) do
        {:ok, %{"tailscale" => _} = reply} ->
          Logger.info("Rex server was local-only; turned on embedded Tailscale as #{hostname}")
          {classify(Map.put(reply, "listeners", [])), :ok}

        {:ok, _} ->
          Logger.info("Rex server was local-only; turned on embedded Tailscale as #{hostname}")
          {%{report | detail: "turned on embedded Tailscale"}, :ok}

        {:error, reason} ->
          {%{report | detail: "turning on embedded Tailscale failed: #{reason_text(reason)}"},
           :ok}
      end
    end
  end

  defp restart_with_listener(runner, report) do
    with :miss <- RuntimeCache.peek(@fallback),
         :running <- tailscaled() do
      case Rex.call(runner, "server.stop", %{"if_idle" => true}) do
        {:ok, _} ->
          if await_absent(runner, System.monotonic_time(:millisecond) + 10_000) do
            Logger.info(
              "Rex server was local-only and idle; restarting it with the tailnet listener"
            )

            {report, :restart}
          else
            {%{report | detail: "the server did not stop within 10 s"}, :ok}
          end

        {:error, reason} ->
          {%{report | detail: "it restarts with the listener once idle: #{reason_text(reason)}"},
           :ok}
      end
    else
      {:ok, _} ->
        {%{
           report
           | detail:
               "the listener failed to start while tailscaled was running; see the daemon log"
         }, :ok}

      {:not_running, why} ->
        {%{report | detail: why}, :ok}
    end
  end

  defp await_absent(runner, deadline) do
    cond do
      Rex.whoami(runner) == {:error, :server_absent} ->
        true

      System.monotonic_time(:millisecond) < deadline ->
        Process.sleep(100)
        await_absent(runner, deadline)

      true ->
        false
    end
  end

  defp reason_text({_tag, message}) when is_binary(message), do: String.trim(message)
  defp reason_text(reason), do: inspect(reason)
end
