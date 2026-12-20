defmodule Shuttle.OpusDecoderTest do
  use ExUnit.Case, async: true

  alias Shuttle.OpusDecoder

  # Encode a 100 ms 16 kHz mono 440 Hz tone into 5 packed 20 ms Opus packets
  # using the host's libopus so tests exercise real Opus bitstreams.
  defp encode_packed_tone_100ms do
    script = """
    import ctypes, ctypes.util, math, struct, sys

    for name in ["libopus.so.0", "libopus.so", "libopus.0.dylib",
                 "/opt/homebrew/lib/libopus.0.dylib", "/usr/local/lib/libopus.0.dylib",
                 ctypes.util.find_library("opus")]:
        if not name:
            continue
        try:
            lib = ctypes.CDLL(name)
            break
        except OSError:
            lib = None
    assert lib is not None, "libopus not available"

    lib.opus_encoder_create.argtypes = [ctypes.c_int32, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
    lib.opus_encoder_create.restype = ctypes.c_void_p
    lib.opus_encode.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int16), ctypes.c_int, ctypes.c_char_p, ctypes.c_int32]
    lib.opus_encode.restype = ctypes.c_int32
    lib.opus_encoder_destroy.argtypes = [ctypes.c_void_p]

    err = ctypes.c_int(0)
    enc = lib.opus_encoder_create(16000, 1, 2048, ctypes.byref(err))
    assert enc and err.value == 0

    out_buf = ctypes.create_string_buffer(4000)
    packed = bytearray()
    for frame_idx in range(5):
        samples = (ctypes.c_int16 * 320)()
        for i in range(320):
            n = frame_idx * 320 + i
            samples[i] = int(round(12000 * math.sin(2 * math.pi * 440 * n / 16000)))
        nb = lib.opus_encode(enc, samples, 320, out_buf, 4000)
        assert nb > 0
        packed.extend(struct.pack(">H", nb))
        packed.extend(out_buf.raw[:nb])

    lib.opus_encoder_destroy(enc)
    sys.stdout.buffer.write(packed)
    """

    {packed, 0} = System.cmd("python3", ["-c", script])
    packed
  end

  test "decodes real packed 16 kHz mono Opus frames into 100 ms s16le PCM and survives reset and bad frames" do
    assert OpusDecoder.available?()
    assert {:ok, decoder} = OpusDecoder.open()

    packed = encode_packed_tone_100ms()
    # 100 ms compressed is far smaller than 3,200 bytes raw PCM.
    assert byte_size(packed) < 1_000

    assert {:ok, pcm} = OpusDecoder.decode(decoder, packed)
    # 5 × 20 ms at 16 kHz s16le mono = 1,600 samples = 3,200 bytes.
    assert byte_size(pcm) == 3_200

    # Decoded signal carries substantial non-zero energy (the 440 Hz tone).
    samples = for <<s::signed-little-16 <- pcm>>, do: s
    peak = Enum.max(Enum.map(samples, &abs/1))
    assert peak > 5_000

    # Malformed frame returns an error without crashing the persistent port.
    assert {:error, {:decode_failed, _}} = OpusDecoder.decode(decoder, <<0, 5, 1, 2>>)

    # Reset succeeds and subsequent decoding still works cleanly.
    assert :ok = OpusDecoder.reset(decoder)
    assert {:ok, pcm2} = OpusDecoder.decode(decoder, packed)
    assert byte_size(pcm2) == 3_200

    assert :ok = OpusDecoder.close(decoder)
    assert :ok = OpusDecoder.close(decoder)
  end

  test "returns an error cleanly when libopus cannot be loaded" do
    assert {:error, {:unavailable, reason}} =
             OpusDecoder.open(env: [{~c"SHUTTLE_LIBOPUS", ~c"/nonexistent/libopus.so.999"}])

    assert is_binary(reason)
    assert reason =~ "libopus"
  end

  test "returns an error when python3 executable is missing" do
    assert {:error, :python_not_found} = OpusDecoder.open(python: "")
  end
end
