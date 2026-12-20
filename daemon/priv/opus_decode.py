#!/usr/bin/env python3
"""Persistent 16 kHz mono Opus packet decoder for Shuttle's phone audio socket.

Speaks Erlang's `{:packet, 4}` framing over stdin/stdout (4-byte big-endian
length prefix per message):

  Startup:
    -> <<0x01>>                  decoder ready
    -> <<0x00, reason::binary>>  libopus unavailable (exits non-zero)

  Requests:
    <- <<0x01, packed::binary>>  packed `<<len::16-big, pkt::binary-size(len), ...>>`
    -> <<0x01, pcm::binary>>     decoded 16 kHz s16le mono PCM
    -> <<0x00, reason::binary>>  malformed frame or decode error

    <- <<0x02>>                  reset decoder state (OPUS_RESET_STATE)
    -> <<0x02>>                  reset acknowledged
"""

import array
import ctypes
import ctypes.util
import os
import struct
import sys

SAMPLE_RATE = 16000
CHANNELS = 1
# RFC 6716 maximum Opus packet duration is 120 ms (1,920 samples at 16 kHz).
MAX_FRAME_SAMPLES = 1920
OPUS_RESET_STATE = 4028


def load_libopus():
    override = os.environ.get("SHUTTLE_LIBOPUS")
    if override is not None:
        candidates = [override] if override else []
    else:
        candidates = [
            "libopus.so.0",
            "libopus.so",
            "libopus.0.dylib",
            "/opt/homebrew/lib/libopus.0.dylib",
            "/usr/local/lib/libopus.0.dylib",
            "libopus.dylib",
        ]
        found = ctypes.util.find_library("opus")
        if found and found not in candidates:
            candidates.append(found)

    last_err = "no libopus candidate found"
    for name in candidates:
        try:
            lib = ctypes.CDLL(name)
            lib.opus_decoder_create.argtypes = [
                ctypes.c_int32,
                ctypes.c_int,
                ctypes.POINTER(ctypes.c_int),
            ]
            lib.opus_decoder_create.restype = ctypes.c_void_p

            lib.opus_decode.argtypes = [
                ctypes.c_void_p,
                ctypes.c_char_p,
                ctypes.c_int32,
                ctypes.POINTER(ctypes.c_int16),
                ctypes.c_int,
                ctypes.c_int,
            ]
            lib.opus_decode.restype = ctypes.c_int

            lib.opus_decoder_ctl.argtypes = [ctypes.c_void_p, ctypes.c_int]
            lib.opus_decoder_ctl.restype = ctypes.c_int

            lib.opus_decoder_destroy.argtypes = [ctypes.c_void_p]
            lib.opus_decoder_destroy.restype = None
            return lib
        except (OSError, AttributeError) as exc:
            last_err = str(exc)
    raise RuntimeError(f"could not load libopus: {last_err}")


def read_exact(fd, size):
    chunks = []
    remaining = size
    while remaining > 0:
        data = os.read(fd, remaining)
        if not data:
            return None
        chunks.append(data)
        remaining -= len(data)
    return b"".join(chunks)


def write_frame(fd, payload):
    frame = struct.pack(">I", len(payload)) + payload
    view = memoryview(frame)
    written = 0
    while written < len(frame):
        n = os.write(fd, view[written:])
        if n <= 0:
            raise BrokenPipeError("short write on stdout")
        written += n


def main():
    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()

    try:
        lib = load_libopus()
    except Exception as exc:
        write_frame(stdout_fd, b"\x00" + str(exc).encode("utf-8"))
        return 1

    err = ctypes.c_int(0)
    decoder = lib.opus_decoder_create(SAMPLE_RATE, CHANNELS, ctypes.byref(err))
    if not decoder or err.value != 0:
        write_frame(
            stdout_fd,
            b"\x00" + f"opus_decoder_create failed: {err.value}".encode("utf-8"),
        )
        return 1

    pcm_buf = (ctypes.c_int16 * (MAX_FRAME_SAMPLES * CHANNELS))()
    needs_swap = sys.byteorder != "little"

    try:
        write_frame(stdout_fd, b"\x01")
        while True:
            header = read_exact(stdin_fd, 4)
            if header is None:
                return 0
            (msg_len,) = struct.unpack(">I", header)
            if msg_len == 0:
                continue
            body = read_exact(stdin_fd, msg_len)
            if body is None:
                return 0

            cmd = body[0]
            if cmd == 2:
                lib.opus_decoder_ctl(decoder, OPUS_RESET_STATE)
                write_frame(stdout_fd, b"\x02")
                continue

            if cmd != 1:
                write_frame(stdout_fd, b"\x00unknown command")
                continue

            payload = body[1:]
            offset = 0
            total = len(payload)
            out = bytearray()
            failed = None

            while offset < total:
                if offset + 2 > total:
                    failed = "truncated opus packet length"
                    break
                (pkt_len,) = struct.unpack_from(">H", payload, offset)
                offset += 2
                if pkt_len == 0 or offset + pkt_len > total:
                    failed = "invalid opus packet length"
                    break
                pkt = payload[offset : offset + pkt_len]
                offset += pkt_len

                decoded_samples = lib.opus_decode(
                    decoder, pkt, pkt_len, pcm_buf, MAX_FRAME_SAMPLES, 0
                )
                if decoded_samples < 0:
                    failed = f"opus_decode error {decoded_samples}"
                    break

                raw = ctypes.string_at(pcm_buf, decoded_samples * CHANNELS * 2)
                if needs_swap:
                    arr = array.array("h")
                    arr.frombytes(raw)
                    arr.byteswap()
                    raw = arr.tobytes()
                out.extend(raw)

            if failed is not None:
                write_frame(stdout_fd, b"\x00" + failed.encode("utf-8"))
            else:
                write_frame(stdout_fd, b"\x01" + bytes(out))
    except BrokenPipeError:
        return 0
    finally:
        lib.opus_decoder_destroy(decoder)


if __name__ == "__main__":
    raise SystemExit(main())
