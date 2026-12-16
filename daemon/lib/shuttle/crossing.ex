defmodule Shuttle.Crossing do
  @moduledoc """
  Posts and messages between two people's fleets, handed from one person's
  daemon straight to the other's.

  Each person has one *doorway*: the daemon whose people file
  (`Shuttle.People`) gives the other person a `doorway`, the loopback port
  their own daemon listens on beside it. Nothing else of one fleet knows
  anything of the other.

    * `send/2` carries what an agent of this fleet addressed to another
      person. The doorway hands it over; any other host forwards it to the
      host of its own fleet that reports a doorway to that person (`doorways`
      in `/api/v1/state`, which the remote registry already holds).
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

  alias Shuttle.{CLI, OriginRouter, People, ProcNetTcp, RemoteRegistry}

  # The other daemon may put a message in front of a worker on a third host.
  @hand_over_timeout_ms 45_000
  @receive_timeout_ms 60_000

  @doc """
  Hand `envelope` to `person`'s daemon: `{status, body}` as that daemon
  answered, or 404 `no_doorway` when no host of this fleet reaches them. A
  request another host of the fleet `relayed` here is handed over or refused,
  never passed on again.
  """
  @spec send(String.t(), map(), boolean()) :: {pos_integer(), map()}
  def send(person, envelope, relayed \\ false) when is_binary(person) and is_map(envelope) do
    case Map.fetch(People.doorways(), person) do
      {:ok, doorway} -> hand_over(person, doorway, envelope)
      :error when relayed -> {404, no_doorway(person)}
      :error -> through_fleet(person, envelope)
    end
  end

  # A loopback port is the person's only while one of their accounts holds
  # it: with their daemon down, anyone on the machine can listen there.
  defp hand_over(person, %{url: url, uids: uids}, envelope) do
    port = URI.parse(url).port
    listeners = ProcNetTcp.listeners(port, Shuttle.Env.app(:proc_net_root, "/proc"))

    cond do
      listeners == [] ->
        {502, unreachable(person, "nothing listens on port #{port}")}

      listeners -- uids != [] ->
        {502,
         unreachable(
           person,
           "port #{port} is held by uid #{Enum.join(listeners -- uids, ", ")}, " <>
             "which the people file does not give them"
         )}

      true ->
        # One request on one connection, and a redirect is an answer, never
        # followed: whoever holds the port could otherwise send this daemon's
        # request, made as its owner, back to it or to any host it reaches.
        OriginRouter.forward_client().post_once(
          url <> "/api/v1/crossing/arrive",
          Jason.encode!(envelope),
          "application/json",
          @hand_over_timeout_ms
        )
        |> answer(person)
    end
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

  defp answer({:ok, status, _body}, person) when status in 300..399,
    do: {502, unreachable(person, "their daemon answered with a redirect (#{status})")}

  defp answer({:ok, status, body}, person) do
    case Jason.decode(body) do
      {:ok, %{} = payload} -> {status, payload}
      _ -> {502, unreachable(person, "their daemon answered #{status}: #{body}")}
    end
  end

  # A timeout may have crossed; every other failure did not.
  defp answer({:error, :timeout}, person),
    do:
      {504,
       %{
         error: "crossing_unconfirmed",
         message: "#{person}'s daemon did not answer in time; it may have taken this"
       }}

  defp answer({:error, reason}, person), do: {502, unreachable(person, inspect(reason))}

  defp no_doorway(person),
    do: %{
      error: "no_doorway",
      message:
        "no host of this fleet has a doorway to #{person}: the daemon that shares a " <>
          "machine with theirs names it in its people file"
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
