defmodule Shuttle.OriginRouterTest do
  use ExUnit.Case, async: true

  import ExUnit.CaptureLog
  require Logger

  alias Shuttle.{OriginRouter, Remote}
  alias Shuttle.Test.{Env, ForwardStub, StubGetFileClient, StubPostClient}

  @remotes [%{name: "candide", url: "http://localhost:4001"}]

  defmodule AwayClient do
    def get(_url, _headers, _timeout), do: get(nil, nil)
    def get(_url, _timeout), do: {:error, {:failed_connect, []}}
  end

  defmodule ReadOnlyClient do
    def get(_url, _timeout), do: {:ok, "{}"}
  end

  describe "route/2" do
    test "nil/empty/local/own-host origins all route :local, quietly" do
      for origin <- [nil, "", "local", "laptop"] do
        assert OriginRouter.route(origin, own_host_id: "laptop", remotes: @remotes) == :local
      end
    end

    test "an origin matching a configured remote routes to it" do
      assert {:remote, %Remote{name: "candide"}} =
               OriginRouter.route("candide", own_host_id: "laptop", remotes: @remotes)
    end

    test "an explicit unknown origin is refused instead of selecting a local mirror" do
      assert {:error, {:unknown_origin, "stale-remote"}} =
               OriginRouter.route("stale-remote", own_host_id: "laptop", remotes: @remotes)

      assert OriginRouter.unknown_origin_message("stale-remote",
               own_host_id: "laptop",
               remotes: @remotes
             ) =~
               ~s(unknown origin "stale-remote": not in this daemon's fleet)
    end

    test "a matching local/known-remote origin never logs" do
      # The capture sees every process's logs, including concurrent async
      # tests', so only the lines this process emitted count: route/2 logs on
      # its caller. A control line logged here proves the filter sees them.
      own_pid = "pid=#{:erlang.pid_to_list(self())}"

      log =
        capture_log([format: "$metadata| $message\n", metadata: [:pid]], fn ->
          OriginRouter.route("candide", own_host_id: "laptop", remotes: @remotes)
          OriginRouter.route(nil, own_host_id: "laptop", remotes: @remotes)
          Logger.warning("origin-router-test control line")
        end)

      assert [control] =
               log |> String.split("\n", trim: true) |> Enum.filter(&(&1 =~ own_pid))

      assert control =~ "origin-router-test control line"
    end

    test "C6: routes through the same normalize_remotes primitive the registries use — a keyword-list remote entry resolves identically to a map one" do
      kw_remotes = [[name: "candide", url: "http://localhost:4001"]]

      assert {:remote, %Remote{name: "candide", url: "http://localhost:4001"}} =
               OriginRouter.route("candide", own_host_id: "laptop", remotes: kw_remotes)
    end
  end

  describe "ssh_destination/2" do
    test "nil, empty, local, or this daemon's own host id resolves to local nil" do
      for host <- [nil, "", "local", "laptop"] do
        assert OriginRouter.ssh_destination(host, own_host_id: "laptop", remotes: []) ==
                 {:ok, nil}
      end
    end

    test "returns the fleet ssh destination for a configured remote" do
      remotes = [%{name: "hub-a", port: 4001, ssh: "hub-a-login"}]

      assert OriginRouter.ssh_destination("hub-a", own_host_id: "laptop", remotes: remotes) ==
               {:ok, "hub-a-login"}
    end

    test "refuses a url-only remote that names no ssh destination" do
      remotes = [%{name: "hub-a", url: "https://hub-a.example.ts.net"}]

      assert {:error, reason} =
               OriginRouter.ssh_destination("hub-a", own_host_id: "laptop", remotes: remotes)

      assert reason =~ "no ssh path to hub-a"
      assert reason =~ "https://hub-a.example.ts.net"
    end

    test "refuses a host that is not in the fleet" do
      assert {:error, reason} =
               OriginRouter.ssh_destination("nowhere", own_host_id: "laptop", remotes: [])

      assert reason =~ "not in this host's fleet file"
    end
  end

  describe "a remote its polls cannot connect to" do
    setup do
      ForwardStub.stub_forward("candide", "http://localhost:4001", {:ok, 200, "text/plain", "hi"})
      {:remote, remote} = OriginRouter.route("candide", own_host_id: "laptop")

      Env.start_scoped!(
        {Shuttle.RemoteRegistry,
         name: nil,
         remotes: [remote],
         client: AwayClient,
         auto_poll: false,
         failure_threshold: 100}
      )

      {:ok, remote: remote}
    end

    test "a read fails at once, without a request", %{remote: remote} do
      # Nothing is known before the first poll, so the read is tried.
      assert {:forwarded, 200, "text/plain", "hi"} =
               OriginRouter.forward_get(remote, "/api/v1/transcript", %{})

      :ok = Shuttle.RemoteRegistry.poll_now()
      assert StubGetFileClient.last().url =~ "/api/v1/transcript"

      assert {:error, {:forward_failed, "candide", :away}} =
               OriginRouter.forward_get(remote, "/api/v1/version", %{})

      assert {:error, {:forward_failed, "candide", :away}} =
               OriginRouter.forward_file_get(remote, "/api/v1/file", %{}, [])

      assert StubGetFileClient.last().url =~ "/api/v1/transcript"
    end

    test "a write is tried all the same", %{remote: remote} do
      StubPostClient.start!()
      StubPostClient.set_response({:ok, 200, "{}"})
      Env.put_app_env(:write_forward_client, StubPostClient)
      :ok = Shuttle.RemoteRegistry.poll_now()

      assert {:forwarded, 200, "{}"} = OriginRouter.forward(remote, "/api/v1/kill", %{})
    end
  end
end
