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
  `POST /api/v1/voice/dictate {text, message_id?}` gives `text` to the voice
  target, pinned or followed, as the human's spoken line, whether or not
  Listen is on: a phone Shortcut's one dictated turn. The recorder is chosen as
  for every voice control, and the line goes to the target's owner through
  `/deliver` with `live_input`, under `message_id` when the caller sends one so
  a retry is typed once. Every answer carries `summary`, one line saying where
  the text went or why it did not, for the Shortcut to show.
  """
  def dictate(conn, %{"text" => text} = params) when is_binary(text) do
    {status, body} =
      if String.trim(text) == "" do
        {400, %{error: "text is required"}}
      else
        case RecorderRouter.select_start(Map.drop(params, ["prefer", "source"])) do
          {:ok, :local} ->
            dictate_local(text, params["message_id"])

          {:ok, {:remote, remote}} ->
            RecorderRouter.forward_control(
              remote,
              "/api/v1/voice/dictate",
              Map.take(params, ["text", "message_id"]),
              dictate_forward_ms()
            )

          {:error, message} ->
            {400, %{error: message}}
        end
      end

    conn |> put_status(status) |> json(summarized(status, body))
  end

  def dictate(conn, _params),
    do: conn |> put_status(400) |> json(summarized(400, %{error: "text is required"}))

  # The recorder's own delivery may forward once more, to the target's owner,
  # which waits `OriginRouter.default_forward_timeout_ms/0`: this hop outlasts it.
  defp dictate_forward_ms, do: Shuttle.OriginRouter.default_forward_timeout_ms() + 10_000

  defp dictate_local(text, message_id) do
    own = Shuttle.Poller.own_host_id()
    voice = Voice.snapshot()

    case voice.target do
      %{"fiber_id" => id} = target ->
        message_id =
          if is_binary(message_id) and message_id != "",
            do: message_id,
            else: "dictate-" <> Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)

        context = %{"message_id" => message_id, "live_input" => true}

        {status, result} =
          ShuttleWeb.DeliverController.route(id, text, target["origin"], "human", context)

        delivered = if status in 200..299, do: field(result, :delivered), else: false
        name = if target["name"] in [nil, ""], do: id, else: target["name"]

        summary =
          case delivered do
            true -> "Sent to #{name}"
            nil -> "Sent to #{name}, arrival unconfirmed"
            _ -> "Not sent to #{name}: #{reason(status, result)}"
          end

        body =
          %{
            summary: summary,
            target: Map.take(target, ~w(fiber_id name origin pinned)),
            delivered: delivered,
            recorder: own
          }

        body =
          cond do
            delivered == false -> Map.put(body, :error, reason(status, result))
            detail = field(result, :detail) -> Map.put(body, :detail, detail)
            true -> body
          end

        {status, body}

      _ when voice.available ->
        {422, %{error: "voice has no target: pin Listen to a card, or turn it on", recorder: own}}

      _ ->
        {503,
         %{
           error: "no recorder answered: this host cannot hear and no desktop recorder is up",
           recorder: own
         }}
    end
  end

  defp field(map, key), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))

  defp reason(status, body) do
    Enum.find_value([:error, :message, :detail, :reason], &text(field(body, &1))) ||
      text(get_in(body, ["errors", "detail"])) || "HTTP #{status}"
  end

  defp text(value) when is_binary(value) and value != "", do: value
  defp text(_), do: nil

  # A recorder that did not answer may still have delivered.
  defp summarized(_status, %{"summary" => _} = body), do: body
  defp summarized(_status, %{summary: _} = body), do: body

  defp summarized(502, %{recorder: _} = body),
    do: Map.put(body, :summary, "Not confirmed: #{reason(502, body)}")

  defp summarized(status, body), do: Map.put(body, :summary, "Not sent: #{reason(status, body)}")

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
