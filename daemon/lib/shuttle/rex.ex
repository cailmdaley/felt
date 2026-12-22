defmodule Shuttle.Rex do
  @moduledoc "Bounded, non-autostarting Rex CLI requests."

  alias Shuttle.Env

  def bin do
    case Env.get("SHUTTLE_REX_BIN") do
      nil ->
        Env.find_executable("rex") ||
          Env.find_executable(
            Path.join(
              Env.home(),
              "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
            )
          )

      path ->
        Env.find_executable(path)
    end
  end

  def macos?, do: (Env.app(:os_type) || :os.type()) == {:unix, :darwin}

  def server do
    case Env.get("SHUTTLE_REX_SERVER") do
      value when value in [nil, ""] ->
        Env.app(:rex_server) ||
          if(!macos?(), do: "unix://" <> Path.join(Shuttle.data_dir(), "rex/server.sock"))

      endpoint ->
        endpoint
    end
  end

  @doc "CLI flags for `server`: this host's server by default, else another host's by its Rex label."
  def flags(server \\ server(), timeout_ms \\ 5_000) do
    ["--autostart=false", "--timeout", "#{div(timeout_ms, 1000)}s"] ++
      case server do
        nil -> []
        endpoint -> ["-S", endpoint]
      end
  end

  def call(runner, method, args, opts \\ []) do
    session =
      case opts[:session] do
        nil -> []
        sid -> ["-s", sid]
      end

    with {:ok, output} <-
           command(runner, ["api", "call"] ++ session ++ [method, "-"],
             input: Jason.encode!(args) <> "\n",
             input_eof: true,
             server: Keyword.get_lazy(opts, :server, &server/0),
             timeout_ms: Keyword.get(opts, :timeout_ms, 5_000)
           ),
         {:ok, result} when is_map(result) <- Jason.decode(output) do
      {:ok, result}
    else
      {:error, %Jason.DecodeError{}} -> {:error, {:unknown, "invalid Rex JSON reply"}}
      {:ok, _} -> {:error, {:unknown, "invalid Rex reply shape"}}
      error -> error
    end
  end

  @doc """
  Run a bounded Rex CLI request. `:timeout_ms` (5 s by default) bounds Rex's
  request; the process gets one more second to report it.
  """
  def command(runner, args, opts \\ []) do
    {server, opts} = Keyword.pop_lazy(opts, :server, &server/0)
    {timeout, opts} = Keyword.pop(opts, :timeout_ms, 5_000)

    case bin() do
      nil ->
        {:error, {:unknown, "Rex executable not found"}}

      executable ->
        runner.cmd(
          executable,
          flags(server, timeout) ++ args,
          Keyword.merge([stderr_to_stdout: true, timeout_ms: timeout + 1_000], opts)
        )
        |> classify()
    end
  end

  def classify({output, 0}), do: {:ok, output}

  def classify({output, status}) when status in [:timeout, :output_limit],
    do: {:error, {:unknown, output}}

  def classify({output, status}) do
    down = String.downcase(output)

    cond do
      status == 4 or
          Enum.any?(
            ["server is not running", "connect: no such file", "connection refused"],
            &String.contains?(down, &1)
          ) ->
        {:error, :server_absent}

      status == 3 or String.contains?(down, "not found") ->
        {:error, :not_found}

      true ->
        {:error, {:unknown, output}}
    end
  end

  @doc "The outcome of removing something: one already gone is removed."
  def gone_ok({:ok, _}), do: :ok
  def gone_ok({:error, :not_found}), do: :ok
  def gone_ok(error), do: error

  @doc "Export the daemon's worker and transport environment into a Rex block."
  def environment_script, do: Shuttle.Terminal.RuntimeEnv.script()

  def whoami(runner), do: json_command(runner, ["whoami", "--json"])

  @doc "Embedded Tailscale state and ready HTTPS endpoint reported by `rex whoami --json`, or `nil`."
  @spec tailscale_status(module()) :: %{state: String.t(), endpoint: String.t() | nil} | nil
  def tailscale_status(runner \\ Env.app(:rex_runner, Shuttle.Runner.Default)) do
    case whoami(runner) do
      {:ok, %{"tailscale" => %{} = ts}} ->
        state = ts["state"]
        error = ts["error"]
        has_error? = is_binary(error) and error != ""

        cond do
          is_binary(state) and state != "" and state != "disabled" ->
            %{state: state, endpoint: available_https_url(state, ts)}

          has_error? ->
            %{
              state: if(is_binary(state) and state != "", do: state, else: "disabled"),
              endpoint: nil
            }

          true ->
            nil
        end

      _ ->
        nil
    end
  end

  defp available_https_url("running", %{"https" => %{"state" => "available", "url" => url}})
       when is_binary(url) and url != "",
       do: url

  defp available_https_url(_, _), do: nil

  def sessions(runner, opts \\ []),
    do: collection(call(runner, "session.list", %{}, opts), "sessions", "session_id")

  def blocks(runner, sid),
    do: collection(call(runner, "session.list_blocks", %{}, session: sid), "blocks", "block_id")

  def process(runner, sid, bid),
    do:
      call(runner, "com.superlogical.terminal.process", %{"block_id" => bid, "args" => %{}},
        session: sid
      )

  def create(runner, spec, opts \\ []), do: call(runner, "session.create", spec, opts)

  def view(runner, sid, opts \\ []),
    do: call(runner, "session.view", %{}, Keyword.put(opts, :session, sid))

  def windows(runner, sid, opts \\ []) do
    case view(runner, sid, opts) do
      {:ok, view} -> {:ok, view["windows"] || []}
      error -> error
    end
  end

  def new_window(runner, sid, spec, opts \\ []),
    do:
      call(
        runner,
        "session.new_window",
        Map.put(spec, "focus", false),
        Keyword.put(opts, :session, sid)
      )

  def close_window(runner, sid, wid),
    do: call(runner, "session.close_window", %{"window_id" => wid}, session: sid)

  def move_window(runner, sid, wid, index) when is_integer(index),
    do: call(runner, "session.move_window", %{"window_id" => wid, "index" => index}, session: sid)

  def destroy(runner, sid), do: call(runner, "session.destroy", %{}, session: sid)

  def set_labels(runner, sid, bid, label) do
    with {:ok, _} <- call(runner, "session.set_label", %{"label" => label}, session: sid),
         {:ok, _} <-
           call(runner, "session.set_block_label", %{"block_id" => bid, "label" => label},
             session: sid
           ) do
      with {:ok, blocks} <- blocks(runner, sid) do
        case Enum.find(blocks, &(&1["block_id"] == bid)) do
          %{"window_id" => wid} when is_binary(wid) ->
            case call(runner, "session.set_window_label", %{"window_id" => wid, "label" => label},
                   session: sid
                 ) do
              {:ok, _} -> :ok
              error -> error
            end

          _ ->
            :ok
        end
      end
    end
  end

  def paste(runner, sid, bid, text),
    do:
      call(
        runner,
        "block.event",
        %{"block_id" => bid, "event" => %{"type" => "paste", "payload" => %{"text" => text}}},
        session: sid
      )

  def send_key(runner, sid, bid, key),
    do: command(runner, ["send-key", "-s", sid, "-b", bid, key])

  @doc "Every client currently attached to the Rex server."
  def clients(runner, opts \\ []) do
    case json_command(runner, ["client", "ls", "--json"], opts) do
      {:ok, %{"clients" => clients}} when is_list(clients) -> {:ok, clients}
      {:ok, _} -> {:error, {:unknown, "invalid Rex client list"}}
      error -> error
    end
  end

  @doc """
  The app client a selection moves. With `platform: :macos` (or `mac_only: true`)
  only a connected macOS Rex app answers; with `platform: :ios` only a connected
  iOS Rex app answers; by default a macOS app is preferred over any other attached app.
  `client:` names the one that asked, which answers whatever its platform while
  it is connected.
  """
  def app_client(runner, opts \\ []) do
    {asking, opts} = Keyword.pop(opts, :client)

    {platform, opts} =
      case Keyword.pop(opts, :platform) do
        {nil, rest} ->
          case Keyword.pop(rest, :mac_only, false) do
            {true, rest2} -> {:macos, rest2}
            {false, rest2} -> {:any, rest2}
          end

        {p, rest} ->
          {p, rest}
      end

    with {:ok, clients} <- clients(runner, opts) do
      apps = Enum.filter(clients, &connected_app?/1)

      by_platform = fn ->
        case platform do
          :macos ->
            Enum.find(apps, &match?(%{"info" => %{"platform" => "macos"}}, &1))

          :ios ->
            Enum.find(apps, &match?(%{"info" => %{"platform" => "ios"}}, &1))

          :any ->
            Enum.find(apps, &match?(%{"info" => %{"platform" => "macos"}}, &1)) ||
              List.first(apps)
        end
      end

      case Enum.find(apps, &(asking && &1["client_id"] == asking)) || by_platform.() do
        %{"client_id" => id} -> {:ok, id}
        nil -> {:error, :not_found}
        _ -> {:error, {:unknown, "invalid Rex client"}}
      end
    end
  end

  @doc "The platform (`:macos` or `:ios`) of a connected Rex app, or nil."
  def client_platform(runner, client_id) do
    with {:ok, clients} <- clients(runner),
         %{"info" => %{"platform" => platform}} <-
           Enum.find(clients, &(connected_app?(&1) and &1["client_id"] == client_id)) do
      case platform do
        "ios" -> :ios
        "macos" -> :macos
        _ -> nil
      end
    else
      _ -> nil
    end
  end

  defp connected_app?(client) do
    match?(%{"info" => %{"kind" => "app"}}, client) and
      Map.get(client, "connection_state", "connected") == "connected"
  end

  @doc "Invoke a Rex client action on `client` via `client.perform`."
  def perform(runner, client, action, args \\ nil, opts \\ []) do
    payload = %{"client_id" => client, "action" => action, "timeout_ms" => 5_000}
    payload = if is_map(args), do: Map.put(payload, "args", args), else: payload
    call(runner, "client.perform", payload, opts)
  end

  def select(runner, client, sid, wid \\ nil, opts \\ []),
    do:
      perform(
        runner,
        client,
        "session.select",
        if(wid, do: %{"session_id" => sid, "window_id" => wid}, else: %{"session_id" => sid}),
        opts
      )

  defp json_command(runner, args, opts \\ []) do
    with {:ok, output} <- command(runner, args, opts),
         {:ok, result} when is_map(result) <- Jason.decode(output) do
      {:ok, result}
    else
      {:error, %Jason.DecodeError{}} -> {:error, {:unknown, "invalid Rex JSON reply"}}
      {:ok, _} -> {:error, {:unknown, "invalid Rex reply shape"}}
      error -> error
    end
  end

  defp collection({:ok, result}, key, id) do
    case result[key] do
      items when is_list(items) ->
        if Enum.all?(items, &(is_map(&1) and is_binary(&1[id]))),
          do: {:ok, items},
          else: {:error, {:unknown, "invalid Rex #{key}"}}

      _ ->
        {:error, {:unknown, "invalid Rex #{key}"}}
    end
  end

  defp collection(error, _, _), do: error
end
