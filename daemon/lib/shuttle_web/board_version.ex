defmodule ShuttleWeb.BoardVersion do
  @moduledoc """
  What a visible page's board is drawn from, as one term that moves when any of
  it does: the live composite and the family board's records. The event stream
  (`ShuttleWeb.VoiceController.events/2`) looks at it once a second for every
  page, and neither read builds a body.
  """
  import ShuttleWeb.RelayHelpers, only: [etag_hash: 1]

  alias Shuttle.{EventStream, RemoteTemporalRegistry, RuntimeCache}

  # Streams that look within this of each other share one look.
  @shared_ms 900

  def current, do: RuntimeCache.fetch({__MODULE__, :current}, @shared_ms, &look/0)

  defp look do
    etag_hash({
      ShuttleWeb.FiberDocumentsController.composite_versions("false"),
      records(),
      # Whether a fetch is due is left out: `composite_versions/1` starts those.
      for({name, {held, _due}} <- RemoteTemporalRegistry.versions(:board), do: {name, held})
    })
  end

  # A stream that is not running, or is slow, must not end the ones that ask it.
  defp records do
    EventStream.board_version()
  catch
    :exit, _ -> nil
  end
end
