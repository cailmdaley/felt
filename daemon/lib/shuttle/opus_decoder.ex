defmodule Shuttle.OpusDecoder do
  @moduledoc """
  Persistent 16 kHz mono Opus packet decoder backed by `libopus` via an Erlang
  port (`priv/opus_decode.py`).

  Each WebSocket connection that negotiates `codec=opus` opens one decoder port
  owned by the socket process. Binary WebSocket frames carry packed raw Opus
  packets (`<<len::16-big, packet::binary-size(len), ...>>`) and decode to
  16 kHz s16le mono PCM ready for hark's Unix socket.

  When `python3` or `libopus` is absent on the host, `open/1` returns
  `{:error, reason}` so the socket falls back cleanly to raw PCM.
  """

  @type t :: %__MODULE__{port: port()}
  defstruct [:port]

  @default_init_timeout_ms 2_000
  @default_decode_timeout_ms 2_000

  @doc "Start a persistent Opus decoder port for the calling process."
  @spec open(keyword()) :: {:ok, t()} | {:error, term()}
  def open(opts \\ []) do
    python = Keyword.get(opts, :python) || Shuttle.Env.find_executable("python3")
    script = Keyword.get(opts, :script) || script_path()
    timeout = Keyword.get(opts, :init_timeout_ms, @default_init_timeout_ms)
    env = Keyword.get(opts, :env, [])

    cond do
      not is_binary(python) or python == "" ->
        {:error, :python_not_found}

      not Shuttle.FS.regular?(script) ->
        {:error, :decoder_script_missing}

      true ->
        port_opts =
          [
            :binary,
            {:packet, 4},
            {:args, ["-u", script]},
            :use_stdio,
            :exit_status
          ] ++ if(env == [], do: [], else: [{:env, env}])

        port = Port.open({:spawn_executable, python}, port_opts)

        receive do
          {^port, {:data, <<1>>}} ->
            {:ok, %__MODULE__{port: port}}

          {^port, {:data, <<0, reason::binary>>}} ->
            safe_close(port)
            {:error, {:unavailable, reason}}

          {^port, {:exit_status, status}} ->
            {:error, {:exit_status, status}}
        after
          timeout ->
            safe_close(port)
            {:error, :init_timeout}
        end
    end
  end

  @doc "Decode a packed Opus frame into 16 kHz s16le mono PCM bytes."
  @spec decode(t(), binary(), pos_integer()) :: {:ok, binary()} | {:error, term()}
  def decode(%__MODULE__{port: port}, payload, timeout \\ @default_decode_timeout_ms)
      when is_binary(payload) do
    if payload == <<>> do
      {:ok, <<>>}
    else
      Port.command(port, <<1, payload::binary>>)

      receive do
        {^port, {:data, <<1, pcm::binary>>}} ->
          {:ok, pcm}

        {^port, {:data, <<0, reason::binary>>}} ->
          {:error, {:decode_failed, reason}}

        {^port, {:exit_status, status}} ->
          {:error, {:port_exit, status}}
      after
        timeout ->
          {:error, :decode_timeout}
      end
    end
  end

  @doc "Reset decoder state (e.g. when entering silence)."
  @spec reset(t(), pos_integer()) :: :ok | {:error, term()}
  def reset(%__MODULE__{port: port}, timeout \\ @default_decode_timeout_ms) do
    Port.command(port, <<2>>)

    receive do
      {^port, {:data, <<2>>}} -> :ok
      {^port, {:exit_status, status}} -> {:error, {:port_exit, status}}
    after
      timeout -> {:error, :reset_timeout}
    end
  end

  @doc "Close the decoder port."
  @spec close(t() | nil) :: :ok
  def close(nil), do: :ok
  def close(%__MODULE__{port: port}), do: safe_close(port)

  @doc "Returns true when this host can open an Opus decoder."
  @spec available?(keyword()) :: boolean()
  def available?(opts \\ []) do
    case open(opts) do
      {:ok, decoder} ->
        close(decoder)
        true

      {:error, _} ->
        false
    end
  end

  defp script_path do
    case :code.priv_dir(:shuttle) do
      dir when is_list(dir) -> Path.join(List.to_string(dir), "opus_decode.py")
      _ -> Path.expand("../../priv/opus_decode.py", __DIR__)
    end
  end

  defp safe_close(port) do
    if Port.info(port) != nil do
      Port.close(port)
    end

    :ok
  catch
    :error, :badarg -> :ok
  end
end
