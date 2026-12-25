defmodule ShuttleWeb.RehomeControllerTest do
  use ExUnit.Case, async: false
  import Shuttle.Test.ApiConn
  import Plug.Conn
  import Phoenix.ConnTest

  @endpoint ShuttleWeb.Endpoint

  defmodule FakeForwardClient do
    def post(url, body, _content_type, _timeout) do
      pid = Application.get_env(:shuttle, :rehome_test_pid)
      send(pid, {:forward_post, url, Jason.decode!(body)})

      case Application.get_env(:shuttle, :rehome_forward_handler) do
        fun when is_function(fun, 2) -> fun.(url, Jason.decode!(body))
        _ -> {:ok, 200, Jason.encode!(%{"ok" => true})}
      end
    end
  end

  setup do
    prev_pid = Application.get_env(:shuttle, :rehome_test_pid)
    prev_handler = Application.get_env(:shuttle, :rehome_forward_handler)

    Shuttle.Test.Env.put_app_env(:write_forward_client, FakeForwardClient)
    Application.put_env(:shuttle, :rehome_test_pid, self())

    on_exit(fn ->
      restore_env(:rehome_test_pid, prev_pid)
      restore_env(:rehome_forward_handler, prev_handler)
    end)

    :ok
  end

  defp restore_env(key, nil), do: Application.delete_env(:shuttle, key)
  defp restore_env(key, val), do: Application.put_env(:shuttle, key, val)

  defp post_rehome(body) do
    api_conn()
    |> put_req_header("content-type", "application/json")
    |> post("/api/v1/rehome", Jason.encode!(body))
  end

  test "rejects missing fiber or unknown target_host" do
    conn = post_rehome(%{"target_host" => "remote-hub"})
    assert conn.status == 400

    conn = post_rehome(%{"fiber" => "felt", "target_host" => "nonexistent-host"})
    assert conn.status == 400
    assert Jason.decode!(conn.resp_body)["error"] =~ "unknown origin"
  end

  test "succeeds with warning when previous host is unreachable" do
    Application.put_env(:shuttle, :rehome_forward_handler, fn url, body ->
      cond do
        String.contains?(url, "dead-cluster") ->
          {:error, :econnrefused}

        String.contains?(url, "remote-hub") and body["phase"] == "takeover" ->
          {:ok, 200,
           Jason.encode!(%{
             "ok" => true,
             "host" => "remote-hub",
             "fiber" => "felt",
             "uid" => "01FELT",
             "project_dir" => "/home/me/felt"
           })}

        true ->
          {:ok, 200, Jason.encode!(%{"ok" => true})}
      end
    end)

    Shuttle.Test.Env.put_app_env(:remotes, [
      %Shuttle.Remote{name: "remote-hub", url: "http://remote-hub.local:4000"},
      %Shuttle.Remote{name: "dead-cluster", url: "http://dead-cluster.local:4000"}
    ])

    conn =
      post_rehome(%{
        "fiber" => "felt",
        "origin" => "dead-cluster",
        "target_host" => "remote-hub",
        "project_dir" => "/home/me/felt"
      })

    assert conn.status == 200
    body = Jason.decode!(conn.resp_body)
    assert body["ok"] == true
    assert body["host"] == "remote-hub"
    assert body["from_host"] == "dead-cluster"
    assert body["previous_host_released"] == false
    assert body["previous_host_warning"] =~ "dead-cluster was unreachable"
  end

  # 25 Dec 2026: candide's daemon was restarting while four fibers moved away. It
  # came back with its old copies and started two of them a second time.
  test "a previous host that was down is asked again until it lets go, unless the fiber moved on" do
    Shuttle.Test.Env.put_app_env(:release_retry_ms, 10)

    Shuttle.Test.Env.put_app_env(:remotes, [
      %Shuttle.Remote{name: "remote-hub", url: "http://remote-hub.local:4000"},
      %Shuttle.Remote{name: "source-host", url: "http://source-host.local:4000"}
    ])

    for {owner, releases} <- [{"remote-hub", 3}, {"third-host", 1}] do
      {:ok, asked} = Agent.start_link(fn -> 0 end)
      test = self()

      Application.put_env(:shuttle, :rehome_forward_handler, fn url, body ->
        case {URI.parse(url).host, body["phase"]} do
          {"source-host.local", "release"} ->
            if Agent.get_and_update(asked, &{&1 + 1, &1 + 1}) < 3,
              do: {:error, :econnrefused},
              else: {:ok, 200, ~s({"ok":true})}

          {"remote-hub.local", "takeover"} ->
            {:ok, 200, ~s({"ok":true,"host":"remote-hub","fiber":"felt","uid":"01FELT"})}

          {"remote-hub.local", "export"} ->
            send(test, {:owner_read, owner})
            document = "---\nname: Felt\nshuttle:\n  host: #{owner}\n---\n"
            {:ok, 200, Jason.encode!(%{"ok" => true, "document" => document})}

          _ ->
            {:error, :econnrefused}
        end
      end)

      conn =
        post_rehome(%{
          "fiber" => "felt",
          "origin" => "source-host",
          "target_host" => "remote-hub"
        })

      assert Jason.decode!(conn.resp_body)["previous_host_released"] == false
      assert_receive {:owner_read, ^owner}, 5_000

      Shuttle.Test.PollerCase.assert_eventually(fn ->
        assert Agent.get(asked, & &1) == releases
      end)

      Process.sleep(60)
      assert Agent.get(asked, & &1) == releases
    end
  end

  test "fails without touching origin when destination takeover fails" do
    Application.put_env(:shuttle, :rehome_forward_handler, fn url, body ->
      cond do
        String.contains?(url, "remote-hub") and body["phase"] == "takeover" ->
          {:ok, 422,
           Jason.encode!(%{
             "ok" => false,
             "reason" => "project_dir_invalid",
             "needs" => "project_dir",
             "host" => "remote-hub",
             "error" => "project_dir does not exist"
           })}

        String.contains?(url, "source-host") and body["phase"] == "export" ->
          {:ok, 200,
           Jason.encode!(%{
             "ok" => true,
             "document" => "---\nname: Felt\n---\n",
             "uid" => "01FELT",
             "fiber_path" => "felt"
           })}

        true ->
          {:ok, 200, Jason.encode!(%{"ok" => true})}
      end
    end)

    Shuttle.Test.Env.put_app_env(:remotes, [
      %Shuttle.Remote{name: "remote-hub", url: "http://remote-hub.local:4000"},
      %Shuttle.Remote{name: "source-host", url: "http://source-host.local:4000"}
    ])

    conn =
      post_rehome(%{
        "fiber" => "felt",
        "origin" => "source-host",
        "target_host" => "remote-hub",
        "project_dir" => "/missing"
      })

    assert conn.status == 422
    body = Jason.decode!(conn.resp_body)
    assert body["needs"] == "project_dir"

    # Must NEVER have sent phase: "release" to source-host.
    refute_received {:forward_post, "http://source-host.local:4000/api/v1/rehome",
                     %{"phase" => "release"}}
  end

  # The target answers the takeover with nothing (`:timeout`), or says its own
  # Poller did not (503). `target_copy_host` is who its copy names afterwards.
  defp move_with_lost_takeover(takeover_answer, target_copy_host) do
    Application.put_env(:shuttle, :rehome_forward_handler, fn url, body ->
      document = fn host ->
        "---\nname: Felt\nshuttle:\n  host: #{host}\n  project_dir: /home/me/felt\n---\n"
      end

      export = fn host ->
        {:ok, 200,
         Jason.encode!(%{
           "ok" => true,
           "document" => document.(host),
           "uid" => "01FELT",
           "fiber_path" => "felt"
         })}
      end

      case {URI.parse(url).host, body["phase"]} do
        {"remote-hub.local", "takeover"} -> takeover_answer
        {"remote-hub.local", "export"} -> export.(target_copy_host)
        {"source-host.local", "export"} -> export.("source-host")
        {"source-host.local", "release"} -> {:ok, 200, Jason.encode!(%{"ok" => true})}
      end
    end)

    Shuttle.Test.Env.put_app_env(:remotes, [
      %Shuttle.Remote{name: "remote-hub", url: "http://remote-hub.local:4000"},
      %Shuttle.Remote{name: "source-host", url: "http://source-host.local:4000"}
    ])

    conn =
      post_rehome(%{"fiber" => "felt", "origin" => "source-host", "target_host" => "remote-hub"})

    {conn.status, Jason.decode!(conn.resp_body)}
  end

  @busy_poller {:ok, 503, ~s({"ok":false,"retryable":true,"error":"outcome unknown"})}

  # Catches: two owners. The target wrote the move, its answer was lost, and the
  # previous host was never told to let go.
  test "a takeover that landed without an answer still releases the previous host" do
    for answer <- [{:error, :timeout}, @busy_poller] do
      assert {200, body} = move_with_lost_takeover(answer, "remote-hub")
      assert %{"previous_host_released" => true, "project_dir" => "/home/me/felt"} = body

      assert_received {:forward_post, "http://source-host.local:4000/api/v1/rehome",
                       %{"phase" => "release", "fiber" => "01FELT", "target_host" => "remote-hub"}}
    end
  end

  # Catches: releasing on a guess, which would leave no owner at all.
  test "a takeover nothing confirms releases nobody and says to send it again" do
    for answer <- [{:error, :timeout}, @busy_poller] do
      assert {504, body} = move_with_lost_takeover(answer, "source-host")
      assert %{"ok" => false, "reason" => "takeover_unconfirmed", "retryable" => true} = body
      assert body["error"] =~ "Send the same move again"
      refute_received {:forward_post, _, %{"phase" => "release"}}
    end
  end

  defmodule FakeCLIRunner do
    def cmd(_exe, args, opts) do
      send(Application.get_env(:shuttle, :rehome_test_pid), {:cli_args, args, opts})
      {"set host for 01U → host-b\n", 0}
    end
  end

  test "Shuttle.CLI.run_lifecycle passes --local and SHUTTLE_DAEMON_CALL" do
    assert {:ok, _} =
             Shuttle.CLI.run_lifecycle("set-host", "01U", ["host-b"],
               felt_store: "/tmp/store",
               runner: FakeCLIRunner
             )

    assert_received {:cli_args, ["-C", "/tmp/store", "set-host", "01U", "host-b", "--local"],
                     opts}

    assert {"SHUTTLE_DAEMON_CALL", "1"} in Keyword.get(opts, :env, [])
  end
end
