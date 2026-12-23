defmodule Shuttle.PlayerTest do
  use ExUnit.Case, async: true
  alias Shuttle.Player
  @moduletag :tmp_dir

  setup %{tmp_dir: root} do
    bin = Path.join(root, "bin")
    File.mkdir_p!(bin)
    Shuttle.Test.Env.put_env("PATH", bin)
    Shuttle.Test.Env.put_env("PULSE_SERVER", nil)
    Shuttle.Test.Env.put_env("XDG_RUNTIME_DIR", root)

    script = fn name, body ->
      File.write!(Path.join(bin, name), "#!/bin/sh\n#{body}\n")
      File.chmod!(Path.join(bin, name), 0o755)
      Shuttle.Env.invalidate_executable(name)
    end

    linux = fn sink ->
      File.mkdir_p!(Path.join(root, "pulse"))
      File.write!(Path.join(root, "pulse/native"), "")
      script.("timeout", ~s(shift; exec "$@"))
      script.("pactl", ~s(echo "Server Name: x"; echo "Default Sink: #{sink}"))
      script.("paplay", ~s(echo "$@" > '#{root}/played'))
      script.("pocket-tts", "exit 0")
      script.("ffmpeg", "exit 0")
    end

    # A phone is connected to Rex unless a test says otherwise.
    Shuttle.Test.Env.put_env("SHUTTLE_REX_BIN", Path.join(bin, "rex"))

    rex = fn clients ->
      File.write!(
        Path.join(root, "clients"),
        Jason.encode!(%{"clients" => clients}) <> "\n"
      )

      script.("rex", "while read -r line; do echo \"$line\"; done < '#{root}/clients'")
    end

    rex.([%{"client_id" => "client:phone", "info" => %{"kind" => "app", "platform" => "ios"}}])

    %{script: script, linux: linux, rex: rex}
  end

  defp play(path) do
    port = Player.play(path)
    assert_receive {^port, {:exit_status, 0}}, 5_000
  end

  test "a host with neither player cannot speak" do
    refute Player.available?()
    refute Player.heard?()
  end

  test "Linux plays on the default speaker", %{linux: linux, tmp_dir: root} do
    linux.("rex_speaker")
    assert Player.available?()
    assert Player.heard?()
    play("/a/line.wav")
    assert File.read!(Path.join(root, "played")) =~ ~r{--device=rex_speaker /a/line\.wav$}m
  end

  test "Linux is not heard on the null sink a headless host keeps, or by a dead server",
       %{linux: linux, script: script} do
    linux.("auto_null")
    assert Player.available?()
    refute Player.heard?()

    script.("pactl", "echo 'Connection failure: Connection refused'; exit 1")
    refute Player.heard?()
  end

  test "Rex Speaker left behind by a phone that dropped off is not heard",
       %{linux: linux, rex: rex, script: script} do
    linux.("rex_speaker")
    cli = %{"client_id" => "client:cli", "info" => %{"kind" => "cli", "platform" => "linux"}}

    gone = %{
      "client_id" => "client:phone",
      "info" => %{"kind" => "app", "platform" => "ios"},
      "connection_state" => "disconnected"
    }

    rex.([cli, gone])
    assert Player.available?()
    refute Player.heard?()

    rex.([cli, %{gone | "connection_state" => "connected"}])
    assert Player.heard?()

    # A real speaker needs no phone.
    rex.([cli])
    linux.("alsa_output.usb")
    assert Player.heard?()

    # Rex not answering says nothing about who listens.
    linux.("rex_speaker")
    script.("rex", "exit 1")
    assert Player.heard?()
  end

  test "Linux without a sound server or the voices cannot speak", %{linux: linux, tmp_dir: root} do
    linux.("rex_speaker")

    for program <- ["pocket-tts", "ffmpeg"] do
      File.rm!(Path.join([root, "bin", program]))
      Shuttle.Env.invalidate_executable(program)
      refute Player.available?()
      linux.("rex_speaker")
    end

    File.rm!(Path.join(root, "pulse/native"))
    refute Player.available?()
  end

  test "afplay is always heard, and comes first", %{linux: linux, script: script, tmp_dir: root} do
    linux.("auto_null")
    script.("afplay", ~s(echo "$@" > '#{root}/played'))
    assert Player.available?()
    assert Player.heard?()
    play("/a/line.wav")
    assert File.read!(Path.join(root, "played")) == "/a/line.wav\n"
  end
end
