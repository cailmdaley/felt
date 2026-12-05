defmodule Shuttle.Terminal.RexRealEndpointTest do
  # Real Rex: the status and if_idle stop that Shuttle.RexEndpoint relies on.
  use Shuttle.Test.RexRealCase, async: true

  test "a socket-only server reads local-only and stops if idle only once it holds no session",
       %{root: root} do
    Env.put_app_env(:os_type, {:unix, :linux})
    Env.put_app_env(:tailscale_socket, Path.join(root, "absent-tailscaled.sock"))

    assert {:ok, []} = Backend.list(@runner)

    assert %{state: "local_only", url: nil, detail: detail} = Shuttle.RexEndpoint.report()
    assert detail =~ "absent-tailscaled.sock"

    assert {:ok, %{"session_id" => sid}} =
             Rex.call(@runner, "session.create", %{"label" => "holds-the-server"})

    assert {:error, {_, held}} = Rex.call(@runner, "server.stop", %{"if_idle" => true})
    assert held =~ "session"
    assert {:ok, _} = Rex.whoami(@runner)

    assert {:ok, _} = Rex.call(@runner, "session.destroy", %{"session_id" => sid})
    assert {:ok, _} = Rex.call(@runner, "server.stop", %{"if_idle" => true})
    await(fn -> Rex.whoami(@runner) == {:error, :server_absent} end)
  end
end
