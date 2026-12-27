defmodule Shuttle.DispatchIntegrationInboxHumanTest do
  # The human's typed line from the outside: the board's request to this
  # test's daemon, and what reaches the worker's terminal (a paste, or the
  # From User launch prompt) and the family board. The inbox promises a typed
  # line at most once: a line whose owner died between recording and typing
  # it is never typed again, and its retry says it may not have arrived.
  # Answering the fiber's question has no entry of its own; it is a side
  # effect of the line, pinned here.
  use Shuttle.Test.DispatchIntegrationCase, async: true

  defp line(id, message_id, text),
    do: %{"fiber_id" => id, "text" => text, "from" => "human", "message_id" => message_id}

  defp rows(events, message_id),
    do: Enum.filter(board_rows(events), &(&1["id"] == "brd-" <> message_id))

  test "a line answers the question once, and a line its owner died typing is never typed again",
       %{host: host} do
    id = armed(host, "tests/human-line", "  ask:\n    text: Which kernel?\n")
    events = serve_api!(host)
    TransportRunner.start!(self())
    poller = poller!(host, runner: TransportRunner)

    # The answer starts the dormant fiber with it as From User, clears the
    # question and writes one answered row.
    answer = line(id, "h-answer", "Use the GPU kernel.")
    assert {200, %{"delivered" => true}} = post_api("/api/v1/deliver", answer)
    assert launches(id) == 1
    assert read_run_script() =~ "From User:\nUse the GPU kernel."
    assert eventually(fn -> is_nil(get_in(read_frontmatter(host, id), ["shuttle", "ask"])) end)
    assert [%{"kind" => "answered"}] = rows(events, "h-answer")

    assert {200, %{"duplicate" => true, "delivered" => true}} =
             post_api("/api/v1/deliver", answer)

    assert launches(id) == 1
    assert [_] = rows(events, "h-answer")

    # The daemon dies holding the next line at the live worker's terminal,
    # after recording it and before typing it.
    TransportRunner.gate(:paste)
    lost = line(id, "h-lost", "Then rerun the fit.")
    request = post_api_async("/api/v1/deliver", lost)
    assert_receive {:transport_held, :paste, holder}
    kill_daemon!(poller, [request], holding: holder)

    poller = restart!(host, runner: TransportRunner)
    assert %{session_uuid: uuid} = Poller.live_worker(poller, id)

    # Never typed again: the retry types nothing and says it may not have
    # arrived, and polls type nothing.
    assert {200, %{"duplicate" => true, "disposition" => "unknown", "delivered" => nil}} =
             post_api("/api/v1/deliver", lost)

    poll!(poller)
    refute Enum.any?(TransportRunner.pastes(), &(&1 =~ "Then rerun the fit."))
    refute hook!(uuid) =~ "Then rerun the fit."

    # The same session's hook does offer what is queued for it: an agent's
    # context, sent now.
    assert {_, 0} =
             shuttle([
               "message",
               id,
               "Also check the kernel.",
               "--context-only",
               "--message-id",
               "h-context",
               "--from",
               "life/vizier"
             ])

    assert hook!(uuid) =~ "Also check the kernel."
    assert [%{"kind" => "human"}] = rows(events, "h-lost")

    # A new line is typed into the same worker, once.
    assert {200, %{"delivered" => true}} =
             post_api("/api/v1/deliver", line(id, "h-next", "And plot the residuals."))

    assert [_] = Enum.filter(TransportRunner.pastes(), &(&1 =~ "And plot the residuals."))
    assert launches(id) == 1
  end

  test "a line sent while the terminal holds unsent text goes to the inbox, never into the terminal",
       %{host: host} do
    id = armed(host, "tests/half-typed")
    serve_api!(host)
    TransportRunner.start!(self())
    poller!(host, runner: TransportRunner)

    assert {200, _} = post_api("/api/v1/deliver", line(id, "h-start", "Begin."))

    screen = Path.expand("../fixtures/composer/claude-tmux-typed.ansi", __DIR__)
    IntegrationRunner.set_screen(File.read!(screen))

    assert {202, %{"delivered" => false, "held" => true, "detail" => why}} =
             post_api("/api/v1/deliver", line(id, "h-beside", "Do not merge it."))

    assert why =~ "text the human has typed and not sent"
    # One that may start no session is refused instead, and stays with the human.
    review = %{
      "fiber_id" => id,
      "user_message" => "A review.",
      "message_id" => "h-review",
      "resume_mode" => "previous",
      "existing_only" => true
    }

    assert {422, %{"reason" => "composer_held"}} = post_api("/api/v1/dispatch", review)

    assert TransportRunner.pastes() == []
    assert launches(id) == 1

    # It waits there, asking for a turn of its own.
    assert {waiting, 0} = shuttle(["inbox", "ls", id])
    assert waiting =~ ~r/beside-h-beside .*force.*Do not merge it\./
    refute waiting =~ "A review."
  end

  test "a >12 KB human launch message delivers end-to-end on dormant launch and when a worker is already running",
       %{host: host} do
    id = armed(host, "tests/large-launch")
    serve_api!(host)
    TransportRunner.start!(self())
    poller = poller!(host, runner: TransportRunner)

    make_large = fn tag ->
      body = String.duplicate("dictated feedback paragraph for #{tag}. ", 320)
      "BEGIN-#{tag}\n" <> body <> "\nEND-#{tag}"
    end

    # 1) Dormant launch via POST /api/v1/dispatch with >12 KB user_message and
    #    omitted resume_mode: full text rides From User in the launch script and
    #    settles delivered in offered/.
    launch_msg = make_large.("DORMANT-14KB")
    assert byte_size(launch_msg) > 12_288

    assert {200, %{"dispatched" => true}} =
             post_api("/api/v1/dispatch", %{
               "fiber_id" => id,
               "force" => true,
               "user_message" => launch_msg,
               "message_id" => "large-dormant"
             })

    assert launches(id) == 1
    script = read_run_script()
    assert script =~ "From User:\nBEGIN-DORMANT-14KB"
    assert script =~ "END-DORMANT-14KB"

    # 2) Live-worker race: POST /api/v1/dispatch with >12 KB user_message and
    #    omitted resume_mode (the exact call after fiber/create when Poller
    #    already launched the worker) pastes the full >12 KB message into the
    #    live worker instead of returning already_running + undeliverable.
    live_msg = make_large.("LIVE-RACE-14KB")
    assert byte_size(live_msg) > 12_288

    assert {200, %{"dispatched" => true}} =
             post_api("/api/v1/dispatch", %{
               "fiber_id" => id,
               "user_message" => live_msg,
               "message_id" => "large-live-race"
             })

    assert launches(id) == 1

    assert [pasted] =
             Enum.filter(TransportRunner.pastes(), &(&1 =~ "BEGIN-LIVE-RACE-14KB"))

    assert pasted == live_msg

    # Verify both offered records settled delivered (never undeliverable) with full text.
    uid = read_frontmatter(host, id)["id"]
    key_hash = :crypto.hash(:sha256, "fiber:" <> uid) |> Base.encode16(case: :lower)
    offered_dir = Path.join([Shuttle.data_dir(), "mailboxes", "fiber", key_hash, "offered"])

    for {mid, expected} <- [{"large-dormant", launch_msg}, {"large-live-race", live_msg}] do
      msg_hash = :crypto.hash(:sha256, mid) |> Base.encode16(case: :lower)
      record = offered_dir |> Path.join(msg_hash <> ".json") |> File.read!() |> Jason.decode!()
      assert record["disposition"] == "delivered"
      assert record["request"]["text"] == expected
    end

    # 3) A plain /api/v1/dispatch without user_message on a live worker still
    #    conflicts as already_running.
    assert {409, %{"reason" => "already_running"}} =
             post_api("/api/v1/dispatch", %{"fiber_id" => id})

    assert Poller.live_worker(poller, id)
  end
end
