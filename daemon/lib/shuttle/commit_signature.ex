defmodule Shuttle.CommitSignature do
  @moduledoc """
  Verifies that a fiber file in a Git-backed store was last committed with a
  valid SSH signature from a key listed in an `allowed_signers` file.

  Used by `Shuttle.FeltStores` when a store in `stores.json` configures
  `"allowed_signers"`. Verification fails closed: missing or empty signers
  files, non-Git stores, in-progress merge/rebase/cherry-pick/revert states,
  staged index differences, case/Unicode path collisions, unsigned commits,
  unsigned rollback/transplant merges, and signatures from keys outside
  `allowed_signers` all return `{:error, reason}`.

  A check reads the repository with several Git commands, so its answer counts
  only when the repository held still between the first and the last. While
  another Git command holds the index (`index.lock` in the worktree's own Git
  directory), or when `HEAD` moved during the check, the answer is
  `{:transient, reason}`: no verdict, nothing cached, and no launch on it. The
  next check decides.

  Locally created files absent from both `HEAD` and the Git index are allowed,
  since a Git push cannot create untracked files on another host. A file
  present in `HEAD` must have its latest touching commit signed by an allowed
  key (`G`) and its first-parent introduction either signed or a clean forward
  merge of a signed branch, with no staged index edits overriding `HEAD`.
  """

  @git_timeout_ms 15_000
  @max_signers_bytes 1_048_576
  @cache_key_prefix {__MODULE__, :store_cache}

  @in_progress_git_markers [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply"
  ]

  @typedoc "`:ok`, a refusal, or no answer yet because the repository was changing."
  @type verdict :: :ok | {:error, String.t()} | {:transient, String.t()}

  @doc """
  Checks that `signers_path` is a readable, non-empty regular file containing at
  least one OpenSSH `allowed_signers` entry. Returns `{:ok, realpath, sha256}` or
  `{:error, reason}`.
  """
  @spec check_signers_file(String.t()) ::
          {:ok, String.t(), binary()} | {:error, String.t()}
  def check_signers_file(signers_path) when is_binary(signers_path) do
    expanded = Shuttle.Env.expand(String.trim(signers_path))

    with {:ok, real} <- resolve_signers_path(expanded),
         {:ok, %File.Stat{type: :regular, size: size}} <- stat_regular_signers(real),
         :ok <- validate_signers_size(real, size),
         {:ok, content} <- read_signers(real),
         :ok <- validate_signers_entries(real, content) do
      {:ok, real, :crypto.hash(:sha256, content)}
    end
  end

  def check_signers_file(_), do: {:error, "allowed_signers path is not a string"}

  @doc "Whether `signers_path` currently passes `check_signers_file/1`."
  @spec valid_signers_file?(String.t()) :: boolean()
  def valid_signers_file?(signers_path), do: match?({:ok, _, _}, check_signers_file(signers_path))

  @doc """
  Uncached single-file verification, used at execution boundaries
  (`Shuttle.FeltStores.check_starts_work/1`).
  """
  @spec verify_file(String.t(), String.t(), String.t(), keyword()) :: verdict()
  def verify_file(store_root, file_path, signers_path, opts \\ [])
      when is_binary(store_root) and is_binary(file_path) and is_binary(signers_path) do
    runner = Keyword.get(opts, :runner, Shuttle.Runner.Default)

    with {:ok, signers_real, _digest} <- check_signers_file(signers_path),
         {:ok, repo_real, git_dir, head} <- inspect_repo(store_root, runner),
         {:ok, staged_folded} <- staged_paths_folded(repo_real, head, runner),
         {:ok, tree_folded} <- head_tree_folded(repo_real, head, runner),
         {:ok, relpath} <- relative_to_repo(file_path, repo_real) do
      {verdict, _cacheable?} =
        verify_relpath(
          repo_real,
          head,
          relpath,
          file_path,
          tree_folded,
          staged_folded,
          signers_real,
          runner
        )

      with :ok <- check_held_still(repo_real, git_dir, head, runner), do: verdict
    end
  end

  @doc """
  Verifies a list of fiber file paths in `store_root`, caching definitive
  tracked verdicts keyed by `{repo_real, head_sha, signers_real, signers_sha256}`.
  In-progress Git operations and staged index changes are always checked live.

  Returns `%{file_path => verdict}`.
  """
  @spec verify_batch(String.t(), [String.t()], String.t(), keyword()) :: %{
          String.t() => verdict()
        }
  def verify_batch(store_root, file_paths, signers_path, opts \\ [])

  def verify_batch(_store_root, [], _signers_path, _opts), do: %{}

  def verify_batch(store_root, file_paths, signers_path, opts)
      when is_binary(store_root) and is_list(file_paths) and is_binary(signers_path) do
    runner = Keyword.get(opts, :runner, Shuttle.Runner.Default)
    use_cache? = Keyword.get(opts, :cache, true)

    with {:ok, signers_real, digest} <- check_signers_file(signers_path),
         {:ok, repo_real, git_dir, head} <- inspect_repo(store_root, runner),
         {:ok, staged_folded} <- staged_paths_folded(repo_real, head, runner),
         {:ok, tree_folded, cached_verdicts, tree_dirty?} <-
           load_head_cache(repo_real, head, signers_real, digest, use_cache?, runner) do
      cache_token = {head, signers_real, digest}

      {results, updated_verdicts, verdicts_dirty?} =
        Enum.reduce(file_paths, {%{}, cached_verdicts, false}, fn path, {acc, cache, dirty?} ->
          case relative_to_repo(path, repo_real) do
            {:ok, relpath} ->
              folded = canonical_fold(relpath)

              cond do
                MapSet.member?(staged_folded, folded) ->
                  verdict =
                    {:error, "#{relpath} has staged index changes not yet committed and signed"}

                  {Map.put(acc, path, verdict), cache, dirty?}

                is_binary(head) and Map.has_key?(cache, relpath) ->
                  {Map.put(acc, path, Map.fetch!(cache, relpath)), cache, dirty?}

                true ->
                  {verdict, cacheable?} =
                    verify_relpath(
                      repo_real,
                      head,
                      relpath,
                      path,
                      tree_folded,
                      staged_folded,
                      signers_real,
                      runner
                    )

                  if use_cache? and is_binary(head) and cacheable? do
                    {Map.put(acc, path, verdict), Map.put(cache, relpath, verdict), true}
                  else
                    {Map.put(acc, path, verdict), cache, dirty?}
                  end
              end

            {:error, reason} ->
              {Map.put(acc, path, {:error, reason}), cache, dirty?}
          end
        end)

      case check_held_still(repo_real, git_dir, head, runner) do
        :ok ->
          if use_cache? and is_binary(head) and (tree_dirty? or verdicts_dirty?) do
            write_cache(repo_real, cache_token, tree_folded, updated_verdicts)
          end

          results

        no_answer ->
          Map.new(file_paths, &{&1, no_answer})
      end
    else
      refusal -> Map.new(file_paths, &{&1, refusal})
    end
  end

  defp load_head_cache(_repo_real, :unborn, _signers_real, _digest, _use_cache?, _runner) do
    {:ok, %{}, %{}, false}
  end

  defp load_head_cache(repo_real, head, signers_real, digest, true, runner) do
    token = {head, signers_real, digest}

    case read_cache(repo_real, token) do
      {:ok, tree_folded, verdicts} ->
        {:ok, tree_folded, verdicts, false}

      :miss ->
        with {:ok, tree_folded} <- head_tree_folded(repo_real, head, runner) do
          {:ok, tree_folded, %{}, true}
        end
    end
  end

  defp load_head_cache(repo_real, head, _signers_real, _digest, false, runner) do
    with {:ok, tree_folded} <- head_tree_folded(repo_real, head, runner) do
      {:ok, tree_folded, %{}, false}
    end
  end

  defp verify_relpath(
         repo_real,
         head,
         relpath,
         file_path,
         tree_folded,
         staged_folded,
         signers_real,
         runner
       ) do
    folded = canonical_fold(relpath)

    cond do
      MapSet.member?(staged_folded, folded) ->
        {{:error, "#{relpath} has staged index changes not yet committed and signed"}, false}

      head == :unborn ->
        verdict =
          if Shuttle.FS.regular?(file_path),
            do: :ok,
            else: {:error, "file is not a regular file on disk"}

        {verdict, false}

      true ->
        case Map.get(tree_folded, folded, []) do
          [] ->
            verdict =
              if Shuttle.FS.regular?(file_path),
                do: :ok,
                else: {:error, "file is neither tracked in HEAD nor a regular file on disk"}

            {verdict, false}

          [tree_path] ->
            verify_head_commit(repo_real, head, tree_path, signers_real, runner)

          [_first, _second | _rest] ->
            {{:error, "ambiguous case or Unicode path collision in HEAD for #{relpath}"}, true}
        end
    end
  end

  defp inspect_repo(store_root, runner) do
    with {:ok, store_real} <- resolve_path(store_root),
         {toplevel, 0} <- git(store_real, ["rev-parse", "--show-toplevel"], runner),
         {:ok, repo_real} <- resolve_path(String.trim(toplevel)),
         :ok <- verify_repo_owns_store(store_root, store_real, repo_real),
         {:ok, git_dir} <- check_clean_git_state(repo_real, runner),
         {:ok, head} <- read_head(repo_real, runner) do
      {:ok, repo_real, git_dir, head}
    else
      {verdict, reason} when verdict in [:error, :transient] ->
        {verdict, reason}

      {output, :timeout} ->
        {:error, "git rev-parse timed out in #{store_root}: #{String.trim(output)}"}

      _ ->
        {:error, "#{store_root} is not a Git repository, so commit signatures cannot be verified"}
    end
  end

  defp read_head(repo_real, runner) do
    case git(repo_real, ["rev-parse", "--verify", "-q", "HEAD"], runner) do
      {sha, 0} ->
        {:ok, String.trim(sha)}

      {_out, _status} ->
        case git(repo_real, ["symbolic-ref", "-q", "HEAD"], runner) do
          {_ref, 0} -> {:ok, :unborn}
          _ -> {:error, "could not read HEAD in #{repo_real}"}
        end
    end
  end

  # The commands of one check read the index and `HEAD` one after another.
  # Their answers describe one state only when no Git command holds the index
  # now and `HEAD` is still the commit the check began with.
  defp check_held_still(repo_real, git_dir, head, runner) do
    with :ok <- check_index_unlocked(git_dir),
         {:ok, now} <- read_head(repo_real, runner) do
      if now == head,
        do: :ok,
        else: {:transient, "HEAD moved in #{repo_real} during the check; try again"}
    end
  end

  defp check_index_unlocked(git_dir) do
    lock = Path.join(git_dir, "index.lock")

    case Shuttle.FS.lstat(lock) do
      {:error, :enoent} ->
        :ok

      _ ->
        {:transient,
         "a Git command is changing the index (#{lock} exists); try again when it has finished"}
    end
  end

  # The Git repository must be rooted at the store itself (or its `.felt`),
  # never an arbitrary enclosing ancestor repository such as `$HOME/.git`.
  defp verify_repo_owns_store(store_root, store_real, repo_real) do
    felt_real =
      case resolve_path(Path.join(store_real, ".felt")) do
        {:ok, resolved} -> resolved
        {:error, _} -> nil
      end

    if repo_real == store_real or (is_binary(felt_real) and repo_real == felt_real) do
      :ok
    else
      {:error,
       "#{store_root} is not its own Git repository (found enclosing repo #{repo_real}), " <>
         "so commit signatures cannot be verified"}
    end
  end

  defp check_clean_git_state(repo_real, runner) do
    with {git_dir_raw, 0} <- git(repo_real, ["rev-parse", "--absolute-git-dir"], runner),
         git_dir <- String.trim(git_dir_raw),
         true <- git_dir != "",
         :ok <- check_no_in_progress_markers(git_dir),
         :ok <- check_index_unlocked(git_dir),
         :ok <- check_no_unmerged_entries(repo_real, runner) do
      {:ok, git_dir}
    else
      {verdict, reason} when verdict in [:error, :transient] -> {verdict, reason}
      {out, :timeout} -> {:error, "git state check timed out: #{String.trim(out)}"}
      _ -> {:error, "could not inspect Git state in #{repo_real}"}
    end
  end

  defp check_no_in_progress_markers(git_dir) do
    case Enum.find(@in_progress_git_markers, fn marker ->
           match?({:ok, _}, Shuttle.FS.lstat(Path.join(git_dir, marker)))
         end) do
      nil ->
        :ok

      marker ->
        {:error, "Git operation in progress (#{marker}); resolve or abort before running fibers"}
    end
  end

  defp check_no_unmerged_entries(repo_real, runner) do
    case git(repo_real, ["ls-files", "--unmerged"], runner) do
      {"", 0} ->
        :ok

      {_out, 0} ->
        {:error, "Git index has unmerged conflict entries; resolve before running fibers"}

      {out, :timeout} ->
        {:error, "git ls-files --unmerged timed out: #{String.trim(out)}"}

      {out, status} ->
        {:error, "git ls-files --unmerged exited #{inspect(status)}: #{String.trim(out)}"}
    end
  end

  defp staged_paths_folded(repo_real, :unborn, runner) do
    case git(repo_real, ["ls-files", "--cached", "-z"], runner) do
      {out, 0} ->
        {:ok, out |> String.split(<<0>>, trim: true) |> MapSet.new(&canonical_fold/1)}

      {out, :timeout} ->
        {:error, "git ls-files timed out: #{String.trim(out)}"}

      {out, status} ->
        {:error, "git ls-files exited #{inspect(status)}: #{String.trim(out)}"}
    end
  end

  defp staged_paths_folded(repo_real, head, runner) do
    case git(repo_real, ["diff", "--cached", "--name-only", "-z", head], runner) do
      {out, 0} ->
        {:ok, out |> String.split(<<0>>, trim: true) |> MapSet.new(&canonical_fold/1)}

      {out, :timeout} ->
        {:error, "git diff --cached timed out: #{String.trim(out)}"}

      {out, status} ->
        {:error, "git diff --cached exited #{inspect(status)}: #{String.trim(out)}"}
    end
  end

  defp head_tree_folded(_repo_real, :unborn, _runner), do: {:ok, %{}}

  defp head_tree_folded(repo_real, head, runner) do
    case git(repo_real, ["ls-tree", "-r", "-z", "--name-only", head], runner) do
      {out, 0} ->
        folded =
          out
          |> String.split(<<0>>, trim: true)
          |> Enum.reduce(%{}, fn entry, acc ->
            Map.update(acc, canonical_fold(entry), [entry], &[entry | &1])
          end)

        {:ok, folded}

      {out, :timeout} ->
        {:error, "git ls-tree timed out: #{String.trim(out)}"}

      {out, status} ->
        {:error, "git ls-tree exited #{inspect(status)}: #{String.trim(out)}"}
    end
  end

  defp verify_head_commit(repo_real, head, tree_path, signers_real, runner) do
    with {:ok, _sha} <- verify_content_commit(repo_real, head, tree_path, signers_real, runner) do
      verify_first_parent_commit(repo_real, head, tree_path, signers_real, runner)
    end
  end

  # History-simplified check: verifies the commit that actually authored this
  # file's content, so a signed owner merge never blesses an unsigned branch.
  defp verify_content_commit(repo_real, head, tree_path, signers_real, runner) do
    args = [
      "-c",
      "gpg.format=ssh",
      "-c",
      "gpg.ssh.allowedSignersFile=#{signers_real}",
      "log",
      "-1",
      head,
      "--format=%H%x00%G?%x00%GS",
      "--",
      tree_path
    ]

    case git(repo_real, args, runner) do
      {out, 0} ->
        case parse_log_signature(String.trim_trailing(out, "\n")) do
          {:ok, sha} -> {:ok, sha}
          {:error, reason, cacheable?} -> {{:error, reason}, cacheable?}
        end

      {out, :timeout} ->
        {{:error, "git signature verification timed out: #{String.trim(out)}"}, false}

      {out, status} ->
        {{:error, "git signature verification exited #{inspect(status)}: #{String.trim(out)}"},
         false}
    end
  end

  # First-parent check: stops an unsigned merge commit from rolling back a
  # signed mainline change (e.g. resurrecting an old active fiber) or
  # transplanting a signed commit from an unrelated repository history.
  defp verify_first_parent_commit(repo_real, head, tree_path, signers_real, runner) do
    args = [
      "-c",
      "gpg.format=ssh",
      "-c",
      "gpg.ssh.allowedSignersFile=#{signers_real}",
      "log",
      "-1",
      "--first-parent",
      head,
      "--format=%H%x00%G?%x00%GS%x00%P",
      "--",
      tree_path
    ]

    case git(repo_real, args, runner) do
      {out, 0} ->
        case String.split(String.trim_trailing(out, "\n"), <<0>>, parts: 4) do
          [sha, "G", _signer, _parents] when byte_size(sha) >= 7 ->
            {:ok, true}

          [sha, code, _signer, parents_str] when byte_size(sha) >= 7 and code != "E" ->
            verify_unsigned_forward_merge(repo_real, sha, parents_str, tree_path, runner)

          [sha, "E", _signer, _parents] ->
            {{:error,
              "commit #{short_sha(sha)} signature could not be checked (verify ssh-keygen and allowed_signers)"},
             false}

          _ ->
            {{:error, "unexpected git first-parent signature output"}, false}
        end

      {out, :timeout} ->
        {{:error, "git first-parent verification timed out: #{String.trim(out)}"}, false}

      {out, status} ->
        {{:error, "git first-parent verification exited #{inspect(status)}: #{String.trim(out)}"},
         false}
    end
  end

  # An unsigned first-parent merge commit is accepted only when it cleanly brings
  # in a signed side-branch change without rolling back a mainline change or
  # transplanting a disjoint history: a common merge-base exists between parent 1
  # and the parent carrying the file's blob, and parent 1 did not modify the file
  # after that merge-base.
  defp verify_unsigned_forward_merge(repo_real, merge_sha, parents_str, tree_path, runner) do
    case String.split(parents_str, " ", trim: true) do
      [p1 | [_ | _] = side_parents] ->
        with {:ok, merge_blob} <- blob_at(repo_real, merge_sha, tree_path, runner),
             true <- is_binary(merge_blob),
             {:ok, p_same} <-
               find_treesame_parent(repo_real, side_parents, tree_path, merge_blob, runner),
             {:ok, base} <- merge_base(repo_real, p1, p_same, runner),
             {:ok, p1_blob} <- blob_at(repo_real, p1, tree_path, runner),
             {:ok, base_blob} <- blob_at(repo_real, base, tree_path, runner),
             true <- p1_blob == base_blob do
          {:ok, true}
        else
          {:transient, reason} ->
            {{:error, reason}, false}

          _ ->
            {{:error,
              "first-parent merge #{short_sha(merge_sha)} is not signed and alters or transplants #{tree_path}"},
             true}
        end

      _ ->
        {{:error, "commit #{short_sha(merge_sha)} on first-parent history is not signed"}, true}
    end
  end

  defp find_treesame_parent(repo_real, parents, tree_path, want_blob, runner) do
    Enum.reduce_while(parents, :none, fn parent, _acc ->
      case blob_at(repo_real, parent, tree_path, runner) do
        {:ok, ^want_blob} -> {:halt, {:ok, parent}}
        {:ok, _other} -> {:cont, :none}
        {:transient, reason} -> {:halt, {:transient, reason}}
      end
    end)
  end

  defp merge_base(repo_real, a, b, runner) do
    case git(repo_real, ["merge-base", a, b], runner) do
      {out, 0} ->
        case String.trim(out) do
          "" -> :none
          sha -> {:ok, sha}
        end

      {_out, 1} ->
        :none

      {out, :timeout} ->
        {:transient, "git merge-base timed out: #{String.trim(out)}"}

      {out, status} ->
        {:transient, "git merge-base exited #{inspect(status)}: #{String.trim(out)}"}
    end
  end

  defp blob_at(repo_real, rev, tree_path, runner) do
    case git(repo_real, ["ls-tree", "-z", rev, "--", tree_path], runner) do
      {"", 0} ->
        {:ok, :absent}

      {out, 0} ->
        # Format: "<mode> <type> <sha>\t<path>\0"
        case Regex.run(~r/\A\d+\s+\S+\s+([0-9a-f]{40,64})\t/, out) do
          [_, sha] -> {:ok, sha}
          _ -> {:transient, "unexpected git ls-tree output for #{rev}:#{tree_path}"}
        end

      {out, :timeout} ->
        {:transient, "git ls-tree timed out: #{String.trim(out)}"}

      {out, status} ->
        {:transient, "git ls-tree exited #{inspect(status)}: #{String.trim(out)}"}
    end
  end

  defp parse_log_signature("") do
    {:error, "no commit found for tracked fiber", false}
  end

  defp parse_log_signature(line) do
    case String.split(line, <<0>>, parts: 3) do
      [sha, "G", _signer] when byte_size(sha) >= 7 ->
        {:ok, sha}

      [sha, "N", _] ->
        {:error, "commit #{short_sha(sha)} is not signed", true}

      [sha, "U", signer] ->
        who =
          if signer == "",
            do: "an untrusted key",
            else: "key #{signer} (not in allowed_signers)"

        {:error, "commit #{short_sha(sha)} is signed by #{who}", true}

      [sha, "B", _] ->
        {:error, "commit #{short_sha(sha)} has a bad signature", true}

      [sha, code, _] when code in ["X", "Y", "R"] ->
        {:error, "commit #{short_sha(sha)} has an expired or revoked signature (#{code})", true}

      [sha, "E", _] ->
        {:error,
         "commit #{short_sha(sha)} signature could not be checked (verify ssh-keygen and allowed_signers)",
         false}

      [sha, code, _] ->
        {:error, "commit #{short_sha(sha)} signature check returned #{inspect(code)}", false}

      _ ->
        {:error, "unexpected git signature output", false}
    end
  end

  defp short_sha(sha), do: String.slice(sha, 0, 9)

  defp canonical_fold(path) when is_binary(path) do
    case :unicode.characters_to_nfd_binary(path) do
      bin when is_binary(bin) -> String.downcase(bin)
      _ -> String.downcase(path)
    end
  end

  # The one place the daemon runs git. Every verb reads: this gate must never
  # move a ref, the index or the working tree (`no_store_sync_test.exs`).
  @read_only_verbs ~w(diff log ls-files ls-tree merge-base rev-parse symbolic-ref)

  defp git(repo_dir, args, runner) do
    verb = git_verb(args)
    verb in @read_only_verbs || raise ArgumentError, "git #{verb} is not a read-only verb"

    full_args = [
      "--no-optional-locks",
      "--literal-pathspecs",
      "-C",
      repo_dir,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      # A user's `log.showSignature` adds lines to stdout that no parser here
      # expects, which would refuse every signed store.
      "-c",
      "log.showSignature=false"
      | args
    ]

    runner.cmd("git", full_args,
      stderr_to_stdout: false,
      timeout_ms: @git_timeout_ms
    )
  end

  defp git_verb(["-c", _setting | rest]), do: git_verb(rest)
  defp git_verb([verb | _]), do: verb

  defp relative_to_repo(file_path, repo_real) do
    with {:ok, file_real} <- resolve_path(file_path) do
      rel = Path.relative_to(file_real, repo_real)

      cond do
        rel == "" or rel == "." or rel == ".." ->
          {:error, "fiber path #{file_path} is not inside repository #{repo_real}"}

        Path.type(rel) == :absolute or String.starts_with?(rel, "../") ->
          {:error, "fiber path #{file_path} resolves outside repository #{repo_real}"}

        nested_git_boundary?(Path.dirname(file_real), repo_real) ->
          {:error, "fiber path #{file_path} sits inside a nested Git repository"}

        true ->
          {:ok, rel}
      end
    end
  end

  # Rejects fibers hidden inside a nested `.git` directory or submodule under the
  # store, which would otherwise appear absent from the outer repo's HEAD.
  defp nested_git_boundary?(dir, repo_real) when dir == repo_real, do: false

  defp nested_git_boundary?(dir, repo_real) do
    parent = Path.dirname(dir)

    cond do
      match?({:ok, _}, Shuttle.FS.lstat(Path.join(dir, ".git"))) -> true
      parent == dir -> false
      true -> nested_git_boundary?(parent, repo_real)
    end
  end

  defp resolve_path(path) do
    expanded = Shuttle.Env.expand(path)

    case Shuttle.Realpath.resolve(expanded) do
      {:ok, real} -> {:ok, real}
      {:error, reason} -> {:error, "cannot resolve #{path}: #{inspect(reason)}"}
    end
  end

  defp resolve_signers_path(""), do: {:error, "allowed_signers path is empty"}

  defp resolve_signers_path(path) do
    case Shuttle.Realpath.resolve(path) do
      {:ok, real} ->
        {:ok, real}

      {:error, reason} ->
        {:error, "allowed_signers file #{path} is not accessible (#{inspect(reason)})"}
    end
  end

  defp stat_regular_signers(real) do
    case Shuttle.FS.stat(real) do
      {:ok, %File.Stat{type: :regular} = stat} ->
        {:ok, stat}

      {:ok, %File.Stat{type: other}} ->
        {:error, "allowed_signers #{real} is not a regular file (#{other})"}

      {:error, reason} ->
        {:error, "cannot stat allowed_signers #{real}: #{inspect(reason)}"}
    end
  end

  defp validate_signers_size(real, 0),
    do: {:error, "allowed_signers file #{real} is empty"}

  defp validate_signers_size(real, size) when size > @max_signers_bytes,
    do: {:error, "allowed_signers file #{real} exceeds #{@max_signers_bytes} bytes"}

  defp validate_signers_size(_real, _size), do: :ok

  defp read_signers(real) do
    case Shuttle.FS.read(real) do
      {:ok, content} -> {:ok, content}
      {:error, reason} -> {:error, "cannot read allowed_signers #{real}: #{inspect(reason)}"}
    end
  end

  defp validate_signers_entries(real, content) do
    valid? =
      content
      |> String.split(~r/\r?\n/, trim: true)
      |> Enum.map(&String.trim/1)
      |> Enum.reject(&(&1 == "" or String.starts_with?(&1, "#")))
      |> Enum.any?(fn line ->
        case String.split(line, ~r/\s+/, trim: true) do
          [_principal, _key_type, _key_data | _] -> true
          _ -> false
        end
      end)

    if valid?,
      do: :ok,
      else: {:error, "allowed_signers file #{real} contains no valid SSH key entries"}
  end

  defp cache_key(repo_real), do: Shuttle.Env.scope_key({@cache_key_prefix, repo_real})

  defp read_cache(repo_real, token) do
    case :persistent_term.get(cache_key(repo_real), nil) do
      {^token, tree_folded, verdicts} -> {:ok, tree_folded, verdicts}
      _ -> :miss
    end
  end

  defp write_cache(repo_real, token, tree_folded, verdicts) do
    :persistent_term.put(cache_key(repo_real), {token, tree_folded, verdicts})
  end
end
