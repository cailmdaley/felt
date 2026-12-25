defmodule Shuttle.Rehome do
  @moduledoc """
  Orchestrates moving a constitution from its current owning host to a new host.

  A fiber has one owning daemon (`shuttle.host`). Rehoming runs in two phases so
  a failure on the destination never leaves the source stopped and homeless:

    1. **Takeover on `target_host` (authoritative)**: optionally carries the
       freshest fiber document exported directly from `origin` (never from a
       stale hub mirror; the CLI keeps `target_host`'s copy when it is the newer
       one, and refuses to overwrite uncommitted edits there), and runs a single locked `shuttle set-host --local`
       call inside `target_host`'s Poller that validates `project_dir`, applies
       the carried document, and sets `shuttle.host: target_host`. If
       `target_host` is unreachable or rejects `project_dir`, the move fails
       without touching `origin`.
    2. **Release on `origin` (best-effort)**: when `origin` is known and differs
       from `target_host`, tells `origin` to write `shuttle.host: target_host`,
       stop any live worker, and drop its Rex place. If `origin` is down or
       unreachable, takeover still succeeds and reports a non-fatal warning;
       other release errors report their actual reason. An `origin` that gave no
       answer is asked again in the background, so a daemon that comes back with
       its old copy and starts the fiber stops it again. This daemon stops asking
       after a day, when it restarts, or once the fiber no longer belongs to
       `target_host`.

  A takeover whose answer is lost may still have been written, which would leave
  both hosts owning the fiber. The move then reads `target_host`'s copy: when it
  names `target_host`, the takeover landed and the release goes ahead. Otherwise
  nothing is released and the caller is told the outcome is unknown. Sending the
  move again settles it, because a takeover by the host that already owns the
  fiber changes nothing.
  """

  alias Shuttle.{
    FeltStores,
    FiberDoc,
    FS,
    LifecycleService,
    OriginRouter,
    Poller,
    RemoteFiberRegistry
  }

  @export_timeout_ms 5_000
  @release_timeout_ms 15_000
  @release_retry_ms 30_000
  @release_retries 2_880

  @doc "Execute a rehome request (orchestrated, or a single phase when forwarded)."
  def handle(%{"phase" => "export"} = params), do: handle_export(params)
  def handle(%{"phase" => "takeover"} = params), do: handle_takeover(params)
  def handle(%{"phase" => "release"} = params), do: handle_release(params)
  def handle(params), do: orchestrate(params)

  defp orchestrate(params) do
    fiber = trim(params["fiber"])
    target_host = trim(params["target_host"])
    origin = trim(params["origin"])
    project_dir = params["project_dir"]
    fiber_path = trim(params["fiber_path"])

    cond do
      fiber == nil ->
        {:error, 400, %{ok: false, error: "fiber is required"}}

      target_host == nil or String.match?(target_host, ~r/\s/) ->
        {:error, 400, %{ok: false, error: "target_host must be a non-empty host id"}}

      true ->
        case OriginRouter.route_host(target_host) do
          {:error, {:unknown_origin, unknown}} ->
            {:error, 400, %{ok: false, error: OriginRouter.unknown_origin_message(unknown)}}

          target_route ->
            if origin != nil and origin == target_host and not is_binary(project_dir) do
              {:ok, %{ok: true, fiber: fiber, host: target_host, unchanged: true}}
            else
              run_orchestrated(fiber, origin, target_host, target_route, project_dir, fiber_path)
            end
        end
    end
  end

  defp run_orchestrated(fiber, origin, target_host, target_route, project_dir, fiber_path) do
    # Only carry a document exported directly from `origin` — never fall back to
    # a potentially stale hub mirror that could overwrite a newer copy on target.
    {doc, exported_uid, exported_path} =
      best_effort_export_from_origin(fiber, origin, fiber_path)

    effective_fiber = exported_uid || fiber
    effective_path = exported_path || fiber_path

    takeover_payload =
      %{
        "phase" => "takeover",
        "fiber" => effective_fiber,
        "target_host" => target_host
      }
      |> maybe_put("project_dir", project_dir)
      |> maybe_put("fiber_path", effective_path)
      |> maybe_put("document", doc)

    with {:ok, taken} <- take_over(target_route, takeover_payload) do
      refresh_remote_cache(target_route)

      resolved_project_dir = taken["project_dir"] || trim(project_dir)
      resolved_uid = taken["uid"] || exported_uid
      resolved_fiber = taken["fiber"] || effective_fiber

      {released?, warning} =
        cond do
          origin == nil ->
            {false, nil}

          origin == target_host ->
            {true, nil}

          true ->
            release_previous_host(
              origin,
              resolved_uid || resolved_fiber,
              target_route,
              target_host,
              resolved_project_dir,
              effective_path
            )
        end

      body =
        %{
          ok: true,
          fiber: resolved_fiber,
          host: target_host,
          from_host: origin,
          previous_host_released: released?
        }
        |> maybe_put(:uid, resolved_uid)
        |> maybe_put(:project_dir, resolved_project_dir)
        |> maybe_put(:previous_host_warning, warning)

      {:ok, body}
    end
  end

  # 503 is the target's own Poller not answering in time, 504 the target itself.
  defp take_over(route, %{"fiber" => fiber, "target_host" => target_host} = payload) do
    with {:error, status, _body} when status in [503, 504] <- dispatch_phase(route, payload, nil) do
      case target_copy(route, payload) do
        {:ok, copy, %{"host" => ^target_host} = shuttle} ->
          {:ok,
           %{
             "uid" => copy["uid"],
             "fiber" => copy["fiber_path"],
             "project_dir" => shuttle["project_dir"]
           }}

        _ ->
          {:error, 504,
           %{
             ok: false,
             reason: "takeover_unconfirmed",
             retryable: true,
             host: target_host,
             error:
               "#{target_host} did not confirm the move in time, so it may still take " <>
                 "#{fiber} over. Nothing was released on the previous host. " <>
                 "Send the same move again to finish it."
           }}
      end
    end
  end

  # The fiber's copy on the host at `route`, with its `shuttle:` block.
  defp target_copy(route, %{"fiber" => fiber} = payload) do
    export = payload |> Map.take(["fiber", "fiber_path"]) |> Map.put("phase", "export")

    with {:ok, %{"document" => document} = copy} <-
           dispatch_phase(route, export, @export_timeout_ms),
         {:ok, _yaml, %{"shuttle" => shuttle}, _body} when is_map(shuttle) <-
           FiberDoc.parse(document, fiber) do
      {:ok, copy, shuttle}
    else
      _ -> :unknown
    end
  end

  defp best_effort_export_from_origin(_fiber, nil, _fiber_path), do: {nil, nil, nil}

  defp best_effort_export_from_origin(fiber, origin, fiber_path) do
    result =
      case OriginRouter.route_host(origin) do
        :local ->
          read_local_document(fiber, fiber_path)

        {:remote, remote} ->
          payload =
            %{"phase" => "export", "fiber" => fiber}
            |> maybe_put("fiber_path", fiber_path)

          case OriginRouter.forward(remote, "/api/v1/rehome", payload,
                 forward_timeout_ms: @export_timeout_ms
               ) do
            {:forwarded, 200, body} ->
              case Jason.decode(body) do
                {:ok, %{"ok" => true, "document" => doc} = decoded} when is_binary(doc) ->
                  {doc, decoded["uid"], decoded["fiber_path"]}

                _ ->
                  nil
              end

            _ ->
              nil
          end

        _ ->
          nil
      end

    case result do
      {doc, uid, path} when is_binary(doc) -> {doc, uid, path}
      _ -> {nil, nil, nil}
    end
  end

  defp read_local_document(fiber, fiber_path) do
    with {:ok, %{path: path, uid: uid, fiber_id: fiber_id}} <-
           FeltStores.resolve_request(fiber, fiber_path),
         {:ok, content} <- FS.read(path) do
      {content, uid, fiber_id}
    else
      _ -> nil
    end
  end

  defp handle_export(params) do
    fiber = trim(params["fiber"])
    fiber_path = trim(params["fiber_path"])

    case fiber && read_local_document(fiber, fiber_path) do
      {content, uid, resolved_path} ->
        {:ok,
         %{
           ok: true,
           document: content,
           uid: uid,
           fiber_path: resolved_path
         }}

      _ ->
        {:error, 404, %{ok: false, error: "fiber not found on #{Poller.own_host_id()}"}}
    end
  end

  defp handle_takeover(params) do
    fiber = trim(params["fiber"])
    target_host = trim(params["target_host"]) || Poller.own_host_id()
    own = Poller.own_host_id()
    fiber_path = trim(params["fiber_path"])
    project_dir = params["project_dir"]

    cond do
      fiber == nil ->
        {:error, 400, %{ok: false, error: "fiber is required"}}

      target_host != own ->
        {:error, 400,
         %{ok: false, error: "takeover target_host #{target_host} does not match #{own}"}}

      true ->
        with_carried_file(params["document"], fn doc_args ->
          args = set_host_args(target_host, project_dir) ++ doc_args

          case LifecycleService.transition(:set_host, fiber, args, fiber_path) do
            {:ok, output} ->
              resolved = resolve_after_write(fiber, fiber_path)

              {:ok,
               %{
                 "ok" => true,
                 "host" => own,
                 "fiber" => (resolved && resolved.fiber_id) || fiber,
                 "uid" => resolved && resolved.uid,
                 "project_dir" => parse_project_dir_from_output(output) || trim(project_dir),
                 "output" => output
               }}

            error ->
              format_cli_error(error, own, fiber)
          end
        end)
    end
  end

  defp handle_release(params) do
    fiber = trim(params["fiber"])
    target_host = trim(params["target_host"])
    fiber_path = trim(params["fiber_path"])
    project_dir = params["project_dir"]
    own = Poller.own_host_id()

    cond do
      fiber == nil or target_host == nil ->
        {:error, 400, %{ok: false, error: "fiber and target_host are required"}}

      target_host == own ->
        {:ok, %{"ok" => true, "released" => false}}

      true ->
        case LifecycleService.transition(
               :set_host,
               fiber,
               set_host_args(target_host, project_dir),
               fiber_path
             ) do
          {:ok, output} ->
            {:ok, %{"ok" => true, "released" => true, "output" => output}}

          {:error, :not_found, _reason} ->
            {:ok, %{"ok" => true, "released" => true}}

          error ->
            format_cli_error(error, own, fiber)
        end
    end
  end

  defp release_previous_host(origin, fiber, target_route, target_host, project_dir, fiber_path) do
    payload =
      %{
        "phase" => "release",
        "fiber" => fiber,
        "target_host" => target_host
      }
      |> maybe_put("project_dir", project_dir)
      |> maybe_put("fiber_path", fiber_path)

    case OriginRouter.route_host(origin) do
      {:error, {:unknown_origin, _}} ->
        {false,
         "#{origin} is not in this daemon's fleet; sync stores on #{origin} so it drops its stale copy."}

      route ->
        case dispatch_phase(route, payload, @release_timeout_ms) do
          {:ok, _} ->
            refresh_remote_cache(route)
            {true, nil}

          {:error, status, _body} when status in [502, 503, 504] ->
            Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
              keep_releasing(route, payload, target_route, @release_retries)
            end)

            problem =
              if status == 502, do: "was unreachable", else: "did not answer in time"

            {false,
             "#{origin} #{problem}, so it may still hold its old copy; " <>
               "Shuttle keeps asking it to let go."}

          {:error, status, body} ->
            detail = (is_map(body) && (body["error"] || body[:error])) || "HTTP #{status}"

            {false,
             "#{origin} did not release cleanly (#{detail}); stop any lingering worker on #{origin} and sync stores."}
        end
    end
  end

  # Asks only while the target's copy still names the target: a fiber moved on
  # since then is not this move's to release. A target that gives no answer is
  # asked about again next time.
  defp keep_releasing(_route, _payload, _target_route, 0), do: :ok

  defp keep_releasing(route, %{"target_host" => target_host} = payload, target_route, left) do
    Process.sleep(Shuttle.Env.app(:release_retry_ms, @release_retry_ms))

    case target_copy(target_route, payload) do
      {:ok, _copy, %{"host" => ^target_host}} ->
        case dispatch_phase(route, payload, @release_timeout_ms) do
          {:error, status, _body} when status in [502, 503, 504] ->
            keep_releasing(route, payload, target_route, left - 1)

          _ ->
            refresh_remote_cache(route)
        end

      {:ok, _copy, _moved_on} ->
        :ok

      :unknown ->
        keep_releasing(route, payload, target_route, left - 1)
    end
  end

  defp dispatch_phase(:local, payload, _timeout_ms) do
    case handle(payload) do
      {:ok, body} -> {:ok, stringify_keys(body)}
      {:error, status, body} -> {:error, status, body}
    end
  end

  defp dispatch_phase({:remote, remote}, payload, timeout_ms) do
    opts = if timeout_ms, do: [forward_timeout_ms: timeout_ms], else: []

    case OriginRouter.forward(remote, "/api/v1/rehome", payload, opts) do
      {:forwarded, status, body} when status in 200..299 ->
        case Jason.decode(body) do
          {:ok, decoded} when is_map(decoded) -> {:ok, decoded}
          _ -> {:ok, %{"ok" => true}}
        end

      {:forwarded, status, body} ->
        case Jason.decode(body) do
          {:ok, decoded} when is_map(decoded) -> {:error, status, decoded}
          _ -> {:error, status, %{ok: false, error: String.trim(body)}}
        end

      {:error, {:forward_failed, name, :timeout}} ->
        {:error, 504, %{ok: false, error: "#{name} did not answer in time", host: name}}

      {:error, {:forward_failed, name, reason}} ->
        {:error, 502,
         %{ok: false, error: "could not reach #{name}: #{inspect(reason)}", host: name}}

      {:error, reason} ->
        {:error, 502, %{ok: false, error: "could not reach #{remote.name}: #{inspect(reason)}"}}
    end
  end

  defp refresh_remote_cache({:remote, remote}) do
    RemoteFiberRegistry.refresh_after_forward(remote.name, {:forwarded, 200, ""})
  end

  defp refresh_remote_cache(_), do: :ok

  defp with_carried_file(document, fun) when is_binary(document) and document != "" do
    path =
      Path.join(System.tmp_dir!(), "shuttle-rehome-#{System.unique_integer([:positive])}.md")

    case FS.write_private(path, document) do
      :ok ->
        try do
          fun.(["--document-file", path])
        after
          FS.rm(path)
        end

      {:error, reason} ->
        {:error, 500, %{ok: false, error: "writing carried document: #{FS.format_error(reason)}"}}
    end
  end

  defp with_carried_file(_, fun), do: fun.([])

  defp set_host_args(target_host, project_dir) do
    if is_binary(project_dir) and String.trim(project_dir) != "" do
      [target_host, "--project-dir", String.trim(project_dir)]
    else
      [target_host]
    end
  end

  defp resolve_after_write(fiber, fiber_path) do
    case FeltStores.resolve_request(fiber, fiber_path) do
      {:ok, resolved} -> resolved
      _ -> nil
    end
  end

  defp parse_project_dir_from_output(output) when is_binary(output) do
    case Regex.run(~r/project_dir=(.+)$/m, output) do
      [_, dir] -> String.trim(dir)
      _ -> nil
    end
  end

  defp parse_project_dir_from_output(_), do: nil

  defp format_cli_error({:error, :not_found, _reason}, host, fiber) do
    {:error, 404,
     %{
       ok: false,
       error_code: "fiber_not_found",
       host: host,
       error:
         "#{fiber} is not in #{host}'s felt store yet — sync stores (felt sync) on #{host} first."
     }}
  end

  defp format_cli_error({:error, tag, reason}, host, _fiber)
       when tag in [:timeout, :unavailable] do
    msg = if is_binary(reason), do: reason, else: inspect(reason)
    {:error, 503, %{ok: false, host: host, error: msg, retryable: true}}
  end

  defp format_cli_error({:command_error, _status, output}, host, _fiber) do
    msg = String.trim(to_string(output))
    down = String.downcase(msg)

    if String.contains?(down, "project_dir") or String.contains?(down, "project dir") or
         String.contains?(down, "no such file") or String.contains?(down, "does not exist") or
         String.contains?(down, "not a directory") do
      {:error, 422,
       %{
         ok: false,
         reason: "project_dir_invalid",
         needs: "project_dir",
         host: host,
         error: msg
       }}
    else
      {:error, 422, %{ok: false, host: host, error: msg}}
    end
  end

  defp format_cli_error({:error, reason}, host, _fiber) do
    msg = if is_binary(reason), do: reason, else: inspect(reason)
    {:error, 500, %{ok: false, host: host, error: msg}}
  end

  defp trim(val) when is_binary(val) do
    case String.trim(val) do
      "" -> nil
      s -> s
    end
  end

  defp trim(_), do: nil

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, _key, ""), do: map
  defp maybe_put(map, key, val), do: Map.put(map, key, val)

  defp stringify_keys(map) when is_map(map) do
    Map.new(map, fn
      {k, v} when is_atom(k) -> {Atom.to_string(k), v}
      {k, v} -> {k, v}
    end)
  end
end
