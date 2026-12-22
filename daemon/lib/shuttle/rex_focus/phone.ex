defmodule Shuttle.RexFocus.Phone do
  @moduledoc """
  Follows a phone that leaves the recorder's Rex server for another host's.

  Rex on iOS connects to each host's server directly, so the recorder's event
  stream goes quiet when the phone opens a thread elsewhere. While it listens,
  the recorder asks every other daemon to `watch/1`; each then reads its own
  server's stream (`Shuttle.RexFocus`) and tells the recorder which thread the
  phone took (`tell/2`). The recorder moves the voice target only once the phone
  has left its own sessions (`away?/1`), so a server that still counts the phone
  as present keeps the target where it is.

  Only connected iOS clients count: a desktop app parked on another host says
  nothing about where the human is.
  """
  alias Shuttle.{OriginRouter, Poller, RecorderRouter, RegistryCommon, Remote, Rex}

  @watch_path "/api/v1/voice/watch"
  @watch_timeout_ms 2_000

  @doc "Ask every other daemon to watch for the phone for `seconds`."
  def watch(seconds) do
    own = Poller.own_host_id()
    body = Jason.encode!(%{recorder: own, seconds: seconds})
    client = OriginRouter.forward_client()

    for remote <- RegistryCommon.configured_remotes(), remote.name != own do
      Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
        client.post(
          Remote.url_for(remote, @watch_path),
          body,
          "application/json",
          @watch_timeout_ms
        )
      end)
    end

    :ok
  end

  @doc "Tell `recorder` the phone is on `target`, a thread in this host's Rex."
  def tell(recorder, target) do
    origin =
      if OriginRouter.local?(target["origin"]), do: Poller.own_host_id(), else: target["origin"]

    with {:remote, remote} <- OriginRouter.route_host(recorder) do
      RecorderRouter.forward_control(
        remote,
        "/api/v1/voice/target",
        Map.merge(target, %{"origin" => origin, "phone" => true})
      )
    end
  end

  @doc "The connected iOS app clients of this host's Rex server."
  def clients(runner \\ runner()) do
    with {:ok, clients} <- Rex.clients(runner) do
      {:ok,
       Enum.filter(clients, fn client ->
         match?(%{"info" => %{"kind" => "app", "platform" => "ios"}}, client) and
           Map.get(client, "connection_state", "connected") == "connected"
       end)}
    end
  end

  @doc "Whether a phone has session `sid` open here."
  def on?(sid, runner \\ runner()) do
    with {:ok, [_ | _] = phones} <- clients(runner),
         do: owns?(runner, sid, phones),
         else: (_ -> false)
  end

  @doc "Whether no phone has any of this server's sessions open. A failed read counts as present."
  def away?(runner \\ runner()) do
    with {:ok, [_ | _] = phones} <- clients(runner),
         {:ok, sessions} <- Rex.sessions(runner) do
      # Read together: words spoken before the target moves go to the old thread.
      sessions
      |> Task.async_stream(&owns?(runner, &1["session_id"], phones, true), timeout: :infinity)
      |> Enum.all?(&(&1 == {:ok, false}))
    else
      {:ok, []} -> true
      _ -> false
    end
  end

  defp owns?(runner, sid, phones, unread \\ false) do
    ids = MapSet.new(phones, & &1["client_id"])

    case Rex.view(runner, sid) do
      {:ok, view} ->
        Enum.any?(
          for(
            %{"layers" => layers} <- view["windows"] || [],
            %{"blocks" => blocks} <- layers,
            %{"owner" => owner} <- blocks,
            do: owner
          ),
          &MapSet.member?(ids, &1)
        )

      {:error, :not_found} ->
        false

      _ ->
        unread
    end
  end

  defp runner, do: Shuttle.Env.app(:rex_runner, Shuttle.Runner.Default)
end
