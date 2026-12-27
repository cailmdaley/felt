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
  @doc "Type text and submit it, in one write when `submit_at_once?`. Tag failures after input may have reached the terminal {:error, {:unknown, reason}}; other errors confirm nothing was typed."
  @callback paste(runner(), String.t(), String.t(), submit_at_once? :: boolean()) ::
              :ok | {:error, String.t() | {:unknown, String.t()}}
  @doc "The terminal's screen, its bottom line last, as plain text or `:styled` with its escape sequences."
  @callback capture(runner(), String.t(), :text | :styled) :: {:ok, String.t()} | {:error, term()}
  @doc "Press `keys` in the terminal, in order."
  @callback send_keys(runner(), String.t(), [:up | :down | :enter | :escape]) ::
              :ok | {:error, term()}
  @callback rename(runner(), String.t(), String.t()) :: :ok | {:error, atom()}
  @callback owns_pane?(runner(), String.t(), String.t()) :: boolean()
  @callback identity(runner(), String.t()) :: {:ok, map()} | {:error, :backend_unobservable}
  @callback script(String.t()) :: %{
              wait_for_viewer: String.t(),
              passthrough: String.t(),
              answer_resume_warning: String.t(),
              env: String.t()
            }
  @callback unreachable_hint([map()], map()) :: String.t()

  @doc """
  A background shell job that watches a resumed Claude worker's screen for its
  first minute and presses Enter on the resume warning, which offers "Resume
  from summary" selected. Enter is pressed on nothing else: on the folder-trust
  dialog it would choose "No, exit".
  """
  def answer_resume_warning(capture, enter) do
    """
    ( tries=60
      while [ $((tries--)) -gt 0 ] && sleep 1 && screen=$(#{capture} 2>/dev/null); do
        case $screen in *"Resume from summary"*) #{enter}; break ;; esac
      done ) &
    """
  end
end
