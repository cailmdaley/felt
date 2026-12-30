defmodule Shuttle.CrossingOutboxTest do
  use ExUnit.Case, async: true

  import ExUnit.CaptureLog
  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn

  alias Shuttle.CrossingOutbox
  alias Shuttle.Test.Env

  @endpoint ShuttleWeb.Endpoint

  defmodule SequencePostClient do
    def post_once(url, body, content_type, timeout) do
      agent = Shuttle.Env.app(:crossing_outbox_client_agent)

      Agent.get_and_update(agent, fn %{calls: calls, handler: handler} = state ->
        call = %{
          url: url,
          body: Jason.decode!(body),
          content_type: content_type,
          timeout: timeout,
          once: true
        }

        reply = handler.(call)
        {reply, %{state | calls: calls ++ [call]}}
      end)
    end
  end

  @doorway_url "https://mira-mac.tail1234.ts.net"

  setup do
    dir =
      Path.join(System.tmp_dir!(), "crossing-outbox-#{System.unique_integer([:positive])}")

    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf(dir) end)

    people_file = Path.join(dir, "people.json")

    File.write!(
      people_file,
      Jason.encode!(%{
        "owner" => ["alex@example.org"],
        "trusted" => [
          %{"name" => "mira", "logins" => ["mira@example.org"], "doorway" => @doorway_url}
        ]
      })
    )

    Env.put_env("SHUTTLE_PEOPLE_FILE", people_file)

    {:ok, client_agent} =
      Agent.start_link(fn -> %{calls: [], handler: fn _call -> {:error, :econnrefused} end} end)

    Env.put_app_env(:crossing_outbox_client_agent, client_agent)
    Env.put_app_env(:write_forward_client, SequencePostClient)

    outbox_dir = Path.join(dir, "outbox")
    {:ok, outbox} = start_outbox(outbox_dir)

    {:ok,
     dir: dir,
     outbox_dir: outbox_dir,
     people_file: people_file,
     outbox: outbox,
     client_agent: client_agent}
  end

  defp start_outbox(dir, opts \\ []) do
    opts = Keyword.merge([name: nil, dir: dir, auto_sweep: false], opts)
    {:ok, pid} = start_supervised({CrossingOutbox, opts}, id: make_ref())
    Env.put_server(CrossingOutbox, pid)
    {:ok, pid}
  end

  defp set_handler(agent, fun), do: Agent.update(agent, &%{&1 | handler: fun})
  defp recorded_calls(agent), do: Agent.get(agent, & &1.calls)

  defp cross(body), do: api_conn() |> post("/api/v1/crossing", Jason.encode!(body))

  defp msg_envelope(id, message_id, text, opts \\ []) do
    %{
      "id" => id,
      "to" => Keyword.get(opts, :to, "01KTCA2CWXBSNHETE66MXKPVE8"),
      "turn" => Keyword.get(opts, :turn, "ask"),
      "message_id" => message_id,
      "post" => %{"from" => "alex", "text" => text}
    }
  end

  test "queues agent messages when peer doorway is unreachable and flushes when peer comes online",
       %{client_agent: client_agent, outbox_dir: outbox_dir} do
    envelope = msg_envelope("01KTCA2CWXBSNHETE66MXKPVE1", "msg-1", "hello sleeping laptop")

    body =
      cross(%{"person" => "mira", "envelope" => envelope})
      |> json_response(202)

    assert %{
             "crossed" => true,
             "queued" => true,
             "queued_for_peer" => true,
             "status" => "queued_for_peer",
             "person" => "mira",
             "id" => "01KTCA2CWXBSNHETE66MXKPVE1",
             "message_id" => "msg-1",
             "detail" => detail
           } = body

    assert detail =~ "queued for mira"
    assert detail =~ "offline"

    assert [listed] = CrossingOutbox.list()
    assert listed["person"] == "mira"
    assert listed["message_id"] == "msg-1"
    assert listed["attempts"] == 1

    # Private permissions on directory and entry file.
    assert {:ok, %File.Stat{mode: dir_mode}} = File.stat(outbox_dir)
    assert Bitwise.band(dir_mode, 0o777) == 0o700
    [file] = File.ls!(outbox_dir)
    assert {:ok, %File.Stat{mode: file_mode}} = File.stat(Path.join(outbox_dir, file))
    assert Bitwise.band(file_mode, 0o777) == 0o600

    # Peer wakes up and accepts the crossing.
    set_handler(client_agent, fn _call ->
      {:ok, 202, Jason.encode!(%{"crossed" => true, "queued" => true, "status" => "queued"})}
    end)

    assert :ok = CrossingOutbox.flush_now()
    assert [] = CrossingOutbox.list()
    assert [] = File.ls!(outbox_dir)

    calls = recorded_calls(client_agent)
    assert length(calls) == 2
    assert Enum.at(calls, 1).url == @doorway_url <> "/api/v1/crossing/arrive"
    assert Enum.at(calls, 1).body == envelope

    # Second flush does nothing.
    assert :ok = CrossingOutbox.flush_now()
    assert length(recorded_calls(client_agent)) == 2
  end

  test "queues on timeout and 5xx from peer doorway, but never queues board posts", %{
    client_agent: client_agent
  } do
    set_handler(client_agent, fn _ -> {:error, :timeout} end)

    # Board post (no "to") is NOT queued so the CLI falls back to Git.
    board_post = %{
      "id" => "01KTCA2CWXBSNHETE66MXKPVE2",
      "post" => %{"from" => "alex", "text" => "board line"}
    }

    assert %{"error" => "crossing_unconfirmed"} =
             cross(%{"person" => "mira", "envelope" => board_post}) |> json_response(504)

    assert [] = CrossingOutbox.list()

    # Agent message on timeout IS queued.
    msg1 = msg_envelope("01KTCA2CWXBSNHETE66MXKPVE3", "msg-timeout", "timed out")

    assert %{"queued_for_peer" => true, "message_id" => "msg-timeout"} =
             cross(%{"person" => "mira", "envelope" => msg1}) |> json_response(202)

    # Agent message on 502 Bad Gateway from tailscale serve (peer daemon down) IS queued.
    set_handler(client_agent, fn _ -> {:ok, 502, "Bad Gateway"} end)
    msg2 = msg_envelope("01KTCA2CWXBSNHETE66MXKPVE4", "msg-502", "serve bad gateway")

    assert %{"queued_for_peer" => true, "message_id" => "msg-502"} =
             cross(%{"person" => "mira", "envelope" => msg2}) |> json_response(202)

    assert length(CrossingOutbox.list()) == 2
  end

  test "never queues 403/422 refusals or 3xx redirects", %{client_agent: client_agent} do
    msg = msg_envelope("01KTCA2CWXBSNHETE66MXKPVE5", "msg-refused", "not allowed")

    set_handler(client_agent, fn _ ->
      {:ok, 422, Jason.encode!(%{"error" => "refused", "message" => "fiber not shared"})}
    end)

    assert %{"error" => "refused", "message" => "fiber not shared"} =
             cross(%{"person" => "mira", "envelope" => msg}) |> json_response(422)

    set_handler(client_agent, fn _ ->
      {:ok, 403, Jason.encode!(%{"error" => "owner_only", "message" => "forbidden"})}
    end)

    assert %{"error" => "owner_only"} =
             cross(%{"person" => "mira", "envelope" => msg}) |> json_response(403)

    set_handler(client_agent, fn _ -> {:ok, 307, ""} end)

    assert %{"error" => "doorway_unreachable", "message" => message} =
             cross(%{"person" => "mira", "envelope" => msg}) |> json_response(502)

    assert message =~ "redirect (307)"
    assert [] = CrossingOutbox.list()
  end

  test "survives daemon restart and delivers queued crossings in FIFO order", %{
    outbox_dir: outbox_dir,
    outbox: outbox,
    client_agent: client_agent
  } do
    first = msg_envelope("01KTCA2CWXBSNHETE66MXKPVA1", "fifo-1", "first")
    second = msg_envelope("01KTCA2CWXBSNHETE66MXKPVA2", "fifo-2", "second")

    cross(%{"person" => "mira", "envelope" => first}) |> json_response(202)
    cross(%{"person" => "mira", "envelope" => second}) |> json_response(202)

    assert Enum.map(CrossingOutbox.list(), & &1["message_id"]) == ["fifo-1", "fifo-2"]

    # Simulate daemon restart against the same persistence directory.
    GenServer.stop(outbox)
    {:ok, _restarted} = start_outbox(outbox_dir)

    assert Enum.map(CrossingOutbox.list(), & &1["message_id"]) == ["fifo-1", "fifo-2"]

    set_handler(client_agent, fn _ ->
      {:ok, 202, Jason.encode!(%{"crossed" => true, "queued" => true})}
    end)

    assert :ok = CrossingOutbox.flush_now()
    assert [] = CrossingOutbox.list()

    delivered = client_agent |> recorded_calls() |> Enum.drop(2)
    assert Enum.map(delivered, & &1.body["message_id"]) == ["fifo-1", "fifo-2"]
  end

  test "deduplicates by message_id and envelope id, and rejects conflicting content", %{
    client_agent: client_agent
  } do
    env1 = msg_envelope("01KTCA2CWXBSNHETE66MXKPVB1", "idem-1", "same message")
    first = cross(%{"person" => "mira", "envelope" => env1}) |> json_response(202)
    refute Map.get(first, "duplicate")
    assert length(recorded_calls(client_agent)) == 1

    # Repeating with the same message_id (even a new ULID) deduplicates without re-dialing.
    env1_retry = msg_envelope("01KTCA2CWXBSNHETE66MXKPVB2", "idem-1", "same message")
    second = cross(%{"person" => "mira", "envelope" => env1_retry}) |> json_response(202)
    assert second["duplicate"] == true
    assert second["queued_for_peer"] == true
    assert length(recorded_calls(client_agent)) == 1
    assert length(CrossingOutbox.list()) == 1

    # Different text under the same message_id returns 409 conflict.
    conflict = msg_envelope("01KTCA2CWXBSNHETE66MXKPVB3", "idem-1", "different text")

    assert %{"error" => "message_id_conflict"} =
             cross(%{"person" => "mira", "envelope" => conflict}) |> json_response(409)

    assert length(recorded_calls(client_agent)) == 1

    # Envelope without message_id deduplicates by envelope id.
    no_mid = %{
      "id" => "01KTCA2CWXBSNHETE66MXKPVB4",
      "to" => "01KTCA2CWXBSNHETE66MXKPVE8",
      "post" => %{"from" => "alex", "text" => "by envelope id"}
    }

    assert %{"queued_for_peer" => true} =
             cross(%{"person" => "mira", "envelope" => no_mid}) |> json_response(202)

    assert %{"queued_for_peer" => true, "duplicate" => true} =
             cross(%{"person" => "mira", "envelope" => no_mid}) |> json_response(202)

    assert length(CrossingOutbox.list()) == 2
  end

  test "drops permanently refused entries during retry while keeping transient failures", %{
    client_agent: client_agent
  } do
    env1 = msg_envelope("01KTCA2CWXBSNHETE66MXKPVC1", "drop-422", "bad fiber")
    env2 = msg_envelope("01KTCA2CWXBSNHETE66MXKPVC2", "keep-next", "good fiber")

    cross(%{"person" => "mira", "envelope" => env1}) |> json_response(202)
    cross(%{"person" => "mira", "envelope" => env2}) |> json_response(202)

    # First retry returns 503 -> both remain queued.
    set_handler(client_agent, fn _ ->
      {:ok, 503, Jason.encode!(%{"error" => "booting"})}
    end)

    capture_log(fn ->
      assert :ok = CrossingOutbox.flush_now()
    end)

    assert [first | _] = CrossingOutbox.list()
    assert first["message_id"] == "drop-422"
    assert first["attempts"] == 2

    # Next retry refuses env1 with 422, then accepts env2 with 202.
    set_handler(client_agent, fn call ->
      case call.body["message_id"] do
        "drop-422" ->
          {:ok, 422, Jason.encode!(%{"error" => "refused", "message" => "no such fiber"})}

        "keep-next" ->
          {:ok, 202, Jason.encode!(%{"crossed" => true, "queued" => true})}
      end
    end)

    log =
      capture_log(fn ->
        assert :ok = CrossingOutbox.flush_now()
      end)

    assert log =~ "permanently refused drop-422"
    assert [] = CrossingOutbox.list()
  end

  test "expires queued entries older than retention window", %{
    outbox_dir: outbox_dir,
    outbox: outbox
  } do
    GenServer.stop(outbox)

    {:ok, clock_agent} = Agent.start_link(fn -> ~U[2026-12-01 00:00:00Z] end)
    clock = fn -> Agent.get(clock_agent, & &1) end

    {:ok, _} =
      start_outbox(outbox_dir,
        clock: clock,
        retention_seconds: 7 * 86_400
      )

    env = msg_envelope("01KTCA2CWXBSNHETE66MXKPVD1", "exp-1", "old message")
    cross(%{"person" => "mira", "envelope" => env}) |> json_response(202)
    assert length(CrossingOutbox.list()) == 1

    # Advance 8 days -> expired and removed on flush.
    Agent.update(clock_agent, fn t -> DateTime.add(t, 8 * 86_400, :second) end)

    log =
      capture_log(fn ->
        assert :ok = CrossingOutbox.flush_now()
      end)

    assert log =~ "expiring queued crossing exp-1"
    assert [] = CrossingOutbox.list()
    assert [] = File.ls!(outbox_dir)
  end

  test "auto_sweep retries on timer and delivers once peer doorway comes online", %{
    outbox_dir: outbox_dir,
    outbox: outbox,
    client_agent: client_agent
  } do
    GenServer.stop(outbox)

    {:ok, _} =
      start_outbox(outbox_dir,
        auto_sweep: true,
        sweep_interval_ms: 25,
        base_backoff_ms: 25,
        max_backoff_ms: 50
      )

    env = msg_envelope("01KTCA2CWXBSNHETE66MXKPVE9", "auto-1", "wait for wake")
    cross(%{"person" => "mira", "envelope" => env}) |> json_response(202)
    assert length(CrossingOutbox.list()) == 1

    set_handler(client_agent, fn _ ->
      {:ok, 202, Jason.encode!(%{"crossed" => true, "queued" => true})}
    end)

    assert eventually(fn -> CrossingOutbox.list() == [] end)
  end

  defp eventually(fun, attempts \\ 200)
  defp eventually(_fun, 0), do: false

  defp eventually(fun, attempts) do
    if fun.() do
      true
    else
      Process.sleep(15)
      eventually(fun, attempts - 1)
    end
  end
end
