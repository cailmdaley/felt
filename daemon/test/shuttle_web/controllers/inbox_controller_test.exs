defmodule ShuttleWeb.InboxControllerTest do
  @moduledoc "`POST /api/v1/inbox`: what a request must name before any inbox is touched."
  use ExUnit.Case, async: true
  import Shuttle.Test.ApiConn
  import Phoenix.ConnTest

  @endpoint ShuttleWeb.Endpoint

  defp inbox(params) do
    conn = post(api_conn(), "/api/v1/inbox", Jason.encode!(params))
    {conn.status, Jason.decode!(conn.resp_body)["error"]}
  end

  # A 502 says an owner could not be reached; no such owner exists.
  test "an origin outside the fleet is the caller's mistake" do
    assert {400, error} =
             inbox(%{"origin" => "nowhere", "fiber_id" => "a", "action" => "list"})

    assert error == Shuttle.OriginRouter.unknown_origin_message("nowhere")
  end

  test "a cancel names the message it cancels" do
    for id <- [nil, "", 7] do
      assert {400, "message_id is required to cancel"} =
               inbox(%{"fiber_id" => "a", "action" => "cancel", "message_id" => id})
    end
  end

  test "a request names its fiber" do
    assert {400, "fiber_id is required"} = inbox(%{"action" => "list"})
  end
end
