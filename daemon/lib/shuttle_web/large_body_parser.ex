defmodule ShuttleWeb.LargeBodyParser do
  @moduledoc """
  Route-specific JSON ceilings for the endpoints whose bodies carry files.

  Each listed `POST` path is parsed here with its own `length`; every other
  request passes through untouched to the endpoint's ordinary parser, which
  has an 8 MB limit. Plug.Parsers leaves an already-fetched body
  alone, so the two never both read a body.

    * `/api/v1/messages/files` — message envelopes with attachments (32 MB).
    * `/api/v1/deliver` — a fiber message with attachments (32 MB).
    * `/api/v1/dispatch` — a start or resume with pasted images (32 MB).
    * `/api/v1/crossing`, `/api/v1/crossing/arrive` — a post or message to
      another person with its files (32 MB).

  It also waits up to `read_timeout/0` for each socket read instead of the
  default 15 s, so a body arriving over a slow uplink is not cut off with a
  408. Plug.Parsers hands `:read_timeout` to `Plug.Conn.read_body/2`, which
  Bandit applies to each receive.
  """

  @read_timeout_ms 120_000

  # In words, so 512 MB: enough for 8 MB of small values or of text with an
  # escape every few characters, which need up to 50 times their size while
  # they are decoded. Base64 attachments need little more than their own size.
  # Past this a body gets a 413 instead of the machine's memory.
  @max_parse_heap_size 64_000_000

  @limits %{
    "/api/v1/messages/files" => 32 * 1024 * 1024,
    "/api/v1/deliver" => 32 * 1024 * 1024,
    "/api/v1/dispatch" => 32 * 1024 * 1024,
    "/api/v1/crossing" => 32 * 1024 * 1024,
    "/api/v1/crossing/arrive" => 32 * 1024 * 1024
  }

  @parsers Map.new(@limits, fn {path, length} ->
             {path,
              Plug.Parsers.init(
                parsers: [:json],
                pass: ["application/json"],
                json_decoder: Phoenix.json_library(),
                length: length,
                max_parse_heap_size: @max_parse_heap_size,
                read_timeout: @read_timeout_ms
              )}
           end)

  @doc "The per-read socket timeout for the listed routes, in milliseconds."
  def read_timeout, do: @read_timeout_ms

  @doc "The memory one JSON body may use while it is decoded, in words."
  def max_parse_heap_size, do: @max_parse_heap_size

  @doc "The routes this parser reads, with their body ceilings in bytes."
  def limits, do: @limits

  @doc "The initialized Plug.Parsers config for `path`, or nil."
  def parser_for(path), do: Map.get(@parsers, path)

  def init(opts), do: opts

  def call(%Plug.Conn{request_path: path} = conn, _opts) do
    case Map.fetch(@parsers, path) do
      {:ok, parser} -> Plug.Parsers.call(conn, parser)
      :error -> conn
    end
  end
end
