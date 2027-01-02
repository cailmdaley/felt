defmodule Shuttle.PulseSummary do
  @moduledoc """
  Compact four-part fleet summary served by `GET /api/v1/pulse`:

    * `hosts`: reachable vs total hosts, build SHA skew, unreachable names
    * `workers`: working, idle, blocked, awaiting review, orchestrator review
    * `attention`: open asks, waiting lines, and 6-hour human-vs-total board signal
    * `fuel`: cached `Shuttle.Quota` headroom across installed harnesses

  Fleet/worker/attention state caches for 5 seconds behind `Shuttle.SingleFlight`;
  subscription fuel reads directly from `Shuttle.Quota`'s in-memory ETS cache
  without blocking HTTP requests.
  """

  alias Shuttle.{
    Board,
    BoardFamily,
    BuildStamp,
    Palette,
    Poller,
    Quota,
    RemoteRegistry,
    RemoteTemporalRegistry,
    RuntimeCache,
    SingleFlight
  }

  @pulse_cache_ms 5_000
  @attention_window_ms 6 * 3_600_000
  @internal_kinds ~w(dismissed pinned ordered decision skeptic)
  @working_turns ~w(working starting no-signal)

  @spec fetch() :: map()
  def fetch do
    key = {__MODULE__, :pulse}

    case RuntimeCache.peek(key) do
      {:ok, cached} ->
        cached

      :miss ->
        SingleFlight.run(key, fn ->
          case RuntimeCache.peek(key) do
            {:ok, cached} ->
              cached

            :miss ->
              now_ms = System.system_time(:millisecond)
              own_host = safe_own_host()
              own_sha = short_sha(BuildStamp.git_sha())
              snapshots = safe_remote_snapshots()
              threads = safe_threads()
              records = safe_board_records(now_ms)
              fuel = read_fuel(now_ms)

              summary = build(own_host, own_sha, snapshots, threads, records, fuel, now_ms)
              RuntimeCache.put(key, summary, @pulse_cache_ms)
              summary
          end
        end)
    end
  end

  @doc "Pure builder over fleet snapshots, palette threads, board records, and quota fuel."
  @spec build(String.t(), String.t() | nil, map(), [map()], [map()], map(), integer()) :: map()
  def build(own_host, own_sha, remote_snapshots, threads, records, fuel, now_ms) do
    %{
      host: own_host,
      checked_at: now_ms,
      hosts: build_hosts(own_sha, remote_snapshots),
      workers: build_workers(threads),
      attention: build_attention(threads, records, now_ms),
      fuel: fuel
    }
  end

  @doc "Normalize raw `shuttle quota --json` output into compact provider headroom."
  @spec normalize_fuel(map(), integer()) :: map()
  def normalize_fuel(report, now_ms) when is_map(report) do
    %{
      claude: normalize_provider(report["claude"], now_ms),
      antigravity: normalize_provider(report["antigravity"], now_ms),
      copilot: normalize_provider(report["copilot"], now_ms),
      checked_at: report["checked_at"] || iso(now_ms)
    }
  end

  defp build_hosts(own_sha, remote_snapshots) when is_map(remote_snapshots) do
    own_short = short_sha(own_sha)

    {up, total, skewed, unreachable} =
      Enum.reduce(remote_snapshots, {1, 1, [], []}, fn {name, entry}, {up, total, skewed, down} ->
        stale? = Map.get(entry, :stale, true) or is_nil(Map.get(entry, :snapshot))

        if stale? do
          {up, total + 1, skewed, [to_string(name) | down]}
        else
          remote_sha = snapshot_short_sha(entry)

          skewed =
            if is_binary(own_short) and is_binary(remote_sha) and remote_sha != own_short,
              do: [to_string(name) | skewed],
              else: skewed

          {up + 1, total + 1, skewed, down}
        end
      end)

    %{
      up: up,
      total: total,
      skewed: Enum.sort(skewed),
      unreachable: Enum.sort(unreachable)
    }
  end

  defp build_hosts(_own_sha, _), do: %{up: 1, total: 1, skewed: [], unreachable: []}

  defp build_workers(threads) do
    Enum.reduce(
      threads,
      %{working: 0, idle: 0, blocked: 0, awaiting_review: 0, orchestrator_review: 0},
      fn thread, acc ->
        acc
        |> inc_if(:working, thread.turn in @working_turns)
        |> inc_if(:idle, thread.column == "in_flight" and thread.turn == "idle")
        |> inc_if(:blocked, thread.turn == "blocked")
        |> inc_if(:awaiting_review, thread.column == "awaiting_review")
        |> inc_if(:orchestrator_review, thread.column == "orchestrator_review")
      end
    )
  end

  defp build_attention(threads, records, now_ms) do
    asks = Enum.count(threads, &(&1.turn == "question"))
    waiting = records |> BoardFamily.waiting() |> map_size()
    cutoff = now_ms - @attention_window_ms

    {human_6h, total_6h} =
      records
      |> Enum.reject(&(&1["kind"] in @internal_kinds))
      |> Enum.filter(&(Board.arrived(&1) >= cutoff))
      |> Enum.uniq_by(& &1["id"])
      |> Enum.reduce({0, 0}, fn record, {human, total} ->
        to_human? =
          record["kind"] in ~w(post asked closed) and
            BoardFamily.person?(record["to"]) and
            get_in(record, ["to", "person"]) in [nil, ""]

        {if(to_human?, do: human + 1, else: human), total + 1}
      end)

    %{
      asks: asks,
      waiting: waiting,
      human_6h: human_6h,
      total_6h: total_6h
    }
  end

  defp read_fuel(now_ms) do
    own = safe_quota_own() || %{}
    fleet = safe_quota_reading()
    normalize_fuel(Map.merge(own, fleet), now_ms)
  end

  defp normalize_provider(nil, _now_ms), do: nil

  defp normalize_provider(%{} = provider, now_ms) do
    base =
      %{
        status: provider["status"] || "unknown",
        authenticated: provider["authenticated"] == true
      }

    case extract_remaining_pct(provider, now_ms) do
      nil -> base
      pct -> Map.put(base, :remaining_pct, Float.round(pct * 1.0, 1))
    end
  end

  defp normalize_provider(_, _now_ms), do: nil

  defp extract_remaining_pct(%{"remaining_percent" => v}, _now_ms) when is_number(v), do: v
  defp extract_remaining_pct(%{"remaining_pct" => v}, _now_ms) when is_number(v), do: v
  defp extract_remaining_pct(%{"min_remaining_pct" => v}, _now_ms) when is_number(v), do: v

  defp extract_remaining_pct(%{"windows" => windows}, now_ms) when is_list(windows) do
    min_window_remaining_pct(windows, now_ms)
  end

  defp extract_remaining_pct(%{"groups" => groups}, now_ms) when is_list(groups) do
    gemini_pct =
      groups
      |> Enum.find_value(fn
        %{"key" => "gemini", "windows" => windows} when is_list(windows) ->
          min_window_remaining_pct(windows, now_ms)

        _ ->
          nil
      end)

    if is_number(gemini_pct) do
      gemini_pct
    else
      groups
      |> Enum.flat_map(fn
        %{"windows" => windows} when is_list(windows) -> windows
        _ -> []
      end)
      |> min_window_remaining_pct(now_ms)
    end
  end

  defp extract_remaining_pct(_, _now_ms), do: nil

  defp min_window_remaining_pct(windows, now_ms) when is_list(windows) do
    active =
      Enum.filter(windows, fn
        %{} = w ->
          is_number(window_remaining_pct(w)) and not window_expired?(w["resets_at"], now_ms)

        _ ->
          false
      end)

    primary = Enum.filter(active, &(Map.get(&1, "scope") in [nil, ""]))
    pool = if primary != [], do: primary, else: active

    case Enum.map(pool, &window_remaining_pct/1) do
      [] -> nil
      vals -> Enum.min(vals)
    end
  end

  defp window_remaining_pct(%{"remaining_percent" => v}) when is_number(v), do: v
  defp window_remaining_pct(%{"remaining_pct" => v}) when is_number(v), do: v
  defp window_remaining_pct(_), do: nil

  defp window_expired?(resets_at, now_ms) when is_binary(resets_at) and resets_at != "" do
    case DateTime.from_iso8601(resets_at) do
      {:ok, dt, _} -> DateTime.to_unix(dt, :millisecond) <= now_ms
      _ -> false
    end
  end

  defp window_expired?(_, _now_ms), do: false

  defp safe_quota_own do
    Quota.own()
  catch
    :exit, _ -> nil
  end

  defp safe_quota_reading do
    Quota.reading()
  catch
    :exit, _ -> %{}
  end

  defp snapshot_short_sha(%{snapshot: %{} = snap}) do
    build = snap["build"] || snap[:build] || %{}
    short_sha(build["git_short_sha"] || build["git_sha"] || build[:git_short_sha] || build[:git_sha])
  end

  defp snapshot_short_sha(_), do: nil

  defp short_sha("unknown"), do: nil
  defp short_sha(sha) when is_binary(sha) and byte_size(sha) >= 7, do: String.slice(sha, 0, 7)
  defp short_sha(sha) when is_binary(sha) and sha != "", do: sha
  defp short_sha(_), do: nil

  defp inc_if(map, key, true), do: Map.update!(map, key, &(&1 + 1))
  defp inc_if(map, _key, false), do: map

  defp iso(ms), do: ms |> DateTime.from_unix!(:millisecond) |> DateTime.to_iso8601()

  defp safe_own_host do
    Poller.own_host_id()
  catch
    :exit, _ -> "local"
  end

  defp safe_remote_snapshots do
    RemoteRegistry.snapshots(Shuttle.Env.server(RemoteRegistry))
  catch
    :exit, _ -> %{}
  end

  defp safe_threads do
    Palette.threads()
  catch
    :exit, _ -> []
  end

  defp safe_board_records(now_ms) do
    reach = now_ms - Board.retention_ms()

    local =
      try do
        Board.all_since(reach)
      catch
        :exit, _ -> []
      end

    remote =
      try do
        RemoteTemporalRegistry.entries_nowait(:board)
        |> Map.values()
        |> Enum.flat_map(& &1.items)
        |> Enum.filter(&(Board.arrived(&1) >= reach))
      catch
        :exit, _ -> []
      end

    local ++ remote
  end
end
