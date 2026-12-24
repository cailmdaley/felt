defmodule Shuttle.Remote do
  @moduledoc """
  Configuration record for a remote Shuttle daemon this host polls for
  visibility.

  A remote is identified by `name` — the routing key everywhere. It must equal
  that daemon's own host id and the `shuttle.host` its fibers carry; origin
  stamping, `Shuttle.OriginRouter.route/2`, and `--remote NAME` all key off it.

  `url` reaches the remote daemon directly (for example over Tailscale HTTPS,
  or a local port forwarded with manual `ssh -L`). Give a `port` and the URL
  derives from it (`http://127.0.0.1:<port>`); give a `url` outright for a
  direct remote.

  Entries come from `Shuttle.Remotes` (the fleet file `~/.config/shuttle/remotes.json`
  merged with the peers `Shuttle.TailnetPeers` discovered) or from
  `config :shuttle, :remotes, [...]`. Each entry may be a map (string- or
  atom-keyed) or a keyword list. `source` says which: `:configured` for an
  entry from the file or application config, `:discovered` for a tailnet peer.

  The cross-host contract: each daemon owns its host's `.felt/`, and the hub
  is a viewer that composites snapshots over HTTP.
  """

  @enforce_keys [:name, :url]
  defstruct [
    :name,
    :url,
    :ssh,
    :display,
    :port,
    remote_port: 4_000,
    remote_socket: nil,
    enabled: true,
    poll_interval_ms: 5_000,
    request_timeout_ms: 2_000,
    stale_multiplier: 4,
    source: :configured
  ]

  @type t :: %__MODULE__{
          name: String.t(),
          url: String.t(),
          ssh: String.t() | nil,
          display: String.t(),
          port: pos_integer() | nil,
          remote_port: non_neg_integer(),
          remote_socket: String.t() | nil,
          enabled: boolean(),
          poll_interval_ms: pos_integer(),
          request_timeout_ms: pos_integer(),
          stale_multiplier: pos_integer(),
          source: :configured | :discovered
        }

  @default_remote_port 4_000

  @doc """
  Parses a single entry. Returns `nil` when required fields are missing or a
  numeric setting is malformed.

  Defaults:
    * `ssh` — nil (not the name). `ssh_host/1` supplies the name as the
      destination for a `port` entry, where the SSH destination IS the routing
      name; a bare `url` entry that names no `ssh` has no ssh path at all, and
      `ssh_host/1` says so with `nil`
    * `display` — `name`. Presentation only, never an address: two ways to name
      one origin is how a mis-stamped origin silently degrades to `:local`.
    * `url` — `http://127.0.0.1:<port>`
    * `remote_port` — 4000 (the daemon port on the remote host),
      or 0 when the entry names a `remote_socket` instead. The two are
      mutually exclusive, and an entry naming both is dropped, as is a
      `remote_socket` outside the Go reader's rule (an absolute, clean path of
      `A-Za-z0-9._/@+-`) — the Go reader refuses the same entries
    * `enabled` — true
    * `poll_interval_ms` — 5_000
    * `request_timeout_ms` — 2_000
    * `stale_multiplier` — 4 (entry becomes stale after
      `stale_multiplier × poll_interval_ms` without a successful poll ⇒
      20s at the 5s poll interval). Staleness is purely time-since-last-success,
      so this grace is the hysteresis: it tolerates a single 8s-timeout blip
      (and most double-blips) without flashing the badge, while still surfacing
      a genuine outage within ~20s.
  """
  @spec from_config(map() | keyword()) :: t() | nil
  def from_config(%__MODULE__{} = remote), do: remote

  def from_config(%{} = entry) do
    name = string_or(fetch(entry, :name), nil)
    port = normalize_port(fetch(entry, :port))
    url = fetch(entry, :url) || derived_url(port)

    with {:ok, port} <- port,
         {:ok, remote_socket} <- normalize_remote_socket(fetch(entry, :remote_socket)),
         {:ok, remote_port} <-
           normalize_remote_port(fetch(entry, :remote_port), remote_socket),
         {:ok, poll_interval_ms} <- positive_integer(fetch(entry, :poll_interval_ms), 5_000),
         {:ok, request_timeout_ms} <- positive_integer(fetch(entry, :request_timeout_ms), 2_000),
         {:ok, stale_multiplier} <- positive_integer(fetch(entry, :stale_multiplier), 4),
         true <- is_binary(name) and name != "" and valid_url?(url) do
      %__MODULE__{
        name: name,
        url: url,
        ssh: string_or(fetch(entry, :ssh), nil),
        display: string_or(fetch(entry, :display), name),
        port: port,
        remote_port: remote_port,
        remote_socket: remote_socket,
        enabled: fetch(entry, :enabled) != false,
        poll_interval_ms: poll_interval_ms,
        request_timeout_ms: request_timeout_ms,
        stale_multiplier: stale_multiplier
      }
    else
      _ -> nil
    end
  end

  def from_config(entry) when is_list(entry) do
    from_config(Map.new(entry))
  end

  def from_config(_), do: nil

  @doc false
  def valid_url?(url) when is_binary(url) do
    case URI.parse(url) do
      %URI{host: host} when is_binary(host) and host != "" -> valid_url_host?(host)
      _ -> false
    end
  rescue
    _ -> false
  end

  def valid_url?(_), do: false

  @doc false
  def valid_url_host?(host) when is_binary(host) do
    Regex.match?(~r/\A[A-Za-z0-9.-]+\z/, host) or
      match?({:ok, _address}, :inet.parse_address(String.to_charlist(host)))
  rescue
    _ -> false
  end

  def valid_url_host?(_), do: false

  defp derived_url({:ok, port}) when is_integer(port), do: "http://127.0.0.1:#{port}"
  defp derived_url(_), do: nil

  # The fleet file is operator-editable JSON, so the daemon must validate the
  # values independently of the Go CLI. Invalid optional values drop just that
  # remote instead of leaking strings/negative integers into timer, HTTP, and
  # arithmetic code downstream. `nil` and zero retain the sparse-file defaults.
  defp normalize_port(nil), do: {:ok, nil}
  defp normalize_port(0), do: {:ok, nil}
  defp normalize_port(port) when is_integer(port) and port in 1..65_535, do: {:ok, port}
  defp normalize_port(_), do: :error

  # A remote socket replaces the remote port, which then reads as 0.
  defp normalize_remote_port(port, socket) when port in [nil, 0],
    do: {:ok, if(socket, do: 0, else: @default_remote_port)}

  defp normalize_remote_port(port, nil) when is_integer(port) and port in 1..65_535,
    do: {:ok, port}

  defp normalize_remote_port(_, _), do: :error

  defp normalize_remote_socket(value), do: normalize_socket_path(value)

  # The Go reader's rule, byte for byte: an absolute, clean path of characters
  # that survive `ssh -L`, the launchd plist and the systemd unit unquoted.
  @remote_socket ~r{\A/[A-Za-z0-9._/@+-]+\z}

  @doc false
  def normalize_socket_path(nil), do: {:ok, nil}

  def normalize_socket_path(value) when is_binary(value) do
    case String.trim(value) do
      "" ->
        {:ok, nil}

      path ->
        if Regex.match?(@remote_socket, path) and clean?(path), do: {:ok, path}, else: :error
    end
  end

  def normalize_socket_path(_), do: :error

  # Go's `filepath.Clean(path) == path` for an absolute path: no `.` or `..`
  # segment, no `//`, no trailing `/`.
  defp clean?("/" <> rest),
    do: rest |> String.split("/") |> Enum.all?(&(&1 not in ["", ".", ".."]))

  defp positive_integer(nil, default), do: {:ok, default}
  defp positive_integer(0, default), do: {:ok, default}
  defp positive_integer(value, _default) when is_integer(value) and value > 0, do: {:ok, value}
  defp positive_integer(_value, _default), do: :error

  defp string_or(value, _fallback) when is_binary(value) and value != "", do: value
  defp string_or(_value, fallback), do: fallback

  # Accept both atom and string keys: app config is atom-keyed, the fleet file
  # decodes to string keys, and one struct serves both.
  defp fetch(map, key) when is_atom(key) do
    case Map.fetch(map, key) do
      {:ok, value} -> value
      :error -> Map.get(map, Atom.to_string(key))
    end
  end

  @doc """
  The SSH destination for this remote, or `nil` when the fleet gives this host
  no ssh path to that daemon at all.

  `ssh` when the entry names one. Otherwise the name — but only for an entry
  that declares a `port`, i.e. one reached through a tunnel, where the ssh
  destination and the routing name are the same thing by construction. A bare
  `url` entry (a mesh-VPN node, a reverse proxy) is reached over HTTP and
  nothing else; guessing that its routing name is also a resolvable ssh
  destination is how the recovery cascade ends up shelling `ssh <name>` every
  backoff for a host it was never given credentials to.

  `nil` is therefore load-bearing, not a missing default: it is the fleet
  saying "if HTTP doesn't reach it, report it stale". Anything that shells
  `ssh` must handle it.
  """
  @spec ssh_host(t()) :: String.t() | nil
  def ssh_host(%__MODULE__{ssh: ssh}) when is_binary(ssh) and ssh != "", do: ssh
  def ssh_host(%__MODULE__{port: port, name: name}) when is_integer(port), do: name
  def ssh_host(%__MODULE__{}), do: nil

  @doc "The presentation label for this remote — `display` when set, else `name`."
  @spec display_name(t()) :: String.t()
  def display_name(%__MODULE__{display: display, name: name}), do: string_or(display, name)

  @doc """
  This remote's base URL joined to `path` — the ONE definition of that join, so
  every `*_url/1` builder here and `Shuttle.OriginRouter`'s forwards produce a
  byte-identical URL.
  """
  @spec url_for(t(), String.t()) :: String.t()
  def url_for(%__MODULE__{url: url}, path), do: base(url) <> path

  defp base(url), do: String.trim_trailing(url, "/")

  @doc """
  The full `GET /api/v1/state` URL for this remote.
  """
  @spec state_url(t()) :: String.t()
  def state_url(%__MODULE__{url: url}), do: base(url) <> "/api/v1/state"

  @doc """
  The full `GET /api/v1/fibers?shuttle=true` URL for this remote — the
  owner-only kanban feed (this host's owned shuttle fibers, each carrying
  serve-time tmux liveness). The local daemon composes these per-origin feeds
  into the unified cross-host board (`Shuttle.RemoteFiberRegistry`).
  """
  @spec fibers_url(t()) :: String.t()
  def fibers_url(%__MODULE__{url: url}), do: base(url) <> "/api/v1/fibers?shuttle=true"

  @doc """
  The full `GET /api/v1/sessions` URL for this remote: its whole ledger, one
  line per session, or the lines since `since_ms`.
  """
  @spec sessions_url(t(), non_neg_integer()) :: String.t()
  def sessions_url(%__MODULE__{url: url}, since_ms \\ 0),
    do: base(url) <> "/api/v1/sessions?since_ms=#{since_ms}"

  @doc """
  The full `GET /api/v1/commits` URL for this remote. One line per commit, and
  the hub asks for the whole ledger; the window is applied when the composite
  serves it.
  """
  @spec commits_url(t()) :: String.t()
  def commits_url(%__MODULE__{url: url}), do: base(url) <> "/api/v1/commits?since_ms=0"

  @doc "The host-local steps between notes, every week."
  @spec steps_url(t()) :: String.t()
  def steps_url(%__MODULE__{url: url}), do: base(url) <> "/api/v1/steps"

  @doc "The host-local board feed, with its full retained window."
  @spec board_url(t()) :: String.t()
  def board_url(%__MODULE__{url: url}), do: base(url) <> "/api/v1/board?since_ms=0"

  @doc """
  The full `GET /api/v1/sent-files/all` URL for this remote. One line per send
  across every fiber on that host, so the hub asks for the whole stream the way
  it does for `/commits` — the window is applied when the composite serves it.
  """
  @spec sent_files_all_url(t()) :: String.t()
  def sent_files_all_url(%__MODULE__{url: url}),
    do: base(url) <> "/api/v1/sent-files/all?since_ms=0"

  @doc """
  Returns `true` when `last_polled_at` is older than
  `stale_multiplier × poll_interval_ms` from `now`. A `nil`
  `last_polled_at` is always stale.
  """
  @spec stale?(t(), DateTime.t() | nil, DateTime.t()) :: boolean()
  def stale?(%__MODULE__{} = _remote, nil, _now), do: true

  def stale?(
        %__MODULE__{poll_interval_ms: pi, stale_multiplier: m},
        %DateTime{} = last,
        %DateTime{} = now
      ) do
    threshold_ms = pi * m
    DateTime.diff(now, last, :millisecond) > threshold_ms
  end
end
