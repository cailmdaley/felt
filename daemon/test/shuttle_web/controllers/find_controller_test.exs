defmodule ShuttleWeb.FindControllerTest do
  @moduledoc """
  `GET /api/v1/find` — unified fiber + transcript search (`shuttle find`),
  part of the Core stable API contract.
  """

  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Shuttle.Test.ApiContract
  import Phoenix.ConnTest

  @endpoint ShuttleWeb.Endpoint

  defmodule MockRunner do
    @behaviour Shuttle.Runner

    @find_doc %{
      "query" => "covariance",
      "fibers" => [
        %{
          "id" => "science/sky/cov",
          "uid" => "01COV",
          "name" => "Jackknife covariance",
          "status" => "closed",
          "outcome" => "Diagonal matches mocks to 3%.",
          "match_line" => "The jackknife covariance agrees below ell=300.",
          "modified_at" => "2026-12-20T10:00:00Z",
          "path" => "/tmp/store-a/.felt/science/sky/cov/cov.md",
          "tags" => ["finding"],
          "shuttle" => %{
            "host" => "box-b",
            "resolved" => %{"agent" => %{"id" => "huge-blob-that-should-be-dropped"}}
          }
        },
        %{
          "id" => "notes/plain",
          "uid" => "01PLAIN",
          "name" => "Plain note",
          "outcome" => "No shuttle block here.",
          "path" => "/tmp/store-a/.felt/notes/plain/plain.md"
        }
      ],
      "transcripts" => [
        %{
          "host" => "box-b",
          "session" => "11111111-2222-3333-4444-555555555555",
          "address" => "11111111@box-b:42",
          "harness" => "claude",
          "timestamp" => "2026-12-21T14:00:00Z",
          "title" => "Check covariance",
          "project" => "/work/sky",
          "line" => 42,
          "matches" => 3,
          "snippet" => "the «covariance» matrix converged",
          "fibers" => [%{"id" => "science/sky/cov", "name" => "Jackknife covariance"}]
        }
      ],
      "scope" => %{
        "backend" => "central",
        "kind" => "fleet",
        "local_host" => "hub",
        "hosts" => [%{"host" => "box-b", "sessions" => 12, "messages" => 300}]
      },
      "errors" => []
    }

    @transcripts_only_doc %{
      "query" => "covariance",
      "hits" => @find_doc["transcripts"],
      "scope" => @find_doc["scope"],
      "errors" => []
    }

    @extra_store_doc %{
      "query" => "covariance",
      "fibers" => [
        # Duplicate path from first store should be deduped
        %{
          "id" => "science/sky/cov",
          "uid" => "01COV",
          "name" => "Duplicate",
          "path" => "/tmp/store-a/.felt/science/sky/cov/cov.md"
        },
        %{
          "id" => "extra/only",
          "uid" => "01EXT",
          "name" => "From second store",
          "store_name" => "peer",
          "path" => "/tmp/store-b/.felt/extra/only/only.md"
        }
      ],
      "transcripts" => [],
      "errors" => []
    }

    @impl true
    def cmd("shuttle", ["scan-substores" | _], _opts), do: {"", 0}

    def cmd("shuttle", args, _opts) do
      if pid = Shuttle.Env.app(:find_test_pid), do: send(pid, {:argv, args})
      query = List.last(args)

      cond do
        query == "boom" -> {"find exploded", 2}
        query == "garbage" -> {"not json", 0}
        query == "slow" -> {"", :timeout}
        "--transcripts" in args -> {Jason.encode!(@transcripts_only_doc), 0}
        "-C" in args and "/tmp/store-b" in args -> {Jason.encode!(@extra_store_doc), 0}
        true -> {Jason.encode!(@find_doc), 0}
      end
    end
  end

  setup do
    Shuttle.Test.Env.own_scope!()
    Shuttle.Test.Env.put_app_env(:felt_runner, MockRunner)
    Shuttle.Test.Env.put_app_env(:find_test_pid, self())
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", "/tmp/store-a")
    :ok
  end

  test "returns compact fiber and transcript hits matching the Core contract" do
    conn = get(api_conn(), "/api/v1/find", %{"q" => "covariance", "since" => "30d", "limit" => "10"})
    assert conn.status == 200
    body = assert_contract(conn, "/find")

    assert body["query"] == "covariance"
    assert body["fibers_total"] == 2
    assert [cov, plain] = body["fibers"]

    assert cov["id"] == "science/sky/cov"
    assert cov["origin"] == "box-b"
    assert cov["match_line"] == "The jackknife covariance agrees below ell=300."
    assert cov["tags"] == ["finding"]
    refute Map.has_key?(cov, "shuttle")

    assert plain["id"] == "notes/plain"
    assert plain["origin"] == body["host"]
    refute Map.has_key?(plain, "match_line")

    assert [tr] = body["transcripts"]
    assert tr["host"] == "box-b"
    assert tr["address"] == "11111111@box-b:42"
    assert tr["snippet"] == "the «covariance» matrix converged"
    assert tr["fibers"] == [%{"id" => "science/sky/cov", "name" => "Jackknife covariance"}]
    assert body["scope"]["backend"] == "central"

    assert_received {:argv, argv}

    assert argv == [
             "-C",
             "/tmp/store-a",
             "find",
             "--json",
             "--no-index",
             "--include-self",
             "--no-posts",
             "--since=30d",
             "--limit",
             "10",
             "--",
             "covariance"
           ]

    assert is_list(body["posts"])
    assert is_integer(body["posts_total"])
  end

  test "searches extra top-level stores and deduplicates by path" do
    Shuttle.Test.Env.put_env("SHUTTLE_STORES", "/tmp/store-a,/tmp/store-b")

    conn = get(api_conn(), "/api/v1/find", %{"q" => "covariance", "scope" => "fibers", "tag" => "finding"})
    assert conn.status == 200
    body = assert_contract(conn, "/find")

    assert body["fibers_total"] == 3
    assert Enum.map(body["fibers"], & &1["id"]) == ["science/sky/cov", "notes/plain", "peer:extra/only"]
    assert body["transcripts"] == []

    assert_received {:argv, argv1}
    assert_received {:argv, argv2}
    assert ["--fibers", "--tag", "finding"] == Enum.slice(argv1, 4, 3)
    assert Enum.take(argv2, 5) == ["-C", "/tmp/store-b", "find", "--fibers", "--json"]
  end

  test "scope=transcripts searches sessions alone and validates conflicting filters" do
    conn = get(api_conn(), "/api/v1/find", %{"q" => "covariance", "scope" => "transcripts", "host" => "box-b"})
    assert conn.status == 200
    body = assert_contract(conn, "/find")

    assert body["fibers"] == []
    assert body["fibers_total"] == 0
    assert length(body["transcripts"]) == 1

    bad1 = get(api_conn(), "/api/v1/find", %{"q" => "x", "scope" => "transcripts", "tag" => "decision"})
    assert bad1.status == 400
    assert_contract(bad1, "/find")

    bad2 = get(api_conn(), "/api/v1/find", %{"q" => "x", "scope" => "fibers", "since" => "7d"})
    assert bad2.status == 400
    assert_contract(bad2, "/find")
  end

  test "repeatable bare host and tag query params preserve all values" do
    conn = get(api_conn(), "/api/v1/find?q=covariance&host=box-a&host=box-b&tag=finding&tag=sky")
    assert conn.status == 200
    assert_contract(conn, "/find")
    assert_received {:argv, argv}
    assert "--host=box-a" in argv
    assert "--host=box-b" in argv
    assert Enum.count(argv, &(&1 == "--tag")) == 2
    assert "finding" in argv
    assert "sky" in argv
  end

  test "validates required query, enum parameters, and maps CLI failures" do
    for params <- [
          %{"q" => "   "},
          %{"q" => "x", "scope" => "notes"},
          %{"q" => "x", "harness" => "gpt"},
          %{"q" => "x", "status" => "unknown"},
          %{"q" => "x", "no_body" => "maybe"}
        ] do
      conn = get(api_conn(), "/api/v1/find", params)
      assert conn.status == 400
      assert_contract(conn, "/find")
    end

    refute_received {:argv, _}

    conn_err = get(api_conn(), "/api/v1/find", %{"q" => "boom"})
    assert conn_err.status == 502
    assert_contract(conn_err, "/find")

    conn_bad = get(api_conn(), "/api/v1/find", %{"q" => "garbage"})
    assert conn_bad.status == 502
    assert_contract(conn_bad, "/find")

    conn_slow = get(api_conn(), "/api/v1/find", %{"q" => "slow"})
    assert conn_slow.status == 504
    assert_contract(conn_slow, "/find")
  end

  test "scope=posts allows query-less listing by person or channel and rejects fiber/session-only filters" do
    conn = get(api_conn(), "/api/v1/find", %{"scope" => "posts", "person" => "calum", "since" => "7d"})
    assert conn.status == 200
    body = assert_contract(conn, "/find")
    assert body["query"] == ""
    assert body["fibers"] == []
    assert body["transcripts"] == []
    assert is_list(body["posts"])
    assert is_integer(body["posts_total"])
    refute_received {:argv, _}

    bad_no_filter = get(api_conn(), "/api/v1/find", %{"scope" => "posts"})
    assert bad_no_filter.status == 400
    assert_contract(bad_no_filter, "/find")

    bad_conflict = get(api_conn(), "/api/v1/find", %{"scope" => "posts", "person" => "calum", "tag" => "decision"})
    assert bad_conflict.status == 400
    assert_contract(bad_conflict, "/find")

    board_posts = get(api_conn(), "/api/v1/board/posts", %{"person" => "calum", "since" => "7d"})
    assert board_posts.status == 200
    assert is_list(Jason.decode!(board_posts.resp_body)["posts"])
  end

  test "trusted collaborator cannot read owner's board posts through /api/v1/find or /api/v1/board/posts" do
    dir = Path.join(System.tmp_dir!(), "find_trust_#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf(dir) end)
    people_file = Path.join(dir, "people.json")

    File.write!(
      people_file,
      Jason.encode!(%{
        "owner" => ["cail@example.com"],
        "trusted" => [%{"name" => "calum", "logins" => ["calum@example.com"]}]
      })
    )

    Shuttle.Test.Env.put_env("SHUTTLE_PEOPLE_FILE", people_file)

    for path <- ["/api/v1/find?scope=posts&person=calum", "/api/v1/board/posts?person=calum"] do
      conn =
        Phoenix.ConnTest.build_conn(:get, path)
        |> Plug.Conn.put_req_header("accept", "application/json")
        |> Plug.Conn.put_req_header("tailscale-user-login", "calum@example.com")
        |> Map.put(:remote_ip, {127, 0, 0, 1})
        |> ShuttleWeb.Endpoint.call(ShuttleWeb.Endpoint.init([]))

      assert conn.status == 403
      assert Jason.decode!(conn.resp_body)["error"] == "owner_only"
    end
  end
end
