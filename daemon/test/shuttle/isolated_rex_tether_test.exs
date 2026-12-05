defmodule Shuttle.IsolatedRexTetherTest do
  # A killed `mix test` run left its IsolatedRex servers running for weeks:
  # the server outlived the VM that started it. Its tether is the port's stdin,
  # which closes the same way whether the owner process or the whole VM dies.
  use ExUnit.Case, async: true

  alias Shuttle.Test.IsolatedRex

  test "a test server stops when the process that started it is killed" do
    # A duration no other process on the host is sleeping, to find the server by.
    command = "sleep #{600_000 + System.unique_integer([:positive])}"
    parent = self()

    owner =
      spawn(fn ->
        send(parent, {:stopped, IsolatedRex.run_server(["/bin/sh", "-c", "exec " <> command])})
        Process.sleep(:infinity)
      end)

    assert_receive {:stopped, {stopped, reported}}
    IsolatedRex.await(fn -> server(command) != nil end)
    pid = server(command)
    assert pid == to_string(reported)

    Process.exit(owner, :kill)
    stopped.()
    refute IsolatedRex.os_process_alive?(pid)
    assert server(command) == nil
  end

  defp server(command) do
    case System.cmd("pgrep", ["-fx", command]) do
      {out, 0} -> out |> String.split() |> List.first()
      {_, 1} -> nil
    end
  end
end
