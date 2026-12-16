defmodule ShuttleWeb.CallerIdentityTest do
  # Who the daemon takes a caller to be, and what they may reach, asked of
  # a real Bandit listener running the whole endpoint. Each test has its own
  # listener, people file and, where it matters, its own stand-in for
  # tailscaled's LocalAPI.
  use ExUnit.Case, async: true

  import ExUnit.CaptureLog

  @io_timeout 30_000
  @loopback {127, 0, 0, 1}

  @people %{
    "owner" => ["Olive@Example.com"],
    "trusted" => [
      %{"name" => "ada", "logins" => ["ada@example.org", "ada@example.net"]},
      %{"name" => "piet", "logins" => ["piet@example.org"]}
    ]
  }

  # What `tailscale serve` adds to a request it relays for a logged-in user.
  defp served(login),
    do: [
      {"tailscale-user-login", login},
      {"x-forwarded-for", "100.64.0.7"},
      {"x-forwarded-host", "host.example.ts.net"},
      {"x-forwarded-proto", "https"}
    ]

  setup context do
    dir =
      Path.join(System.tmp_dir!(), "caller-identity-#{System.unique_integer([:positive])}")

    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf(dir) end)

    people_file = Path.join(dir, "people.json")
    Shuttle.Test.Env.put_env("SHUTTLE_PEOPLE_FILE", people_file)
    unless context[:no_people], do: File.write!(people_file, Jason.encode!(@people))

    port = unused_port()
    Shuttle.Test.Env.put_app_env(:listen, "tcp://127.0.0.1:#{port}")
    Shuttle.Test.Env.put_app_env(:host_class, :single_user)

    {:ok, server} =
      Bandit.start_link(plug: ShuttleWeb.Endpoint, ip: @loopback, port: port, startup_log: false)

    on_exit(fn -> Process.exit(server, :normal) end)

    {:ok, port: port, dir: dir, people_file: people_file}
  end

  describe "with a people file" do
    test "a caller with no proxy headers is the owner", %{port: port, people_file: file} do
      assert {200, %{"identity" => identity}} = get(port, "/api/v1/version")

      assert identity == %{
               "checking" => "on",
               "people_file" => file,
               "trusted" => 2,
               "error" => nil
             }

      assert {200, whoami} = get(port, "/api/v1/whoami")

      assert %{
               "as" => "owner",
               "via" => "local",
               "identity" => "on",
               "person" => nil,
               "login" => nil
             } = whoami
    end

    test "the owner's login, in any letter case, reaches every route", %{port: port} do
      assert {200, _} = get(port, "/api/v1/version", served("olive@example.COM"))

      assert {200, %{"person" => nil, "as" => "owner", "via" => "proxy"}} =
               get(port, "/api/v1/whoami", served("olive@example.COM"))
    end

    # The refusal log is throttled per person across the whole suite, so the
    # people asserted on in a log are this test's own.
    test "a trusted person reaches whoami and nothing else",
         %{port: port, people_file: file} do
      unique = System.unique_integer([:positive])
      login = "ada-#{unique}@example.net"
      person = "ada-#{unique}"

      File.write!(
        file,
        Jason.encode!(%{"trusted" => [%{"name" => person, "logins" => [login]}]})
      )

      assert {200, %{"person" => ^person, "as" => "trusted", "login" => ^login}} =
               get(port, "/api/v1/whoami", served(login))

      log =
        capture_log(fn ->
          for {method, path} <- [
                {"GET", "/api/v1/version"},
                {"GET", "/"},
                {"GET", "/assets/anything.js"},
                {"POST", "/api/v1/dispatch"},
                {"POST", "/api/v1/deploy/runs"},
                {"GET", "/api/v1/file?path=/etc/hostname"},
                {"HEAD", "/api/v1/whoami"},
                {"GET", "/api/v1/no-such-route"}
              ] do
            assert {403, body} = request(port, method, path, served(login)),
                   "#{method} #{path} as #{login}"

            if method != "HEAD" do
              assert %{
                       "error" => "owner_only",
                       "caller" => %{"person" => ^person, "login" => ^login, "as" => "trusted"}
                     } = body

              assert body["message"] =~
                       "is for the owner alone. This daemon takes you to be #{person} (#{login}), a trusted person"
            end
          end
        end)

      assert log =~ ~s(login="#{login}")
      assert log =~ "as=:trusted"
    end

    test "a login the file does not name is nobody, and is told so", %{port: port} do
      mallory = "mallory-#{System.unique_integer([:positive])}@example.org"

      log =
        capture_log(fn ->
          for path <- ["/api/v1/whoami", "/api/v1/version", "/"] do
            assert {401, body} = get(port, path, served(mallory))

            assert %{
                     "error" => "caller_unknown",
                     "caller" => %{"login" => ^mallory, "as" => nil, "person" => nil}
                   } = body

            assert body["message"] =~
                     "the Tailscale login #{mallory} is not in this host's people file"
          end
        end)

      assert log =~ ~s(login="#{mallory}")
    end

    # A tagged machine and Funnel traffic arrive through serve with no login.
    test "a proxied request that names no login is nobody, never the owner", %{port: port} do
      capture_log(fn ->
        for headers <- [
              [{"x-forwarded-for", "100.64.0.9"}],
              [{"forwarded", "for=100.64.0.9"}],
              [{"tailscale-funnel-request", "?1"}, {"x-forwarded-for", "203.0.113.5"}],
              [{"tailscale-user-login", ""}, {"x-forwarded-proto", "https"}]
            ] do
          assert {401, %{"error" => "caller_unknown", "message" => message}} =
                   get(port, "/api/v1/version", headers),
                 inspect(headers)

          assert message =~ "named no Tailscale login"
          assert {401, _} = get(port, "/api/v1/whoami", headers)
        end
      end)
    end

    test "the file is read on every request", %{port: port, people_file: file} do
      assert {403, _} = quietly(fn -> get(port, "/api/v1/version", served("ada@example.org")) end)

      promoted =
        Map.update!(@people, "owner", &["ada@example.org" | &1]) |> Map.put("trusted", [])

      File.write!(file, Jason.encode!(promoted))
      assert {200, _} = get(port, "/api/v1/version", served("ada@example.org"))
    end

    # An editor that renames the old file away before writing the new one
    # leaves the path empty for a moment; that must not make everyone the owner.
    test "a file that goes missing does not turn checking off", %{port: port, people_file: file} do
      assert {200, _} = get(port, "/api/v1/version", served("olive@example.com"))
      File.rm!(file)

      assert {401, %{"message" => message}} =
               quietly(fn -> get(port, "/api/v1/version", served("olive@example.com")) end)

      assert message =~ "people file is invalid"

      assert {200, %{"identity" => %{"checking" => "invalid", "error" => error}}} =
               get(port, "/api/v1/version")

      assert error =~ "is gone"

      File.write!(file, Jason.encode!(@people))
      assert {200, _} = get(port, "/api/v1/version", served("olive@example.com"))
    end

    # The router's own list, so a route added later is covered without being
    # named here.
    test "a trusted person is refused every route the router serves but whoami and arrive",
         %{port: port} do
      routes =
        for %{verb: verb, path: path} <- ShuttleWeb.Router.__routes__(),
            method = verb |> Atom.to_string() |> String.upcase(),
            path = String.replace(path, ~r/[:*]\w+/, "x"),
            {method, path} not in [
              {"GET", "/api/v1/whoami"},
              {"POST", "/api/v1/crossing/arrive"}
            ],
            do: {method, path}

      assert length(routes) > 50

      capture_log(fn ->
        for {method, path} <- routes, login <- ["ada@example.org", "piet@example.org"] do
          assert {403, _} = request(port, method, path, served(login)),
                 "#{method} #{path} as #{login}"
        end
      end)
    end

    test "an unreadable file keeps local callers and refuses every proxied one",
         %{port: port, people_file: file} do
      for content <- [
            "{not json",
            ~s([]),
            ~s({"owner": "olive@example.com"}),
            ~s({"trusted": {}}),
            ~s({"trusted": [{"logins": ["ada@example.org"]}]}),
            ~s({"trusted": [{"name": "ada", "logins": "ada@example.org"}]}),
            ~s({"trusted": [{"name": "ada", "uids": ["1000"]}]}),
            ~s({"trusted": [{"name": "ada", "uids": [0]}]}),
            ~s({"trusted": [{"name": "ada", "uids": [1000]}, {"name": "piet", "uids": [1000]}]}),
            ~s({"owner": ["olive@example.com"],
                "trusted": [{"name": "ada", "logins": ["OLIVE@example.com"]}]})
          ] do
        File.write!(file, content)

        assert {200, %{"identity" => %{"checking" => "invalid", "error" => error}}} =
                 get(port, "/api/v1/version"),
               content

        assert error =~ file

        assert {401, %{"message" => message}} =
                 quietly(fn -> get(port, "/api/v1/version", served("olive@example.com")) end),
               content

        assert message =~ "people file is invalid"
      end
    end
  end

  @tag :no_people
  test "without a people file every admitted caller is the owner", %{
    port: port,
    people_file: file
  } do
    assert {200, %{"identity" => identity}} =
             get(port, "/api/v1/version", served("mallory@example.org"))

    assert %{"checking" => "off", "people_file" => ^file, "trusted" => nil} = identity

    assert {200, %{"as" => "owner", "identity" => "off", "login" => "mallory@example.org"}} =
             get(port, "/api/v1/whoami", served("mallory@example.org"))
  end

  # What a fleet deploy relies on: a host with no people file never asks
  # tailscaled anything, whatever its serve configuration is.
  @tag :no_people
  test "without a people file an unheld port changes nothing", %{port: port, dir: dir} do
    localapi(dir, %{"TCP" => %{}})
    assert {200, %{"identity" => %{"checking" => "off"}}} = get(port, "/api/v1/version")

    assert {200, _} =
             get(port, "/api/v1/fleet", [{"tailscale-user-login", "mallory@example.org"}])
  end

  describe "a userspace tailscaled that relays tailnet connections to loopback" do
    # Serve does not hold the daemon's port, so a tailnet peer can connect to
    # it directly and write any header. Nothing on the listener is believed:
    # not the owner's login, and not the absence of proxy headers.
    test "while serve does not hold the port, every TCP caller is nobody",
         %{port: port, dir: dir} do
      localapi(dir, %{"TCP" => %{"443" => %{"HTTPS" => true}}})

      capture_log(fn ->
        for headers <- [
              [],
              served("olive@example.com"),
              [{"tailscale-user-login", "olive@example.com"}]
            ],
            path <- ["/api/v1/version", "/api/v1/whoami"] do
          assert {401, %{"error" => "caller_unknown", "message" => message}} =
                   get(port, path, headers),
                 inspect({path, headers})

          assert message =~
                   "run: tailscale serve --bg --http=#{port} http://127.0.0.1:#{port}"
        end
      end)
    end

    test "a raw TCP forwarder on the port does not count as serve holding it",
         %{port: port, dir: dir} do
      localapi(dir, %{"TCP" => %{"#{port}" => %{"TCPForward" => "127.0.0.1:#{port}"}}})
      assert {401, _} = quietly(fn -> get(port, "/api/v1/version") end)
    end

    test "once serve holds the port, callers are told apart again", %{port: port, dir: dir} do
      localapi(dir, %{"TCP" => %{"443" => %{"HTTPS" => true}, "#{port}" => %{"HTTP" => true}}})

      assert {200, _} = get(port, "/api/v1/version")
      assert {200, _} = get(port, "/api/v1/version", served("olive@example.com"))
      assert {403, _} = quietly(fn -> get(port, "/api/v1/version", served("ada@example.org")) end)
    end

    test "a serve configuration that cannot be read refuses every TCP caller",
         %{port: port, dir: dir} do
      localapi(dir, :unauthorized)

      assert {401, %{"message" => message}} = quietly(fn -> get(port, "/api/v1/version") end)
      assert message =~ "tailscaled answered HTTP 403"
    end

    test "with no tailscaled on the socket there is nothing to relay", %{port: port, dir: dir} do
      Shuttle.Test.Env.put_app_env(:tailscale_socket, Path.join(dir, "absent.sock"))
      assert {200, _} = get(port, "/api/v1/version")
    end

    test "raw TCP forwarded to the daemon's port from another port leaves it open",
         %{port: port, dir: dir} do
      localapi(dir, %{
        "TCP" => %{
          "#{port}" => %{"HTTP" => true},
          "5000" => %{"TCPForward" => "127.0.0.1:#{port}"}
        }
      })

      assert {401, %{"message" => message}} = quietly(fn -> get(port, "/api/v1/version") end)
      assert message =~ "tailscale serve --tcp=5000 off"
    end

    test "a raw forward kept by a foreground serve session leaves it open too",
         %{port: port, dir: dir} do
      localapi(dir, %{
        "TCP" => %{"#{port}" => %{"HTTP" => true}},
        "Foreground" => %{
          "session" => %{"TCP" => %{"5001" => %{"TCPForward" => "localhost:#{port}"}}}
        }
      })

      assert {401, %{"message" => message}} = quietly(fn -> get(port, "/api/v1/version") end)
      assert message =~ "tailscale serve --tcp=5001 off"
    end

    # The relay is a fact about the tailscaled that is running, not about what
    # this host dials remotes through: the launcher's default tailscaled is
    # asked whatever remotes.json says.
    test "the default tailscaled is asked whatever the host dials remotes through",
         %{port: port, dir: dir} do
      default_tailscaled(dir, %{"TCP" => %{"443" => %{"HTTPS" => true}}})

      for {key, value} <- [{:tailscale_socket, false}, {:tailscale_socket, "system"}] do
        Shuttle.Test.Env.put_app_env(key, value)
        Shuttle.RuntimeCache.delete({Shuttle.TailnetBypass, port})

        assert {401, %{"message" => message}} = quietly(fn -> get(port, "/api/v1/version") end),
               inspect({key, value})

        assert message =~ "tailscale serve does not hold port #{port}"
      end
    end

    test "a host that dials through tailscaled's outbound proxy is open", %{port: port} do
      Shuttle.Test.Env.put_app_env(:https_proxy, "localhost:1055")

      assert {401, %{"message" => message}} = quietly(fn -> get(port, "/api/v1/version") end)
      assert message =~ "defaults.https_proxy names tailscaled's outbound proxy on localhost:1055"
    end
  end

  # A shared host resolves each TCP peer's uid from /proc. The test's own uid
  # plays the co-tenant: the daemon is told its own uid is another.
  describe "a co-tenant on a shared host" do
    @describetag :linux

    setup do
      {uid_text, 0} = System.cmd("id", ["-u"])
      uid = String.to_integer(String.trim(uid_text))
      Shuttle.Test.Env.put_app_env(:host_class, :shared_multi_user)
      Shuttle.Test.Env.put_app_env(:peer_gate_expected_uid, uid + 1)
      {:ok, uid: uid}
    end

    test "a uid the file names is that person, whatever the connection claims",
         %{port: port, people_file: file, dir: dir, uid: uid} do
      ada = "ada-#{System.unique_integer([:positive])}"

      File.write!(
        file,
        Jason.encode!(%{
          "owner" => ["olive@example.com"],
          "trusted" => [%{"name" => ada, "uids" => [uid]}]
        })
      )

      for headers <- [[], served("olive@example.com")] do
        assert {200, whoami} = get(port, "/api/v1/whoami", headers)

        assert %{"person" => ^ada, "as" => "trusted", "uid" => ^uid, "via" => "local"} = whoami
        assert whoami["login"] == nil

        assert {403, %{"error" => "owner_only", "message" => message}} =
                 quietly(fn -> get(port, "/api/v1/version", headers) end)

        assert message =~ "takes you to be #{ada} (uid #{uid}), a trusted person"
      end

      # The kernel names this caller, so an unheld serve port takes nothing away.
      localapi(dir, %{"TCP" => %{}})
      assert {200, %{"person" => ^ada}} = get(port, "/api/v1/whoami")
    end

    test "a uid the file does not name is refused at the gate", %{port: port, uid: uid} do
      for headers <- [[], served("olive@example.com")] do
        assert {403, %{"error" => "peer_refused", "reason" => reason}} =
                 quietly(fn -> get(port, "/api/v1/whoami", headers) end)

        assert reason == "uid #{uid} is not the daemon's uid #{uid + 1}"
      end
    end

    test "an invalid people file admits no co-tenant", %{port: port, people_file: file} do
      File.write!(file, "{not json")

      assert {403, %{"error" => "peer_refused"}} =
               quietly(fn -> get(port, "/api/v1/whoami") end)
    end

    # tailscaled runs under the daemon's uid, so serve's requests arrive from
    # it: that uid is never looked up, or every caller would be one person.
    test "the daemon's own uid is never looked up in the file",
         %{port: port, people_file: file, uid: uid} do
      Shuttle.Test.Env.put_app_env(:peer_gate_expected_uid, uid)

      File.write!(
        file,
        Jason.encode!(%{
          "owner" => ["olive@example.com"],
          "trusted" => [%{"name" => "piet", "uids" => [uid]}]
        })
      )

      assert {200, %{"as" => "owner", "person" => nil}} = get(port, "/api/v1/whoami")

      assert {200, %{"as" => "owner", "login" => "olive@example.com"}} =
               get(port, "/api/v1/whoami", served("olive@example.com"))
    end
  end

  describe "on a Unix socket listener" do
    setup %{dir: dir} do
      # sun_path is short; the test's own directory is under the suite's TMPDIR.
      path = Path.join(dir, "d.sock")
      Shuttle.Test.Env.put_app_env(:listen, "unix://#{path}")
      Shuttle.Test.Env.put_app_env(:host_class, :shared_multi_user)

      {:ok, server} =
        Bandit.start_link(
          plug: ShuttleWeb.Endpoint,
          ip: {:local, path},
          port: 0,
          startup_log: false
        )

      on_exit(fn -> Process.exit(server, :normal) end)
      {:ok, socket_path: path}
    end

    test "a tunnelled or local caller is the owner; a proxied one is who serve says",
         %{socket_path: path} do
      assert {200, _} = get({:local, path}, "/api/v1/version")
      assert {200, _} = get({:local, path}, "/api/v1/version", served("olive@example.com"))

      capture_log(fn ->
        assert {403, _} = get({:local, path}, "/api/v1/version", served("piet@example.org"))

        assert {401, _} =
                 get({:local, path}, "/api/v1/version", [{"x-forwarded-for", "10.0.0.1"}])
      end)
    end
  end

  # ── helpers ──

  # A stand-in for tailscaled's LocalAPI that answers every request with this
  # serve configuration, registered as the host's tailscaled socket.
  defp localapi(dir, serve_config) do
    socket = Path.join(dir, "ts.sock")
    serve_localapi(socket, serve_config)
    Shuttle.Test.Env.put_app_env(:tailscale_socket, socket)
  end

  # The same stand-in at `bin/tailscaled-launch`'s default socket under a home
  # of the test's own, with nothing configured to point at it.
  defp default_tailscaled(dir, serve_config) do
    home = Path.join(dir, "h")
    state = Path.join(home, ".local/state/tailscale")
    File.mkdir_p!(state)

    for path <- [home, Path.join(home, ".local"), Path.join(home, ".local/state"), state],
        do: File.chmod!(path, 0o700)

    serve_localapi(Path.join(state, "tailscaled.sock"), serve_config)
    Shuttle.Test.Env.put_app_env(:tailscale_home, home)
    Shuttle.Test.Env.put_app_env(:os_type, {:unix, :linux})
  end

  defp serve_localapi(socket, serve_config) do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, active: false, ifaddr: {:local, socket}])

    response =
      case serve_config do
        :unauthorized ->
          "HTTP/1.0 403 Forbidden\r\n\r\naccess denied"

        config ->
          "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n" <> Jason.encode!(config)
      end

    pid =
      spawn(fn ->
        Stream.repeatedly(fn -> :gen_tcp.accept(listener) end)
        |> Enum.each(fn {:ok, conn} ->
          {:ok, "GET /localapi/v0/serve-config HTTP/1.0\r\n" <> _} = :gen_tcp.recv(conn, 0, 2_000)
          :gen_tcp.send(conn, response)
          :gen_tcp.close(conn)
        end)
      end)

    :ok = :gen_tcp.controlling_process(listener, pid)
    on_exit(fn -> Process.exit(pid, :kill) end)
  end

  defp quietly(fun) do
    {result, _log} = with_log(fun)
    result
  end

  defp get(target, path, headers \\ []), do: request(target, "GET", path, headers)

  defp request(target, method, path, headers) do
    {address, port} =
      case target do
        {:local, _} = local -> {local, 0}
        port -> {@loopback, port}
      end

    {:ok, socket} = :gen_tcp.connect(address, port, [:binary, active: false], @io_timeout)

    lines =
      [{"host", "localhost"}, {"connection", "close"}, {"content-length", "0"} | headers]
      |> Enum.map_join(fn {name, value} -> "#{name}: #{value}\r\n" end)

    :ok = :gen_tcp.send(socket, "#{method} #{path} HTTP/1.1\r\n#{lines}\r\n")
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
