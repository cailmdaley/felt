defmodule Shuttle.Swarm do
  @moduledoc """
  Reads Antigravity native `/swarm` session state from disk.

  An Antigravity coordinator conversation stores its swarm state under
  `<antigravity_brain_root>/<session_uuid>/.system_generated/swarm/`:

    * `members.json` — title and live member roster (`role`, `phase`,
      `wake_mode`, `killed`, `model`, `workspace_mode`, `workspace`, ...)
    * `swarm.json` — optional metadata (`version`, `backend`, `swarm_id`,
      `created_at`)
    * `plan.json` — optional goal (`title`, `line`), per-worker `tasks`, and
      `threads`
    * `board.jsonl` — append-only NDJSON message board (`seq`, `agent`, `text`,
      `time`, optional `kind`, `channel`)

  Non-swarm sessions pay a single raw `Shuttle.FS.stat/1` on `members.json`
  and return `nil` / `{:error, :no_swarm}` immediately. Active swarms cache
  their parsed state in `Shuttle.RuntimeCache` keyed by the `{mtime, size,
  inode}` signature of the swarm files so unchanged polls decode nothing.
  """

  alias Shuttle.{Env, FS, HarnessPaths, RuntimeCache, Transcript}

  @cache_ttl_ms 300_000
  @recent_posts_limit 6
  @recent_post_max_chars 240
  @blocker_max_chars 300
  @done_summary_max_chars 200

  @done_marker_re ~r/^(?:\s*@[a-z0-9_#-]+(?:\s+@[a-z0-9_#-]+)*\s+)?\[done\](?:\s|$)/i
  @blocker_marker_re ~r/\[(?:stall|blocked|blocker)\]|\bblocked\b|\bblocker\b|\bquota\b/i
  @screenshot_re ~r/^Screenshot:\s*(.+)$/m

  @doc "The on-disk Antigravity native-swarm directory for a coordinator conversation."
  @spec swarm_dir(String.t(), keyword()) :: String.t()
  def swarm_dir(session_uuid, opts \\ []) when is_binary(session_uuid) do
    Path.join([
      HarnessPaths.antigravity_brain_root(opts),
      session_uuid,
      ".system_generated",
      "swarm"
    ])
  end

  @doc "Whether a board post begins with a swarm completion marker (`[done]` or `@target [done]`)."
  @spec done_post?(String.t()) :: boolean()
  def done_post?(text) when is_binary(text), do: Regex.match?(@done_marker_re, String.trim(text))
  def done_post?(_), do: false

  @doc "Whether a member name is an automated support worker (monitor or narrator)."
  @spec support_worker?(String.t()) :: boolean()
  def support_worker?(name) when is_binary(name) do
    name in ["monitor", "narrator"] or
      String.starts_with?(name, "monitor-") or
      String.starts_with?(name, "narrator-")
  end

  def support_worker?(_), do: false

  @doc """
  Compact `runtime.swarm` summary for a coordinator session, or `nil` when the
  session is not a swarm. Uses a single-stat fast path for non-swarm workers.
  """
  @spec summary(String.t() | nil, keyword()) :: map() | nil
  def summary(session_uuid, opts \\ [])

  def summary(session_uuid, opts) when is_binary(session_uuid) and session_uuid != "" do
    if Transcript.valid_session?(session_uuid) do
      case load(session_uuid, opts) do
        {:ok, parsed} -> parsed.summary
        _ -> nil
      end
    else
      nil
    end
  end

  def summary(_, _opts), do: nil

  @doc """
  Reads and parses full swarm state for `session_uuid`.

  Options:
    * `:antigravity_root` — override Antigravity brain root (for tests)
    * `:since` — return only posts with `seq > since` (default `0`)
    * `:limit` — return at most the newest `limit` matching posts (default `nil`)
    * `:collect` — when `true`, compute the `collection` rollup (default `false`)
    * `:inspect_git` — when `true` alongside `:collect`, inspect worker worktree git state
  """
  @spec read(String.t() | nil, keyword()) :: {:ok, map()} | {:error, term()}
  def read(session_uuid, opts \\ [])

  def read(session_uuid, opts) when is_binary(session_uuid) and session_uuid != "" do
    if Transcript.valid_session?(session_uuid) do
      with {:ok, parsed} <- load(session_uuid, opts) do
        since = Keyword.get(opts, :since, 0)
        limit = Keyword.get(opts, :limit)
        collect? = Keyword.get(opts, :collect, false) == true
        inspect_git? = Keyword.get(opts, :inspect_git, false) == true

        workers =
          if inspect_git? do
            Enum.map(parsed.workers, &attach_workspace_git/1)
          else
            parsed.workers
          end

        summary =
          if inspect_git? do
            Map.put(parsed.summary, "workers", workers)
          else
            parsed.summary
          end

        posts = filter_posts(parsed.posts, since, limit)

        result = %{
          session_uuid: session_uuid,
          active: true,
          summary: summary,
          plan: parsed.plan,
          workers: workers,
          posts: posts
        }

        result =
          if collect? do
            Map.put(result, :collection, collect(summary, workers, parsed.posts))
          else
            result
          end

        {:ok, result}
      end
    else
      {:error, :invalid_session}
    end
  end

  def read(_, _opts), do: {:error, :invalid_session}

  @doc "Extracts `[done]` reports, worker workspaces, pending workers, blockers, and screenshots."
  @spec collect(map(), [map()], [map()]) :: map()
  def collect(summary, workers, all_posts) do
    {done_reports, latest_done_seq, screenshots_rev} =
      Enum.reduce(all_posts, {[], %{}, []}, fn post, {done_acc, seq_map, shots_acc} ->
        if post["kind"] == "brief" do
          {done_acc, seq_map, shots_acc}
        else
          text = post["text"] || ""

          shots_acc =
            @screenshot_re
            |> Regex.scan(text)
            |> Enum.reduce(shots_acc, fn
              [_, match], acc -> [String.trim(match) | acc]
              _, acc -> acc
            end)

          if post["done"] == true do
            report = %{
              "seq" => post["seq"],
              "agent" => post["agent"],
              "time" => post["time"],
              "summary" => done_summary_line(text),
              "text" => text
            }

            {
              [report | done_acc],
              Map.put(seq_map, post["agent"], post["seq"]),
              shots_acc
            }
          else
            {done_acc, seq_map, shots_acc}
          end
        end
      end)

    blockers =
      all_posts
      |> Enum.reduce([], fn post, acc ->
        cond do
          post["kind"] == "brief" or post["done"] == true ->
            acc

          Map.get(latest_done_seq, post["agent"], 0) > (post["seq"] || 0) ->
            acc

          true ->
            trimmed = String.trim(post["text"] || "")

            if Regex.match?(@blocker_marker_re, trimmed) or
                 (String.contains?(trimmed, "@coordinator") and String.contains?(trimmed, "?")) do
              [
                %{
                  "seq" => post["seq"],
                  "agent" => post["agent"],
                  "time" => post["time"],
                  "text" => truncate(trimmed, @blocker_max_chars)
                }
                | acc
              ]
            else
              acc
            end
        end
      end)
      |> Enum.reverse()

    workspaces = Enum.filter(workers, &(is_binary(&1["workspace"]) and &1["workspace"] != ""))

    pending =
      Enum.filter(workers, fn w ->
        w["role"] != "coordinator" and
          not support_worker?(w["name"]) and
          w["done"] != true and
          w["status"] != "killed"
      end)

    %{"done" => Enum.reverse(done_reports)}
    |> put_non_empty("title", summary["title"])
    |> put_present("goal", summary["goal"])
    |> put_non_empty_list("workspaces", workspaces)
    |> put_non_empty_list("pending", pending)
    |> put_non_empty_list("blockers", blockers)
    |> put_non_empty_list("screenshots", Enum.reverse(screenshots_rev))
  end

  # ── Loading and ETS signature cache ──

  defp load(session_uuid, opts) do
    brain_root = HarnessPaths.antigravity_brain_root(opts)
    dir = Path.join([brain_root, session_uuid, ".system_generated", "swarm"])
    members_path = Path.join(dir, "members.json")

    case FS.stat(members_path) do
      {:ok, members_stat} ->
        board_path = Path.join(dir, "board.jsonl")
        plan_path = Path.join(dir, "plan.json")
        swarm_path = Path.join(dir, "swarm.json")

        sig = {
          file_sig(members_stat),
          path_sig(board_path),
          path_sig(plan_path),
          path_sig(swarm_path)
        }

        cache_key = {__MODULE__, brain_root, session_uuid}

        case RuntimeCache.peek(cache_key) do
          {:ok, {^sig, parsed}} ->
            {:ok, parsed}

          _ ->
            with {:ok, parsed} <-
                   parse_swarm(session_uuid, members_path, swarm_path, plan_path, board_path) do
              RuntimeCache.put(cache_key, {sig, parsed}, @cache_ttl_ms)
              {:ok, parsed}
            end
        end

      {:error, reason} when reason in [:enoent, :enotdir] ->
        {:error, :no_swarm}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp path_sig(path) do
    case FS.stat(path) do
      {:ok, stat} -> file_sig(stat)
      {:error, _} -> :enoent
    end
  end

  defp file_sig(%File.Stat{mtime: mtime, size: size, inode: inode}), do: {mtime, size, inode}

  defp parse_swarm(session_uuid, members_path, swarm_path, plan_path, board_path) do
    with {:ok, members_bytes} <- FS.read(members_path),
         {:ok, members_file} when is_map(members_file) <- Jason.decode(members_bytes),
         {:ok, all_posts} <- read_board_jsonl(board_path) do
      meta = read_optional_json(swarm_path) || %{}
      plan = parse_plan(read_optional_json(plan_path))

      {done_by_agent, last_seq_by_agent, last_seq} =
        Enum.reduce(all_posts, {%{}, %{}, 0}, fn post, {done_map, seq_map, max_seq} ->
          seq = post["seq"] || 0
          max_seq = max(max_seq, seq)

          if post["kind"] == "brief" do
            {done_map, seq_map, max_seq}
          else
            agent = post["agent"] || ""
            seq_map = Map.put(seq_map, agent, seq)
            done_map = if post["done"] == true, do: Map.put(done_map, agent, seq), else: done_map
            {done_map, seq_map, max_seq}
          end
        end)

      raw_members =
        case members_file["members"] do
          m when is_map(m) -> m
          _ -> %{}
        end

      names = raw_members |> Map.keys() |> Enum.sort()
      tasks_map = if is_map(plan), do: plan["tasks"] || %{}, else: %{}

      {workers_rev, counts} =
        Enum.reduce(names, {[], initial_counts()}, fn name, {acc, cnt} ->
          raw = Map.get(raw_members, name) || %{}
          done? = Map.get(done_by_agent, name, 0) > 0
          status = derive_worker_status(raw, done?)
          model = non_empty(raw["model"]) || non_empty(raw["applied_model"])
          task = non_empty(Map.get(tasks_map, name))
          role = to_string_or_empty(raw["role"])
          last_agent_seq = Map.get(last_seq_by_agent, name, 0)

          worker =
            %{
              "name" => name,
              "role" => role,
              "status" => status
            }
            |> put_non_empty("model", model)
            |> put_non_empty("task", task)
            |> put_non_empty("workspace_mode", raw["workspace_mode"])
            |> put_non_empty("workspace", raw["workspace"])
            |> put_non_empty("conversation_id", raw["conversation_id"])
            |> put_non_empty("wake_mode", raw["wake_mode"])
            |> put_non_empty("phase", raw["phase"])
            |> put_if_true("killed", raw["killed"] == true)
            |> put_if_true("done", done?)
            |> put_positive_int("last_seq", last_agent_seq)

          cnt =
            if role == "coordinator" do
              cnt
            else
              cnt
              |> Map.update!(:worker_count, &(&1 + 1))
              |> increment_status(status)
            end

          {[worker | acc], cnt}
        end)

      workers = Enum.reverse(workers_rev)
      goal = if is_map(plan), do: plan["goal"], else: nil

      title =
        non_empty(members_file["title"]) ||
          (is_map(goal) && non_empty(goal["title"])) ||
          ""

      swarm_id = non_empty(meta["swarm_id"]) || session_uuid

      summary =
        %{
          "swarm_id" => swarm_id,
          "worker_count" => counts.worker_count,
          "working_count" => counts.working_count,
          "waiting_count" => counts.waiting_count,
          "done_count" => counts.done_count,
          "stopped_count" => counts.stopped_count,
          "killed_count" => counts.killed_count,
          "last_seq" => last_seq,
          "post_count" => length(all_posts),
          "workers" => workers
        }
        |> put_non_empty("title", title)
        |> put_present("goal", goal)
        |> put_non_empty("created_at", meta["created_at"])
        |> put_non_empty_list("recent_posts", recent_compact_posts(all_posts))

      {:ok,
       %{
         summary: summary,
         plan: plan,
         workers: workers,
         posts: all_posts
       }}
    else
      {:error, :enoent} -> {:error, :no_swarm}
      {:error, reason} -> {:error, reason}
      _ -> {:error, :invalid_members_json}
    end
  end

  defp read_optional_json(path) do
    case FS.read(path) do
      {:ok, bytes} ->
        case Jason.decode(bytes) do
          {:ok, decoded} when is_map(decoded) -> decoded
          _ -> nil
        end

      _ ->
        nil
    end
  end

  defp parse_plan(nil), do: nil

  defp parse_plan(raw) when is_map(raw) do
    goal =
      case raw["goal"] do
        %{} = g ->
          %{
            "title" => to_string_or_empty(g["title"]),
            "line" => to_string_or_empty(g["line"])
          }

        _ ->
          nil
      end

    tasks =
      case raw["tasks"] do
        %{} = t ->
          Map.new(t, fn {k, v} -> {to_string(k), to_string_or_empty(v)} end)

        _ ->
          nil
      end

    threads =
      case raw["threads"] do
        list when is_list(list) ->
          Enum.map(list, fn
            %{} = item ->
              %{
                "id" => to_string_or_empty(item["id"]),
                "title" => to_string_or_empty(item["title"]),
                "goal" => to_string_or_empty(item["goal"]),
                "tasks" =>
                  if(is_list(item["tasks"]), do: Enum.map(item["tasks"], &to_string/1), else: [])
              }

            _ ->
              %{"id" => "", "title" => "", "goal" => "", "tasks" => []}
          end)

        _ ->
          nil
      end

    %{}
    |> put_present("goal", goal)
    |> put_present("tasks", tasks)
    |> put_non_empty_list("threads", threads)
    |> case do
      empty when map_size(empty) == 0 -> nil
      plan -> plan
    end
  end

  defp read_board_jsonl(path) do
    case FS.read(path) do
      {:ok, bytes} ->
        posts =
          bytes
          |> String.split("\n", trim: true)
          |> Enum.reduce([], fn line, acc ->
            trimmed = String.trim(line)

            if trimmed == "" do
              acc
            else
              case Jason.decode(trimmed) do
                {:ok, %{} = raw} ->
                  kind = non_empty(raw["kind"])
                  text = to_string_or_empty(raw["text"])
                  done? = kind != "brief" and done_post?(text)

                  post =
                    %{
                      "seq" => parse_int(raw["seq"]),
                      "agent" => to_string_or_empty(raw["agent"]),
                      "text" => text,
                      "time" => to_string_or_empty(raw["time"])
                    }
                    |> put_non_empty("kind", kind)
                    |> put_non_empty("channel", raw["channel"])
                    |> put_if_true("done", done?)

                  [post | acc]

                _ ->
                  acc
              end
            end
          end)
          |> Enum.reverse()

        {:ok, posts}

      {:error, reason} when reason in [:enoent, :enotdir] ->
        {:ok, []}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp derive_worker_status(raw, done?) do
    phase = non_empty(raw["phase"])
    wake_mode = non_empty(raw["wake_mode"])
    role = to_string_or_empty(raw["role"])

    cond do
      raw["killed"] == true ->
        "killed"

      is_binary(phase) and String.upcase(phase) != "RUNNING" ->
        "stopped"

      is_binary(wake_mode) and String.downcase(wake_mode) == "working" ->
        "working"

      done? and role != "coordinator" ->
        "done"

      true ->
        "waiting"
    end
  end

  defp initial_counts do
    %{
      worker_count: 0,
      working_count: 0,
      waiting_count: 0,
      done_count: 0,
      stopped_count: 0,
      killed_count: 0
    }
  end

  defp increment_status(counts, "working"), do: Map.update!(counts, :working_count, &(&1 + 1))
  defp increment_status(counts, "waiting"), do: Map.update!(counts, :waiting_count, &(&1 + 1))
  defp increment_status(counts, "done"), do: Map.update!(counts, :done_count, &(&1 + 1))
  defp increment_status(counts, "stopped"), do: Map.update!(counts, :stopped_count, &(&1 + 1))
  defp increment_status(counts, "killed"), do: Map.update!(counts, :killed_count, &(&1 + 1))
  defp increment_status(counts, _), do: counts

  defp filter_posts(posts, since, limit) do
    filtered =
      if is_integer(since) and since > 0 do
        Enum.filter(posts, &((&1["seq"] || 0) > since))
      else
        posts
      end

    if is_integer(limit) and limit > 0 do
      Enum.take(filtered, -limit)
    else
      filtered
    end
  end

  defp recent_compact_posts(all_posts) do
    non_brief = Enum.reject(all_posts, &(&1["kind"] == "brief"))
    source = if non_brief == [], do: all_posts, else: non_brief

    source
    |> Enum.take(-@recent_posts_limit)
    |> Enum.map(fn post ->
      Map.put(post, "text", truncate(String.trim(post["text"] || ""), @recent_post_max_chars))
    end)
  end

  defp attach_workspace_git(%{"workspace" => dir} = worker)
       when is_binary(dir) and dir != "" do
    case inspect_workspace_git(dir) do
      nil -> worker
      git -> Map.put(worker, "git", git)
    end
  end

  defp attach_workspace_git(worker), do: worker

  defp inspect_workspace_git(dir) do
    if FS.dir?(dir) do
      with {:ok, branch} <- run_git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]) do
        head = case run_git(dir, ["rev-parse", "--short", "HEAD"]), do: ({:ok, h} -> h; _ -> "")

        dirty_count =
          case run_git(dir, ["status", "--porcelain"]) do
            {:ok, ""} -> 0
            {:ok, out} -> out |> String.split("\n", trim: true) |> length()
            _ -> 0
          end

        base_ref =
          Enum.find(["origin/main", "main", "origin/master", "master"], fn ref ->
            match?({:ok, _}, run_git(dir, ["rev-parse", "--verify", "--quiet", ref]))
          end)

        commits =
          if is_binary(base_ref) do
            case run_git(dir, ["log", "--oneline", "#{base_ref}..HEAD"]) do
              {:ok, ""} -> []
              {:ok, out} -> String.split(out, "\n", trim: true)
              _ -> []
            end
          else
            []
          end

        %{
          "commit_count" => length(commits),
          "dirty_count" => dirty_count
        }
        |> put_non_empty("branch", branch)
        |> put_non_empty("head", head)
        |> put_non_empty("base_ref", base_ref)
        |> put_non_empty_list("commits", commits)
      else
        _ -> nil
      end
    else
      nil
    end
  end

  defp run_git(dir, args) do
    case Env.cmd("git", ["-C", dir | args], stderr_to_stdout: true) do
      {out, 0} -> {:ok, String.trim(out)}
      _ -> :error
    end
  rescue
    _ -> :error
  end

  defp done_summary_line(text) do
    text
    |> String.trim()
    |> String.split("\n", parts: 2)
    |> List.first("")
    |> truncate(@done_summary_max_chars)
  end

  defp truncate(text, max_chars) do
    if String.length(text) <= max_chars do
      text
    else
      text
      |> String.slice(0, max_chars - 1)
      |> String.trim_trailing()
      |> Kernel.<>("…")
    end
  end

  defp parse_int(val) when is_integer(val), do: val
  defp parse_int(_), do: 0

  defp non_empty(value) when is_binary(value) do
    case String.trim(value) do
      "" -> nil
      trimmed -> trimmed
    end
  end

  defp non_empty(_), do: nil

  defp to_string_or_empty(value) when is_binary(value), do: value
  defp to_string_or_empty(_), do: ""

  defp put_non_empty(map, key, value) do
    case non_empty(value) do
      nil -> map
      trimmed -> Map.put(map, key, trimmed)
    end
  end

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  defp put_non_empty_list(map, key, list) when is_list(list) and list != [],
    do: Map.put(map, key, list)

  defp put_non_empty_list(map, _key, _), do: map

  defp put_if_true(map, key, true), do: Map.put(map, key, true)
  defp put_if_true(map, _key, _), do: map

  defp put_positive_int(map, key, n) when is_integer(n) and n > 0, do: Map.put(map, key, n)
  defp put_positive_int(map, _key, _), do: map
end
