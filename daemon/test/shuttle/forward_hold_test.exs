defmodule Shuttle.ForwardHoldTest do
  use ExUnit.Case, async: true

  import Phoenix.ConnTest
  import Shuttle.Test.ApiConn

  alias Shuttle.ForwardHold
  alias Shuttle.Test.Env

  @endpoint ShuttleWeb.Endpoint

  defmodule SequencePostClient do
    @behaviour Shuttle.RemoteRegistry.Client

    def get(_url, _timeout), do: {:error, :not_implemented}
    def get_file(_url, _timeout), do: {:error, :not_implemented}

    def post(url, body, content_type, timeout) do
      agent = Shuttle.Env.app(:forward_hold_client_agent)

      Agent.get_and_update(agent, fn %{calls: calls, handler: handler} = state ->
        call = %{
          url: url,
          body: Jason.decode!(body),
          content_type: content_type,
          timeout: timeout
        }

        {reply, next_handler} = handler.(call)
        {reply, %{state | calls: calls ++ [call], handler: next_handler}}
      end)
    end
  end

  setup do
    dir =
      Path.join(System.tmp_dir!(), "shuttle-forward-hold-#{System.unique_integer([:positive])}")

    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf(dir) end)

    {:ok, client_agent} =
      Agent.start_link(fn ->
        %{calls: [], handler: fn _call -> {{:error, :econnrefused}, nil} end}
      end)

    Env.put_app_env(:forward_hold_client_agent, client_agent)
    set_handler(client_agent, fn _ -> {:error, :econnrefused} end)

    Env.put_app_env(:remotes, [%{name: "sleepy", url: "http://sleepy.test"}])
    Env.put_app_env(:write_forward_client, SequencePostClient)

    {:ok, hold} = start_hold(dir)
    {:ok, dir: dir, hold: hold, client_agent: client_agent}
  end

  defp start_hold(dir, opts \\ []) do
    opts = Keyword.merge([name: nil, dir: dir, auto_sweep: false], opts)
    {:ok, pid} = start_supervised({ForwardHold, opts}, id: make_ref())
    Env.put_server(ForwardHold, pid)
    {:ok, pid}
  end

  defp set_handler(agent, fun) do
    Agent.update(agent, fn state ->
      %{state | handler: fn call -> {fun.(call), state.handler} end}
    end)

    # Keep the handler sticky across calls.
    Agent.update(agent, fn state ->
      sticky = fn call -> {fun.(call), nil} end
      %{state | handler: wrap_sticky(fun, sticky)}
    end)
  end

  defp wrap_sticky(fun, _sticky) do
    fn call -> {fun.(call), wrap_sticky(fun, nil)} end
  end

  defp recorded_calls(agent) do
    Agent.get(agent, & &1.calls)
  end

  defp deliver(params) do
    post(api_conn(), "/api/v1/deliver", Jason.encode!(params))
  end

  defp inbox(params) do
    post(api_conn(), "/api/v1/inbox", Jason.encode!(params))
  end

  test "holds unreachable message durably, mints message_id, and delivers once when host returns",
       %{client_agent: client_agent} do
    body =
      deliver(%{
        "fiber_id" => "life/vizier/morning-post",
        "origin" => "sleepy",
        "text" => "archive those two emails",
        "from" => "human",
        "resume_mode" => "previous"
      })
      |> json_response(202)

    assert %{
             "delivery" => "held",
             "delivered" => false,
             "queued" => true,
             "held" => true,
             "status" => "held_for_host",
             "reason" => "host_unreachable",
             "origin" => "sleepy",
             "fiber_id" => "life/vizier/morning-post",
             "message_id" => minted_id,
             "detail" => detail
           } = body

    assert is_binary(minted_id) and String.starts_with?(minted_id, "deliver-")
    assert detail =~ "sleepy"

    # Listed via POST /api/v1/inbox action=held
    assert %{"entries" => [listed]} = inbox(%{"action" => "held"}) |> json_response(200)
    assert listed["message_id"] == minted_id
    assert listed["origin"] == "sleepy"
    assert listed["fiber_id"] == "life/vizier/morning-post"
    assert listed["from"] == "human"
    assert listed["text"] == "archive those two emails"

    # Now sleepy wakes up and accepts the delivery
    set_handler(client_agent, fn _call ->
      {:ok, 200, Jason.encode!(%{"delivery" => "input", "delivered" => true})}
    end)

    assert :ok = ForwardHold.flush_now()
    assert [] = ForwardHold.list()

    # Delivered with the exact same minted message_id, from: "human", and resume_mode: "previous"
    calls = recorded_calls(client_agent)
    assert length(calls) == 2
    assert Enum.at(calls, 0).body["message_id"] == minted_id
    assert Enum.at(calls, 1).body["message_id"] == minted_id
    assert Enum.at(calls, 1).body["from"] == "human"
    assert Enum.at(calls, 1).body["resume_mode"] == "previous"
    assert Enum.at(calls, 1).body["text"] == "archive those two emails"

    # Second flush sends nothing more
    assert :ok = ForwardHold.flush_now()
    assert length(recorded_calls(client_agent)) == 2
  end

  test "survives daemon restart and delivers both human and agent messages in order", %{
    dir: dir,
    hold: hold,
    client_agent: client_agent
  } do
    deliver(%{
      "fiber_id" => "life/vizier/morning-post",
      "origin" => "sleepy",
      "text" => "Cail's reply",
      "from" => "human",
      "message_id" => "human-msg-1"
    })
    |> json_response(202)

    deliver(%{
      "fiber_id" => "work/task",
      "origin" => "sleepy",
      "text" => "agent check-in",
      "from" => "duet",
      "reply_to" => "Cail with shuttle post",
      "context_only" => true,
      "turn" => "ask",
      "not_before" => "2026-12-28T09:00:00Z",
      "message_id" => "agent-msg-2"
    })
    |> json_response(202)

    assert length(ForwardHold.list()) == 2

    # Simulate daemon restart: stop the old ForwardHold and start a fresh one on the same dir
    GenServer.stop(hold)
    {:ok, _restarted} = start_hold(dir)

    entries = ForwardHold.list()
    assert Enum.map(entries, & &1["message_id"]) == ["human-msg-1", "agent-msg-2"]

    set_handler(client_agent, fn _call ->
      {:ok, 202,
       Jason.encode!(%{"delivery" => "context", "queued" => true, "delivered" => false})}
    end)

    assert :ok = ForwardHold.flush_now()
    assert [] = ForwardHold.list()

    delivered =
      client_agent
      |> recorded_calls()
      |> Enum.drop(2)

    assert Enum.map(delivered, & &1.body["message_id"]) == ["human-msg-1", "agent-msg-2"]
    assert Enum.at(delivered, 0).body["from"] == "human"
    assert Enum.at(delivered, 1).body["from"] == "duet"
    assert Enum.at(delivered, 1).body["reply_to"] == "Cail with shuttle post"
    assert Enum.at(delivered, 1).body["turn"] == "ask"
    assert Enum.at(delivered, 1).body["not_before"] == "2026-12-28T09:00:00Z"
  end

  test "idempotent repeat of the same message_id while held does not re-dial or duplicate, and conflicts return 409",
       %{client_agent: client_agent} do
    req = %{
      "fiber_id" => "life/vizier/morning-post",
      "origin" => "sleepy",
      "text" => "same text",
      "from" => "human",
      "message_id" => "idem-1"
    }

    first = deliver(req) |> json_response(202)
    refute Map.get(first, "duplicate")
    assert length(recorded_calls(client_agent)) == 1

    # Repeating the same message_id while held answers 202 duplicate: true without hitting the network
    second = deliver(req) |> json_response(202)
    assert second["duplicate"] == true
    assert second["status"] == "held_for_host"
    assert second["message_id"] == "idem-1"
    assert length(recorded_calls(client_agent)) == 1
    assert length(ForwardHold.list()) == 1

    # Different text with the same held message_id returns 409 message_id_conflict
    conflict =
      deliver(Map.put(req, "text", "different text"))
      |> json_response(409)

    assert conflict["error"] == "message_id_conflict"
    assert length(recorded_calls(client_agent)) == 1
  end

  test "cancelling a held message removes it so it is never delivered", %{
    client_agent: client_agent
  } do
    deliver(%{
      "fiber_id" => "life/vizier/morning-post",
      "origin" => "sleepy",
      "text" => "cancel me",
      "from" => "human",
      "message_id" => "cancel-1"
    })
    |> json_response(202)

    assert %{"cancelled" => "cancel-1"} =
             inbox(%{"action" => "cancel_held", "message_id" => "cancel-1"})
             |> json_response(200)

    assert %{"entries" => []} = inbox(%{"action" => "held"}) |> json_response(200)

    assert %{"error" => _} =
             inbox(%{"action" => "cancel_held", "message_id" => "cancel-1"})
             |> json_response(404)

    set_handler(client_agent, fn _call ->
      {:ok, 200, Jason.encode!(%{"delivered" => true})}
    end)

    assert :ok = ForwardHold.flush_now()
    # Only the initial failed forward attempt happened; nothing after cancel
    assert length(recorded_calls(client_agent)) == 1
  end

  test "permanent 4xx refusal drops the held entry while transient 5xx keeps it held", %{
    client_agent: client_agent
  } do
    deliver(%{
      "fiber_id" => "tests/vanished",
      "origin" => "sleepy",
      "text" => "gone",
      "message_id" => "perm-404"
    })
    |> json_response(202)

    set_handler(client_agent, fn _call ->
      {:ok, 503, Jason.encode!(%{"error" => "booting"})}
    end)

    assert :ok = ForwardHold.flush_now()
    assert [still_held] = ForwardHold.list()
    assert still_held["attempts"] == 2
    assert still_held["last_error"] =~ "HTTP 503"

    set_handler(client_agent, fn _call ->
      {:ok, 404, Jason.encode!(%{"error" => "fiber not found"})}
    end)

    assert :ok = ForwardHold.flush_now()
    assert [] = ForwardHold.list()
  end

  test "non-queueable requests do not hold and still return 502" do
    non_queueable = [
      %{"fiber_id" => "f/1", "origin" => "sleepy", "text" => "hi", "live_input" => true},
      %{"fiber_id" => "f/1", "origin" => "sleepy", "text" => "hi", "resume_mode" => "fresh"},
      %{
        "fiber_id" => "f/1",
        "origin" => "sleepy",
        "notify_when_idle" => true,
        "message_id" => "sub-1"
      },
      %{
        "fiber_id" => "f/1",
        "origin" => "sleepy",
        "text" => "hi",
        "attachments" => [%{"name" => "a.txt", "data" => "YQ=="}]
      },
      %{
        "fiber_id" => "f/1",
        "origin" => "sleepy",
        "text" => "closed",
        "thread_signal" => %{"uid" => "u1", "verb" => "closed", "stamp" => "t", "owner" => "h"}
      }
    ]

    for req <- non_queueable do
      body = deliver(req) |> json_response(502)
      assert body["reason"] == "forward_failed"
    end

    assert [] = ForwardHold.list()
  end

  test "inbox action=held filters by origin and fiber_id" do
    Env.put_app_env(:remotes, [
      %{name: "sleepy", url: "http://sleepy.test"},
      %{name: "other", url: "http://other.test"}
    ])

    deliver(%{
      "fiber_id" => "a/one",
      "origin" => "sleepy",
      "text" => "one",
      "message_id" => "m-1"
    })
    |> json_response(202)

    deliver(%{
      "fiber_id" => "a/two",
      "origin" => "sleepy",
      "text" => "two",
      "message_id" => "m-2"
    })
    |> json_response(202)

    assert %{"entries" => [only]} =
             inbox(%{"action" => "held", "origin" => "sleepy", "fiber_id" => "a/two"})
             |> json_response(200)

    assert only["message_id"] == "m-2"

    assert %{"entries" => []} =
             inbox(%{"action" => "held", "origin" => "other"}) |> json_response(200)
  end
end
