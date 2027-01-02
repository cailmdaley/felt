defmodule ShuttleWeb.FiberDocumentsController do
  @moduledoc """
  Agent-API endpoint for daemon-local fiber document reads.

  `GET /api/v1/fibers` returns the fibers visible to this daemon's configured
  felt stores. `GET /api/v1/fibers/:id` resolves a SINGLE fiber by canonical id
  — the per-fiber lookup that opens a card without fetching every fiber — and
  is OWNER-ROUTED: a remote-owned fiber's body is fetched from the owning daemon
  over the SSH tunnel (see `show/2`), never assumed present in a local git
  mirror. The `fiber` payload is felt JSON, intentionally leaving document
  parsing semantics with felt and the reader.

  Query params (both actions):
    * `body=true`    — include each fiber's markdown body.

  `GET /api/v1/fibers` only:
    * `shuttle=true` — the owner-only kanban feed: return ONLY the fibers THIS
      daemon owns — a `shuttle:` block AND `shuttle.host == own_host_id`. A
      viewer reads this endpoint as a REMOTE origin and concatenates each
      owner's answer (never merges, because no fiber is authoritatively present
      on two hosts); a fiber pinned to another host belongs to that host's feed,
      never this one's git mirror. Also narrows the cross-tunnel transfer to the
      few hundred owned shuttle fibers. Omitted/unknown => unfiltered (every
      fiber, unowned included) — the content/search/graph readers, not the
      kanban feed.
    * `fields=index` — keep only each fiber's `id`, `slug` and `name`, and the
      `store` that holds it when felt names that store, in the same envelope: the wikilink and parent-picker index, a few percent of the
      full listing's bytes. A daemon that ignores it answers the full rows,
      which carry the same fields.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers,
    only: [
      relay_bytes: 2,
      route_origin: 4,
      etag_hash: 1,
      if_none_match?: 2,
      pack_cached_json: 2,
      remember_validator: 3,
      serve_cached_json: 2,
      weak_etag: 1
    ]

  import ShuttleWeb.TemporalComposite, only: [stale_since: 2, render_error: 1]

  alias Shuttle.OriginRouter
  alias Shuttle.Poller.Snapshot
  alias ShuttleWeb.RowChanges

  def index(conn, params) do
    with_body? = Map.get(params, "body") in ["1", "true", true]
    shuttle_only? = Map.get(params, "shuttle") in ["1", "true", true]

    # The polled owner feed (`?shuttle=true` without bodies) is the hot path
    # remote viewers hit every 5s: serve it from the poller's in-memory cache
    # with a conditional-fetch etag. The index has its own all-fiber cache;
    # full metadata and body/content requests read directly through felt.
    cond do
      shuttle_only? and not with_body? ->
        serve_owner_feed(conn)

      Map.get(params, "fields") == "index" ->
        if shuttle_only?,
          do: serve_direct(conn, false, true, &index_rows/1),
          else: serve_index(conn)

      true ->
        serve_direct(conn, with_body?, shuttle_only?, & &1)
    end
  end

  defp serve_direct(conn, with_body?, shuttle_only?, shape) do
    case Shuttle.FiberDocuments.list(with_body: with_body?, shuttle_only: shuttle_only?) do
      {:ok, body} ->
        json(conn, shape.(body))

      {:error, errors} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "felt_list_failed", stores: errors})
    end
  end

  defp serve_index(conn) do
    case Shuttle.FiberIndex.fetch() do
      {:ok, %{body: body, etag: etag}} ->
        conn = put_resp_header(conn, "etag", etag)

        if if_none_match?(conn, etag),
          do: send_resp(conn, 304, ""),
          else: conn |> put_resp_content_type("application/json") |> send_resp(200, body)

      {:error, errors} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "felt_list_failed", stores: errors})
    end
  end

  defp index_rows(%{fibers: entries} = body) do
    %{body | fibers: Enum.map(entries, &%{fiber: Map.take(&1.fiber, ["id", "slug", "name"])})}
  end

  # The owner-only kanban feed, served ALWAYS from the poller's in-memory
  # document cache — never a live `felt ls` in the request path. Until a
  # listing succeeds it returns the feed remembered from before the restart
  # with `cache.state == "cold"`, or a cold cache's empty feed (200, not an
  # error); only an unavailable poller (down / call timeout — near-impossible
  # now that the reply is a pure state read) is a 503.
  #
  # Conditional fetch: a WARM response carries a strong `etag` computed from the
  # final stamped entries (any visible change changes it). A matching
  # `If-None-Match` short-circuits to 304 with an empty body, so an unchanged
  # feed costs the tunnel a header exchange instead of the full transfer.
  #
  # A COLD feed carries NO etag and never 304s: its rows are last-known, and a
  # cold feed can stamp byte-identical entries to a warm one, so an etag over
  # entries alone would let a viewer 304 forever with `cache.state` pinned
  # "cold". Withholding the etag while cold forces the first post-warm poll to
  # deliver a fresh 200 (and a fresh cache block). The `cache` metadata rides an `x-shuttle-cache` response
  # header on BOTH 200 and 304 so the client's `refreshed_at`/`state` never
  # freeze across a run of 304s (the 304 has no body to carry it).
  #
  # A viewer that still holds the last ETag is answered from
  # `remember_validator/3` without the rows being copied or stamped.
  defp serve_owner_feed(conn) do
    versions =
      Map.put(
        local_feed_versions(),
        :stores,
        ShuttleWeb.FeltStoresController.local_origin(Shuttle.Poller.own_host_id())
      )

    conn
    |> put_cache_header(%{cache: Shuttle.Poller.Publisher.feed_cache()})
    |> remember_validator(versions, &build_owner_feed/1)
  end

  defp build_owner_feed(conn) do
    case cached_owner_feed() do
      {:ok, body} ->
        # The store registry rides the owner feed so a viewer's `/felt-stores`
        # can serve this host's picker origin from its cached feed instead of a
        # live fetch that blinks out whenever this host is loaded.
        body = Map.put(body, :stores, ShuttleWeb.FeltStoresController.local_origin(body.host))
        conn = put_cache_header(conn, body)
        cold? = get_in(body, [:cache, :state]) == "cold"

        if cold? do
          json(conn, body)
        else
          etag = feed_etag({body.fibers, body.stores, Map.get(body, :unreadable, [])})
          conn = put_resp_header(conn, "etag", etag)

          if if_none_match?(conn, etag),
            do: send_resp(conn, 304, ""),
            else: json(conn, body)
        end

      :unavailable ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "poller_unavailable"})
    end
  end

  # The cache metadata block as a JSON `x-shuttle-cache` header, so a 304 (no
  # body) still carries `state`/`refreshed_at`/`entries`/`last_refresh_ms`.
  defp put_cache_header(conn, %{cache: cache}) when is_map(cache) do
    put_resp_header(conn, "x-shuttle-cache", Jason.encode!(cache))
  end

  defp put_cache_header(conn, _body), do: conn

  # Strong etag over the stamped entries and the store-registry block only (not
  # `generated_at` or the cache timestamps, which change every tick without the
  # feed changing) — a registry edit must invalidate too, or a viewer's picker
  # would 304 against a stale store list. SHA-256, hex, truncated —
  # collision-resistant enough for a cache validator.
  defp feed_etag(payload), do: ~s("#{etag_hash(payload)}")

  @doc """
  `GET /api/v1/fibers/:id` — resolve one fiber by canonical id. The id is a
  wildcard splat so nested ids (`ai-futures/portolan/foo`) arrive as path
  segments; rejoin with `/`. Returns the same envelope shape as `index/2` with
  one fiber, so the client reuses the list-response parser. A missing fiber
  triggers one bounded, rate-limited store sync and a retry, then returns 404
  naming this host. A failed sync with no match returns 503.

  **Owner-routed via `Shuttle.OriginRouter`, exactly like `/file`.** Only the
  daemon that owns a fiber's host can read its body off that host's filesystem.
  The composite board stamps each fiber with its `origin`; the document reader
  carries that origin back here. A local-owned fiber is read here; a remote-owned
  fiber forwards to the owning daemon's identical `/api/v1/fibers/:id` (origin
  stripped) over the SSH tunnel and relays the JSON verbatim. This is the source
  for a remote constitution's body; git-mirror replication is not an availability
  guarantee.

  **A caller that names no origin does not get the mirror.** A `[[wikilink]]`
  can open a fiber absent from the composite feed, so it has no row to supply an
  origin. The local lookup reads its copy, checks `shuttle.host`, and forwards
  to the owner when the fiber belongs elsewhere. The answer therefore comes
  from the owner regardless of which reader opened the link.

  The forward carries `routed=1`, which suppresses a second self-route on the
  far side. One hop, always: two daemons whose git copies disagree about `host:`
  cannot bounce a request between them.
  """
  def show(conn, %{"id" => id_segments} = params) do
    id = id_segments |> List.wrap() |> Enum.join("/")
    with_body? = Map.get(params, "body") in ["1", "true", true]
    routed? = Map.get(params, "routed") in ["1", "true", true]

    route_origin(
      conn,
      Map.get(params, "origin"),
      fn -> show_local(conn, id, with_body?, routed?) end,
      fn remote -> relay_bytes(conn, forward_show(remote, id, with_body?)) end
    )
  end

  # Identical concurrent reads share one lookup: a board that re-requests a
  # fiber while the first request is still resolving costs one felt run. Only
  # this read path coalesces whole answers. Daemon-internal reads that follow a
  # write run their own lookup: a miss may share a store listing in flight, but
  # the answer always comes from a fresh `show`.
  #
  # The board addresses fibers by UID. A UID with a known address reads through
  # it, a direct felt read instead of a walk of the store (`Shuttle.FiberAddresses`).
  defp show_local(conn, id, with_body?, routed?) do
    case Shuttle.SingleFlight.run({:fiber_get, id, with_body?}, fn ->
           get_local(id, with_body?)
         end) do
      {:ok, body} ->
        case owning_remote(body, routed?) do
          nil -> json(conn, body)
          remote -> relay_bytes(conn, forward_show(remote, id, with_body?))
        end

      {:error, :not_found} ->
        conn |> put_status(404) |> json(%{error: Shuttle.FeltStores.missing_on_host(id)})

      {:error, errors} ->
        conn
        |> put_status(:service_unavailable)
        |> json(%{error: "felt_show_failed", stores: errors})
    end
  end

  defp get_local(id, with_body?) do
    case Shuttle.FiberDocuments.get(id, with_body: with_body?) do
      {:ok, %{fibers: []}} ->
        {:error, :not_found}

      result ->
        result
    end
  end

  defp forward_show(remote, id, with_body?) do
    OriginRouter.forward_get(remote, fibers_show_path(id), %{
      "body" => to_string(with_body?),
      "routed" => "1"
    })
  end

  # The remote that owns the fiber we just read locally, or nil to answer here.
  #
  # nil covers every case where this daemon IS the right answer: an already-
  # routed request, a fiber we own, an ownerless one, a miss, and a `host:`
  # naming no configured remote when inferred from a local document without
  # an explicit origin. This read-only mirror fallback never overrides an
  # explicit origin: show/2 refuses an unknown one before reading here.
  defp owning_remote(_body, true), do: nil

  defp owning_remote(%{fibers: [entry | _]}, _routed?), do: entry_owner(entry)
  defp owning_remote(_body, _routed?), do: nil

  defp entry_owner(entry) do
    host =
      entry
      |> fetch_either(:fiber, "fiber")
      |> fetch_either(:shuttle, "shuttle")
      |> fetch_either(:host, "host")

    with true <- is_binary(host) and host != "",
         false <- host == Shuttle.Poller.own_host_id(),
         {:remote, remote} <- OriginRouter.route(host) do
      remote
    else
      _ -> nil
    end
  end

  defp fetch_either(map, atom_key, string_key) when is_map(map),
    do: Map.get(map, atom_key) || Map.get(map, string_key)

  defp fetch_either(_, _, _), do: nil

  # Rebuild the owning daemon's `/api/v1/fibers/:id` path, encoding each id
  # segment so the remote's wildcard splat reconstructs the same canonical id.
  defp fibers_show_path(id) do
    encoded =
      id
      |> String.split("/")
      |> Enum.map_join("/", &URI.encode(&1, fn c -> URI.char_unreserved?(c) end))

    "/api/v1/fibers/" <> encoded
  end

  @doc """
  `GET /api/v1/fibers/composite` — the unified cross-host kanban board.

  Concatenates this daemon's local owner feed (read directly from felt, with any
  poller-known runtime liveness overlaid) with each remote daemon's cached owner
  feed (`Shuttle.RemoteFiberRegistry`, which stamps the remote's own liveness at
  the remote's serve time). The result is a flat per-fiber list where every
  fiber's liveness was resolved by its OWNING host — one observer per fiber, no
  cross-observer disagreement, so the kanban can classify directly without a
  second tmux read.

  Every constitution's `orchestrator` is computed here, over the merged rows, so
  containment crosses hosts: a thread and its hub may be owned by different
  daemons but share a store (`Shuttle.Threads.put_board_orchestrators/2`).

  An owner serves each row's `column` and `turn`; a remote row without them
  (an owner on an older build) is stamped here from its own runtime.

  Each fiber row carries an `origin` field (the owning host/remote name) so the
  view can route worker-badge focus and transitions without re-deriving owner
  from the `shuttle.host` block. `origins` reports per-origin staleness so the
  view can mark an unreachable remote without dropping its last-known cards.

  The body holds only what its readers use, so it is its own validator. Per-tick
  bookkeeping stays out of it — an origin carries `last_polled_at` only while
  stale (the instant its rows date from), and `cache` only its `state`. The
  ETag is remembered against the versions of what the body is built from, so a
  poll over an unchanged fleet answers 304 without building it.

  `?archived=` splits the feed in two for readers that poll it:

    * `false` — the live read: tempered and discarded rows are left out. No
      kept row's ancestry passes through one, since an archived constitution
      orchestrates nothing (`Shuttle.Threads`).
    * `only` — the archive: the tempered and discarded rows alone.

  Either drops the agent-registry record (`shuttle.resolved.agent`) from every
  row. Without the parameter the feed is whole and unchanged. `origins` and
  each origin's `fiber_count` describe the whole feed in all three.

  `?changes=1` asks for less. When this daemon still knows the feed that
  `If-None-Match` names (`ShuttleWeb.RowChanges`), the answer is
  `{host, origins, base, changes}`: `base` is that feed's ETag, and `changes`
  are the new feed's rows in order, each part a new row or a run
  `[start, count]` of the rows of `base`. Any other answer is the whole feed.

  This is the local-composer counterpart of `/state/composite`: the kanban talks
  to ONE (local) Shuttle and sees local + every configured remote.
  """
  @composite_cache_ms 15_000

  def composite(conn, params) do
    versions = composite_versions(params["archived"])
    snap = composite_snapshot(versions, params)

    cond do
      if_none_match?(conn, snap.cached.etag) ->
        serve_cached_json(conn, snap.cached)

      changed = changed_rows(conn, params, snap.body, snap.hashes) ->
        conn
        |> put_resp_header("etag", snap.cached.etag)
        |> put_resp_header("cache-control", "no-cache")
        |> json(changed)

      true ->
        serve_cached_json(conn, snap.cached)
    end
  end

  defp composite_snapshot(versions, params) do
    version_hash = etag_hash(versions)
    cache_key = {__MODULE__, :composite_snapshot, params["archived"]}

    case Shuttle.RuntimeCache.peek(cache_key) do
      {:ok, {^version_hash, snap}} ->
        snap

      _ ->
        Shuttle.SingleFlight.run({cache_key, version_hash}, fn ->
          case Shuttle.RuntimeCache.peek(cache_key) do
            {:ok, {^version_hash, snap}} ->
              snap

            _ ->
              :telemetry.execute([:shuttle, :composite, :build], %{count: 1}, %{
                scope: Shuttle.Env.scope_key(:build)
              })

              body = composite_body(params)
              hashes = RowChanges.hashes(body.fibers)
              parts = {params["archived"], body.host, body.origins, hashes}
              etag = weak_etag(parts)
              RowChanges.remember(etag, hashes)
              cached = pack_cached_json(etag, Jason.encode!(body))
              snap = %{cached: cached, body: body, hashes: hashes}
              Shuttle.RuntimeCache.put(cache_key, {version_hash, snap}, @composite_cache_ms)
              snap
          end
        end)
    end
  end

  defp changed_rows(conn, %{"changes" => "1"}, body, hashes) do
    with [base] <- get_req_header(conn, "if-none-match"),
         {:ok, changes} <- RowChanges.since(base, body.fibers, hashes) do
      %{host: body.host, origins: body.origins, base: base, changes: changes}
    else
      _ -> nil
    end
  end

  defp changed_rows(_conn, _params, _body, _hashes), do: nil

  # Everything `cached_owner_feed/0` reads, by version where the rows are many.
  # Activity counts by its phases, which is all the rows carry of it.
  defp local_feed_versions do
    %{
      host: Shuttle.Poller.own_host_id(),
      feed: Shuttle.Poller.Publisher.feed_version(),
      phases:
        for({id, seen} <- Shuttle.Poller.session_activity(), do: {id, seen.phase, seen.since}),
      bindings: Shuttle.Poller.session_bindings()
    }
  end

  @doc "Everything `composite_body/1` reads, by version where the rows are many."
  def composite_versions(archived) do
    Map.merge(local_feed_versions(), %{
      archived: archived,
      remotes:
        Map.new(Shuttle.RemoteFiberRegistry.feed_versions(), fn {name, feed} ->
          {name, {feed.fibers, remote_origin(feed)}}
        end),
      posts:
        if(archived == "false",
          do: for({origin, post} <- Shuttle.PersonPosts.received(), do: {origin, post["id"]})
        )
    })
  end

  defp composite_body(params) do
    {local_origin, local_owner_entries, local_stale, local_cache, local_unreadable} = local_feed()
    remote_feeds = Shuttle.RemoteFiberRegistry.feeds()

    fibers =
      (Enum.map(local_owner_entries, &Map.put(&1, :origin, local_origin)) ++
         Enum.flat_map(remote_feeds, fn {name, feed} ->
           feed.fibers |> Enum.map(&stamp_origin(&1, name)) |> Shuttle.Lifecycle.stamp()
         end))
      |> Shuttle.FiberDocuments.without_copies()
      |> Shuttle.Threads.put_board_orchestrators(Shuttle.Poller.fiber_stores())

    origins =
      remote_feeds
      |> Map.new(fn {name, feed} ->
        {name, Map.put(remote_origin(feed), :fiber_count, length(feed.fibers))}
      end)
      |> Map.put(local_origin, %{
        kind: "local",
        stale: local_stale,
        fiber_count: length(local_owner_entries),
        unreadable: local_unreadable,
        cache: cache_state(local_cache)
      })

    fibers = select_archived(fibers, params["archived"])

    %{
      host: local_origin,
      fibers: fibers ++ person_rows(fibers, params["archived"]),
      origins: origins
    }
  end

  defp remote_origin(feed) do
    %{
      kind: "remote",
      stale: feed.stale,
      last_polled_at: stale_since(feed.stale, feed.last_polled_at),
      last_error: render_error(feed.last_error),
      unreadable: Map.get(feed, :unreadable, []),
      # The owning host's cache state (cold/partial/fresh), so a reader can tell
      # "warming" from a binary badge. nil until the remote serves it.
      cache: cache_state(Map.get(feed, :cache))
    }
  end

  defp select_archived(fibers, "false"),
    do: fibers |> Enum.reject(&archived?/1) |> Enum.map(&without_agent_record/1)

  defp select_archived(fibers, "only"),
    do: fibers |> Enum.filter(&archived?/1) |> Enum.map(&without_agent_record/1)

  defp select_archived(fibers, _), do: fibers

  # The live board also draws the fibers other people posted from that it has no
  # row for (`Shuttle.PersonPosts`). The unfiltered feed leaves them out: its readers
  # look in it for the host that owns a fiber, and none here does.
  defp person_rows(fibers, "false") do
    known = MapSet.new(fibers, &row_field(&1, :fiber)["uid"])
    Shuttle.PersonPosts.rows(Shuttle.PersonPosts.received(), known)
  end

  defp person_rows(_fibers, _archived), do: []

  defp archived?(row), do: row_field(row, :column) in ["tempered", "discarded"]

  # Local rows are atom-keyed; rows decoded from a remote feed are string-keyed.
  defp row_field(row, key), do: Map.get(row, key, Map.get(row, Atom.to_string(key)))

  defp without_agent_record(row) do
    key = if is_map_key(row, :fiber), do: :fiber, else: "fiber"

    case get_in(row, [key, "shuttle", "resolved"]) do
      %{"agent" => _} = resolved ->
        put_in(row, [key, "shuttle", "resolved"], Map.delete(resolved, "agent"))

      _ ->
        row
    end
  end

  defp cache_state(%{state: state}), do: %{state: state}
  defp cache_state(%{"state" => state}), do: %{state: state}
  defp cache_state(_), do: nil

  # The local owner feed: same rows as `GET /api/v1/fibers?shuttle=true`, served
  # from the poller's document cache. Until a listing succeeds it yields the
  # feed remembered from before the restart, marked stale, so the local rows
  # stay on the board while the cache warms; an unavailable poller is stale and
  # empty. The cache's own `cache.state` metadata rides through as the
  # staleness signal.
  defp local_feed do
    case cached_owner_feed() do
      {:ok, %{host: host, fibers: entries} = body} ->
        {host, entries, cold?(body), Map.get(body, :cache), Map.get(body, :unreadable, [])}

      :unavailable ->
        {Shuttle.Poller.own_host_id(), [], true, nil, []}
    end
  end

  # The local column is "stale" while its cache has not warmed to a full "fresh"
  # tick — cold (no poll yet) or partial (a store served from last-known rows).
  defp cold?(%{cache: %{state: state}}), do: state != "fresh"
  defp cold?(_), do: false

  # Remote entries arrive as raw decoded JSON (string keys); stamp origin with a
  # string key so the wire shape matches the atom-keyed local rows after JSON
  # encoding.
  defp stamp_origin(entry, origin) when is_map(entry), do: Map.put(entry, "origin", origin)

  # The owner-only kanban feed (`GET /api/v1/fibers?shuttle=true`) — the path
  # remote viewers poll every 5s over the SSH tunnel. Served ALWAYS from the
  # poller's in-memory document cache (microseconds), never a LIVE `felt ls` per
  # store (5-12s on an overloaded shared login node, which blows the viewer's 8s
  # timeout and paints a spurious staleness badge). There is no live fallback:
  # the reply is a pure read of GenServer state, so until a listing succeeds
  # the feed is the remembered one (or none) marked `cache.state == "cold"`,
  # not a filesystem walk.
  #
  # The cached rows are ALREADY owner-filtered and runtime-stamped, but the cache
  # does NOT carry the parked/held overlay, so we map `Snapshot.put_held/2` over
  # them here. We do NOT re-apply `put_runtime` — the cache already did.
  #
  # Only an unreachable poller (down / not started / call timeout — near-
  # impossible for a pure state read) yields `:unavailable`, which the callers
  # turn into a 503 (owner-feed endpoint) or a stale-marked empty local column
  # (composite board).
  defp cached_owner_feed do
    case Shuttle.Poller.cached_fiber_documents(
           felt_stores: Shuttle.FeltStores.configured_stores(),
           last_known: true,
           notes_only: true
         ) do
      {:ok, %{fibers: entries} = body} ->
        held = Shuttle.Poller.parked_index()
        {:ok, %{body | fibers: Enum.map(entries, &Snapshot.put_held(&1, held))}}

      _ ->
        :unavailable
    end
  catch
    # Poller down / not started / call timeout → the caller decides (503 / stale).
    :exit, _ -> :unavailable
  end
end
