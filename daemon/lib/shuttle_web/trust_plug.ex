defmodule ShuttleWeb.TrustPlug do
  @moduledoc """
  Refuses a request its caller (`CallerPlug`) may not make.

  Every route is the owner's alone unless `@trusted` lists it, so a route
  added to the router is owner-only until it is listed here. The check runs in
  the endpoint, ahead of static assets and the router: the board, its bundle
  and every API route are behind it.

  A refusal is JSON that says who the daemon takes the caller to be: 401
  `caller_unknown` for nobody, 403 `owner_only` for a trusted person on one of
  the owner's routes. Each is logged with the caller's login or uid, once a
  minute per caller.
  """

  @behaviour Plug

  import Plug.Conn
  require Logger

  # The routes a trusted person may use.
  @trusted [
    {"GET", ~w(api v1 whoami)},
    {"POST", ~w(api v1 crossing arrive)}
  ]

  @impl true
  def init(opts), do: opts

  @impl true
  def call(conn, _opts) do
    open = {conn.method, conn.path_info} in @trusted

    case conn.assigns.caller do
      %{as: :owner} -> conn
      %{as: :trusted} when open -> conn
      caller -> refuse(conn, caller, open)
    end
  end

  @doc "A caller as the API reports it: to the caller in `/whoami` and in a refusal."
  @spec describe(map()) :: map()
  def describe(caller) do
    %{
      as: caller.as && Atom.to_string(caller.as),
      person: caller.person,
      login: caller.login,
      uid: caller.uid,
      via: Atom.to_string(caller.via)
    }
  end

  defp refuse(conn, caller, open) do
    route = "#{conn.method} #{conn.request_path}"

    {status, error, message} =
      case caller do
        %{as: nil, why: why} ->
          {401, "caller_unknown",
           "#{route} is for #{if open, do: "the owner and trusted people", else: "the owner alone"}, " <>
             "and this daemon does not know who you are: #{why}."}

        %{person: person} ->
          {403, "owner_only",
           "#{route} is for the owner alone. This daemon takes you to be #{person} " <>
             "(#{caller.login || "uid #{caller.uid}"}), a trusted person."}
      end

    # Keyed by what the daemon decided, never by a header a client wrote: a
    # login reaches `person` or `why` only once serve has vouched for it.
    if ShuttleWeb.PeerGateThrottle.allow_warning?({:caller, caller.person, caller.why}) do
      Logger.warning(
        "refused #{route}: caller login=#{inspect(caller.login, printable_limit: 200)} " <>
          "uid=#{inspect(caller.uid)} person=#{inspect(caller.person)} " <>
          "as=#{inspect(caller.as)} via=#{caller.via}" <>
          if(caller.why, do: " (#{caller.why})", else: "")
      )
    end

    conn
    |> put_resp_content_type("application/json")
    |> send_resp(
      status,
      Jason.encode!(%{error: error, caller: describe(caller), message: message})
    )
    |> halt()
  end
end
