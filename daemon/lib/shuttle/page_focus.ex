defmodule Shuttle.PageFocus do
  @moduledoc """
  The thread each global page in Rex (`Shuttle.Terminal.RexPages.surfaces/0`)
  says its lifecycle keys act on: the thread open beside the Desk, or the line
  chosen in Channels. A page standing in a Rex pane posts it whenever it
  changes (`POST /api/v1/palette/focus`), and `Shuttle.Palette` reads it for a
  Rex hotkey pressed in that page's tab, which no binding ties to one thread.

  Held in memory, by page kind: a restarted daemon knows nothing until each
  page reports again, which it does on its next change or when it regains the
  window.
  """
  use Agent

  def start_link(_opts \\ []), do: Agent.start_link(fn -> %{} end, name: __MODULE__)

  @doc "Record `focus` (`%{\"fiber_id\" => uid, \"origin\" => host}`, or nil) for the page `kind`."
  def put(kind, focus) when is_binary(kind),
    do: Agent.update(server(), &Map.put(&1, kind, focus))

  @doc "Every page's focus, by kind; empty while the store is down."
  def all do
    Agent.get(server(), & &1)
  catch
    :exit, _ -> %{}
  end

  defp server, do: Shuttle.Env.server(__MODULE__)
end
