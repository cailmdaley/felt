defmodule ShuttleWeb.CrossingController do
  @moduledoc """
  Posts and messages between two people's fleets (`Shuttle.Crossing`).

  * `POST /api/v1/crossing` — the owner's: `{person, envelope}`, what an
    agent of this fleet addressed to another person. Answers as that person's
    daemon did, 202 `queued_for_peer` when an agent message is held in
    `Shuttle.CrossingOutbox` for an offline doorway, 404 `no_doorway` when no
    host of this fleet reaches them, 502 `doorway_unreachable`, or 504
    `crossing_unconfirmed`.

  * `POST /api/v1/crossing/arrive` — a trusted person's, and the one route
    besides `/whoami` they may use: the envelope their daemon hands over. The
    sender is the caller (`ShuttleWeb.CallerPlug`). A post answers 200
    `{crossed: true, delivery: "board", id}`; a message answers as
    `/api/v1/deliver` does, with `crossed: true`. 422 `refused` says why
    nothing was taken.
  """

  use Phoenix.Controller, formats: [:json]

  alias Shuttle.Crossing

  def create(conn, %{"person" => person, "envelope" => %{} = envelope} = params)
      when is_binary(person) do
    reply(conn, Crossing.send(person, envelope, params["relayed"] == true))
  end

  def create(conn, _params),
    do: reply(conn, {400, %{error: "person and envelope are required"}})

  def arrive(conn, params) do
    case conn.assigns.caller do
      %{as: :trusted, person: person} ->
        reply(conn, Crossing.arrive(person, params))

      _owner ->
        reply(
          conn,
          {422,
           %{
             error: "refused",
             message: "this route takes what another person's daemon hands over"
           }}
        )
    end
  end

  defp reply(conn, {status, body}), do: conn |> put_status(status) |> json(body)
end
