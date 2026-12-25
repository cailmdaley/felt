defmodule Shuttle.Host do
  @moduledoc """
  What kind of machine this daemon runs on, and where it therefore listens.

  Source: `~/.config/shuttle/host.json` (or `$SHUTTLE_HOST_CONFIG_FILE`) →

      {"class": "single-user", "listen": "tcp://127.0.0.1:4000"}

  | class | who else has a shell here | default listen |
  |---|---|---|
  | `single-user` | nobody — a laptop, a personal VM | `tcp://127.0.0.1:<port>` |
  | `shared-multi-user` | other accounts — a cluster login node | `unix://<data_dir>/sock/daemon.sock` |
  | `exposed` | a listener other machines can reach sits in front | `unix://<data_dir>/sock/daemon.sock` |

  Loopback TCP is private only when every process on the machine is yours. On
  a shared host any account can connect to `127.0.0.1:4000` and drive the
  fleet, so the class that admits other accounts binds a unix socket inside a
  `0700` directory instead, and the kernel's file permissions become the
  access check.

  A missing file, or a file with no `class`, is a `single-user` host — the correct
  reading for a laptop that has never been told otherwise. A malformed file
  raises with its path, at boot: guessing the class of a machine whose
  operator tried to name it would pick the permissive answer for the one host
  that said it needed the strict one.

  The Go CLI (`shuttle host`) reads the same file and applies the same
  listen rule; `test/fixtures/host/` is read by both suites so the two cannot
  drift.

  ## Listen resolution

    1. `SHUTTLE_LISTEN`
    2. the file's `listen`
    3. the class default above, where `<port>` is `SHUTTLE_PORT`, else the
       endpoint config's port, else 4000

  Only two forms are accepted: `tcp://127.0.0.1:PORT` and `unix:///absolute/path`.
  A unix path with a `..` segment or a trailing `/` is refused; `//` and `/./`
  are cleaned away, and the cleaned path is what is bound and reported. It
  must be shorter than 100 bytes — macOS caps `sun_path` at 104
  including the terminator, and a path that fits on Linux but not on a laptop
  is a config that works until it is copied. Any other address, including a
  non-loopback TCP one, is refused (and raises at boot): this daemon has no authentication of its own,
  so it never binds where another machine could reach it directly.
  """

  require Logger

  @type class :: :single_user | :shared_multi_user | :exposed
  @type listen :: {:tcp, {0..255, 0..255, 0..255, 0..255}, pos_integer()} | {:unix, String.t()}

  @typedoc """
  A refusal's kind — the contract `test/fixtures/host/expected.json` holds
  both readers to. Messages are for humans and may differ between languages.
  """
  @type error_kind ::
          :malformed
          | :bad_class
          | :bad_listen
          | :non_loopback
          | :bad_port
          | :socket_path_too_long
          | :relative_socket_path
          | :bad_socket_path
          | :duplicate_key
          | :unreadable

  @type settings :: %{
          class: class(),
          class_source: :file | :default,
          listen: listen(),
          listen_source: :env | :file | :class_default
        }

  @config_env "SHUTTLE_HOST_CONFIG_FILE"
  @default_config_path "~/.config/shuttle/host.json"
  @max_unix_path_bytes 100
  @default_port 4000

  @classes %{
    "single-user" => :single_user,
    "shared-multi-user" => :shared_multi_user,
    "exposed" => :exposed
  }

  @doc "Path host.json is read from: `$SHUTTLE_HOST_CONFIG_FILE`, else `~/.config/shuttle/host.json`."
  @spec config_path() :: String.t()
  def config_path do
    case Shuttle.Env.get(@config_env) do
      v when is_binary(v) and v != "" -> Shuttle.Env.expand(v)
      _ -> Shuttle.Env.expand(@default_config_path)
    end
  end

  @doc "The wire name of a class — the string host.json and the API use."
  @spec class_name(class()) :: String.t()
  for {name, atom} <- @classes do
    def class_name(unquote(atom)), do: unquote(name)
  end

  @doc """
  Resolve the class and listen address from the environment and host.json.

  `{:ok, settings}` or `{:error, kind, message}`. `fallback_port` is the
  endpoint config's port, used by the single-user default when `SHUTTLE_PORT`
  is unset.
  """
  @spec resolve(pos_integer()) :: {:ok, settings()} | {:error, error_kind(), String.t()}
  def resolve(fallback_port \\ @default_port) do
    path = config_path()

    with {:ok, doc} <- read_document(path),
         {:ok, class, class_source} <- file_class(doc, path),
         {:ok, file_listen} <- string_key(doc, "listen", path),
         {:ok, listen, listen_source} <- resolve_listen(file_listen, class, path, fallback_port) do
      {:ok,
       %{class: class, class_source: class_source, listen: listen, listen_source: listen_source}}
    end
  end

  @doc """
  The most workers this daemon runs at once, from host.json
  `"max_concurrent_workers"` (a positive integer), falling back to `default`
  (`:infinity` for no cap). Daemon-only (the Go reader ignores the key).
  """
  @spec max_concurrent_workers(pos_integer() | :infinity) :: pos_integer() | :infinity
  def max_concurrent_workers(default)
      when default == :infinity or (is_integer(default) and default > 0) do
    path = config_path()

    case read_document(path) do
      {:ok, %{"max_concurrent_workers" => n}} when is_integer(n) and n > 0 ->
        n

      {:ok, %{"max_concurrent_workers" => value}} ->
        Logger.warning(
          ~s(#{path}: "max_concurrent_workers" must be a positive integer, got #{inspect(value)}; using #{default})
        )

        default

      _ ->
        default
    end
  end

  @doc "Full-scan budget from host.json, falling back to the configured default."
  @spec full_scan_budget_ms(non_neg_integer()) :: non_neg_integer()
  def full_scan_budget_ms(default) when is_integer(default) and default >= 0 do
    path = config_path()

    case read_document(path) do
      {:ok, %{"full_scan_budget_ms" => budget}} when is_integer(budget) and budget >= 0 ->
        budget

      {:ok, %{"full_scan_budget_ms" => value}} ->
        Logger.warning(
          ~s(#{path}: "full_scan_budget_ms" must be a non-negative integer, got #{inspect(value)}; using #{default})
        )

        default

      _ ->
        default
    end
  end

  @doc """
  Remote Control hosts, read fresh: one `%{dir, args}` per folder, from a single
  object or a list of them. Invalid settings warn and disable every host.
  """
  @spec remote_control() :: nil | {:ok, [%{dir: String.t(), args: [String.t()]}]}
  def remote_control do
    path = config_path()

    case read_document(path) do
      {:ok, doc} ->
        case Map.fetch(doc, "remote_control") do
          :error -> nil
          {:ok, value} -> remote_control_configs(value, path)
        end

      {:error, _kind, message} ->
        Logger.warning("#{message}; remote_control disabled")
        nil
    end
  end

  defp remote_control_configs(values, path) when is_list(values) do
    configs = Enum.map(values, &remote_control_config/1)

    if Enum.all?(configs, &match?({:ok, _}, &1)) and
         Enum.uniq_by(configs, fn {:ok, c} -> c.dir end) == configs do
      {:ok, Enum.map(configs, fn {:ok, c} -> c end)}
    else
      remote_control_warning(path)
    end
  end

  defp remote_control_configs(value, path), do: remote_control_configs([value], path)

  defp remote_control_config(%Jason.OrderedObject{values: pairs}) do
    config = Map.new(pairs)
    dir = config["dir"]
    args = Map.get(config, "args", [])

    valid_dir =
      is_binary(dir) and dir != "" and not String.contains?(dir, <<0>>) and
        (Path.type(dir) == :absolute or dir == "~" or String.starts_with?(dir, "~/"))

    if length(pairs) == map_size(config) and valid_dir and is_list(args) and
         Enum.all?(args, &(is_binary(&1) and not String.contains?(&1, <<0>>))) do
      {:ok, %{dir: Shuttle.Env.expand(dir), args: args}}
    else
      :error
    end
  end

  defp remote_control_config(_value), do: :error

  defp remote_control_warning(path) do
    Logger.warning(
      "#{path}: remote_control requires an object or a list of objects, each with a distinct absolute dir (or ~/path) and args as a list of strings; remote_control disabled"
    )

    nil
  end

  @doc """
  Thread pages beside Rex workers, read fresh: `{:ok, %{base: url, desk: boolean}}`
  when enabled (explicitly with `"pages": {"enabled": true}`, or by default when
  `"terminal": "rex"` unless `"pages": {"enabled": false}`), nil when pages are
  off, and `{:error, message}` for an invalid setting, which leaves pages off.
  `base` defaults to the local daemon, and `desk` defaults to `false`. The caller
  decides whether to log the message.
  """
  @spec pages() :: nil | {:ok, %{base: String.t(), desk: boolean()}} | {:error, String.t()}
  def pages do
    path = config_path()

    case read_document(path) do
      {:ok, %{"pages" => %Jason.OrderedObject{values: pairs}} = doc} ->
        config = Map.new(pairs)
        rex? = doc["terminal"] == "rex"
        enabled = Map.get(config, "enabled", if(rex?, do: true, else: :missing))
        base = Map.get(config, "base", "http://127.0.0.1:4000")
        desk = Map.get(config, "desk", false)

        cond do
          enabled == false ->
            nil

          enabled == true and is_binary(base) and
            URI.parse(base).scheme in ["http", "https"] and is_boolean(desk) ->
            {:ok, %{base: String.trim_trailing(base, "/"), desk: desk}}

          true ->
            pages_error(path)
        end

      {:ok, %{"pages" => _}} ->
        pages_error(path)

      {:ok, %{"terminal" => "rex"}} ->
        {:ok, %{base: "http://127.0.0.1:4000", desk: false}}

      {:ok, _} ->
        nil

      {:error, _kind, message} ->
        {:error, "#{message}; pages disabled"}
    end
  end

  defp pages_error(path),
    do:
      {:error,
       ~s(#{path}: pages requires "enabled": true or false, an http\(s\) "base", and a boolean "desk"; pages disabled)}

  @doc "`resolve/1`, raising `ArgumentError` with the message on a refusal."
  @spec resolve!(pos_integer()) :: settings()
  def resolve!(fallback_port \\ @default_port) do
    case resolve(fallback_port) do
      {:ok, settings} -> settings
      {:error, _kind, message} -> raise ArgumentError, message
    end
  end

  @doc "The uid and source used by the TCP peer gate. Raises on an invalid uid."
  @spec expected_peer_uid_config!() :: {non_neg_integer(), :euid | :env}
  def expected_peer_uid_config! do
    case Shuttle.Env.get("SHUTTLE_PEER_UID") do
      nil ->
        {Shuttle.Host.SocketSecurity.effective_uid(), :euid}

      value ->
        {parse_uid!(value, "SHUTTLE_PEER_UID"), :env}
    end
  end

  @doc "`{:ok, uid}` for a decimal string (surrounding whitespace allowed), else `:error`."
  @spec parse_uid(String.t()) :: {:ok, non_neg_integer()} | :error
  def parse_uid(value) when is_binary(value) do
    case Integer.parse(String.trim(value)) do
      {n, ""} when n >= 0 -> {:ok, n}
      _ -> :error
    end
  end

  @doc false
  def parse_uid!(value, source) do
    case parse_uid(value) do
      {:ok, uid} ->
        uid

      :error ->
        raise ArgumentError,
              "#{source} must be a non-negative integer, got #{inspect(String.trim(value))}"
    end
  end

  @doc """
  Whether the daemon periodically fast-forwards clean felt store repositories
  (`Shuttle.StoreSync`).

  Defaults to off on `single-user` hosts and on for `shared-multi-user` and
  `exposed` hosts. host.json `"auto_ff_stores": true | false` overrides the
  class default on any host. Daemon-only (the Go reader ignores the key).
  """
  @spec auto_ff_stores?() :: boolean()
  def auto_ff_stores? do
    path = config_path()

    case read_document(path) do
      {:ok, %{"auto_ff_stores" => value}} when is_boolean(value) ->
        value

      {:ok, doc} ->
        default =
          case file_class(doc, path) do
            {:ok, class, _source} -> class != :single_user
            {:error, _kind, _message} -> false
          end

        case Map.fetch(doc, "auto_ff_stores") do
          :error ->
            default

          {:ok, value} ->
            Logger.warning(
              ~s(#{path}: "auto_ff_stores" must be true or false, got #{inspect(value)}; using #{default})
            )

            default
        end

      {:error, _kind, message} ->
        Logger.warning("#{message}; cannot read auto_ff_stores; keeping it off")
        false
    end
  end

  @doc "Whether transcript catch-up is enabled. Only host.json `transcript_index: false` opts out."
  @spec transcript_index?() :: boolean()
  def transcript_index?, do: on_unless_false?("transcript_index")

  @doc """
  Whether a worker its subscription's limit stopped is continued after the
  reset (`Shuttle.QuotaResume`). Only host.json `resume_after_quota: false`
  opts out.
  """
  @spec resume_after_quota?() :: boolean()
  def resume_after_quota?, do: on_unless_false?("resume_after_quota")

  defp on_unless_false?(key) do
    path = config_path()

    case read_document(path) do
      {:ok, doc} ->
        case Map.get(doc, key, true) do
          false ->
            false

          true ->
            true

          value ->
            Logger.warning(
              "#{path}: #{inspect(key)} must be true or false, got #{inspect(value)}; keeping it on"
            )

            true
        end

      {:error, _kind, message} ->
        Logger.warning("#{message}; cannot read #{key}; keeping it on")
        true
    end
  end

  @doc "The configured terminal, read fresh. Invalid values refuse startup."
  def terminal do
    path = config_path()

    case read_document(path) do
      {:ok, doc} ->
        case Map.fetch(doc, "terminal") do
          :error ->
            "tmux"

          {:ok, value} when value in ["tmux", "rex"] ->
            value

          {:ok, value} ->
            raise ArgumentError, "bad_terminal: #{path}: invalid terminal #{inspect(value)}"
        end

      {:error, kind, message} ->
        raise ArgumentError, "#{kind}: #{message}"
    end
  end

  @dns_label_re ~r/\A[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\z/

  @doc """
  Hostname for a Linux Rex server's embedded Tailscale (`--tailscale --tailscale-hostname`),
  read fresh from host.json `"rex_tailscale_hostname"` (a valid DNS label), or `nil` when
  absent or invalid. Daemon-only (the Go reader ignores the key).
  """
  @spec rex_tailscale_hostname() :: String.t() | nil
  def rex_tailscale_hostname do
    path = config_path()

    case read_document(path) do
      {:ok, %{"rex_tailscale_hostname" => value}} ->
        if is_binary(value) and Regex.match?(@dns_label_re, value) do
          value
        else
          Logger.warning(
            ~s(#{path}: "rex_tailscale_hostname" must be a valid DNS label, got #{inspect(value)}; ignoring)
          )

          nil
        end

      {:ok, _} ->
        nil

      {:error, _kind, message} ->
        Logger.warning("#{message}; cannot read rex_tailscale_hostname; ignoring")
        nil
    end
  end

  @doc "This host's class, read fresh. Raises on a malformed host.json."
  @spec class() :: class()
  def class, do: resolve!().class

  @doc "The resolved listen address as a string, read fresh. Raises on invalid input."
  @spec listen() :: String.t()
  def listen, do: resolve!().listen |> format_listen()

  # `{:ok, map}` — `%{}` when the file is absent, so an absent file and an
  # empty object resolve identically.
  #
  # Decoded with ordered objects so a repeated top-level key is visible: JSON
  # parsers disagree on which copy wins, so the CLI and the daemon could each
  # read a different class out of the same bytes. Invalid UTF-8 anywhere in
  # the file is malformed, not just inside the values read here.
  defp read_document(path) do
    case Shuttle.FS.read(path) do
      {:ok, content} ->
        with true <-
               String.valid?(content) || {:error, :malformed, "parsing #{path}: invalid UTF-8"},
             {:ok, doc} <- decode_document(content, path) do
          top_level(doc, path)
        end

      {:error, :enoent} ->
        {:ok, %{}}

      {:error, reason} ->
        {:error, :unreadable, "reading #{path}: #{Shuttle.FS.format_error(reason)}"}
    end
  end

  defp decode_document(content, path) do
    case Jason.decode(content, objects: :ordered_objects) do
      {:ok, doc} -> {:ok, doc}
      {:error, error} -> {:error, :malformed, "parsing #{path}: #{Exception.message(error)}"}
    end
  end

  defp top_level(%Jason.OrderedObject{values: pairs}, path) do
    keys = Enum.map(pairs, &elem(&1, 0))

    case keys -- Enum.uniq(keys) do
      [] -> {:ok, Map.new(pairs)}
      [key | _] -> {:error, :duplicate_key, ~s(#{path}: key "#{key}" appears more than once)}
    end
  end

  defp top_level(_doc, path), do: {:error, :malformed, "parsing #{path}: not a JSON object"}

  # A key that is present must be a string; absent is `nil`.
  defp string_key(doc, key, path) do
    case Map.fetch(doc, key) do
      :error -> {:ok, nil}
      {:ok, value} when is_binary(value) -> {:ok, value}
      {:ok, _} -> {:error, :malformed, ~s(#{path}: "#{key}" must be a string)}
    end
  end

  # An absent class is single-user; a present one must name a class exactly,
  # so `""` is refused rather than read as absent.
  defp file_class(doc, path) do
    with {:ok, value} <- string_key(doc, "class", path) do
      case value do
        nil ->
          {:ok, :single_user, :default}

        name ->
          case Map.fetch(@classes, name) do
            {:ok, class} ->
              {:ok, class, :file}

            :error ->
              {:error, :bad_class,
               ~s(#{path}: class "#{name}" is not one of single-user, shared-multi-user, exposed)}
          end
      end
    end
  end

  defp resolve_listen(file_listen, class, path, fallback_port) do
    env_listen = Shuttle.Env.get("SHUTTLE_LISTEN")

    cond do
      present?(env_listen) ->
        with {:ok, listen} <- prefix(parse_listen(env_listen), "$SHUTTLE_LISTEN: "),
             do: {:ok, listen, :env}

      present?(file_listen) ->
        with {:ok, listen} <- prefix(parse_listen(file_listen), "#{path}: "),
             do: {:ok, listen, :file}

      true ->
        with {:ok, listen} <- class_default(class, fallback_port),
             do: {:ok, listen, :class_default}
    end
  end

  defp class_default(:single_user, fallback_port) do
    case Shuttle.Env.get("SHUTTLE_PORT") do
      value when is_binary(value) ->
        if String.trim(value) == "" do
          {:ok, {:tcp, {127, 0, 0, 1}, fallback_port}}
        else
          with {:ok, port} <- prefix(parse_port(String.trim(value)), "$SHUTTLE_PORT: "),
               do: {:ok, {:tcp, {127, 0, 0, 1}, port}}
        end

      nil ->
        {:ok, {:tcp, {127, 0, 0, 1}, fallback_port}}
    end
  end

  # The data dir and `/sock/daemon.sock` joined as strings and validated like
  # any other socket path, so a `..` in SHUTTLE_DATA_DIR is refused rather
  # than cleaned away, and a relative one stays relative (and is refused).
  defp class_default(_socket_class, _fallback_port) do
    case unix_listen(Shuttle.data_dir() <> "/sock/daemon.sock") do
      {:ok, listen} ->
        {:ok, listen}

      {:error, kind, message} ->
        {:error, kind,
         message <> ~s(; set SHUTTLE_LISTEN or host.json "listen" to a usable unix:// path)}
    end
  end

  defp present?(value), do: is_binary(value) and String.trim(value) != ""

  defp prefix({:error, kind, message}, lead), do: {:error, kind, lead <> message}
  defp prefix(ok, _lead), do: ok

  @doc """
  Parse one listen address: `tcp://127.0.0.1:PORT` or `unix:///absolute/path`
  (under 100 bytes). Surrounding whitespace is ignored. `{:ok, listen}` or
  `{:error, kind, message}`.
  """
  @spec parse_listen(String.t()) :: {:ok, listen()} | {:error, error_kind(), String.t()}
  def parse_listen(raw) when is_binary(raw) do
    case String.trim(raw) do
      "tcp://" <> authority = value ->
        tcp_listen(value, authority)

      "unix://" <> path ->
        unix_listen(path)

      value ->
        {:error, :bad_listen,
         ~s(listen "#{value}": want tcp://127.0.0.1:PORT or unix://ABSOLUTE_PATH)}
    end
  end

  defp tcp_listen(value, authority) do
    case String.split(authority, ":", parts: 2) do
      [host, port_text] ->
        cond do
          String.contains?(port_text, ":") ->
            {:error, :bad_listen, ~s(listen "#{value}": want tcp://127.0.0.1:PORT)}

          host != "127.0.0.1" ->
            {:error, :non_loopback,
             ~s(listen "#{value}" binds "#{host}"; only 127.0.0.1 is allowed ) <>
               "(use a unix socket to be private from other local users)"}

          true ->
            with {:ok, port} <- prefix(parse_port(port_text), ~s(listen "#{value}": )),
                 do: {:ok, {:tcp, {127, 0, 0, 1}, port}}
        end

      _ ->
        {:error, :bad_listen, ~s(listen "#{value}": want tcp://127.0.0.1:PORT)}
    end
  end

  # Absolute, free of `..` segments and a trailing `/` (both refused, since
  # cleaning them away would bind somewhere other than what was written),
  # then cleaned of `//` and `/./`. The configured form is checked here;
  # prepare_unix_socket!/2 checks the fully resolved path that is bound.
  defp unix_listen(path) do
    segments = String.split(path, "/")

    cond do
      not String.starts_with?(path, "/") ->
        {:error, :relative_socket_path, ~s(socket path "#{path}" is not absolute)}

      ".." in segments or String.ends_with?(path, "/") ->
        {:error, :bad_socket_path, ~s(socket path "#{path}" has a '..' segment or a trailing '/')}

      true ->
        clean = "/" <> (segments |> Enum.reject(&(&1 in ["", "."])) |> Enum.join("/"))

        if byte_size(clean) >= @max_unix_path_bytes do
          {:error, :socket_path_too_long,
           ~s(socket path "#{clean}" is #{byte_size(clean)} bytes; ) <>
             "it must be under #{@max_unix_path_bytes} (macOS truncates sun_path at 104)"}
        else
          {:ok, {:unix, clean}}
        end
    end
  end

  defp parse_port(text) do
    with :error <- port_number(text),
         do: {:error, :bad_port, ~s(port "#{text}" must be an integer between 1 and 65535)}
  end

  @doc """
  A TCP port written as decimal digits only, in 1..65535 — "+4000" and
  "4_000" are refused.
  """
  @spec port_number(String.t()) :: {:ok, 1..65_535} | :error
  def port_number(text) do
    with true <- Regex.match?(~r/\A[0-9]+\z/, text),
         port when port in 1..65_535 <- String.to_integer(text) do
      {:ok, port}
    else
      _ -> :error
    end
  end

  alias Shuttle.Host.SocketSecurity

  defdelegate prepare_unix_socket!(path, opts \\ []), to: SocketSecurity
  defdelegate restrict_bound_socket!(path), to: SocketSecurity
  defdelegate ancestor_problem(dir, euid), to: SocketSecurity
  defdelegate private_socket_problem(path, top, euid), to: SocketSecurity
  defdelegate euid(), to: SocketSecurity

  @doc "The string form of a parsed listen address."
  @spec format_listen(listen()) :: String.t()
  def format_listen({:tcp, ip, port}), do: "tcp://#{:inet.ntoa(ip)}:#{port}"
  def format_listen({:unix, path}), do: "unix://" <> path
end
