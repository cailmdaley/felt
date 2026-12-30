defmodule Shuttle.TailnetDial.Reconciler do
  @moduledoc false

  use GenServer
  alias Shuttle.Remote
  alias Shuttle.TailnetDial.Bridge

  @table Shuttle.TailnetDial.Table
  @dynamic_supervisor Shuttle.TailnetDial.DynamicSupervisor
  @refresh_interval_ms 1_000

  def start_link(opts) do
    GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  end

  @impl true
  def init(opts) do
    :ets.new(@table, [
      :named_table,
      :public,
      :set,
      read_concurrency: true,
      write_concurrency: true
    ])

    data_dir = Keyword.get(opts, :data_dir, Shuttle.TailnetDial.socket_root())
    {remotes, doorways, socket} = configured_inputs(opts)
    desired = bridge_specs(remotes, doorways, socket, data_dir)
    bridges = reconcile(desired, %{})

    state = %{
      options: opts,
      data_dir: data_dir,
      desired: desired,
      bridges: bridges,
      tailscale_socket: socket,
      token: current_token(opts),
      refresh?: Keyword.get(opts, :refresh?, true)
    }

    if state.refresh?, do: Process.send_after(self(), :refresh, @refresh_interval_ms)
    {:ok, state}
  end

  @impl true
  def handle_call(:refresh_now, _from, state) do
    {:reply, :ok, do_refresh(state)}
  end

  def handle_call(:status, _from, state) do
    bridges =
      Enum.map(state.desired, fn {name, spec} ->
        error = Shuttle.TailnetDial.last_error(name)
        pid = Shuttle.TailnetDial.bridge_pid(name)

        socket = Shuttle.TailnetDial.socket_for(spec.host, spec.port)
        ready? = is_pid(pid) and Process.alive?(pid) and is_binary(socket)

        {stage, reason} =
          case error do
            {:tailnet_dial, stage, reason} -> {stage, reason}
            _ -> {nil, nil}
          end

        %{
          name: name,
          host: spec.host,
          port: spec.port,
          socket: socket || spec.path,
          status:
            cond do
              error -> "error"
              ready? -> "ready"
              true -> "starting"
            end,
          error_stage: if(stage, do: Atom.to_string(stage)),
          error: if(reason, do: inspect(reason))
        }
      end)

    {:reply,
     %{
       configured: Shuttle.Remotes.tailscale_socket_configured?(),
       socket: state.tailscale_socket,
       socket_source: Shuttle.Remotes.tailscale_socket_source_name(),
       default_socket_refused: Shuttle.Remotes.default_tailscale_socket_refusal(),
       bridges: bridges
     }, state}
  end

  @impl true
  def handle_info(:refresh, state) do
    state = do_refresh(state)
    Process.send_after(self(), :refresh, @refresh_interval_ms)
    {:noreply, state}
  end

  defp do_refresh(state) do
    token = current_token(state.options)

    {desired, socket, token} =
      if token == state.token do
        {state.desired, state.tailscale_socket, token}
      else
        {remotes, doorways, socket} = configured_inputs(state.options)
        {bridge_specs(remotes, doorways, socket, state.data_dir), socket, token}
      end

    bridges = reconcile(desired, state.bridges)
    %{state | desired: desired, bridges: bridges, tailscale_socket: socket, token: token}
  end

  defp current_token(opts) do
    people_token =
      if Keyword.has_key?(opts, :remotes) and not Keyword.has_key?(opts, :doorways),
        do: nil,
        else: Shuttle.People.config_token()

    {Shuttle.Remotes.config_token(), people_token}
  end

  defp configured_inputs(opts) do
    remotes = Keyword.get(opts, :remotes, Shuttle.Remotes.configured())

    doorways =
      Keyword.get_lazy(opts, :doorways, fn ->
        if Keyword.has_key?(opts, :remotes), do: %{}, else: Shuttle.People.doorways()
      end)

    socket = Keyword.get(opts, :tailscale_socket, Shuttle.Remotes.tailscale_socket())
    {remotes, doorways, socket}
  end

  defp bridge_specs(remotes, doorways, socket, data_dir)
       when is_binary(socket) and socket != "" do
    remote_specs =
      remotes
      |> Enum.filter(& &1.enabled)
      |> Enum.flat_map(&remote_bridge_spec(&1, socket, data_dir))
      |> Map.new()

    covered =
      remote_specs
      |> Map.values()
      |> MapSet.new(&{&1.host, &1.port})

    doorway_specs = doorway_bridge_specs(doorways, covered, socket, data_dir)
    Map.merge(remote_specs, doorway_specs)
  end

  defp bridge_specs(_remotes, _doorways, _socket, _data_dir), do: %{}

  defp remote_bridge_spec(%Remote{} = remote, socket, data_dir) do
    with true <- Remote.valid_url?(remote.url),
         %URI{scheme: scheme, host: host} = uri
         when is_binary(scheme) and is_binary(host) and host != "" <- URI.parse(remote.url),
         true <- String.downcase(scheme) == "https" and Remote.valid_url_host?(host) do
      host = String.downcase(host)
      port = uri.port || 443
      path = Shuttle.TailnetDial.socket_path(remote.name, data_dir)

      [
        {remote.name,
         %{
           host: host,
           port: port,
           url: remote.url,
           localapi_socket: socket,
           request_timeout_ms: remote.request_timeout_ms,
           path: path
         }}
      ]
    else
      _ -> []
    end
  end

  defp doorway_bridge_specs(doorways, covered, socket, data_dir) do
    {specs, _seen} =
      doorways
      |> Enum.sort_by(fn {person, _} -> person end)
      |> Enum.reduce({%{}, covered}, &add_doorway_spec(&1, &2, socket, data_dir))

    specs
  end

  defp add_doorway_spec({person, %{url: url}}, {acc, seen}, socket, data_dir) do
    with :tailscale <- Shuttle.People.doorway_kind(url),
         %URI{host: host, port: port} <- URI.parse(url),
         authority = {String.downcase(host), port || 443},
         false <- MapSet.member?(seen, authority) do
      {host, port} = authority
      name = "doorway:" <> person
      path = Shuttle.TailnetDial.socket_path(name, data_dir)

      spec = %{
        host: host,
        port: port,
        url: url,
        localapi_socket: socket,
        request_timeout_ms: 45_000,
        path: path
      }

      {Map.put(acc, name, spec), MapSet.put(seen, authority)}
    else
      _ -> {acc, seen}
    end
  end

  defp reconcile(desired, current) do
    current = live_bridges(current)

    current =
      Enum.reduce(current, %{}, fn {name, %{pid: pid, spec: old_spec}}, acc ->
        case Map.get(desired, name) do
          ^old_spec ->
            Map.put(acc, name, %{pid: pid, spec: old_spec})

          _ when is_pid(pid) ->
            Shuttle.TailnetDial.unregister_bridge(name, old_spec.host, old_spec.port)
            Shuttle.TailnetDial.clear_error(name)
            DynamicSupervisor.terminate_child(@dynamic_supervisor, pid)
            acc

          _ ->
            Shuttle.TailnetDial.unregister_bridge(name, old_spec.host, old_spec.port)
            Shuttle.TailnetDial.clear_error(name)
            acc
        end
      end)

    Enum.reduce(desired, current, fn {name, spec}, acc ->
      if Map.has_key?(acc, name) do
        acc
      else
        child_opts = spec |> Map.to_list() |> Keyword.put(:name, name)

        case DynamicSupervisor.start_child(@dynamic_supervisor, {Bridge, child_opts}) do
          {:ok, pid} ->
            Map.put(acc, name, %{pid: pid, spec: spec})

          {:error, reason} ->
            Shuttle.TailnetDial.record_error(name, :listen, reason)
            acc
        end
      end
    end)
  end

  defp live_bridges(previous) do
    Map.new(previous, fn {name, %{spec: spec}} ->
      pid = Shuttle.TailnetDial.bridge_pid(name)
      {name, %{pid: if(is_pid(pid) and Process.alive?(pid), do: pid), spec: spec}}
    end)
  end
end
