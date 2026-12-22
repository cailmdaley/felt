defmodule Shuttle.FiberDocuments do
  @moduledoc """
  Daemon-local document reads for clients that need the owning host's fibers.

  felt remains the document and content reader; Shuttle adds resolved runtime
  facets to its own `show` and `ls` surfaces. This module uses felt for direct
  content reads and Shuttle for poller refreshes that must retain resolved
  metadata, returning enough path information for remote clients to render and
  mutate cards from a single JSON read.
  """

  alias Shuttle.FeltStores
  alias Shuttle.SingleFlight

  @type entry :: %{
          required(:felt_store) => String.t(),
          required(:path) => String.t(),
          required(:fiber) => map(),
          optional(:dir) => String.t(),
          optional(:report_path) => String.t()
        }

  # The metadata fields the kanban board needs from each Shuttle fiber.
  # `report_path` is felt's native companion path signal —
  # carried on the list JSON so the owner feed never stats the filesystem (the
  # Lustre-scale win). The poller's candidate projection unions this set (see
  # `kanban_fields/0`) so cache entries build directly from candidate rows.
  @kanban_fields ~w(id uid name status tags created_at closed_at modified_at
                    outcome outcome_at due role horizon cold kind priority tempered
                    shuttle start theme path report_path)

  @doc "Decode fiber JSON, treating a non-mapping shuttle field as absent."
  def decode(json) do
    with {:ok, value} <- Jason.decode(json), do: {:ok, normalize(value)}
  end

  @doc false
  def normalize(rows) when is_list(rows), do: Enum.map(rows, &normalize/1)

  def normalize(%{"shuttle" => block} = fiber) when not is_map(block),
    do: Map.delete(fiber, "shuttle")

  def normalize(value), do: value

  @doc "The kanban metadata field names the owner feed projects from felt JSON."
  @spec kanban_fields() :: [String.t()]
  def kanban_fields, do: @kanban_fields

  # The kanban's cycle tag, shared with the UI's `CYCLE_TAG`.
  @cycle_tag "cycle"

  @doc """
  True for a fiber admitted by one of the non-`shuttle` arms of the kanban
  union — a human `due:` card or a `cycle`-tagged fiber.

  These kinds carry no `shuttle:` block and therefore no `shuttle.host:`, so
  host-ownership cannot gate them. They belong to whichever store physically
  roots them, the same as any other local fiber, and the walk that found them
  already established that. Re-deriving admission from the row itself (rather
  than tagging rows at walk time) keeps the feed gate honest: the same property
  that justified admitting a row is the one that justifies serving it.
  """
  @spec kanban_aux_admissible?(map()) :: boolean()
  def kanban_aux_admissible?(fiber) when is_map(fiber) do
    not host_pinned?(fiber) and (has_due?(fiber) or cycle_tagged?(fiber))
  end

  def kanban_aux_admissible?(_), do: false

  @doc """
  True iff the fiber's `shuttle:` block names a host — i.e. it HAS an owner,
  whoever that owner is.

  The aux clause's guard. Its whole premise is "this kind has no owner, so
  host-ownership cannot gate it"; a `due:` on a fiber pinned to another host
  does not make that fiber ownerless, and admitting it anyway is how a
  remote-owned constitution ended up served by every daemon that had the
  git-synced store on disk. On the board those rows collapsed onto the local
  mirror, which then answered for a fiber it does not own: no worker (only the
  owner observes tmux), and transitions POSTed with the mirror's origin.
  """
  @spec host_pinned?(map()) :: boolean()
  def host_pinned?(%{"shuttle" => %{"host" => host}}), do: present?(host)
  def host_pinned?(_), do: false

  defp has_due?(%{"due" => due}), do: due not in [nil, ""]
  defp has_due?(_), do: false

  defp cycle_tagged?(%{"tags" => tags}) when is_list(tags) do
    Enum.any?(tags, &(is_binary(&1) and String.downcase(String.trim(&1)) == @cycle_tag))
  end

  defp cycle_tagged?(_), do: false

  @spec list(keyword()) :: {:ok, map()} | {:error, term()}
  def list(opts \\ []) do
    mode = if Keyword.get(opts, :shuttle_only, false), do: :owned, else: :all
    collect(opts, Keyword.get(opts, :with_body, false), mode)
  end

  @doc """
  The all-fiber index, preserving logical ids, canonical slugs and store
  deduplication. A row in a named store carries its name as `store`, which is
  what a `[[store:path]]` link is matched against.
  """
  def index do
    with {:ok, %{fibers: entries} = body} <- collect([], false, :index) do
      named = FeltStores.named_stores(body.felt_stores)

      rows =
        Enum.map(entries, fn %{fiber: fiber} ->
          row = Map.take(fiber, ["id", "slug", "name"])

          case FeltStores.name_holding(named, fiber["path"]) do
            nil -> %{fiber: row}
            name -> %{fiber: Map.put(row, "store", name)}
          end
        end)

      {:ok, %{body | fibers: rows}}
    end
  end

  defp configured_stores(opts) do
    case Keyword.fetch(opts, :felt_stores) do
      {:ok, stores} ->
        {:ok, stores}

      :error ->
        case FeltStores.read_configured_stores() do
          {:ok, stores} -> {:ok, stores}
          {:error, :unavailable} -> {:error, [%{error: "felt store registry unavailable"}]}
        end
    end
  end

  defp collect(opts, with_body?, mode) do
    with {:ok, stores} <- configured_stores(opts), do: collect_stores(stores, with_body?, mode)
  end

  defp collect_stores(stores, with_body?, mode) do
    results = Enum.map(stores, &list_store(&1, with_body?, mode))
    errors = Enum.flat_map(results, &store_errors/1)

    if errors == [] do
      entries =
        results
        |> Enum.flat_map(fn {:ok, rows} -> rows end)
        |> unique_entries()

      {:ok, envelope(stores, entries)}
    else
      {:error, errors}
    end
  end

  @doc """
  Builds the wire entry for one felt JSON fiber.

  The poller uses this for its document cache so cached `/api/v1/fibers`
  responses preserve the same path, slug, logical-id, and report sibling
  semantics as the direct felt-list path.
  """
  #
  # Rows here come from `felt ls` (the poller's candidate projection), which
  # carries the native `report_path` field — so report detection reads the
  # field, never stats. See `entry_for/3`.
  @spec entries_for_fiber(String.t(), map()) :: [entry()]
  def entries_for_fiber(store, fiber), do: entry_for(store, fiber, :field)

  @doc """
  Builds the response envelope. An optional `cache` metadata map (poller
  cache-state: `%{state, refreshed_at, entries, last_refresh_ms}`) is stamped
  under `:cache` when given, so a viewer can render "stale as of T" instead of
  "down". The direct (uncached) `list/1` path passes no cache metadata.

  Every served row carries its `column` and `turn` (`Shuttle.Lifecycle.stamp/2`),
  read against whatever runtime the caller stamped on it, and `notes_only` when
  its store may not start work.
  """
  @spec envelope([String.t()], [entry()], map() | nil, [map()] | nil) :: map()
  def envelope(stores, entries, cache \\ nil, unreadable \\ nil) do
    now = DateTime.utc_now()

    base = %{
      host: Shuttle.Poller.own_host_id(),
      felt_stores: stores,
      generated_at: DateTime.to_iso8601(now),
      fibers: entries |> FeltStores.stamp_notes_only() |> Shuttle.Lifecycle.stamp(now)
    }

    base = if cache, do: Map.put(base, :cache, cache), else: base
    if is_list(unreadable), do: Map.put(base, :unreadable, unreadable), else: base
  end

  @doc """
  The rows of a merged feed less each notes-only one that carries the uid of a
  row that may start work. A board keys its cards by uid, so a copy would stand
  in the place of the fiber it copies.
  """
  @spec without_copies([map()]) :: [map()]
  def without_copies(rows) do
    {notes_only, working} =
      Enum.split_with(rows, &((&1[:notes_only] || &1["notes_only"]) == true))

    key = &String.upcase(to_string((&1[:fiber] || &1["fiber"])["id"]))
    taken = MapSet.new(working, key)
    working ++ Enum.reject(notes_only, &MapSet.member?(taken, key.(&1)))
  end

  @doc """
  Resolve a SINGLE fiber by its canonical id without dragging in the whole
  store. This is the per-fiber dual of `list/1`: the board UI resolves a
  remote fiber's content/owner (kanban card → vellum view) through this
  instead of fetching every fiber and linear-scanning, collapsing a ~3.5MB
  cross-tunnel transfer to one fiber. `get/2` reads through felt; the poller
  uses `get_shuttle/2` when a refresh must preserve Shuttle's resolved facets.

  Two-tier lookup:

    * **Fast path** — `show <id> -j` per store, through the selected CLI. For a
      fiber physically rooted in the store the canonical id equals felt's
      traversal id, so the direct show resolves in milliseconds.
    * **Scan fallback** — for a symlink-traversed fiber (loom's `.felt/shapepipe`
      → a separate project store) the canonical id drops the store prefix, so
      `show <canonical-id>` misses. We enumerate the store with the same CLI and
      match on the canonical id. It also runs for every id no store resolves,
      so it lists metadata only and stats nothing: one `ls` per store, then a
      `show` of the matched fiber.

  Returns the same `{:ok, %{host, felt_stores, fibers: […]}}` envelope as
  `list/1` with zero or one fiber, so the client reuses the same response parser.
  A missing fiber is `{:ok, …, fibers: []}` (not an error); a CLI failure
  during the scan fallback surfaces as `{:error, errors}`.
  """
  @spec get(String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def get(id, opts \\ []), do: get_with_cli(id, "felt", opts)

  @doc "Resolve one fiber through Shuttle so runtime-resolved fields survive a document refresh."
  @spec get_shuttle(String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def get_shuttle(id, opts \\ []),
    do: get_with_cli(id, "shuttle", Keyword.delete(opts, :with_body))

  defp get_with_cli(id, cli, opts) do
    with {:ok, stores} <- configured_stores(opts), do: get_from_stores(id, cli, opts, stores)
  end

  defp get_from_stores(id, cli, opts, stores) do
    with_body? = cli == "felt" and Keyword.get(opts, :with_body, false)

    if Keyword.get(opts, :all_matches, false) do
      scan_lookup_all(stores, id, with_body?, cli)
    else
      address = Keyword.get_lazy(opts, :address, fn -> Shuttle.FiberAddresses.lookup(id) end)

      with :miss <- address_lookup(stores, id, address, with_body?, cli),
           :miss <- fast_lookup(stores, id, with_body?, cli) do
        scan_lookup(stores, id, with_body?, cli)
      else
        {:ok, entry} -> {:ok, envelope(stores, [entry])}
      end
    end
  end

  # Signal validation must not let a slug collision pick whichever store
  # happens to come first. This exhaustive mode is deliberately opt-in; normal
  # document reads retain their first-store semantics.
  defp scan_lookup_all(stores, id, with_body?, cli) do
    results =
      Enum.map(stores, fn store ->
        with {:ok, rows} <-
               SingleFlight.run({:fiber_ls, cli, store}, fn -> ls_rows(store, cli) end) do
          {:ok, Enum.map(rows, &{store, &1})}
        end
      end)

    errors = Enum.flat_map(results, &store_errors/1)

    matches =
      results
      |> Enum.flat_map(fn
        {:ok, rows} -> rows
        _ -> []
      end)
      |> Enum.filter(fn {store, row} ->
        Enum.any?(entry_for(store, row, :field), &entry_matches_id?(&1, id))
      end)

    entries =
      Enum.reduce_while(matches, {:ok, []}, fn {store, row}, {:ok, entries} ->
        case matched_entry(store, row, with_body?, cli) do
          {:ok, entry} -> {:cont, {:ok, [entry | entries]}}
          {:error, error} -> {:halt, {:error, [error]}}
        end
      end)

    case {errors, entries} do
      {[_ | _], _} -> {:error, errors}
      {[], {:ok, [_ | _] = entries}} -> {:ok, envelope(stores, Enum.reverse(entries))}
      {[], {:ok, []}} -> {:ok, envelope(stores, [])}
      {[], error} -> error
    end
  end

  # A UID is read through the `{store, id}` address `Shuttle.FiberAddresses`
  # knows for it, or the caller's `:address`: felt shows an id directly, where
  # a UID costs a walk of the whole store. The answer counts only when it
  # carries the requested UID, so a stale address falls through to the lookup
  # by UID.
  defp address_lookup(_stores, _id, nil, _with_body?, _cli), do: :miss

  defp address_lookup(stores, id, {store, address}, with_body?, cli) do
    with true <- store in stores,
         {:ok, [%{fiber: %{"uid" => uid}} = entry | _]} when is_binary(uid) <-
           show_store(stores, store, address, with_body?, cli),
         true <- String.upcase(uid) == String.upcase(id) do
      {:ok, entry}
    else
      _ -> :miss
    end
  end

  # Direct `show` per store; first store that resolves the id wins.
  defp fast_lookup(stores, id, with_body?, cli) do
    Enum.find_value(stores, :miss, fn store ->
      case show_store(stores, store, id, with_body?, cli) do
        {:ok, [entry | _]} -> {:ok, entry}
        _ -> nil
      end
    end)
  end

  defp show_store(stores, store, id, with_body?, cli) do
    # `show -j` emits the full fiber JSON — always `id` and `path`, plus `body`
    # whenever the fiber has one. Do NOT append `--body` for felt: that selector
    # switches felt to a minimal `{body, body_start_line}` shape with NO `id`, so
    # `entry_for/2` drops it and `fast_lookup/4` misses. The body is already in
    # hand here: keep it for felt content reads, drop it for metadata reads so
    # the response matches the list endpoint's body=… contract.
    #
    # Same stderr discipline as list_store: never fold stderr into stdout. A
    # missing fiber exits non-zero with empty stdout, which we treat as "not in
    # this store" and fall through to the next.
    #
    # A runner `:timeout` also lands in `:miss` — deliberately: get then falls
    # through to the whole-store scan, whose per-store error reports the wedged
    # store as `{:error, errors}` (5xx-shaped) unless another store positively
    # resolves the fiber first. A timeout is never reported as "fiber absent".
    case runner().cmd(cli, ["show", id, "-j"], cd: store) do
      {output, 0} ->
        case decode(output) do
          {:ok, %{} = fiber} ->
            store = answering_store(stores, store, fiber)
            learn_address(store, fiber)
            fiber = if with_body?, do: fiber, else: Map.delete(fiber, "body")
            # The single-fiber path may not carry the native `report_path`
            # field, so it stats for report existence. The high-volume list path
            # (:field) never stats.
            {:ok, entry_for(store, fiber, :stat)}

          _ ->
            :miss
        end

      {_output, _status} ->
        :miss
    end
  end

  # felt answers a UID or `store:path` from another store it names, with an id
  # relative to that store. The fiber's document then sits at that id under a
  # `.felt` other than the asked store's, and its directory is the store: as
  # `stores` spells it when polled. A fiber reached through a mount sits at a
  # shorter path than its id and stays the asked store's.
  defp answering_store(stores, store, %{"path" => path} = fiber) when is_binary(path) do
    tail = "/" <> served_wire_path(fiber)
    root = String.replace_suffix(path, tail, "")

    cond do
      root == path or Path.basename(root) != ".felt" ->
        store

      root == Shuttle.FeltStores.store_felt_realpath(store) ->
        store

      true ->
        Enum.find(
          stores,
          Path.dirname(root),
          &(Shuttle.FeltStores.store_felt_realpath(&1) == root)
        )
    end
  end

  defp answering_store(_stores, store, _fiber), do: store

  # felt's `id` here is the traversal id `show` resolves in this store; the
  # canonical slug can differ across a symlinked substore.
  defp learn_address(store, %{"uid" => uid, "id" => id}) when is_binary(uid) and is_binary(id),
    do: Shuttle.FiberAddresses.learn(uid, store, id)

  defp learn_address(_store, _fiber), do: :ok

  # Enumerate each store and match the requested canonical id. The listing
  # carries no bodies and the match is made on in-memory entries: every miss
  # lands here, so its cost is one metadata `ls` per store, never a body dump or
  # a stat per fiber, and concurrent misses share that listing. The listing only
  # picks the fiber; the answer comes from a fresh `show` of its felt traversal
  # id, which resolves directly.
  defp scan_lookup(stores, id, with_body?, cli) do
    results =
      Enum.map(stores, fn store ->
        with {:ok, rows} <-
               SingleFlight.run({:fiber_ls, cli, store}, fn -> ls_rows(store, cli) end) do
          {:ok, Enum.map(rows, &{store, &1})}
        end
      end)

    errors = Enum.flat_map(results, &store_errors/1)

    match =
      results
      |> Enum.flat_map(fn
        {:ok, rows} -> rows
        _ -> []
      end)
      |> Enum.find(fn {store, row} ->
        Enum.any?(entry_for(store, row, :field), &entry_matches_id?(&1, id))
      end)

    case match do
      {store, row} ->
        case matched_entry(store, row, with_body?, cli) do
          {:ok, entry} -> {:ok, envelope(stores, [entry])}
          {:error, error} -> {:error, [error]}
        end

      nil when errors != [] ->
        {:error, errors}

      nil ->
        {:ok, envelope(stores, [])}
    end
  end

  defp matched_entry(store, %{"id" => traversal_id}, with_body?, cli) do
    case show_store([store], store, traversal_id, with_body?, cli) do
      {:ok, [entry | _]} -> {:ok, entry}
      _ -> {:error, %{felt_store: store, error: "#{cli} show #{traversal_id} failed after ls"}}
    end
  end

  defp list_store(store, with_body?, mode, cli \\ "felt") do
    # Identity and path are needed before projection: they preserve UID-based
    # deduplication and canonical slugs across symlinked substores.
    fields = if mode == :index, do: "id,uid,name,path"

    with {:ok, rows} <- ls_rows(store, cli, with_body?, fields) do
      # A metadata listing carries felt's native `report_path`, so its rows are
      # never stat'ed; `ls --body` omits that field, so a body listing stats.
      report_mode = if with_body?, do: :stat, else: :field
      {:ok, rows |> filter_rows(mode) |> Enum.flat_map(&entry_for(store, &1, report_mode))}
    end
  end

  defp ls_rows(store, cli, with_body? \\ false, fields \\ nil) do
    args = if cli == "shuttle", do: ["ls", "-s", "all", "-j"], else: list_args(with_body?)
    args = if fields, do: args ++ ["--json-field", fields], else: args

    # Do NOT fold stderr into stdout: the CLIs can report warnings for stray
    # non-fiber `.md` files while still emitting valid JSON on stdout. Capturing
    # stderr would prepend those warnings to the JSON and break Jason.decode for
    # the whole store — 500ing the entire /fibers endpoint. Warnings land in the
    # daemon log instead; only stdout is parsed.
    #
    # Runs through the bounded runner (not bare System.cmd) so a CLI wedged on
    # an overloaded node times out into the ordinary per-store error path —
    # `status: :timeout` in the error map names it — instead of hanging the
    # request.
    case runner().cmd(cli, args, cd: store) do
      {output, 0} ->
        case decode(output) do
          {:ok, rows} when is_list(rows) -> {:ok, rows}
          {:ok, _} -> {:error, %{felt_store: store, error: "#{cli} ls returned non-list JSON"}}
          {:error, error} -> {:error, %{felt_store: store, error: Exception.message(error)}}
        end

      # The runner killed it and says why. Running it again would double the
      # load on a host too slow to answer once.
      {output, status} when is_atom(status) ->
        {:error, %{felt_store: store, status: status, error: output}}

      {_output, status} ->
        {:error,
         %{felt_store: store, status: status, error: failure_diagnostic(cli, args, store)}}
    end
  end

  # A failed listing explains itself on stderr, which the parse path above must
  # not merge. Re-run once with stderr folded in so the error names its cause.
  defp failure_diagnostic(cli, args, store) do
    {output, _status} = runner().cmd(cli, args, cd: store, stderr_to_stdout: true)
    output |> String.trim() |> String.slice(0, 2000)
  end

  # The bounded command runner. No injection seam, unlike `Shuttle.Felt` and
  # `Shuttle.FeltStores`: both callsites shell `felt` at a real store, and the
  # suite drives them that way.
  defp runner, do: Shuttle.Runner.Default

  # `with_body? == true` is the content/search reader path: every field, body
  # included. Neither variant narrows. The narrowed kanban projection lives in
  # `Shuttle.Poller`'s listing (`kanban_fields/0`), which is what
  # builds the owner feed; this direct path serves only the unfiltered readers.
  # `mode` still reaches `list_store/4`, where `filter_rows(:owned)` applies
  # the owner predicate in memory.
  defp list_args(true), do: ["ls", "-s", "all", "-j", "--body"]

  defp list_args(false), do: ["ls", "-s", "all", "-j"]

  defp filter_rows(rows, :owned) do
    own_host_id = Shuttle.Poller.own_host_id()
    Enum.filter(rows, &owned_kanban_fiber?(&1, own_host_id))
  end

  defp filter_rows(rows, _all), do: rows

  defp unique_entries(entries) do
    {_seen, unique} =
      Enum.reduce(entries, {MapSet.new(), []}, fn entry, {seen, acc} ->
        key = entry_identity(entry)

        if key != nil and MapSet.member?(seen, key) do
          {seen, acc}
        else
          {if(key == nil, do: seen, else: MapSet.put(seen, key)), [entry | acc]}
        end
      end)

    Enum.reverse(unique)
  end

  defp entry_identity(%{fiber: fiber} = entry) do
    cond do
      present?(Map.get(fiber, "uid")) -> {:uid, Map.fetch!(fiber, "uid")}
      present?(Map.get(entry, :dir)) -> {:dir, Map.fetch!(entry, :dir)}
      present?(Map.get(fiber, "path")) -> {:path, Map.fetch!(fiber, "path")}
      present?(Map.get(fiber, "slug")) -> {:slug, Map.fetch!(fiber, "slug")}
      present?(Map.get(fiber, "id")) -> {:id, Map.fetch!(fiber, "id")}
      true -> nil
    end
  end

  defp entry_identity(_), do: nil

  defp present?(value), do: is_binary(value) and value != ""

  # The kanban (`?shuttle=true`) feed serves only the rows THIS daemon owns:
  # a non-empty `shuttle:` block AND `shuttle.host == own_host_id`. The feed is
  # consumed cross-tunnel as a REMOTE origin, and the owner-only contract is that
  # each daemon answers strictly for its host-owned fibers — a viewer concatenates
  # owners' answers and never merges, because no fiber is authoritatively present
  # on two hosts. A fiber physically rooted here but pinned to another host's
  # `shuttle.host:` belongs to that host's feed, never this one's mirror.
  # Host-owned shuttle work, OR one of the host-less local kinds (`due:` cards,
  # `cycle` fibers) admitted by the kanban union. Those kinds carry no
  # `shuttle.host:` to match against, so ownership for them is "this store
  # roots it", which enumerating this store already established — and
  # `kanban_aux_admissible?/1` enforces the host-less half of that sentence, so
  # a due-dated fiber pinned to another host cannot ride the aux clause into
  # this feed.
  @doc false
  def owned_kanban_fiber?(fiber, own_host_id) do
    Shuttle.Poller.host_owned?(fiber["shuttle"], own_host_id) or kanban_aux_admissible?(fiber)
  end

  defp entry_for(store, %{"id" => id} = fiber, report_mode) when is_binary(id) and id != "" do
    # Three values, all read from felt, none reverse-derived or guessed by Shuttle:
    #
    #   * The wire `path` is the SERVED-store-relative address the client opens
    #     the file by (`felt_store` + `path`) — the composite-feed parser
    #     requires both and skips a row missing either, so it stays
    #     served-relative. It is READ from felt's carried `path` (its leaf
    #     shape) joined under felt's traversal `id` prefix, never guessed from
    #     `entry_point`. See `served_wire_path/1`.
    #
    #   * The card's `slug`/canonical id is the REALPATH store-relative slug
    #     (`review-ngmix`, where the bytes physically root), read from felt's
    #     carried absolute `path` — the same id `/state` keys the runtime by, so
    #     the kanban join matches.
    #
    #   * The card's logical `id` prefers felt's intrinsic `uid`, falling back to
    #     that canonical slug.
    wire_path = served_wire_path(fiber)
    canonical_id = canonical_id_from_path(fiber) || id
    logical_id = logical_id(fiber, canonical_id)

    fiber =
      fiber
      |> Map.delete("collaboration")
      |> Map.put("seat", get_in(fiber, ["shuttle", "seat"]) === true)
      |> Map.put("id", logical_id)
      |> put_slug(canonical_id)

    entry = %{
      felt_store: store,
      path: wire_path,
      fiber: fiber
    }

    # The fiber's own directory (`dirname(felt.path)`) anchors relative
    # `:::{embed}` paths and images opened by the document workspace. The field
    # is present for every local fiber, whether or not `report.html` exists.
    # felt's `path` is symlink-canonicalized and already absolute — the form
    # `/file` reads.
    case fiber_dir(fiber) do
      {:ok, dir} ->
        entry = Map.put(entry, :dir, dir)

        case companion_name(fiber, dir, report_mode) do
          nil -> [entry]
          name -> [Map.put(entry, :report_path, Path.join(dir, name))]
        end

      :error ->
        [entry]
    end
  end

  defp entry_for(_store, _fiber, _report_mode), do: []

  # Resolve the fiber's companion. tapestry.html takes precedence over artifact.html and report.html.
  #
  #   * `:field` — the felt-list path. felt's native `report_path` field is the
  #     authoritative signal: a non-empty string means a report exists; ABSENT
  #     means none. We never stat here — that is the whole point on a slow
  #     filesystem (726 shuttle fibers on a Lustre login node). The field's VALUE
  #     is ignored; we always emit the canonical absolute sibling below, keeping
  #     the wire `report_path` byte-stable regardless of felt's relative/absolute
  #     rendering.
  #
  #   * `:stat` — the single-fiber `felt show` path, which does not yet carry the
  #     native field, so we fall back to a `File.exists?` on the sibling. One
  #     stat for one fiber is fine; the list path must never take this branch.
  defp companion_name(fiber, _dir, :field) do
    case Map.get(fiber, "report_path") do
      value when is_binary(value) and value != "" -> Path.basename(value)
      _ -> nil
    end
  end

  defp companion_name(fiber, dir, :stat) do
    case Map.get(fiber, "report_path") do
      value when is_binary(value) and value != "" ->
        Path.basename(value)

      _ ->
        Enum.find(
          ["tapestry.html", "artifact.html", "report.html"],
          &Shuttle.FS.exists?(Path.join(dir, &1))
        )
    end
  end

  defp entry_matches_id?(%{fiber: %{"id" => id}}, id), do: true
  defp entry_matches_id?(%{fiber: %{"slug" => id}}, id), do: true
  defp entry_matches_id?(_, _), do: false

  defp put_slug(%{"id" => id} = fiber, id), do: fiber
  defp put_slug(fiber, slug), do: Map.put(fiber, "slug", slug)

  # Served-store-relative wire path, the address the client opens the file by
  # (`felt_store` + `path`). The PREFIX comes from felt's traversal `id` (which
  # carries the served-store prefix a symlink-traversed fiber's realpath drops);
  # the LEAF SHAPE — flat `<leaf>.md` vs dir-contained `<leaf>/<leaf>.md` — comes
  # from felt's carried `path`, not from an `entry_point` guess. The leaf shape
  # is symlink-invariant (the symlink swaps the prefix, never the leaf), so the
  # realpath tail and the served file agree on it. Falls back to the dir-contained
  # shape only when felt carries no usable `path` (older binaries).
  defp served_wire_path(%{"id" => id} = fiber) do
    leaf = Path.basename(id)
    prefix = Path.dirname(id)
    leaf_file = leaf_shape(fiber, leaf)

    if prefix == ".", do: leaf_file, else: Path.join(prefix, leaf_file)
  end

  # `<leaf>/<leaf>.md` when felt's carried path is dir-contained, else `<leaf>.md`.
  defp leaf_shape(%{"path" => path}, leaf) when is_binary(path) and path != "" do
    parent = path |> Path.dirname() |> Path.basename()
    if parent == leaf, do: Path.join(leaf, "#{leaf}.md"), else: "#{leaf}.md"
  end

  defp leaf_shape(_fiber, leaf), do: Path.join(leaf, "#{leaf}.md")

  # The fiber's directory: `dirname(felt.path)`. felt's `path` is absolute and
  # symlink-canonicalized, so this is the real fiber dir in every topology
  # (dir-contained, symlinked-flat substore, entry point) with no served-store-
  # prefix coupling. `:error` when felt carries no `path`.
  defp fiber_dir(%{"path" => path}) when is_binary(path) and path != "" do
    {:ok, Path.dirname(Shuttle.Env.expand(path))}
  end

  defp fiber_dir(_fiber), do: :error

  # Canonical (realpath store-relative) id from felt's carried absolute `path`:
  # the tail after the physically-enclosing `.felt/`, minus the `<leaf>.md`
  # filename for dir-contained fibers. For a symlink-traversed fiber this drops
  # the served-store prefix felt's traversal `id` carries, recovering the slug
  # the owning store (and `/state`) addresses. nil when felt carries no `path`
  # (older binaries) — the caller falls back to felt's traversal `id`.
  defp canonical_id_from_path(%{"path" => path}) when is_binary(path) and path != "" do
    case String.split(path, "/.felt/", parts: 2) do
      [_prefix, tail] when tail != "" -> canonical_id_from_tail(tail)
      _ -> nil
    end
  end

  defp canonical_id_from_path(_), do: nil

  # `<slug>/<leaf>.md` (dir-contained) → `<slug>`; `<leaf>.md` (flat) → `<leaf>`.
  defp canonical_id_from_tail(tail) do
    leaf = tail |> Path.basename() |> String.replace_suffix(".md", "")
    parent = tail |> Path.dirname()

    cond do
      parent == "." -> leaf
      Path.basename(parent) == leaf -> parent
      true -> Path.join(parent, leaf)
    end
  end

  defp logical_id(fiber, fallback) do
    case Map.get(fiber, "uid") do
      uid when is_binary(uid) ->
        if Shuttle.ULID.valid?(uid), do: uid, else: fallback

      _ ->
        fallback
    end
  end

  defp store_errors({:ok, _rows}), do: []
  defp store_errors({:error, error}), do: [error]
end
