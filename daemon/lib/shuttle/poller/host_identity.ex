defmodule Shuttle.Poller.HostIdentity do
  @moduledoc """
  Daemon host identity resolution and `:persistent_term` caching.

  Frozen once at application start via `freeze_daemon_host_id!/1` so request
  handlers and polls never shell `shuttle host --json` on the hot path.
  """

  @own_host_pt_namespace :shuttle_own_host_id
  @daemon_host_key {@own_host_pt_namespace, :daemon}

  @spec own_host_id() :: String.t()
  def own_host_id, do: own_host_id(Shuttle.Env.server(Shuttle.Poller))

  @spec own_host_id(GenServer.server()) :: String.t()
  def own_host_id(server) do
    case :persistent_term.get({@own_host_pt_namespace, server}, nil) do
      nil -> daemon_host_id()
      frozen -> frozen
    end
  end

  @spec put_server_host(GenServer.server(), String.t()) :: :ok
  def put_server_host(server, host) do
    :persistent_term.put({@own_host_pt_namespace, server}, host)
  end

  @spec cached_daemon_host(String.t()) :: String.t()
  def cached_daemon_host(default \\ "unresolved") do
    :persistent_term.get(@daemon_host_key, default)
  end

  @spec freeze_daemon_host_id!(keyword()) :: String.t()
  def freeze_daemon_host_id!(cli_opts \\ []) do
    id = resolve_own_host_id(cli_opts)
    :persistent_term.put(@daemon_host_key, id)
    id
  end

  @spec daemon_host_id() :: String.t()
  def daemon_host_id do
    case :persistent_term.get(@daemon_host_key, nil) do
      nil -> freeze_daemon_host_id!()
      frozen -> frozen
    end
  end

  @spec resolve_own_host_id(keyword()) :: String.t()
  def resolve_own_host_id(cli_opts) do
    case String.trim(Shuttle.Env.get("SHUTTLE_HOST", "")) do
      "" -> shuttle_host_id(cli_opts)
      env -> env
    end
  end

  defp shuttle_host_id(cli_opts) do
    with {:ok, output} <- Shuttle.CLI.run(["host", "--json"], cli_opts),
         {:ok, %{"id" => id}} when is_binary(id) and id != "" <- Jason.decode(output) do
      id
    else
      other ->
        raise "Shuttle.Poller could not resolve own_host_id from `shuttle host --json`: " <>
                "#{inspect(other)}. Set SHUTTLE_HOST=<name> or run `shuttle host seed`."
    end
  end
end
