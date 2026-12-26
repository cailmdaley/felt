defmodule Shuttle.FeltStores do
  @moduledoc """
  Reads and persists felt's configured store list.

  Resolution order:

    1. `SHUTTLE_STORES` env (comma-separated)
    2. persisted registry `~/.config/shuttle/stores.json`

  The registry is the source of truth — there is no implicit default store. An
  empty env *and* an empty/absent registry resolve to `[]`; register a store
  explicitly. Saving an empty list deletes the registry file.

  The registry also says whose notes may start work. `felt_stores` lists the
  stores whose notes may; `notes_only` lists stores that are read, searched and
  shown while their notes start nothing; `allowed_signers` maps a listed store
  to an OpenSSH `allowed_signers` file so only fibers whose latest commit carries
  a valid SSH signature from one of those keys may start work. A store reached
  only through a mount may not until it is listed in `felt_stores`, since whoever
  can write to the store holding the mount, or to the mounted one, must not be
  able to grant it. `SHUTTLE_STORES` replaces the whole file, and every store in
  it may.

  `Shuttle.Poller.Discovery.candidates/2` keeps the rows of notes-only stores
  out of everything the Poller acts on, and `check_starts_work/1` is the question
  every launch asks of the document it will work from.

  A registry that cannot be read or parsed keeps the lists last read from it. So
  does one whose `allowed_signers` would check no store it lists (a misspelt key,
  or a path in neither list), since the store it means would start work unchecked.
  """

  alias Shuttle.{CommitSignature, PathListConfig}
  require Logger

  def excluded_stores,
    do: :persistent_term.get(Shuttle.Env.scope_key({__MODULE__, :excluded}), [])

  defp publish_excluded(stores) do
    stores = stores |> Enum.uniq() |> Enum.sort_by(& &1.path)
    previous = excluded_stores()

    for store <- stores, store not in previous do
      Logger.warning("Autonomous store walk excluded #{store.path}: #{store.reason}")
    end

    :persistent_term.put(Shuttle.Env.scope_key({__MODULE__, :excluded}), stores)
  end

  @doc """
  Stores whose last symlinked-substore discovery failed, as
  `%{path: store, reason: reason}`. Empty after a clean expansion.
  """
  def substore_discovery_errors,
    do: :persistent_term.get(Shuttle.Env.scope_key({__MODULE__, :discovery_errors}), [])

  defp exclusion(path, reason \\ "protected_folder"), do: %{path: path, reason: reason}

  # A fiber address qualified by its store's name, as felt writes it: a URL's
  # scheme is followed by a slash and never matches.
  @store_ref ~r/\A([a-z][a-z0-9-]*):([^\/].*)\z/s

  @doc "Splits `store:path` into the store's name and the fiber's id there; nil for any other reference."
  @spec split_ref(String.t()) :: {String.t(), String.t()} | nil
  def split_ref(ref) do
    case Regex.run(@store_ref, ref, capture: :all_but_first) do
      [name, id] -> {name, id}
      nil -> nil
    end
  end

  @doc """
  The stores felt names on this host (`felt stores`), as `{name, root}` with
  `root` the resolved `.felt`. A name only spells links: what this daemon polls
  and dispatches from is `configured_stores/0`. Empty when none is named or felt
  cannot say.
  """
  @spec named_stores(store_list()) :: [{String.t(), String.t()}]
  def named_stores([]), do: []

  def named_stores([store | _]) do
    with {output, 0} <-
           runner().cmd("felt", ["-C", store, "stores", "-j"], stderr_to_stdout: false),
         {:ok, rows} when is_list(rows) <- Jason.decode(output) do
      for %{"name" => name, "dir" => dir, "mounted" => true} <- rows,
          do: {name, store_felt_realpath(dir)}
    else
      _ -> []
    end
  end

  @doc "The name among `named` of the store whose directory holds the resolved `path`, innermost first."
  @spec name_holding([{String.t(), String.t()}], String.t() | nil) :: String.t() | nil
  def name_holding(named, path) when is_binary(path) do
    named
    |> Enum.filter(fn {_name, root} -> inside?(path, root) end)
    |> Enum.max_by(fn {_name, root} -> byte_size(root) end, fn -> {nil, nil} end)
    |> elem(0)
  end

  def name_holding(_named, _path), do: nil

  defp protected_store?(store),
    do: Shuttle.FS.protected?(store) or Shuttle.FS.protected?(store_felt_realpath(store))

  @spec_ %{
    env: "SHUTTLE_STORES",
    config_env: "SHUTTLE_STORES_FILE",
    default_path: "~/.config/shuttle/stores.json",
    json_key: "felt_stores",
    second_key: "notes_only",
    map_key: "allowed_signers"
  }

  @type store_list :: [String.t()]

  @expanded_cache_key {__MODULE__, :expanded_stores}
  # The poller refreshes symlink topology on this cadence. Child-process
  # discovery keeps metadata traversal outside the VM's CPU budget.
  @expansion_refresh_ms 300_000
  # After a failed discovery the poller retries sooner, so a transient failure
  # does not hide a substore's fibers for a full refresh period.
  @failed_expansion_retry_ms 30_000

  @doc """
  The configured stores, expanded with symlinked substores.

  A cache read — the walk runs in the poll cycle's Task
  (`refresh_expanded_stores/0`), never on a request process. The exception is a
  cold start: the first call for a given base list, which includes a
  just-changed `SHUTTLE_STORES`/registry. Discovery failures retain the last
  expansion for the same base, or the current base stores if none is cached,
  until a poll refresh, and are reported by `substore_discovery_errors/0`.
  """
  @spec configured_stores() :: store_list()
  def configured_stores, do: tolerant_expansion(:infinity)

  @doc """
  Configured stores that are not mounted as symlinked substores inside another
  configured store. `shuttle find` already traverses mounted substores, so
  searching these roots covers every store without walking the enclosing store
  multiple times.
  """
  @spec top_level_stores() :: store_list()
  def top_level_stores do
    case configured_stores() do
      [] ->
        []

      expanded ->
        case :persistent_term.get(Shuttle.Env.scope_key({__MODULE__, :top_level_stores}), :none) do
          top when is_list(top) -> top
          :none -> expanded
        end
    end
  end

  @doc "Expanded stores, retaining the last good list or reporting a cold registry failure."
  @spec read_configured_stores() :: {:ok, store_list()} | {:error, :unavailable}
  def read_configured_stores, do: cached_expansion(:infinity)

  defp tolerant_expansion(max_age_ms) do
    case cached_expansion(max_age_ms) do
      {:ok, stores} -> stores
      {:error, :unavailable} -> []
    end
  end

  @doc """
  Re-walk the stores for symlinked substores and publish the result for
  `configured_stores/0` to read.

  The poller calls this from its poll Task, so the cost lands off-process on a
  cadence the daemon owns; within `@expansion_refresh_ms` of the last walk
  (`@failed_expansion_retry_ms` while `substore_discovery_errors/0` is
  non-empty) it is itself just a cache read.
  """
  @spec refresh_expanded_stores() :: store_list()
  def refresh_expanded_stores do
    tolerant_expansion(
      if substore_discovery_errors() == [],
        do: @expansion_refresh_ms,
        else: @failed_expansion_retry_ms
    )
  end

  # Cached by both lists, so a config change attempts discovery immediately,
  # a store's move from one list to the other included.
  # `:infinity` sorts above every integer, so the read path takes the cached
  # branch whenever an entry for this base exists.
  defp cached_expansion(max_age_ms) do
    now = System.monotonic_time(:millisecond)

    case {read_lists(), :persistent_term.get(Shuttle.Env.scope_key(@expanded_cache_key), :none)} do
      {{:ok, lists}, {lists, expanded, walked_at}} when now - walked_at < max_age_ms ->
        {:ok, expanded}

      {{:error, _reason}, _cached} ->
        {:error, :unavailable}

      {{:ok, {starting, notes_only, _signers} = lists}, cached} ->
        warm? = match?({^lists, _expanded, _walked_at}, cached)
        base = Enum.uniq(starting ++ notes_only)
        fallback = if warm?, do: elem(cached, 1), else: base

        {expanded, top_level, excluded, failures} =
          expand_with_symlinked_substores(base, marks(lists), fallback)

        publish_excluded(excluded)
        publish_discovery_errors(failures, warm?)

        # Cache the attempt too, stamped when it finished: failed discovery
        # retains the same base's list, and only the poller's next refresh
        # retries, never a request read.
        :persistent_term.put(
          Shuttle.Env.scope_key(@expanded_cache_key),
          {lists, expanded, System.monotonic_time(:millisecond)}
        )

        :persistent_term.put(
          Shuttle.Env.scope_key({__MODULE__, :top_level_stores}),
          top_level
        )

        {:ok, expanded}
    end
  end

  # Warns for each failure whose store or reason differs from the last
  # published set, so a repeating failure warns once and a changed one warns
  # again, and notes each store that no longer fails.
  defp publish_discovery_errors(failures, warm?) do
    previous = substore_discovery_errors()
    errors = Enum.map(failures, &Map.take(&1, [:path, :reason]))

    fallback =
      if warm?, do: "keeping its last discovered substores", else: "no substores known yet"

    for %{path: path, reason: reason, elapsed_ms: elapsed_ms} = failure <- failures,
        Map.take(failure, [:path, :reason]) not in previous do
      Logger.warning(
        "Substore discovery failed for #{path} after #{elapsed_ms}ms: #{reason}; " <>
          "#{fallback}, retrying in #{div(@failed_expansion_retry_ms, 1000)}s"
      )
    end

    failing = MapSet.new(errors, & &1.path)

    for %{path: path} <- previous, path not in failing do
      Logger.info("Substore discovery recovered for #{path}")
    end

    if errors != previous,
      do: :persistent_term.put(Shuttle.Env.scope_key({__MODULE__, :discovery_errors}), errors)
  end

  @doc """
  The configured store list before symlink-substore expansion, the stores whose
  notes may start work first.

  This is the human-curated registry: `SHUTTLE_STORES` when explicitly set,
  otherwise both persisted `~/.config/shuttle/stores.json` lists. Use this for picker
  surfaces that should reflect the canonical city list. Use `configured_stores/0`
  for daemon polling/resolution, where symlinked substores must be expanded.
  """
  @spec configured_base_stores() :: store_list()
  def configured_base_stores do
    case read_listed() do
      {:ok, stores} -> stores
      {:error, _reason} -> []
    end
  end

  defp read_listed do
    with {:ok, {starting, notes_only, _signers}} <- read_lists(),
         do: {:ok, Enum.uniq(starting ++ notes_only)}
  end

  @lists_key {__MODULE__, :lists}

  # Both lists and the allowed_signers map, `{starting, notes_only, signers}`.
  # A registry that exists but cannot be read (EMFILE under load) or parsed
  # (half-saved by hand) is not an empty one: reading it so would drop every
  # store and its mark. The last good config stands until a read succeeds;
  # `{:error, reason}` when there is none yet.
  defp read_lists do
    key = Shuttle.Env.scope_key(@lists_key)

    case read_checked_lists() do
      {:ok, lists} ->
        :persistent_term.put(key, lists)
        {:ok, lists}

      {:error, _reason} = error ->
        warn_invalid()

        case :persistent_term.get(key, nil) do
          nil -> error
          lists -> {:ok, lists}
        end
    end
  end

  defp read_checked_lists do
    with {:ok, lists} <- PathListConfig.read_configured_with_map(@spec_) do
      if unlisted_signed_store(lists), do: {:error, :malformed}, else: {:ok, lists}
    end
  end

  # Every read asks for the lists, so the same problem is logged once an hour.
  @warn_every_ms 3_600_000

  defp warn_invalid do
    problem = registry_problem()
    key = {__MODULE__, :warned}

    if Shuttle.RuntimeCache.peek(key) != {:ok, problem} do
      Shuttle.RuntimeCache.put(key, problem, @warn_every_ms)
      Logger.warning("Store registry not applied: #{problem}")
    end
  end

  # Why the registry on disk cannot be used, in the words Settings refuses it with.
  defp registry_problem do
    with {:ok, text} <- Shuttle.RuntimeDocuments.read(config_path()),
         {:error, problem} <- Shuttle.ConfigFiles.validate(:stores, text) do
      "#{config_path()}: #{problem}"
    else
      _ -> "#{config_path()} cannot be read"
    end
  end

  @doc "The unknown key of a decoded `stores.json` that reads like a misspelt `allowed_signers`, or nil."
  @spec misspelt_signers_key(map()) :: String.t() | nil
  def misspelt_signers_key(document), do: PathListConfig.misspelt_map_key(@spec_, document)

  @doc "The first `allowed_signers` store that is in neither list, or nil."
  @spec unlisted_signed_store({[term()], [term()], PathListConfig.path_map()}) :: String.t() | nil
  def unlisted_signed_store({_starting, _notes_only, signers}) when signers == %{}, do: nil

  def unlisted_signed_store({starting, notes_only, signers}) do
    listed =
      for store <- starting ++ notes_only, is_binary(store), do: realpath(String.trim(store))

    Enum.find(Map.keys(signers), &(realpath(String.trim(&1)) not in listed))
  end

  @doc """
  The store holding the fiber file at `path` (felt's symlink-resolved one) when
  its notes may not start work on this host, else nil.

  The innermost listed store whose resolved `.felt` contains the path decides,
  and a store in both lists is notes only. A path inside no listed store, which
  is how a store reached only through a mount reads, may not start work.
  """
  @spec notes_only_store(String.t() | nil, [mark()] | :unreadable) :: String.t() | nil
  def notes_only_store(path, marks \\ marks())

  def notes_only_store(path, marks) do
    case store_policy(path, marks) do
      {:ok, _store, nil} -> nil
      {:signed, _store, _signers} -> nil
      {:notes_only, store} -> store
      :unreadable -> (is_binary(path) && enclosing_store(path)) || "an unlisted store"
    end
  end

  defp store_policy(_path, :unreadable), do: :unreadable

  defp store_policy(path, marks) do
    holding =
      if is_binary(path) and is_list(marks),
        do: Enum.filter(marks, fn {root, _store, _starts?, _signers} -> inside?(path, root) end),
        else: []

    # `false` sorts before `true`, so a root in both lists reads as notes only.
    case Enum.min_by(holding, fn {root, _, starts?, _} -> {-byte_size(root), starts?} end, fn ->
           nil
         end) do
      {_root, store, true, nil} -> {:ok, store, nil}
      {_root, store, true, signers} -> {:signed, store, signers}
      {_root, store, false, _} -> {:notes_only, store}
      nil -> {:notes_only, (is_binary(path) && enclosing_store(path)) || "an unlisted store"}
    end
  end

  # Each listed store's resolved `.felt`, the store, whether its notes may
  # start work, and its optional `allowed_signers` file. A notes-only store is
  # marked at its own directory too: cloned inside another store's `.felt`, its
  # files outside its inner `.felt` are that store's notes, and whoever writes
  # to the clone writes them.
  @typep mark :: {String.t(), String.t(), boolean(), String.t() | nil}
  defp marks do
    case read_lists() do
      {:ok, lists} -> marks(lists)
      {:error, _reason} -> :unreadable
    end
  end

  defp marks({starting, notes_only, signers}) do
    # Never resolve a symlinked `.felt` for a restricted store (`notes_only` or
    # `allowed_signers`), or an attacker replacing `<shared>/.felt` with a link
    # to another local store could cross-contaminate that store's policy.
    signers_by_store =
      Map.new(signers, fn {store, file} -> {realpath(store), file} end)

    signers_by_root =
      for {store, file} <- signers,
          not felt_symlink?(store),
          into: %{},
          do: {store_felt_realpath(store), file}

    Enum.flat_map([{starting, true}, {notes_only, false}], fn {stores, starts?} ->
      Enum.flat_map(stores, fn store ->
        if protected_store?(store) do
          []
        else
          felt_link? = felt_symlink?(store)
          store_real = realpath(store)
          felt_root = store_felt_realpath(store)
          declared_signer = Map.get(signers_by_store, store_real)

          cond do
            not starts? ->
              if felt_link?,
                do: [{store_real, store, false, nil}],
                else: [{felt_root, store, false, nil}, {store_real, store, false, nil}]

            not is_nil(declared_signer) and felt_link? ->
              # A signature-gated store whose `.felt` became a symlink is
              # quarantined at its own directory without touching the link target.
              [{store_real, store, false, nil}]

            not is_nil(declared_signer) ->
              # Mark the store directory itself as notes_only so files committed
              # outside `<store>/.felt` cannot execute via an enclosing unsigned
              # store (e.g. a signed store nested inside an aggregate store).
              [{felt_root, store, true, declared_signer}, {store_real, store, false, nil}]

            not felt_link? and Map.has_key?(signers_by_root, felt_root) ->
              [
                {felt_root, store, true, Map.fetch!(signers_by_root, felt_root)},
                {store_real, store, false, nil}
              ]

            true ->
              [{felt_root, store, true, nil}]
          end
        end
      end)
    end)
  end

  @doc "Whether the notes of `store` itself may start work."
  @spec starts_work?(String.t(), [mark()] | :unreadable) :: boolean()
  def starts_work?(store, marks \\ marks()),
    do: notes_only_store(store_felt_realpath(store), marks) == nil

  defp follows_mounts?(store, marks),
    do: match?({:ok, _, nil}, store_policy(store_felt_realpath(store), marks))

  @doc """
  Stamp `notes_only: true` on each entry whose fiber may not start work. While
  a signature check has no answer, an entry unchanged since `split_starting/1`
  last accepted it stays unstamped.
  """
  def stamp_notes_only(entries) do
    marks = marks()
    verdicts = batch_verify_paths(Enum.map(entries, & &1.fiber["path"]), marks)
    accepted = last_accepted(verdicts, marks)

    Enum.map(entries, fn %{fiber: fiber} = entry ->
      last = accepted[fiber["path"]]

      if path_starts_work?(fiber["path"], marks, verdicts) or
           (last != nil and last["modified_at"] == fiber["modified_at"]),
         do: entry,
         else: Map.put(entry, :notes_only, true)
    end)
  end

  @doc """
  `{store, row}` pairs split into those that may start work and the
  notes-only/unsigned rest.

  While a signature check has no answer (`Shuttle.CommitSignature`), a row
  accepted before is replaced by the row as it was then, so a passing Git
  failure neither empties the board nor lets in what was not checked. This
  keeps rows only: every launch asks `check_starts_work/1`, which refuses
  without an answer.
  """
  @spec split_starting([pair]) :: {[pair], [pair]} when pair: {String.t(), map()}
  def split_starting(pairs) do
    marks = marks()
    verdicts = batch_verify_paths(Enum.map(pairs, fn {_store, row} -> row["path"] end), marks)
    accepted = last_accepted(verdicts, marks)

    {starting, rest} =
      pairs
      |> Enum.map(fn {store, row} -> {store, Map.get(accepted, row["path"], row)} end)
      |> Enum.split_with(fn {_store, row} ->
        is_map_key(accepted, row["path"]) or path_starts_work?(row["path"], marks, verdicts)
      end)

    remember_accepted(starting, marks)
    {starting, rest}
  end

  # The accepted rows of each signed store as of its last split, by path.
  # Every split sees whole listings, so each replaces the last.
  @accepted_ttl_ms 3_600_000

  defp remember_accepted(starting, marks) do
    starting
    |> Enum.map(&elem(&1, 1))
    |> Enum.group_by(&store_policy(&1["path"], marks))
    |> Enum.each(fn
      {{:signed, _store, _signers} = policy, rows} ->
        Shuttle.RuntimeCache.put(
          {__MODULE__, :accepted, policy},
          Map.new(rows, &{&1["path"], &1}),
          @accepted_ttl_ms
        )

      _ ->
        :ok
    end)
  end

  # What `remember_accepted/2` holds for the paths whose check has no answer.
  defp last_accepted(verdicts, marks) do
    unanswered = for {path, {:transient, _reason}} <- verdicts, do: path

    unanswered
    |> Enum.group_by(&store_policy(&1, marks))
    |> Enum.reduce(%{}, fn {policy, paths}, acc ->
      case Shuttle.RuntimeCache.peek({__MODULE__, :accepted, policy}) do
        {:ok, rows} -> Map.merge(acc, Map.take(rows, paths))
        :miss -> acc
      end
    end)
  end

  defp batch_verify_paths(paths, :unreadable), do: Map.new(paths, &{&1, {:error, :unreadable}})

  defp batch_verify_paths(paths, marks) do
    paths
    |> Enum.filter(&is_binary/1)
    |> Enum.uniq()
    |> Enum.reduce(%{}, fn path, groups ->
      case store_policy(path, marks) do
        {:signed, store, signers} ->
          Map.update(groups, {store, signers}, [path], &[path | &1])

        _ ->
          groups
      end
    end)
    |> Enum.reduce(%{}, fn {{store, signers}, group_paths}, acc ->
      Map.merge(acc, CommitSignature.verify_batch(store, group_paths, signers))
    end)
  end

  defp path_starts_work?(path, marks, verdicts) do
    case store_policy(path, marks) do
      {:ok, _store, nil} -> true
      {:signed, _store, _signers} -> Map.get(verdicts, path) == :ok
      _ -> false
    end
  end

  @doc """
  Whether `fiber` may start work: `:ok`, or a refusal naming the store and
  setting (or commit-signature failure), in the shape
  `Shuttle.Dispatcher.refusal?/2` surfaces render verbatim. A signature check
  that has no answer while Git changes the store refuses as
  `:backend_not_ready`, which the Poller retries on its next pass.
  """
  @spec check_starts_work(map()) ::
          :ok | {:error, {:notes_only | :backend_not_ready, String.t()}}
  def check_starts_work(fiber) do
    marks = marks()
    path = fiber["path"]

    case store_policy(path, marks) do
      {:ok, _store, nil} ->
        :ok

      {:signed, store, signers} ->
        case CommitSignature.verify_file(store, path, signers) do
          :ok ->
            :ok

          {:error, reason} ->
            {:error,
             {:notes_only, "#{store} requires commits signed by a key in #{signers}: #{reason}."}}

          {:transient, reason} ->
            {:error,
             {:backend_not_ready, "#{store}'s commit signatures can't be checked yet: #{reason}."}}
        end

      :unreadable ->
        {:error,
         {:notes_only,
          "#{registry_problem()}. No store on this host may start work until it is repaired."}}

      {:notes_only, store} ->
        {:error,
         {:notes_only,
          "#{store} is notes only on this host: its notes are read and shown but start no work. " <>
            "To let them, #{how_to_list()}."}}
    end
  end

  defp how_to_list do
    if PathListConfig.env_override?(@spec_),
      do: "add the store to SHUTTLE_STORES, which this daemon reads in place of its store file",
      else: "list the store under felt_stores in #{config_path()} (Settings → Notes & tasks)"
  end

  @doc """
  Every store this daemon watches, as `%{path:, starts_work:, listed:}` plus
  `allowed_signers` / `allowed_signers_ok` when commit signing is configured;
  `listed` is false for one reached only through a mount.
  """
  def report do
    marks = marks()
    listed = if is_list(marks), do: MapSet.new(marks, &elem(&1, 0)), else: MapSet.new()

    for store <- configured_stores() do
      root = store_felt_realpath(store)

      base = %{
        path: store,
        starts_work: starts_work?(store, marks),
        listed: root in listed
      }

      case store_policy(root, marks) do
        {:signed, _store, signers} ->
          Map.merge(base, %{
            allowed_signers: signers,
            allowed_signers_ok: CommitSignature.valid_signers_file?(signers)
          })

        _ ->
          base
      end
    end
  end

  # Expand a store list with the project roots of any **symlinked substores**
  # reachable from each store's `.felt/`.
  #
  # A project-canonical substore — `~/loom/.felt/science/group/project ->
  # .../code/project/.felt` — is physically rooted *outside* the store it is
  # linked into, and the poller enumerates a fiber only from the store where it
  # physically roots. Following the link makes configuring just `~/loom`
  # sufficient: the project root is auto-discovered, no per-substore config. The
  # scan recurses (substores nest as `science/group/project`, so a shallow scan
  # would silently drop them), and dedup is by `store_felt_realpath/1` — the same
  # canonicalization the ownership check uses — so a store reached two ways is
  # listed once and no two stores enumerate the same fibers. Dangling symlinks and
  # links resolving back inside the linking store are skipped.
  #
  # Only links in stores that start work are followed: whoever writes to a
  # notes-only store could otherwise add any number of stores to this list. For
  # the same reason a notes-only store whose `.felt` is itself a link is left
  # out, since the link may lead to any directory on the disk.
  #
  # When any store's discovery fails, `fallback` — the last expansion for this
  # base, or the base itself — is merged with what the other stores freshly
  # discovered, so the failing store keeps its substores and the rest gain new
  # ones. A link removed meanwhile stays listed until every store discovers
  # cleanly. The failures are returned for reporting.
  defp expand_with_symlinked_substores(stores, marks, fallback) do
    {excluded, stores} = Enum.split_with(stores, &protected_store?/1)
    excluded = Enum.map(excluded, &exclusion/1)

    stores
    |> Enum.filter(&follows_mounts?(&1, marks))
    |> Enum.reduce({[], excluded, []}, fn store, {discovered, excluded, failures} ->
      started = System.monotonic_time(:millisecond)

      case symlinked_substore_roots(store, marks) do
        {:ok, roots, skipped} ->
          {discovered ++ roots, excluded ++ skipped, failures}

        {:error, reason} ->
          elapsed_ms = System.monotonic_time(:millisecond) - started

          {discovered, excluded,
           failures ++ [%{path: store, reason: reason, elapsed_ms: elapsed_ms}]}
      end
    end)
    |> then(fn {discovered, excluded, failures} ->
      retained = if failures == [], do: [], else: fallback

      {late_excluded, candidates} =
        Enum.split_with(
          Enum.map(stores ++ discovered ++ retained, &Shuttle.Env.expand/1),
          &protected_store?/1
        )

      {linked, candidates} =
        Enum.split_with(candidates, &(felt_symlink?(&1) and not follows_mounts?(&1, marks)))

      late_excluded =
        Enum.map(late_excluded, &exclusion/1) ++ Enum.map(linked, &exclusion(&1, "linked_felt"))

      expanded =
        candidates
        # The poller skips stores whose `.felt` is a symlink. Prefer the
        # real-directory store when two stores share a `.felt` realpath.
        |> Enum.sort_by(&felt_symlink?/1)
        |> Enum.uniq_by(&store_felt_realpath/1)

      mounted_realpaths = MapSet.new(discovered, &store_felt_realpath/1)

      top_level =
        case Enum.reject(expanded, &MapSet.member?(mounted_realpaths, store_felt_realpath(&1))) do
          [] -> expanded
          roots -> roots
        end

      {expanded, top_level, excluded ++ late_excluded, failures}
    end)
  end

  @doc """
  Realpath of `<store>/.felt`, resolving symlinks along the path so the ownership
  prefix matches felt's symlink-resolved `path`. See `Shuttle.Realpath`.

  This is the prefix both ownership checks build on — this module's
  `store_for_fiber/2` and `Shuttle.Poller.Discovery`'s listing — so they must
  canonicalize identically or a store enumerates fibers the other drops.
  Falls back to the expanded path when resolution fails.
  """
  @spec store_felt_realpath(String.t()) :: String.t()
  def store_felt_realpath(store) do
    store |> Path.join(".felt") |> realpath()
  end

  defp realpath(path) do
    path = Shuttle.Env.expand(path)

    case Shuttle.Realpath.resolve(path) do
      {:ok, resolved} -> resolved
      {:error, _} -> path
    end
  end

  # True when `<store>/.felt` is itself a symlink rather than a real directory.
  # Such a store is skipped by the poller's enumerator, so it must lose a dedup
  # tie to a real-directory store sharing the same `.felt/` realpath.
  defp felt_symlink?(store) do
    case Shuttle.FS.lstat(Path.join(Shuttle.Env.expand(store), ".felt")) do
      {:ok, %File.Stat{type: :symlink}} -> true
      _ -> false
    end
  end

  # Project roots of symlinked substores reachable under `<store>/.felt/`: every
  # entry that is a symlink resolving to a real directory named `.felt` yields
  # that `.felt`'s parent. `shuttle scan-substores` walks REAL subdirectories
  # concurrently at any depth (substores nest as `science/group/project`) but
  # never follows a symlink during traversal — a substore link is *detected*,
  # not *descended*, so the walk cannot loop or wander into another store's
  # tree. A root that lands back inside the linking store is dropped (the store
  # already enumerates it). Entries in directories at depth 0..16 are inspected,
  # so links at depth 17 are included. The cap bounds traversal of pathological
  # trees.
  @max_substore_scan_depth 16
  @substore_scan_timeout_ms 60_000
  @substore_scan_max_output_bytes 4 * 1024 * 1024

  defp symlinked_substore_roots(store, marks) do
    # Resolve the starting directory so a configured symlink-.felt view is
    # scanned too; links within that tree are listed, never followed.
    store_real = store_felt_realpath(store)

    case if(Shuttle.FS.protected?(store_real), do: {"", 0}, else: substore_links(store_real)) do
      {output, 0} ->
        {roots, skipped} =
          output
          |> String.split(<<0>>, trim: true)
          |> Enum.filter(&match?({:ok, _, nil}, store_policy(&1, marks)))
          |> Enum.reduce({[], []}, fn path, {roots, skipped} ->
            case Shuttle.Realpath.resolve(path) do
              {:ok, real} ->
                cond do
                  Path.basename(real) != ".felt" ->
                    {roots, skipped}

                  Shuttle.FS.protected?(real) ->
                    {roots, [exclusion(path) | skipped]}

                  not inside?(real, store_real) and Shuttle.FS.dir?(real) ->
                    {[Path.dirname(real) | roots], skipped}

                  true ->
                    {roots, skipped}
                end

              {:error, _} ->
                {roots, skipped}
            end
          end)

        {:ok, Enum.reverse(roots), skipped}

      # The runner's own message for a binary it could not run.
      {message, status} when status in [126, 127] ->
        {:error, "exit #{status}: #{message}"}

      # Partial stdout from a failed scan is NUL-delimited paths, not a message.
      {_output, status} when is_integer(status) ->
        {:error, "exit #{status}"}

      {"", reason} ->
        {:error, to_string(reason)}

      {message, reason} ->
        {:error, "#{reason}: #{message}"}
    end
  end

  # An absent `.felt` has no links. Check only the root, never each entry;
  # other filesystem errors remain discovery failures rather than empty scans.
  defp substore_links(dir) do
    case Shuttle.FS.stat(dir) do
      {:error, reason} when reason in [:enoent, :enotdir] ->
        {"", 0}

      {:ok, %File.Stat{type: :directory}} ->
        runner().cmd(
          "shuttle",
          [
            "scan-substores",
            "--root",
            dir,
            "--max-depth",
            Integer.to_string(@max_substore_scan_depth + 1)
          ],
          stderr_to_stdout: false,
          timeout_ms: @substore_scan_timeout_ms,
          max_output_bytes: @substore_scan_max_output_bytes
        )

      {:ok, _stat} ->
        {"", 0}

      {:error, reason} ->
        {"", reason}
    end
  rescue
    # Port launch resource failures are unknown discovery, not an empty tree.
    # Keep the same fallback and retry cadence as a failed child process.
    error in [ErlangError, SystemLimitError, ArgumentError] ->
      {Exception.message(error), :launch_failed}
  end

  defp inside?(path, prefix), do: path == prefix or String.starts_with?(path, prefix <> "/")

  @doc """
  Resolve which configured felt store owns `fiber_id`, as `{:ok, store}`,
  `{:error, :not_found}`, `{:error, :timeout}`, or `{:error, :unavailable}`. Thin wrapper over
  `resolve_fiber/1` returning just the owning store root.
  """
  @type resolved_fiber :: %{
          store: String.t(),
          fiber_id: String.t(),
          path: String.t(),
          uid: String.t() | nil
        }

  @spec store_for_fiber(String.t()) ::
          {:ok, String.t()} | {:error, :not_found | :timeout | :unavailable}
  def store_for_fiber(fiber_id) do
    with {:ok, stores} <- read_configured_stores(), do: store_for_fiber(fiber_id, stores)
  end

  @spec store_for_fiber(String.t(), store_list()) ::
          {:ok, String.t()} | {:error, :not_found | :timeout}
  def store_for_fiber(fiber_id, stores) do
    case resolve_fiber(fiber_id, stores) do
      {:ok, %{store: store}} -> {:ok, store}
      {:error, _} = error -> error
    end
  end

  @doc """
  Resolve a public fiber identifier to the felt address Shuttle can shell out to.

  Resolution asks `felt show -j` for the physical `path`, namespace-relative
  `id`, and intrinsic `uid`.
  Paths, `store:path` addresses and ULIDs use `--exact`, so an absent path cannot
  resolve to a same-leaf fiber elsewhere in the store.
  Bare names on the read surface retain felt's interactive name resolution.
  Lifecycle requests use `resolve_request/1`, which is exact for every identifier.

  Returns `%{store, fiber_id, path, uid}` where `store` is the owning store root
  (for shelling subsequent felt commands), `fiber_id` is felt's addressable
  slug, `path` is the absolute on-disk file, and `uid` is the intrinsic identity
  when felt carries one.

  `{:error, :timeout}` and `{:error, :not_found}` are distinct on purpose:
  a `:not_found` is felt's authoritative "no store owns this fiber", while a
  `:timeout` means a wedged store never answered — the world is UNKNOWN, and a
  caller that treated it as absence would act against the wrong store (the
  kanban's Resume falling back to a default store, a lifecycle verb 404ing a
  fiber that exists). A timeout on one store never masks a positive resolution
  from another: the scan finishes, and only an otherwise-empty result reports
  `:timeout`. A cold registry read failure reports `{:error, :unavailable}`
  because no trusted store list is available to establish absence.
  """
  @spec resolve_fiber(String.t()) ::
          {:ok, resolved_fiber()} | {:error, :not_found | :timeout | :unavailable}
  def resolve_fiber(identifier) when is_binary(identifier) do
    with {:ok, stores} <- read_configured_stores(), do: resolve_fiber(identifier, stores)
  end

  @doc """
  `resolve_fiber/1` with its failures mapped into the CLI-result error
  vocabulary the lifecycle and felt-edit surfaces render.

  Missing fibers, timed-out lookups, and an unavailable store registry remain
  distinct. Transient failures carry a three-tuple so callers can report
  unavailability without claiming that a fiber is absent.
  """
  @spec resolve_fiber_or_error(String.t()) ::
          {:ok, resolved_fiber()}
          | {:error, String.t()}
          | {:error, :timeout | :unavailable, String.t()}
  def resolve_fiber_or_error(identifier) when is_binary(identifier) do
    case resolve_fiber(identifier) do
      {:ok, resolved} -> {:ok, resolved}
      {:error, :not_found} -> {:error, "fiber not found: #{identifier}"}
      {:error, :unavailable} -> {:error, :unavailable, "felt store registry unavailable"}
      {:error, :timeout} -> {:error, :timeout, "felt timed out resolving #{identifier}"}
      {:error, reason} -> {:error, "felt failed resolving #{identifier}: #{inspect(reason)}"}
    end
  end

  @doc "Resolve an exact namespace path or intrinsic UID for a lifecycle write."
  def resolve_request(identifier, path_hint \\ nil) do
    stores = configured_stores()

    hinted =
      if Shuttle.ULID.valid?(identifier) and is_binary(path_hint) and path_hint != "" do
        Enum.find_value(stores, fn store ->
          case show_resolution([store], path_hint, true) do
            %{uid: ^identifier} = resolved -> {:ok, resolved}
            :timeout -> {:error, :timeout}
            {:error, _} = error -> error
            _ -> nil
          end
        end)
      end

    case hinted || resolve_with(identifier, stores, true) do
      {:ok, resolved} -> {:ok, resolved}
      {:error, :not_found} -> {:error, :not_found, missing_on_host(identifier)}
      {:error, :unavailable} -> {:error, :unavailable, "felt store registry unavailable"}
      {:error, :timeout} -> {:error, :timeout, "felt timed out resolving #{identifier}"}
      {:error, reason} -> {:error, "felt failed resolving #{identifier}: #{inspect(reason)}"}
    end
  end

  def missing_on_host(identifier),
    do: "fiber not found on #{Shuttle.Poller.own_host_id()}: #{identifier}"

  @doc """
  As `resolve_fiber/1`, but resolves against an explicit `stores` list
  rather than the globally-configured stores. The Poller passes its own
  `state.felt_stores` so cold-path store resolution honors the exact store set
  that daemon instance is configured for (which may differ from the global
  `configured_stores/0`, e.g. in tests or multi-store overrides).
  """
  @spec resolve_fiber(String.t(), store_list()) ::
          {:ok, resolved_fiber()} | {:error, :not_found | :timeout}
  def resolve_fiber(identifier, stores) when is_binary(identifier) and is_list(stores) do
    exact =
      String.contains?(identifier, "/") or Shuttle.ULID.valid?(identifier) or
        split_ref(identifier) != nil

    resolve_with(identifier, stores, exact)
  end

  defp resolve_with(identifier, stores, exact) do
    case show_resolution(stores, identifier, exact) do
      nil -> {:error, :not_found}
      :timeout -> {:error, :timeout}
      {:error, _} = error -> error
      resolved -> {:ok, resolved}
    end
  end

  # Ask felt to resolve the address and carry the physical path, then assign
  # ownership by that path — NOT by which store happened to address it. felt's
  # JSON carries `path` (absolute, symlink-resolved), so the same physical file
  # resolves to the same path from every symlink view; the owning store is the
  # one whose realpath `.felt/` physically contains it. The carried physical
  # path yields the owner-relative `id` that subsequent writes need, rather
  # than a symlink-view alias. A linked store that discovery has not listed
  # still owns its files: the `.felt` enclosing the path names it.
  # Returns the resolved map, `:timeout` (some store never answered and none
  # resolved — absence is not established), or nil (every store answered "not
  # mine").
  defp show_resolution(stores, identifier, exact) do
    Enum.reduce(stores, nil, fn
      _host, %{} = resolved ->
        resolved

      store, acc ->
        case felt_show_json(store, identifier, exact) do
          {:ok, %{"path" => path} = fiber} when is_binary(path) and path != "" ->
            owner =
              owning_store(stores, path) || enclosing_store(path) || namespace_store(store)

            case felt_for_path(owner, fiber) do
              {:ok, canonical} -> resolved_from(owner, canonical) || acc
              {:error, _} = error -> error
            end

          {:error, :timeout} ->
            :timeout

          {:error, :not_found} ->
            acc

          {:error, reason} ->
            {:error, reason}
        end
    end)
  end

  defp resolved_from(store, %{"id" => id, "path" => path} = fiber)
       when is_binary(id) and id != "" and is_binary(path) and path != "" do
    resolved(path, store, id, ulid_or_nil(Map.get(fiber, "uid")))
  end

  defp resolved_from(_host, _fiber), do: nil

  @doc """
  The store in `stores` that physically roots `path`, as its namespace root:
  the one whose realpath `.felt/` is a prefix of felt's carried
  (symlink-resolved) path, the store `Shuttle.Poller.Discovery` inventories
  the fiber under. nil when none does.
  """
  @spec owning_store(store_list(), String.t()) :: String.t() | nil
  def owning_store(stores, path) do
    case Enum.find(stores, fn store ->
           String.starts_with?(path, store_felt_realpath(store) <> "/")
         end) do
      nil -> nil
      store -> namespace_store(store)
    end
  end

  @doc "The enclosing namespace root used for exact fiber reads and writes."
  @spec namespace_store(String.t()) :: String.t()
  def namespace_store(store) do
    root = store_felt_realpath(store)

    if Path.basename(root) == ".felt" do
      store
    else
      case enclosing_felt(root) do
        nil -> store
        felt -> Path.dirname(felt)
      end
    end
  end

  defp enclosing_store(path) do
    case enclosing_felt(path) do
      nil -> nil
      felt -> Path.dirname(felt)
    end
  end

  defp enclosing_felt(path) do
    parent = Path.dirname(path)

    cond do
      Path.basename(path) == ".felt" -> path
      parent == path -> nil
      true -> enclosing_felt(parent)
    end
  end

  # The physical path carries the owner-relative address even without a UID.
  # Re-resolving a view's id in another store can select a different document.
  defp felt_for_path(owner, fiber) do
    relative = Path.relative_to(fiber["path"], store_felt_realpath(owner))

    if Path.type(relative) == :absolute or relative == ".." or
         String.starts_with?(relative, "../") do
      {:error, {:outside_store, fiber["path"]}}
    else
      leaf = relative |> Path.basename() |> Path.rootname()
      parent = Path.dirname(relative)
      id = if Path.basename(parent) == leaf, do: parent, else: Path.rootname(relative)
      {:ok, Map.put(fiber, "id", id)}
    end
  end

  defp felt_show_json(store, identifier, exact) do
    # JSON error codes distinguish authoritative absence from ambiguity,
    # unreadable stores and a CLI that does not implement this protocol.
    args = ["-C", store, "show", identifier, "-j"]
    args = if exact, do: args ++ ["--exact" | path_hint(store, identifier)], else: args

    case runner().cmd("felt", args, stderr_to_stdout: false) do
      {output, 0} ->
        Shuttle.FiberDocuments.decode(output)

      {_output, :timeout} ->
        {:error, :timeout}

      {output, status} ->
        case Jason.decode(output) do
          {:ok, %{"error_code" => "not_found"}} ->
            {:error, :not_found}

          {:ok, %{"error" => message}} ->
            {:error, {:resolution_failed, message}}

          _ ->
            {:error,
             {:resolution_failed, "felt show exited #{inspect(status)}: #{String.trim(output)}"}}
        end
    end
  rescue
    error -> {:error, {:resolution_failed, Exception.message(error)}}
  end

  # felt walks the whole store for a UID unless it can verify a path first: the
  # address this store last answered the UID at. A stale hint costs the walk.
  defp path_hint(store, identifier) do
    case Shuttle.FiberAddresses.lookup(identifier) do
      {^store, id} -> ["--path-hint", id]
      _ -> []
    end
  end

  # The command runner, behind the same config seam as `Shuttle.Felt` — these
  # calls discover substores or resolve fibers (Poller, controllers), so
  # injection is by config rather than a threaded opt. Tests set
  # `:shuttle, :felt_stores_runner` to a mock; production defaults to the
  # bounded runner.
  defp runner, do: Shuttle.Env.app(:felt_stores_runner, Shuttle.Runner.Default)

  defp resolved(path, store, fiber_id, uid) do
    %{store: store, fiber_id: fiber_id, path: path, uid: uid}
  end

  defp ulid_or_nil(value) when is_binary(value) do
    if Shuttle.ULID.valid?(value), do: value, else: nil
  end

  defp ulid_or_nil(_), do: nil

  @doc """
  Persist the stores whose notes may start work, and notes_only /
  allowed_signers unless nil. Refuses to drop a store that `allowed_signers`
  names: listed again later, it would have to be checked again.
  """
  @spec save(store_list(), store_list() | nil, PathListConfig.path_map() | nil) ::
          {:ok, store_list()} | {:error, term()}
  def save(stores, notes_only \\ nil, allowed_signers \\ nil) when is_list(stores) do
    Shuttle.RuntimeDocuments.change(config_path(), fn ->
      signers = allowed_signers || PathListConfig.registered_map(@spec_)
      lists = {stores, notes_only || registered_notes_only(), signers}

      case unlisted_signed_store(lists) do
        nil ->
          with {:error, {:file_error, :malformed}} <-
                 PathListConfig.save(@spec_, stores, notes_only, allowed_signers),
               do: {:error, registry_problem()}

        store ->
          {:error,
           "allowed_signers in #{config_path()} names #{store}, which these lists leave out; " <>
             "correct or remove that entry first"}
      end
    end)
  end

  @doc """
  Where the registry file resolves: `SHUTTLE_STORES_FILE`, else
  `~/.config/shuttle/stores.json`. `SHUTTLE_STORES` overrides the file's *contents*,
  not its location, so this path can be live and unread at the same time.
  """
  @spec config_path() :: String.t()
  def config_path, do: PathListConfig.config_path(@spec_)

  @doc """
  The list PERSISTED in the file, ignoring `SHUTTLE_STORES`.

  Distinct from `configured_base_stores/0`, which answers "what is this daemon
  actually polling" — the env form when it is set. An editor of the file wants
  the file: showing the env list in a control that writes the file would let
  someone save the override's contents into a file nobody reads.
  """
  @spec registered_stores() :: store_list()
  def registered_stores, do: PathListConfig.registered(@spec_)

  @doc "The notes-only list persisted in the file, as `registered_stores/0` reads the other."
  @spec registered_notes_only() :: store_list()
  def registered_notes_only, do: PathListConfig.registered_second(@spec_)
end
