defmodule ShuttleWeb.VoiceController do
  @moduledoc "Recorder-addressed live voice state and controls."
  use Phoenix.Controller, formats: [:json]
  alias Shuttle.{RecorderRouter, RexFocus, Voice}
  alias ShuttleWeb.BoardVersion

  # How often a stream looks for a changed board, and how many looks in a row
  # may find nothing before a comment holds the connection.
  @look_ms 1_000
  @quiet_looks 15

  def show(conn, params), do: route(conn, params, :show, "/api/v1/voice")
  def update(conn, params), do: route(conn, params, :update, "/api/v1/voice")
  def target(conn, params), do: route(conn, params, :target, "/api/v1/voice/target")
  def toggle(conn, params), do: route(conn, params, :toggle, "/api/v1/voice/toggle")
  def discard(conn, params), do: route(conn, params, :discard, "/api/v1/voice/discard")
  def recover(conn, params), do: route(conn, params, :recover, "/api/v1/voice/recover")

  @max_watch_seconds 300

  @doc """
  `POST /api/v1/voice/watch {recorder, seconds}`: a listening recorder asks this
  host to report when the phone opens a thread in its Rex. It ends by itself.
  """
  def watch(conn, %{"recorder" => recorder, "seconds" => seconds})
      when is_binary(recorder) and is_integer(seconds) and seconds in 1..@max_watch_seconds do
    case Shuttle.OriginRouter.route_host(recorder) do
      {:remote, _} ->
        RexFocus.watch(recorder, seconds)
        json(conn, %{ok: true})

      _ ->
        conn |> put_status(400) |> json(%{error: "recorder must be another host in this fleet"})
    end
  end

  def watch(conn, _params),
    do: conn |> put_status(400) |> json(%{error: "recorder and seconds are required"})

  @doc """
  The board's one live stream. Streams the target as server-sent `target` events,
  the current one on connect, while the recorder is on this host. Every stream
  carries `page` events from `open/2`, and a bare `board` event on connect and
  within a second of any change to what the live composite and the family board
  serve (`ShuttleWeb.BoardVersion`), for the page to read them again. A comment
  every 15 s holds the connection.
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

    # Looked at before the page is told to read, so no change falls between.
    board = BoardVersion.current()
    target = if recorder, do: event("target", Voice.snapshot().target), else: ""
    write(conn, target <> event("board", %{}), board)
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

  defp write(conn, chunk, board) do
    case chunk(conn, chunk) do
      {:ok, conn} -> stream(conn, board, 0)
      {:error, _} -> conn
    end
  end

  defp stream(conn, board, quiet) do
    receive do
      {:voice_target, target} -> write(conn, event("target", target), board)
      {:board_open, open} -> write(conn, event("page", open), board)
    after
      @look_ms ->
        case BoardVersion.current() do
          ^board when quiet + 1 < @quiet_looks -> stream(conn, board, quiet + 1)
          ^board -> write(conn, ": keepalive\n\n", board)
          moved -> write(conn, event("board", %{}), moved)
        end
    end
  end

  defp event(name, payload), do: "event: #{name}\ndata: #{Jason.encode!(payload)}\n\n"

  def transcript(conn, params) do
    conn
    |> put_resp_header("cache-control", "no-store")
    |> route(params, :transcript, "/api/v1/voice/transcript")
  end

  # A thread named without its host is this host's, also once the request is
  # forwarded to a recorder elsewhere.
  defp own_viewing(%{"viewing" => %{} = viewing} = params) do
    origin =
      if viewing["origin"] in [nil, ""], do: Shuttle.Poller.own_host_id(), else: viewing["origin"]

    %{params | "viewing" => Map.put(viewing, "origin", origin)}
  end

  defp own_viewing(params), do: params

  defp route(conn, params, action, path) do
    unaddressed? = params["recorder"] in [nil, ""]
    fresh? = action == :update and unaddressed? and params["enabled"] == true
    params = own_viewing(params)

    case RecorderRouter.select_start(Map.delete(params, "prefer"), fresh: fresh?) do
      {:ok, :local} ->
        result = local(action, params)

        case result do
          {:ok, body} ->
            if action in [:update, :toggle] and body[:enabled] == false,
              do: RecorderRouter.invalidate_listener()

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

        if status >= 500 or
             (action in [:update, :toggle] and body["enabled"] == false) do
          RecorderRouter.invalidate_listener()
        end

        conn |> put_status(status) |> json(body)

      {:error, message} ->
        conn |> put_status(400) |> json(%{error: message})
    end
  end

  defp local(:show, _params), do: {:ok, Voice.show()}
  defp local(:transcript, params), do: Shuttle.Voice.Transcript.read(params)

  # Another host's daemon saw the phone open a thread there.
  defp local(:target, %{"phone" => true, "fiber_id" => id} = params) when is_binary(id) do
    RexFocus.phone_took(Map.take(params, ~w(fiber_id origin name)))
    {:ok, Voice.show()}
  end

  defp local(:target, params) do
    with {:ok, _} <- Voice.target(Map.put(params, "source", "board")), do: {:ok, Voice.show()}
  end

  defp local(:update, params), do: Voice.update(params)
  defp local(:toggle, _params), do: Voice.toggle()
  defp local(:discard, _params), do: Voice.discard()
  defp local(:recover, _params), do: Voice.recover()
end
