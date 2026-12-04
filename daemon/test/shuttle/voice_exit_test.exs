defmodule Shuttle.VoiceExitTest do
  use ExUnit.Case, async: true
  alias Shuttle.Test.Env
  @moduletag :tmp_dir

  test "a helper port's normal exit does not stop Voice", %{tmp_dir: root} do
    Env.put_env("SHUTTLE_VOICE_FILE", Path.join(root, "voice.json"))
    Env.put_env("SHUTTLE_DATA_DIR", root)
    Env.put_app_env(:hark_dir, Path.join(root, "hark"))

    pid =
      Env.start_scoped!(
        {Shuttle.Voice,
         name: Module.concat(__MODULE__, "S#{System.unique_integer([:positive])}"),
         poll_ms: 60_000,
         reconcile: fn _enabled, _opts -> {:ok, %{available: true, capture: nil}} end}
      )

    send(pid, {:EXIT, :erlang.list_to_port(~c"#Port<0.1>"), :normal})
    :sys.get_state(pid)
    assert Process.alive?(pid)
    assert %{state: "off"} = Shuttle.Voice.snapshot()
  end
end
