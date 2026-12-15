defmodule ShuttleWeb.CallerPlug do
  @moduledoc """
  Resolves who is calling as `conn.assigns.caller`:

      %{
        as: :owner | :trusted | nil,
        person: String.t() | nil,
        login: String.t() | nil,
        uid: pos_integer() | nil,
        via: :local | :proxy,
        identity: :on | :off,
        why: String.t() | nil
      }

  `as: nil` is nobody, and `why` then says what was missing. `TrustPlug`
  decides what each may reach.

  With no people file (`Shuttle.People`), identity checking is off and every
  caller the listener admits is the owner. With one:

    * A TCP connection whose peer uid (`PeerPlug`, resolved on shared hosts)
      is not the daemon's own is the trusted person the people file names for
      that uid, whatever headers it carries: the kernel says which account
      opened the socket, and everything that account sends is its own claim.
      Otherwise:
    * A request with no proxy headers (`peer.forwarded` is false) was written
      by a process that reached the listener directly: the CLI, a hook, an ssh
      tunnel. The listener's own boundary (loopback, the uid gate, the socket
      directory's mode) already says that process acts for the owner.
    * A request with proxy headers is whoever `Tailscale-User-Login` names in
      the people file, and nobody when the header is absent or names no one.
      `tailscale serve` sets that header from the tailnet's own record of the
      caller and removes any the client sent; tagged machines and Funnel
      traffic get none. A different front proxy must remove `Tailscale-*`
      request headers itself.
    * On a TCP listener the last two rules hold only while tailnet peers
      cannot reach the port around serve (`Shuttle.TailnetBypass`). While they
      can, every such caller is nobody.

  An unreadable people file leaves local callers the owner and makes every
  proxied caller nobody.
  """

  @behaviour Plug

  import Plug.Conn

  alias Shuttle.People

  @impl true
  def init(opts), do: opts

  @impl true
  def call(conn, _opts), do: assign(conn, :caller, resolve(conn.assigns.peer, People.read()))

  defp resolve(peer, :off),
    do: %{
      as: :owner,
      person: nil,
      login: peer.tailscale_login,
      uid: nil,
      via: via(peer),
      identity: :off,
      why: nil
    }

  defp resolve(peer, people) do
    caller = %{
      as: nil,
      person: nil,
      login: nil,
      uid: nil,
      via: via(peer),
      identity: :on,
      why: nil
    }

    case co_tenant(peer) do
      nil -> by_request(caller, peer, people)
      uid -> by_uid(%{caller | uid: uid, via: :local}, people)
    end
  end

  defp co_tenant(%{uid: uid}) when is_integer(uid),
    do: if(uid != Shuttle.Env.app(:peer_gate_expected_uid), do: uid)

  defp co_tenant(_peer), do: nil

  defp by_uid(%{uid: uid} = caller, {:on, known}) when is_map_key(known, uid),
    do: %{caller | as: known[uid].as, person: known[uid].name}

  defp by_uid(caller, _people),
    do: %{caller | why: "uid #{caller.uid} is not in this host's people file"}

  defp by_request(caller, peer, people) do
    with :closed <- bypass(peer),
         {:proxied, login} when is_binary(login) <- claim(peer),
         {:on, known} <- people,
         %{as: as, name: name} <- Map.get(known, String.downcase(login)) do
      %{caller | as: as, person: name, login: login}
    else
      :local ->
        %{caller | as: :owner}

      {:open, reason} ->
        %{caller | login: peer.tailscale_login, why: reason}

      {:proxied, nil} ->
        %{caller | why: "the request came through a proxy that named no Tailscale login"}

      {:invalid, _message} ->
        %{caller | login: peer.tailscale_login, why: "this host's people file is invalid"}

      nil ->
        %{
          caller
          | login: peer.tailscale_login,
            why: "the Tailscale login #{peer.tailscale_login} is not in this host's people file"
        }
    end
  end

  defp bypass(%{transport: :tcp}), do: Shuttle.TailnetBypass.check()
  defp bypass(_peer), do: :closed

  defp claim(%{forwarded: false}), do: :local
  defp claim(%{tailscale_login: login}), do: {:proxied, login}

  defp via(%{forwarded: true}), do: :proxy
  defp via(_peer), do: :local
end
