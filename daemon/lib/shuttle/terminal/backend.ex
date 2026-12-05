defmodule Shuttle.Terminal.Backend do
  @moduledoc "Terminal primitives; Shuttle.Terminal owns worker liveness and lifecycle policy."

  @type probe :: :present | :absent | :unknown
  @type runner :: module()

  @callback id() :: String.t()
  @callback available?() :: boolean()
  @callback ensure_ready(runner()) :: :ok | {:error, {atom(), String.t()}}
  @doc "Tag ambiguous launches {:error, {:unknown, reason}}; other errors confirm this attempt left no worker."
  @callback launch(runner(), String.t(), String.t(), String.t(), keyword()) ::
              :ok | {:error, term()}
  @callback probe(runner(), String.t()) :: probe()
  @callback list(runner()) :: {:ok, [String.t()]} | {:error, :unknown}
  @callback close(runner(), String.t()) :: :ok | :absent | {:error, String.t()}
  @doc "Give a claimed terminal back under `released_as`, so that `name` no longer finds it."
  @callback release(runner(), String.t(), String.t()) :: :ok | :absent | {:error, String.t()}
  @doc "Tag failures after input may have reached the terminal {:error, {:unknown, reason}}; other errors confirm nothing was typed."
  @callback paste(runner(), String.t(), String.t()) ::
              :ok | {:error, String.t() | {:unknown, String.t()}}
  @doc "The text of the terminal's screen, its bottom line last."
  @callback capture(runner(), String.t()) :: {:ok, String.t()} | {:error, term()}
  @doc "Press `keys` in the terminal, in order."
  @callback send_keys(runner(), String.t(), [:down | :enter]) :: :ok | {:error, term()}
  @callback rename(runner(), String.t(), String.t()) :: :ok | {:error, atom()}
  @callback owns_pane?(runner(), String.t(), String.t()) :: boolean()
  @callback identity(runner(), String.t()) :: {:ok, map()} | {:error, :backend_unobservable}
  @callback script(String.t()) :: %{
              wait_for_viewer: String.t(),
              passthrough: String.t(),
              submit_key: String.t(),
              env: String.t()
            }
  @callback unreachable_hint([map()], map()) :: String.t()
end
