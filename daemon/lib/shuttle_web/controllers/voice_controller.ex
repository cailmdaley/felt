defmodule ShuttleWeb.VoiceController do
  @moduledoc "Recorder-addressed live voice state and controls."
  use Phoenix.Controller, formats: [:json]
  alias Shuttle.{RecorderRouter, Voice}

  def show(conn, params), do: route(conn, params, :show, "/api/v1/voice")
  def update(conn, params), do: route(conn, params, :update, "/api/v1/voice")
  def target(conn, params), do: route(conn, params, :target, "/api/v1/voice/target")
  def toggle(conn, params), do: route(conn, params, :toggle, "/api/v1/voice/toggle")
  def discard(conn, params), do: route(conn, params, :discard, "/api/v1/voice/discard")
  def recover(conn, params), do: route(conn, params, :recover, "/api/v1/voice/recover")

  @doc """
  `POST /api/v1/voice/dictate {text}` gives `text` to the voice target, pinned
  or followed, as the human's spoken line, whether or not Listen is on: a
  phone Shortcut's one dictated turn. The recorder is chosen as for every voice
  control, and the line goes to the target's owner through `/deliver` with
  `live_input`. Every answer carries `summary`, one line saying where the text
  went or why it did not, for the Shortcut to show.
  """
  def dictate(conn, params) do
    {status, body} =
      cond do
        not (is_binary(params["text"]) and String.trim(params["text"]) != "") ->
          {400, %{error: "text is required"}}

        true ->
          case RecorderRouter.select_start(Map.drop(params, ["prefer", "source"])) do
            {:ok, :local} ->
              dictate_local(params["text"])

            {:ok, {:remote, remote}} ->
              RecorderRouter.forward_control(
                remote,
                "/api/v1/voice/dictate",
                Map.take(params, ["text"])
              )

            {:error, message} ->
              {400, %{error: message}}
          end
      end

    conn |> put_status(status) |> json(with_summary(body))
  end

  defp dictate_local(text) do
    own = Shuttle.Poller.own_host_id()

    case Voice.snapshot().target do
      %{"fiber_id" => id} = target ->
        id_bytes = Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)
        context = %{"message_id" => "dictate-" <> id_bytes, "live_input" => true}

        {status, result} =
          ShuttleWeb.DeliverController.route(id, text, target["origin"], "human", context)

        delivered = field(result, :delivered)
        name = target["name"] || id

        summary =
          case delivered do
            true -> "Sent to #{name}"
            nil -> "Sent to #{name}, arrival unconfirmed"
            false -> "Not sent to #{name}: #{field(result, :error) || field(result, :detail)}"
          end

        body =
          %{
            summary: summary,
            target: Map.take(target, ~w(fiber_id name origin pinned)),
            delivered: delivered,
            detail: field(result, :detail),
            error: field(result, :error),
            recorder: own
          }
          |> Map.reject(fn {_, value} -> is_nil(value) end)
          |> Map.put(:delivered, delivered)

        {status, body}

      _ ->
        {422,
         %{
           error: "voice has no target: open a card in Rex or pin Listen to one",
           recorder: own
         }}
    end
  end

  defp field(map, key), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))

  defp with_summary(%{"summary" => _} = body), do: body
  defp with_summary(%{summary: _} = body), do: body
  defp with_summary(body), do: Map.put(body, :summary, "Not sent: #{field(body, :error)}")

  @doc """
  The board's one live stream. Streams the target as server-sent `target` events,
  the current one on connect, while the recorder is on this host. Every stream
  carries `page` events from `open/2`. A comment every 15 s holds the connection.
  """
  def events(conn, params) do
    recorder =
      match?({:ok, :local}, RecorderRouter.select_start(Map.delete(params, "prefer")))

    if recorder, do: Voice.subscribe()
    Registry.register(Shuttle.Voice.Streams, :board_open, nil)

    conn =
      conn
      |> put_resp_content_type("text/event-stream")
      |> put_resp_header("cache-control", "no-cache, no-transform")
      |> put_resp_header("x-accel-buffering", "no")
      |> send_chunked(200)

    first = if recorder, do: event("target", Voice.snapshot().target), else: ": open\n\n"

    case chunk(conn, first) do
      {:ok, conn} -> stream(conn)
      {:error, _} -> conn
    end
  end

  @doc """
  `POST /api/v1/board/open {fiber_id, origin?, page}` asks every board in the
  fleet to show a page of a fiber: `constitution`, `tapestry` or `files`. The
  origin defaults to this host. This daemon tells its own boards and passes the
  request, marked `forwarded`, to every other daemon in the fleet, which tells
  only its own: a worker on any host reaches the board the human is looking at.
  """
  def open(conn, %{"fiber_id" => id, "page" => page} = params)
      when is_binary(id) and id != "" and page in ~w(constitution tapestry files) do
    open = %{fiber_id: id, origin: params["origin"] || Shuttle.Poller.own_host_id(), page: page}

    Registry.dispatch(Shuttle.Voice.Streams, :board_open, fn entries ->
      for {pid, _} <- entries, do: send(pid, {:board_open, open})
    end)

    unless params["forwarded"] == true, do: forward_open(open)
    json(conn, %{ok: true})
  end

  def open(conn, _params),
    do: conn |> put_status(400) |> json(%{error: "fiber_id and page are required"})

  defp forward_open(open) do
    own = Shuttle.Poller.own_host_id()
    body = open |> Map.put(:forwarded, true) |> Jason.encode!()
    client = Shuttle.OriginRouter.forward_client()

    for remote <- Shuttle.RegistryCommon.configured_remotes(), remote.name != own do
      Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
        client.post(
          Shuttle.Remote.url_for(remote, "/api/v1/board/open"),
          body,
          "application/json",
          2_000
        )
      end)
    end
  end

  defp stream(conn) do
    next =
      receive do
        {:voice_target, target} -> event("target", target)
        {:board_open, open} -> event("page", open)
      after
        15_000 -> ": keepalive\n\n"
      end

    case chunk(conn, next) do
      {:ok, conn} -> stream(conn)
      {:error, _} -> conn
    end
  end

  defp event(name, payload), do: "event: #{name}\ndata: #{Jason.encode!(payload)}\n\n"

  def transcript(conn, params) do
    conn
    |> put_resp_header("cache-control", "no-store")
    |> route(params, :transcript, "/api/v1/voice/transcript")
  end

  defp route(conn, params, action, path) do
    case RecorderRouter.select_start(Map.delete(params, "prefer")) do
      {:ok, :local} ->
        result = local(action, params)

        case result do
          {:ok, body} ->
            json(conn, Map.put(body, :recorder, Shuttle.Poller.own_host_id()))

          {:error, :not_found} ->
            conn |> put_status(404) |> json(%{error: "No listening transcript is available yet"})

          {:error, reason} ->
            conn |> put_status(422) |> json(%{error: reason})
        end

      {:ok, {:remote, remote}} ->
        {status, body} =
          if action in [:show, :transcript],
            do:
              RecorderRouter.forward_read(
                remote,
                path,
                params |> Map.take(~w(date fiber since)) |> Map.put("recorder", remote.name)
              ),
            else: RecorderRouter.forward_control(remote, path, params)

        conn |> put_status(status) |> json(body)

      {:error, message} ->
        conn |> put_status(400) |> json(%{error: message})
    end
  end

  defp local(:show, _params), do: {:ok, Voice.show()}
  defp local(:transcript, params), do: Shuttle.Voice.Transcript.read(params)

  defp local(:target, params) do
    with {:ok, _} <- Voice.target(Map.put(params, "source", "board")), do: {:ok, Voice.show()}
  end

  defp local(:update, params), do: Voice.update(params)
  defp local(:toggle, _params), do: Voice.toggle()
  defp local(:discard, _params), do: Voice.discard()
  defp local(:recover, _params), do: Voice.recover()
end
