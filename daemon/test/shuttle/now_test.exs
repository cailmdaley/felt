defmodule Shuttle.NowTest do
  use ExUnit.Case, async: true

  alias Shuttle.{Now, Palette}

  @now 1_800_000_000_000
  @hour 3_600_000
  @human %{"label" => "Human"}

  defp iso(ms), do: ms |> DateTime.from_unix!(:millisecond) |> DateTime.to_iso8601()

  # A thread as the composite serves it, last touched `ago` hours before now.
  defp thread(id, turn, ago, opts \\ []) do
    fiber =
      Map.merge(
        %{
          "uid" => "uid-#{id}",
          "id" => id,
          "slug" => id,
          "name" => String.capitalize(id),
          "status" => "active",
          "modified_at" => iso(@now - ago * @hour),
          "shuttle" => %{"host" => "barn", "kind" => "oneshot"}
        },
        Map.new(opts[:fiber] || [])
      )

    Palette.thread(%{
      fiber: fiber,
      origin: "barn",
      column: opts[:column] || "in_flight",
      turn: turn,
      runtime: opts[:runtime],
      dispatch_error: opts[:error]
    })
  end

  defp post(id, thread, ago, text, extra \\ %{}) do
    Map.merge(
      %{
        "id" => id,
        "kind" => "post",
        "fiber" => "uid-#{thread}",
        "timestamp" => @now - ago * @hour,
        "text" => text,
        "to" => @human
      },
      extra
    )
  end

  defp names(items), do: Enum.map(items, &{&1.kind, &1.name})

  test "questions come first, then lines to the human, then what runs, then what just ended" do
    ask = %{
      "host" => "barn",
      "ask" => %{"text" => "Keep the **old** cut?", "at" => iso(@now - @hour)}
    }

    threads = [
      thread("done", "none", 3,
        fiber: [{"status", "closed"}, {"closed_at", iso(@now - 3 * @hour)}]
      ),
      thread("sowing", "working", 1),
      thread("pause", "idle", 2),
      thread("older", "none", 9),
      thread("newer", "none", 9),
      thread("stuck", "blocked", 4, error: "no such directory"),
      thread("asking", "question", 1, fiber: [{"shuttle", ask}]),
      thread("quiet", "none", 1)
    ]

    records = [post("1", "older", 8, "First look"), post("2", "newer", 5, "Second look")]
    items = Now.build(threads, records, @now)

    assert names(items) == [
             {"question", "Asking"},
             {"blocked", "Stuck"},
             {"said", "Newer"},
             {"said", "Older"},
             {"running", "Sowing"},
             {"stopped", "Pause"},
             {"finished", "Done"}
           ]

    assert [%{text: "Keep the old cut?", answerable: true}, %{text: "no such directory"} | _] =
             items

    assert %{
             text: "Second look",
             at: at,
             clear: clear,
             fiber_id: "uid-newer",
             origin: "barn"
           } = Enum.at(items, 2)

    assert at == @now - 5 * @hour
    assert clear == "clear:uid-newer:#{at}"
  end

  test "a line leaves once it is answered or marked read, and settled or old work is left out" do
    threads = [
      thread("answered", "none", 1),
      thread("read", "none", 1),
      thread("kept", "none", 1, column: "tempered", fiber: [{"status", "closed"}]),
      thread("dropped", "none", 1, column: "discarded", fiber: [{"status", "closed"}]),
      thread("yesterday", "idle", 30),
      thread("last-week", "none", 170,
        fiber: [{"status", "closed"}, {"closed_at", iso(@now - 170 * @hour)}]
      )
    ]

    read = post("2", "read", 5, "Look")

    records = [
      post("1", "answered", 5, "Which one?"),
      post("a", "answered", 4, "The second", %{"kind" => "human", "to" => nil}),
      read,
      %{
        "id" => "c",
        "kind" => "dismissed",
        "timestamp" => @now,
        "text" => "clear:uid-read:#{read["timestamp"]}"
      },
      post("3", "kept", 5, "Done"),
      post("4", "dropped", 5, "Done")
    ]

    assert Now.build(threads, records, @now) == []
  end

  test "running and ended work says the last thing it wrote, else its outcome" do
    threads = [
      thread("sowing", "working", 1),
      thread("pause", "idle", 2,
        fiber: [{"outcome", "See [the plot](https://example.test/a.png)"}]
      )
    ]

    records = [
      post("1", "sowing", 6, "Row one", %{"to" => %{"fiber" => "uid-chair"}}),
      post("2", "sowing", 5, "Row two, by `hand`", %{"to" => %{"fiber" => "uid-chair"}})
    ]

    assert [%{text: "Row two, by hand"}, %{text: "See the plot"}] =
             Now.build(threads, records, @now)
  end

  test "a thread carries the newest few files it sent, each once" do
    sent =
      [{"uid-other", "/far/z.png", 9}] ++
        for(
          {name, at} <- [{"a", 1}, {"b", 2}, {"c", 3}, {"d", 4}, {"a", 5}],
          do: {"uid-sowing", "/plots/#{name}.png", at}
        )

    assert [%{files: files}, %{files: []}] =
             Now.build(
               [thread("sowing", "working", 1), thread("resting", "working", 2)],
               [],
               @now,
               sent
             )

    assert Enum.map(files, & &1.name) == ["a.png", "d.png", "c.png"]
    assert hd(files).path == "/plots/a.png"
  end

  test "a new thread is offered the agents recent threads ran, most used first" do
    ran = fn id, agent, ago, model ->
      thread(id, "none", ago,
        fiber: [
          {"shuttle",
           %{
             "host" => "barn",
             "agent" => agent,
             "resolved" => %{"agent" => %{"model_name" => model}}
           }}
        ]
      )
    end

    threads = [
      ran.("a", "oak", 1, nil),
      ran.("b", "elm", 30, "Elm 5.6"),
      ran.("c", "elm", 40, "Elm 5.5"),
      ran.("d", "ash", 24 * 15, "Ash 1"),
      thread("note", "none", 1, fiber: [{"shuttle", nil}])
    ]

    assert Now.starts(threads, @now) == [
             %{agent: "elm", origin: "barn", model: "Elm 5.6"},
             %{agent: "oak", origin: "barn", model: nil}
           ]
  end

  test "a stop at a terminal prompt cannot be answered in words" do
    assert [%{kind: "question", answerable: false, text: text}] =
             Now.build([thread("prompted", "question", 1)], [], @now)

    assert text =~ "prompt in its terminal"
  end

  test "a cross-person post on a plain fiber surfaces in Now with sender, origin, slug, and attached files" do
    uid = "01KTS0000000000000000PLAIN"

    first = %{
      "id" => "brd-1",
      "kind" => "post",
      "fiber" => uid,
      "timestamp" => @now - 2 * @hour,
      "received_at" => @now - 2 * @hour + 1_000,
      "text" => "Bug report from the shared store.",
      "by" => %{
        "person" => "robin",
        "label" => "Robin’s agent",
        "fiber" => uid,
        "id" => "household/welcome",
        "name" => "Welcome"
      },
      "to" => @human
    }

    second = %{
      "id" => "brd-2",
      "kind" => "post",
      "fiber" => uid,
      "timestamp" => @now - @hour,
      "received_at" => @now - @hour + 1_000,
      "text" => "Could you send the **helper** script?",
      "files" => ["/received/notes.md"],
      "by" => %{
        "person" => "robin",
        "label" => "Robin’s agent",
        "fiber" => uid,
        "id" => "household/welcome",
        "name" => "Welcome"
      },
      "to" => @human
    }

    person_rows =
      Shuttle.PersonPosts.rows([{"remote-hub", first}, {"remote-hub", second}], MapSet.new())
      |> Enum.map(&Palette.thread/1)

    assert [
             %{
               kind: "said",
               name: "Welcome",
               slug: "household/welcome",
               origin: "remote-hub",
               fiber_id: ^uid,
               answerable: true,
               text: "Robin’s agent: Could you send the helper script?",
               files: [%{name: "notes.md", path: "/received/notes.md"}],
               clear: clear
             }
           ] = Now.build(person_rows, [first, second], @now)

    assert clear == "clear:#{uid}:#{second["timestamp"]}"

    # Once answered by the human, the person-post row leaves Now.
    answered = %{
      "id" => "brd-3",
      "kind" => "human",
      "fiber" => uid,
      "timestamp" => @now - 1_000,
      "to" => %{"person" => "robin"},
      "text" => "Sent!"
    }

    assert Now.build(person_rows, [first, second, answered], @now) == []
  end
end
