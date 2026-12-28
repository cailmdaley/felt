defmodule ShuttleWeb.SentFilesController do
  @moduledoc """
  The sent-files trail for a fiber: `GET /api/v1/sent-files?uid=…&origin=…`.
  An optional `session` query parameter returns every send from that native
  conversation, including repeated paths.

  Returns `{"files": [{"fullPath", "basename", "timestamp", "sessionId", "caption"?}]}` —
  newest-first and capped — the artifacts a worker pushed with `SendUserFile`
  on the card whose fiber id is `uid`. Without `session`, entries are deduped
  by `fullPath`; a session-scoped response preserves repeated sends. Source is the owning
  host's `events.jsonl` hook stream (`Shuttle.SentFiles`), the always-fresh
  ground truth (see finding 01KVC1N5XMAAMYXDAGR4V6QA9G).

  **Owner-routed via `Shuttle.OriginRouter`, exactly like `/file`.** The composite
  board stamps each fiber with its `origin`; the document workspace carries that
  origin back. A local-owned fiber's trail is read here from this host's
  `events.jsonl`; a remote-owned fiber forwards to the owning daemon's identical
  `/sent-files` (origin stripped) over the SSH tunnel — only that daemon tails
  its own host's `events.jsonl` — and relays its JSON verbatim
  (`OriginRouter.forward_file_get/4`).

  A missing `uid` is a 400; a missing/empty events file yields `{"files": []}`,
  not a 500.

  **Neither leg rescans the stream.** `Shuttle.SentFiles` reads an in-memory
  projection kept by `Shuttle.EventStream`, which seeds once at boot and then
  reads only appended bytes, and `Shuttle.SessionLedger` follows the ledger the
  same way.

  Both legs preserve conditional requests. The weak ETag is over the answer
  itself: it is small and already in memory, while the event stream changes with
  every hook on the host, almost never with a send in it.
  """

  use Phoenix.Controller, formats: [:json]

  import ShuttleWeb.RelayHelpers,
    only: [
      relay_file_bytes: 2,
      route_origin: 4,
      integer_param: 3,
      json_with_validator: 3,
      bad_param: 2,
      etag_hash: 1,
      if_none_match?: 2,
      weak_etag: 1
    ]

  alias Shuttle.{EventStream, OriginRouter, Poller, RuntimeCache, SentFiles, SingleFlight}

  alias ShuttleWeb.TemporalComposite, as: Composite

  @composite_cache_ms 15_000

  def show(conn, %{"uid" => uid} = params) when is_binary(uid) and uid != "" do
    session_id = params["session"]

    if Map.has_key?(params, "session") and (not is_binary(session_id) or session_id == "") do
      bad_param(conn, "session")
    else
      route_origin(
        conn,
        Map.get(params, "origin"),
        fn ->
          files = SentFiles.for_uid(uid, session_id: session_id)
          json_with_validator(conn, files, fn -> %{files: files} end)
        end,
        fn remote ->
          query =
            if is_binary(session_id),
              do: %{"uid" => uid, "session" => session_id},
              else: %{"uid" => uid}

          headers = Enum.map(get_req_header(conn, "if-none-match"), &{"if-none-match", &1})

          relay_file_bytes(
            conn,
            OriginRouter.forward_file_get(remote, "/api/v1/sent-files", query, headers)
          )
        end
      )
    end
  end

  def show(conn, _params) do
    conn |> put_status(400) |> json(%{error: "uid is required"})
  end

  @doc """
  This host's global sent-files feed: `GET /api/v1/sent-files/all?since_ms=<int>`.

      {"host": "hub-mac",
       "files": [{"fullPath": "…", "basename": "…", "timestamp": 1786203000000,
                  "sessionId": "…", "uid": "01KTS261GJMMRDRHS2QDMEFV3K"}]}

  `Shuttle.SentFiles.all_since/2` does the reading; this controller parses the
  bound and stamps the host. Unlike the uid-scoped `show/2` above, this is
  **host-scoped, not owner-routed** — like `/commits` and `/sessions` — every
  fiber's sends recorded on THIS host's events.jsonl, no uid filter. A caller
  building a cross-fiber panel groups by the `uid` each entry carries.
  """
  def show_all(conn, params) do
    with {:ok, since_ms} <- integer_param(params, "since_ms", default: 0) do
      body = %{host: Poller.own_host_id(), files: SentFiles.all_since(since_ms)}
      json_with_validator(conn, body, fn -> body end)
    else
      {:error, {:bad_param, key}} -> bad_param(conn, key)
    end
  end

  @doc """
  `GET /api/v1/sent-files/all/composite?since_ms=…` — every host's sent-files,
  merged.

  Local entries are stamped with this host's id; remote entries come from
  `Shuttle.RemoteTemporalRegistry`, stamped with the origin they were fetched
  from, and the requested window is applied here — same shape as
  `CommitsController.composite/2`.
  """
  def composite_all(conn, params) do
    with {:ok, since_ms} <- integer_param(params, "since_ms", default: 0) do
      entries = Composite.remote_entries(:sent_files)
      local_ver = EventStream.sent_version()
      validator = Composite.validator({since_ms, local_ver}, entries)
      key = {__MODULE__, :composite_all, etag_hash(validator)}

      %{etag: etag, encoded: encoded} =
        case RuntimeCache.peek(key) do
          {:ok, cached} ->
            cached

          :miss ->
            SingleFlight.run(key, fn ->
              case RuntimeCache.peek(key) do
                {:ok, cached} ->
                  cached

                :miss ->
                  sent = SentFiles.all_since(since_ms)
                  own = Shuttle.Poller.own_host_id()

                  files =
                    Enum.map(sent, &Composite.stamp(&1, own)) ++
                      Composite.remote_items(entries, :timestamp, since_ms, nil)

                  body = %{
                    host: own,
                    files: Enum.sort_by(files, &(Composite.item_ms(&1, :timestamp) || 0)),
                    origins: Composite.origins(entries)
                  }

                  built = %{
                    etag: weak_etag(Composite.validator({since_ms, sent}, entries)),
                    encoded: Jason.encode!(body)
                  }

                  RuntimeCache.put(key, built, @composite_cache_ms)
                  built
              end
            end)
        end

      conn =
        conn
        |> put_resp_header("etag", etag)
        |> put_resp_header("cache-control", "no-cache")

      if if_none_match?(conn, etag),
        do: send_resp(conn, 304, ""),
        else: conn |> put_resp_content_type("application/json") |> send_resp(200, encoded)
    else
      {:error, {:bad_param, key}} -> bad_param(conn, key)
    end
  end
end
