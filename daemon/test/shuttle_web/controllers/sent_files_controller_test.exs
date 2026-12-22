defmodule ShuttleWeb.SentFilesControllerTest do
  @moduledoc """
  Wiring + reading for `GET /api/v1/sent-files` — the owner-routed sent-files
  trail the standalone board reads for each card.

  The reader (`Shuttle.SentFiles`) is exercised against a FIXTURE `events.jsonl`
  covering matching (tmux-ULID *and* sessionId), dedup-keeping-newest,
  newest-first sort, ULID extraction, and the skipping of non-SendUserFile /
  malformed lines. The controller's local branch reads that fixture via
  `$SHUTTLE_EVENTS_FILE`; the remote branch reuses the shared
  `Shuttle.OriginRouter.forward_get/4` with a stubbed transport, mirroring the
  /file forward tests.
  """
  use ExUnit.Case, async: true
  import Shuttle.Test.ForwardStub
  import Shuttle.Test.ApiConn
  alias Shuttle.Test.EventFiles
  alias Shuttle.Test.StubGetFileClient
  import Plug.Conn
  import Phoenix.ConnTest

  @endpoint ShuttleWeb.Endpoint

  defmodule EmptyTemporalClient do
    def get(_url, _timeout), do: {:ok, ~s({"files":[]})}
  end

  @match_ulid "01KTS261GJMMRDRHS2QDMEFV3K"
  @other_ulid "01KTCA2CY6X6P126ZMBK9686SH"
  @session_only_uid "0883ade1-08e0-4457-94c6-7ac12137eb0f"

  # A fixture events.jsonl line. Defaults mirror a real SendUserFile pre_tool_use
  # event; pass overrides to drop fields or change the tool/session.
  defp event(overrides) do
    base = %{
      "type" => "pre_tool_use",
      "sessionId" => "sess-#{System.unique_integer([:positive])}",
      "tmuxSession" => "morning-post-#{@match_ulid}-shuttle",
      "originName" => "dapmcw68",
      "tool" => "SendUserFile",
      "timestamp" => 1_000,
      "toolInput" => %{"files" => ["/tmp/a.html"]}
    }

    base |> Map.merge(overrides) |> Jason.encode!()
  end

  # Write a fixture stream and return its path; cleaned up on exit.
  defp write_fixture(lines) do
    path =
      Path.join(
        System.tmp_dir!(),
        "shuttle_sent_files_#{System.unique_integer([:positive])}.jsonl"
      )

    File.write!(path, Enum.join(lines, "\n") <> "\n")
    on_exit(fn -> File.rm(path) end)
    path
  end

  defp write_ledger(lines) do
    path =
      Path.join(
        System.tmp_dir!(),
        "shuttle_sent_files_ledger_#{System.unique_integer([:positive])}.jsonl"
      )

    File.write!(path, Enum.join(lines, "\n") <> "\n")
    on_exit(fn -> File.rm(path) end)
    path
  end

  test "explicit CLI deliveries share the legacy trail without tool or harness spoofing" do
    line =
      Jason.encode!(%{
        "type" => "file_sent",
        "sessionId" => @session_only_uid,
        "timestamp" => 2000,
        "files" => ["/tmp/report.html"],
        "cwd" => "/tmp"
      })

    path =
      write_fixture([
        line,
        event(%{
          "sessionId" => @session_only_uid,
          "tmuxSession" => "",
          "toolInput" => %{"files" => ["/tmp/legacy.html"]}
        })
      ])

    files = Shuttle.SentFiles.for_uid(@session_only_uid, stream: EventFiles.start_stream(path))
    assert Enum.map(files, & &1.fullPath) == ["/tmp/report.html", "/tmp/legacy.html"]

    assert Enum.map(
             Shuttle.SentFiles.all_since(1500, stream: EventFiles.start_stream(path)),
             & &1.uid
           ) == [
             @session_only_uid
           ]
  end

  test "explicit native session deliveries join the fiber UID through the session ledger" do
    fiber_uid = "01M2ZVXV9DZ8VJNPGGM83X3KB9"
    session = "native-session-1"

    events =
      write_fixture([
        Jason.encode!(%{
          "type" => "file_sent",
          "sessionId" => session,
          "tmuxSession" => "",
          "timestamp" => 3000,
          "files" => ["/tmp/native-report.html"],
          "cwd" => "/tmp"
        })
      ])

    ledger =
      write_ledger([
        Jason.encode!(%{
          "fiber" => "ai-futures/felt/sessions/worker-wake",
          "uid" => fiber_uid,
          "session" => session,
          "kind" => "claim",
          "at" => 2999
        })
      ])

    opts = [stream: EventFiles.start_stream(events), session_ledger_file: ledger]

    assert [%{fullPath: "/tmp/native-report.html", sessionId: ^session}] =
             Shuttle.SentFiles.for_uid(fiber_uid, opts)

    assert [%{uid: ^fiber_uid, sessionId: ^session}] = Shuttle.SentFiles.all_since(0, opts)
    assert [%{fullPath: "/tmp/native-report.html"}] = Shuttle.SentFiles.for_uid(session, opts)
  end

  describe "Shuttle.SentFiles.for_uid/2 (the reader)" do
    test "matches by tmux-embedded ULID and flattens toolInput.files" do
      path =
        write_fixture([
          event(%{
            "tmuxSession" => "morning-post-#{@match_ulid}-shuttle",
            "timestamp" => 10,
            "toolInput" => %{"files" => ["/tmp/one.html", "/tmp/two.png"]}
          })
        ])

      files = Shuttle.SentFiles.for_uid(@match_ulid, stream: EventFiles.start_stream(path))

      assert Enum.map(files, & &1.fullPath) |> Enum.sort() == ["/tmp/one.html", "/tmp/two.png"]
      assert Enum.find(files, &(&1.fullPath == "/tmp/two.png")).basename == "two.png"
    end

    test "resolves a relative file path against the event's cwd to absolute" do
      # SendUserFile often records a path relative to the worker's cwd; /file
      # serves only absolute paths (a relative one 400s → broken-image icon on
      # the card). The reader absolutizes against the event's cwd. (Real case:
      # spt-talk-push sent `results/scratch/footprints/frames/frame3_act.png`.)
      # An already-absolute path in the same event passes through verbatim.
      path =
        write_fixture([
          event(%{
            "cwd" => "/leonardo_work/cmbx",
            "toolInput" => %{"files" => ["results/scratch/frame3_act.png", "/abs/already.png"]}
          })
        ])

      files = Shuttle.SentFiles.for_uid(@match_ulid, stream: EventFiles.start_stream(path))

      assert Enum.map(files, & &1.fullPath) |> Enum.sort() ==
               ["/abs/already.png", "/leonardo_work/cmbx/results/scratch/frame3_act.png"]

      assert Enum.find(files, &(&1.fullPath =~ "frame3_act")).basename == "frame3_act.png"
    end

    test "leaves a relative path as-is when the event carries no cwd" do
      # The default fixture event has no `cwd`; nothing to resolve against, so
      # the path is preserved (pre-cwd-capture behavior, not a crash).
      path = write_fixture([event(%{"toolInput" => %{"files" => ["rel/no-cwd.png"]}})])

      files = Shuttle.SentFiles.for_uid(@match_ulid, stream: EventFiles.start_stream(path))
      assert Enum.map(files, & &1.fullPath) == ["rel/no-cwd.png"]
    end

    test "matches by sessionId when the tmux name has no embedded ULID" do
      path =
        write_fixture([
          event(%{
            "tmuxSession" => "",
            "sessionId" => @session_only_uid,
            "toolInput" => %{"files" => ["/tmp/capture.html"]}
          })
        ])

      files = Shuttle.SentFiles.for_uid(@session_only_uid, stream: EventFiles.start_stream(path))
      assert Enum.map(files, & &1.fullPath) == ["/tmp/capture.html"]
    end

    test "skips non-SendUserFile, non-matching, and malformed lines" do
      path =
        write_fixture([
          event(%{"tool" => "Bash", "toolInput" => %{"command" => "ls"}}),
          event(%{"tmuxSession" => "x-#{@other_ulid}-shuttle"}),
          "{ this is not valid json",
          "",
          event(%{"timestamp" => 5, "toolInput" => %{"files" => ["/tmp/keep.html"]}})
        ])

      files = Shuttle.SentFiles.for_uid(@match_ulid, stream: EventFiles.start_stream(path))
      assert Enum.map(files, & &1.fullPath) == ["/tmp/keep.html"]
    end

    test "dedupes by fullPath keeping the newest send, sorted newest-first" do
      path =
        write_fixture([
          event(%{"timestamp" => 100, "toolInput" => %{"files" => ["/tmp/dup.html"]}}),
          event(%{"timestamp" => 50, "toolInput" => %{"files" => ["/tmp/old.html"]}}),
          event(%{"timestamp" => 300, "toolInput" => %{"files" => ["/tmp/dup.html"]}}),
          event(%{"timestamp" => 200, "toolInput" => %{"files" => ["/tmp/new.html"]}})
        ])

      files = Shuttle.SentFiles.for_uid(@match_ulid, stream: EventFiles.start_stream(path))

      # one /tmp/dup.html survivor, carrying the newest (300) timestamp
      assert Enum.count(files, &(&1.fullPath == "/tmp/dup.html")) == 1
      assert Enum.find(files, &(&1.fullPath == "/tmp/dup.html")).timestamp == 300

      # newest-first across distinct paths: dup(300) > new(200) > old(50)
      assert Enum.map(files, & &1.fullPath) == ["/tmp/dup.html", "/tmp/new.html", "/tmp/old.html"]
    end

    test "respects the cap" do
      lines =
        for i <- 1..10 do
          event(%{"timestamp" => i, "toolInput" => %{"files" => ["/tmp/f#{i}.html"]}})
        end

      path = write_fixture(lines)

      files =
        Shuttle.SentFiles.for_uid(@match_ulid, stream: EventFiles.start_stream(path), cap: 3)

      assert length(files) == 3
      # newest three: f10, f9, f8
      assert Enum.map(files, & &1.fullPath) == ["/tmp/f10.html", "/tmp/f9.html", "/tmp/f8.html"]
    end

    test "a missing events file yields an empty trail (no crash)" do
      assert Shuttle.SentFiles.for_uid(@match_ulid,
               stream: EventFiles.start_stream("/no/such/events.jsonl")
             ) == []
    end
  end

  describe "Shuttle.SentFiles.all_since/2 (the global reader)" do
    test "since_ms filters, oldest first, across every fiber" do
      path =
        write_fixture([
          event(%{"timestamp" => 300, "toolInput" => %{"files" => ["/tmp/c.html"]}}),
          event(%{"timestamp" => 100, "toolInput" => %{"files" => ["/tmp/a.html"]}}),
          event(%{
            "tmuxSession" => "x-#{@other_ulid}-shuttle",
            "timestamp" => 200,
            "toolInput" => %{"files" => ["/tmp/b.html"]}
          })
        ])

      files = Shuttle.SentFiles.all_since(150, stream: EventFiles.start_stream(path))
      assert Enum.map(files, & &1.fullPath) == ["/tmp/b.html", "/tmp/c.html"]
      assert Enum.map(files, & &1.timestamp) == [200, 300]
    end

    test "no dedup and no cap: raw entries, every fiber's uid carried" do
      path =
        write_fixture([
          event(%{
            "tmuxSession" => "morning-post-#{@match_ulid}-shuttle",
            "timestamp" => 10,
            "toolInput" => %{"files" => ["/tmp/dup.html"]}
          }),
          event(%{
            "tmuxSession" => "morning-post-#{@match_ulid}-shuttle",
            "timestamp" => 20,
            "toolInput" => %{"files" => ["/tmp/dup.html"]}
          }),
          event(%{
            "tmuxSession" => "x-#{@other_ulid}-shuttle",
            "timestamp" => 30,
            "toolInput" => %{"files" => ["/tmp/other.html"]}
          })
        ])

      files = Shuttle.SentFiles.all_since(0, stream: EventFiles.start_stream(path))

      # both dup.html sends survive — no server-side dedup opinion
      assert Enum.count(files, &(&1.fullPath == "/tmp/dup.html")) == 2
      assert Enum.map(files, & &1.uid) == [@match_ulid, @match_ulid, @other_ulid]
    end

    test "matches sessionId-only fibers, carrying that as uid" do
      path =
        write_fixture([
          event(%{
            "tmuxSession" => "",
            "sessionId" => @session_only_uid,
            "toolInput" => %{"files" => ["/tmp/capture.html"]}
          })
        ])

      [entry] = Shuttle.SentFiles.all_since(0, stream: EventFiles.start_stream(path))
      assert entry.uid == @session_only_uid
    end

    test "skips non-SendUserFile and malformed lines" do
      path =
        write_fixture([
          event(%{"tool" => "Bash", "toolInput" => %{"command" => "ls"}}),
          "{ this is not valid json",
          "",
          event(%{"timestamp" => 5, "toolInput" => %{"files" => ["/tmp/keep.html"]}})
        ])

      files = Shuttle.SentFiles.all_since(0, stream: EventFiles.start_stream(path))
      assert Enum.map(files, & &1.fullPath) == ["/tmp/keep.html"]
    end

    test "a missing events file yields an empty list (no crash)" do
      assert Shuttle.SentFiles.all_since(0,
               stream: EventFiles.start_stream("/no/such/events.jsonl")
             ) == []
    end
  end

  describe "local serve" do
    test "200 with the fiber's trail from the events stream" do
      path =
        write_fixture([
          event(%{"timestamp" => 10, "toolInput" => %{"files" => ["/tmp/local.html"]}}),
          event(%{"tmuxSession" => "x-#{@other_ulid}-shuttle"})
        ])

      with_events_file(path)

      conn = get(api_conn(), "/api/v1/sent-files?uid=#{@match_ulid}")

      assert conn.status == 200

      assert %{"files" => [%{"fullPath" => "/tmp/local.html", "basename" => "local.html"}]} =
               json_response(conn, 200)
    end

    test "session query preserves repeated paths for that conversation" do
      earlier = "earlier-session"
      current = "current-session"

      path =
        write_fixture([
          event(%{
            "sessionId" => earlier,
            "timestamp" => 10,
            "toolInput" => %{"files" => ["/tmp/reused.pdf"]}
          }),
          event(%{
            "sessionId" => current,
            "timestamp" => 20,
            "toolInput" => %{"files" => ["/tmp/reused.pdf"]}
          }),
          event(%{
            "sessionId" => earlier,
            "timestamp" => 30,
            "toolInput" => %{"files" => ["/tmp/reused.pdf"]}
          })
        ])

      with_events_file(path)

      conn = get(api_conn(), "/api/v1/sent-files?uid=#{@match_ulid}&session=#{earlier}")

      assert %{"files" => files} = json_response(conn, 200)

      assert Enum.map(files, &{&1["fullPath"], &1["timestamp"], &1["sessionId"]}) == [
               {"/tmp/reused.pdf", 30, earlier},
               {"/tmp/reused.pdf", 10, earlier}
             ]
    end

    test "carries an ETag and 304s an unchanged trail" do
      path = write_fixture([event(%{"toolInput" => %{"files" => ["/tmp/local.html"]}})])
      with_events_file(path)

      first = get(api_conn(), "/api/v1/sent-files?uid=#{@match_ulid}")
      assert first.status == 200
      [etag] = get_resp_header(first, "etag")
      assert etag =~ ~r/^W\//

      # The board's live poll re-asks every 15s; an unchanged events file must
      # cost a 304, not a re-read of the whole trail.
      second =
        api_conn()
        |> put_req_header("if-none-match", etag)
        |> get("/api/v1/sent-files?uid=#{@match_ulid}")

      assert second.status == 304
      assert second.resp_body == ""

      # A different uid is a different validator, so it must not 304.
      other =
        api_conn()
        |> put_req_header("if-none-match", etag)
        |> get("/api/v1/sent-files?uid=#{@other_ulid}")

      assert other.status == 200
    end

    test "304s while other sessions work and are dispatched" do
      path = write_fixture([event(%{"toolInput" => %{"files" => ["/tmp/local.html"]}})])
      ledger = write_ledger([])
      with_events_file(path)
      with_session_ledger(ledger)

      paths = [
        "/api/v1/sent-files?uid=#{@match_ulid}",
        "/api/v1/sent-files/all",
        "/api/v1/sent-files/all/composite"
      ]

      etags = for path <- paths, do: {path, get_resp_header(get(api_conn(), path), "etag")}

      hook = %{"type" => "pre_tool_use", "sessionId" => "another", "timestamp" => 200}
      File.write!(path, Jason.encode!(hook) <> "\n", [:append])
      row = %{"uid" => @other_ulid, "session" => "another", "kind" => "dispatch", "at" => 200}
      File.write!(ledger, Jason.encode!(row) <> "\n", [:append])

      for {path, [etag]} <- etags do
        conn = api_conn() |> put_req_header("if-none-match", etag) |> get(path)
        assert conn.status == 304, "#{path} was sent again unchanged"
      end
    end

    test "invalidates an ETag when the session ledger adds a native claim" do
      session = "native-session-etag"

      path =
        write_fixture([
          Jason.encode!(%{
            "type" => "file_sent",
            "sessionId" => session,
            "tmuxSession" => "",
            "timestamp" => 100,
            "files" => ["/tmp/native.html"],
            "cwd" => "/tmp"
          })
        ])

      ledger = write_ledger([])
      with_events_file(path)
      with_session_ledger(ledger)

      first = get(api_conn(), "/api/v1/sent-files?uid=#{@match_ulid}")
      assert first.status == 200
      assert %{"files" => []} = json_response(first, 200)
      [etag] = get_resp_header(first, "etag")

      File.write!(
        ledger,
        Jason.encode!(%{
          "fiber" => "test/native-session",
          "uid" => @match_ulid,
          "session" => session,
          "kind" => "claim",
          "at" => 101
        }) <> "\n",
        [:append]
      )

      second =
        api_conn()
        |> put_req_header("if-none-match", etag)
        |> get("/api/v1/sent-files?uid=#{@match_ulid}")

      assert second.status == 200
      assert %{"files" => [%{"fullPath" => "/tmp/native.html"}]} = json_response(second, 200)

      # The global feed shares the same join and validator source.
      [global_etag] = get_resp_header(get(api_conn(), "/api/v1/sent-files/all"), "etag")

      claim = %{"uid" => @other_ulid, "session" => session, "kind" => "claim", "at" => 102}
      File.write!(ledger, Jason.encode!(claim) <> "\n", [:append])

      global_second =
        api_conn()
        |> put_req_header("if-none-match", global_etag)
        |> get("/api/v1/sent-files/all")

      assert global_second.status == 200

      assert %{"files" => [%{"uid" => @other_ulid, "fullPath" => "/tmp/native.html"}]} =
               json_response(global_second, 200)
    end

    test "200 with an empty list when the fiber has no sends" do
      path = write_fixture([event(%{})])
      with_events_file(path)

      conn = get(api_conn(), "/api/v1/sent-files?uid=#{@other_ulid}")
      assert %{"files" => []} = json_response(conn, 200)
    end

    test "400 when uid is missing" do
      conn = get(api_conn(), "/api/v1/sent-files")
      assert conn.status == 400
      assert %{"error" => "uid is required"} = json_response(conn, 400)
    end
  end

  describe "remote forward" do
    test "forwards a remote-owned fiber's trail to the owning daemon and relays JSON" do
      body = ~s({"files":[{"fullPath":"/abs/on/candide.html","basename":"candide.html"}]})
      stub_forward("candide", "http://localhost:4001", {:ok, 200, "application/json", body})

      conn =
        get(
          api_conn(),
          "/api/v1/sent-files?uid=#{@match_ulid}&session=native-session&origin=candide"
        )

      assert conn.status == 200
      assert json_response(conn, 200) == Jason.decode!(body)

      # origin stripped; the owner receives the fiber and exact session filter.
      forwarded = URI.parse(StubGetFileClient.last().url)
      assert forwarded.path == "/api/v1/sent-files"

      assert URI.decode_query(forwarded.query) == %{
               "uid" => @match_ulid,
               "session" => "native-session"
             }
    end

    test "relays conditional receipt requests and the owner's validator" do
      stub_forward(
        "candide",
        "http://localhost:4001",
        {:ok, 304, [{"etag", ~s(W/"receipt")}], "application/json", ""}
      )

      conn =
        api_conn()
        |> put_req_header("if-none-match", ~s(W/"receipt"))
        |> get("/api/v1/sent-files?uid=#{@match_ulid}&session=native-session&origin=candide")

      assert conn.status == 304
      assert get_resp_header(conn, "etag") == [~s(W/"receipt")]
      assert {"if-none-match", ~s(W/"receipt")} in StubGetFileClient.last().headers
    end

    test "relays the remote's status verbatim" do
      stub_forward(
        "candide",
        "http://localhost:4001",
        {:ok, 404, "application/json", ~s({"error":"x"})}
      )

      conn = get(api_conn(), "/api/v1/sent-files?uid=#{@match_ulid}&origin=candide")
      assert conn.status == 404
    end

    test "502 when the tunnel forward fails" do
      stub_forward("candide", "http://localhost:4001", {:error, :econnrefused})

      conn = get(api_conn(), "/api/v1/sent-files?uid=#{@match_ulid}&origin=candide")
      assert conn.status == 502
      assert %{"error" => _} = json_response(conn, 502)
    end
  end

  describe "global" do
    test "200 with the host stamp and every fiber's sends, filtered by since_ms" do
      path =
        write_fixture([
          event(%{"timestamp" => 100, "toolInput" => %{"files" => ["/tmp/old.html"]}}),
          event(%{
            "tmuxSession" => "x-#{@other_ulid}-shuttle",
            "timestamp" => 200,
            "toolInput" => %{"files" => ["/tmp/new.html"]}
          })
        ])

      with_events_file(path)

      conn = get(api_conn(), "/api/v1/sent-files/all?since_ms=150")

      assert conn.status == 200
      body = json_response(conn, 200)
      assert body["host"] == Shuttle.Poller.own_host_id()

      assert [
               %{
                 "fullPath" => "/tmp/new.html",
                 "basename" => "new.html",
                 "timestamp" => 200,
                 "uid" => @other_ulid
               }
             ] = body["files"]
    end

    test "200 with an empty list when this host has no events file yet" do
      with_events_file("/no/such/events.jsonl")
      conn = get(api_conn(), "/api/v1/sent-files/all")
      assert %{"files" => []} = json_response(conn, 200)
    end

    test "400 when since_ms is present but not an integer" do
      conn = get(api_conn(), "/api/v1/sent-files/all?since_ms=abc")
      assert conn.status == 400
      assert %{"error" => error} = json_response(conn, 400)
      assert error =~ "ms"
    end
  end

  describe "global composite" do
    test "stamps local entries with this host and reports the local origin" do
      path =
        write_fixture([
          event(%{"timestamp" => 100, "toolInput" => %{"files" => ["/tmp/local.html"]}})
        ])

      with_events_file(path)

      body = json_response(get(api_conn(), "/api/v1/sent-files/all/composite"), 200)
      own = Shuttle.Poller.own_host_id()

      assert body["host"] == own
      assert [%{"fullPath" => "/tmp/local.html", "host" => ^own}] = body["files"]

      assert body["origins"][own] == %{
               "kind" => "local",
               "stale" => false,
               "last_polled_at" => nil,
               "last_error" => nil
             }
    end

    test "since_ms bounds apply to the merged stream" do
      path =
        write_fixture([
          event(%{"timestamp" => 100, "toolInput" => %{"files" => ["/tmp/before.html"]}}),
          event(%{
            "tmuxSession" => "x-#{@other_ulid}-shuttle",
            "timestamp" => 250,
            "toolInput" => %{"files" => ["/tmp/inside.html"]}
          })
        ])

      with_events_file(path)

      body = json_response(get(api_conn(), "/api/v1/sent-files/all/composite?since_ms=200"), 200)
      assert Enum.map(body["files"], & &1["fullPath"]) == ["/tmp/inside.html"]
    end
  end

  # Give the controller's local branch a stream over a fixture, and the test its
  # own (absent) session ledger: the suite-wide one is appended to by concurrent
  # tests, and its change token is part of the ETag. Scoped to the test.
  defp with_events_file(path) do
    EventFiles.scope!(path)
    Shuttle.Test.Env.put_env("SHUTTLE_SESSIONS_FILE", path <> ".sessions")
  end

  defp with_session_ledger(path) do
    Shuttle.Test.Env.put_env("SHUTTLE_SESSIONS_FILE", path)
  end
end
