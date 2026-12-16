defmodule Shuttle.PersonPosts do
  @moduledoc """
  Posts from other people of the shared stores, such as a collaborator whose
  Shuttle is a separate fleet.

  They arrive handed over by that person's daemon (`Shuttle.Crossing`) or
  through a store's Git remote. For the second, this process runs `shuttle
  board pull` every few minutes. Either way each new one is recorded in this
  host's event stream as a `post` whose `by` names the `person` who wrote,
  addressed to this fleet's human. From there it is a board record like any
  other.

  Its fiber mostly belongs to the other fleet, so no daemon here serves it. `rows/2`
  gives such a fiber a row of its own on the board, and `reply/2` sends the
  human's line on that row back as a post. Neither launches anything.
  """

  use GenServer
  require Logger

  alias Shuttle.{
    Board,
    CLI,
    EventStream,
    FeltStores,
    OriginRouter,
    Poller,
    RemoteTemporalRegistry
  }

  @boot_delay_ms 15_000
  @interval_ms 300_000
  # Every Git call inside is bounded by the CLI; this bounds a pass over several stores.
  @pull_timeout_ms 300_000
  @reply_timeout_ms 90_000

  def start_link(opts \\ []),
    do: GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))

  @impl true
  def init(opts) do
    Process.send_after(self(), :pull, Keyword.get(opts, :boot_delay_ms, @boot_delay_ms))
    {:ok, %{interval_ms: Keyword.get(opts, :interval_ms, @interval_ms), failures: []}}
  end

  # Nothing calls this process, so a pass runs in it and passes never overlap.
  @impl true
  def handle_info(:pull, state) do
    failures = pull()

    # A store that stays unreachable is logged once, not every pass.
    for failure <- failures -- state.failures, do: Logger.warning("PersonPosts: #{failure}")
    Process.send_after(self(), :pull, state.interval_ms)
    {:noreply, %{state | failures: failures}}
  end

  def handle_info(_message, state), do: {:noreply, state}

  @doc "Take up the posts waiting in the shared stores; answers what failed."
  def pull do
    with {:ok, output} <- CLI.run(["board", "pull"], timeout_ms: @pull_timeout_ms),
         {:ok, %{"stores" => stores}} <- output |> last_line() |> Jason.decode() do
      for %{"repo" => repo, "error" => error} <- stores, do: "#{repo}: #{error}"
    else
      error -> ["shuttle board pull: #{describe(error)}"]
    end
  end

  @doc """
  The received posts in the board's reach, each once with the `origin` of a
  host that holds it, this one first.
  """
  def received do
    reach = System.system_time(:millisecond) - Board.retention_ms()
    own = Poller.own_host_id()

    remote = Enum.sort_by(RemoteTemporalRegistry.person_posts_nowait(), &elem(&1, 0))

    (Enum.map(EventStream.received_posts(), &{own, &1}) ++ remote)
    |> Enum.filter(fn {_origin, record} -> Board.arrived(record) >= reach end)
    |> Enum.uniq_by(fn {_origin, record} -> record["id"] end)
  end

  @doc """
  One board row per fiber that another person posted from and `known`, the uids
  the live board already draws, lacks: a fiber of theirs, or one of this fleet's
  that has its verdict. The row is named by the fiber's uid, which no post can make
  collide with a fiber of this fleet, and speaks in a channel named for the
  person.
  """
  def rows(posts, known) do
    posts
    |> Enum.reject(fn {_origin, post} -> MapSet.member?(known, post["fiber"]) end)
    |> Enum.group_by(fn {_origin, post} -> post["fiber"] end)
    |> Enum.sort()
    |> Enum.map(fn {uid, posts} ->
      {_, first} = Enum.min_by(posts, fn {_, post} -> post["timestamp"] end)
      {origin, last} = Enum.max_by(posts, fn {_, post} -> {post["timestamp"], post["id"]} end)
      person = last["by"]["person"]

      %{
        felt_store: "person:" <> person,
        path: last["by"]["id"] || uid,
        origin: origin,
        from: person,
        column: "resting",
        turn: "none",
        fiber: %{
          "id" => uid,
          "uid" => uid,
          "name" => last["by"]["name"] || last["by"]["id"] || "A post from #{display(person)}",
          "status" => "open",
          "horizon" => "stashed",
          "outcome" => last["text"],
          "created_at" => iso(first["timestamp"]),
          "modified_at" => iso(last["timestamp"]),
          "shuttle" => %{"kind" => "oneshot", "channel" => display(person)}
        }
      }
    end)
  end

  @doc """
  The newest post from another person's fiber, named by uid or address, when
  the human's line on it belongs to them: this host holds the post and the
  fiber is no open work of this fleet. Nil otherwise.
  """
  def answerable(fiber_id) do
    with [_ | _] = received <- EventStream.received_posts(),
         uid when is_binary(uid) <- uid(fiber_id),
         [_ | _] = posts <- Enum.filter(received, &(&1["fiber"] == uid)),
         false <- fleet_works_on?(uid) do
      Enum.max_by(posts, &{&1["timestamp"], &1["id"]})
    else
      _ -> nil
    end
  end

  # A page reads the shared checkout's copy of the fiber and names it by address.
  defp uid(fiber_id) do
    if Shuttle.ULID.valid?(fiber_id) do
      fiber_id
    else
      case FeltStores.resolve_fiber(fiber_id) do
        {:ok, %{uid: uid}} -> uid
        _ -> nil
      end
    end
  end

  @doc "Send the human's `text` to the person who wrote `post`."
  def reply(post, text) do
    case CLI.run(["board", "reply", post["id"]],
           input: text,
           input_eof: true,
           timeout_ms: @reply_timeout_ms
         ) do
      {:ok, _} -> {:posted, post["by"]["person"]}
      error -> {:error, {:post_failed, describe(error)}}
    end
  end

  @doc "A person's name as a channel shows it."
  def display(person), do: String.capitalize(person)

  # A fiber that names no host runs nowhere, and one with a verdict is done.
  defp fleet_works_on?(uid) do
    case Poller.thread_inputs() do
      {:ok, {entries, _live, _reachable}} ->
        Enum.any?(entries, fn %{fiber: fiber} ->
          host = get_in(fiber, ["shuttle", "host"])

          fiber["uid"] == uid and host not in [nil, ""] and
            not (fiber["status"] == "closed" and is_boolean(fiber["tempered"])) and
            not match?({:error, _}, OriginRouter.route(host))
        end)

      # Not knowing yet, the line goes where a worker's would.
      _ ->
        true
    end
  end

  defp iso(ms), do: ms |> DateTime.from_unix!(:millisecond) |> DateTime.to_iso8601()

  # Warnings come before the answer, on the same stream.
  defp last_line(output), do: output |> String.trim() |> String.split("\n") |> List.last()

  defp describe({:command_error, _status, output}), do: String.trim(output)
  defp describe({:error, reason}) when is_binary(reason), do: reason
  defp describe(other), do: inspect(other)
end
