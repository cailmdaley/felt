defmodule ShuttleWeb.SkepticController do
  @moduledoc """
  On-demand cross-family hostile cold-read (`POST /api/v1/skeptic`).

  Owner-routed via `Shuttle.OriginRouter`: runs `shuttle skeptic <fiber> --json`
  on the owning host (with cross-family auto-selection and quota guardrails),
  which appends a `kind: "skeptic"` record to `events.jsonl` and returns the
  structured verdict JSON.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers, only: [relay_json: 2, route_origin: 4]

  alias Shuttle.{CLI, OriginRouter, Palette}

  @cli_timeout_ms 105_000
  @forward_timeout_ms 120_000

  def create(conn, params) do
    case nonempty(params["fiber_id"]) do
      nil ->
        conn |> put_status(400) |> json(%{ok: false, error: "fiber_id is required"})

      fiber_id ->
        origin = nonempty(params["origin"]) || lookup_origin(fiber_id)

        route_origin(
          conn,
          origin,
          fn -> run_local(conn, fiber_id, params) end,
          fn remote ->
            result =
              OriginRouter.forward(
                remote,
                "/api/v1/skeptic",
                params,
                forward_timeout_ms: @forward_timeout_ms
              )

            relay_json(conn, result)
          end
        )
    end
  end

  defp run_local(conn, fiber_id, params) do
    args = ["skeptic", fiber_id, "--json", "--timeout", "85s"]
    args = if agent = nonempty(params["agent"]), do: args ++ ["--agent", agent], else: args
    args = if params["force"] == true, do: args ++ ["--force"], else: args

    case CLI.run(args, timeout_ms: @cli_timeout_ms) do
      {:ok, output} ->
        case decode_json(output) do
          {:ok, %{} = payload} ->
            json(conn, payload)

          _ ->
            conn
            |> put_status(502)
            |> json(%{ok: false, error: "shuttle skeptic returned non-JSON output"})
        end

      {:command_error, :timeout, _output} ->
        conn
        |> put_status(504)
        |> json(%{ok: false, error: "shuttle skeptic timed out"})

      {:command_error, _status, output} ->
        conn |> put_status(422) |> json(%{ok: false, error: String.trim(output)})

      {:error, reason} ->
        conn |> put_status(500) |> json(%{ok: false, error: to_string(reason)})
    end
  end

  defp decode_json(output) when is_binary(output) do
    trimmed = String.trim(output)

    case Jason.decode(trimmed) do
      {:ok, _} = ok ->
        ok

      {:error, _} ->
        # A CLI warning printed ahead of the JSON object on stderr_to_stdout.
        case String.split(trimmed, "{", parts: 2) do
          [_, rest] -> Jason.decode("{" <> rest)
          _ -> {:error, :not_json}
        end
    end
  end

  defp lookup_origin(fiber_id) do
    threads =
      try do
        Palette.threads()
      catch
        :exit, _ -> []
      end

    case Enum.find(threads, fn t ->
           t.uid == fiber_id or t.fiber_id == fiber_id or t.slug == fiber_id or
             get_in(t.fiber, ["id"]) == fiber_id
         end) do
      nil -> nil
      thread -> thread.origin
    end
  end

  defp nonempty(v) when is_binary(v) do
    case String.trim(v) do
      "" -> nil
      trimmed -> trimmed
    end
  end

  defp nonempty(_), do: nil
end
