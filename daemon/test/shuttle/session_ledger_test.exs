defmodule Shuttle.SessionLedgerTest do
  @moduledoc """
  The session ledger's own behavior: what gets written, what gets refused, and
  what comes back out.

  The three writer *sites* (dispatch, claim, resume) are asserted through the
  real code paths in `Shuttle.DispatchIntegrationTest` and the Poller suites;
  this file pins the record shape and the read path.
  """
  use ExUnit.Case, async: true

  alias Shuttle.SessionLedger

  setup do
    path =
      Path.join(System.tmp_dir!(), "shuttle_ledger_#{System.unique_integer([:positive])}.jsonl")

    on_exit(fn ->
      File.rm(path)
      File.rm(path <> ".1")
    end)

    {:ok, path: path}
  end

  defp lines(path), do: path |> File.read!() |> String.split("\n", trim: true)
  defp decoded(path), do: Enum.map(lines(path), &Jason.decode!/1)

  test "terminal lookup matches durable identities newest-first across rotation", %{path: path} do
    uid = "01KVBR5K0FZHZQK18845TZ01Q2"

    SessionLedger.record(
      path: path,
      fiber: "work/old",
      session: "old",
      uid: uid,
      tmux: "old-name",
      kind: :dispatch
    )

    File.rename!(path, path <> ".1")

    SessionLedger.record(
      path: path,
      fiber: "work/new",
      session: "transcript",
      thread_id: "thread",
      uid: uid,
      tmux: "capture-name",
      kind: :claim
    )

    File.write!(path, "invalid unrelated line\n{}\n", [:append])

    assert %{"fiber" => "work/new"} =
             SessionLedger.latest_for_terminal("renamed-#{uid}-shuttle", path: path)

    assert %{"fiber" => "work/new"} =
             SessionLedger.latest_for_terminal("capture-name", path: path)

    assert %{"fiber" => "work/new"} =
             SessionLedger.latest_for_terminal("resume-transcript", path: path)

    assert %{"fiber" => "work/old"} = SessionLedger.latest_for_terminal("old-name", path: path)
    assert nil == SessionLedger.latest_for_terminal("unrelated", path: path)
  end

  describe "record/1" do
    test "snapshots the office and resolved execution recipe on the new row", %{path: path} do
      SessionLedger.record(
        path: path,
        fiber: "work/paper/edits",
        session: "0883ade1-08e0-4457-94c6-7ac12137eb0f",
        kind: :dispatch,
        agent: "codex-luna",
        model: "gpt-6-luna",
        role: "vizier"
      )

      assert [record] = decoded(path)
      assert record["agent"] == "codex-luna"
      assert record["model"] == "gpt-6-luna"
      assert record["role"] == "vizier"
      refute Map.has_key?(record, "collaboration")
      refute Map.has_key?(record, "collaborator")
    end

    test "omits absent office metadata and never writes collaboration", %{path: path} do
      SessionLedger.record(
        path: path,
        fiber: "work/paper/edits",
        session: "0883ade1-08e0-4457-94c6-7ac12137eb0f",
        kind: :dispatch,
        collaboration: %{"vizier" => ["fable"]},
        collaborator: "fable"
      )

      assert [record] = decoded(path)
      refute Map.has_key?(record, "role")
      refute Map.has_key?(record, "collaboration")
      refute Map.has_key?(record, "collaborator")
    end

    test "reads historical UID collaboration snapshots unchanged", %{path: path} do
      historical = %{
        "role" => %{"uid" => "01KTS261GJMMRDRHS2QDMEFV3M", "origin" => "host-b"},
        "collaborator" => %{"uid" => "01KTS261GJMMRDRHS2QDMEFV3K", "origin" => "host-a"}
      }

      File.write!(
        path,
        Jason.encode!(%{
          "fiber" => "old/fiber",
          "session" => "old-session",
          "at" => 100,
          "kind" => "dispatch",
          "collaboration" => historical
        }) <> "\n"
      )

      assert [%{"collaboration" => ^historical}] = SessionLedger.read_since(0, path: path)
    end

    test "keeps legacy rows without collaboration or execution fields readable", %{path: path} do
      File.write!(
        path,
        Jason.encode!(%{
          "fiber" => "old/fiber",
          "session" => "old-session",
          "at" => 100,
          "kind" => "dispatch"
        }) <> "\n"
      )

      assert [%{"fiber" => "old/fiber"} = record] = SessionLedger.read_since(0, path: path)
      refute Map.has_key?(record, "agent")
      refute Map.has_key?(record, "model")
      refute Map.has_key?(record, "collaboration")
    end

    test "writes one line carrying the whole pairing", %{path: path} do
      SessionLedger.record(
        path: path,
        fiber: "work/paper/edits",
        session: "0883ade1-08e0-4457-94c6-7ac12137eb0f",
        tmux: "edits-01KTS261GJMMRDRHS2QDMEFV3K-shuttle",
        harness: "claude-code",
        host: "dapmcw68",
        at: 1_786_203_000_000,
        kind: :dispatch
      )

      assert [record] = decoded(path)

      assert record == %{
               "fiber" => "work/paper/edits",
               "uid" => "01KTS261GJMMRDRHS2QDMEFV3K",
               "session" => "0883ade1-08e0-4457-94c6-7ac12137eb0f",
               "harness" => "claude-code",
               "host" => "dapmcw68",
               "tmux" => "edits-01KTS261GJMMRDRHS2QDMEFV3K-shuttle",
               "at" => 1_786_203_000_000,
               "kind" => "dispatch"
             }
    end

    test "Codex session UUID is the terminal identity", %{path: path} do
      SessionLedger.record(
        path: path,
        fiber: "work/worker",
        uid: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        session: "codex-session-42",
        thread_id: "ignored-old-alias",
        harness: "codex",
        kind: :claim
      )

      assert [record] = decoded(path)
      assert record["session"] == "codex-session-42"
      assert record["harness"] == "codex"
      refute Map.has_key?(record, "thread_id")
    end

    test "derives the fiber uid from the tmux session name", %{path: path} do
      SessionLedger.record(
        path: path,
        fiber: "f",
        session: "s",
        tmux: "morning-post-01KTCA2CY6X6P126ZMBK9686SH-shuttle",
        kind: :dispatch
      )

      assert [%{"uid" => "01KTCA2CY6X6P126ZMBK9686SH"}] = decoded(path)
    end

    test "prefers an explicitly supplied uid over the tmux-derived one", %{path: path} do
      SessionLedger.record(
        path: path,
        fiber: "f",
        session: "s",
        uid: "01EXPLICITUID00000000000000",
        tmux: "leaf-01KTCA2CY6X6P126ZMBK9686SH-shuttle",
        kind: :claim
      )

      assert [%{"uid" => "01EXPLICITUID00000000000000"}] = decoded(path)
    end

    test "nils the uid when the tmux name carries no ULID", %{path: path} do
      SessionLedger.record(
        path: path,
        fiber: "f",
        session: "s",
        tmux: "leaf-shuttle",
        kind: :claim
      )

      assert [%{"uid" => nil, "tmux" => "leaf-shuttle"}] = decoded(path)
    end

    test "stamps `at` and `host` when not supplied", %{path: path} do
      before = System.system_time(:millisecond)
      SessionLedger.record(path: path, fiber: "f", session: "s", kind: :dispatch)

      assert [%{"at" => at, "host" => host}] = decoded(path)
      assert at >= before and at <= System.system_time(:millisecond)
      # config/test.exs pins SHUTTLE_HOST for the suite.
      assert host == Shuttle.Poller.own_host_id()
    end

    test "accepts each of the three kinds, as atom or string", %{path: path} do
      for kind <- [:dispatch, :claim, :resume, "dispatch", "claim", "resume"] do
        SessionLedger.record(path: path, fiber: "f", session: "s", kind: kind)
      end

      assert Enum.map(decoded(path), & &1["kind"]) ==
               ~w(dispatch claim resume dispatch claim resume)
    end

    test "refuses a record with no session uuid — an unpaired line is the thing this file rules out",
         %{path: path} do
      SessionLedger.record(path: path, fiber: "f", session: nil, kind: :dispatch)
      SessionLedger.record(path: path, fiber: "f", session: "", kind: :dispatch)

      refute File.exists?(path)
    end

    test "refuses a record with no fiber or an unknown kind", %{path: path} do
      SessionLedger.record(path: path, fiber: nil, session: "s", kind: :dispatch)
      SessionLedger.record(path: path, fiber: "", session: "s", kind: :dispatch)
      SessionLedger.record(path: path, fiber: "f", session: "s", kind: :invented)
      SessionLedger.record(path: path, fiber: "f", session: "s", kind: nil)

      refute File.exists?(path)
    end

    test "appends rather than truncating", %{path: path} do
      for i <- 1..3,
          do: SessionLedger.record(path: path, fiber: "f#{i}", session: "s#{i}", kind: :dispatch)

      assert length(lines(path)) == 3
      assert Enum.map(decoded(path), & &1["fiber"]) == ["f1", "f2", "f3"]
    end

    test "an unwritable path is swallowed, not raised — a ledger append cannot fail a dispatch" do
      assert SessionLedger.record(
               path: "/proc/nonexistent/sessions.jsonl",
               fiber: "f",
               session: "s",
               kind: :dispatch
             ) == :ok
    end
  end

  describe "read_since/2" do
    test "returns everything at or after the bound, oldest first", %{path: path} do
      for {fiber, at} <- [{"old", 100}, {"edge", 200}, {"new", 300}] do
        SessionLedger.record(
          path: path,
          fiber: fiber,
          session: "s-#{fiber}",
          at: at,
          kind: :dispatch
        )
      end

      assert Enum.map(SessionLedger.read_since(200, path: path), & &1["fiber"]) == ["edge", "new"]

      assert Enum.map(SessionLedger.read_since(0, path: path), & &1["fiber"]) == [
               "old",
               "edge",
               "new"
             ]

      assert SessionLedger.read_since(301, path: path) == []
    end

    test "reads the rotated sibling too, and orders across both files", %{path: path} do
      File.write!(
        path <> ".1",
        Enum.join(
          [
            Jason.encode!(%{
              "fiber" => "rotated",
              "session" => "s1",
              "at" => 100,
              "kind" => "dispatch"
            }),
            Jason.encode!(%{
              "fiber" => "rotated-late",
              "session" => "s2",
              "at" => 250,
              "kind" => "claim"
            })
          ],
          "\n"
        ) <> "\n"
      )

      SessionLedger.record(path: path, fiber: "live", session: "s3", at: 200, kind: :dispatch)

      assert Enum.map(SessionLedger.read_since(150, path: path), & &1["fiber"]) ==
               ["live", "rotated-late"]
    end

    test "skips malformed lines, blank lines, and records with no usable `at`", %{path: path} do
      File.write!(
        path,
        Enum.join(
          [
            "{ not json at all",
            "",
            "   ",
            Jason.encode!(%{"fiber" => "no-at", "session" => "s"}),
            Jason.encode!(%{"fiber" => "string-at", "session" => "s", "at" => "100"}),
            Jason.encode!(%{
              "fiber" => "good",
              "session" => "s",
              "at" => 100,
              "kind" => "dispatch"
            })
          ],
          "\n"
        ) <> "\n"
      )

      assert Enum.map(SessionLedger.read_since(0, path: path), & &1["fiber"]) == ["good"]
    end

    test "an absent ledger reads as empty", %{path: path} do
      assert SessionLedger.read_since(0, path: path) == []
    end
  end

  describe "latest_for_uid/2" do
    test "returns the newest session-bearing line for the fiber's uid", %{path: path} do
      uid = "01KTS261GJMMRDRHS2QDMEFV3K"

      for {session, at} <- [
            {"aaaaaaaa-0000-0000-0000-000000000001", 1_000},
            {"bbbbbbbb-0000-0000-0000-000000000002", 2_000}
          ] do
        SessionLedger.record(
          path: path,
          fiber: "work/paper/edits",
          uid: uid,
          session: session,
          harness: "claude-code",
          host: "dapmcw68",
          at: at,
          kind: :dispatch
        )
      end

      # A different fiber's newer line must not shadow ours.
      SessionLedger.record(
        path: path,
        fiber: "other/fiber",
        uid: "01KTS261GJMMRDRHS2QDMEFVXX",
        session: "cccccccc-0000-0000-0000-000000000003",
        harness: "codex",
        host: "dapmcw68",
        at: 3_000,
        kind: :dispatch
      )

      assert %{"session" => "bbbbbbbb-0000-0000-0000-000000000002", "harness" => "claude-code"} =
               SessionLedger.latest_for_uid(uid, path: path)
    end

    test "finds a match in the rotated sibling when the live file has none", %{path: path} do
      uid = "01KTS261GJMMRDRHS2QDMEFV3K"

      rotated_line =
        Jason.encode!(%{
          "fiber" => "work/paper/edits",
          "uid" => uid,
          "session" => "dddddddd-0000-0000-0000-000000000004",
          "harness" => "codex",
          "at" => 500,
          "kind" => "dispatch"
        })

      File.write!(path <> ".1", rotated_line <> "\n")
      File.write!(path, "")

      assert %{"session" => "dddddddd-0000-0000-0000-000000000004"} =
               SessionLedger.latest_for_uid(uid, path: path)
    end

    test "nil for an unknown uid, a blank uid, or nil", %{path: path} do
      assert SessionLedger.latest_for_uid("01KTS261GJMMRDRHS2QDMEFVZZ", path: path) == nil
      assert SessionLedger.latest_for_uid("", path: path) == nil
      assert SessionLedger.latest_for_uid(nil, path: path) == nil
    end
  end

  describe "latest_for_session/2" do
    test "returns the newest pairing for a session, including its harness and host", %{path: path} do
      for {at, host} <- [{1_000, "dapmcw68"}, {2_000, "candide"}] do
        SessionLedger.record(
          path: path,
          fiber: "work/paper/edits",
          session: "0883ade1-08e0-4457-94c6-7ac12137eb0f",
          harness: "codex",
          host: host,
          at: at,
          kind: :dispatch
        )
      end

      assert %{"host" => "candide", "harness" => "codex"} =
               SessionLedger.latest_for_session(
                 "0883ade1-08e0-4457-94c6-7ac12137eb0f",
                 path: path
               )
    end

    test "returns nil for an unknown or blank session", %{path: path} do
      assert SessionLedger.latest_for_session("0883ade1-08e0-4457-94c6-7ac12137eb0f", path: path) ==
               nil

      assert SessionLedger.latest_for_session("", path: path) == nil
      assert SessionLedger.latest_for_session(nil, path: path) == nil
    end
  end

  describe "host_for_session/2" do
    @session "a3edf873-cb1c-40ab-a891-f26f5333b320"

    test "names the host of the newest line for a session, nil otherwise", %{path: path} do
      at = 1_762_000_000_000

      SessionLedger.record(
        fiber: "work/a",
        session: @session,
        kind: "dispatch",
        host: "candide",
        at: at,
        path: path
      )

      SessionLedger.record(
        fiber: "work/a",
        session: @session,
        kind: "resume",
        host: "hub-mac",
        at: at + 1,
        path: path
      )

      assert SessionLedger.host_for_session(@session, path: path) == "hub-mac"

      assert SessionLedger.host_for_session("fef866ba-b397-4277-a01b-16fcecc2b256", path: path) ==
               nil

      assert SessionLedger.host_for_session(nil, path: path) == nil
    end
  end

  describe "pairings on one host" do
    defp paired(fields) do
      record = Map.merge(%{"session" => "a", "host" => "here", "at" => 1}, fields)
      Jason.encode!(record) <> "\n"
    end

    # Catches: a shared ledger answering with the other host's pairing, and a
    # record without a fiber hiding the pairing before it.
    test "the newest record on that host that names a fiber", %{path: path} do
      File.write!(path, [
        paired(%{"fiber" => "work/old", "uid" => "uid-old", "harness" => "codex"}),
        paired(%{"fiber" => "work/new", "uid" => "uid-new", "at" => 3}),
        paired(%{"fiber" => "work/late-line", "at" => 2}),
        paired(%{"fiber" => "work/elsewhere", "host" => "there", "at" => 4}),
        paired(%{"at" => 5}),
        paired(%{"session" => "b", "fiber" => "work/b", "harness" => "pi"})
      ])

      a = %{"fiber" => "work/new", "fiber_uid" => "uid-new", "at" => 3}
      b = %{"fiber" => "work/b", "harness" => "pi", "at" => 1}
      assert SessionLedger.pairings("here", ["a", "c"], path: path) == %{"a" => a}
      assert SessionLedger.pairings("here", :all, path: path) == %{"a" => a, "b" => b}

      File.write!(path, paired(%{"fiber" => "work/moved", "at" => 6}), [:append])

      assert SessionLedger.pairings("here", ["a"], path: path) ==
               %{"a" => %{"fiber" => "work/moved", "at" => 6}}
    end

    # Catches: a terminal name both hosts of a moved fiber used.
    test "the newest line a host wrote for a terminal, across a rotation", %{path: path} do
      File.write!(path <> ".1", paired(%{"tmux" => "leaf", "session" => "rotated"}))
      File.write!(path, paired(%{"tmux" => "leaf", "session" => "x", "host" => "there"}))
      latest = fn -> SessionLedger.latest_for_tmux("leaf", "here", path: path) end
      assert %{"session" => "rotated"} = latest.()

      File.write!(path, paired(%{"tmux" => "leaf", "session" => "live", "at" => 2}), [:append])
      assert %{"session" => "live"} = latest.()
      assert SessionLedger.latest_for_tmux("lea", "here", path: path) == nil
    end
  end

  describe "uids_for_sessions/2" do
    defp claim(session, uid, at),
      do: Jason.encode!(%{"session" => session, "uid" => uid, "at" => at}) <> "\n"

    test "a claim appended after a read is seen without rereading the ledger", %{path: path} do
      File.write!(path, claim("a", "first", 1) <> claim("b", "second", 1))
      sessions = ["a", "b", "c"]

      assert SessionLedger.uids_for_sessions(sessions, path: path) ==
               %{"a" => "first", "b" => "second"}

      # The same inode, with what was read no longer readable: only the tail is.
      size = File.stat!(path).size
      File.write!(path, String.duplicate(" ", size - 1) <> "\n" <> claim("a", "third", 2))

      assert SessionLedger.uids_for_sessions(sessions, path: path) ==
               %{"a" => "third", "b" => "second"}
    end

    test "a rotation keeps the rotated claims and drops the overwritten ones", %{path: path} do
      rotate = fn session ->
        File.rename!(path, path <> ".1")
        # Longer than what it replaces, so its size alone hides the rotation.
        File.write!(path, String.duplicate(claim(session, "uid-" <> session, 1), 5))
      end

      File.write!(path, claim("a", "uid-a", 1))
      uids = fn -> SessionLedger.uids_for_sessions(["a", "b", "c"], path: path) end
      assert uids.() == %{"a" => "uid-a"}
      rotate.("b")
      assert uids.() == %{"a" => "uid-a", "b" => "uid-b"}
      rotate.("c")
      assert uids.() == %{"b" => "uid-b", "c" => "uid-c"}
    end

    test "the newest record wins, whatever the file order", %{path: path} do
      File.write!(path, claim("a", "new", 5) <> claim("a", "old", 4) <> claim("a", nil, 6))
      assert SessionLedger.uids_for_sessions(["a"], path: path) == %{"a" => "new"}
    end
  end

  describe "harness_for_cli/1" do
    test "maps the registry's cli to the harness name, and refuses to guess" do
      assert SessionLedger.harness_for_cli("claude") == "claude-code"
      assert SessionLedger.harness_for_cli("codex") == "codex"
      assert SessionLedger.harness_for_cli("pi") == "pi"
      assert SessionLedger.harness_for_cli("something-else") == nil
      assert SessionLedger.harness_for_cli(nil) == nil
    end
  end

  describe "default_path/0" do
    test "honors SHUTTLE_SESSIONS_FILE, then SHUTTLE_DATA_DIR, then ~/.shuttle" do
      Shuttle.Test.Env.put_env("SHUTTLE_SESSIONS_FILE", "/explicit/sessions.jsonl")
      assert SessionLedger.default_path() == "/explicit/sessions.jsonl"

      Shuttle.Test.Env.delete_env("SHUTTLE_SESSIONS_FILE")
      Shuttle.Test.Env.put_env("SHUTTLE_DATA_DIR", "/data")
      assert SessionLedger.default_path() == "/data/sessions.jsonl"

      Shuttle.Test.Env.delete_env("SHUTTLE_DATA_DIR")
      assert SessionLedger.default_path() =~ ~r{/\.shuttle/sessions\.jsonl$}
    end
  end
end
