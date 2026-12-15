defmodule Shuttle.LocalAPI do
  @moduledoc """
  One HTTP exchange with tailscaled's LocalAPI over its Unix socket.

  `Shuttle.Remotes.connect_socket/3` authorizes the socket before each
  connection. Requests are HTTP/1.0, so the server closing the connection ends
  the response.
  """

  alias Shuttle.Remotes

  @max_response_bytes 16 * 1024 * 1024

  @doc "`GET path` on the LocalAPI at `socket`: `{:ok, status, body}` or `{:error, reason}`."
  @spec get(String.t(), String.t(), pos_integer()) ::
          {:ok, non_neg_integer(), binary()} | {:error, term()}
  def get(socket, path, timeout_ms) do
    request =
      "GET #{path} HTTP/1.0\r\nHost: local-tailscaled.sock\r\nSec-Tailscale: localapi\r\n\r\n"

    deadline = deadline(timeout_ms)

    case Remotes.connect_socket(socket, [:binary, active: false], timeout_ms) do
      {:ok, conn} ->
        try do
          with :ok <- :gen_tcp.send(conn, request),
               {:ok, raw} <- recv_all(&:gen_tcp.recv(conn, 0, &1), deadline) do
            parse_response(raw)
          end
        after
          :gen_tcp.close(conn)
        end

      {:error, reason} ->
        {:error, {:connect, reason}}
    end
  end

  @doc "The monotonic instant `ms` from now, for `recv_all/2`."
  def deadline(ms), do: System.monotonic_time(:millisecond) + ms

  @doc "Reads with `recv.(remaining_ms)` until the server closes or `deadline` passes."
  def recv_all(recv, deadline, acc \\ []) do
    remaining = deadline - System.monotonic_time(:millisecond)

    cond do
      remaining <= 0 ->
        {:error, :timeout}

      IO.iodata_length(acc) > @max_response_bytes ->
        {:error, :response_too_large}

      true ->
        case recv.(remaining) do
          {:ok, data} -> recv_all(recv, deadline, [acc, data])
          {:error, :closed} -> {:ok, IO.iodata_to_binary(acc)}
          {:error, reason} -> {:error, reason}
        end
    end
  end

  @doc "Splits a raw HTTP response into `{:ok, status, body}`."
  def parse_response(raw) do
    with [head, body] <- :binary.split(raw, "\r\n\r\n"),
         [status_line | _] <- String.split(head, "\r\n"),
         ["HTTP/" <> _, code | _] <- String.split(status_line, " ", parts: 3),
         {code, ""} <- Integer.parse(code) do
      {:ok, code, body}
    else
      _ -> {:error, :malformed_response}
    end
  end
end
