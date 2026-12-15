defmodule ShuttleWeb.FiberController do
  @moduledoc """
  Agent-API endpoint for fiber creation, owner-routed.

  A create targets the daemon owning the destination project. The caller stamps
  the destination's `origin` (the same key the composite feed carries); this
  controller either writes locally (origin is itself / absent) or forwards the
  POST to the owning remote's identical `/api/v1/fiber/create` over the tunnel
  (`Shuttle.OriginRouter`, the one forwarder behind every write endpoint) — the
  file must be written where the project lives, since `felt add` and the
  `project_dir` existence check resolve against that host's filesystem. The
  owner runs the forwarded request as local (origin stripped) and auto-stamps
  its own `shuttle.host`, so a remote stash is born owned by the right daemon.

  Placement and identity belong to felt, not to this controller. The local write
  shells out to `felt add ... --namespace`, which mints an intrinsic ULID, owns
  the on-disk layout, and rejects duplicates. The controller reads felt's
  carried path and UID through `felt show -j`, then applies custom frontmatter
  and any transferred identity and native metadata in one atomic write.
  The Shuttle block becomes visible with that document's final identity.
  Creation paths are relative to the enclosing store namespace, including when
  `project_dir/.felt` is a symlink into a subtree of that store.
  The final document is read back before the owner confirms its host and status.
  """

  use Phoenix.Controller, formats: [:json]
  import ShuttleWeb.RelayHelpers, only: [relay_json: 3]

  alias Shuttle.{FeltStores, FrontmatterEdit, OriginRouter}

  # These native keys are initialized through felt add or restored by the
  # final patch (transfer identity, description and source timestamps). The
  # generic splice of custom fields excludes them all: felt refuses a document
  # whose frontmatter repeats a key.
  @felt_native_keys ~w(id name status tags outcome outcome-at due role description created-at updated-at closed-at)

  def create(conn, params) do
    case OriginRouter.route(Map.get(params, "origin")) do
      {:error, {:unknown_origin, origin}} ->
        ShuttleWeb.RelayHelpers.unknown_origin(conn, origin)

      {:remote, remote} ->
        relay_json(
          conn,
          OriginRouter.forward(remote, "/api/v1/fiber/create", conn.body_params),
          &forward_failed/2
        )

      :local ->
        create_local(conn, params)
    end
  end

  defp create_local(conn, params) do
    with {:ok, fiber_id} <- required_string(params, "id"),
         {:ok, name} <- required_string(params, "name"),
         {:ok, body} <- optional_string(params, "body", ""),
         {:ok, uid} <- optional_string(params, "uid", ""),
         :ok <- validate_uid(uid),
         {:ok, frontmatter} <- normalize_frontmatter(params, name),
         frontmatter = promote_block_role(frontmatter),
         {:ok, frontmatter} <- normalize_shuttle_host(frontmatter),
         :ok <- validate_status(frontmatter["status"]),
         :ok <- validate_shuttle(frontmatter["shuttle"], frontmatter["status"]),
         :ok <- validate_fiber_id(fiber_id),
         :ok <- unused_uid(uid),
         {:ok, root, local_id} <- create_target(fiber_id, frontmatter),
         {:ok, _} <- polled_destination(root, local_id),
         {:ok, path, generated_uid} <- felt_add(root, local_id, name, body, frontmatter, uid),
         {:ok, store} <- polled_store(path),
         :ok <- inject_create_frontmatter(path, frontmatter, uid),
         uid = if(uid == "", do: generated_uid, else: uid),
         :ok <-
           confirm_created(root, local_id, path, uid, status_of(frontmatter)) do
      # Announce the new document to the Poller: an armed constitution
      # dispatches on the next tick, and the owner's feed lists it now, even
      # on a store whose discovery stays hot between full scans.
      Shuttle.Poller.refresh_created_document(store, uid)

      json(conn, %{
        id: fiber_id,
        path: path,
        uid: uid,
        host: Shuttle.Poller.own_host_id(),
        status: status_of(frontmatter)
      })
    else
      {:error, reason} ->
        conn
        |> put_status(400)
        |> json(%{error: reason})
    end
  end

  defp polled_stores do
    Enum.filter(FeltStores.configured_stores(), fn store ->
      match?({:ok, %File.Stat{type: :directory}}, Shuttle.FS.lstat(Path.join(store, ".felt")))
    end)
  end

  defp polled_destination(root, id) do
    destination = Path.join([root, ".felt", id, Path.basename(id) <> ".md"])
    with {:ok, path} <- Shuttle.Realpath.resolve(destination), do: polled_store(path)
  end

  defp polled_store(path) do
    case Enum.find(
           polled_stores(),
           &String.starts_with?(path, FeltStores.store_felt_realpath(&1) <> "/")
         ) do
      nil -> {:error, "path is outside every polled store"}
      store -> {:ok, store}
    end
  end

  # The tunnel-failure body for a forwarded create (its own shape: a flat
  # `error`/`origin`/`detail`, not the `*: false` envelope the spawn endpoints use).
  defp forward_failed(name, reason),
    do: %{error: "forward_failed", origin: name, detail: inspect(reason)}

  defp normalize_frontmatter(params, name) do
    case Map.get(params, "frontmatter", %{}) do
      frontmatter when is_map(frontmatter) ->
        {:ok,
         frontmatter
         |> Shuttle.FiberDoc.stringify_keys()
         |> Map.put_new("name", name)
         |> Map.put_new("status", "active")}

      _ ->
        {:error, "frontmatter must be an object"}
    end
  end

  # A fiber's role is its top-level `role:`. A role sent inside the shuttle
  # block becomes the top-level role unless the request names one, so `felt
  # add` never stamps its default person over it; the block keeps none.
  defp promote_block_role(%{"shuttle" => %{"role" => role} = shuttle} = frontmatter)
       when is_binary(role) do
    frontmatter = Map.put(frontmatter, "shuttle", Map.delete(shuttle, "role"))

    case frontmatter["role"] do
      top when is_binary(top) and top != "" -> frontmatter
      _ -> Map.put(frontmatter, "role", role)
    end
  end

  defp promote_block_role(frontmatter), do: frontmatter

  # Auto-stamp `host:` on new fibers with a shuttle block. Cross-host
  # blocks (an explicit `host:` that doesn't equal this daemon's identity)
  # are refused — the caller is asking the wrong daemon to write a file
  # for someone else's machine. See Shuttle.Poller.own_host_id/0 for the
  # resolution chain.
  defp normalize_shuttle_host(%{"shuttle" => shuttle} = frontmatter) when is_map(shuttle) do
    own_host = Shuttle.Poller.own_host_id()

    case Map.get(shuttle, "host") do
      host when host in [nil, ""] ->
        {:ok, %{frontmatter | "shuttle" => Map.put(shuttle, "host", own_host)}}

      ^own_host ->
        {:ok, frontmatter}

      other ->
        {:error,
         "shuttle.host #{inspect(other)} does not match this daemon host #{inspect(own_host)}"}
    end
  end

  defp normalize_shuttle_host(frontmatter), do: {:ok, frontmatter}

  defp validate_shuttle(nil, _status), do: :ok

  # An armed shuttle fiber (status: active — the sole dispatch gate, slice 5)
  # must declare a project_dir that exists on this host; the worker starts there
  # rather than falling back to the felt store. A draft (status: open) carries
  # no such requirement.
  defp validate_shuttle(shuttle, status) when is_map(shuttle) do
    cond do
      status != "active" ->
        :ok

      not is_binary(Map.get(shuttle, "project_dir")) or Map.get(shuttle, "project_dir") == "" ->
        {:error, "shuttle.project_dir is required when status: active"}

      not Shuttle.FS.dir?(Shuttle.Env.expand(Map.fetch!(shuttle, "project_dir"))) ->
        {:error, "shuttle.project_dir does not exist on this host"}

      true ->
        :ok
    end
  end

  defp validate_shuttle(_, _), do: {:error, "shuttle must be an object"}

  # felt owns placement, identity, the slug convention and duplicate rejection.
  # `--namespace` addresses the enclosing store rather than a project-rooted
  # subtree, without name inference. A request carrying a uid is a fiber that
  # already exists elsewhere: `--uid` keeps its identity and its slug as
  # spelled. The returned path is felt's carried physical path.
  defp felt_add(root, fiber_id, name, body, frontmatter, uid) do
    args =
      ["-C", root, "add", fiber_id, name, "--namespace", "-s", status_of(frontmatter)] ++
        uid_args(uid) ++
        body_args(body) ++ tag_args(frontmatter) ++ native_field_args(frontmatter)

    with {:ok, _output} <- Shuttle.Felt.run(args) do
      case felt_metadata(root, fiber_id) do
        {:ok, path, uid, _status} -> {:ok, path, uid}
        error -> error
      end
    else
      {:error, reason} -> {:error, reason}
      {:command_error, _status, output} -> {:error, "felt add failed: #{String.trim(output)}"}
    end
  end

  defp uid_args(""), do: []
  defp uid_args(uid), do: ["--uid", uid]

  defp felt_metadata(root, fiber_id) do
    case Shuttle.Felt.run(["-C", root, "show", fiber_id, "-j", "--exact"]) do
      {:ok, output} ->
        case Jason.decode(output) do
          {:ok, %{"id" => ^fiber_id, "path" => path, "uid" => uid, "status" => status}}
          when is_binary(path) and path != "" and is_binary(uid) and uid != "" ->
            {:ok, path, uid, status}

          _ ->
            {:error, "felt show returned no path or uid for #{fiber_id}"}
        end

      {:command_error, _status, _output} ->
        {:error, "felt show could not locate #{fiber_id} after create"}

      {:error, reason} ->
        {:error, "felt show failed: #{reason}"}
    end
  end

  defp confirm_created(root, id, path, uid, status) do
    case felt_metadata(root, id) do
      {:ok, ^path, ^uid, ^status} ->
        :ok

      {:ok, _, _, _} ->
        {:error, "created fiber #{id} did not retain its requested identity and status"}

      error ->
        error
    end
  end

  defp inject_create_frontmatter(path, frontmatter, uid) do
    extra = Map.drop(frontmatter, @felt_native_keys)

    operations =
      [
        {"id", uid},
        {"outcome-at", Map.get(frontmatter, "outcome-at")},
        {"description", Map.get(frontmatter, "description")},
        {"created-at", Map.get(frontmatter, "created-at")},
        {"updated-at", Map.get(frontmatter, "updated-at")},
        {"closed-at", Map.get(frontmatter, "closed-at")}
      ]
      |> Enum.reject(fn {_key, value} -> value in [nil, ""] end)
      |> Enum.map(fn {key, value} -> {:put, key, value} end)

    with {:ok, content} <- Shuttle.FS.read(path),
         ["", raw_frontmatter, body] <- String.split(content, "---\n", parts: 3) do
      frontmatter =
        if extra == %{},
          do: raw_frontmatter,
          else: raw_frontmatter <> FrontmatterEdit.render(extra)

      frontmatter =
        if operations == [], do: frontmatter, else: FrontmatterEdit.apply(frontmatter, operations)

      Shuttle.FiberDoc.replace(path, content, ["---\n", frontmatter, "---\n", body])
    else
      {:error, reason} -> {:error, "reading created fiber: #{Shuttle.FS.format_error(reason)}"}
      _ -> {:error, "created fiber has unexpected frontmatter layout"}
    end
  end

  defp validate_status(status) when status in ["open", "active", "closed"], do: :ok
  defp validate_status(_), do: {:error, "status must be open, active or closed"}

  defp status_of(frontmatter), do: Map.get(frontmatter, "status", "active")

  defp body_args(""), do: []
  defp body_args(body) when is_binary(body), do: ["-b", body]

  defp tag_args(%{"tags" => tags}) when is_list(tags) do
    tags
    |> Enum.filter(&is_binary/1)
    |> Enum.flat_map(&["-t", &1])
  end

  defp tag_args(_frontmatter), do: []

  # `due`, `outcome` and `role` are on `@felt_native_keys`, so the splice deliberately
  # skips them as "felt's to write" — which means felt has to actually be told,
  # or a one-shot create of a dated fiber would silently drop its date. `felt
  # add` takes each (`-D`, `-o`, `-R`), so no follow-up edit is needed and the create
  # stays one call.
  defp native_field_args(frontmatter) do
    [{"due", "-D"}, {"outcome", "-o"}, {"role", "-R"}]
    |> Enum.flat_map(fn {key, flag} ->
      case Map.get(frontmatter, key) do
        value when is_binary(value) and value != "" -> [flag, value]
        _ -> []
      end
    end)
  end

  defp unused_uid(""), do: :ok

  defp unused_uid(uid) do
    case FeltStores.resolve_request(uid) do
      {:ok, _} -> {:error, "UID #{uid} already exists on this owner"}
      {:error, :not_found, _} -> :ok
      {:error, :timeout, reason} -> {:error, reason}
      {:error, reason} -> {:error, reason}
    end
  end

  defp validate_uid(""), do: :ok

  defp validate_uid(uid) do
    if Shuttle.ULID.valid?(uid), do: :ok, else: {:error, "uid must be a canonical ULID"}
  end

  defp validate_fiber_id(fiber_id) do
    segments = String.split(fiber_id, "/")

    cond do
      String.starts_with?(fiber_id, "/") ->
        {:error, "id must be relative"}

      Enum.any?(segments, &(&1 in ["", ".", ".."])) ->
        {:error, "id contains an invalid path segment"}

      true ->
        :ok
    end
  end

  # The nearest existing ancestor fixes both the physical namespace and its
  # local address. Carry the remaining suffix across linked-store aliases.
  defp create_target(fiber_id, frontmatter) do
    case ancestor_target(Path.dirname(fiber_id), Path.basename(fiber_id)) do
      :none ->
        with {:ok, root} <- create_root(frontmatter), do: {:ok, root, fiber_id}

      result ->
        result
    end
  end

  defp ancestor_target(".", _suffix), do: :none

  defp ancestor_target(parent, suffix) do
    case FeltStores.resolve_request(parent) do
      {:ok, %{store: store, fiber_id: local_parent}} ->
        {:ok, store, Path.join(local_parent, suffix)}

      {:error, :not_found, _} ->
        ancestor_target(Path.dirname(parent), Path.join(Path.basename(parent), suffix))

      {:error, :timeout, reason} ->
        {:error, reason}

      {:error, _} = error ->
        error
    end
  end

  # A new root uses the worker's namespace only when that namespace is polled;
  # otherwise it belongs to the primary store. A worker cwd is not a new store.
  defp create_root(frontmatter) do
    stores = polled_stores()
    project = get_in(frontmatter, ["shuttle", "project_dir"])

    preferred =
      if is_binary(project) and project != "",
        do: FeltStores.namespace_store(Shuttle.Env.expand(project))

    store =
      Enum.find(stores, fn store ->
        preferred &&
          FeltStores.store_felt_realpath(store) == FeltStores.store_felt_realpath(preferred)
      end) || List.first(stores)

    case store do
      nil -> {:error, "no polled felt store is configured for creation"}
      store -> {:ok, FeltStores.namespace_store(store)}
    end
  end

  defp required_string(params, key) do
    case Map.get(params, key) do
      value when is_binary(value) and value != "" -> {:ok, value}
      _ -> {:error, "#{key} is required"}
    end
  end

  defp optional_string(params, key, default) do
    case Map.get(params, key, default) do
      value when is_binary(value) -> {:ok, value}
      _ -> {:error, "#{key} must be a string"}
    end
  end
end
