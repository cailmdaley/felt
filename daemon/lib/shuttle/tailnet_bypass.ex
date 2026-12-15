defmodule Shuttle.TailnetBypass do
  @moduledoc """
  Whether a tailnet peer can reach the daemon's TCP listener without passing
  through `tailscale serve`.

  A `tailscaled` in userspace-networking mode relays a tailnet connection to
  its node's address on port N to `127.0.0.1:N` unless serve holds port N. The
  relayed connection comes from `tailscaled`'s own uid and carries the
  client's bytes untouched: it has no proxy headers unless the client wrote
  them, and any it wrote are the client's own claims. While that path exists,
  neither "no proxy headers means a local caller" nor `Tailscale-User-Login`
  can be believed on the listener.

  `tailscale serve --bg --http=N http://127.0.0.1:N` closes it: `tailscaled`
  then answers port N itself, as serve, and sets the identity headers.
  `check/0` asks the `tailscaled`s this host can know of, whatever it dials
  remotes through: the one `defaults.tailscale_socket` names and
  `bin/tailscaled-launch`'s default socket. It answers:

    * `:closed` — the listener is a Unix socket; or neither `tailscaled` is
      running; or, on each that is, serve holds the listener's port with an
      HTTP or HTTPS handler and forwards no raw TCP to it.
    * `{:open, reason}` — on one of them serve does not hold the port, or
      forwards raw TCP to it from another port, or its configuration could not
      be read; or `defaults.https_proxy` names `tailscaled`'s outbound proxy,
      a loopback listener the same relay hands to tailnet peers, who can then
      call the daemon through it as a local process. `reason` names the
      repair.

  A `tailscaled` at any other socket (a second node under the same account, a
  system one in userspace mode) is not checked, and neither is a
  `--socks5-server` or any other relay the owner runs on loopback. The answer
  is cached for a second.
  """

  alias Shuttle.Remotes

  @ttl_ms 1_000
  @timeout_ms 2_000

  @spec check() :: :closed | {:open, String.t()}
  def check do
    case Shuttle.Host.parse_listen(Shuttle.listen()) do
      {:ok, {:tcp, _ip, port}} ->
        Shuttle.RuntimeCache.fetch({__MODULE__, port}, @ttl_ms, fn -> read(port) end)

      _ ->
        :closed
    end
  end

  defp read(port) do
    with :closed <- outbound_proxy() do
      Enum.find_value(sockets(), :closed, fn socket ->
        with :closed <- ask(socket, port), do: nil
      end)
    end
  end

  defp outbound_proxy do
    case Remotes.https_proxy() do
      nil ->
        :closed

      {host, proxy_port} ->
        {:open,
         "defaults.https_proxy names tailscaled's outbound proxy on #{host}:#{proxy_port}, " <>
           "which tailnet peers can reach and call the daemon through; dial remotes through " <>
           "defaults.tailscale_socket instead"}
    end
  end

  defp sockets do
    configured =
      case Remotes.tailscale_socket_source() do
        {:configured, _} -> [Remotes.tailscale_socket() || :unusable]
        _ -> []
      end

    default =
      case Remotes.default_tailscale_socket_check() do
        {:ok, path} -> [path]
        {:refused, path, why} -> [{:refused, "#{path}: #{why}"}]
        :absent -> []
      end

    Enum.uniq(configured ++ default)
  end

  defp ask(:unusable, _port),
    do: {:open, "defaults.tailscale_socket in remotes.json is not a usable socket path"}

  defp ask({:refused, why}, _port),
    do: {:open, "the default tailscaled socket cannot be trusted (#{why})"}

  defp ask(socket, port) do
    case Shuttle.LocalAPI.get(socket, "/localapi/v0/serve-config", @timeout_ms) do
      # Nothing answers on the socket: no tailscaled is running to relay anything.
      {:error, {:connect, reason}} when reason in [:enoent, :econnrefused] ->
        :closed

      {:ok, 200, body} ->
        case Jason.decode(body) do
          {:ok, %{} = config} -> judge(config, port)
          {:ok, nil} -> judge(%{}, port)
          _ -> {:open, "tailscaled's serve configuration is not a JSON object"}
        end

      {:ok, status, _body} ->
        {:open, "tailscaled answered HTTP #{status} for its serve configuration"}

      {:error, reason} ->
        {:open, "tailscaled's serve configuration could not be read (#{inspect(reason)})"}
    end
  end

  # A raw forward counts wherever serve keeps it: in the background
  # configuration, a foreground session's, or a service's. Only the background
  # configuration holds the port.
  defp judge(config, port) do
    tcp = config["TCP"] || %{}

    scoped =
      for scope <- ["Foreground", "Services"],
          {_name, %{"TCP" => %{} = tcp}} <- config[scope] || %{},
          do: tcp

    forward =
      Enum.find_value([tcp | scoped], fn tcp ->
        Enum.find_value(tcp, fn
          {from, %{"TCPForward" => to}} when is_binary(to) ->
            String.ends_with?(to, ":#{port}") && from

          _ ->
            nil
        end)
      end)

    cond do
      forward ->
        {:open,
         "tailscale serve forwards raw TCP from port #{forward} to the daemon's port #{port}, " <>
           "which carries no identity; stop it (tailscale serve --tcp=#{forward} off)"}

      match?(%{"HTTP" => true}, tcp[Integer.to_string(port)]) or
          match?(%{"HTTPS" => true}, tcp[Integer.to_string(port)]) ->
        :closed

      true ->
        {:open,
         "tailscale serve does not hold port #{port}, so tailnet peers can reach the daemon " <>
           "without it; run: tailscale serve --bg --http=#{port} http://127.0.0.1:#{port}"}
    end
  end
end
