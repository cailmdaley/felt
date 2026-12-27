defmodule ShuttleWeb.FindController do
  @moduledoc """
  Core Agent-API endpoint:
  `GET /api/v1/find?q=<query>&scope=all|fibers|transcripts&limit=<n>&since=&host=&fiber=&project=&harness=&backend=&tag=&status=&no_body=`

  The HTTP counterpart of `shuttle find`: searches fibers (bodies included, across
  configured stores and mounted/named stores) and session transcripts (through the
  host's configured search backend, local or fleet-wide) in one compact response.

  Each fiber hit carries its `id`, owning `origin` (`shuttle.host` when set, else
  this daemon's host id), `name`, `outcome`, and `match_line` (for body-dependent
  matches), without shipping full bodies or resolved harness metadata. Each
  transcript hit carries its `host`, `session`, `address` (`shuttle show`),
  `harness`, `timestamp`, `fibers`, `line`, `matches`, and `snippet`.

  Indexing belongs to the background `Shuttle.TranscriptIndexer`, so `--no-index`
  and `--include-self` are always passed to the transcript half. A partial failure
  in one half is reported in `errors` while the other half still returns.
  """

  use Phoenix.Controller, formats: [:json]

  require Logger

  alias Shuttle.{BoardSearch, CLI, FeltStores, Poller}

  @default_limit 15
  @max_limit 100
  @timeout_ms 120_000
  @scopes ~w(all fibers transcripts posts)
  @statuses ~w(open active closed all)
  @harnesses Enum.map(Shuttle.Harness.modules(), & &1.name())

  def show(conn, params) do
    with {:ok, opts} <- parse_params(conn, params) do
      run(conn, opts)
    else
      {:error, message} ->
        conn |> put_status(400) |> json(%{error: message})
    end
  end

  defp parse_params(conn, params) do
    with {:ok, scope} <- scope_param(params["scope"]),
         {:ok, harness} <- harness_param(params["harness"]),
         {:ok, status} <- status_param(params["status"]),
         {:ok, no_body} <- bool_param(params["no_body"], "no_body"),
         tags = repeated_param(conn, params, "tag"),
         hosts = repeated_param(conn, params, "host"),
         since = scalar(params["since"]) |> String.trim(),
         fiber = scalar(params["fiber"]) |> String.trim(),
         project = scalar(params["project"]) |> String.trim(),
         backend = scalar(params["backend"]) |> String.trim(),
         person = scalar(params["person"]) |> String.trim(),
         channel = scalar(params["channel"]) |> String.trim(),
         {:ok, query} <- query_param(params, scope, person, channel, since, fiber),
         :ok <-
           validate_scope_filters(
             scope,
             tags,
             status,
             no_body,
             hosts,
             since,
             fiber,
             project,
             harness,
             backend,
             person,
             channel
           ),
         :ok <- validate_since(scope, since) do
      {:ok,
       %{
         query: query,
         scope: scope,
         limit: parse_limit(params["limit"]),
         tags: tags,
         status: status,
         no_body: no_body,
         hosts: hosts,
         since: since,
         fiber: fiber,
         project: project,
         harness: harness,
         backend: backend,
         person: person,
         channel: channel
       }}
    end
  end

  defp validate_since(scope, since) when scope in ["all", "posts"] and since != "" do
    case BoardSearch.parse_since(since) do
      {:ok, _} -> :ok
      {:error, msg} -> {:error, msg}
    end
  end

  defp validate_since(_scope, _since), do: :ok

  defp validate_scope_filters(
         "transcripts",
         tags,
         status,
         no_body,
         _hosts,
         _since,
         _fiber,
         _project,
         _harness,
         _backend,
         person,
         channel
       ) do
    if tags != [] or status != "" or no_body or person != "" or channel != "" do
      {:error,
       "tag, status, no_body, person and channel cannot be combined with scope=transcripts"}
    else
      :ok
    end
  end

  defp validate_scope_filters(
         "fibers",
         _tags,
         _status,
         _no_body,
         hosts,
         since,
         fiber,
         project,
         harness,
         backend,
         person,
         channel
       ) do
    if hosts != [] or since != "" or fiber != "" or project != "" or harness != "" or
         backend != "" or person != "" or channel != "" do
      {:error,
       "host, since, fiber, project, harness, backend, person and channel cannot be combined with scope=fibers"}
    else
      :ok
    end
  end

  defp validate_scope_filters(
         "posts",
         tags,
         status,
         no_body,
         hosts,
         _since,
         _fiber,
         project,
         harness,
         backend,
         _person,
         _channel
       ) do
    if tags != [] or status != "" or no_body or hosts != [] or project != "" or harness != "" or
         backend != "" do
      {:error,
       "tag, status, no_body, host, project, harness and backend cannot be combined with scope=posts"}
    else
      :ok
    end
  end

  defp validate_scope_filters("all", _, _, _, _, _, _, _, _, _, _, _), do: :ok

  defp run(conn, %{scope: "posts"} = opts) do
    own_host = Poller.own_host_id()
    {posts, posts_total, errors} = search_posts(opts)

    json(conn, %{
      query: opts.query,
      host: own_host,
      fibers: [],
      fibers_total: 0,
      transcripts: [],
      posts: posts,
      posts_total: posts_total,
      errors: errors
    })
  end

  defp run(conn, %{scope: "transcripts"} = opts) do
    own_host = Poller.own_host_id()
    args = ["find", "--transcripts", "--json", "--no-index", "--include-self"] ++
      session_flags(opts) ++ ["--limit", Integer.to_string(opts.limit), "--", opts.query]

    case run_cli(args) do
      {:ok, doc} ->
        hits =
          doc
          |> Map.get("hits", [])
          |> list_of_maps()
          |> Enum.take(opts.limit)
          |> Enum.map(&compact_transcript(&1, own_host))

        errors = string_list(doc["errors"])

        json(
          conn,
          %{
            query: opts.query,
            host: own_host,
            fibers: [],
            fibers_total: 0,
            transcripts: hits,
            posts: [],
            posts_total: 0,
            errors: errors
          }
          |> maybe_put_map(:scope, doc["scope"])
        )

      {:error, status, message, detail} ->
        fail(conn, status, message, detail)
    end
  end

  defp run(conn, opts) do
    own_host = Poller.own_host_id()

    case FeltStores.top_level_stores() do
      [] ->
        if opts.scope == "fibers" do
          json(conn, %{
            query: opts.query,
            host: own_host,
            fibers: [],
            fibers_total: 0,
            transcripts: [],
            posts: [],
            posts_total: 0,
            errors: []
          })
        else
          run_without_stores(conn, opts, own_host)
        end

      [first | rest] ->
        run_stores(conn, opts, own_host, first, rest)
    end
  end

  defp run_without_stores(conn, opts, own_host) do
    {posts, posts_total, post_errors} = search_posts(opts)
    args = ["find", "--transcripts", "--json", "--no-index", "--include-self"] ++
      session_flags(opts) ++ ["--limit", Integer.to_string(opts.limit), "--", opts.query]

    case run_cli(args) do
      {:ok, doc} ->
        hits =
          doc
          |> Map.get("hits", [])
          |> list_of_maps()
          |> Enum.take(opts.limit)
          |> Enum.map(&compact_transcript(&1, own_host))

        errors = string_list(doc["errors"]) ++ post_errors

        json(
          conn,
          %{
            query: opts.query,
            host: own_host,
            fibers: [],
            fibers_total: 0,
            transcripts: hits,
            posts: posts,
            posts_total: posts_total,
            errors: errors
          }
          |> maybe_put_map(:scope, doc["scope"])
        )

      {:error, status, message, detail} ->
        fail(conn, status, message, detail)
    end
  end

  defp run_stores(conn, opts, own_host, first, rest) do
    mode_flags =
      if opts.scope == "fibers" do
        ["--fibers"]
      else
        ["--no-index", "--include-self", "--no-posts"] ++ session_flags(opts)
      end

    primary_args =
      ["-C", first, "find", "--json"] ++
        mode_flags ++
        fiber_flags(opts) ++
        ["--limit", Integer.to_string(opts.limit), "--", opts.query]

    {posts, posts_total, post_errors} =
      if opts.scope == "all", do: search_posts(opts), else: {[], 0, []}

    case run_cli(primary_args) do
      {:ok, doc} ->
        {extra_fibers, extra_errors} = search_extra_stores(rest, opts)
        all_fibers = dedupe_fibers(list_of_maps(doc["fibers"]) ++ extra_fibers)
        fibers = all_fibers |> Enum.take(opts.limit) |> Enum.map(&compact_fiber(&1, own_host))

        transcripts =
          if opts.scope == "fibers" do
            []
          else
            doc
            |> Map.get("transcripts", [])
            |> list_of_maps()
            |> Enum.take(opts.limit)
            |> Enum.map(&compact_transcript(&1, own_host))
          end

        scope_doc = if opts.scope == "fibers", do: nil, else: doc["scope"]
        errors = string_list(doc["errors"]) ++ extra_errors ++ post_errors

        json(
          conn,
          %{
            query: opts.query,
            host: own_host,
            fibers: fibers,
            fibers_total: length(all_fibers),
            transcripts: transcripts,
            posts: posts,
            posts_total: posts_total,
            errors: errors
          }
          |> maybe_put_map(:scope, scope_doc)
        )

      {:error, status, message, detail} ->
        fail(conn, status, message, detail)
    end
  end

  defp search_posts(opts) do
    case BoardSearch.search(%{
           query: opts.query,
           person: opts.person,
           channel: opts.channel,
           since: opts.since,
           fiber: opts.fiber,
           limit: opts.limit
         }) do
      {:ok, %{posts: posts, posts_total: total}} -> {posts, total, []}
      {:error, msg} -> {[], 0, ["posts: #{msg}"]}
    end
  end

  defp search_extra_stores([], _opts), do: {[], []}

  defp search_extra_stores(stores, opts) do
    Enum.reduce(stores, {[], []}, fn store, {hits, errors} ->
      args =
        ["-C", store, "find", "--fibers", "--json"] ++
          fiber_flags(opts) ++
          ["--", opts.query]

      case run_cli(args) do
        {:ok, doc} ->
          {hits ++ list_of_maps(doc["fibers"]), errors ++ string_list(doc["errors"])}

        {:error, _status, message, detail} ->
          err = if detail != "", do: "#{store}: #{message}: #{detail}", else: "#{store}: #{message}"
          {hits, errors ++ [err]}
      end
    end)
  end

  defp run_cli(args) do
    case CLI.run(args, timeout_ms: @timeout_ms) do
      {:ok, output} ->
        case Jason.decode(output) do
          {:ok, doc} when is_map(doc) ->
            {:ok, doc}

          _ ->
            Logger.warning("GET /api/v1/find: unexpected CLI output")
            {:error, 502, "shuttle find printed no JSON object", output}
        end

      {:command_error, :timeout, _output} ->
        {:error, 504, "shuttle find timed out", ""}

      {:command_error, status, output} ->
        Logger.warning("GET /api/v1/find: shuttle exited #{status}")
        {:error, 502, "shuttle find exited #{status}", output}

      {:error, message} ->
        {:error, 502, message, ""}
    end
  end

  defp fail(conn, status, message, detail) do
    conn
    |> put_status(status)
    |> json(%{error: message, detail: detail |> String.trim() |> String.slice(0, 2000)})
  end

  defp fiber_flags(opts) do
    Enum.flat_map(opts.tags, &["--tag", &1]) ++
      if(opts.status != "", do: ["--status", opts.status], else: []) ++
      if(opts.no_body, do: ["--no-body"], else: [])
  end

  defp session_flags(opts) do
    Enum.flat_map(opts.hosts, &value_flag("--host", &1)) ++
      value_flag("--fiber", opts.fiber) ++
      value_flag("--since", opts.since) ++
      value_flag("--project", opts.project) ++
      if(opts.harness != "", do: ["--harness", opts.harness], else: []) ++
      value_flag("--backend", opts.backend)
  end

  defp dedupe_fibers(hits) do
    {_seen, kept} =
      Enum.reduce(hits, {MapSet.new(), []}, fn hit, {seen, kept} ->
        key =
          non_empty(hit["path"]) ||
            non_empty(hit["uid"]) ||
            fiber_id(hit)

        if key == "" or MapSet.member?(seen, key) do
          {seen, kept}
        else
          {MapSet.put(seen, key), [hit | kept]}
        end
      end)

    Enum.reverse(kept)
  end

  defp compact_fiber(hit, own_host) do
    %{
      id: fiber_id(hit),
      origin: fiber_origin(hit, own_host),
      name: string(hit["name"])
    }
    |> maybe_put(:uid, hit["uid"])
    |> maybe_put(:status, hit["status"])
    |> maybe_put(:outcome, hit["outcome"])
    |> maybe_put(:match_line, hit["match_line"])
    |> maybe_put(:modified_at, hit["modified_at"])
    |> maybe_put_strings(:tags, hit["tags"])
  end

  defp fiber_id(hit) do
    id = string(hit["id"])

    case non_empty(hit["store_name"]) do
      nil -> id
      store_name -> "#{store_name}:#{id}"
    end
  end

  defp fiber_origin(%{"shuttle" => %{"host" => host}}, _own_host)
       when is_binary(host) and host != "",
       do: host

  defp fiber_origin(_hit, own_host), do: own_host

  defp compact_transcript(hit, own_host) do
    %{
      host: non_empty(hit["host"]) || own_host,
      session: string(hit["session"]),
      address: string(hit["address"]),
      harness: string(hit["harness"]),
      line: integer_or(hit["line"], 0),
      matches: integer_or(hit["matches"], 1),
      snippet: string(hit["snippet"])
    }
    |> maybe_put(:timestamp, hit["timestamp"])
    |> maybe_put(:title, hit["title"])
    |> maybe_put(:project, hit["project"])
    |> maybe_put_fibers(:fibers, hit["fibers"])
  end

  defp maybe_put(map, key, value) when is_binary(value) and value != "", do: Map.put(map, key, value)
  defp maybe_put(map, _key, _value), do: map

  defp maybe_put_map(map, key, value) when is_map(value), do: Map.put(map, key, value)
  defp maybe_put_map(map, _key, _value), do: map

  defp maybe_put_strings(map, key, list) when is_list(list) do
    strings = Enum.filter(list, &(is_binary(&1) and &1 != ""))
    if strings == [], do: map, else: Map.put(map, key, strings)
  end

  defp maybe_put_strings(map, _key, _), do: map

  defp maybe_put_fibers(map, key, list) when is_list(list) do
    fibers =
      list
      |> Enum.filter(&is_map/1)
      |> Enum.map(fn f -> %{id: string(f["id"]), name: string(f["name"])} end)
      |> Enum.reject(&(&1.id == "" and &1.name == ""))

    if fibers == [], do: map, else: Map.put(map, key, fibers)
  end

  defp maybe_put_fibers(map, _key, _), do: map

  defp query_param(params, scope, person, channel, since, fiber) do
    case params |> Map.get("q", "") |> scalar() |> String.trim() do
      "" ->
        if scope == "posts" and (person != "" or channel != "" or since != "" or fiber != "") do
          {:ok, ""}
        else
          {:error, "q is required (or pass scope=posts with person, channel, since, or fiber)"}
        end

      query ->
        {:ok, query}
    end
  end

  defp scope_param(value) do
    case value |> scalar() |> String.trim() do
      "" -> {:ok, "all"}
      s when s in @scopes -> {:ok, s}
      other -> {:error, "scope must be one of #{Enum.join(@scopes, ", ")}, got #{other}"}
    end
  end

  defp harness_param(value) do
    case value |> scalar() |> String.trim() do
      "" -> {:ok, ""}
      h when h in @harnesses -> {:ok, h}
      other -> {:error, "harness must be one of #{Enum.join(@harnesses, ", ")}, got #{other}"}
    end
  end

  defp status_param(value) do
    case value |> scalar() |> String.trim() do
      "" -> {:ok, ""}
      s when s in @statuses -> {:ok, s}
      other -> {:error, "status must be one of #{Enum.join(@statuses, ", ")}, got #{other}"}
    end
  end

  defp bool_param(value, name) do
    case value |> scalar() |> String.trim() do
      v when v in ["", "false", "0"] -> {:ok, false}
      v when v in ["true", "1"] -> {:ok, true}
      _ -> {:error, "#{name} must be true or false"}
    end
  end

  # Plug.Conn.Query.decode/1 uses last-value-wins for repeated bare keys
  # (`?host=a&host=b`), while bracketed keys (`host[]=a&host[]=b`) decode to a
  # list in `params`. Read bare repetitions from the raw query string and fall
  # back to `params` so both forms work.
  defp repeated_param(conn, params, key) do
    bare =
      if is_binary(conn.query_string) and conn.query_string != "" do
        conn.query_string
        |> URI.query_decoder()
        |> Enum.flat_map(fn
          {^key, v} -> [String.trim(v)]
          _ -> []
        end)
        |> Enum.reject(&(&1 == ""))
      else
        []
      end

    case bare do
      [] -> list_param(params[key])
      values -> values
    end
  end

  defp list_param(value) do
    value
    |> List.wrap()
    |> Enum.map(&(scalar(&1) |> String.trim()))
    |> Enum.reject(&(&1 == ""))
  end

  defp value_flag(_flag, ""), do: []
  defp value_flag(flag, value), do: [flag <> "=" <> value]

  defp parse_limit(value) do
    case Integer.parse(scalar(value)) do
      {n, _} when n > 0 -> min(n, @max_limit)
      _ -> @default_limit
    end
  end

  defp list_of_maps(list) when is_list(list), do: Enum.filter(list, &is_map/1)
  defp list_of_maps(_), do: []

  defp string_list(list) when is_list(list), do: Enum.filter(list, &is_binary/1)
  defp string_list(_), do: []

  defp integer_or(n, _default) when is_integer(n), do: n
  defp integer_or(_, default), do: default

  defp non_empty(v) when is_binary(v) and v != "", do: v
  defp non_empty(_), do: nil

  defp string(v) when is_binary(v), do: v
  defp string(_), do: ""

  defp scalar(value) when is_binary(value), do: value
  defp scalar([first | _]), do: scalar(first)
  defp scalar(_), do: ""
end
