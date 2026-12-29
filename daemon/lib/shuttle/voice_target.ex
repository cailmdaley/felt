defmodule Shuttle.Voice.Target do
  @moduledoc """
  Classifies voice targets from the owner's published worker activity.

  A target names its fiber by uid, id or slug and its host by `origin`, where
  `nil`, `""`, `"local"` and this daemon's host id all mean this daemon, which
  also holds the fibers with no host. When entries match a target by uid or
  id, a bare slug match is not consulted.
  """

  @doc """
  A target is cold when it has no live worker. A live worker idle at its
  prompt is warm, and so is a session the human resumed from the card, which
  runs as its worker (`Shuttle.SessionResume`).
  """
  def cold?(target), do: not Enum.any?(matching(target), &runtime/1)

  @doc """
  A target is closed when every entry for its fiber is `status: closed`
  (awaiting review, tempered or discarded) and none is a session the human
  resumed after the close. A fiber missing from the entries is not closed, and
  neither is one known only from a stale remote feed.
  """
  def closed?(target) do
    case Enum.reject(matching(target), & &1[:stale]) do
      [] -> false
      entries -> Enum.all?(entries, &closed_entry?/1)
    end
  end

  defp closed_entry?(entry) do
    fiber = fiber(entry)

    fiber["status"] == "closed" and
      not (not is_nil(runtime(entry)) and Shuttle.Lifecycle.launched_after_close?(fiber))
  end

  defp matching(%{"fiber_id" => id} = target) when is_binary(id) and id != "" do
    candidates =
      Enum.filter(
        Shuttle.Env.app(:voice_target_entries, &entries/0).(),
        &(fiber(&1) && same_host?(fiber(&1), target["origin"]))
      )

    case Enum.filter(candidates, &(id in [fiber(&1)["uid"], fiber(&1)["id"]])) do
      [] -> Enum.filter(candidates, &(fiber(&1)["slug"] == id))
      exact -> exact
    end
  end

  defp matching(_target), do: []

  defp same_host?(fiber, origin) do
    host = get_in(fiber, ["shuttle", "host"])

    if Shuttle.OriginRouter.local?(origin),
      do: Shuttle.OriginRouter.local?(host),
      else: host == origin
  end

  # Only the worker's own host publishes its runtime; other stores carry the
  # same fiber without one. A stale remote feed keeps its last-known runtime
  # so a restart or wake does not misreport a live remote worker as idle, while
  # `closed?/1` still ignores stale entries.
  defp entries do
    local =
      case Shuttle.Poller.cached_fiber_documents([]) do
        {:ok, %{fibers: entries}} -> entries
        _ -> []
      end

    local ++
      Enum.flat_map(Shuttle.RemoteFiberRegistry.cached_feeds(), fn {_host, feed} ->
        if feed.stale,
          do: Enum.map(feed.fibers, &Map.put(&1, :stale, true)),
          else: feed.fibers
      end)
  end

  defp fiber(entry), do: entry[:fiber] || entry["fiber"]
  defp runtime(entry), do: entry[:runtime] || entry["runtime"]
end
