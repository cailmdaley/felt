defmodule ShuttleWeb.TranscriptSearchController do
  @moduledoc """
  Agent-API endpoint:
  `GET /api/v1/transcripts/search?q=&host=&session=&fiber=&since=&project=&harness=&backend=&limit=&per_message=`

  Full-text search over transcripts through this host's configured search
  backend (local host by default, or fleet-wide when configured in
  `~/.config/shuttle/search.json`). The index, backend routing and ranking live
  in the CLI; this route runs
  `shuttle transcript search <q> --json --no-index --include-self` and relays its document unchanged:
  `{query, scope, index, hits, errors}`.

  `host` and `session` are repeatable, `fiber` is a single id, `since` is `30d`
  or a date, `project` is a path prefix, `harness` is `claude|codex|pi|antigravity`,
  and `backend` overrides the configured search backend.
  Results group by session (best message and `matches` count); `per_message=true`
  returns individual messages. `limit` counts sessions by default and is clamped to 100.
  Every value travels as its own argv element,
  and the query follows a `--` so one that begins with a dash is a query, not
  a flag.

  A CLI failure is a JSON error, never a crash: 400 for a missing query or an
  invalid argument, 502 when the CLI fails or prints something that is not the
  contract, 504 when it outlives the bound. Indexing belongs to the background
  `Shuttle.TranscriptIndexer`; searches never start a corpus scan. The CLI's
  actionable missing-index message is preserved in the error detail.
  Board searches have no harness caller, so `--include-self` prevents inherited
  daemon session environment from silently excluding a transcript.
  """

  use Phoenix.Controller, formats: [:json]

  require Logger

  @default_limit 20
  @max_limit 100
  @harnesses Enum.map(Shuttle.Harness.modules(), & &1.name())
  @timeout_ms 120_000

  def show(conn, params) do
    with {:ok, query} <- query_param(params),
         {:ok, flags} <- flags(params) do
      run(conn, query, flags)
    else
      {:error, message} -> conn |> put_status(400) |> json(%{error: message})
    end
  end

  defp run(conn, query, flags) do
    args =
      ["transcript", "search", "--json", "--no-index", "--include-self"] ++ flags ++ ["--", query]

    case Shuttle.CLI.run(args, timeout_ms: @timeout_ms) do
      {:ok, output} ->
        case Jason.decode(output) do
          {:ok, %{"hits" => hits} = doc} when is_list(hits) ->
            json(conn, doc)

          _ ->
            Logger.warning("GET /api/v1/transcripts/search: unexpected CLI output")
            fail(conn, 502, "shuttle transcript search printed no search document", output)
        end

      {:command_error, :timeout, _output} ->
        fail(conn, 504, "transcript search timed out", "")

      {:command_error, status, output} ->
        Logger.warning("GET /api/v1/transcripts/search: shuttle exited #{status}")
        fail(conn, 502, "shuttle transcript search exited #{status}", output)

      {:error, message} ->
        fail(conn, 502, message, "")
    end
  end

  defp fail(conn, status, message, detail) do
    conn
    |> put_status(status)
    |> json(%{error: message, detail: detail |> String.trim() |> String.slice(0, 2000)})
  end

  defp query_param(params) do
    case params |> Map.get("q", "") |> scalar() |> String.trim() do
      "" -> {:error, "q is required"}
      query -> {:ok, query}
    end
  end

  defp flags(params) do
    with {:ok, harness} <- harness_flag(params["harness"]),
         {:ok, per_message} <- per_message_flag(params["per_message"]) do
      hosts = params |> Map.get("host") |> List.wrap() |> Enum.map(&scalar/1)
      sessions = params |> Map.get("session") |> List.wrap() |> Enum.map(&scalar/1)

      {:ok,
       Enum.flat_map(hosts, &value_flag("--host", &1)) ++
         Enum.flat_map(sessions, &value_flag("--session", &1)) ++
         value_flag("--fiber", scalar(params["fiber"])) ++
         value_flag("--since", scalar(params["since"])) ++
         value_flag("--project", scalar(params["project"])) ++
         harness ++
         value_flag("--backend", scalar(params["backend"])) ++
         per_message ++
         ["--limit", Integer.to_string(limit(params["limit"]))]}
    end
  end

  defp per_message_flag(value) do
    case scalar(value) do
      v when v in ["", "false", "0"] -> {:ok, []}
      v when v in ["true", "1"] -> {:ok, ["--per-message"]}
      _ -> {:error, "per_message must be true or false"}
    end
  end

  defp harness_flag(value) do
    case scalar(value) do
      "" -> {:ok, []}
      h when h in @harnesses -> {:ok, ["--harness", h]}
      other -> {:error, "harness must be one of #{Enum.join(@harnesses, ", ")}, got #{other}"}
    end
  end

  defp value_flag(flag, value) do
    case String.trim(value) do
      "" -> []
      v -> [flag <> "=" <> v]
    end
  end

  defp limit(value) do
    case Integer.parse(scalar(value)) do
      {n, _} when n > 0 -> min(n, @max_limit)
      _ -> @default_limit
    end
  end

  # Query values arrive as strings, or as lists/maps when a client repeats or
  # nests a key; only the first string is meaningful for a scalar parameter.
  defp scalar(value) when is_binary(value), do: value
  defp scalar([first | _]), do: scalar(first)
  defp scalar(_), do: ""
end
