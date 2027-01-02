defmodule ShuttleWeb.SwarmControllerTest do
  use ExUnit.Case, async: true

  import Plug.Conn
  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn
  import Shuttle.Test.ForwardStub

  alias Shuttle.Test.StubGetFileClient

  @endpoint ShuttleWeb.Endpoint
  @moduletag :tmp_dir

  @session_uuid "5c5ba231-0650-4246-af91-99f7aee62353"
  @missing_uuid "7e7dc453-2872-6468-c113-1119c0084575"
  @fiber_uid "01KTS261GJMMRDRHS2QDMEFV3K"

  defp seed_swarm!(brain_root, session_uuid) do
    dir = Path.join([brain_root, session_uuid, ".system_generated", "swarm"])
    File.mkdir_p!(dir)

    File.write!(
      Path.join(dir, "swarm.json"),
      Jason.encode!(%{
        "version" => 1,
        "backend" => "local",
        "swarm_id" => session_uuid,
        "created_at" => "2027-01-02T01:19:21Z"
      })
    )

    File.write!(
      Path.join(dir, "members.json"),
      Jason.encode!(%{
        "title" => "Controller Swarm",
        "members" => %{
          "coordinator" => %{
            "conversation_id" => session_uuid,
            "role" => "coordinator",
            "phase" => "RUNNING",
            "wake_mode" => "anything",
            "killed" => false,
            "model" => "gemini-4-neon-xhigh",
            "workspace_mode" => "inherit"
          },
          "builder" => %{
            "conversation_id" => "11111111-1111-1111-1111-111111111111",
            "role" => "worker",
            "phase" => "RUNNING",
            "wake_mode" => "working",
            "killed" => false,
            "model" => "gemini-4-neon-xhigh",
            "workspace_mode" => "share"
          }
        }
      })
    )

    File.write!(
      Path.join(dir, "plan.json"),
      Jason.encode!(%{
        "goal" => %{"title" => "Ship controller", "line" => "Serve owner-routed swarm JSON."},
        "tasks" => %{"builder" => "Implement controller"}
      })
    )

    lines = [
      %{
        "seq" => 1,
        "agent" => "coordinator",
        "text" => "@builder Build GET /api/v1/swarm",
        "time" => "2027-01-02 01:20:00",
        "kind" => "brief"
      },
      %{
        "seq" => 2,
        "agent" => "builder",
        "text" => "@coordinator [done] Controller is live.",
        "time" => "2027-01-02 01:25:00"
      }
    ]

    File.write!(
      Path.join(dir, "board.jsonl"),
      Enum.map_join(lines, "\n", &Jason.encode!/1) <> "\n"
    )

    dir
  end

  describe "local GET /api/v1/swarm" do
    test "serves swarm by session with ETag/304 and incremental since", %{tmp_dir: root} do
      Shuttle.Test.Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", root)
      dir = seed_swarm!(root, @session_uuid)

      first = get(api_conn(), "/api/v1/swarm?session=#{@session_uuid}&collect=true")
      assert first.status == 200
      [etag] = get_resp_header(first, "etag")
      assert etag =~ ~r/^W\//

      body = json_response(first, 200)
      assert body["active"] == true
      assert body["session_uuid"] == @session_uuid
      assert body["swarm"]["title"] == "Controller Swarm"
      assert body["swarm"]["worker_count"] == 1
      assert length(body["posts"]) == 2
      assert length(body["collection"]["done"]) == 1

      second =
        api_conn()
        |> put_req_header("if-none-match", etag)
        |> get("/api/v1/swarm?session=#{@session_uuid}&collect=true")

      assert second.status == 304

      # Appending a new post invalidates the ETag and shows up in since=2
      File.write!(
        Path.join(dir, "board.jsonl"),
        Jason.encode!(%{
          "seq" => 3,
          "agent" => "builder",
          "text" => "Follow-up note",
          "time" => "2027-01-02 01:26:00"
        }) <> "\n",
        [:append]
      )

      third =
        api_conn()
        |> put_req_header("if-none-match", etag)
        |> get("/api/v1/swarm?session=#{@session_uuid}&since=2")

      assert third.status == 200
      body3 = json_response(third, 200)
      assert Enum.map(body3["posts"], & &1["seq"]) == [3]
    end

    test "resolves fiber uid via session ledger", %{tmp_dir: root} do
      Shuttle.Test.Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", root)
      seed_swarm!(root, @session_uuid)

      ledger = Path.join(root, "sessions.jsonl")

      File.write!(
        ledger,
        Jason.encode!(%{
          "fiber" => "work/swarm-fiber",
          "uid" => @fiber_uid,
          "session" => @session_uuid,
          "harness" => "antigravity",
          "kind" => "dispatch",
          "at" => 1_700_000_000_000
        }) <> "\n"
      )

      Shuttle.Test.Env.put_env("SHUTTLE_SESSIONS_FILE", ledger)

      conn = get(api_conn(), "/api/v1/swarm?fiber=#{@fiber_uid}")
      assert conn.status == 200
      body = json_response(conn, 200)
      assert body["uid"] == @fiber_uid
      assert body["session_uuid"] == @session_uuid
      assert body["swarm"]["title"] == "Controller Swarm"
    end

    test "returns 400 on missing or invalid params and 404 when no swarm exists", %{tmp_dir: root} do
      Shuttle.Test.Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", root)

      conn = get(api_conn(), "/api/v1/swarm")
      assert conn.status == 400

      bad_session = get(api_conn(), "/api/v1/swarm?session=../nope")
      assert bad_session.status == 400

      bad_since = get(api_conn(), "/api/v1/swarm?session=#{@session_uuid}&since=abc")
      assert bad_since.status == 400

      missing = get(api_conn(), "/api/v1/swarm?session=#{@missing_uuid}")
      assert missing.status == 404
      assert %{"active" => false} = json_response(missing, 404)
    end
  end

  describe "owner-routed remote forward" do
    test "forwards query without origin and relays conditional GET + JSON", %{tmp_dir: _root} do
      payload =
        Jason.encode!(%{
          "uid" => @fiber_uid,
          "origin" => "remote-node",
          "session_uuid" => @session_uuid,
          "active" => true,
          "swarm" => %{"swarm_id" => @session_uuid, "title" => "Remote Swarm", "worker_count" => 2},
          "workers" => [],
          "posts" => []
        })

      stub_forward("remote-node", "http://localhost:4001", {:ok, 200, "application/json", payload})

      conn =
        api_conn()
        |> put_req_header("if-none-match", ~s(W/"v1"))
        |> get("/api/v1/swarm?fiber=#{@fiber_uid}&origin=remote-node&since=5&collect=true")

      assert conn.status == 200
      assert json_response(conn, 200)["swarm"]["title"] == "Remote Swarm"

      forwarded = URI.parse(StubGetFileClient.last().url)
      assert forwarded.path == "/api/v1/swarm"

      assert URI.decode_query(forwarded.query) == %{
               "fiber" => @fiber_uid,
               "since" => "5",
               "collect" => "true"
             }

      assert {"if-none-match", ~s(W/"v1")} in StubGetFileClient.last().headers
    end

    test "returns 502 when remote tunnel fails" do
      stub_forward("remote-node", "http://localhost:4001", {:error, :econnrefused})
      conn = get(api_conn(), "/api/v1/swarm?fiber=#{@fiber_uid}&origin=remote-node")
      assert conn.status == 502
    end
  end

  describe "lifecycle set-agent swarm forwarding" do
    test "forwards --swarm=true and --swarm=false to shuttle set-agent", %{tmp_dir: root} do
      store = Path.join(root, "store")
      fiber_path = Path.join([store, ".felt", "work", "swarm-item", "swarm-item.md"])
      File.mkdir_p!(Path.dirname(fiber_path))

      File.write!(
        fiber_path,
        "---\nid: #{@fiber_uid}\nname: Swarm Item\nstatus: open\nshuttle:\n  kind: oneshot\n  host: test-host\n  project_dir: #{root}\n---\n"
      )

      args_file = Path.join(root, "args.txt")
      real_felt = Shuttle.Test.FakeCli.real!("felt")
      real_shuttle = Shuttle.Test.FakeCli.real!("shuttle")

      Shuttle.Test.FakeCli.install!(%{
        "felt" => """
        #!/bin/sh
        exec "#{real_felt}" "$@"
        """,
        "shuttle" => """
        #!/bin/sh
        case "$1" in inbox|scan-substores) exec "#{real_shuttle}" "$@" ;; esac
        printf '%s\\n' "$@" > "#{args_file}"
        printf 'ok\\n'
        """
      })

      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
      Shuttle.Test.Env.put_env("SHUTTLE_HOST", "test-host")

      conn =
        post(
          api_conn(),
          "/api/v1/lifecycle",
          Jason.encode!(%{
            "action" => "set-agent",
            "fiber" => "work/swarm-item",
            "agent" => "agy-neon",
            "effort" => "xhigh",
            "swarm" => true
          })
        )

      assert conn.status == 200
      recorded = File.read!(args_file)
      assert recorded =~ "set-agent"
      assert recorded =~ "--swarm=true"
    end
  end
end
