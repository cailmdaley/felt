defmodule Shuttle.FiberDocumentsTimeoutTest do
  @moduledoc "A store listing the runner killed is reported, not started again."
  use ExUnit.Case, async: true

  alias Shuttle.Test.{Env, FakeCli}

  @moduletag :tmp_dir
  @moduletag :timing

  test "a listing that timed out runs once", %{tmp_dir: store} do
    log = Path.join(store, "runs")
    File.write!(log, "")

    FakeCli.install!(%{"felt" => "#!/bin/sh\necho run >> \"$FELT_RUNS\"\nexec sleep 30\n"})
    Env.put_env("FELT_RUNS", log)
    Env.put_app_env(:cmd_timeout_ms, 300)

    assert {:error, [%{felt_store: ^store, status: :timeout, error: error}]} =
             Shuttle.FiberDocuments.list(felt_stores: [store])

    assert error =~ "timed out after 300ms"
    assert log |> File.read!() |> String.split() |> length() < 2
  end
end
