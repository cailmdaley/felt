defmodule ShuttleWeb.PhoneAudioSocket do
  @moduledoc """
  Relays a phone's microphone into the live `phone` recording.

  The browser sends binary frames of either raw s16le 16 kHz mono PCM (default)
  or packed 16 kHz mono Opus packets (when `codec=opus` is negotiated); this
  process writes s16le 16 kHz mono PCM into hark's Unix socket
  (`Shuttle.Recorder.phone_socket/1`). Nothing is buffered. hark places phone
  audio on its own wall clock and pads any gap with silence, so audio replayed
  late would be counted twice and shift every later timestamp. Until hark's
  socket accepts a connection (it binds once its models load), frames are
  discarded and a connect is retried every `retry_ms`.

  To save mobile data during silence, the client may gate silent intervals and
  send `{"type":"silence","pre_roll_ms":400}` followed by periodic
  `{"type":"keepalive"}` frames. While silent, this process synthesizes 100 ms
  chunks of 16 kHz s16le zero samples (3,200 bytes) directly into hark's local
  Unix socket so hark's timeline stays continuous with ~0 bytes/sec over the
  network. Waiting `pre_roll_ms` before the first synthetic silence chunk
  offsets the pre-roll flushed when speech resumes, keeping wall-clock drift at
  zero.

  The socket is bound to one recording: the page passes that recording's launch id
  (`launch`), and a different recording is refused or, mid-stream, ends this
  socket, so a reconnect never lands in another recording. Without a `launch`,
  any live phone recording is fed.

  The page learns what is happening from small JSON text frames:

    * `{"state":"waiting","reason":…}` — no hark socket yet; audio is dropped;
    * `{"state":"connected"}` (or `{"state":"connected","codec":"opus"|"pcm"}`
      when `codec=opus` was requested) — audio reaches hark;
    * `{"state":"refused","reason":…}` — there is no phone recording to feed;
    * `{"state":"ended","reason":…}` — the recording stopped or failed;
    * `{"state":"replaced","reason":…}` — hark took another sender.

  Each terminal state is followed by a close whose code names it (see
  `close_code/1`) and whose reason is the frame's, cut to the 123 bytes a close
  frame holds. hark keeps one sender: when it closes our socket while the same
  recording is still live, another sender replaced this one, and the relay
  closes rather than reconnecting, which would steal the socket back.
  """

  @behaviour WebSock

  alias Shuttle.OpusDecoder

  @retry_ms 500
  @connect_timeout_ms 1_000
  @send_timeout_ms 5_000
  @silence_interval_ms 100
  @max_pre_roll_ms 2_000
  # 100 ms of 16 kHz s16le mono silence (1,600 samples * 2 bytes).
  @silence_chunk :binary.copy(<<0>>, 3_200)
  # RFC 6455: a close frame's payload is at most 125 bytes, two of them the code.
  @close_reason_bytes 123

  @close_codes %{refused: 4404, ended: 4410, replaced: 4409, failed: 4500}

  # The WebSocket close code for a terminal relay state.
  @spec close_code(:refused | :ended | :replaced | :failed) :: pos_integer()
  defp close_code(state), do: Map.fetch!(@close_codes, state)

  @doc "`reason` cut to at most `bytes` bytes without splitting a character."
  @spec truncate_utf8(String.t(), non_neg_integer()) :: String.t()
  def truncate_utf8(reason, bytes \\ @close_reason_bytes) do
    if byte_size(reason) <= bytes do
      reason
    else
      reason
      |> String.codepoints()
      |> Enum.reduce_while({"", 0}, fn codepoint, {acc, size} ->
        size = size + byte_size(codepoint)
        if size <= bytes, do: {:cont, {acc <> codepoint, size}}, else: {:halt, {acc, size}}
      end)
      |> elem(0)
    end
  end

  @impl WebSock
  def init(opts) do
    state = %{
      resolve: Keyword.get(opts, :resolve, &Shuttle.Recorder.phone_socket/0),
      retry_ms: Keyword.get(opts, :retry_ms, @retry_ms),
      silence_interval_ms: Keyword.get(opts, :silence_interval_ms, @silence_interval_ms),
      open_decoder: Keyword.get(opts, :open_decoder, &OpusDecoder.open/0),
      requested_codec: blank_to_nil(Keyword.get(opts, :codec)),
      codec: :pcm,
      decoder: nil,
      launch: blank_to_nil(Keyword.get(opts, :launch)),
      socket: nil,
      silence_timer: nil,
      announced: nil
    }

    attempt(state)
  end

  @impl WebSock
  def handle_in({_audio, opcode: :binary}, %{socket: nil} = state), do: {:ok, state}

  def handle_in({audio, opcode: :binary}, %{socket: socket} = state) do
    state = cancel_silence(state)

    case decode_audio(state, audio) do
      {:ok, <<>>} ->
        {:ok, state}

      {:ok, pcm} ->
        case :gen_tcp.send(socket, pcm) do
          :ok -> {:ok, state}
          {:error, _reason} -> hark_closed(state)
        end

      {:error, _reason} ->
        {:ok, state}
    end
  end

  def handle_in({text, opcode: :text}, state) do
    case Jason.decode(text) do
      {:ok, %{"type" => "silence"} = msg} when not is_nil(state.socket) ->
        if state.decoder != nil, do: OpusDecoder.reset(state.decoder)
        pre_roll_ms = parse_pre_roll_ms(msg["pre_roll_ms"])
        {:ok, start_silence(state, pre_roll_ms + state.silence_interval_ms)}

      {:ok, %{"type" => "keepalive"}} ->
        {:ok, state}

      _other ->
        {:ok, state}
    end
  end

  @impl WebSock
  def handle_info(:retry, %{socket: nil} = state), do: attempt(state)
  def handle_info(:retry, state), do: {:ok, state}

  def handle_info({:silence_tick, ref}, %{silence_timer: {ref, _}, socket: socket} = state)
      when not is_nil(socket) do
    case :gen_tcp.send(socket, @silence_chunk) do
      :ok ->
        {:ok, start_silence(%{state | silence_timer: nil}, state.silence_interval_ms)}

      {:error, _reason} ->
        hark_closed(%{state | silence_timer: nil})
    end
  end

  def handle_info({:silence_tick, _stale_ref}, state), do: {:ok, state}

  def handle_info({:tcp_closed, socket}, %{socket: socket} = state), do: hark_closed(state)

  def handle_info({:tcp_error, socket, _reason}, %{socket: socket} = state),
    do: hark_closed(state)

  # hark writes nothing back; drain anything it does and keep watching for close.
  def handle_info({:tcp, socket, _data}, %{socket: socket} = state) do
    :inet.setopts(socket, active: :once)
    {:ok, state}
  end

  def handle_info(_message, state), do: {:ok, state}

  @impl WebSock
  def terminate(_reason, state) do
    _ = cancel_silence(state)
    OpusDecoder.close(state.decoder)
    if state.socket != nil, do: :gen_tcp.close(state.socket)
    :ok
  end

  defp attempt(state) do
    case state.resolve.() do
      {:ok, %{launch: launch}} when not is_nil(state.launch) and launch != state.launch ->
        finish(state, :refused, "a different recording is recording now")

      {:ok, %{path: path}} ->
        case connect(path) do
          {:ok, socket} ->
            {codec, decoder, payload} = negotiate_codec(state)

            {:push, [frame(payload)],
             %{
               state
               | socket: socket,
                 codec: codec,
                 decoder: decoder,
                 announced: :connected
             }}

          {:error, _reason} ->
            wait(state, "hark is loading its models")
        end

      :pending ->
        wait(state, "hark is starting")

      {:error, :none} ->
        finish(state, :refused, "no recording is recording")

      {:error, :not_phone} ->
        finish(
          state,
          :refused,
          "the live recording records this machine's microphone, not a phone"
        )

      {:error, :ended} ->
        finish(state, :ended, "the recording has ended")

      {:error, {:failed, error}} ->
        finish(state, :ended, failure(error))

      {:error, reason} ->
        wait(state, "can't read the recording yet: #{inspect(reason)}")
    end
  end

  defp negotiate_codec(%{requested_codec: "opus", open_decoder: open_decoder}) do
    case open_decoder.() do
      {:ok, decoder} -> {:opus, decoder, %{state: "connected", codec: "opus"}}
      {:error, _reason} -> {:pcm, nil, %{state: "connected", codec: "pcm"}}
    end
  end

  defp negotiate_codec(_state) do
    {:pcm, nil, %{state: "connected"}}
  end

  defp decode_audio(%{codec: :opus, decoder: decoder}, payload) when not is_nil(decoder) do
    OpusDecoder.decode(decoder, payload)
  end

  defp decode_audio(_state, audio), do: {:ok, audio}

  defp start_silence(state, delay_ms) do
    state = cancel_silence(state)
    ref = make_ref()
    timer = Process.send_after(self(), {:silence_tick, ref}, delay_ms)
    %{state | silence_timer: {ref, timer}}
  end

  defp cancel_silence(%{silence_timer: nil} = state), do: state

  defp cancel_silence(%{silence_timer: {_ref, timer}} = state) do
    Process.cancel_timer(timer)
    %{state | silence_timer: nil}
  end

  defp parse_pre_roll_ms(ms) when is_integer(ms) and ms >= 0, do: min(ms, @max_pre_roll_ms)
  defp parse_pre_roll_ms(_), do: 0

  defp connect(path) do
    :gen_tcp.connect(
      {:local, path},
      0,
      [
        :binary,
        active: :once,
        send_timeout: @send_timeout_ms,
        send_timeout_close: true
      ],
      @connect_timeout_ms
    )
  end

  defp wait(state, reason) do
    Process.send_after(self(), :retry, state.retry_ms)

    if state.announced == :waiting do
      {:ok, state}
    else
      {:push, [frame(%{state: "waiting", reason: reason})], %{state | announced: :waiting}}
    end
  end

  # hark closed our socket. The same recording, still a live phone recording, took
  # another sender; anything else means this recording ended.
  defp hark_closed(state) do
    state = cancel_silence(state)
    OpusDecoder.close(state.decoder)
    :gen_tcp.close(state.socket)
    state = %{state | socket: nil, decoder: nil}

    case state.resolve.() do
      {:ok, %{launch: launch}} when is_nil(state.launch) or launch == state.launch ->
        finish(state, :replaced, "another device is now the recording's microphone")

      {:error, {:failed, error}} ->
        finish(state, :ended, failure(error))

      _ended_other_or_unknown ->
        finish(state, :ended, "the recording has ended")
    end
  end

  defp finish(state, kind, reason) do
    {:stop, :normal, {close_code(kind), truncate_utf8(reason)},
     [frame(%{state: Atom.to_string(kind), reason: reason})], state}
  end

  defp failure(error) when is_binary(error) and error != "", do: "the recording failed: #{error}"
  defp failure(_error), do: "the recording failed"

  defp blank_to_nil(value) when is_binary(value) and value != "", do: value
  defp blank_to_nil(_value), do: nil

  defp frame(map), do: {:text, Jason.encode!(map)}
end
