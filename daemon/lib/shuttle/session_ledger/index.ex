defmodule Shuttle.SessionLedger.Index do
  @moduledoc """
  Which fiber and which host each session in a ledger belongs to, held in
  memory so a board poll does not decode a ledger of up to 16 MB.

  The ledger is append-only, so a request reads only what was appended since
  the last one. A rotation moves the inodes of the live file and its `.1`
  sibling, and either move rebuilds from both. Nothing is persisted: a restart
  costs one full read, on the first request.
  """

  use GenServer

  alias Shuttle.FileTail

  # Covers a rebuild of a full ledger on a loaded host.
  @timeout_ms 30_000

  @type owner :: %{uid: String.t() | nil, host: String.t() | nil}

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc """
  The owner of each of `sessions` the ledger at `path` names: its newest record's
  host, and the uid of its newest record that has one.
  """
  @spec owners(Path.t(), [String.t()]) :: %{String.t() => owner()}
  def owners(path, sessions),
    do: GenServer.call(__MODULE__, {:owners, path, sessions}, @timeout_ms)

  @impl true
  def init(nil), do: {:ok, %{}}

  @impl true
  def handle_call({:owners, path, sessions}, _from, ledgers) do
    ledger = follow(path, ledgers[path])

    owners =
      for {session, {_, host, _, uid}} <- Map.take(ledger.owners, sessions),
          into: %{},
          do: {session, %{uid: uid, host: host}}

    {:reply, owners, Map.put(ledgers, path, ledger)}
  end

  # A rebuild's decoded lines are garbage many times the size of what is kept.
  @impl true
  def handle_info(:rebuilt, ledgers), do: {:noreply, ledgers, :hibernate}

  defp follow(path, ledger) do
    inodes = {FileTail.inode(path <> ".1"), FileTail.inode(path)}

    with %{inodes: ^inodes} <- ledger,
         {:append, lines, offset} <- FileTail.advance(path, ledger.offset) do
      %{ledger | offset: offset, owners: add(ledger.owners, lines)}
    else
      :noop -> ledger
      _ -> rebuild(path, inodes)
    end
  end

  # A rotation during the rebuild leaves inodes here that the next request finds
  # moved, so that one rebuilds again.
  defp rebuild(path, {rotated, _live}) do
    owners = add(%{}, FileTail.drain(path <> ".1", 0))
    {lines, offset, live} = FileTail.snapshot(path)
    send(self(), :rebuilt)
    %{inodes: {rotated, live}, offset: offset, owners: add(owners, lines)}
  end

  defp add(owners, lines), do: Enum.reduce(lines, owners, &add_line/2)

  defp add_line(line, owners) do
    # Copied, so a kept uuid does not hold the read it arrived in.
    case Jason.decode(line, strings: :copy) do
      {:ok, %{"at" => at, "session" => session} = record}
      when is_integer(at) and is_binary(session) and session != "" ->
        Map.put(owners, session, newer(owners[session] || {at, nil, at, nil}, at, record))

      _ ->
        owners
    end
  end

  # File order settles a tie.
  defp newer({host_at, host, uid_at, uid}, at, record) do
    {host_at, host} =
      if at >= host_at, do: {at, presence(record["host"])}, else: {host_at, host}

    {uid_at, uid} =
      case presence(record["uid"]) do
        next when next != nil and (uid == nil or at >= uid_at) -> {at, next}
        _ -> {uid_at, uid}
      end

    {host_at, host, uid_at, uid}
  end

  defp presence(value) when is_binary(value) and value != "", do: value
  defp presence(_), do: nil
end
