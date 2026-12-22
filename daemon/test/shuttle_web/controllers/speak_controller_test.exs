defmodule ShuttleWeb.SpeakControllerTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest

  @tag :tmp_dir
  test "a host without a player refuses a line instead of queueing it", %{tmp_dir: root} do
    Shuttle.Test.Env.put_env("PATH", root)

    params = %{"recorder" => Shuttle.Poller.own_host_id(), "text" => "a line nobody can hear"}
    conn = ShuttleWeb.SpeakController.create(build_conn(), params)

    assert %{"error" => error} = json_response(conn, 422)
    assert error =~ "needs a player"
  end
end
