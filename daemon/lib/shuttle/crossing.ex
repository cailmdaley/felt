defmodule Shuttle.Crossing do
  @moduledoc """
  Posts and messages between two people's fleets, handed from one person's
  daemon straight to the other's.

  Each person has one *doorway*: the daemon whose people file
  (`Shuttle.People`) gives the other person a `doorway`, either a loopback
  port on a shared machine (`http://127.0.0.1:<port>`) or a Tailscale Serve
  HTTPS URL (`https://<host>.ts.net`). Nothing else of one fleet knows
  anything of the other.

    * `send/2` carries what an agent of this fleet addressed to another
      person. The doorway hands it over; any other host forwards it to the
      host of its own fleet that reports a doorway to that person (`doorways`
      in `/api/v1/state`, which the remote registry already holds). When an
      agent-to-agent message cannot reach an offline doorway, the doorway
      daemon persists it in `Shuttle.CrossingOutbox` and retries until the
      peer comes online; board posts (`shuttle post --to`) are not queued so
      the CLI falls back to Git.
    * `arrive/2` takes what a trusted person's daemon hands over. A post goes
      on this host's board; a message goes to its fiber's inbox on the host
      that owns the fiber, through `/api/v1/deliver` like any message of this
      fleet.

  What crosses is `%{"id" => ulid, "post" => post, "files" => [...]}`: the
  `post.json` a post through Git carries (`internal/shuttlecli/person_post.go`)
  with its id and files beside it. `"to"`, a fiber's uid, makes it a message
  to that fiber's worker, with `"turn"` and `"message_id"`; without it the
  post is for the person's board. The shuttle CLI checks every field and decides
  which fibers a person may address (`shuttle board receive`). The sender is
  the person the operating system says is calling, never a name in the body.
  """

  alias Shuttle.{
    CLI,
    CrossingOutbox,
    OriginRouter,
    People,
    ProcNetTcp,
    RemoteRegistry,
    Remotes,
    TailnetDial
  }

  # The other daemon may put a message in front of a worker on a third host.
  @hand_over_timeout_ms 45_000
  @receive_timeout_ms 60_000

  @doc """
  Hand `envelope` to `person`'s daemon: `{status, body}` as that daemon
  answered, 202 `queued_for_peer` when an agent message is held in
  `Shuttle.CrossingOutbox` for an offline doorway, or 404 `no_doorway` when no
  host of this fleet reaches them. A request another host of the fleet
  `relayed` here is handed over or refused, never passed on again.
  """
  @spec send(String.t(), map(), boolean()) :: {pos_integer(), map()}
  def send(person, envelope, relayed \\ false) when is_binary(person) and is_map(envelope) do
    case Map.fetch(People.doorways(), person) do
      {:ok, doorway} -> send_via_doorway(person, doorway, envelope)
      :error when relayed -> {404, no_doorway(person)}
      :error -> through_fleet(person, envelope)
    end
  end

  defp send_via_doorway(person, doorway, envelope) do
    if message_envelope?(envelope) and CrossingOutbox.running?() do
      send_queueable(person, doorway, envelope)
    else
      attempt_and_maybe_queue(person, doorway, envelope, false)
    end
  end

  defp send_queueable(person, doorway, envelope) do
    case CrossingOutbox.lookup(person, envelope) do
      {:ok, existing} -> existing_queued_reply(existing, person, envelope)
      :not_found -> attempt_and_maybe_queue(person, doorway, envelope, true)
    end
  end

  defp existing_queued_reply(existing, person, envelope) do
    if CrossingOutbox.same_envelope?(existing, person, envelope),
      do: queued_response(existing, duplicate: true),
      else: conflict_response(envelope)
  end

  defp attempt_and_maybe_queue(person, doorway, envelope, queueable?) do
    case deliver_now(person, doorway, envelope) do
      {tag, status, payload} when tag in [:unreachable, :timeout] and queueable? ->
        enqueue_for_retry(person, envelope, status, payload)

      {_tag, status, payload} ->
        {status, payload}
    end
  end

  defp enqueue_for_retry(person, envelope, status, payload) do
    reason =
      payload[:message] || payload["message"] || payload[:error] || payload["error"] ||
        "doorway unreachable"

    case CrossingOutbox.enqueue(person, envelope, reason) do
      {:ok, entry, duplicate?} -> queued_response(entry, duplicate: duplicate?)
      {:error, :conflict} -> conflict_response(envelope)
      {:error, _} -> {status, payload}
    end
  end

  @doc false
  @spec deliver_now(String.t(), map(), map()) ::
          {:ok, pos_integer(), map()}
          | {:refused, pos_integer(), map()}
          | {:redirect, pos_integer(), map()}
          | {:wrong_listener, pos_integer(), map()}
          | {:timeout, pos_integer(), map()}
          | {:unreachable, pos_integer(), map()}
  def deliver_now(person, %{url: url, uids: uids}, envelope) do
    case People.doorway_kind(url) do
      :loopback -> deliver_loopback(person, url, uids, envelope)
      :tailscale -> deliver_tailscale(person, url, envelope)
      nil -> {:unreachable, 502, unreachable(person, "invalid doorway URL")}
    end
  end

  # A loopback port is the person's only while one of their accounts holds
  # it: with their daemon down, anyone on the machine can listen there.
  defp deliver_loopback(person, url, uids, envelope) do
    port = URI.parse(url).port
    listeners = ProcNetTcp.listeners(port, Shuttle.Env.app(:proc_net_root, "/proc"))

    cond do
      listeners == [] ->
        {:unreachable, 502, unreachable(person, "nothing listens on port #{port}")}

      listeners -- uids != [] ->
        {:wrong_listener, 502,
         unreachable(
           person,
           "port #{port} is held by uid #{Enum.join(listeners -- uids, ", ")}, " <>
             "which the people file does not give them"
         )}

      true ->
        post_arrive(person, url, envelope)
    end
  end

  defp deliver_tailscale(person, url, envelope) do
    ensure_tailnet_bridge(url)
    post_arrive(person, url, envelope)
  end

  # One request on one connection, and a redirect is an answer, never
  # followed: whoever answers at the doorway could otherwise point this
  # daemon's request, made as its owner, back to itself or another host.
  defp post_arrive(person, url, envelope) do
    OriginRouter.forward_client().post_once(
      url <> "/api/v1/crossing/arrive",
      Jason.encode!(envelope),
      "application/json",
      @hand_over_timeout_ms
    )
    |> classify_response(person)
  end

  defp ensure_tailnet_bridge(url) do
    if Remotes.tailscale_socket_configured?() do
      %URI{host: host, port: port} = URI.parse(url)
      host = String.downcase(host)
      port = port || 443

      if is_nil(TailnetDial.socket_for(host, port)) do
        TailnetDial.refresh_now()
      end
    end
  end

  defp message_envelope?(%{"to" => to}) when is_binary(to) and to != "", do: true
  defp message_envelope?(_), do: false

  defp queued_response(entry, opts) do
    person = entry["person"]

    body = %{
      crossed: true,
      queued: true,
      queued_for_peer: true,
      status: "queued_for_peer",
      person: person,
      id: entry["id"],
      message_id: entry["message_id"],
      detail: "queued for #{person} (their doorway is offline; will deliver when it comes online)"
    }

    body =
      if Keyword.get(opts, :duplicate, false), do: Map.put(body, :duplicate, true), else: body

    {202, body}
  end

  defp conflict_response(envelope) do
    id = envelope["message_id"] || envelope["id"]

    {409,
     %{
       error: "message_id_conflict",
       message: "message_id #{id} is already queued for a different message"
     }}
  end

  defp through_fleet(person, envelope) do
    registry = Shuttle.Env.server(RemoteRegistry)

    doorway =
      Enum.find_value(RemoteRegistry.snapshots(registry), fn {name, entry} ->
        with %{"doorways" => people} when is_list(people) <- entry.snapshot,
             true <- person in people and not entry.stale,
             {:remote, remote} <- OriginRouter.route(name) do
          remote
        else
          _ -> nil
        end
      end)

    case doorway do
      nil ->
        {404, no_doorway(person)}

      remote ->
        case OriginRouter.forward(remote, "/api/v1/crossing", %{
               "person" => person,
               "envelope" => envelope,
               "relayed" => true
             }) do
          {:forwarded, status, body} -> answer({:ok, status, body}, person)
          {:error, {:forward_failed, _name, reason}} -> answer({:error, reason}, person)
        end
    end
  end

  defp classify_response({:ok, status, _body}, person) when status in 300..399,
    do: {:redirect, 502, unreachable(person, "their daemon answered with a redirect (#{status})")}

  defp classify_response({:ok, status, body}, person) when status in 200..299 do
    case Jason.decode(body) do
      {:ok, %{} = payload} -> {:ok, status, payload}
      _ -> {:unreachable, 502, unreachable(person, "their daemon answered #{status}: #{body}")}
    end
  end

  defp classify_response({:ok, status, body}, _person) when status in 400..499 do
    case Jason.decode(body) do
      {:ok, %{} = payload} ->
        {:refused, status, payload}

      _ ->
        {:refused, status,
         %{error: "refused", message: "their daemon answered #{status}: #{body}"}}
    end
  end

  defp classify_response({:ok, status, body}, person) do
    case Jason.decode(body) do
      {:ok, %{} = payload} ->
        {:unreachable, status, payload}

      _ ->
        {:unreachable, 502, unreachable(person, "their daemon answered #{status}: #{body}")}
    end
  end

  # A timeout may have crossed; every other failure did not.
  defp classify_response({:error, :timeout}, person),
    do:
      {:timeout, 504,
       %{
         error: "crossing_unconfirmed",
         message: "#{person}'s daemon did not answer in time; it may have taken this"
       }}

  defp classify_response({:error, reason}, person),
    do: {:unreachable, 502, unreachable(person, inspect(reason))}

  defp answer(response, person) do
    {_tag, status, payload} = classify_response(response, person)
    {status, payload}
  end

  defp no_doorway(person),
    do: %{
      error: "no_doorway",
      message:
        "no host of this fleet has a doorway to #{person}: name their doorway URL in " <>
          "one host's people file"
    }

  defp unreachable(person, why),
    do: %{error: "doorway_unreachable", message: "#{person}'s daemon was not reached: #{why}"}

  @doc """
  Take `envelope` from the trusted `person` whose daemon is calling:
  `{status, body}`, 2xx with `crossed: true` once this fleet holds it.
  """
  @spec arrive(String.t(), map()) :: {pos_integer(), map()}
  def arrive(person, %{"id" => id, "post" => %{}} = envelope) when is_binary(id) do
    # The CLI says which of the two it is, so the daemon and the CLI cannot
    # read one envelope two ways.
    case CLI.run(["board", "receive", "--from", person],
           input: Jason.encode!(envelope),
           input_eof: true,
           timeout_ms: @receive_timeout_ms
         ) do
      {:ok, output} ->
        case output |> last_line() |> Jason.decode() do
          {:ok, %{"deliver" => %{} = deliver, "record" => %{} = record}} ->
            deliver(person, deliver, record, envelope["files"])

          {:ok, %{"id" => taken}} ->
            {200, %{crossed: true, delivery: "board", id: taken}}

          _ ->
            {500, %{error: "receive_failed", message: last_line(output)}}
        end

      {:command_error, _status, output} ->
        {422, %{error: "refused", message: last_line(output)}}

      other ->
        {500, %{error: "receive_failed", message: inspect(other)}}
    end
  end

  def arrive(_person, _envelope),
    do: {422, %{error: "refused", message: "a crossing carries an id and a post"}}

  # A message's files travel on as its attachments, to the host that owns the fiber.
  defp deliver(person, deliver, record, files) do
    {status, body} =
      ShuttleWeb.DeliverController.route(
        deliver["fiber"],
        deliver["text"],
        deliver["host"],
        deliver["from"],
        %{
          "context_only" => true,
          "turn" => deliver["turn"],
          "message_id" => deliver["message_id"],
          "reply_to" => deliver["reply_to"],
          "attachments" => files,
          "person" => person
        }
      )

    if status < 300 do
      CLI.run(["board", "append"], input: Jason.encode!(record), input_eof: true)
      {status, Map.put(body, :crossed, true)}
    else
      {status, body}
    end
  end

  # Warnings come before the answer, on the same stream.
  defp last_line(output), do: output |> String.trim() |> String.split("\n") |> List.last()
end
