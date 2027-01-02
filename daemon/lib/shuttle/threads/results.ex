defmodule Shuttle.Threads.Results do
  @moduledoc "Owner-local thread result capture, routing, delivery, and unread-close escalation."

  require Logger

  alias Shuttle.{BoardFamily, Delivery, FiberDocuments, Lifecycle, OriginRouter, Threads}

  @doc """
  Reconcile durable lifecycle signals: capture this poll's publications, route
  what the routing inbox holds, let every owned inbox's worker take what waits
  for it, and escalate unread thread closes for idle active orchestrators. A
  worker stopped at a prompt with no active orchestrator is posted to the human.
  Only a child's owner publishes its results. Answers the routing records still
  waiting, for `pending_results/3`.
  """
  def deliver_results(entries, own_host) do
    capture_results(entries, own_host)
    waiting = route_results(entries)

    # A parent can receive remote results while dormant: its live worker takes
    # them on this poll, and a dormant one is started for a waking result when
    # it may be, even when no child changes during this poll.
    entries
    |> Enum.filter(&(get_in(&1.fiber, ["shuttle", "host"]) == own_host))
    |> Delivery.flush_owned()

    escalate_unread_closes(entries, own_host)
    post_stops(entries, own_host)

    waiting
  end

  @default_unread_close_escalate_ms 3 * 60 * 60 * 1_000

  @doc """
  How long a closed thread awaiting review may go unread by its orchestrator
  before Shuttle starts a fresh session for the orchestrator (ms):
  `SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC` when that is a finite, nonnegative number
  of seconds, else three hours.
  """
  def unread_close_escalation_ms do
    case Shuttle.Env.get("SHUTTLE_UNREAD_CLOSE_ESCALATE_SEC") do
      value when is_binary(value) ->
        case Float.parse(value) do
          {seconds, ""} when seconds >= 0.0 ->
            trunc(seconds * 1_000)

          _ ->
            @default_unread_close_escalate_ms
        end

      _ ->
        @default_unread_close_escalate_ms
    end
  end

  @doc """
  Escalate closed threads awaiting their orchestrator's review whose `closed_at`
  is older than `unread_close_escalation_ms/0` and newer than the orchestrator's
  last turn or dispatch. Each qualifying orchestrator owned by `own_host` —
  active, passing `Delivery.inbox_gate/2`, and neither mid-turn nor active
  inside the window — gets at most one fresh session covering every unread close
  then awaiting review. Because the launch stamps a fresh `dispatched_at` after
  every closed thread it covers, the same close never escalates twice, while a
  refused launch retries automatically once the gate opens. At most one
  orchestrator launches per poll (oldest due close first).
  """
  def escalate_unread_closes(entries, own_host, now \\ DateTime.utc_now()) do
    server = Shuttle.Env.server(Shuttle.Poller)

    if is_pid(GenServer.whereis(server)) do
      index = Threads.index(entries)
      now_ms = DateTime.to_unix(now, :millisecond)
      cutoff_ms = now_ms - unread_close_escalation_ms()

      entries
      |> Enum.flat_map(&review_candidate/1)
      |> Enum.reduce(%{}, fn {child, closed_ms}, acc ->
        case Threads.review_orchestrator(child, index) do
          %{fiber: fiber} = parent ->
            if get_in(fiber, ["shuttle", "host"]) == own_host do
              key = Delivery.context_key(parent)

              Map.update(acc, key, {parent, [{child, closed_ms}]}, fn {p, list} ->
                {p, [{child, closed_ms} | list]}
              end)
            else
              acc
            end

          nil ->
            acc
        end
      end)
      |> Map.values()
      |> Enum.flat_map(&prepare_orchestrator_escalation(server, &1, own_host, now_ms, cutoff_ms))
      |> Enum.sort_by(fn {oldest_due, parent, _children, _unread, _max_due, _prev} ->
        {oldest_due, Threads.address(parent.fiber)}
      end)
      |> Enum.reduce_while(:ok, fn {_oldest_due, parent, children, unread, max_due_ms, previous},
                                   :ok ->
        case launch_unread_close_escalation(
               server,
               parent,
               children,
               unread,
               max_due_ms,
               previous
             ) do
          :halt -> {:halt, :ok}
          :cont -> {:cont, :ok}
        end
      end)
    end

    :ok
  end

  defp review_candidate(entry) do
    fiber = entry.fiber

    with true <- Map.get(entry, :unknown_owner_state) != true,
         true <- Map.get(entry, :stale) != true,
         true <- get_in(fiber, ["shuttle", "kind"]) != "standing",
         true <- Lifecycle.column(fiber, false) == "orchestrator_review",
         closed_ms when is_integer(closed_ms) <- Shuttle.Poller.iso_to_unix_ms(fiber["closed_at"]) do
      [{entry, closed_ms}]
    else
      _ -> []
    end
  end

  # In a signed store the gate runs Git, so it is asked once per orchestrator
  # and only when a close is old enough.
  defp prepare_orchestrator_escalation(server, {parent, children}, own_host, now_ms, cutoff_ms) do
    if Enum.any?(children, fn {_child, closed_ms} -> closed_ms <= cutoff_ms end) and
         Delivery.inbox_gate(parent.fiber, own_host) == :ok do
      case Shuttle.Poller.orchestrator_idle_at(server, parent.fiber, now_ms) do
        {:idle, last_ms, previous} when last_ms <= cutoff_ms ->
          unread =
            children
            |> Enum.filter(fn {_child, closed_ms} -> closed_ms > last_ms end)
            |> Enum.sort_by(&Threads.address(elem(&1, 0).fiber))

          due = Enum.filter(unread, fn {_child, closed_ms} -> closed_ms <= cutoff_ms end)

          if due == [] do
            []
          else
            due_stamps = Enum.map(due, &elem(&1, 1))
            [{Enum.min(due_stamps), parent, children, unread, Enum.max(due_stamps), previous}]
          end

        _ ->
          []
      end
    else
      []
    end
  end

  defp launch_unread_close_escalation(server, parent, children, unread, max_due_ms, previous) do
    parent_id = parent.fiber["uid"] || Threads.address(parent.fiber)
    prompt = unread_close_prompt(parent, unread, children, previous)

    case Shuttle.Poller.dispatch_fiber(server, parent_id,
           inbox: true,
           inbox_replace: true,
           ad_hoc: true,
           resume_mode: "fresh",
           idle_before_ms: max_due_ms - 1,
           user_message: prompt,
           user_message_from: "shuttle"
         ) do
      {:ok, _} -> :halt
      {:error, :poller_busy} -> :halt
      _ -> :cont
    end
  end

  defp unread_close_prompt(parent, unread, unreviewed, previous) do
    parent_id = Threads.address(parent.fiber)

    unread_lines =
      Enum.map(unread, fn {child, _closed_ms} ->
        "- #{Threads.relative_id(parent_id, Threads.address(child.fiber))} — #{Threads.first_sentence(child.fiber["outcome"])}"
      end)

    extra = length(unreviewed) - length(unread)

    extra_line =
      cond do
        extra == 1 ->
          "1 other closed thread also awaits your review (see `## Threads` above)."

        extra > 1 ->
          "#{extra} other closed threads also await your review (see `## Threads` above)."

        true ->
          nil
      end

    previous_line =
      if is_binary(previous) do
        "The previous session #{previous} had been idle; read Status first, " <>
          "then `shuttle show #{previous}` for what it holds that Status does not."
      end

    header =
      case length(unread) do
        1 ->
          "Shuttle started this fresh session because a closed thread awaiting your review has gone unread:"

        _ ->
          "Shuttle started this fresh session because closed threads awaiting your review have gone unread:"
      end

    action =
      "Review each against its Desired State, then temper (`shuttle close <thread> --temper`), " <>
        "discard (`--discard`), or mark it for the human (`--review \"<why>\"`)."

    ([header | unread_lines] ++ [extra_line, action, previous_line])
    |> Enum.reject(&is_nil/1)
    |> Enum.join("\n")
  end

  # The inbox's retention window: it stores no thread publication stamped
  # earlier, so capture never shells one.
  @retention_s 14 * 24 * 60 * 60

  @doc """
  Capture this poll's publications into the routing inbox, in one `shuttle
  inbox thread-put` call: each owned thread's close, ask, handoff, rest,
  verdict and stop at a prompt, and an unblock note for each owned thread whose
  `blocked_on` names a fiber that has closed. Signals older than the retention window are
  skipped before the shell; the inbox refuses those at or before its capture
  baseline, and the first capture of an id fixes its publication.

  Every result reaches the orchestrator as context. A stop at a prompt always
  asks the orchestrator for a turn, whoever asked for the thread. A close or
  ask asks for a turn only from the session that asked for the thread
  (`shuttle.thread_parent.asked_by`): the orchestrator, when its own worker
  asked and routing resolves the result to that fiber; otherwise the asking
  session itself, through an asker notice (`<id>-asker`). A thread nobody
  asked for, and an unblock note, wake no one.
  An unblock note carries its board line, which its entry owes until
  `thread-put` appends it; every call appends each line the routing inbox
  owes, so a line that could not be appended is logged and tried again by the
  next poll, whether or not the thread still waits on its blocker. A refused publication or a failed capture
  is logged, and the next poll captures the same signals again.
  Reading a blocker outside the poller's cache shells felt, so this runs on the
  delivery task, not the poll.
  """
  def capture_results(entries, own_host) do
    now = DateTime.utc_now()

    publish(
      for(
        {{id, alias}, record} <- result_publications(entries, own_host, now),
        do: %{id: id, aliases: [alias], record: record}
      ) ++
        for(
          {{id, alias}, record, board} <- unblock_publications(entries, own_host, now),
          do: %{id: id, aliases: [alias], record: record, board: board}
        )
    )
  end

  defp result_publications(entries, own_host, now) do
    index = Threads.index(entries)
    sessions = sessions()

    for entry <- entries,
        get_in(entry.fiber, ["shuttle", "host"]) == own_host,
        parent = Threads.capture_parent(entry, index, own_host),
        parent != nil,
        {verb, stamp, text, wake} <- signals(entry.fiber, sessions),
        recent?(stamp, now),
        publication <- result_publication(entry, parent, own_host, verb, stamp, text, wake),
        do: publication
  end

  defp result_publication(entry, parent, own_host, verb, stamp, text, wake) do
    {id, legacy} = ids = publication_ids(entry, {verb, stamp})

    text = bounded("thread #{Threads.address(entry.fiber)} #{verb}: #{text}")
    parent_uid = Map.fetch!(parent.fiber, "uid")
    asker = wake == true && asker(entry.fiber)
    own_asker? = is_map(asker) and asker["fiber"] == parent_uid

    record =
      parent
      |> routing_record(own_host, stamp)
      |> Map.merge(%{
        "text" => text,
        "wake" => own_asker? or wake == :orchestrator,
        "signal" => %{
          "uid" => entry.fiber["uid"] || entry.fiber["id"],
          "verb" => verb,
          "stamp" => stamp,
          "owner" => own_host
        }
      })

    # The asking fiber travels with a waking result: routing that resolves
    # past it (an archived asking parent) turns the result quiet and wakes
    # the asking session instead.
    record =
      if own_asker?,
        do: Map.put(record, "asked_by", Map.take(asker, ["session", "fiber"])),
        else: record

    if is_map(asker) and asker["fiber"] != parent_uid do
      told =
        record
        |> Map.take(["owner", "store", "retained_at", "text", "signal"])
        |> Map.put("session", asker["session"])

      [{ids, record}, {{id <> "-asker", legacy <> "-asker"}, told}]
    else
      [{ids, record}]
    end
  end

  defp asker(fiber) do
    case get_in(fiber, ["shuttle", "thread_parent", "asked_by"]) do
      %{"session" => session} = asker when is_binary(session) and session != "" -> asker
      _ -> nil
    end
  end

  # `thread <id> unblocked: <name> closed`, once per close of the blocker. A
  # cleared wait or free text publishes nothing.
  defp unblock_publications(entries, own_host, now) do
    index = Threads.index(entries)
    by_uid = Threads.by_uid(entries)

    for entry <- entries,
        get_in(entry.fiber, ["shuttle", "host"]) == own_host,
        blocked = Threads.blocked_on(entry.fiber),
        blocked != nil and Threads.fiber_ref?(blocked),
        parent = Threads.capture_parent(entry, index, own_host),
        parent != nil,
        blocker = Threads.blocker(blocked, entry.felt_store, by_uid),
        is_map(blocker) and blocker["status"] == "closed",
        stamp = blocker["closed_at"],
        is_binary(stamp) and recent?(stamp, now) do
      thread = entry.fiber["uid"] || entry.fiber["id"]
      blocker_id = blocker["uid"] || Threads.address(blocker)
      text = "#{blocker["name"] || Threads.address(blocker)} closed"

      {publication_ids(entry, {"unblocked", blocker_id, stamp}),
       parent
       |> routing_record(own_host, stamp)
       |> Map.merge(%{
         "text" => "thread #{Threads.address(entry.fiber)} unblocked: #{text}",
         "wake" => false
       }), %{"kind" => "unblocked", "fiber" => thread, "text" => text}}
    end
  end

  # Where a publication captured on `own_host` at `stamp` is routed: its
  # parent as captured, which routing resolves past an unresolved one.
  defp routing_record(parent, own_host, stamp) do
    parent_uid = Map.fetch!(parent.fiber, "uid")

    %{
      "owner" => own_host,
      "store" => parent.felt_store,
      "parent_uid" => parent_uid,
      "parent_host" => get_in(parent.fiber, ["shuttle", "host"]),
      "parent_unresolved" => Map.get(parent, :unresolved_parent, false),
      "anchor_uid" => parent_uid,
      "parent_slug" => Threads.address(parent.fiber),
      "retained_at" => stamp
    }
  end

  defp recent?(stamp, now) do
    case DateTime.from_iso8601(stamp) do
      {:ok, time, _} -> DateTime.diff(now, time) <= @retention_s
      _ -> false
    end
  end

  # Each publication is tried; the ones the inbox refused, and board lines
  # that could not be appended, are logged. The call runs on every poll, with
  # nothing to capture too, since it appends the lines the routing inbox owes.
  defp publish(publications) do
    with {:ok, output} <-
           Shuttle.CLI.run(["inbox", "thread-put"],
             input: Jason.encode!(publications),
             input_eof: true,
             stderr_to_stdout: false
           ),
         {:ok, %{"refused" => refused, "board_errors" => board_errors}} <- Jason.decode(output) do
      for %{"id" => id, "error" => error} <- refused,
          do: Logger.warning("Thread capture refused #{id}: #{error}")

      for %{"id" => id, "error" => error} <- board_errors,
          do: Logger.warning("Recording unblock #{id} on board failed: #{error}")

      :ok
    else
      error -> Logger.warning("Thread capture failed: #{inspect(error)}")
    end
  end

  @doc """
  Route every publication the routing inbox holds (`shuttle inbox route`),
  from the recipient's authoritative documents and the signal's fresh
  currency. A local result is placed in its recipient's inbox by the CLI,
  and its recipient's inbox is consumed (`Delivery.flush_owned/1`) before the
  next entry is routed, so a slow handoff never delays it; a remote one is
  forwarded to the owner's `/api/v1/deliver` and settled only on a confirmed
  durable enqueue; an asker notice goes to the asking session's transport and
  settles on any known outcome. An unresolved recipient, an unknown currency
  or an unconfirmed handoff waits for the next poll.

  This host's own recipients go first. A peer that held one entry for
  `slow_ms` without settling it keeps its other entries for the next poll, so
  an unreachable one costs a pass a single timeout.

  Answers the records of the entries still waiting, or nil when the routing
  inbox could not be listed.
  """
  def route_results(entries \\ [], slow_ms \\ 5_000) do
    with {:ok, output} <- Shuttle.CLI.run(["inbox", "routes"], stderr_to_stdout: false),
         {:ok, publications} when is_list(publications) <- Jason.decode(output) do
      {waiting, _slow} =
        publications
        |> Enum.sort_by(&(not OriginRouter.local?(recipient_host(&1["record"]))))
        |> Enum.flat_map_reduce(MapSet.new(), fn publication, slow ->
          route_unless_slow(publication, entries, slow, slow_ms)
        end)

      waiting
    else
      error ->
        Logger.warning("Listing routed thread results failed: #{inspect(error)}")
        nil
    end
  end

  defp route_unless_slow(%{"record" => record} = publication, entries, slow, slow_ms) do
    host = recipient_host(record)
    started = System.monotonic_time(:millisecond)

    cond do
      host in slow ->
        {[record], slow}

      route_result(publication, entries) == :settled ->
        {[], slow}

      not OriginRouter.local?(host) and
          System.monotonic_time(:millisecond) - started >= slow_ms ->
        {[record], MapSet.put(slow, host)}

      true ->
        {[record], slow}
    end
  end

  # An asker notice names a session address instead of a parent.
  defp recipient_host(%{"session" => session}) when is_binary(session),
    do: URI.parse(session).host

  defp recipient_host(record), do: record["parent_host"]

  # :settled once this step settled the entry, :waiting otherwise.
  defp route_result(%{"id" => id, "record" => record}, entries) do
    current =
      case current_signal(record, id) do
        {:ok, value} -> to_string(value)
        _ -> "unknown"
      end

    {facts, local} = recipient(record, entries)
    args = ["inbox", "route", id, "--current", current] ++ facts

    with {:ok, output} <- Shuttle.CLI.run(args, stderr_to_stdout: false),
         {:ok, decision} <- Jason.decode(output) do
      case decision do
        # Its worker takes it now, before a later entry's slow handoff.
        %{"action" => "placed"} ->
          entries
          |> Enum.filter(&(local && Delivery.context_key(&1) == Delivery.context_key(local)))
          |> Delivery.flush_owned()

          :settled

        %{"action" => "forward", "record" => routed} ->
          if acknowledged?(forward_result(routed, id)),
            do: settle(id, "forwarded"),
            else: :waiting

        # A 2xx answer is the session transport's recorded outcome, which
        # sending again would only replay; only the daemon's own 502 or 504
        # unknown, where the CLI may not have run, waits for the next poll.
        %{"action" => "session"} ->
          case tell_asker(record, id) do
            {:error, status, _} when status in 400..499 -> settle(id, "undeliverable")
            {:ok, _, %{"status" => "rejected"}} -> settle(id, "undeliverable")
            {:ok, http, _} when http in 200..299 -> settle(id, "delivered")
            {:ok, _, %{"status" => status}} when status != "unknown" -> settle(id, "delivered")
            _ -> :waiting
          end

        %{"action" => "wait"} ->
          :waiting

        _ ->
          :settled
      end
    else
      error ->
        Logger.warning("Routing thread result #{id} failed: #{inspect(error)}")
        :waiting
    end
  end

  # The resolved recipient's routing facts, or none while it is unresolved
  # or for an asker notice, whose recipient is its session, with the
  # recipient when this daemon owns it. Only an owned recipient gets an inbox
  # key; the CLI forwards one without.
  @doc false
  def recipient(%{"session" => session}, _entries) when is_binary(session), do: {[], nil}

  @doc false
  def recipient(record, entries) do
    stores = Enum.uniq([record["store"] | Shuttle.FeltStores.configured_stores()])

    case Threads.resolve_parent(record, entries, stores) do
      {:ok, parent} ->
        host = get_in(parent.fiber, ["shuttle", "host"])

        resolved =
          %{
            "parent_uid" => parent.fiber["uid"],
            "parent_host" => host,
            "store" => parent.felt_store
          }
          |> then(
            &if(record["parent_unresolved"] == true,
              do: Map.put(&1, "resolved_from_uid", record["anchor_uid"]),
              else: &1
            )
          )

        facts = ["--record", Jason.encode!(resolved)]

        if OriginRouter.local?(host),
          do: {facts ++ ["--key", Delivery.context_key(parent)], parent},
          else: {facts, nil}

      _ ->
        {[], nil}
    end
  end

  defp settle(id, disposition) do
    case Shuttle.CLI.run(["inbox", "settle", id, disposition]) do
      {:ok, _} -> :settled
      _ -> :waiting
    end
  end

  @doc """
  What waits for each constitution this host owns, as `{counts, scheduled}`.
  `counts` is `%{uid_or_id => count}` with zero counts left out: the due
  context its inbox holds that no worker has taken (thread results and
  messages queued for its next worker), plus the results addressed to it among
  `routing`, the routing records `route_results/1` left waiting (nil when it
  could not list them). `scheduled` is `%{uid_or_id => entries}`, its pending
  entries with a delivery time, overdue ones included, where there are any.
  One `shuttle inbox pending` call answers every inbox; a failed call counts
  the routing records alone and leaves `scheduled` nil, for unknown.
  """
  def pending_results(entries, own_host, routing) do
    owned =
      for entry <- entries,
          is_map(entry.fiber["shuttle"]),
          get_in(entry.fiber, ["shuttle", "host"]) == own_host,
          do: {Delivery.context_key(entry), entry.fiber["uid"] || entry.fiber["id"]}

    {queued, scheduled} =
      with [_ | _] <- owned,
           {:ok, output} <-
             Shuttle.CLI.run(["inbox", "pending" | Enum.map(owned, &elem(&1, 0))],
               stderr_to_stdout: false
             ),
           {:ok, summaries} when is_map(summaries) <- Jason.decode(output) do
        for {key, id} <- owned,
            %{"count" => n, "scheduled" => later} <- [summaries[key]],
            reduce: {%{}, %{}} do
          {queued, scheduled} ->
            {if(n > 0, do: Map.put(queued, id, n), else: queued),
             if(later == [], do: scheduled, else: Map.put(scheduled, id, later))}
        end
      else
        [] -> {%{}, %{}}
        _ -> {%{}, nil}
      end

    ids = MapSet.new(owned, &elem(&1, 1))

    counts =
      (routing || [])
      |> Enum.map(& &1["parent_uid"])
      |> Enum.filter(&MapSet.member?(ids, &1))
      |> Enum.frequencies()
      |> Map.merge(queued, fn _id, routed, waiting -> routed + waiting end)

    {counts, scheduled}
  end

  # The session that asked for a thread, when it is not the orchestrator's
  # worker, hears the result as a waking message of its own, under the
  # notice's id.
  defp tell_asker(record, id) do
    Shuttle.Messaging.send_message(%{
      "address" => record["session"],
      "text" => record["text"],
      "from" => "shuttle",
      "wake" => true,
      "context_if_busy" => true,
      "message_id" => id
    })
  end

  defp acknowledged?({:forwarded, 202, body}) do
    case Jason.decode(body) do
      {:ok, %{"delivery" => "context", "queued" => true}} -> true
      _ -> false
    end
  end

  defp acknowledged?(_), do: false

  defp forward_result(record, id) do
    case OriginRouter.route_host(record["parent_host"]) do
      {:remote, remote} ->
        OriginRouter.forward(remote, "/api/v1/deliver", %{
          "fiber_id" => record["parent_uid"],
          "text" => record["text"],
          "context_only" => true,
          "wake" => record["wake"],
          "message_id" => id,
          "thread_signal" => record["signal"],
          "retained_at" => record["retained_at"]
        })

      other ->
        other
    end
  end

  defp current_signal(record, id) do
    # Unblock notes have their own dependency semantics; they are not exits.
    if not String.starts_with?(id, "thread-") or
         String.match?(record["text"] || "", ~r/^thread \S+ unblocked: /) do
      {:ok, true}
    else
      signal_current(
        %{"signal" => record["signal"], "message_id" => id, "text" => record["text"]},
        felt_stores: Enum.uniq([record["store"] | Shuttle.FeltStores.configured_stores()])
      )
    end
  end

  @doc "Validate a queued lifecycle notice against its owner's fresh document, never the poll cache."
  def signal_current(params, opts \\ []) do
    signal = params["signal"]
    structured? = is_map(signal) and is_binary(signal["owner"])
    reference = if is_map(signal), do: signal["uid"], else: text_reference(params["text"])
    lookup_opts = if structured?, do: opts, else: Keyword.put(opts, :all_matches, true)

    with ref when is_binary(ref) and ref != "" <- reference,
         {:ok, %{fibers: entries}} <-
           FiberDocuments.get_shuttle(ref, lookup_opts) do
      case entries do
        [] -> missing_signal(params)
        [entry] -> validate_on_owner(entry, params, opts)
        # A text-only notice's slug can name different fibers in different stores. With no
        # unique owner document, deliver the queued notice without validation.
        _ when not structured? -> {:ok, true}
        _ -> {:error, :ambiguous_thread}
      end
    else
      nil -> {:error, :invalid_signal}
      {:error, _} = error -> error
      _ -> {:error, :invalid_signal}
    end
  end

  defp missing_signal(params) do
    # A newly created remote thread need not have reached this mirror yet.
    owner = get_in(params, ["signal", "owner"])
    structured? = is_map(params["signal"]) and is_binary(owner)

    case {structured?, owner, params["forwarded"], OriginRouter.route_host(owner)} do
      {_, host, forwarded, {:remote, remote}} when is_binary(host) and forwarded != true ->
        forward_validation(remote, params)

      {false, _, _, _} ->
        {:ok, true}

      {true, _, true, _} ->
        {:ok, false}

      # A structured signal with a pinned local owner is stale when that
      # owner's authoritative document is missing. Text-only notices without an
      # owner are delivered unvalidated above.
      {true, _, _, :local} ->
        {:ok, false}

      {true, _, _, {:error, _} = error} ->
        error

      {true, _, _, {:remote, _}} ->
        {:error, :owner_changed}
    end
  end

  defp text_reference(text) when is_binary(text) do
    case Regex.run(~r/^thread (\S+) (?:asked|closed|handed off|rested): /, text) do
      [_, ref] -> ref
      _ -> nil
    end
  end

  defp text_reference(_), do: nil

  defp validate_on_owner(entry, params, _opts) do
    owner = get_in(entry.fiber, ["shuttle", "host"])

    case OriginRouter.route_host(owner) do
      :local ->
        {:ok, matches_signal?(entry, params)}

      {:remote, remote} ->
        # One forwarding hop; a stale mirror must not create a routing loop.
        if params["forwarded"] == true do
          {:error, :owner_changed}
        else
          forward_validation(remote, params)
        end

      {:error, _} = error ->
        error
    end
  end

  defp forward_validation(remote, params) do
    with {:forwarded, 200, body} <-
           OriginRouter.forward(
             remote,
             "/api/v1/thread-signals/current",
             Map.put(params, "forwarded", true),
             forward_timeout_ms: 5_000
           ),
         {:ok, %{"current" => current}} when is_boolean(current) <- Jason.decode(body) do
      {:ok, current}
    else
      {:forwarded, 404, _body} -> {:ok, true}
      error -> {:error, {:validation_unavailable, error}}
    end
  end

  defp matches_signal?(entry, params) do
    fiber = entry.fiber

    Enum.any?(signals(fiber, sessions()), fn {verb, stamp, _, _} ->
      case params["signal"] do
        %{"uid" => uid, "verb" => ^verb, "stamp" => ^stamp} ->
          uid == (fiber["uid"] || fiber["id"])

        nil ->
          params["message_id"] in Tuple.to_list(publication_ids(entry, {verb, stamp}))

        _ ->
          false
      end
    end)
  end

  # The inbox refuses text over 64 KiB; a result whose outcome is that long is
  # published cut short rather than refused on every poll.
  @max_text 60_000
  defp bounded(text) when byte_size(text) <= @max_text, do: text

  defp bounded(text) do
    prefix =
      case :unicode.characters_to_binary(binary_part(text, 0, @max_text)) do
        valid when is_binary(valid) -> valid
        {_, valid, _} -> valid
      end

    prefix <> " … (truncated)"
  end

  defp close_verb(%{"tempered" => true}), do: "closed (tempered)"
  defp close_verb(%{"tempered" => false}), do: "closed (discarded)"
  defp close_verb(_), do: "closed"

  defp close_text(fiber) do
    case fiber["tempered"] do
      true -> (fiber["outcome"] || "") <> " (human verdict: tempered)"
      false -> (fiber["outcome"] || "") <> " (human verdict: discarded)"
      _ -> (fiber["outcome"] || "") <> review_clause(fiber)
    end
  end

  # A close that lands in the orchestrator's review says the verdict is theirs.
  defp review_clause(fiber) do
    if Lifecycle.column(fiber, false) == "orchestrator_review",
      do:
        " (the verdict is yours: temper, discard, or shuttle close #{Threads.address(fiber)} --review \"<why>\")",
      else: ""
  end

  # How long a worker may sit at a prompt before someone is told. Claude Code
  # answers some prompts itself after two minutes, and goes on.
  @stopped_ms 150_000
  # How long a turn may report nothing before its last call is taken as stuck.
  @silent_ms 6 * 60 * 60 * 1_000

  # This host's session phases and the conversation each receiver now carries.
  defp sessions, do: {Shuttle.Poller.session_activity(), Shuttle.Poller.session_bindings()}

  # The worker's stop at a permission or question prompt raised by a tool call,
  # before a word of reply to its latest message, or inside a turn whose latest
  # call has not returned for hours.
  # It is current while the session has done nothing since, and is stamped with
  # when it stopped, so one stop is one signal. No hook reports an approval, so
  # a call approved and still running looks the same, and the text says so.
  defp stopped(%{"status" => "closed"}, _sessions), do: []

  defp stopped(fiber, {activity, bindings}) do
    uuid = get_in(fiber, ["shuttle", "runtime", "session_uuid"])

    current = is_binary(uuid) && Shuttle.SessionBinding.current(bindings, uuid)
    session = activity[current]
    now = System.system_time(:millisecond)

    case {Shuttle.IdleWake.unanswered_since(current, session, now), session} do
      {asked, _} when is_integer(asked) ->
        if live?(fiber), do: stop_signal(fiber, asked, &unanswered_text/2), else: []

      {_, %{phase: "attention", since: since, call: call}}
      when is_integer(since) and now - since >= @stopped_ms ->
        stop_signal(fiber, since, &stop_text(&1, &2, call))

      {_, %{phase: "working", last_event_at: last, call: call}} when now - last >= @silent_ms ->
        # A session that ends inside its last call, as one does at `shuttle
        # handoff`, may leave its turn open in the stream.
        if live?(fiber), do: stop_signal(fiber, last, &silent_text(&1, &2, call)), else: []

      _ ->
        []
    end
  end

  defp live?(fiber),
    do: Shuttle.Poller.live_worker(fiber["uid"] || Threads.address(fiber)) != nil

  defp stop_signal(fiber, ms, text) do
    at = DateTime.from_unix!(ms, :millisecond)
    [{"stopped", DateTime.to_iso8601(at), text.(fiber, at), :orchestrator}]
  end

  defp unanswered_text(fiber, at) do
    id = Threads.address(fiber)

    "#{BoardFamily.unanswered_opening()} it got at " <>
      "#{Calendar.strftime(at, "%H:%M UTC on %-d %B")}, and nothing has come from it since, " <>
      "though Shuttle asked it again. Look with `shuttle attach #{id}`, or hand the message to " <>
      "a new session with `shuttle message #{id} --fresh \"…\"`."
  end

  defp silent_text(fiber, at, call) do
    id = Threads.address(fiber)

    "#{BoardFamily.silent_opening()} since #{Calendar.strftime(at, "%H:%M UTC on %-d %B")}. " <>
      "Its last call: #{call}. Unless that call is meant to run this long, it is probably " <>
      "stuck: look with `shuttle attach #{id}`, or replace the session with " <>
      "`shuttle message #{id} --fresh \"…\"`."
  end

  defp stop_text(fiber, at, call) do
    id = Threads.address(fiber)

    "#{BoardFamily.stop_opening()} at #{Calendar.strftime(at, "%H:%M UTC")} and has done " <>
      "nothing since. Its last call: #{call}. Unless someone approved that call and it is " <>
      "still running, answer the prompt with `shuttle attach #{id}`, or replace the session " <>
      "with `shuttle message #{id} --fresh \"…\"`."
  end

  # A stop no active orchestrator can act on, top-level work's included, is
  # posted to the human, once: the board holds the post already made for it.
  defp post_stops(entries, own_host) do
    index = Threads.index(entries)
    sessions = sessions()

    stops =
      for entry <- entries,
          get_in(entry.fiber, ["shuttle", "host"]) == own_host,
          uid = entry.fiber["uid"],
          [{_, stamp, text, _}] <- [stopped(entry.fiber, sessions)],
          not orchestrated?(entry, index),
          do: {entry, uid, Shuttle.Poller.iso_to_unix_ms(stamp), text}

    if stops != [] do
      posts =
        Shuttle.EventStream.board_records() |> Map.values() |> Enum.filter(&BoardFamily.stop?/1)

      for {entry, uid, since, text} <- stops,
          not Enum.any?(posts, &(&1["fiber"] == uid and &1["timestamp"] >= since)) do
        args = ["post", text, "--fiber", uid, "--to", "human", "--wake"]

        case Shuttle.CLI.run_in_store(entry.felt_store, args) do
          {:ok, _} -> :ok
          error -> Logger.warning("Posting the stop of #{uid} failed: #{inspect(error)}")
        end
      end
    end

    :ok
  end

  @unbegun_repeat_ms 6 * 3_600_000

  @doc """
  Tell whoever answers for `worker` that its launch never began: its
  orchestrator's session is woken, and top-level work posts to the human, at
  most once in six hours each. A launch message no conversation read is left in
  the fiber's inbox for its next worker.
  """
  def report_unbegun(worker, text, entries) do
    uid = worker[:uid]
    callers = Shuttle.Env.callers()

    Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
      Shuttle.Env.adopt_callers(callers)

      with %{} = entry <- Enum.find(entries, &(is_binary(uid) and &1.fiber["uid"] == uid)) do
        keep_launch_message(entry, worker)
        tell_unbegun(entry, Threads.index(entries), text)
      end
    end)
  end

  defp keep_launch_message(entry, worker) do
    message = get_in(worker, [:relaunch, :user_message])

    if is_binary(message) and message != "" do
      from = worker.relaunch[:user_message_from] || "User"
      id = "unread-launch-#{worker.uid}-#{DateTime.to_unix(worker.started_at, :millisecond)}"
      text = "From #{from}, to a worker that never began and so never read it:\n#{message}"
      Delivery.context(entry, text, id, turn: "none", derived: true)
    end
  end

  defp tell_unbegun(entry, index, text) do
    uid = entry.fiber["uid"]
    now = System.system_time(:millisecond)

    {store, args} =
      if orchestrated?(entry, index) do
        parent = Threads.review_orchestrator(entry, index)
        parent_uid = parent.fiber["uid"]
        id = "unbegun-#{uid}-#{div(now, @unbegun_repeat_ms)}"
        record_unbegun_notice(uid, parent_uid, id)
        line = "#{Threads.address(entry.fiber)} did not start: #{text}"
        {nil, ["message", parent_uid, line, "--from", "shuttle", "--message-id", id]}
      else
        {entry.felt_store, ["post", text, "--fiber", uid, "--to", "human", "--wake"]}
      end

    posted? =
      hd(args) == "post" and
        Enum.any?(Shuttle.EventStream.board_records(), fn {_, post} ->
          post["fiber"] == uid and post["text"] == text and
            post["timestamp"] >= now - @unbegun_repeat_ms
        end)

    with false <- posted?,
         {:error, reason} <- Shuttle.CLI.run_in_store(store, args) do
      Logger.warning("Telling of #{uid}'s unbegun launch failed: #{inspect(reason)}")
    end
  end

  defp record_unbegun_notice(uid, parent_uid, id)
       when is_binary(uid) and uid != "" and is_binary(parent_uid) and parent_uid != "" and
              is_binary(id) and id != "" do
    key = {__MODULE__, :unbegun_notice, uid}

    notices =
      case Shuttle.RuntimeCache.peek(key) do
        {:ok, existing} -> MapSet.put(existing, {parent_uid, id})
        :miss -> MapSet.new([{parent_uid, id}])
      end

    Shuttle.RuntimeCache.put(key, notices, 2 * @unbegun_repeat_ms)
  end

  defp record_unbegun_notice(_uid, _parent_uid, _id), do: :ok

  @doc """
  Withdraw any pending `unbegun-<uid>-<bucket>` notices sent to an
  orchestrator for `uid` once a subsequent launch actually begins. Runs in a
  supervised task so polling is never held up; a notice already delivered or
  gone is a no-op.
  """
  def withdraw_unbegun(uid) when is_binary(uid) and uid != "" do
    key = {__MODULE__, :unbegun_notice, uid}

    case Shuttle.RuntimeCache.peek(key) do
      {:ok, notices} ->
        Shuttle.RuntimeCache.delete(key)
        callers = Shuttle.Env.callers()

        Task.Supervisor.start_child(Shuttle.TaskSupervisor, fn ->
          Shuttle.Env.adopt_callers(callers)

          Enum.each(notices, fn {parent_uid, id} ->
            _ = Shuttle.ForwardHold.cancel(id)
            _ = Shuttle.CLI.run(["inbox", "cancel", parent_uid, id])
          end)
        end)

        :ok

      :miss ->
        :ok
    end
  end

  def withdraw_unbegun(_uid), do: :ok

  # Whether an orchestrator can act on a result now. One this host has not
  # read yet may.
  defp orchestrated?(entry, index) do
    case Threads.review_orchestrator(entry, index) do
      nil -> false
      %{unresolved_parent: true} -> true
      parent -> Threads.active_orchestrator?(parent.fiber)
    end
  end

  @doc false
  def signals(fiber, sessions) do
    status = fiber["status"]

    ask =
      case get_in(fiber, ["shuttle", "ask"]) do
        %{"text" => text, "at" => at}
        when is_binary(text) and is_binary(at) and status != "closed" ->
          [{"asked", at, text, true}]

        _ ->
          []
      end

    runtime = get_in(fiber, ["shuttle", "runtime"]) || %{}
    handed = runtime["handed_off_at"]
    exit_verb = runtime["thread_exit_verb"]
    handoff_current? = is_binary(handed) and exit_verb in [nil, "handed off"]

    exit =
      cond do
        fiber["status"] == "closed" && fiber["closed_at"] ->
          [
            {close_verb(fiber), fiber["closed_at"], close_text(fiber),
             not is_boolean(fiber["tempered"]) and
               runtime["quiet_closed_at"] != fiber["closed_at"]}
          ]

        fiber["status"] == "open" && fiber["horizon"] == "stashed" && handed ->
          [{"rested", handed, fiber["outcome"] || "", false}]

        fiber["status"] == "active" && exit_verb == "tempered" && handed ->
          [{"tempered", handed, fiber["outcome"] || "", false}]

        fiber["status"] == "active" && handoff_current? ->
          [{"handed off", handed, fiber["outcome"] || "", false}]

        true ->
          []
      end

    # The publication the orchestrator's own session made (`shuttle rest`,
    # `close` or `ask` on its thread) is not delivered back to it.
    Enum.reject(ask ++ exit ++ stopped(fiber, sessions), fn {_verb, stamp, _text, _wake} ->
      stamp == runtime["orchestrator_acted_at"]
    end)
  end

  # A publication's id and its alias. The id names the signal by its fiber's
  # uid, which survives a move between stores. The alias also names the store
  # holding the thread; a routing inbox may hold the signal under it, and
  # capture treats it as the same publication.
  defp publication_ids(entry, signal) do
    fiber = Tuple.insert_at(signal, 0, entry.fiber["uid"] || entry.fiber["id"])

    {"thread-" <> digest(fiber), "thread-" <> digest(Tuple.insert_at(fiber, 0, entry.felt_store))}
  end

  defp digest(term),
    do: :crypto.hash(:sha256, :erlang.term_to_binary(term)) |> Base.encode16(case: :lower)
end
