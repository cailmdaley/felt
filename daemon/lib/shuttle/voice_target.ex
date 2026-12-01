defmodule Shuttle.Voice.Target do
  @moduledoc "Classifies voice targets from the owner's published worker activity."

  @doc """
  A target is cold when it has no live worker. A live worker idle at its
  prompt is warm, and so is a session the human resumed from the card, which
  runs as its worker (`Shuttle.SessionResume`).
  """
  def cold?(target) do
    # Only the worker's own host publishes its runtime; other stores carry
    # the same fiber without one.
    worker =
      Shuttle.Env.app(:voice_target_entries, &entries/0).()
      |> Enum.find_value(&(matches?(&1, target) && (&1[:runtime] || &1["runtime"])))

    is_nil(worker)
  end

  @doc """
  A target is closed when its fiber is `status: closed`: awaiting review,
  tempered or discarded. A fiber absent from the published entries is not
  closed.
  """
  def closed?(target) do
    Enum.any?(
      Shuttle.Env.app(:voice_target_entries, &entries/0).(),
      &(matches?(&1, target) && (&1[:fiber] || &1["fiber"])["status"] == "closed")
    )
  end

  defp entries do
    local =
      case Shuttle.Poller.cached_fiber_documents([]) do
        {:ok, %{fibers: entries}} -> entries
        _ -> []
      end

    local ++
      Enum.flat_map(Shuttle.RemoteFiberRegistry.cached_feeds(), fn {_host, feed} ->
        if feed.stale,
          do: Enum.map(feed.fibers, &(Map.delete(&1, :runtime) |> Map.delete("runtime"))),
          else: feed.fibers
      end)
  end

  defp matches?(entry, target) do
    fiber = entry[:fiber] || entry["fiber"]

    fiber && target["fiber_id"] in [fiber["uid"], fiber["id"], fiber["slug"]] &&
      target["origin"] in [nil, get_in(fiber, ["shuttle", "host"])]
  end
end
