defmodule Shuttle.Host.SocketSecurity do
  @moduledoc """
  Unix domain socket directory ancestry, ownership, and StrictModes checks.
  """

  @doc """
  Make a unix socket path safe to bind, or raise. Returns the fully resolved
  physical socket path so callers bind the same path that passed the checks.
  The resolved path must fit the platform's `sun_path` limit, even when the
  configured path was shorter.

  The socket's directory is the access check — anyone who can traverse it can
  connect — so the guarantee is only as strong as the path to it. Every
  directory on that path is checked the way OpenSSH's StrictModes checks a
  home directory:

    * Each ancestor, walked component by component with symlinks resolved
      physically (a link's target is walked with the same rules), must be
      owned by this process's effective uid or by root, and must not be
      writable by group or others unless its sticky bit is set (`/tmp`). An
      ancestor anyone else can write is one where the socket directory can be
      swapped for a symlink to theirs between this check and the bind. A
      missing ancestor is created, and its group/other write bits cleared.
    * The socket directory itself must be a real directory (never a symlink)
      owned by the effective uid with mode exactly `0700`. When absent it is
      created and then chmodded — after an lstat confirms the thing at the
      path is the directory just made. An existing one that fails is refused
      rather than repaired: someone chose that mode or owner.
    * A socket file already at the path is removed only when a connect to it
      is refused outright (`:econnrefused`) — the kernel's word that nothing
      listens. A live one means another daemon holds the address; any other
      answer (a timeout, a permission error) is not evidence of absence, and
      the file is left alone.
    * Anything at the path that is not a socket is left alone and refused.

  `opts[:euid]` overrides the effective uid (tests).
  """
  @spec prepare_unix_socket!(String.t(), keyword()) :: String.t()
  def prepare_unix_socket!(path, opts \\ []) do
    euid = Keyword.get_lazy(opts, :euid, &effective_uid/0)
    dir = Path.dirname(path)
    parent = secure_ancestors!(Path.dirname(dir), euid)
    socket_dir = Path.join(parent, Path.basename(dir))
    ensure_socket_dir!(socket_dir, euid)
    resolved_path = Path.join(socket_dir, Path.basename(path))
    ensure_socket_path_length!(path, resolved_path)
    clear_stale_socket!(resolved_path)
    resolved_path
  end

  defp ensure_socket_path_length!(configured_path, resolved_path) do
    bytes = byte_size(resolved_path)
    limit = unix_socket_path_limit()

    if bytes >= limit do
      raise ArgumentError,
            "configured socket path #{inspect(configured_path)} resolves to " <>
              "#{inspect(resolved_path)} (#{bytes} bytes); platform sun_path limit is #{limit} bytes"
    end
  end

  defp unix_socket_path_limit do
    case :os.type() do
      {:unix, :darwin} -> 104
      {:unix, :linux} -> 108
      _ -> 104
    end
  end

  @doc """
  Restrict a bound socket to its owner (`0600`). The directory's `0700`
  already keeps other accounts out; this makes the socket say so too, whatever
  umask the daemon was started under. Raises when the path is not a socket.
  """
  @spec restrict_bound_socket!(String.t()) :: :ok
  def restrict_bound_socket!(path) do
    case Shuttle.FS.lstat(path) do
      {:ok, %File.Stat{type: :other}} ->
        Shuttle.FS.chmod!(path, 0o600)

      {:ok, %File.Stat{type: type}} ->
        raise ArgumentError, "#{path} is a #{type}, not the bound socket"

      {:error, reason} ->
        raise ArgumentError, "#{path}: #{Shuttle.FS.format_error(reason)}"
    end
  end

  @max_symlinks 40

  # Walk `path` from `/`, returning its physical location. `current` is always
  # a real, already-checked directory, so `..` is its physical parent.
  defp secure_ancestors!(path, euid) do
    check_ancestor!("/", euid)
    walk!("/", tl(Path.split(Shuttle.Env.expand(path))), euid, 0)
  end

  defp walk!(current, [], _euid, _links), do: current
  defp walk!(current, ["." | rest], euid, links), do: walk!(current, rest, euid, links)

  defp walk!(current, [".." | rest], euid, links),
    do: walk!(Path.dirname(current), rest, euid, links)

  defp walk!(_current, _parts, _euid, links) when links > @max_symlinks,
    do:
      raise(
        ArgumentError,
        "refusing to listen: more than #{@max_symlinks} symlinks on the socket path"
      )

  defp walk!(current, [name | rest], euid, links) do
    candidate = Path.join(current, name)

    case Shuttle.FS.lstat(candidate) do
      {:ok, %File.Stat{type: :symlink, uid: uid}} when uid in [euid, 0] ->
        target = Shuttle.FS.read_link!(candidate)

        case Path.split(target) do
          ["/" | parts] ->
            walk!("/", parts ++ rest, euid, links + 1)

          parts ->
            walk!(current, parts ++ rest, euid, links + 1)
        end

      {:ok, %File.Stat{type: :symlink, uid: uid}} ->
        raise ArgumentError,
              "refusing to follow symlink #{candidate}: it is owned by uid #{uid}, " <>
                "neither this daemon's uid #{euid} nor root"

      {:ok, %File.Stat{type: :directory}} ->
        check_ancestor!(candidate, euid)
        walk!(candidate, rest, euid, links)

      {:ok, %File.Stat{type: type}} ->
        raise ArgumentError,
              "refusing to listen under #{candidate}: it is a #{type}, not a directory"

      {:error, :enoent} ->
        create_ancestor!(candidate, euid)
        walk!(candidate, rest, euid, links)

      {:error, reason} ->
        raise ArgumentError,
              "refusing to listen under #{candidate}: #{Shuttle.FS.format_error(reason)}"
    end
  end

  defp create_ancestor!(dir, euid) do
    case Shuttle.FS.mkdir(dir) do
      :ok ->
        case Shuttle.FS.lstat(dir) do
          {:ok, %File.Stat{type: :directory, uid: ^euid, mode: mode}} ->
            Shuttle.FS.chmod!(dir, Bitwise.band(mode, 0o7755))

          _ ->
            raise ArgumentError, "refusing to listen under #{dir}: it changed while being created"
        end

      {:error, :eexist} ->
        :ok

      {:error, reason} ->
        raise ArgumentError, "refusing to listen under #{dir}: #{Shuttle.FS.format_error(reason)}"
    end

    check_ancestor!(dir, euid)
  end

  defp check_ancestor!(dir, euid) do
    case ancestor_problem(dir, euid) do
      nil -> :ok
      why -> raise ArgumentError, "refusing to listen under #{dir}: #{why}"
    end
  end

  @doc """
  Why `dir` cannot sit on the path to a private socket, or `nil`. The rule
  `prepare_unix_socket!/2` applies to each ancestor: a real directory, owned by
  `euid` or root, and not writable by group or others unless sticky.
  """
  @spec ancestor_problem(String.t(), non_neg_integer()) :: String.t() | nil
  def ancestor_problem(dir, euid) do
    case Shuttle.FS.lstat(dir) do
      {:ok, %File.Stat{} = stat} -> dir_stat_problem(stat, euid)
      {:error, reason} -> Shuttle.FS.format_error(reason) |> to_string()
    end
  end

  defp dir_stat_problem(%File.Stat{type: :directory, uid: uid, mode: mode}, euid) do
    perms = Bitwise.band(mode, 0o7777)
    writable? = Bitwise.band(perms, 0o022) != 0
    sticky? = Bitwise.band(perms, 0o1000) != 0

    cond do
      uid not in [euid, 0] ->
        "it is owned by uid #{uid}, neither this daemon's uid #{euid} nor root"

      writable? and not sticky? ->
        "its mode is #{format_mode(perms)}, writable by group or others, so the socket " <>
          "directory beneath it could be swapped for someone else's"

      true ->
        nil
    end
  end

  defp dir_stat_problem(%File.Stat{type: type}, _euid), do: "it is a #{type}, not a directory"

  @doc """
  Why the Unix socket at `path` cannot be trusted as `euid`'s own, or `nil`.

  `path` must lie below `top`. `top` itself is stat'ed (it may be a symlink
  the system set up, as a cluster's `$HOME` often is) and must pass the
  ancestor rule of `ancestor_problem/2`. Every component below it is walked
  literally with lstat: a symlink anywhere is refused, each directory must
  pass the ancestor rule, and the last component must be a Unix socket (not a
  FIFO or anything else) owned by `euid`. The socket's own mode is not
  constrained: it governs who may connect, while who may replace it is
  decided by the directories above it, which are checked. A co-tenant who
  could write or redirect any of those could plant a socket of their own.
  """
  @spec private_socket_problem(String.t(), String.t(), non_neg_integer()) :: String.t() | nil
  def private_socket_problem(path, top, euid) do
    relative = Path.relative_to(path, top)

    cond do
      relative == path or relative == "." or String.starts_with?(relative, "../") ->
        "#{path} is not under #{top}"

      true ->
        case Shuttle.FS.stat(top) do
          {:ok, stat} ->
            case dir_stat_problem(stat, euid) do
              nil -> walk_socket_path(top, Path.split(relative), euid)
              why -> "#{top}: #{why}"
            end

          {:error, reason} ->
            "#{top}: #{Shuttle.FS.format_error(reason)}"
        end
    end
  end

  # S_IFMT and S_IFSOCK: File.Stat reports sockets and FIFOs alike as :other,
  # and its mode keeps the file-type bits that tell them apart.
  @s_ifmt 0o170000
  @s_ifsock 0o140000

  defp walk_socket_path(dir, [name | rest], euid) do
    path = Path.join(dir, name)

    case {Shuttle.FS.lstat(path), rest} do
      {{:ok, %File.Stat{type: :symlink}}, _} ->
        "#{path} is a symlink"

      {{:ok, stat}, []} ->
        socket_problem(stat, path, euid)

      {{:ok, stat}, _} ->
        case dir_stat_problem(stat, euid) do
          nil -> walk_socket_path(path, rest, euid)
          why -> "#{path}: #{why}"
        end

      {{:error, reason}, _} ->
        "#{path}: #{Shuttle.FS.format_error(reason)}"
    end
  end

  defp socket_problem(%File.Stat{type: :other, mode: mode, uid: uid}, path, euid) do
    cond do
      Bitwise.band(mode, @s_ifmt) != @s_ifsock -> "#{path} is not a Unix socket"
      uid != euid -> "#{path} is owned by uid #{uid}, not this daemon's uid #{euid}"
      true -> nil
    end
  end

  defp socket_problem(%File.Stat{type: type}, path, _euid),
    do: "#{path} is a #{type}, not a Unix socket"

  @doc "This VM's effective uid, asked of `id -u` once and cached."
  @spec euid() :: non_neg_integer()
  def euid do
    case :persistent_term.get({__MODULE__, :euid}, nil) do
      nil ->
        uid = effective_uid()
        :persistent_term.put({__MODULE__, :euid}, uid)
        uid

      uid ->
        uid
    end
  end

  defp ensure_socket_dir!(dir, euid) do
    case Shuttle.FS.lstat(dir) do
      {:error, :enoent} ->
        case Shuttle.FS.mkdir(dir) do
          :ok ->
            case Shuttle.FS.lstat(dir) do
              {:ok, %File.Stat{type: :directory, uid: ^euid}} -> Shuttle.FS.chmod!(dir, 0o700)
              _ -> raise_socket_dir(dir, "it changed while being created")
            end

          {:error, :eexist} ->
            :ok

          {:error, reason} ->
            raise_socket_dir(dir, Shuttle.FS.format_error(reason))
        end

      _ ->
        :ok
    end

    check_socket_dir!(dir, euid)
  end

  defp check_socket_dir!(dir, euid) do
    case Shuttle.FS.lstat(dir) do
      {:ok, %File.Stat{type: :directory, mode: mode, uid: uid}} ->
        perms = Bitwise.band(mode, 0o7777)

        cond do
          uid != euid ->
            raise_socket_dir(dir, "it is owned by uid #{uid}, not this daemon's uid #{euid}")

          perms != 0o700 ->
            raise_socket_dir(
              dir,
              "its mode is #{format_mode(perms)}, and it must be 0700 — " <>
                "anyone who can traverse it can connect to the daemon (chmod 700 #{dir})"
            )

          true ->
            :ok
        end

      {:ok, %File.Stat{type: type}} ->
        raise_socket_dir(dir, "it is a #{type}, not a directory")

      {:error, reason} ->
        raise_socket_dir(dir, Shuttle.FS.format_error(reason))
    end
  end

  defp raise_socket_dir(dir, why),
    do: raise(ArgumentError, "refusing to listen in socket directory #{dir}: #{why}")

  defp format_mode(perms), do: "0" <> String.pad_leading(Integer.to_string(perms, 8), 3, "0")

  defp clear_stale_socket!(path) do
    case Shuttle.FS.lstat(path) do
      {:error, :enoent} ->
        :ok

      {:ok, %File.Stat{type: :other}} ->
        case :gen_tcp.connect({:local, path}, 0, [:binary, active: false], 1_000) do
          {:ok, socket} ->
            :gen_tcp.close(socket)
            raise ArgumentError, "another daemon is listening on unix://#{path}"

          {:error, :econnrefused} ->
            Shuttle.FS.rm!(path)
            :ok

          {:error, reason} ->
            raise ArgumentError,
                  "cannot tell whether unix://#{path} is live (#{inspect(reason)}); " <>
                    "leaving it in place — remove it by hand if no daemon holds it"
        end

      {:ok, %File.Stat{type: type}} ->
        raise ArgumentError,
              "refusing to listen on unix://#{path}: a #{type} is already there, not a stale socket"

      {:error, reason} ->
        raise ArgumentError,
              "refusing to listen on unix://#{path}: #{Shuttle.FS.format_error(reason)}"
    end
  end

  # The BEAM exposes no geteuid. `id -u` is POSIX and runs once per boot.
  @doc false
  def effective_uid do
    case Shuttle.Env.cmd("id", ["-u"]) do
      {out, 0} -> Shuttle.Host.parse_uid!(out, "id -u")
      {_out, status} -> raise ArgumentError, "id -u failed with status #{status}"
    end
  end

end
