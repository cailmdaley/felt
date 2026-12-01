defmodule Shuttle.Voice.TranscriptRelayTest do
  use ExUnit.Case, async: true
  alias Shuttle.Voice.TranscriptRelay
  alias Shuttle.Test.Env
  @moduletag :tmp_dir

  setup %{tmp_dir: root} do
    Env.put_env("SHUTTLE_DATA_DIR", root)
    Env.put_env("SHUTTLE_VOICE_FILE", Path.join(root, "voice.json"))
    now = start_supervised!(Supervisor.child_spec({Agent, fn -> 1_000 end}, id: :clock))

    observation =
      start_supervised!(
        Supervisor.child_spec(
          {Agent,
           fn ->
             {:ok, %{capture: %{launch: "launch", state: "live", error: nil}}}
           end},
          id: :observation
        )
      )

    name = Module.concat(__MODULE__, "S#{System.unique_integer([:positive])}")
    parent = self()

    deliver = fn message ->
      send(parent, {:delivery, message})
      {200, %{delivered: true}}
    end

    opts = [
      name: name,
      directory: Path.join(root, "relays"),
      poll_ms: 60_000,
      clock: fn -> Agent.get(now, & &1) end,
      observe: fn -> Agent.get(observation, & &1) end,
      thresholds: fn -> %{"words" => 10, "quiet_seconds" => 4} end,
      deliver: deliver,
      cold: fn _ -> false end,
      closed: fn _ -> false end,
      played: fn -> [] end
    ]

    {:ok,
     name: name,
     opts: opts,
     now: now,
     observation: observation,
     path: Path.join(root, "voice.txt"),
     root: root}
  end

  test "boot keeps existing checkpoints without replaying the live launch", c do
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "already delivered, send")
    start_monitor(c)
    assert_receive {:delivery, _}
    sync_tasks(c)
    stop_supervised!(TranscriptRelay)
    start_supervised!({TranscriptRelay, c.opts})
    assert %{error: nil} = TranscriptRelay.status("launch", server: c.name)
    assert %{error: nil} = poll(c)
    assert File.exists?(relay_path(c, "launch"))
    refute_receive {:delivery, _}, 50
  end

  test "the speaker's own line, heard back, is neither delivered nor transcribed", c do
    at = fn iso -> iso |> DateTime.from_iso8601() |> elem(1) |> DateTime.to_unix(:millisecond) end

    played = [
      %{
        text: "Hey, Cail, I'm the magic agent and I heard you. The unconfirmed words landed.",
        from: at.("2026-11-06T10:00:01Z"),
        to: at.("2026-11-06T10:00:09Z")
      }
    ]

    File.write!(c.path, "")

    record(
      c.path,
      "2026-11-06T10:00:02Z",
      "Hey, Kale, I'm the magic agent and I heard you. The unc."
    )

    record(c.path, "2026-11-06T10:00:05Z", "Hey, magic agent, the draft is up. Send.")
    start_monitor(c, played: fn -> played end)
    poll(c)
    sync_tasks(c)

    assert_receive {:delivery, %{text: text}}
    assert text =~ "the draft is up"
    refute text =~ "heard you"

    assert {:ok, %{rows: [%{"text" => "Hey, magic agent, the draft is up. Send."}]}} =
             Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})
  end

  test "the day transcript keeps routed, unrouted, cold-dropped and discarded utterances", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:02Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "no route")
    record(c.path, "2026-11-06T10:00:03Z", "cold words")
    start_monitor(c, routes: routes, cold: fn _ -> true end)
    poll(c)
    Agent.update(c.now, fn _ -> 6_000 end)
    assert %{pending: nil} = poll(c)
    refute_receive {:delivery, _}, 20
    assert {:ok, 0} = TranscriptRelay.discard("launch", server: c.name)
    record(c.path, "2026-11-06T10:00:04Z", "discarded late final text")
    poll(c)

    assert {:ok,
            %{
              rows: [
                %{
                  "t" => "2026-11-06T10:00:01Z",
                  "fiber_id" => nil,
                  "origin" => nil,
                  "name" => nil,
                  "speaker" => "me",
                  "text" => "no route",
                  "launch" => "launch"
                },
                %{"fiber_id" => "fiber-a", "origin" => "owner", "text" => "cold words"},
                %{"fiber_id" => "fiber-a", "text" => "discarded late final text"}
              ]
            }} = Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})

    refute_receive {:delivery, _}, 20
  end

  test "day append deduplicates checkpoint replay against only the bounded tail" do
    row = %{"t" => "2026-11-06T10:00:01Z", "text" => "old"}
    recent = %{row | "text" => "recent"}
    assert :ok = Shuttle.Voice.Transcript.append([row])
    path = Path.join(Shuttle.Voice.Transcript.directory(), "2026-11-06.jsonl")
    File.write!(path, String.duplicate(" ", 262_144) <> "\n", [:append])
    assert :ok = Shuttle.Voice.Transcript.append([recent])
    assert :ok = Shuttle.Voice.Transcript.append([row, recent])

    assert {:ok, %{rows: [^row, ^recent, ^row]}} =
             Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})
  end

  test "a torn day-file tail is skipped by reads and never breaks relay appends", c do
    directory = Shuttle.Voice.Transcript.directory()
    File.mkdir_p!(directory)
    day = Path.join(directory, "2026-11-06.jsonl")
    File.write!(day, "{\"t\":")
    assert {:ok, %{rows: []}} = Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})
    record(c.path, "2026-11-06T10:00:01Z", "words after torn row, send")
    start_monitor(c)
    assert %{error: nil} = poll(c)
    assert_receive {:delivery, _}

    assert {:ok, %{rows: [%{"text" => "words after torn row, send"}]}} =
             Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})
  end

  test "pinned batches deliver to cold workers without send, and point at their first spoken time",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "one phrase")
    record(c.path, "2026-11-06T10:00:02Z", "two phrases")
    File.write!(routes, "")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a", true)
    start_monitor(c, routes: routes, cold: fn _ -> true end)
    poll(c)
    Agent.update(c.now, fn _ -> 6_000 end)
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: text}}

    assert text ==
             "me: one phrase two phrases\n"
  end

  test "a closed pinned card holds its words on word, quiet, switch and end triggers, and only a closing send delivers",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a", true)
    File.write!(c.path, "")

    record(
      c.path,
      "2026-11-06T10:00:01Z",
      "one two three four five six seven eight nine ten eleven"
    )

    closed = fn buffer -> buffer["fiber_id"] == "fiber-a" end
    start_monitor(c, kind: "voice", routes: routes, cold: fn _ -> true end, closed: closed)
    assert %{pending: nil, error: nil} = poll(c)
    record(c.path, "2026-11-06T10:00:02Z", "after the close")
    assert %{pending: %{fiber_id: "fiber-a"}} = poll(c)
    Agent.update(c.now, fn _ -> 90_000 end)
    assert %{pending: nil} = poll(c)
    refute_receive {:delivery, _}, 20

    record(c.path, "2026-11-06T10:00:03Z", "reopen it, send")
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: "me: reopen it\n"}}
    sync_tasks(c)

    record(c.path, "2026-11-06T10:00:04Z", "switched away")
    route(routes, "2026-11-06T10:00:10Z", "fiber-c", true)
    record(c.path, "2026-11-06T10:00:11Z", "an open card")
    assert %{pending: %{fiber_id: "fiber-c"}} = poll(c)
    refute_receive {:delivery, _}, 20

    route(routes, "2026-11-06T10:00:20Z", "fiber-a", true)
    record(c.path, "2026-11-06T10:00:21Z", "last words")
    assert %{pending: %{fiber_id: "fiber-a"}} = poll(c)
    # The switch flushed the open card's pin as a batch.
    assert_receive {:delivery, %{fiber_id: "fiber-c"}}
    sync_tasks(c)
    Agent.update(c.observation, fn _ -> {:ok, %{capture: nil}} end)
    monitor = Process.monitor(worker(c))
    send(worker(c), :poll)
    assert_receive {:DOWN, ^monitor, :process, _, :normal}
    refute_receive {:delivery, _}, 20

    assert {:ok, %{rows: rows}} = Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})

    assert for(%{"fiber_id" => "fiber-a", "held" => true, "text" => text} <- rows, do: text) ==
             [
               "one two three four five six seven eight nine ten eleven",
               "after the close",
               "switched away",
               "last words"
             ]
  end

  test "following to pin drops A's cold buffer even after global settings change", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    record(c.path, "2026-11-06T10:00:01Z", "cold chit chat")
    start_monitor(c, routes: routes, cold: fn _ -> true end)
    assert %{pending: %{fiber_id: "fiber-a"}} = poll(c)
    assert :ok = Shuttle.Voice.Config.update(%{"follow" => false})
    route(routes, "2026-11-06T10:00:02Z", "fiber-b", true)
    # A late finalized utterance still uses the spoken-time following route.
    record(c.path, "2026-11-06T10:00:01.500Z", "late chit chat")
    assert %{pending: nil} = poll(c)
    refute_receive {:delivery, _}, 50
  end

  test "pin to following delivers B's pending cold buffer after global settings change", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-b", true)
    record(c.path, "2026-11-06T10:00:01Z", "meeting words")
    start_monitor(c, routes: routes, cold: fn _ -> true end)
    assert %{pending: %{fiber_id: "fiber-b"}} = poll(c)
    assert :ok = Shuttle.Voice.Config.update(%{"follow" => true})
    # A mode change on the same card is also a buffer boundary.
    route(routes, "2026-11-06T10:00:02Z", "fiber-b")
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-b", text: text}}
    assert text =~ "meeting words"
  end

  test "a relay ignores the port exits its trapped shell calls leave behind" do
    state = %{marker: true}
    port = Port.open({:spawn, "true"}, [])
    exit = {:EXIT, port, :normal}

    assert TranscriptRelay.Worker.handle_info(exit, state) == {:noreply, state}
    assert TranscriptRelay.Coordinator.handle_info(exit, state) == {:noreply, state}
  end

  test "a blocked worker status does not block the coordinator", c do
    File.write!(c.path, "")
    start_monitor(c)
    pid = worker(c)
    :ok = :sys.suspend(pid)
    on_exit(fn -> if Process.alive?(pid), do: :sys.resume(pid) end)
    task = Task.async(fn -> TranscriptRelay.status("launch", server: c.name, timeout: 100) end)

    assert %{pending: nil, last: nil, error: nil} =
             TranscriptRelay.status("other", server: c.name, timeout: 10_000)

    assert Task.await(task, 30_000) == :timeout
    :ok = :sys.resume(pid)
  end

  test "a switch flushes the old buffer, and a late line spoken before it still reaches that target",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "first phrase")
    start_monitor(c, kind: "voice", routes: routes)
    poll(c)

    assert %{pending: %{fiber_id: "fiber-a", text: "me first phrase"}} =
             TranscriptRelay.status("launch", server: c.name)

    route(routes, "2026-11-06T10:00:10Z", "fiber-b")
    # This arrives after the switch, but started before it.
    record(c.path, "2026-11-06T10:00:09Z", "late old words")
    record(c.path, "2026-11-06T10:00:11Z", "new words, send")
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: first}}
    sync_tasks(c)
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: late}}
    assert_receive {:delivery, %{fiber_id: "fiber-b", text: new}}
    assert first =~ "first phrase"
    assert late =~ "late old words"
    assert new =~ "new words"

    assert new ==
             "me: new words\n"

    refute new =~ "room speech"
    refute new =~ "Cail's spoken words"
    refute first =~ "new words"
    refute new =~ "late old words"
  end

  test "voice skips hark's name, pause and loss records and keeps delivering", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")

    File.write!(
      Path.rootname(c.path) <> ".jsonl",
      [
        ~s({"wall": "2026-11-06T10:00:01", "name": {"speaker": "S1", "as": "me"}}),
        ~s({"wall": "2026-11-06T10:00:02", "pause": {"track": "mic", "state": "paused"}}),
        ~s({"wall": "2026-11-06T10:00:03", "lost": {"track": "mic", "at": "10:00:02"}}),
        ~s({"wall": "2026-11-06T10:00:04+00:00", "track": "mic", "speaker": "S1", "name": "me", "start": 4.0, "end": 5.0, "text": "still heard, send"})
      ]
      |> Enum.join("\n")
      |> Kernel.<>("\n")
    )

    start_monitor(c, kind: "voice", routes: routes)
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: text}}
    assert text =~ "me: still heard"
  end

  test "subsecond spoken starts choose the route on their own side of a switch", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00.100000Z", "fiber-a")
    route(routes, "2026-11-06T10:00:00.500000Z", "fiber-b")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:00.499999Z", "old, send")
    record(c.path, "2026-11-06T10:00:00.500000Z", "new, send")
    start_monitor(c, kind: "voice", routes: routes)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: old}}
    assert_receive {:delivery, %{fiber_id: "fiber-b", text: new}}
    assert old =~ "old"
    assert new =~ "new"
  end

  test "voice batches stay FIFO within a target while other targets are independent", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "first, send")
    record(c.path, "2026-11-06T10:00:02Z", "second, send")
    parent = self()

    deliver = fn msg ->
      send(parent, {:attempt, self(), msg})

      receive do
        :accept -> {200, %{delivered: true}}
      end
    end

    start_monitor(c, kind: "voice", routes: routes, deliver: deliver)
    assert_receive {:attempt, first, %{text: text}}
    assert text =~ "first"
    poll(c)
    refute_receive {:attempt, _, _}, 20
    send(first, :accept)
    sync_tasks(c)
    poll(c)
    assert_receive {:attempt, second, %{text: text}}
    assert text =~ "second"
    send(second, :accept)
    sync_tasks(c)
  end

  test "a recorder restart cannot overtake a pending batch to the same destination", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "old, send")
    parent = self()

    deliver = fn message ->
      send(parent, {:attempt, self(), message})

      receive do
        :accept -> {200, %{delivered: true}}
      end
    end

    start_monitor(c, kind: "voice", routes: routes, deliver: deliver)
    assert_receive {:attempt, old, %{text: text}}
    assert text =~ "old"
    next = Path.join(c.root, "next.txt")
    File.write!(next, "")
    record(next, "2026-11-06T10:00:02Z", "new, send")

    assert :ok =
             TranscriptRelay.start(
               %{
                 launch: "next",
                 transcript: next,
                 kind: "voice",
                 routes_path: routes,
                 started_at: "2026-11-06T10:00:02Z"
               },
               server: c.name
             )

    refute_receive {:attempt, _, _}, 50
    send(old, :accept)
    assert_receive {:attempt, new, %{text: text}}
    assert text =~ "new"
    send(new, :accept)
  end

  test "recovery reserves older outboxes before a newer launch can register delivery", c do
    directory = Path.join(c.root, "relays")
    File.mkdir_p!(directory)

    for {launch, at, word} <- [
          {"old", "2026-11-06T10:00:00Z", "old"},
          {"new", "2026-11-06T10:01:00Z", "new"}
        ] do
      digest = :crypto.hash(:sha256, launch) |> Base.encode16(case: :lower)

      config = %{
        "launch" => launch,
        "created_at" => at,
        "kind" => "voice",
        "transcript" => c.path,
        "routes_path" => Path.join(c.root, "routes.jsonl"),
        "ended" => true,
        "outbox" => [
          %{
            "fiber_id" => "fiber-a",
            "origin" => "owner",
            "text" => word,
            "message_id" => launch
          }
        ]
      }

      File.write!(Path.join(directory, digest <> ".json"), Jason.encode!(config))
    end

    parent = self()

    deliver = fn message ->
      send(parent, {:attempt, self(), message})

      receive do
        :accept -> {200, %{delivered: true}}
      end
    end

    start_supervised!({TranscriptRelay, Keyword.put(c.opts, :deliver, deliver)})
    assert_receive {:attempt, old, %{text: "old"}}
    refute_receive {:attempt, _, _}, 20
    send(old, :accept)
    assert_receive {:attempt, new, %{text: "new"}}
    send(new, :accept)
  end

  test "capture replacement drains every JSON chunk without consulting the text file", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a", true)
    # Whitespace keeps word count low while forcing multiple 64 KB reads.
    for i <- 1..5,
        do:
          record(c.path, "2026-11-06T10:00:0#{i}Z", "phrase#{i}" <> String.duplicate(" ", 40_000))

    Agent.update(c.observation, fn _ ->
      {:ok, %{capture: %{launch: "replacement", state: "live"}}}
    end)

    start_monitor(c, routes: routes)
    pid = worker(c)
    for _ <- 1..4, do: send(pid, :poll)
    assert_receive {:delivery, %{text: text}}
    for i <- 1..5, do: assert(text =~ "phrase#{i}")
    assert {:ok, %{rows: rows}} = Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})
    assert Enum.map(rows, &String.trim(&1["text"])) == ~w(phrase1 phrase2 phrase3 phrase4 phrase5)
    refute File.exists?(c.path)
  end

  test "a final JSON utterance arriving during exit observation is drained before completion",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "# ended\n")

    observe = fn ->
      record(c.path, "2026-11-06T10:00:01Z", "last spoken words")
      {:ok, %{capture: nil}}
    end

    c = %{c | opts: Keyword.put(c.opts, :observe, observe)}
    start_monitor(c, kind: "voice", routes: routes)
    poll(c)
    assert_receive {:delivery, %{text: text}}
    assert text =~ "last spoken words\n"
    refute text =~ "# ended"
  end

  test "an incomplete final JSON row closes after recorder exit without losing complete words",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "# S2 = colleague\n# ended\n")
    record(c.path, "2026-11-06T10:00:01Z", "complete words")
    json = Path.rootname(c.path) <> ".jsonl"
    File.write!(json, "{\"wall\":", [:append])
    start_monitor(c, kind: "voice", routes: routes)
    poll(c)
    refute_receive {:delivery, _}, 20
    Agent.update(c.observation, fn _ -> {:ok, %{capture: nil}} end)
    poll(c)
    assert_receive {:delivery, %{text: text}}
    assert text =~ "complete words"
    refute text =~ "#"
    assert File.read!(json) =~ "{\"wall\":"
    sync_tasks(c)
    pid = worker(c)
    ref = Process.monitor(pid)
    send(pid, :poll)
    assert_receive {:DOWN, ^ref, :process, ^pid, :normal}
  end

  test "a colleague's speaker label is kept without attributing their request to Cail", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")

    File.write!(
      Path.rootname(c.path) <> ".jsonl",
      Jason.encode!(%{
        "wall" => "2026-11-06T10:00:01Z",
        "speaker" => "S2",
        "text" => "Claude make this plot, send"
      }) <> "\n"
    )

    start_monitor(c, kind: "voice", routes: routes)
    assert_receive {:delivery, %{text: text}}

    assert text ==
             "S2: Claude make this plot\n"
  end

  test "voice groups consecutive speakers without headers or timestamps", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")

    for {at, speaker, text} <- [
          {"2026-11-06T10:00:01Z", "me", "one"},
          {"2026-11-06T10:00:02Z", "me", "two"},
          {"2026-11-06T10:00:03Z", "S2", "three"},
          {"2026-11-06T10:00:04Z", "S2", "four"},
          {"2026-11-06T10:00:05Z", "me", "five, send"}
        ] do
      File.write!(
        Path.rootname(c.path) <> ".jsonl",
        Jason.encode!(%{wall: at, speaker: speaker, text: text}) <> "\n",
        [:append]
      )
    end

    start_monitor(c, kind: "voice", routes: routes)
    assert_receive {:delivery, %{text: first}}

    assert first ==
             "me: one two\nS2: three four\nme: five\n"

    sync_tasks(c)
    record(c.path, "2026-11-06T10:10:05Z", "no timestamp, send")
    poll(c)
    assert_receive {:delivery, %{text: text}}
    assert text == "me: no timestamp\n"
    sync_tasks(c)
    record(c.path, "2026-11-06T10:20:06Z", "after silence, send")
    poll(c)
    assert_receive {:delivery, %{text: text}}
    assert text == "me: after silence\n"
  end

  test "a slow or failed voice destination does not hold a later target or retry forever", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    route(routes, "2026-11-06T10:00:10Z", "fiber-b")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:09Z", "old, send")
    record(c.path, "2026-11-06T10:00:11Z", "new, send")
    parent = self()

    deliver = fn message ->
      send(parent, {:attempt, self(), message})

      if message.fiber_id == "fiber-a" do
        receive do
          :fail -> {503, %{delivered: false, error: "owner unavailable"}}
        end
      else
        {200, %{delivered: true}}
      end
    end

    start_monitor(c, kind: "voice", routes: routes, deliver: deliver)
    assert_receive {:attempt, stalled, %{fiber_id: "fiber-a"}}
    assert_receive {:attempt, _, %{fiber_id: "fiber-b"}}
    sync_target(c, "fiber-b")
    send(stalled, :fail)
    sync_tasks(c)
    poll(c)
    refute_receive {:attempt, _, _}, 20

    assert %{last: %{"status" => "failed", "fiber_id" => "fiber-a", "detail" => detail}} =
             TranscriptRelay.status("launch", server: c.name)

    assert detail =~ "owner unavailable"
  end

  test "an unconfirmed voice delivery is reported honestly without automatic replay", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "unconfirmed probe, send")
    parent = self()

    deliver = fn message ->
      send(parent, {:delivery, message})

      {202,
       %{"delivered" => nil, "detail" => "native acknowledgement lacked correlated evidence"}}
    end

    start_monitor(c, kind: "voice", routes: routes, deliver: deliver)
    assert_receive {:delivery, _}
    sync_tasks(c)

    assert %{
             last: %{
               "status" => "unconfirmed",
               "detail" => "The message may have arrived. The transcript retains the words."
             },
             heard_at: "2026-11-06T10:00:01Z"
           } =
             TranscriptRelay.status("launch", server: c.name)

    poll(c)
    refute_receive {:delivery, _}, 20
    stop_supervised!(TranscriptRelay)
    start_supervised!({TranscriptRelay, Keyword.put(c.opts, :deliver, deliver)})
    :sys.get_state(Module.concat(c.name, Coordinator))
    refute_receive {:delivery, _}, 20
  end

  test "new voice captures retain only the launch anchor and in-capture switches across recovery",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    # More than one route read chunk, with irrelevant global history.
    for i <- 1..2_000 do
      route(routes, "2026-11-05T10:00:00Z", "old-#{i}")
    end

    route(routes, "2026-11-06T09:59:59Z", "anchor")
    route(routes, "2026-11-06T10:00:10Z", "fiber-b")
    route(routes, "2026-11-06T10:00:20Z", "fiber-c")
    File.write!(c.path, "")
    # A partial route must not prevent reading utterances.
    File.write!(routes, "{", [:append])
    record(c.path, "2026-11-06T10:00:11Z", "initial words")
    start_monitor(c, kind: "voice", routes: routes)
    assert %{error: nil} = poll(c)
    config = Jason.decode!(File.read!(relay_path(c, "launch")))

    assert [%{"fiber_id" => "anchor"}, %{"fiber_id" => "fiber-b"}, %{"fiber_id" => "fiber-c"}] =
             config["routes"]

    stop_supervised!(TranscriptRelay)
    record(c.path, "2026-11-06T10:00:01Z", "late anchor, send")
    record(c.path, "2026-11-06T10:00:12Z", "late middle, send")
    start_supervised!({TranscriptRelay, c.opts})
    assert_receive {:delivery, %{fiber_id: "anchor", text: anchor}}
    assert anchor =~ "late anchor"
    assert_receive {:delivery, %{fiber_id: "fiber-b", text: initial}}
    assert initial =~ "initial words"
    sync_tasks(c)
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-b", text: middle}}
    assert middle =~ "late middle"
    refute middle =~ "late anchor"
  end

  test "idle polling does not rewrite unchanged durable relay state", c do
    File.write!(c.path, "pending words\n")
    start_monitor(c)
    poll(c)
    path = relay_path(c, "launch")
    %{inode: inode} = File.stat!(path)
    bytes = File.read!(path)
    for _ <- 1..3, do: assert(%{error: nil} = poll(c))
    assert %{inode: ^inode} = File.stat!(path)
    assert File.read!(path) == bytes
  end

  for {label, line} <- [
        {"JSON", "not-json"},
        {"timestamp", ~s({"t":"not-a-time","fiber_id":"fiber-a"})},
        {"shape", ~s({"t":"2026-11-06T10:00:00Z","fiber_id":23})}
      ] do
    test "malformed route #{label} degrades only that relay and exposes an error", c do
      routes = Path.join(c.root, "routes.jsonl")
      File.write!(routes, unquote(line) <> "\n")
      assert_isolated_failure(c, %{kind: "voice", routes_path: routes})
    end
  end

  for {label, line} <- [
        {"JSON", "not-json"},
        {"timestamp", ~s({"wall":"not-a-time","speaker":"me","text":"Claude"})},
        {"shape", ~s({"wall":"2026-11-06T10:00:00Z","speaker":{},"text":5})}
      ] do
    test "malformed voice transcript #{label} degrades only that relay", c do
      routes = Path.join(c.root, "routes.jsonl")
      route(routes, "2026-11-06T10:00:00Z", "fiber-a")
      File.write!(Path.rootname(c.path) <> ".jsonl", unquote(line) <> "\n")
      assert_isolated_failure(c, %{kind: "voice", routes_path: routes})
    end
  end

  for {label, bytes} <- [
        {"JSON", "{"},
        {"outbox", ~s({"launch":"broken","transcript":"ignored","outbox":[42]})},
        {"buffers", ~s({"launch":"broken","transcript":"ignored","buffers":{}})}
      ] do
    test "malformed durable #{label} is isolated during recovery and start returns an error", c do
      File.mkdir_p!(Path.join(c.root, "relays"))
      File.write!(relay_path(c, "broken"), unquote(bytes))
      File.write!(c.path, "")
      record(c.path, "2026-11-06T10:00:01Z", "healthy words, send")
      start_monitor(c)
      assert_receive {:delivery, %{text: text}}
      assert text =~ "healthy"
      assert %{error: error} = TranscriptRelay.status("broken", server: c.name)
      assert is_binary(error) and error != ""

      assert {:error, _} =
               TranscriptRelay.start(
                 %{launch: "broken", transcript: c.path, started_at: "2026-11-06T10:00:00Z"},
                 server: c.name
               )

      assert Process.alive?(Process.whereis(Module.concat(c.name, Supervisor)))
    end
  end

  test "start returns errors for unavailable coordinator and unwritable relay directory", c do
    assert {:error, _} = TranscriptRelay.start(%{}, server: c.name)
    directory = Path.join(c.root, "relays")
    File.write!(directory, "not a directory")
    start_supervised!({TranscriptRelay, c.opts})
    coordinator = Process.whereis(Module.concat(c.name, Coordinator))

    assert {:error, _} =
             TranscriptRelay.start(
               %{launch: "launch", transcript: c.path, started_at: "2026-11-06T10:00:00Z"},
               server: c.name
             )

    assert %{error: error} = TranscriptRelay.status("launch", server: c.name)
    assert is_binary(error)
    assert Process.alive?(coordinator)
    File.rm!(directory)
    File.write!(c.path, "")
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    record(c.path, "2026-11-06T10:00:01Z", "still healthy, send")

    assert :ok =
             TranscriptRelay.start(
               %{
                 launch: "healthy",
                 transcript: c.path,
                 routes_path: routes,
                 started_at: "2026-11-06T10:00:00Z"
               },
               server: c.name
             )

    assert_receive {:delivery, %{text: text}}
    assert text =~ "still healthy"
  end

  test "a failed state write retains the durable offset and outbox without sending new words",
       c do
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "buffered words")
    start_monitor(c)
    poll(c)
    path = relay_path(c, "launch")
    bytes = File.read!(path)
    File.rename!(path, path <> ".saved")
    File.mkdir!(path)
    record(c.path, "2026-11-06T10:00:02Z", "more words are added to reach the word limit here")
    assert %{error: error} = poll(c)
    assert is_binary(error) and error != ""
    refute_receive {:delivery, _}, 20
    assert File.read!(path <> ".saved") == bytes
    assert Process.alive?(Process.whereis(Module.concat(c.name, Supervisor)))
    # Repair and restart recovers the unacknowledged suffix from the durable offset.
    stop_supervised!(TranscriptRelay)
    File.rmdir!(path)
    File.rename!(path <> ".saved", path)
    start_supervised!({TranscriptRelay, c.opts})
    assert_receive {:delivery, %{text: text}}
    assert text =~ "buffered words more words are added"
  end

  test "a failed acknowledgement write repeats the same inbox handoff after restart", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "durable words, send")
    File.mkdir!(Shuttle.Voice.last_path())
    start_monitor(c, kind: "voice", routes: routes)
    assert_receive {:delivery, first}
    sync_tasks(c)
    assert %{error: error} = TranscriptRelay.status("launch", server: c.name)
    assert is_binary(error) and error != ""
    assert [%{"message_id" => id}] = Jason.decode!(File.read!(relay_path(c, "launch")))["outbox"]
    assert id == first.message_id
    assert Process.alive?(Process.whereis(Module.concat(c.name, Supervisor)))
    stop_supervised!(TranscriptRelay)
    File.rmdir!(Shuttle.Voice.last_path())
    start_supervised!({TranscriptRelay, c.opts})

    assert_receive {:delivery, recovered}
    assert recovered.message_id == first.message_id
    assert recovered.text == first.text
  end

  test "a delivery task exiting after its side effect leaves voice unconfirmed and is not replayed",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "once, send")
    parent = self()

    deliver = fn message ->
      send(parent, {:delivered_side_effect, message})
      exit(:lost_receipt)
    end

    start_monitor(c, kind: "voice", routes: routes, deliver: deliver)
    assert_receive {:delivered_side_effect, %{fiber_id: "fiber-a"}}
    sync_tasks(c)

    assert %{last: %{"status" => "unconfirmed"}} =
             TranscriptRelay.status("launch", server: c.name)

    stop_supervised!(TranscriptRelay)
    start_supervised!({TranscriptRelay, Keyword.put(c.opts, :deliver, deliver)})
    refute_receive {:delivered_side_effect, _}, 100
  end

  test "an in-flight voice batch is not replayed after relay restart", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "once, send")
    parent = self()

    recorded = start_supervised!({Agent, fn -> MapSet.new() end})

    deliver = fn message ->
      duplicate =
        Agent.get_and_update(recorded, fn ids ->
          {MapSet.member?(ids, message.message_id), MapSet.put(ids, message.message_id)}
        end)

      if duplicate do
        {200, %{delivered: nil, duplicate: true}}
      else
        send(parent, {:delivery, message})

        receive do
          :finish -> {200, %{delivered: true}}
        end
      end
    end

    start_monitor(c, kind: "voice", routes: routes, deliver: deliver)
    assert_receive {:delivery, %{fiber_id: "fiber-a"}}
    stop_supervised!(TranscriptRelay)
    start_supervised!({TranscriptRelay, Keyword.put(c.opts, :deliver, deliver)})
    :sys.get_state(Module.concat(c.name, Coordinator))
    poll(c)
    sync_tasks(c)

    assert %{last: %{"status" => "unconfirmed"}} =
             TranscriptRelay.status("launch", server: c.name)

    refute_receive {:delivery, _}, 100
  end

  test "a non-encodable start row returns an error without stopping existing relays", c do
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "waiting words")
    start_monitor(c)
    poll(c)
    pid = worker(c)

    assert {:error, _} =
             TranscriptRelay.start(
               %{
                 launch: "broken",
                 transcript: c.path,
                 routes_path: {:bad},
                 started_at: "2026-11-06T10:00:00Z"
               },
               server: c.name
             )

    assert Process.alive?(pid)

    assert %{pending: %{text: "me waiting words"}, error: nil} =
             TranscriptRelay.status("launch", server: c.name)
  end

  test "voice start requires actual capture time instead of guessing from relay registration",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    start_supervised!({TranscriptRelay, c.opts})
    row = %{launch: "launch", transcript: c.path, kind: "voice", routes_path: routes}

    for at <- [nil, "not-a-time"] do
      assert {:error, :capture_start_required} =
               TranscriptRelay.start(Map.put(row, :started_at, at), server: c.name)
    end

    refute File.exists?(relay_path(c, "launch"))

    assert :ok =
             TranscriptRelay.start(Map.put(row, :started_at, "2026-11-06T10:00:00Z"),
               server: c.name
             )

    assert %{error: nil} = poll(c)
  end

  for failure <- [:startup, :poll] do
    test "a recovered relay quarantined during #{failure} releases its nil-owned lane reservations",
         c do
      File.mkdir_p!(Path.join(c.root, "relays"))
      File.write!(c.path, "")
      routes = Path.join(c.root, "routes.jsonl")
      File.write!(routes, "not-json\n")

      for {launch, at} <- [{"old", "2026-11-06T10:00:00Z"}, {"new", "2026-11-06T10:01:00Z"}] do
        config = %{
          "launch" => launch,
          "created_at" => at,
          "transcript" => c.path,
          "routes_path" => routes,
          "ended" => launch == "new",
          "outbox" => [
            %{
              "fiber_id" => "fiber-a",
              "origin" => "owner",
              "text" => launch,
              "message_id" => launch
            }
          ]
        }

        path =
          if launch == "old" and unquote(failure) == :startup,
            do: Path.join([c.root, "relays", "old.json"]),
            else: relay_path(c, launch)

        File.write!(path, Jason.encode!(config))
      end

      if unquote(failure) == :startup, do: File.mkdir!(relay_path(c, "old"))
      start_supervised!({TranscriptRelay, c.opts})
      # The old relay never attaches its reserved outbox to a delivery request.
      # Its quarantine must not permanently hold the newer same-target batch.
      assert_receive {:delivery, %{text: "new", fiber_id: "fiber-a"}}
      refute_receive {:delivery, %{text: "old"}}, 20
      assert %{error: error} = TranscriptRelay.status("old", server: c.name)
      assert is_binary(error) and error != ""

      old_path =
        if unquote(failure) == :startup,
          do: Path.join([c.root, "relays", "old.json"]),
          else: relay_path(c, "old")

      assert [%{"message_id" => "old"}] = Jason.decode!(File.read!(old_path))["outbox"]
    end
  end

  defp assert_isolated_failure(c, fields, bytes \\ "") do
    File.write!(c.path, bytes)
    start_supervised!({TranscriptRelay, c.opts})
    supervisor = Process.whereis(Module.concat(c.name, Supervisor))
    coordinator = Process.whereis(Module.concat(c.name, Coordinator))

    assert :ok =
             TranscriptRelay.start(
               Map.merge(
                 %{launch: "launch", transcript: c.path, started_at: "2026-11-06T10:00:00Z"},
                 fields
               ),
               server: c.name
             )

    pid = worker(c)
    assert %{error: error} = GenServer.call(pid, :status)
    assert is_binary(error) and error != ""

    for _ <- 1..5 do
      send(pid, :poll)
      assert %{error: ^error} = GenServer.call(pid, :status)
    end

    assert Process.whereis(Module.concat(c.name, Supervisor)) == supervisor
    assert Process.whereis(Module.concat(c.name, Coordinator)) == coordinator
    assert Process.alive?(pid)
    healthy = Path.join(c.root, "healthy.txt")
    File.write!(healthy, "")
    routes = Path.join(c.root, "healthy-routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "other")
    record(healthy, "2026-11-06T10:00:01Z", "healthy relay, send")

    assert :ok =
             TranscriptRelay.start(
               %{
                 launch: "healthy",
                 transcript: healthy,
                 routes_path: routes,
                 started_at: "2026-11-06T10:00:00Z"
               },
               server: c.name
             )

    assert_receive {:delivery, %{fiber_id: "other", text: text}}
    assert text =~ "healthy relay"
  end

  test "cold voice drops on word, quiet, switch and end triggers", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")

    record(
      c.path,
      "2026-11-06T10:00:01Z",
      "one two three four five six seven eight nine ten eleven"
    )

    start_monitor(c, kind: "voice", routes: routes, cold: fn _ -> true end)
    assert %{pending: nil, error: nil} = poll(c)
    record(c.path, "2026-11-06T10:00:02Z", "quiet words")
    assert %{pending: %{fiber_id: "fiber-a"}} = poll(c)
    Agent.update(c.now, fn _ -> 90_000 end)
    assert %{pending: nil} = poll(c)
    record(c.path, "2026-11-06T10:00:03Z", "switched away")
    route(routes, "2026-11-06T10:00:10Z", "fiber-b")
    record(c.path, "2026-11-06T10:00:11Z", "another card")
    assert %{pending: %{fiber_id: "fiber-b"}} = poll(c)
    Agent.update(c.observation, fn _ -> {:ok, %{capture: nil}} end)
    monitor = Process.monitor(worker(c))
    send(worker(c), :poll)
    assert_receive {:DOWN, ^monitor, :process, _, :normal}
    refute_receive {:delivery, _}, 20
  end

  test "a cold target drops a name after quiet but delivers a closing send", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    start_monitor(c, kind: "voice", routes: routes, cold: fn _ -> true end)

    record(c.path, "2026-11-06T10:00:01Z", "Claude check the plot")
    assert %{pending: %{text: "me Claude check the plot"}} = poll(c)
    refute_receive {:delivery, _}, 20
    Agent.update(c.now, fn _ -> 5_000 end)
    assert %{pending: nil} = poll(c)
    refute_receive {:delivery, _}, 20

    record(c.path, "2026-11-06T10:00:02Z", "check the plot, send")
    poll(c)

    assert_receive {:delivery, %{fiber_id: "fiber-a", text: text}}
    assert text == "me: check the plot\n"

    sync_tasks(c)
    refute_receive {:delivery, _}, 20
  end

  test "the day transcript marks the words a cold target dropped as held, and only those", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    start_monitor(c, kind: "voice", routes: routes, cold: fn _ -> true end)

    record(c.path, "2026-11-06T10:00:01Z", "Claude check the plot")
    poll(c)
    Agent.update(c.now, fn _ -> 5_000 end)
    assert %{pending: nil} = poll(c)
    record(c.path, "2026-11-06T10:00:02Z", "check the plot, send")
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a"}}
    sync_tasks(c)
    # A replayed poll writes no second mark.
    poll(c)

    assert {:ok, %{rows: [held, sent]}} =
             Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})

    assert %{"text" => "Claude check the plot", "fiber_id" => "fiber-a", "held" => true} = held
    assert %{"text" => "check the plot, send", "fiber_id" => "fiber-a"} = sent
    refute Map.has_key?(sent, "held")

    lines = File.read!(Path.join([c.root, "transcripts", "2026-11-06.jsonl"]))
    assert length(String.split(lines, "\n", trim: true)) == 3
  end

  test "asking did you send never summons a cold target", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    start_monitor(c, routes: routes, cold: fn _ -> true end)
    record(c.path, "2026-11-06T10:00:01Z", "did you send?")
    assert %{pending: %{text: "me did you send?"}} = poll(c)
    refute_receive {:delivery, _}, 50
    Agent.update(c.now, fn _ -> 6_000 end)
    assert %{pending: nil} = poll(c)
    refute_receive {:delivery, _}, 50
  end

  for punctuation <- [".", "!", "?", ";", ":"] do
    test "send after #{punctuation} is an explicit closing clause", c do
      routes = Path.join(c.root, "routes.jsonl")
      route(routes, "2026-11-06T10:00:00Z", "fiber-a")
      start_monitor(c, routes: routes, cold: fn _ -> true end)
      record(c.path, "2026-11-06T10:00:01Z", "do the work" <> unquote(punctuation) <> " Send.")
      poll(c)
      assert_receive {:delivery, %{text: text}}
      assert String.starts_with?(text, "me: do the work\n")
    end
  end

  test "the closing phrase summons a cold target at once", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    start_monitor(c, kind: "voice", routes: routes, cold: fn _ -> true end)
    record(c.path, "2026-11-06T10:00:01Z", "open the notebook, send.")
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: text}}
    assert text == "me: open the notebook\n"
  end

  test "a closing clause heard as sent closes too, and a sentence ending in sent does not", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    start_monitor(c, kind: "voice", routes: routes, cold: fn _ -> true end)
    record(c.path, "2026-11-06T10:00:01Z", "that is the mail I sent.")
    poll(c)
    refute_receive {:delivery, _}, 50
    record(c.path, "2026-11-06T10:00:02Z", "open the notebook. Sent.")
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: text}}
    assert text =~ "open the notebook"
    refute text =~ ~r/sent\.?\s*$/i
  end

  test "the closing send leaves the message, and a send inside it stays", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    start_monitor(c, kind: "voice", routes: routes)
    record(c.path, "2026-11-06T10:00:01Z", "send Ana the plot")
    record(c.path, "2026-11-06T10:00:02Z", "Send.")
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: text}}
    assert text == "me: send Ana the plot\n"
  end

  test "a batch that was only the closing send delivers nothing", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    start_monitor(c, kind: "voice", routes: routes)
    record(c.path, "2026-11-06T10:00:01Z", "Send.")
    poll(c)
    refute_receive {:delivery, _}, 300
    record(c.path, "2026-11-06T10:00:02Z", "then this, send")
    poll(c)
    assert_receive {:delivery, %{fiber_id: "fiber-a", text: text}}
    assert text == "me: then this\n"
  end

  test "a worker warming by another path resumes ordinary quiet triggers with its buffered speech",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "early words")
    cold = start_supervised!(Supervisor.child_spec({Agent, fn -> true end}, id: :cold))
    start_monitor(c, kind: "voice", routes: routes, cold: fn _ -> Agent.get(cold, & &1) end)
    poll(c)
    Agent.update(cold, fn _ -> false end)
    record(c.path, "2026-11-06T10:00:02Z", "warm words")
    poll(c)
    refute_receive {:delivery, _}, 20
    Agent.update(c.now, fn _ -> 5_000 end)
    poll(c)
    assert_receive {:delivery, %{text: text}}
    assert text == "me: early words warm words\n"
  end

  test "voice speaker comments never strand a buffer before finalized speech", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "# S2 = colleague\n")
    File.write!(Path.rootname(c.path) <> ".jsonl", "")
    start_monitor(c, kind: "voice", routes: routes, cold: fn _ -> true end)
    assert %{error: nil} = poll(c)
    assert %{error: nil} = poll(c)
    record(c.path, "2026-11-06T10:00:01Z", "final words")
    assert %{error: nil, pending: %{fiber_id: "fiber-a", text: "me final words"}} = poll(c)
    refute_receive {:delivery, _}, 20
  end

  test "discard drops voice words not yet sent, and the utterance in progress, but not the outbox",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    record(c.path, "2026-11-06T10:00:01Z", "already sending, send")
    record(c.path, "2026-11-06T10:00:02Z", "a private thought")
    parent = self()

    deliver = fn message ->
      send(parent, {:attempt, self(), message})

      receive do
        :accept -> {200, %{delivered: true}}
      end
    end

    start_monitor(c, kind: "voice", routes: routes, deliver: deliver)
    assert_receive {:attempt, first, %{text: text}}
    assert text == "me: already sending\n"

    assert %{pending: %{text: "me a private thought"}, pending_words: 3} = poll(c)

    assert {:ok, 3} = TranscriptRelay.discard("launch", server: c.name)
    assert %{pending: nil, pending_words: 0} = TranscriptRelay.status("launch", server: c.name)

    assert [%{"text" => text}] = :sys.get_state(worker(c)).config["outbox"]
    assert text == "me: already sending\n"

    assert File.read!(Path.rootname(c.path) <> ".jsonl") =~ "a private thought"

    # Begun before the discard, finished after: dropped. Begun after: a fresh buffer.
    now = DateTime.utc_now()
    record(c.path, now |> DateTime.add(-1) |> DateTime.to_iso8601(), "the rest of it")
    record(c.path, now |> DateTime.add(1) |> DateTime.to_iso8601(), "something new")
    assert %{pending: %{text: "me something new"}, pending_words: 2} = poll(c)

    send(first, :accept)
    sync_tasks(c)
    assert {:ok, 0} = TranscriptRelay.discard("other", server: c.name)
  end

  defp relay_path(c, launch) do
    digest = :crypto.hash(:sha256, launch) |> Base.encode16(case: :lower)
    Path.join([c.root, "relays", digest <> ".json"])
  end

  test "status counts down the quiet gap, and holds it while speech runs", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    start_monitor(c, kind: "voice", routes: routes)
    assert %{pending_words: 0, sends_in_ms: nil} = poll(c)

    record(c.path, DateTime.utc_now() |> DateTime.to_iso8601(), "a first thought")
    assert %{pending_words: 3, sends_in_ms: wait} = poll(c)
    assert wait in 1..4_000

    File.write!(Path.rootname(c.path) <> ".partial", "and a second")

    assert %{pending_words: 3, sends_in_ms: nil} =
             TranscriptRelay.status("launch", server: c.name)
  end

  test "words recovered from a mute are never delivered; they reach the board as one document by card",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    route(routes, "2026-11-06T10:00:10Z", "fiber-b")
    File.write!(c.path, "")
    {send_file, sent} = sender([:ok])
    start_monitor(c, routes: routes, send_file: send_file)
    recovered(c.path, "2026-11-06T10:00:05Z", "the first muted thought, send")
    recovered(c.path, "2026-11-06T10:00:12Z", "a thought about the second card")
    recovered(c.path, "2026-11-06T10:00:30Z", "and the last one")
    record(c.path, "2026-11-06T10:00:40Z", "live words. Send.")
    poll(c)
    assert %{sending: nil, config: %{"recovered_sends" => []}} = :sys.get_state(worker(c))

    jsonl(c.path, %{
      "wall" => "2026-11-06T10:01:00Z",
      "recovery" => %{"utterances" => 3, "seconds" => 200.0}
    })

    poll(c)
    sync_tasks(c)
    sync_sending(c)

    assert_received {:delivery, %{text: text}}
    assert text =~ "live words"
    refute_received {:delivery, _}
    assert [{path, "fiber-b", "voice-recovered-launch", caption}] = sent.()
    assert caption == "Said while muted, 10:00–10:00 (3 min held): nothing was delivered"

    assert File.read!(path) == """
           # Said while muted

           Recovered at 10:01 from 3 min of speech held while the mic was muted, said 6 Nov 10:00–10:00. None of it was delivered; forward what you want.

           ## fiber-a

           **10:00:05** the first muted thought, send

           ## fiber-b

           **10:00:12** a thought about the second card

           **10:00:30** and the last one
           """

    assert {:ok, %{rows: [%{"text" => "live words. Send."}]}} =
             Shuttle.Voice.Transcript.read(%{"date" => "2026-11-06"})

    # A batch without words sends nothing.
    jsonl(c.path, %{
      "wall" => "2026-11-06T10:02:00Z",
      "recovery" => %{"utterances" => 0, "seconds" => 4.0}
    })

    poll(c)
    assert %{sending: nil, config: %{"recovered_sends" => []}} = :sys.get_state(worker(c))
    assert length(sent.()) == 1
    assert File.ls!(Path.dirname(path)) == [Path.basename(path)]
  end

  test "a recovered document whose send fails is sent again, after a restart too", c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    {send_file, sent} = sender([{:error, "events.jsonl is locked"}, :ok])
    start_monitor(c, routes: routes, send_file: send_file)
    recovered(c.path, "2026-11-06T10:00:05Z", "a muted thought")

    jsonl(c.path, %{
      "wall" => "2026-11-06T10:01:00Z",
      "recovery" => %{"utterances" => 1, "seconds" => 4.0, "left" => 60.0}
    })

    poll(c)
    sync_sending(c)
    assert [{path, "fiber-a", _, _}] = sent.()

    assert File.read!(path) =~
             "The recovery stopped with 60 s still held; Recover again for the rest."

    assert %{"recovered_sends" => [%{"path" => ^path}]} =
             Jason.decode!(File.read!(relay_path(c, "launch")))

    stop_supervised!(TranscriptRelay)
    start_supervised!({TranscriptRelay, Keyword.put(c.opts, :send_file, send_file)})
    # The coordinator answers once it has restarted the relay's workers.
    TranscriptRelay.status("launch", server: c.name)
    poll(c)
    sync_sending(c)
    assert [_, {^path, "fiber-a", _, _}] = sent.()
    assert %{"recovered_sends" => []} = Jason.decode!(File.read!(relay_path(c, "launch")))
  end

  test "words recovered before the recording stopped still reach the board, without a closing row",
       c do
    routes = Path.join(c.root, "routes.jsonl")
    route(routes, "2026-11-06T10:00:00Z", "fiber-a")
    File.write!(c.path, "")
    {send_file, sent} = sender([:ok])
    start_monitor(c, routes: routes, send_file: send_file)
    recovered(c.path, "2026-11-06T10:00:05+01:00", "a first batch's words")
    poll(c)
    Agent.update(c.observation, fn _ -> {:ok, %{capture: nil}} end)
    poll(c)
    sync_sending(c)
    assert [{path, "fiber-a", _, caption}] = sent.()
    assert caption =~ "the recording stopped"

    assert File.read!(path) =~
             "Recovered from speech held while the mic was muted, said 6 Nov 10:00–10:00, before the recording stopped. None of it was delivered"

    assert File.read!(path) =~ "**10:00:05** a first batch's words"
  end

  # A send_file that answers each call with the next of `answers`, and the calls it took.
  defp sender(answers) do
    {:ok, calls} = Agent.start_link(fn -> {answers, []} end)

    send_file = fn path, card, session, caption ->
      Agent.get_and_update(calls, fn {[answer | rest], made} ->
        {answer, {rest, made ++ [{path, card["fiber_id"], session, caption}]}}
      end)
    end

    {send_file, fn -> Agent.get(calls, &elem(&1, 1)) end}
  end

  # Wait for the worker's recovered-document send, and for the worker to take its answer.
  defp sync_sending(c) do
    pid = worker(c)
    state = :sys.get_state(pid)

    with {ref, _} <- state.sending do
      task = state.task_handles[ref]
      monitor = Process.monitor(task.pid)

      receive do
        {:DOWN, ^monitor, :process, _, _} -> GenServer.call(pid, :status)
      after
        5_000 -> flunk("the recovered-document send did not finish")
      end
    end
  end

  test "a recovered document is filed under a card this host owns, and unaddressed for another host's",
       c do
    path = Path.join(c.root, "said-while-muted.md")
    File.write!(path, "# Said while muted\n")
    uid = "01KTCA2CG0FB27BDJX3K8G21FP"
    own = Shuttle.Poller.own_host_id()

    assert :ok =
             Shuttle.Voice.Recovered.send_file(
               path,
               %{"fiber_id" => uid, "origin" => own},
               "voice-recovered-a",
               "mine"
             )

    theirs = Path.join(c.root, "said-while-muted-elsewhere.md")
    File.write!(theirs, "# Said while muted\n")

    assert :ok =
             Shuttle.Voice.Recovered.send_file(
               theirs,
               %{"fiber_id" => uid, "origin" => "elsewhere"},
               "voice-recovered-b",
               "theirs"
             )

    # A send the event stream already records is not made again, however its path is spelled,
    # with no event stream running yet.
    assert :ok =
             Shuttle.Voice.Recovered.send_file(
               Path.join([c.root, "elsewhere", "..", Path.basename(path)]),
               %{"fiber_id" => uid, "origin" => own},
               "voice-recovered-a",
               "again"
             )

    sends =
      Path.join(c.root, "events.jsonl")
      |> File.stream!()
      |> Enum.map(&Jason.decode!/1)
      |> Enum.filter(&(&1["type"] == "file_sent"))
      |> Map.new(&{&1["caption"], &1})

    assert Map.keys(sends) |> Enum.sort() == ["mine", "theirs"]

    # The uid the board files a send under: its terminal's ULID, else its session.
    filed = fn send -> Shuttle.ULID.from_tmux(send["tmuxSession"]) || send["sessionId"] end
    assert filed.(sends["mine"]) == uid
    assert filed.(sends["theirs"]) == "voice-recovered-b"
    assert sends["mine"]["files"] == [path]
  end

  test "a recovered document groups by card and host, in spoken order across offsets" do
    routes = [
      %{"t" => "2026-11-06T10:00:00Z", "fiber_id" => "f", "origin" => "here", "name" => "Here"},
      %{"t" => "2026-11-06T10:00:10Z", "fiber_id" => "f", "origin" => "there", "name" => "There"},
      %{"t" => "2026-11-06T10:00:20Z", "fiber_id" => "f", "origin" => "here", "name" => "Here"}
    ]

    rows = [
      %{"t" => "2026-11-06T11:00:05+01:00", "speaker" => "mic", "text" => "first here"},
      %{"t" => "2026-11-06T10:00:12+00:00", "speaker" => "mic", "text" => "there"},
      %{"t" => "2026-11-06T11:00:25+01:00", "speaker" => "mic", "text" => "here again"}
    ]

    {_name, markdown} =
      Shuttle.Voice.Recovered.document(
        "launch",
        rows,
        routes,
        %{"seconds" => 30.0},
        "2026-11-06T11:01:00+01:00"
      )

    assert [_, here, there] = String.split(markdown, "## ")
    assert here =~ "first here" and here =~ "here again" and not (here =~ "there")
    assert there =~ "There" and there =~ "**10:00:12** there"
  end

  defp recovered(path, at, text),
    do: jsonl(path, %{"wall" => at, "recovered" => %{"speaker" => "S1", "text" => text}})

  defp jsonl(path, row),
    do: File.write!(Path.rootname(path) <> ".jsonl", Jason.encode!(row) <> "\n", [:append])

  defp start_monitor(c, extra \\ []) do
    if is_nil(extra[:routes]) do
      route(Path.join(c.root, "routes.jsonl"), "2026-11-06T10:00:00Z", "fiber-a")
    end

    opts =
      Keyword.merge(c.opts, Keyword.take(extra, [:deliver, :cold, :closed, :played, :send_file]))

    start_supervised!({TranscriptRelay, opts})

    row = %{
      launch: "launch",
      transcript: c.path,
      title: "Weekly sync",
      kind: "voice",
      routes_path: extra[:routes] || Path.join(c.root, "routes.jsonl"),
      started_at: Keyword.get(extra, :started_at, "2026-11-06T10:00:00Z")
    }

    assert :ok =
             TranscriptRelay.start(row,
               server: c.name
             )
  end

  defp worker(c) do
    [{_, pid, _, _}] = DynamicSupervisor.which_children(Module.concat(c.name, DynamicSupervisor))
    pid
  end

  defp poll(c) do
    pid = worker(c)
    send(pid, :poll)
    GenServer.call(pid, :status)
  end

  defp sync_target(c, fiber_id) do
    pid = worker(c)
    state = :sys.get_state(pid)

    for {ref, id} <- state.tasks,
        Enum.any?(
          state.config["outbox"],
          &(&1["message_id"] == id and &1["fiber_id"] == fiber_id)
        ) do
      task = state.task_handles[ref]
      monitor = Process.monitor(task.pid)
      assert_receive {:DOWN, ^monitor, :process, _, _}
    end

    GenServer.call(pid, :status)
  end

  defp sync_tasks(c) do
    pid = worker(c)
    state = :sys.get_state(pid)

    for {ref, _} <- state.tasks do
      # Task result is sent before :DOWN; observing the task exit and then the
      # worker mailbox gives the worker a deterministic completion barrier.
      case Process.info(pid, :monitors) do
        {:monitors, monitors} ->
          for {:process, task} <- monitors, is_pid(task) do
            task_ref = Process.monitor(task)

            receive do
              {:DOWN, ^task_ref, :process, ^task, _} -> :ok
            after
              30_000 -> flunk("delivery did not finish #{inspect(ref)}")
            end
          end

        nil ->
          :ok
      end
    end

    GenServer.call(pid, :status)
  end

  defp route(path, at, fiber, pinned \\ false),
    do:
      File.write!(
        path,
        Jason.encode!(%{"t" => at, "fiber_id" => fiber, "origin" => "owner", "pinned" => pinned}) <>
          "\n",
        [:append]
      )

  defp record(path, at, text),
    do:
      File.write!(
        Path.rootname(path) <> ".jsonl",
        Jason.encode!(%{"wall" => at, "speaker" => "me", "text" => text}) <> "\n",
        [:append]
      )
end
