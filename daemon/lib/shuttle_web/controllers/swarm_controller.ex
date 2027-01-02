defmodule ShuttleWeb.SwarmController do
  @moduledoc """
  Live Antigravity native `/swarm` state for a thread or session:

      GET /api/v1/swarm?fiber=<uid|id>&origin=<host>&session=<uuid>&since=<seq>&limit=<n>&collect=true

  Owner-routed via `Shuttle.OriginRouter`, matching `/sent-files` and `/file`:
  when `origin` names a remote host, the query (minus `origin`) and conditional
  `If-None-Match` header are forwarded to the owning daemon and relayed
  verbatim.

  Locally, `session` may be given directly or resolved from the fiber's live
  worker, cached `shuttle.runtime.session_uuid`, or latest Antigravity entry in
  `Shuttle.SessionLedger`. Returns 200 with the parsed plan, worker roster,
  board posts, and optional collection rollup, or 404 when no swarm directory
  exists for the resolved session.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers,
    only: [
      bad_param: 2,
      integer_param: 3,
      json_with_validator: 3,
      relay_file_bytes: 2,
      route_origin: 4
    ]

  alias Shuttle.{OriginRouter, Poller, SessionLedger, Swarm, Transcript}

  def show(conn, params) do
    fiber_param = non_empty(params["fiber"])
    session_param = non_empty(params["session"])

    cond do
      is_nil(fiber_param) and is_nil(session_param) ->
        conn |> put_status(400) |> json(%{error: "fiber or session is required"})

      is_binary(session_param) and not Transcript.valid_session?(session_param) ->
        bad_param(conn, "session")

      true ->
        with {:ok, since} <- integer_param(params, "since", default: 0),
             {:ok, limit} <- optional_positive_int(params, "limit") do
          collect? = params["collect"] in ["true", "1", true]

          route_origin(
            conn,
            Map.get(params, "origin"),
            fn -> serve_local(conn, fiber_param, session_param, since, limit, collect?) end,
            fn remote ->
              query =
                %{}
                |> put_present("fiber", fiber_param)
                |> put_present("session", session_param)
                |> put_if(since > 0, "since", Integer.to_string(since))
                |> put_if(is_integer(limit), "limit", if(limit, do: Integer.to_string(limit)))
                |> put_if(collect?, "collect", "true")

              headers = Enum.map(get_req_header(conn, "if-none-match"), &{"if-none-match", &1})

              relay_file_bytes(
                conn,
                OriginRouter.forward_file_get(remote, "/api/v1/swarm", query, headers)
              )
            end
          )
        else
          {:error, {:bad_param, key}} -> bad_param(conn, key)
        end
    end
  end

  defp serve_local(conn, fiber_param, session_param, since, limit, collect?) do
    own_host = Poller.own_host_id()
    {fiber_id, uid, session_uuid} = resolve_target(fiber_param, session_param)

    case session_uuid do
      nil ->
        conn
        |> put_status(404)
        |> json(
          %{
            "error" => "no active swarm found",
            "active" => false,
            "origin" => own_host
          }
          |> put_present("fiber_id", fiber_id)
          |> put_present("uid", uid)
        )

      uuid ->
        case Swarm.read(uuid,
               since: since,
               limit: limit,
               collect: collect?,
               inspect_git: collect?
             ) do
          {:ok, state} ->
            body =
              %{
                "origin" => own_host,
                "session_uuid" => state.session_uuid,
                "active" => true,
                "swarm" => state.summary,
                "workers" => state.workers,
                "posts" => state.posts
              }
              |> put_present("fiber_id", fiber_id)
              |> put_present("uid", uid)
              |> put_present("plan", state.plan)
              |> put_present("collection", Map.get(state, :collection))

            json_with_validator(conn, body, fn -> body end)

          {:error, :no_swarm} ->
            conn
            |> put_status(404)
            |> json(
              %{
                "error" => "no active swarm found for session #{uuid}",
                "active" => false,
                "origin" => own_host,
                "session_uuid" => uuid
              }
              |> put_present("fiber_id", fiber_id)
              |> put_present("uid", uid)
            )

          {:error, :invalid_session} ->
            bad_param(conn, "session")

          {:error, reason} ->
            conn
            |> put_status(500)
            |> json(%{"error" => "reading swarm failed: #{inspect(reason)}"})
        end
    end
  end

  defp resolve_target(nil, session_param), do: {nil, nil, session_param}

  defp resolve_target(fiber_param, session_param) do
    entry = find_cached_entry(fiber_param)

    fiber_id =
      case entry do
        %{fiber: %{"id" => id}} when is_binary(id) and id != "" -> id
        _ -> if Shuttle.ULID.valid?(fiber_param), do: nil, else: fiber_param
      end

    uid =
      case entry do
        %{fiber: %{"uid" => u}} when is_binary(u) and u != "" -> u
        _ -> if Shuttle.ULID.valid?(fiber_param), do: fiber_param, else: nil
      end

    session_uuid =
      session_param ||
        live_or_cached_session(entry, fiber_param) ||
        ledger_session(uid)

    {fiber_id, uid, session_uuid}
  end

  defp find_cached_entry(fiber_param) do
    case safe_cached_documents() do
      {:ok, entries} ->
        Enum.find(entries, fn
          %{fiber: fiber} when is_map(fiber) ->
            fiber_param in [fiber["uid"], fiber["id"], fiber["slug"]]

          _ ->
            false
        end)

      _ ->
        nil
    end
  end

  defp safe_cached_documents do
    case Poller.cached_fiber_documents([]) do
      {:ok, %{fibers: entries}} when is_list(entries) -> {:ok, entries}
      _ -> :error
    end
  catch
    :exit, _ -> :error
  end

  defp live_or_cached_session(entry, fiber_param) do
    poller_uuid =
      try do
        Poller.session_uuid(fiber_param)
      catch
        :exit, _ -> nil
      end

    non_empty(poller_uuid) ||
      non_empty(entry && get_in(entry, [:runtime, :session_uuid])) ||
      non_empty(entry && get_in(entry, [:fiber, "shuttle", "runtime", "session_uuid"]))
  end

  defp ledger_session(nil), do: nil

  defp ledger_session(uid) do
    records = SessionLedger.read_since(0, uid: uid)

    records
    |> Enum.reverse()
    |> Enum.find_value(fn
      %{"harness" => "antigravity", "session" => s} when is_binary(s) and s != "" -> s
      _ -> nil
    end) ||
      records
      |> Enum.reverse()
      |> Enum.find_value(fn
        %{"session" => s} when is_binary(s) and s != "" -> s
        _ -> nil
      end)
  rescue
    _ -> nil
  end

  defp optional_positive_int(params, key) do
    case Map.get(params, key) do
      nil ->
        {:ok, nil}

      "" ->
        {:ok, nil}

      val when is_binary(val) ->
        case Integer.parse(val) do
          {n, ""} when n > 0 -> {:ok, n}
          _ -> {:error, {:bad_param, key}}
        end

      _ ->
        {:error, {:bad_param, key}}
    end
  end

  defp non_empty(value) when is_binary(value) do
    case String.trim(value) do
      "" -> nil
      trimmed -> trimmed
    end
  end

  defp non_empty(_), do: nil

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  defp put_if(map, true, key, value) when not is_nil(value), do: Map.put(map, key, value)
  defp put_if(map, _cond, _key, _value), do: map
end
