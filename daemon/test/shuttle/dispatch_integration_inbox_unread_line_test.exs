defmodule Shuttle.DispatchIntegrationInboxUnreadLineTest do
  # A line the human types while a worker is inside `shuttle handoff`, from
  # the outside: Claude Code queues it and absorbs it into the running turn,
  # the terminal closes before the model replies, and the real hook of the next session is offered it.
  # What the ended worker did read, and what no person typed, stay behind.
  use Shuttle.Test.DispatchIntegrationCase, async: true
  import Shuttle.Test.TranscriptHelpers

  test "a line unanswered when a worker hands off reaches the next worker once", %{host: host} do
    id = armed(host, "tests/unread-line")
    serve_api!(host)
    poller = poller!(host)
    assert {200, _} = post_api("/api/v1/dispatch", %{"fiber_id" => id, "force" => true})
    %{session_uuid: first} = Poller.live_worker(poller, id)
    transcript = write_transcript(first)
    line = "yes on the remake, but why is this blocked? can you elaborate ?"

    queue = fn operation, fields ->
      Map.merge(
        %{
          type: "queue-operation",
          operation: operation,
          timestamp: DateTime.to_iso8601(DateTime.utc_now()),
          sessionId: first
        },
        fields
      )
    end

    notice = "<task-notification>\n<task-id>b1</task-id>\n</task-notification>"

    rows = [
      queue.("enqueue", %{content: "first question"}),
      queue.("dequeue", %{}),
      %{type: "user", message: %{role: "user", content: "first question"}},
      queue.("enqueue", %{content: "absorbed mid-turn"}),
      queue.("remove", %{content: "absorbed mid-turn", reason: "absorbed_mid_turn"}),
      %{type: "assistant", message: %{role: "assistant", content: []}},
      queue.("enqueue", %{content: "[from life/vizier]\nan agent's message"}),
      queue.("enqueue", %{content: line}),
      queue.("remove", %{content: line, reason: "absorbed_mid_turn"}),
      queue.("enqueue", %{content: notice})
    ]

    File.write!(transcript, Enum.map(rows, &(Jason.encode!(&1) <> "\n")))

    assert {_, 0} = shuttle(["handoff", id], cd: host)
    Enum.each(IntegrationRunner.tmux_sessions(), &IntegrationRunner.remove_tmux_session/1)
    poll!(poller)
    poll!(poller)

    %{session_uuid: next} = Poller.live_worker(poller, id)
    assert next != first
    session = claude_session!(next)
    offered = harness_hook!(session, next, "UserPromptSubmit")
    assert offered =~ line
    assert offered =~ "from the human, typed to this fiber's previous session #{first}"

    for absent <- ["first question", "absorbed mid-turn", "an agent's message", "task-id"],
        do: refute(offered =~ absent)

    assert inbox(id) == []
    poll!(poller)
    refute harness_hook!(session, next, "UserPromptSubmit") =~ line
  end
end
