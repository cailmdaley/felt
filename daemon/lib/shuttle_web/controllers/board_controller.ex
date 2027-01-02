defmodule ShuttleWeb.BoardController do
  @moduledoc """
  The family board: this host's record feed, a family's composed records, and
  the fleet's per-thread marks, each reaching back `Shuttle.Board.retention_ms/0`.
  """
  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers,
    only: [
      integer_param: 3,
      json_with_validator: 3,
      bad_param: 2,
      etag_hash: 1,
      pack_cached_json: 2,
      serve_cached_json: 2,
      weak_etag: 1,
      rotating_file_tokens: 1
    ]

  alias Shuttle.{Board, BoardFamily, BoardSearch, CommitLedger, EventStream, PersonPosts, Poller}
  alias Shuttle.{RemoteFiberRegistry, RemoteTemporalRegistry, RuntimeCache, SessionLedger, SingleFlight, ThreadMarks}
  alias ShuttleWeb.TemporalComposite, as: Composite

  @family_cache_ms 15_000

  def family(conn, params) do
    versions = family_versions(params)
    version_hash = etag_hash(versions)
    cache_key = {__MODULE__, :family_response, family_scope(params)}

    case RuntimeCache.peek(cache_key) do
      {:ok, {^version_hash, cached}} ->
        serve_cached_json(conn, cached)

      _ ->
        SingleFlight.run({cache_key, version_hash}, fn ->
          case RuntimeCache.peek(cache_key) do
            {:ok, {^version_hash, cached}} ->
              {:cached, cached}

            _ ->
              case build_family_body(params, versions) do
                {:ok, body} ->
                  cached = pack_cached_json(weak_etag(body), Jason.encode!(body))
                  RuntimeCache.put(cache_key, {version_hash, cached}, @family_cache_ms)
                  {:cached, cached}

                error ->
                  error
              end
          end
        end)
        |> case do
          {:cached, cached} -> serve_cached_json(conn, cached)
          {:error, {:bad_param, key}} -> bad_param(conn, key)
          {:error, :missing_scope} -> conn |> put_status(400) |> json(%{error: "fiber or session is required"})
          {:error, reason} -> conn |> put_status(503) |> json(%{error: reason})
        end
    end
  end

  # Stable per-scope cache key so version bumps overwrite in place instead of
  # piling up expired multi-MB copies until RuntimeCache's periodic prune.
  defp family_scope(params) do
    since_bucket = if params["since_ms"] in [nil, "", "0"], do: :full, else: :cursor

    {
      params["all"],
      params["fiber"],
      params["session"],
      params["viewer"],
      params["since_by"],
      since_bucket
    }
  end

  # Everything `build_family_body/2` reads, by version where it is many records.
  defp family_versions(params) do
    %{
      params: params,
      host: Poller.own_host_id(),
      fibers: Poller.Publisher.feed_version(),
      remote_fibers:
        Map.new(RemoteFiberRegistry.feed_versions(), fn {name, feed} ->
          {name, {feed.fibers, feed.stale, feed.cache["state"]}}
        end),
      records: EventStream.board_version(),
      remote_records: RemoteTemporalRegistry.versions(:board),
      sessions: rotating_file_tokens(SessionLedger.default_path()),
      bindings: EventStream.session_bindings()
    }
  end

  defp build_family_body(params, versions) do
    now = System.system_time(:millisecond)
    all? = params["all"] == "true"
    default = now - if(all?, do: 6, else: 24) * 3_600_000

    cond do
      not all? and params["fiber"] in [nil, ""] and params["session"] in [nil, ""] ->
        {:error, :missing_scope}

      true ->
        with {:ok, since_ms} <- integer_param(params, "since_ms", default: default),
             {:ok, since_by} <- since_by_param(params),
             {:ok, %{entries: entries_idx, notes: notes_idx, sessions: sessions, host: host}} <-
               family_index(versions) do
          # A note that starts no work has a family of its own kind, so none of
          # them is in the family of a fiber that does.
          case BoardFamily.prepare_indexed(entries_idx, sessions, host, params) ||
                 BoardFamily.prepare_indexed(notes_idx, sessions, host, params) ||
                 person_family(sessions, host, params) do
            nil ->
              {:ok,
               %{
                 family: nil,
                 viewer: nil,
                 records: [],
                 reach_ms: Board.retention_ms(),
                 waiting: %{},
                 read: %{},
                 decisions: %{},
                 skeptic: %{},
                 superseded_by: %{}
               }}

            context ->
              reach = now - Board.retention_ms()
              since_ms = max(since_ms, reach)

              %{
                records: all_records,
                waiting: waiting,
                read: read,
                decisions: decisions,
                skeptic: skeptic,
                superseded_by: superseded_by
              } = family_board_data(versions, reach)

              records = Enum.filter(all_records, &in_window?(&1, since_ms, since_by))

              :telemetry.execute([:shuttle, :board_family, :build], %{count: 1}, %{
                scope: Shuttle.Env.scope_key(:build)
              })

              {:ok,
               context
               |> BoardFamily.compose_prepared(records, order: since_by)
               |> Map.put(:reach_ms, Board.retention_ms())
               |> Map.put(:waiting, waiting)
               |> Map.put(:read, read)
               |> Map.put(:decisions, decisions)
               |> Map.put(:skeptic, skeptic)
               |> Map.put(:superseded_by, superseded_by)}
          end
        end
    end
  end

  defp family_index(versions) do
    index_versions =
      Map.take(versions, [:host, :fibers, :remote_fibers, :sessions, :bindings])

    version_hash = etag_hash(index_versions)
    cache_key = {__MODULE__, :family_index}

    case RuntimeCache.peek(cache_key) do
      {:ok, {^version_hash, cached}} ->
        {:ok, cached}

      _ ->
        SingleFlight.run({cache_key, version_hash}, fn ->
          case RuntimeCache.peek(cache_key) do
            {:ok, {^version_hash, cached}} ->
              {:ok, cached}

            _ ->
              with {:ok, {entries, _, _}} <- thread_inputs() do
                host = versions.host
                sessions = BoardFamily.session_index(entries, host, versions.bindings)

                built = %{
                  entries: BoardFamily.index_entries(entries),
                  notes: BoardFamily.index_entries(Poller.notes_only_entries()),
                  sessions: sessions,
                  host: host
                }

                RuntimeCache.put(cache_key, {version_hash, built}, @family_cache_ms)
                {:ok, built}
              end
          end
        end)
    end
  end

  defp family_board_data(versions, reach) do
    version_hash =
      etag_hash({div(reach, 60_000), versions.records, versions.remote_records})

    cache_key = {__MODULE__, :family_board_data}

    case RuntimeCache.peek(cache_key) do
      {:ok, {^version_hash, cached}} ->
        cached

      _ ->
        SingleFlight.run({cache_key, version_hash}, fn ->
          case RuntimeCache.peek(cache_key) do
            {:ok, {^version_hash, cached}} ->
              cached

            _ ->
              remote =
                RemoteTemporalRegistry.entries_nowait(:board)
                |> Map.values()
                |> Enum.flat_map(& &1.items)
                |> Enum.filter(&(Board.arrived(&1) >= reach))

              local = Board.all_since(reach)
              all_records = local ++ remote

              built = %{
                records: all_records,
                waiting: BoardFamily.waiting(all_records),
                read: BoardFamily.read_marks(all_records),
                decisions: BoardFamily.decisions(all_records),
                skeptic: BoardFamily.skeptic(all_records),
                superseded_by: BoardFamily.superseded_by(all_records)
              }

              RuntimeCache.put(cache_key, {version_hash, built}, @family_cache_ms)
              built
          end
        end)
    end
  end

  # A fiber this fleet does not know may be one another person posted from.
  defp person_family(sessions, host, %{"fiber" => uid} = params) when uid not in [nil, ""],
    do:
      BoardFamily.prepare(
        PersonPosts.rows(PersonPosts.received(), MapSet.new()),
        sessions,
        host,
        params
      )

  defp person_family(_sessions, _host, _params), do: nil

  @doc """
  `GET /api/v1/board/marks` — every thread's launches and commits over the
  board's reach, from this host's session and commit ledgers and each remote's,
  joined by `Shuttle.ThreadMarks`:

      {"reach_ms": 1209600000,
       "marks": {"01KTS…": {"launches": [1786203000000], "commits": [1786203600000]}},
       "origins": {...}}

  The window starts on a minute boundary, so a repeat read within the minute is
  answered by its validator.
  """
  def marks(conn, _params) do
    reach = Board.retention_ms()
    minute = 60_000
    since_ms = div(System.system_time(:millisecond), minute) * minute - reach
    sessions = Composite.remote_entries(:sessions)
    commits = Composite.remote_entries(:commits)
    own = Shuttle.Poller.own_host_id()

    validator =
      {since_ms,
       Composite.validator(rotating_file_tokens(SessionLedger.default_path()), sessions),
       Composite.validator(rotating_file_tokens(CommitLedger.default_path()), commits)}

    json_with_validator(conn, validator, fn ->
      session_rows =
        SessionLedger.read_since(since_ms) ++
          Enum.flat_map(sessions, fn {_name, entry} ->
            Composite.in_window(entry.items, :at, since_ms, nil)
          end)

      commit_rows =
        Enum.map(CommitLedger.read_between(since_ms, nil), &Composite.stamp(&1, own)) ++
          Composite.remote_items(commits, :at, since_ms, nil)

      %{
        reach_ms: reach,
        marks:
          ThreadMarks.compose(session_rows, commit_rows, own, EventStream.session_bindings()),
        origins: Composite.origins(Map.merge(sessions, commits))
      }
    end)
  end

  @doc """
  `POST /api/v1/board/holdings` — appends what the installed board reports it
  holds, a JSON object, as one line of `<data dir>/tmp/board-holdings.jsonl`.
  The line's `time` is this host's local time to the second, as the sampled
  footprint of the board's page is stamped, so the two join on it.
  """
  def holdings(conn, _params) do
    path = Path.join([Shuttle.data_dir(), "tmp", "board-holdings.jsonl"])
    time = NaiveDateTime.to_iso8601(NaiveDateTime.local_now())
    line = Jason.encode!(Map.put(conn.body_params, "time", time)) <> "\n"

    with :ok <- Shuttle.FS.mkdir_p(Path.dirname(path)),
         :ok <- Shuttle.FS.write(path, line, [:append]) do
      json(conn, %{ok: true})
    else
      {:error, reason} -> conn |> put_status(500) |> json(%{error: inspect(reason)})
    end
  end

  defp since_by_param(%{"since_by" => value}) when value in [nil, "", "received_at"],
    do: {:ok, :received_at}

  defp since_by_param(%{"since_by" => "timestamp"}), do: {:ok, :timestamp}
  defp since_by_param(%{"since_by" => _}), do: {:error, {:bad_param, "since_by"}}
  defp since_by_param(_), do: {:ok, :received_at}

  defp in_window?(record, since_ms, :timestamp),
    do: is_integer(record["timestamp"]) and record["timestamp"] >= since_ms

  defp in_window?(record, since_ms, :received_at), do: Board.arrived(record) >= since_ms

  defp thread_inputs do
    Poller.thread_inputs()
  catch
    :exit, _ -> {:error, :poller_unavailable}
  end

  def show(conn, params) do
    with {:ok, since_ms} <- integer_param(params, "since_ms", default: 0) do
      records = Board.all_since(since_ms)
      json_with_validator(conn, {since_ms, records}, fn -> %{records: records} end)
    else
      {:error, {:bad_param, key}} -> bad_param(conn, key)
    end
  end

  @doc """
  `GET /api/v1/board/posts` — search and filter board posts across the fleet's
  retained board window (`q`, `person`, `channel`, `since`, `fiber`, `limit`).
  """
  def posts(conn, params) do
    opts = %{
      query: Map.get(params, "q", ""),
      person: Map.get(params, "person", ""),
      channel: Map.get(params, "channel", ""),
      since: Map.get(params, "since", ""),
      fiber: Map.get(params, "fiber", ""),
      limit: Map.get(params, "limit")
    }

    case BoardSearch.search(opts) do
      {:ok, result} ->
        json(conn, Map.put(result, :host, Poller.own_host_id()))

      {:error, message} ->
        conn |> put_status(400) |> json(%{error: message})
    end
  end
end
