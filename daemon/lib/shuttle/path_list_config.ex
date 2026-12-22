defmodule Shuttle.PathListConfig do
  @moduledoc """
  The one storage mechanism behind felt's path-list config files.

  Two files answer two different questions — `~/.config/shuttle/stores.json` (where
  the daemon enumerates fibers) and `~/.config/shuttle/projects.json` (which
  checkouts a human can file into) — and they must stay separate lists. But they
  are stored identically, and this module is that storage, parameterized by
  `{env_var, config_env_var, default_path, json_key}`:

    * `<ENV>` (comma-separated) wins over the file when non-empty;
    * `<ENV>_FILE` overrides the file's location;
    * the file decodes from `%{"<key>" => [path, ...]}` **or** a bare JSON
      array; an absent file reads as `[]`, and anything else is `:malformed`;
    * writes are atomic (tmp + rename), and saving `[]` deletes the file;
    * every path is trimmed, expanded, and de-duplicated, in that order.

  A spec may name a `second_key`, a second list in the same file
  (`stores.json` keeps `notes_only` beside `felt_stores`), and a `map_key`, a
  path-to-path map (`stores.json` keeps `allowed_signers` beside them). `<ENV>`
  replaces the whole file, so the second list and map are empty under it; a bare
  array has neither. The map restricts what a store may do, so a key that reads
  like a misspelt `map_key` makes the file `:malformed` rather than unrestricted;
  other unknown keys are ignored.

  That shape is Go-parity surface: `internal/shuttlecli/stores.go` reimplements it and
  `internal/shuttlecli/status_test.go` pins it. It is not free to change here alone.

  Callers stay the named modules (`Shuttle.FeltStores`, `Shuttle.Projects`);
  they keep their own moduledocs, function names, and any caching. This module
  owns only how a list of paths becomes bytes and back.

  `Shuttle.Remotes` is deliberately NOT a client: it holds structured entry maps
  with `Application.get_env` precedence and no compact env form, and its writer
  lives in Go.
  """

  @type spec :: %{
          required(:env) => String.t(),
          required(:config_env) => String.t(),
          required(:default_path) => String.t(),
          required(:json_key) => String.t(),
          optional(:second_key) => String.t(),
          optional(:map_key) => String.t()
        }

  @type path_list :: [String.t()]
  @type path_map :: %{String.t() => String.t()}

  @doc "The list from `<ENV>` when set and non-empty, else from the file."
  @spec configured(spec()) :: path_list()
  def configured(spec) do
    case read_configured(spec) do
      {:ok, {paths, _second}} -> paths
      {:error, _reason} -> []
    end
  end

  @doc """
  Both lists as configured, `{paths, second}`, from one read. A file which
  exists but cannot be read or parsed is `{:error, reason}` rather than `[]`:
  a read fails transiently when the process is out of file descriptors, and a
  file edited by hand can be caught half-saved. A caller that keeps its last
  good answer uses this to tell either from an empty list.
  """
  @spec read_configured(spec()) ::
          {:ok, {path_list(), path_list()}} | {:error, Shuttle.FS.posix() | :malformed}
  def read_configured(spec) do
    with {:ok, {paths, second, _map}} <- read_configured_with_map(spec),
         do: {:ok, {paths, second}}
  end

  @doc "Both lists and the optional path map, `{paths, second, map}`, from one read."
  @spec read_configured_with_map(spec()) ::
          {:ok, {path_list(), path_list(), path_map()}}
          | {:error, Shuttle.FS.posix() | :malformed}
  def read_configured_with_map(spec) do
    case from_env(spec) do
      [_ | _] = paths -> {:ok, {paths, [], %{}}}
      [] -> read_file(spec)
    end
  end

  @doc "The persisted list, or `[]` when the file is absent, unreadable or unparseable."
  @spec registered(spec()) :: path_list()
  def registered(spec) do
    case read_registered(spec) do
      {:ok, paths} -> paths
      {:error, _reason} -> []
    end
  end

  @doc "The persisted second list, or `[]` as `registered/1` answers it."
  @spec registered_second(spec()) :: path_list()
  def registered_second(spec) do
    case read_file(spec) do
      {:ok, {_paths, second, _map}} -> second
      {:error, _reason} -> []
    end
  end

  @doc "The persisted path map, or `%{}` when the file is absent, unreadable or unparseable."
  @spec registered_map(spec()) :: path_map()
  def registered_map(spec) do
    case read_file(spec) do
      {:ok, {_paths, _second, map}} -> map
      {:error, _reason} -> %{}
    end
  end

  @doc "The persisted list, `{:error, reason}` when the file exists but cannot be read or parsed."
  @spec read_registered(spec()) :: {:ok, path_list()} | {:error, Shuttle.FS.posix() | :malformed}
  def read_registered(spec) do
    with {:ok, {paths, _second, _map}} <- read_file(spec), do: {:ok, paths}
  end

  defp read_file(spec) do
    case Shuttle.RuntimeDocuments.read(config_path(spec)) do
      {:ok, content} ->
        case Jason.decode(content) do
          {:ok, %{} = document} ->
            with nil <- misspelt_map_key(spec, document),
                 {:ok, paths} <- list_at(document, spec.json_key),
                 {:ok, second} <- list_at(document, spec[:second_key]),
                 {:ok, map} <- map_at(document, spec[:map_key]),
                 do: {:ok, {paths, second, map}},
                 else: (_ -> {:error, :malformed})

          {:ok, paths} when is_list(paths) ->
            {:ok, {normalize(paths), [], %{}}}

          _ ->
            {:error, :malformed}
        end

      {:error, reason} when reason in [:enoent, :enotdir, :eisdir] ->
        {:ok, {[], [], %{}}}

      {:error, reason} ->
        {:error, reason}
    end
  end

  @doc "The unknown key of `document` that reads like a misspelt `map_key`, or nil."
  @spec misspelt_map_key(spec(), map()) :: String.t() | nil
  def misspelt_map_key(%{map_key: map_key} = spec, document) do
    Enum.find(Map.keys(document), fn key ->
      word = String.downcase(key)

      key not in [spec.json_key, spec[:second_key], map_key] and
        (String.contains?(map_key, word) or String.jaro_distance(word, map_key) > 0.75)
    end)
  end

  def misspelt_map_key(_spec, _document), do: nil

  defp list_at(_document, nil), do: {:ok, []}

  defp list_at(document, key) do
    case Map.get(document, key) do
      nil -> {:ok, []}
      paths when is_list(paths) -> {:ok, normalize(paths)}
      _ -> {:error, :malformed}
    end
  end

  defp map_at(_document, nil), do: {:ok, %{}}

  defp map_at(document, key) do
    case Map.get(document, key) do
      nil -> {:ok, %{}}
      %{} = map -> normalize_map(map)
      _ -> {:error, :malformed}
    end
  end

  @doc """
  Persist the list atomically, with `second` as the second list and `path_map`
  as the optional map, each keeping the file's own when nil. Nothing in any of
  them deletes the file.
  Returns `{:ok, normalized}` or `{:error, reason}`.
  """
  @spec save(spec(), path_list(), path_list() | nil, path_map() | nil) ::
          {:ok, path_list()} | {:error, term()}
  def save(spec, paths, second \\ nil, path_map \\ nil) when is_list(paths) do
    normalized = normalize(paths)
    path = config_path(spec)

    Shuttle.RuntimeDocuments.change(path, fn ->
      with {:ok, second} <- second_to_save(spec, second),
           {:ok, path_map} <- map_to_save(spec, path_map),
           do: write(spec, path, normalized, second, path_map)
    end)
  end

  defp second_to_save(_spec, second) when is_list(second), do: {:ok, normalize(second)}

  defp second_to_save(spec, nil) when not is_map_key(spec, :second_key), do: {:ok, []}

  defp second_to_save(spec, nil) do
    case read_file(spec) do
      {:ok, {_paths, second, _map}} -> {:ok, second}
      {:error, reason} -> {:error, {:file_error, reason}}
    end
  end

  defp map_to_save(_spec, path_map) when is_map(path_map) do
    case normalize_map(path_map) do
      {:ok, normalized} -> {:ok, normalized}
      {:error, reason} -> {:error, {:file_error, reason}}
    end
  end

  defp map_to_save(spec, nil) when not is_map_key(spec, :map_key), do: {:ok, %{}}

  defp map_to_save(spec, nil) do
    case read_file(spec) do
      {:ok, {_paths, _second, map}} -> {:ok, map}
      {:error, reason} -> {:error, {:file_error, reason}}
    end
  end

  defp write(spec, path, normalized, second, path_map) do
    case {normalized, second, map_size(path_map)} do
      {[], [], 0} ->
        case Shuttle.FS.rm(path) do
          :ok -> {:ok, normalized}
          {:error, :enoent} -> {:ok, normalized}
          {:error, reason} -> {:error, {:file_error, reason}}
        end

      _ ->
        Shuttle.FS.mkdir_p!(Path.dirname(path))
        # Unique per write, not `<path>.tmp`. A fixed staging name is atomic
        # against a reader and actively unsafe against a second writer: two
        # concurrent saves share the file, and the first to rename publishes
        # whichever bytes were staged last. Both of these lists are now
        # owner-routed, so two hubs really can save the same host's file at
        # once.
        tmp = "#{path}.tmp.#{System.unique_integer([:positive])}"
        Shuttle.FS.write!(tmp, encode(spec, normalized, second, path_map))
        Shuttle.FS.rename!(tmp, path)
        {:ok, normalized}
    end
  rescue
    error -> {:error, error}
  end

  @doc "Whether `<ENV>` is set, so that the file is not read."
  @spec env_override?(spec()) :: boolean()
  def env_override?(spec), do: from_env(spec) != []

  @doc """
  Where the file lives: `<ENV>_FILE` when set, else the default.

  Public because a surface that shows a human this file has to name it. Note
  what it is NOT: it says nothing about `<ENV>`, whose comma-separated value
  overrides the file entirely — a host configured that way has a path here that
  nothing reads, and a caller that displays one must say so.
  """
  @spec config_path(spec()) :: String.t()
  def config_path(spec) do
    case Shuttle.Env.get(spec.config_env) do
      v when is_binary(v) and v != "" -> Shuttle.Env.expand(v)
      _ -> Shuttle.Env.expand(spec.default_path)
    end
  end

  # The compact comma-separated `<ENV>` form, or `[]`.
  defp from_env(spec) do
    case Shuttle.Env.get(spec.env) do
      v when is_binary(v) and v != "" -> v |> String.split(",") |> normalize()
      _ -> []
    end
  end

  # `version` leads, then the lists and optional map — the file is hand-editable,
  # so key order is stated here rather than left to map iteration order.
  defp encode(spec, normalized, second, path_map) do
    lists =
      [{spec.json_key, normalized}] ++ if(second == [], do: [], else: [{spec.second_key, second}])

    map_part =
      if is_binary(spec[:map_key]) and map_size(path_map) > 0,
        do: ~s(,\n  "#{spec.map_key}": #{encode_map(path_map)}),
        else: ""

    ~s({\n  "version": 1) <>
      Enum.map_join(lists, fn {key, paths} -> ~s(,\n  "#{key}": #{encode_list(paths)}) end) <>
      map_part <>
      "\n}\n"
  end

  defp encode_list([]), do: "[]"

  defp encode_list(paths),
    do: "[\n" <> Enum.map_join(paths, ",\n", &("    " <> Jason.encode!(&1))) <> "\n  ]"

  defp encode_map(map) do
    entries =
      map
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.map_join(",\n", fn {k, v} -> "    #{Jason.encode!(k)}: #{Jason.encode!(v)}" end)

    "{\n" <> entries <> "\n  }"
  end

  defp normalize_map(map) do
    Enum.reduce_while(map, {:ok, %{}}, fn {k, v}, {:ok, acc} ->
      if is_binary(k) and is_binary(v) do
        key = String.trim(k)
        val = String.trim(v)

        if key != "" and val != "" do
          {:cont, {:ok, Map.put(acc, Shuttle.Env.expand(key), Shuttle.Env.expand(val))}}
        else
          {:halt, {:error, :malformed}}
        end
      else
        {:halt, {:error, :malformed}}
      end
    end)
  end

  # Trim, drop blanks and non-strings, expand, de-duplicate — in that order.
  defp normalize(paths) do
    paths
    |> Enum.filter(&is_binary/1)
    |> Enum.map(&String.trim/1)
    |> Enum.reject(&(&1 == ""))
    |> Enum.map(&Shuttle.Env.expand/1)
    |> Enum.uniq()
  end
end
