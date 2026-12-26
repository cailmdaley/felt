defmodule Shuttle.RecorderRouter do
  @moduledoc """
  Selects the recording host independently of the agent's owner. Phone requests
  prefer a reachable device-capable recorder, as every request does on a host
  that cannot hear; explicit recorder addresses pin all subsequent requests.
  Selection only reads capability, never starts audio.
  """
  alias Shuttle.{OriginRouter, Poller, RegistryCommon, Remote}

  @probe_ms 3_000
  @read_timeout_ms 5_000
  @max_probes 16

  def select(params, opts \\ []) do
    own = Keyword.get(opts, :own_host_id, Poller.own_host_id())
    recorder = params["recorder"]

    cond do
      params["recorder_forwarded"] == true and recorder != own ->
        {:error, "forwarded recorder request does not name this host"}

      recorder not in [nil, ""] ->
        addressed(recorder, opts)

      params["source"] == "phone" ->
        desktop(opts)

      true ->
        addressed(params["origin"], opts)
    end
  end

  @doc """
  The host that speaks: an addressed recorder, else the first host with a
  speaker someone hears, this one before the remotes, else the first that can
  hold a line until someone does.
  """
  def select_speaker(params, opts \\ []) do
    speaks? = fn -> Keyword.get_lazy(opts, :speaks, &Shuttle.Speaker.available?/0) end
    heard? = fn -> Keyword.get_lazy(opts, :heard, &Shuttle.Speaker.heard?/0) end

    cond do
      params["recorder"] not in [nil, ""] ->
        select(params, opts)

      speaks?.() and heard?.() ->
        {:ok, :local}

      true ->
        # Addressed, so a host that cannot speak answers for itself instead
        # of forwarding the probe on to one that can.
        speakers =
          for {remote, %{"available" => true} = answer} <-
                answers(opts, &("/api/v1/speak?recorder=" <> URI.encode_www_form(&1.name))),
              do: {remote, Map.get(answer, "heard", true)}

        case {List.keyfind(speakers, true, 1), speaks?.(), speakers} do
          {{remote, true}, _, _} -> {:ok, {:remote, remote}}
          {nil, true, _} -> {:ok, :local}
          {nil, false, [{remote, _} | _]} -> {:ok, {:remote, remote}}
          _ -> {:error, "no host can speak: none has a player and pocket-tts"}
        end
    end
  end

  @doc """
  The recorder for voice reads and controls. An addressed recorder stays
  addressed, and a host that is already listening answers for itself. When this
  host is off, it prefers any reachable remote that is already listening, then
  the computer whose Rex app is viewing this host: that computer has the
  human's microphone and sees which tab is in front. Otherwise a
  desktop-capable host answers locally and a host without desktop audio routes
  to the first desktop-capable remote.
  """
  def select_start(params, opts \\ []) do
    params = Map.delete(params, "origin")

    cond do
      params["recorder_forwarded"] == true and
          params["recorder"] != Keyword.get(opts, :own_host_id, Poller.own_host_id()) ->
        {:error, "forwarded recorder request does not name this host"}

      params["recorder"] not in [nil, ""] ->
        addressed(params["recorder"], opts)

      params["source"] == "phone" ->
        desktop(opts)

      local_active?(opts) ->
        {:ok, :local}

      true ->
        listener(opts)
    end
  end

  @doc "Drop the cached listener choice so the next unaddressed read or start probes fresh."
  def invalidate_listener do
    Shuttle.RuntimeCache.delete({__MODULE__, :listener})
    :ok
  end

  # Bands poll every 150 ms to 5 s and a probe waits on the slowest remote,
  # so a found remote recorder holds for 15 s while a local/miss retries sooner.
  @listener_ms 15_000
  @listener_miss_ms 5_000

  defp listener(opts) do
    key = {__MODULE__, :listener}

    if Keyword.get(opts, :fresh, false) do
      probe_and_cache(key, opts)
    else
      case Shuttle.RuntimeCache.peek(key) do
        {:ok, value} -> value
        :miss -> probe_and_cache(key, opts)
      end
    end
  end

  defp probe_and_cache(key, opts) do
    value = pick_listener(opts)
    ttl = if match?({:ok, {:remote, _}}, value), do: @listener_ms, else: @listener_miss_ms
    Shuttle.RuntimeCache.put(key, value, ttl)
  end

  defp pick_listener(opts) do
    remotes = answers(opts, &("/api/v1/voice?recorder=" <> URI.encode_www_form(&1.name)))
    desktops = for {remote, answer} <- remotes, desktop_answer?(answer), do: remote

    cond do
      remote =
          Enum.find_value(remotes, fn
            {remote, %{"enabled" => true}} -> remote
            _ -> nil
          end) ->
        {:ok, {:remote, remote}}

      remote = desktops != [] and viewing_from(desktops, opts) ->
        {:ok, {:remote, remote}}

      local_desktop?(opts) ->
        {:ok, :local}

      desktops != [] ->
        {:ok, {:remote, hd(desktops)}}

      true ->
        {:ok, :local}
    end
  end

  defp desktop_answer?(%{"available" => true, "sources" => sources}) when is_list(sources),
    do: "desktop" in sources

  defp desktop_answer?(_), do: false

  # The remote whose Mac has this host's Rex open. A connected phone keeps the
  # recorder here, because its microphone reaches this host through Rex.
  defp viewing_from(desktops, opts) do
    apps = Keyword.get_lazy(opts, :rex_apps, &rex_apps/0)

    unless Enum.any?(apps, &(&1["info"]["platform"] == "ios")) do
      nodes =
        for %{"info" => %{"platform" => "macos"}} = app <- apps, do: app["principal"]["node"]

      Enum.find(desktops, &(tailnet_node(&1) in nodes))
    end
  end

  defp rex_apps do
    with Shuttle.Terminal.Rex <- Shuttle.Terminal.primary(),
         {:ok, clients} <-
           Shuttle.Rex.clients(Shuttle.Env.app(:rex_runner, Shuttle.Runner.Default)) do
      Enum.filter(clients, &Shuttle.Rex.connected_app?/1)
    else
      _ -> []
    end
  end

  defp tailnet_node(remote),
    do: (URI.parse(remote.url).host || "") |> String.split(".") |> hd()

  defp addressed(host, opts) do
    case OriginRouter.route_host(host, opts) do
      {:error, {:unknown_origin, name}} ->
        {:error, OriginRouter.unknown_origin_message(name, opts)}

      route ->
        {:ok, route}
    end
  end

  # Prefer local desktop audio when this host has it, else the first reachable
  # remote whose desktop can record, else this host.
  defp desktop(opts) do
    if local_desktop?(opts) do
      {:ok, :local}
    else
      case probe(
             opts,
             &("/api/v1/voice?recorder=" <> URI.encode_www_form(&1.name)),
             &desktop_answer?/1
           ) do
        nil -> {:ok, :local}
        remote -> {:ok, {:remote, remote}}
      end
    end
  end

  @doc false
  def local_desktop?(opts \\ []) do
    case Keyword.fetch(opts, :local_desktop) do
      {:ok, value} ->
        value == true

      :error ->
        try do
          snapshot = Shuttle.Voice.snapshot()
          snapshot[:available] == true and "desktop" in (snapshot[:sources] || [])
        catch
          :exit, _ -> false
        end
    end
  end

  defp local_active?(opts) do
    case Keyword.fetch(opts, :local_active) do
      {:ok, value} ->
        value == true

      :error ->
        try do
          Shuttle.Voice.snapshot()[:enabled] == true
        catch
          :exit, _ -> false
        end
    end
  end

  # The first remote, by name, whose answer at `path` satisfies `accept`.
  defp probe(opts, path, accept) do
    Enum.find_value(answers(opts, path), fn {remote, answer} -> if accept.(answer), do: remote end)
  end

  # Every remote that answers at `path` in time with its answer, by name.
  defp answers(opts, path) do
    client = Keyword.get(opts, :client, OriginRouter.forward_client())
    timeout = Keyword.get(opts, :probe_ms, @probe_ms)
    own = Keyword.get(opts, :own_host_id, Poller.own_host_id())

    remotes =
      opts
      |> RegistryCommon.configured_remotes()
      |> Enum.reject(&(&1.name == own))
      |> Enum.sort_by(& &1.name)

    deadline = System.monotonic_time(:millisecond) + timeout

    results =
      Task.Supervisor.async_stream_nolink(
        Shuttle.TaskSupervisor,
        remotes,
        fn remote ->
          remaining = deadline - System.monotonic_time(:millisecond)

          response =
            if remaining > 0,
              do: client.get(Remote.url_for(remote, url_path(path, remote)), remaining),
              else: {:error, :probe_deadline}

          with {:ok, body} <- response,
               {:ok, answer} <- Jason.decode(body),
               do: {remote, answer},
               else: (_ -> nil)
        end,
        max_concurrency: @max_probes,
        timeout: timeout + 100,
        on_timeout: :kill_task,
        ordered: true
      )

    for {:ok, {_, _} = answer} <- results, do: answer
  end

  defp url_path(path, remote) when is_function(path, 1), do: path.(remote)
  defp url_path(path, _remote), do: path

  def stamp(body, recorder \\ Poller.own_host_id()), do: Map.put(body, "recorder", recorder)

  def forward_read(remote, path, query \\ %{}) do
    url = Remote.url_for(remote, path)
    url = if map_size(query) == 0, do: url, else: url <> "?" <> URI.encode_query(query)

    case OriginRouter.forward_client().get_file(url, @read_timeout_ms) do
      {:ok, status, _type, body} ->
        {status, stamp(decode(body), remote.name)}

      {:error, reason} ->
        {502, %{recorder: remote.name, error: "cannot inspect recorder: #{inspect(reason)}"}}
    end
  end

  def forward_control(remote, path, params) do
    payload = params |> Map.put("recorder", remote.name) |> Map.put("recorder_forwarded", true)

    client = OriginRouter.forward_client()
    Code.ensure_loaded?(client)
    post = if function_exported?(client, :post_once, 4), do: :post_once, else: :post

    case apply(client, post, [
           Remote.url_for(remote, path),
           Jason.encode!(payload),
           "application/json",
           OriginRouter.default_forward_timeout_ms()
         ]) do
      {:ok, status, body} ->
        {status, stamp(decode(body), remote.name)}

      {:error, reason} ->
        {502,
         %{
           recorder: remote.name,
           error: "recorder control was not confirmed; inspect this recorder: #{inspect(reason)}"
         }}
    end
  end

  defp decode(body) do
    case Jason.decode(body) do
      {:ok, map} when is_map(map) -> map
      _ -> %{"error" => body}
    end
  end
end
