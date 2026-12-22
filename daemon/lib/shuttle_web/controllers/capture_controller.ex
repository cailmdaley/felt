defmodule ShuttleWeb.CaptureController do
  @moduledoc "Spawn an agent from a free-text prompt; the agent files and claims its constitution."
  use Phoenix.Controller, formats: [:json]
  import ShuttleWeb.RelayHelpers, only: [relay_json: 3, present?: 1, route_host: 4]
  alias Shuttle.OriginRouter
  require Shuttle.Dispatcher

  def create(conn, params) do
    params = Map.delete(params, "surface")

    route_host(
      conn,
      params["origin"],
      fn -> create_local(conn, params) end,
      fn remote ->
        relay_json(
          conn,
          OriginRouter.forward(remote, "/api/v1/capture", for_owner(params)),
          &capture_failed/2
        )
      end
    )
  end

  defp create_local(conn, params) do
    prompt = params["prompt"]
    raw_dir = params["project_dir"]

    project_dir =
      if present?(raw_dir) and String.trim(raw_dir) != "" do
        raw_dir
      else
        Shuttle.Palette.default_project_dir()
      end

    cond do
      not present?(prompt) or String.trim(prompt) == "" ->
        conn |> put_status(400) |> json(%{error: "prompt is required"})

      not is_binary(project_dir) or not Shuttle.FS.dir?(project_dir) ->
        conn
        |> put_status(422)
        |> json(%{spawned: false, reason: "project_dir_missing", project_dir: project_dir})

      true ->
        case Shuttle.Poller.capture(prompt,
               work_dir: project_dir,
               agent: params["agent"],
               effort: params["effort"],
               chrome: params["chrome"] == true
             ) do
          {:ok, %{session: session, agent_id: agent_id} = launched} ->
            maybe_focus_rex(session, params)

            json(
              conn,
              %{spawned: true, agent: agent_id}
              |> Map.merge(Shuttle.WorkerBackend.wire(session))
              |> put_session_uuid(launched[:session_uuid])
            )

          {:error, {:backend_not_ready, message}} ->
            conn
            |> put_status(503)
            |> json(%{
              spawned: false,
              waiting: true,
              retryable: true,
              reason: "backend_not_ready",
              message: message
            })

          # Queued in the Poller, so it starts later: not a failure, and not the
          # 200 a client reads as launched.
          {:error, :poller_busy} ->
            conn
            |> put_status(504)
            |> json(%{
              spawned: nil,
              queued: true,
              reason: "poller_busy",
              message:
                "Queued: the daemon's poller is busy. The session starts when the poller gets " <>
                  "to it; do not send it again."
            })

          {:error, {:invalid_axes, message}} ->
            conn |> put_status(422) |> json(%{spawned: false, reason: message})

          {:error, {tag, message}} when Shuttle.Dispatcher.refusal?(tag, message) ->
            conn
            |> put_status(422)
            |> json(%{spawned: false, reason: to_string(tag), message: message})

          {:error, reason} ->
            conn |> put_status(500) |> json(%{spawned: false, reason: error_code(reason)})
        end
    end
  end

  # The Rex app that asked is this daemon's client, so its owner hears a platform.
  defp for_owner(%{"client_id" => _} = params) do
    case Shuttle.Go.asker(params) do
      {:ok, platform: :ios, client: _} -> Map.put(params, "platform", "ios")
      _ -> params
    end
    |> Map.delete("client_id")
  end

  defp for_owner(params), do: params

  defp maybe_focus_rex(session, %{"focus" => true} = params) do
    if Shuttle.Terminal.primary() == Shuttle.Terminal.Rex do
      runner = Shuttle.Env.app(:rex_runner, Shuttle.Runner.Default)

      with {:ok, asker} <- Shuttle.Go.asker(params),
           {Shuttle.Terminal.Rex, binding} <- Shuttle.Terminal.locate_target(runner, session) do
        ios? = asker[:platform] == :ios
        if ios?, do: Shuttle.Terminal.RexPageFocus.clear_single_open()

        with {:ok, true} <- Shuttle.Terminal.Rex.select_binding(runner, binding, asker) do
          if not ios?, do: Shuttle.Terminal.Rex.activate_app(runner)
        end
      end
    end

    :ok
  rescue
    _ -> :ok
  catch
    _, _ -> :ok
  end

  defp maybe_focus_rex(_session, _params), do: :ok

  defp put_session_uuid(payload, uuid) when is_binary(uuid),
    do: Map.put_new(payload, :session_uuid, uuid)

  defp put_session_uuid(payload, _), do: payload
  defp error_code(reason) when is_binary(reason), do: reason
  defp error_code(reason), do: inspect(reason)

  # nil: an owner that timed out may have done it (`relay_json/3`).
  defp capture_failed(name, reason) do
    %{
      spawned: if(reason != :timeout, do: false),
      reason: "forward_failed",
      origin: name,
      error: inspect(reason)
    }
  end
end
