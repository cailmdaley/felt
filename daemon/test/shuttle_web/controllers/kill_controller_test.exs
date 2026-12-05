defmodule ShuttleWeb.KillControllerTest do
  @moduledoc """
  Wiring for `POST /api/v1/kill` and `GET /api/v1/terminals`. The kill
  behavior (stop + synchronous runtime teardown, idempotent no-session, no
  status write) is covered at the Poller layer (`PollerStopTest` "kill_session
  …") and through the API in `ApiContractTest`; here we pin the request guard
  and that a worker terminal on another host is reached through its owner.
  """
  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Phoenix.ConnTest

  alias Shuttle.Test.{ForwardStub, StubPostClient}

  @endpoint ShuttleWeb.Endpoint

  test "400 when neither fiber_id nor terminal is given" do
    conn = post(api_conn(), "/api/v1/kill", Jason.encode!(%{"origin" => "local"}))
    assert conn.status == 400
    assert %{"error" => _} = json_response(conn, 400)
  end

  test "a remote worker terminal is listed and killed by its owner" do
    ForwardStub.stub_forward(
      "edge",
      "http://edge.test",
      {:ok, 200, ~s({"terminal":"capture-1a2b3c4d","killed":true,"session":"capture-1a2b3c4d"})},
      StubPostClient
    )

    StubPostClient.set_get_response(
      {:ok, 200, ~s({"host":"edge","terminals":["capture-1a2b3c4d"]})}
    )

    conn = get(api_conn(), "/api/v1/terminals?origin=edge")
    assert %{"host" => "edge", "terminals" => ["capture-1a2b3c4d"]} = json_response(conn, 200)
    assert %{url: "http://edge.test/api/v1/terminals?"} = StubPostClient.last_get()

    body = Jason.encode!(%{terminal: "capture-1a2b3c4d", origin: "edge"})
    conn = post(api_conn(), "/api/v1/kill", body)
    assert %{"killed" => true, "session" => "capture-1a2b3c4d"} = json_response(conn, 200)

    assert %{url: "http://edge.test/api/v1/kill", body: forwarded} = StubPostClient.last()
    assert Jason.decode!(forwarded) == %{"terminal" => "capture-1a2b3c4d"}
  end
end
