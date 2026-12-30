defmodule Shuttle.RemoteRegistry.Client do
  @moduledoc """
  Behaviour for remote daemon HTTP requests. Default implementation
  wraps `:httpc`; tests substitute a stub via the `:client` opt.

  `get/2` is the read transport the registries poll with. `post/4` is the
  write transport `Shuttle.Transition` forwards a cross-host transition with —
  it returns the remote's status so the local daemon can relay it verbatim,
  rather than collapsing every non-200 to `{:error, _}` the way `get/2` does.
  """

  @callback get(url :: String.t(), timeout_ms :: non_neg_integer()) ::
              {:ok, body :: String.t()} | {:error, term()}

  @callback get(
              url :: String.t(),
              req_headers :: [{String.t(), String.t()}],
              timeout_ms :: non_neg_integer()
            ) ::
              {:ok, status :: non_neg_integer(), resp_headers :: [{String.t(), String.t()}],
               body :: String.t()}
              | {:error, term()}

  @callback post(
              url :: String.t(),
              body :: String.t(),
              content_type :: String.t(),
              timeout_ms :: non_neg_integer()
            ) ::
              {:ok, status :: non_neg_integer(), body :: String.t()} | {:error, term()}

  @callback get_file(url :: String.t(), timeout_ms :: non_neg_integer()) ::
              {:ok, status :: non_neg_integer(), content_type :: String.t(), body :: binary()}
              | {:error, term()}

  @callback get_file(
              url :: String.t(),
              req_headers :: [{String.t(), String.t()}],
              timeout_ms :: non_neg_integer()
            ) ::
              {:ok, status :: non_neg_integer(), resp_headers :: [{String.t(), String.t()}],
               content_type :: String.t(), body :: binary()}
              | {:error, term()}

  # Only file responses that need conditional-GET relay use get_file/3. Clients
  # without it retain the binary-safe get_file/2 path; read-only registry stubs
  # need only get/2.
  @optional_callbacks post: 4,
                      get_file: 2,
                      get_file: 3,
                      get: 3
end

defmodule Shuttle.RemoteRegistry.Client.Default do
  @moduledoc """
  The real transport: `:httpc` on profiles of our own.

  Three things are worth knowing before touching this module.

  **The profiles are ours on purpose.** `:httpc`'s proxy setting is per
  profile, not per request, so configuring it on `:default` would impose this
  hub's fleet proxy on every other `:httpc` user in the VM.

  **The shared profiles are never stopped.** `:shuttle_fleet` carries the
  proxy; `:shuttle_fleet_direct` never has one applied, and a request picks its
  profile from what the fleet file currently says. A private Tailnet dial gets
  its own profile per remote so its unix-socket options cannot leak onto either
  shared profile. None is stopped while requests may be in flight. The
  alternative — one profile, reconfigured — cannot express "no proxy" at all:
  `:httpc` rejects `undefined` as an option value, so clearing would mean
  stopping the profile, and stopping a profile kills every request in flight on
  it with an **exit**, not an exception. That exit escapes the `rescue` clauses
  below and takes down `Shuttle.RemoteRegistry`, which polls inline in its own
  GenServer, losing the whole recovery state. Two never-stopped profiles make
  the failure impossible rather than rare.

  **The proxy is re-read, not read once at boot.** `Shuttle.Remotes` is live —
  `shuttle remotes add` takes effect without a daemon bounce — so a
  request re-reads it whenever the fleet file's `{mtime, size}` token has
  moved, and otherwise pays one stat. See `Shuttle.Remotes.https_proxy/0` for
  why a hub needs one at all. A host whose class is not `single-user`
  (`Shuttle.Host`) never applies it; its https requests fail with the refusal
  as their reason instead.

  Every callback catches exits as well as errors. `:httpc` is a gen_server
  behind a facade, and a caller must not inherit its death: a transport fault
  belongs in the remote's `last_error`, not in the caller's mailbox.

  Production TLS for `https://` remotes is verified explicitly against the OS
  CA store. Test builds enable a compile-time-gated CA override for local TLS
  fixtures; runtime production configuration cannot add trust anchors. Fleet
  URLs on a mesh VPN carry publicly-trusted certificates; there is no
  `verify_none` path here and adding one would silently un-authenticate every
  cross-host read and write the hub makes.
  """
  @behaviour Shuttle.RemoteRegistry.Client

  require Logger

  # The two profiles — see the moduledoc. Both are started on first use and
  # never stopped.
  @proxied_profile :shuttle_fleet
  @direct_profile :shuttle_fleet_direct

  # What we last read out of the fleet file, and the file token we read it at.
  # The token is a stat; re-reading the document only happens when it moves,
  # which is what keeps a 5s poll across three registries from parsing JSON
  # several times a second for an answer that changes once a year.
  @proxy_key {__MODULE__, :https_proxy}

  # What is actually applied to `@proxied_profile` right now, so a request only
  # calls into httpc when the value has genuinely changed.
  @applied_key {__MODULE__, :applied_https_proxy}
  @tailscale_socket_key {__MODULE__, :tailscale_socket}
  @tailnet_dial_test_cacerts_enabled Application.compile_env(
                                       :shuttle,
                                       :tailnet_dial_test_cacerts_enabled,
                                       false
                                     )

  # The private dial's own limit (`Shuttle.TailnetDial.Bridge`). A long timeout
  # is for an answer worth waiting for, not for a host that is switched off.
  @connect_timeout_ms 5_000

  # Loopback never goes through the proxy: ssh-tunnelled remotes are
  # `http://127.0.0.1:<port>` and the daemon's own endpoints are local. httpc
  # only consults `https_proxy` for https URLs, so this is belt-and-braces —
  # but the day someone serves a tunnel over TLS it is the difference between
  # working and a confusing CONNECT failure.
  @no_proxy [~c"localhost", ~c"127.0.0.1", ~c"::1"]

  @impl true
  def get(url, timeout_ms) when is_binary(url) and is_integer(timeout_ms) do
    case request(:get, url, [], nil, timeout_ms) do
      {:ok, 200, _headers, body} -> {:ok, body}
      {:ok, 503, _headers, body} -> {:error, {:http_status, 503, body}}
      {:ok, status, _headers, _body} -> {:error, {:http_status, status}}
      {:error, _reason} = error -> error
    end
  end

  # Conditional GET: send request headers (the fiber feed sends `If-None-Match`
  # with the last etag) and return the raw status + response headers so the
  # caller can treat 304 as "unchanged".
  @impl true
  def get(url, req_headers, timeout_ms)
      when is_binary(url) and is_list(req_headers) and is_integer(timeout_ms),
      do: request(:get, url, req_headers, nil, timeout_ms)

  @impl true
  def post(url, body, content_type, timeout_ms)
      when is_binary(url) and is_binary(body) and is_binary(content_type) and
             is_integer(timeout_ms) do
    case request(:post, url, [], {content_type, body}, timeout_ms) do
      {:ok, status, _headers, resp_body} -> {:ok, status, resp_body}
      {:error, _reason} = error -> error
    end
  end

  @doc "A non-replayable POST without redirects or connection reuse."
  def post_once(url, body, content_type, timeout_ms) do
    request_once(url, body, content_type, timeout_ms)
  rescue
    e -> {:error, {:exception, Exception.message(e)}}
  catch
    :exit, reason -> {:error, {:exit, reason}}
  end

  # File fetch used by owner-routed byte reads. The header-aware form carries
  # validators across the tunnel and returns the owner's response headers for
  # the local daemon to relay; non-200 statuses (including 304) stay intact.
  @impl true
  def get_file(url, timeout_ms) when is_binary(url) and is_integer(timeout_ms) do
    case get_file(url, [], timeout_ms) do
      {:ok, status, _headers, content_type, body} -> {:ok, status, content_type, body}
      {:error, reason} -> {:error, reason}
    end
  end

  @impl true
  def get_file(url, req_headers, timeout_ms)
      when is_binary(url) and is_list(req_headers) and is_integer(timeout_ms) do
    case request(:get, url, req_headers, nil, timeout_ms) do
      {:ok, status, headers, body} -> {:ok, status, headers, content_type_header(headers), body}
      {:error, _reason} = error -> error
    end
  end

  # HEAD uses the same profile, proxy, private dial, and verified TLS setup.
  def head_file(url, req_headers, timeout_ms)
      when is_binary(url) and is_list(req_headers) and is_integer(timeout_ms) do
    case request(:head, url, req_headers, nil, timeout_ms) do
      {:ok, status, headers, body} -> {:ok, status, headers, content_type_header(headers), body}
      {:error, _reason} = error -> error
    end
  end

  # Buffered requests return `{:ok, status, headers, body}`
  # with lowercased string headers, or `{:error, reason}`.
  #
  # `body_format: :binary` returns the response body as a raw binary. Without
  # it, httpc returns a charlist of *bytes*, and `List.to_string/1` then reads
  # each byte as a Unicode codepoint and re-UTF-8-encodes it — double-encoding
  # every multibyte char (— × é …) and corrupting images and PDFs.
  defp request(method, url, req_headers, payload, timeout_ms) do
    with {:ok, {profile, request_url, private_dial?}} <- prepare(url) do
      headers =
        Enum.map(req_headers, fn {k, v} -> {String.to_charlist(k), String.to_charlist(v)} end)

      request =
        case payload do
          nil ->
            {String.to_charlist(request_url), headers}

          {type, body} ->
            {String.to_charlist(request_url), headers, String.to_charlist(type), body}
        end

      case :httpc.request(
             method,
             request,
             http_opts(request_url, timeout_ms, private_dial?),
             [body_format: :binary],
             profile
           ) do
        {:ok, {{_, status, _}, resp_headers, body}} ->
          {:ok, status, normalize_headers(resp_headers), body}

        {:error, reason} ->
          transport_error(reason, private_dial?, url)
      end
    end
  rescue
    e -> {:error, {:exception, Exception.message(e)}}
  catch
    # `:httpc` is a gen_server behind a facade; a caller must not inherit its
    # death. `Shuttle.RemoteRegistry` polls inline in its own GenServer, so an
    # uncaught exit here would take the registry — and its whole recovery
    # state — down with the request.
    :exit, reason -> {:error, {:exit, reason}}
  end

  # httpc retries 503 responses with a short Retry-After header internally,
  # without a request option that disables it. Recorder POSTs carry side
  # effects, so use one fresh Mint connection and consume its single response.
  # `prepare/1` keeps the same direct, proxy, and private Tailnet routes as the
  # buffered client; Mint adds neither redirect handling nor status retries.
  defp request_once(url, body, content_type, timeout_ms) do
    task =
      Task.Supervisor.async_nolink(Shuttle.TaskSupervisor, fn ->
        request_once_inner(url, body, content_type, timeout_ms)
      end)

    case Task.yield(task, timeout_ms) do
      {:ok, result} ->
        result

      {:exit, reason} ->
        {:error, {:exit, reason}}

      nil ->
        Task.shutdown(task, :brutal_kill)
        {:error, :timeout}
    end
  end

  defp request_once_inner(url, body, content_type, timeout_ms) do
    deadline = System.monotonic_time(:millisecond) + timeout_ms

    with {:ok, {_profile, request_url, private_dial?}} <- prepare(url),
         {:ok, connect_timeout} <- remaining_time(deadline),
         {:ok, conn} <- connect_once(url, request_url, private_dial?, connect_timeout) do
      try do
        headers = [
          {"host", request_authority(url)},
          {"content-type", content_type},
          {"connection", "close"}
        ]

        case Mint.HTTP.request(conn, "POST", request_target(url), headers, body) do
          {:ok, conn, request_ref} ->
            case receive_once(conn, request_ref, deadline) do
              {:ok, _conn, status, _headers, response} -> {:ok, status, response}
              {:error, _conn, reason} -> transport_error(mint_reason(reason), private_dial?, url)
            end

          {:error, _conn, reason} ->
            transport_error(mint_reason(reason), private_dial?, url)
        end
      after
        Mint.HTTP.close(conn)
      end
    else
      {:error, _reason} = error -> error
    end
  end

  defp connect_once(url, _request_url, true, timeout_ms) do
    uri = URI.parse(url)
    host = String.downcase(uri.host)
    port = uri.port || 443

    case Shuttle.TailnetDial.socket_for(host, port) do
      path when is_binary(path) ->
        Mint.HTTP.connect(:http, {:local, String.to_charlist(path)}, 0,
          hostname: uri.host,
          protocols: [:http1],
          mode: :passive,
          transport_opts: [timeout: timeout_ms, send_timeout: timeout_ms]
        )

      _ ->
        {:error, {:tailnet_dial, :unavailable, {:no_bridge, host, port}}}
    end
  end

  defp connect_once(url, _request_url, false, timeout_ms) do
    uri = URI.parse(url)
    scheme = if https?(url), do: :https, else: :http
    connect_timeout = min(timeout_ms, @connect_timeout_ms)

    transport_opts =
      if scheme == :https,
        do: Keyword.merge(tls_opts(), timeout: connect_timeout, send_timeout: timeout_ms),
        else: [timeout: connect_timeout, send_timeout: timeout_ms]

    opts = [
      hostname: uri.host,
      protocols: [:http1],
      mode: :passive,
      transport_opts: transport_opts
    ]

    opts =
      case {scheme, current_proxy()} do
        {:https, {proxy_host, proxy_port}} ->
          Keyword.put(
            opts,
            :proxy,
            {:http, proxy_host, proxy_port, [timeout: connect_timeout]}
          )

        _ ->
          opts
      end

    Mint.HTTP.connect(scheme, uri.host, uri.port || default_port(scheme), opts)
  end

  defp receive_once(conn, request_ref, deadline),
    do: receive_once(conn, request_ref, deadline, {nil, [], []})

  defp remaining_time(deadline) do
    case deadline - System.monotonic_time(:millisecond) do
      timeout when timeout > 0 -> {:ok, timeout}
      _ -> {:error, :timeout}
    end
  end

  defp receive_once(conn, request_ref, deadline, response) do
    timeout = max(deadline - System.monotonic_time(:millisecond), 0)

    case Mint.HTTP.recv(conn, 0, timeout) do
      {:ok, conn, events} ->
        case collect_once(events, request_ref, response) do
          {:done, {status, headers, chunks}} when is_integer(status) ->
            {:ok, conn, status, normalize_headers(headers),
             IO.iodata_to_binary(Enum.reverse(chunks))}

          {:done, _response} ->
            {:error, conn, :empty_response}

          {:continue, response} ->
            receive_once(conn, request_ref, deadline, response)

          {:error, reason} ->
            {:error, conn, reason}
        end

      {:error, conn, reason, events} ->
        case collect_once(events, request_ref, response) do
          {:done, {status, headers, chunks}} when is_integer(status) ->
            {:ok, conn, status, normalize_headers(headers),
             IO.iodata_to_binary(Enum.reverse(chunks))}

          {:error, event_reason} ->
            {:error, conn, event_reason}

          _ ->
            {:error, conn, reason}
        end
    end
  end

  defp collect_once([], _request_ref, response), do: {:continue, response}

  defp collect_once([{:status, ref, status} | events], ref, {_old, headers, chunks}) do
    collect_once(events, ref, {status, headers, chunks})
  end

  defp collect_once([{:headers, ref, headers} | events], ref, {status, _old, chunks}) do
    collect_once(events, ref, {status, headers, chunks})
  end

  defp collect_once([{:data, ref, chunk} | events], ref, {status, headers, chunks}) do
    collect_once(events, ref, {status, headers, [chunk | chunks]})
  end

  defp collect_once([{:done, ref} | _events], ref, response), do: {:done, response}
  defp collect_once([{:error, ref, reason} | _events], ref, _response), do: {:error, reason}
  defp collect_once([_event | events], ref, response), do: collect_once(events, ref, response)

  defp request_target(url) do
    uri = URI.parse(url)
    (uri.path || "/") <> if(uri.query, do: "?" <> uri.query, else: "")
  end

  defp request_authority(url) do
    %URI{host: host, scheme: scheme, port: port} = URI.parse(url)
    host = if String.contains?(host, ":"), do: "[#{host}]", else: host
    default_port = default_port(if(String.downcase(scheme) == "https", do: :https, else: :http))
    port = port || default_port

    if port == default_port, do: host, else: "#{host}:#{port}"
  end

  defp default_port(:https), do: 443
  defp default_port(:http), do: 80

  defp mint_reason(%{reason: reason}), do: reason
  defp mint_reason(reason), do: reason

  defp transport_error(reason, true, url) do
    case URI.parse(url) do
      %URI{host: host} = uri when is_binary(host) and host != "" ->
        remote_name = Shuttle.TailnetDial.remote_for(String.downcase(host), uri.port || 443)

        case {remote_name, remote_name && Shuttle.TailnetDial.last_error(remote_name)} do
          {name, {:tailnet_dial, stage, bridge_reason}} when is_binary(name) ->
            {:error, {:tailnet_dial, stage, %{httpc: reason, bridge: bridge_reason}}}

          _ ->
            {:error, reason}
        end

      _ ->
        {:error, reason}
    end
  end

  defp transport_error(reason, false, _url), do: {:error, reason}

  # httpc returns header keys/values as charlists; normalize to lowercased-key
  # string tuples so the caller reads `etag` case-insensitively.
  defp normalize_headers(headers) do
    Enum.map(headers, fn {k, v} -> {k |> to_string() |> String.downcase(), to_string(v)} end)
  end

  # ── Transport setup ──

  # Ensure the transport applications and profile are ready. Returns the
  # profile, wire URL, and whether TLS terminates in the private bridge, or an
  # error when the configured transport cannot serve this URL.
  defp prepare(url) do
    {:ok, _} = Application.ensure_all_started(:inets)
    {:ok, _} = Application.ensure_all_started(:ssl)

    case private_dial_profile(url) do
      {:ok, profile} ->
        {:ok, {profile, private_wire_url(url), true}}

      {:error, reason} ->
        {:error, reason}

      :none ->
        case current_proxy() do
          nil ->
            ensure_profile(@direct_profile)
            {:ok, {@direct_profile, url, false}}

          {host, port} = proxy ->
            case proxy_refusal(url) do
              nil ->
                pid = ensure_profile(@proxied_profile)
                apply_proxy(pid, proxy, host, port)
                {:ok, {@proxied_profile, url, false}}

              reason ->
                {:error, reason}
            end
        end
    end
  end

  # @sc [label:security] https-tailnet-dial-fails-closed
  # A configured private socket admits no direct/proxy fallback: each HTTPS URL
  # must have a live host/port bridge, or the request returns a dial error.
  defp private_dial_profile(url) do
    cond do
      not https?(url) or not Shuttle.Remotes.tailscale_socket_configured?() ->
        :none

      is_nil(current_tailscale_socket()) ->
        {:error, {:tailnet_dial, :config, :invalid_tailscale_socket}}

      true ->
        case URI.parse(url) do
          %URI{host: host} = uri when is_binary(host) and host != "" ->
            host = String.downcase(host)
            port = uri.port || 443

            case {Shuttle.TailnetDial.remote_for(host, port),
                  Shuttle.TailnetDial.socket_for(host, port)} do
              {remote_name, path} when is_binary(remote_name) and is_binary(path) ->
                profile = Shuttle.TailnetDial.profile(remote_name)

                case ensure_profile(profile) do
                  pid when is_pid(pid) ->
                    case apply_dial_socket(pid, profile, path) do
                      :ok -> {:ok, profile}
                      {:error, reason} -> {:error, {:tailnet_dial, :profile, reason}}
                    end

                  _ ->
                    {:error, {:tailnet_dial, :profile, :httpc_unavailable}}
                end

              _ ->
                {:error, {:tailnet_dial, :unavailable, {:no_bridge, host, port}}}
            end

          _ ->
            {:error, {:tailnet_dial, :unavailable, :invalid_https_url}}
        end
    end
  end

  # The local leg is clear HTTP over the private Unix socket. TLS terminates in
  # the bridge, where it can carry the original hostname as SNI and verify it;
  # using https:// here would make httpc pass its local-family option to ssl.
  # httpc derives Host from the wire URL, so omit an explicit standard HTTPS
  # port while retaining every non-default port in the authority.
  defp private_wire_url(url) do
    uri = URI.parse(url)
    uri = if uri.port == 443, do: %{uri | port: nil}, else: uri
    uri |> Map.put(:scheme, "http") |> URI.to_string()
  end

  defp current_tailscale_socket do
    # The resolved file path matters independently of its stat token: two
    # selected files can have the same `{mtime, size}` and different sockets.
    # The slot is per test scope (`Shuttle.Env.scope_key/1`): the answer also
    # depends on `:tailscale_home`, HOME and `:os_type`, which a test scopes.
    key = {remotes_file_snapshot(), Shuttle.Env.app(:tailscale_socket)}

    case :persistent_term.get(Shuttle.Env.scope_key(@tailscale_socket_key), :unset) do
      {^key, socket} ->
        socket

      _ ->
        socket = Shuttle.Remotes.tailscale_socket()
        :persistent_term.put(Shuttle.Env.scope_key(@tailscale_socket_key), {key, socket})
        socket
    end
  end

  defp apply_dial_socket(pid, profile, path) do
    key = {__MODULE__, :applied_tailscale_dial, pid}

    case :persistent_term.get(key, :unset) do
      ^path ->
        :ok

      _ ->
        case :httpc.set_options(
               [ipfamily: :local, unix_socket: String.to_charlist(path)],
               profile
             ) do
          :ok ->
            :persistent_term.put(key, path)
            :ok

          error ->
            error
        end
    end
  end

  # The fleet proxy is a single-user host's tool. On a shared or exposed host
  # the loopback proxy port is reachable by every account on the machine, and
  # whatever it carries — this operator's mesh identity — is carried for all
  # of them, so routing the fleet through it is an exposure this daemon will
  # not participate in. The proxy is never applied there.
  #
  # Only https requests are refused, because only they would use it
  # (httpc consults `https_proxy` for https alone): ssh-tunnelled loopback
  # remotes keep working. The refusal is a reason string, so it lands in the
  # remote's `last_error` and the fleet view says why that remote is stale
  # instead of it going quietly dark. Logged once per boot, naming both files,
  # since the fix is an edit to one of them.
  @refusal_logged_key {__MODULE__, :proxy_refusal_logged}

  defp proxy_refusal(url) do
    if https?(url), do: refusal_for_class(Shuttle.host_class())
  end

  defp refusal_for_class(:single_user), do: nil

  defp refusal_for_class(class) do
    name = Shuttle.Host.class_name(class)

    unless :persistent_term.get(@refusal_logged_key, false) do
      :persistent_term.put(@refusal_logged_key, true)

      Logger.error(
        "RemoteRegistry: refusing defaults.https_proxy from #{Shuttle.Remotes.config_path()} " <>
          "because #{Shuttle.Host.config_path()} declares host class #{name}; " <>
          "https remotes will report unreachable until one of the two changes"
      )
    end

    "https_proxy refused: host class #{name}"
  end

  # The scheme as httpc will read it — case-insensitively, so `HTTPS://` is
  # the https request it is, for both the proxy gate and TLS verification.
  defp https?(url) do
    case URI.parse(url) do
      %URI{scheme: scheme} when is_binary(scheme) -> String.downcase(scheme) == "https"
      _ -> false
    end
  end

  # Idempotent, and never paired with a stop: a profile this process starts is
  # one another process may already be mid-request on. Returns the profile's
  # pid, which is what `apply_proxy/4` pins its memo to.
  defp ensure_profile(profile) do
    case :inets.start(:httpc, profile: profile) do
      {:ok, pid} -> apply_session_options(pid, profile)
      {:error, {:already_started, pid}} -> apply_session_options(pid, profile)
      # An httpc that will not start a profile is not something a poll tick can
      # fix; the request that follows fails and reports itself.
      _ -> nil
    end
  end

  # httpc's default queues up to five requests behind a busy keep-alive
  # connection, and a queued request's timeout runs while it waits: one slow
  # transfer from a host would make every probe of it time out. A queue length
  # of 0 reuses idle connections only. Past `max_sessions` kept connections a
  # request still goes out at once, on a connection closed after it.
  @session_options [max_keep_alive_length: 0, max_sessions: 8]

  # Memoized on the pid because inets restarts a crashed profile with defaults.
  defp apply_session_options(pid, profile) do
    key = {__MODULE__, :session_options, pid}

    if :persistent_term.get(key, nil) == nil and
         :httpc.set_options(@session_options, profile) == :ok do
      :persistent_term.put(key, true)
    end

    pid
  end

  defp remotes_file_snapshot do
    {Shuttle.Remotes.config_path(), Shuttle.Remotes.config_token()}
  end

  # The configured proxy, re-derived only when one of its inputs has moved.
  # Three registries polling several remotes every 5s would otherwise parse the
  # same JSON a few times a second to learn the same answer; this makes the
  # steady state a stat plus an ETS read.
  #
  # The cache key is the whole input — selected fleet path and its `{mtime,
  # size}` token, plus the application-config override — so switching
  # `SHUTTLE_REMOTES_FILE` cannot reuse a value from another file with matching
  # metadata, and `Shuttle.Remotes.https_proxy/0` owns the precedence decision.
  defp current_proxy do
    key = {remotes_file_snapshot(), Shuttle.Env.app(:https_proxy)}

    case :persistent_term.get(Shuttle.Env.scope_key(@proxy_key), :unset) do
      {^key, proxy} ->
        proxy

      _ ->
        proxy = Shuttle.Remotes.https_proxy()
        :persistent_term.put(Shuttle.Env.scope_key(@proxy_key), {key, proxy})
        proxy
    end
  end

  # `set_options/2` reconfigures a live profile in place — no restart, so
  # nothing in flight is disturbed. It is idempotent, and concurrent callers
  # agreeing on the value make it a no-op.
  #
  # The memo is keyed on the profile's PID, not on the proxy alone: a memo that
  # outlived its profile would claim a proxy is applied to a process that was
  # restarted without one, and every https request would go direct, silently
  # and forever — the exact failure this whole path exists to prevent. Nothing
  # in `daemon/lib` stops `:inets` today, so this is insurance, and it costs a
  # tuple.
  #
  # One race survives and is acceptable: between a caller reading the memo and
  # issuing its request, another caller may swap one proxy ADDRESS for a
  # different one, and the first request goes out through the new one. It opens
  # only on an operator editing one address into another (the transitions to
  # and from "no proxy" switch profiles instead of reconfiguring), and both
  # addresses are ones that operator chose.
  defp apply_proxy(pid, proxy, host, port) do
    applied = {pid, proxy}

    case :persistent_term.get(@applied_key, :unset) do
      ^applied ->
        :ok

      _ ->
        # Only record it if httpc took it. A discarded failure here would
        # memoize a proxy that was never applied, and `apply_proxy/4` would
        # never try again for the life of the VM — every https remote silently
        # direct, which is the failure this path exists to prevent.
        case :httpc.set_options(
               [{:https_proxy, {{String.to_charlist(host), port}, @no_proxy}}],
               @proxied_profile
             ) do
          :ok -> :persistent_term.put(@applied_key, applied)
          _ -> :ok
        end
    end
  end

  # Timeouts always; explicit TLS verification for https. httpc fills in SNI and
  # the hostname from the URL, but the verification policy is ours to state.
  defp http_opts(url, timeout_ms, private_dial?) do
    base = [{:timeout, timeout_ms}, {:connect_timeout, min(timeout_ms, @connect_timeout_ms)}]
    base = if private_dial?, do: [{:autoredirect, false} | base], else: base

    if https?(url), do: [{:ssl, tls_opts()} | base], else: base
  end

  @doc false
  def tls_opts do
    cacerts =
      if @tailnet_dial_test_cacerts_enabled do
        Shuttle.Env.app(:tailnet_dial_test_cacerts) || :public_key.cacerts_get()
      else
        :public_key.cacerts_get()
      end

    [
      verify: :verify_peer,
      cacerts: cacerts,
      depth: 3,
      customize_hostname_check: [
        match_fun: :public_key.pkix_verify_hostname_match_fun(:https)
      ]
    ]
  end

  # Headers arrive normalized; fall back to octet-stream so the relayed
  # response always has a type.
  defp content_type_header(headers) do
    Enum.find_value(headers, "application/octet-stream", fn
      {"content-type", value} -> value
      _ -> nil
    end)
  end
end
