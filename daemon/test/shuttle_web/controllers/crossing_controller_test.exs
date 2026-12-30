defmodule ShuttleWeb.CrossingControllerTest do
  # Posts and messages between two people's daemons on one machine
  # (`Shuttle.Crossing`): the owner's `POST /api/v1/crossing` and a trusted
  # person's `POST /api/v1/crossing/arrive`.
  use ExUnit.Case, async: true

  import ExUnit.CaptureLog
  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn
  import Shuttle.Test.ForwardStub

  alias Shuttle.Test.{Env, StubPostClient}

  @endpoint ShuttleWeb.Endpoint
  @loopback {127, 0, 0, 1}
  @io_timeout 30_000

  # Answers `shuttle board receive` and `board append` as the test scripts
  # them, and tells the test what each was fed.
  defmodule Runner do
    @behaviour Shuttle.Runner

    def cmd("shuttle", ["board", "receive", "--from", person], opts) do
      send(Shuttle.Env.app(:crossing_test_pid), {:receive, person, Jason.decode!(opts[:input])})
      Shuttle.Env.app(:crossing_receive_answer)
    end

    def cmd("shuttle", ["board", "append"], opts) do
      send(Shuttle.Env.app(:crossing_test_pid), {:append, Jason.decode!(opts[:input])})
      {"", 0}
    end

    def cmd(command, args, _opts) do
      send(Shuttle.Env.app(:crossing_test_pid), {:other, command, args})
      {"", 0}
    end
  end

  # A remote's `/api/v1/state`, as the registry polls it.
  defmodule SnapshotClient do
    def get(_url, _timeout_ms),
      do: {:ok, Jason.encode!(%{"host" => "box", "doorways" => Shuttle.Env.app(:box_doorways)})}
  end

  @envelope %{
    "id" => "01KTCA2CWXBSNHETE66MXKPVE7",
    "post" => %{"from" => "alex", "text" => "hello across"}
  }

  setup do
    dir = Path.join(System.tmp_dir!(), "crossing-#{System.unique_integer([:positive])}")
    File.mkdir_p!(Path.join(dir, "proc/net"))
    on_exit(fn -> File.rm_rf(dir) end)

    people_file = Path.join(dir, "people.json")
    Env.put_env("SHUTTLE_PEOPLE_FILE", people_file)
    Env.put_app_env(:proc_net_root, Path.join(dir, "proc"))
    Env.put_app_env(:felt_runner, Runner)
    Env.put_app_env(:crossing_test_pid, self())
    {:ok, dir: dir, people_file: people_file}
  end

  defp people!(file, trusted),
    do: File.write!(file, Jason.encode!(%{"owner" => ["alex@example.org"], "trusted" => trusted}))

  defp sam_with_doorway(file),
    do:
      people!(file, [
        %{"name" => "sam", "uids" => [1001], "doorway" => "http://127.0.0.1:4020"}
      ])

  # One LISTEN row per {port, uid} in /proc/net/tcp.
  defp listening!(dir, listeners) do
    addr =
      case :erlang.system_info(:endian) do
        :little -> "0100007F"
        :big -> "7F000001"
      end

    rows =
      for {{port, uid}, i} <- Enum.with_index(listeners) do
        hex = port |> Integer.to_string(16) |> String.pad_leading(4, "0")

        "   #{i}: #{addr}:#{hex} 00000000:0000 0A 00000000:00000000 " <>
          "00:00000000 00000000 #{uid}        0 #{20_000 + i} 1 0000000000000000 100 0 0 10 0\n"
      end

    File.write!(
      Path.join(dir, "proc/net/tcp"),
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" <>
        Enum.join(rows)
    )
  end

  defp cross(body), do: api_conn() |> post("/api/v1/crossing", Jason.encode!(body))

  describe "POST /api/v1/crossing on the host with the doorway" do
    setup %{people_file: file} do
      sam_with_doorway(file)
      stub_forward("box", "http://localhost:4002", {:ok, 200, "{}"}, StubPostClient)
      :ok
    end

    test "nothing listening on the doorway's port is unreachable" do
      assert %{"error" => "doorway_unreachable", "message" => message} =
               cross(%{"person" => "sam", "envelope" => @envelope}) |> json_response(502)

      assert message =~ "nothing listens on port 4020"
      assert StubPostClient.posts() == []
    end

    test "a listener of another uid is unreachable and is never sent anything", %{dir: dir} do
      listening!(dir, [{4020, 1001}, {4020, 1002}])

      assert %{"error" => "doorway_unreachable", "message" => message} =
               cross(%{"person" => "sam", "envelope" => @envelope}) |> json_response(502)

      assert message =~ "held by uid 1002"
      assert StubPostClient.posts() == []
    end

    test "the person's own listener is handed the envelope and its answer relayed",
         %{dir: dir} do
      listening!(dir, [{4020, 1001}, {4021, 1002}])

      StubPostClient.set_response(
        {:ok, 422, Jason.encode!(%{"error" => "refused", "message" => "no such fiber"})}
      )

      assert cross(%{"person" => "sam", "envelope" => @envelope}) |> json_response(422) ==
               %{"error" => "refused", "message" => "no such fiber"}

      # Sent once on one connection, by the client that follows no redirect.
      assert [%{url: "http://127.0.0.1:4020/api/v1/crossing/arrive", body: body, once: true}] =
               StubPostClient.posts()

      assert Jason.decode!(body) == @envelope

      StubPostClient.set_response(
        {:ok, 200, Jason.encode!(%{"crossed" => true, "delivery" => "board", "id" => "x"})}
      )

      assert %{"crossed" => true, "id" => "x"} =
               cross(%{"person" => "sam", "envelope" => @envelope}) |> json_response(200)
    end

    test "a redirect from the doorway is a failure, never followed", %{dir: dir} do
      listening!(dir, [{4020, 1001}])

      StubPostClient.set_response(
        {:ok, 307, Jason.encode!(%{"crossed" => true, "delivery" => "board"})}
      )

      assert %{"error" => "doorway_unreachable", "message" => message} =
               cross(%{"person" => "sam", "envelope" => @envelope}) |> json_response(502)

      assert message =~ "redirect (307)"
      assert [_one] = StubPostClient.posts()
    end

    test "a doorway that does not answer in time leaves the crossing unconfirmed",
         %{dir: dir} do
      listening!(dir, [{4020, 1001}])
      StubPostClient.set_response({:error, :timeout})

      assert %{"error" => "crossing_unconfirmed"} =
               cross(%{"person" => "sam", "envelope" => @envelope}) |> json_response(504)
    end
  end

  describe "POST /api/v1/crossing to a Tailscale HTTPS doorway" do
    setup %{people_file: file, dir: dir} do
      # Remove /proc/net to verify Tailscale doorways never consult /proc/net/tcp.
      File.rm_rf!(Path.join(dir, "proc"))

      people!(file, [
        %{
          "name" => "mira",
          "logins" => ["mira@example.org"],
          "doorway" => "https://mira-mac.tail1234.ts.net"
        }
      ])

      stub_forward("box", "http://localhost:4002", {:ok, 200, "{}"}, StubPostClient)
      :ok
    end

    test "sends once over HTTPS without checking /proc/net/tcp and relays answers" do
      StubPostClient.set_response(
        {:ok, 202, Jason.encode!(%{"crossed" => true, "queued" => true, "status" => "queued"})}
      )

      assert %{"crossed" => true, "queued" => true} =
               cross(%{"person" => "mira", "envelope" => @envelope}) |> json_response(202)

      assert [
               %{
                 url: "https://mira-mac.tail1234.ts.net/api/v1/crossing/arrive",
                 body: body,
                 once: true
               }
             ] = StubPostClient.posts()

      assert Jason.decode!(body) == @envelope
    end

    test "relays 422 refusal and rejects redirects without following them" do
      StubPostClient.set_response(
        {:ok, 422, Jason.encode!(%{"error" => "refused", "message" => "not shared"})}
      )

      assert %{"error" => "refused", "message" => "not shared"} =
               cross(%{"person" => "mira", "envelope" => @envelope}) |> json_response(422)

      StubPostClient.set_response({:ok, 302, ""})

      assert %{"error" => "doorway_unreachable", "message" => message} =
               cross(%{"person" => "mira", "envelope" => @envelope}) |> json_response(502)

      assert message =~ "redirect (302)"
    end
  end

  describe "a trusted person calling arrive over Tailscale Serve (single-user host)" do
    setup %{people_file: file} do
      people!(file, [
        %{
          "name" => "mira",
          "logins" => ["Mira@Example.org"],
          "doorway" => "https://mira-mac.tail1234.ts.net"
        }
      ])

      port = unused_port()
      Env.put_app_env(:listen, "tcp://127.0.0.1:#{port}")
      Env.put_app_env(:host_class, :single_user)

      {:ok, server} =
        Bandit.start_link(
          plug: ShuttleWeb.Endpoint,
          ip: @loopback,
          port: port,
          startup_log: false
        )

      on_exit(fn -> Process.exit(server, :normal) end)
      {:ok, port: port}
    end

    defp ts_served(login),
      do: [
        {"tailscale-user-login", login},
        {"x-forwarded-for", "100.64.0.9"},
        {"x-forwarded-host", "peer.tail1234.ts.net"},
        {"x-forwarded-proto", "https"}
      ]

    test "trusted Tailscale login reaches whoami and arrive, and is refused owner routes", %{
      port: port
    } do
      Env.put_app_env(:crossing_receive_answer, {~s({"id":"p-ts-1"}), 0})

      assert {200, %{"as" => "trusted", "person" => "mira", "via" => "proxy"}} =
               request(port, "GET", "/api/v1/whoami", nil, ts_served("mira@example.org"))

      assert {200, %{"crossed" => true, "delivery" => "board", "id" => "p-ts-1"}} =
               request(
                 port,
                 "POST",
                 "/api/v1/crossing/arrive",
                 @envelope,
                 ts_served("mira@example.org")
               )

      assert_received {:receive, "mira", @envelope}

      capture_log(fn ->
        assert {403, %{"error" => "owner_only"}} =
                 request(port, "POST", "/api/v1/crossing", %{}, ts_served("mira@example.org"))

        assert {401, %{"error" => "caller_unknown"}} =
                 request(
                   port,
                   "POST",
                   "/api/v1/crossing/arrive",
                   @envelope,
                   ts_served("stranger@example.org")
                 )
      end)
    end
  end

  describe "a trusted person calling arrive over Tailscale Serve (shared-multi-user host)" do
    @describetag :linux

    setup %{people_file: file} do
      {uid_text, 0} = System.cmd("id", ["-u"])
      uid = String.to_integer(String.trim(uid_text))

      people!(file, [
        %{
          "name" => "mira",
          "logins" => ["mira@example.org"],
          "doorway" => "https://mira-mac.tail1234.ts.net"
        }
      ])

      port = unused_port()
      Env.put_app_env(:listen, "tcp://127.0.0.1:#{port}")
      Env.put_app_env(:host_class, :shared_multi_user)
      # tailscaled runs as the daemon's own uid and proxies tailscale serve.
      Env.put_app_env(:peer_gate_expected_uid, uid)
      Env.delete_app_env(:proc_net_root)

      {:ok, server} =
        Bandit.start_link(
          plug: ShuttleWeb.Endpoint,
          ip: @loopback,
          port: port,
          startup_log: false
        )

      on_exit(fn -> Process.exit(server, :normal) end)
      {:ok, port: port}
    end

    test "trusted Tailscale login reaches arrive through the owner's tailscale serve", %{
      port: port
    } do
      Env.put_app_env(:crossing_receive_answer, {~s({"id":"p-ts-2"}), 0})

      headers = [
        {"tailscale-user-login", "mira@example.org"},
        {"x-forwarded-for", "100.64.0.11"},
        {"x-forwarded-host", "shared.tail1234.ts.net"},
        {"x-forwarded-proto", "https"}
      ]

      assert {200, %{"crossed" => true, "delivery" => "board", "id" => "p-ts-2"}} =
               request(port, "POST", "/api/v1/crossing/arrive", @envelope, headers)

      assert_received {:receive, "mira", @envelope}
    end
  end

  describe "POST /api/v1/crossing on a host without the doorway" do
    setup %{people_file: file} do
      people!(file, [%{"name" => "sam", "uids" => [1001]}])
      stub_forward("box", "http://localhost:4002", {:ok, 200, "{}"}, StubPostClient)
      :ok
    end

    defp registry!(doorways) do
      Env.put_app_env(:box_doorways, doorways)

      registry =
        Env.start_scoped!(
          %{
            id: make_ref(),
            start:
              {Shuttle.RemoteRegistry, :start_link,
               [
                 [
                   name: nil,
                   remotes: [%{name: "box", url: "http://localhost:4002"}],
                   client: SnapshotClient,
                   auto_poll: false
                 ]
               ]},
            restart: :temporary
          },
          Shuttle.RemoteRegistry
        )

      :ok = Shuttle.RemoteRegistry.poll_now(registry)
    end

    test "is forwarded once to the fleet's host that reports a doorway to the person" do
      registry!(["sam"])

      StubPostClient.set_response(
        {:ok, 200, Jason.encode!(%{"crossed" => true, "delivery" => "board", "id" => "y"})}
      )

      assert %{"crossed" => true, "id" => "y"} =
               cross(%{"person" => "sam", "envelope" => @envelope}) |> json_response(200)

      assert [%{url: "http://localhost:4002/api/v1/crossing", body: body}] =
               StubPostClient.posts()

      assert Jason.decode!(body) == %{
               "person" => "sam",
               "envelope" => @envelope,
               "relayed" => true
             }
    end

    test "with no host of the fleet reporting a doorway, there is none" do
      registry!([])

      assert %{"error" => "no_doorway"} =
               cross(%{"person" => "sam", "envelope" => @envelope}) |> json_response(404)

      assert StubPostClient.posts() == []
    end

    test "a relayed request is never passed on again" do
      registry!(["sam"])

      assert %{"error" => "no_doorway"} =
               cross(%{"person" => "sam", "envelope" => @envelope, "relayed" => true})
               |> json_response(404)

      assert StubPostClient.posts() == []
    end
  end

  test "the owner calling arrive is refused and nothing runs", %{people_file: file} do
    sam_with_doorway(file)

    assert %{"error" => "refused"} =
             api_conn()
             |> post("/api/v1/crossing/arrive", Jason.encode!(@envelope))
             |> json_response(422)

    refute_received {:receive, _, _}
    refute_received {:other, _, _}
  end

  # A real listener, so the kernel names the caller: the test's own uid plays
  # the other person, and the daemon is told its own uid is another.
  describe "a trusted person's daemon calling" do
    @describetag :linux

    setup %{people_file: file} do
      {uid_text, 0} = System.cmd("id", ["-u"])
      uid = String.to_integer(String.trim(uid_text))
      people!(file, [%{"name" => "sam", "uids" => [uid]}])

      port = unused_port()
      Env.put_app_env(:listen, "tcp://127.0.0.1:#{port}")
      Env.put_app_env(:host_class, :shared_multi_user)
      Env.put_app_env(:peer_gate_expected_uid, uid + 1)
      # The caller's uid comes from the machine's own tables.
      Env.delete_app_env(:proc_net_root)

      {:ok, server} =
        Bandit.start_link(
          plug: ShuttleWeb.Endpoint,
          ip: @loopback,
          port: port,
          startup_log: false
        )

      on_exit(fn -> Process.exit(server, :normal) end)
      {:ok, port: port, uid: uid}
    end

    test "reaches whoami and arrive, and none of the owner's routes", %{port: port, uid: uid} do
      Env.put_app_env(:crossing_receive_answer, {~s({"id":"p1"}), 0})

      assert {200, %{"as" => "trusted", "person" => "sam", "uid" => ^uid}} =
               request(port, "GET", "/api/v1/whoami")

      assert {200, _} = request(port, "POST", "/api/v1/crossing/arrive", @envelope)

      capture_log(fn ->
        for {method, path} <- [
              {"POST", "/api/v1/crossing"},
              {"POST", "/api/v1/deliver"},
              {"POST", "/api/v1/dispatch"},
              {"GET", "/api/v1/state"}
            ] do
          assert {403, %{"error" => "owner_only"}} = request(port, method, path, %{}),
                 "#{method} #{path}"
        end
      end)
    end

    test "a caller who is nobody is refused arrive", %{port: port, uid: uid} do
      # The daemon's own uid with a proxy's headers naming no one.
      Env.put_app_env(:peer_gate_expected_uid, uid)

      capture_log(fn ->
        assert {401, %{"error" => "caller_unknown"}} =
                 request(port, "POST", "/api/v1/crossing/arrive", @envelope, [
                   {"tailscale-user-login", "mallory@example.org"},
                   {"x-forwarded-for", "100.64.0.7"}
                 ])
      end)

      refute_received {:receive, _, _}
    end

    test "a post names its sender from the caller, never from the body", %{port: port} do
      Env.put_app_env(:crossing_receive_answer, {"warning: something\n" <> ~s({"id":"p1"}), 0})

      assert {200, %{"crossed" => true, "delivery" => "board", "id" => "p1"}} =
               request(port, "POST", "/api/v1/crossing/arrive", @envelope)

      assert_received {:receive, "sam", @envelope}
      refute_received {:append, _}
    end

    test "a refusal from the CLI answers 422 with its last line", %{port: port} do
      Env.put_app_env(
        :crossing_receive_answer,
        {"warning: something\nsam is no person of this store\n", 1}
      )

      assert {422, %{"error" => "refused", "message" => "sam is no person of this store"}} =
               request(port, "POST", "/api/v1/crossing/arrive", @envelope)
    end

    test "a message is delivered through the fleet's routing, then recorded", %{port: port} do
      stub_forward(
        "box",
        "http://localhost:4002",
        {:ok, 202, Jason.encode!(%{"delivery" => "context", "queued" => true})},
        StubPostClient
      )

      files = [%{"name" => "plot.png", "data" => "aGk=", "sha256" => "abc"}]
      record = %{"id" => "r1", "text" => "to your agent"}

      deliver = %{
        "fiber" => "01KTCA2CWXBSNHETE66MXKPVE8",
        "text" => "to your agent",
        "host" => "box",
        "from" => "Sam's agent",
        "turn" => "ask",
        "message_id" => "m1",
        "reply_to" => "01KTCA2CWXBSNHETE66MXKPVE9"
      }

      Env.put_app_env(
        :crossing_receive_answer,
        {Jason.encode!(%{"deliver" => deliver, "record" => record}), 0}
      )

      envelope =
        Map.merge(@envelope, %{
          "to" => deliver["fiber"],
          "turn" => "ask",
          "message_id" => "m1",
          "files" => files
        })

      assert {202, %{"crossed" => true, "queued" => true}} =
               request(port, "POST", "/api/v1/crossing/arrive", envelope)

      assert_received {:receive, "sam", fed}
      assert fed == envelope

      assert [%{url: "http://localhost:4002/api/v1/deliver", body: body}] =
               StubPostClient.posts()

      assert Jason.decode!(body) == %{
               "fiber_id" => deliver["fiber"],
               "text" => "to your agent",
               "from" => "Sam's agent",
               "context_only" => true,
               "turn" => "ask",
               "message_id" => "m1",
               "reply_to" => deliver["reply_to"],
               "attachments" => files,
               "person" => "sam"
             }

      assert_received {:append, ^record}
    end

    test "a message whose delivery fails is not recorded", %{port: port} do
      deliver = %{"fiber" => "f", "text" => "t", "host" => "nowhere", "message_id" => "m2"}

      Env.put_app_env(
        :crossing_receive_answer,
        {Jason.encode!(%{"deliver" => deliver, "record" => %{"id" => "r2"}}), 0}
      )

      assert {400, %{"delivered" => false}} =
               request(
                 port,
                 "POST",
                 "/api/v1/crossing/arrive",
                 Map.put(@envelope, "to", "f")
               )

      refute_received {:append, _}
    end
  end

  # ── helpers ──

  defp request(port, method, path, body \\ nil, headers \\ []) do
    {:ok, socket} = :gen_tcp.connect(@loopback, port, [:binary, active: false], @io_timeout)
    payload = if body, do: Jason.encode!(body), else: ""

    lines =
      [
        {"host", "localhost"},
        {"connection", "close"},
        {"content-type", "application/json"},
        {"content-length", Integer.to_string(byte_size(payload))} | headers
      ]
      |> Enum.map_join(fn {name, value} -> "#{name}: #{value}\r\n" end)

    :ok = :gen_tcp.send(socket, "#{method} #{path} HTTP/1.1\r\n#{lines}\r\n#{payload}")
    response = recv_all(socket, "")
    :gen_tcp.close(socket)

    [head, body] = String.split(response, "\r\n\r\n", parts: 2)
    <<"HTTP/1.1 ", status::binary-size(3), _rest::binary>> = head

    {String.to_integer(status),
     case Jason.decode(body) do
       {:ok, decoded} -> decoded
       _ -> body
     end}
  end

  defp recv_all(socket, acc) do
    case :gen_tcp.recv(socket, 0, @io_timeout) do
      {:ok, data} -> recv_all(socket, acc <> data)
      {:error, :closed} -> acc
    end
  end

  defp unused_port do
    {:ok, socket} = :gen_tcp.listen(0, [:binary, active: false, ip: @loopback])
    {:ok, {@loopback, port}} = :inet.sockname(socket)
    :ok = :gen_tcp.close(socket)
    port
  end
end
