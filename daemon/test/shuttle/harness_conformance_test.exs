defmodule Shuttle.HarnessConformanceTest do
  @moduledoc """
  Every harness module against the shared conformance fixtures
  (`test/fixtures/harnesses/`): the Go registry's table of facts, and per
  harness a fixed agent record with its expected command lines and a recorded
  transcript. The Go suite reads the same table and transcripts
  (`internal/harness`, `internal/transcriptindex`).
  """
  use ExUnit.Case, async: true

  alias Shuttle.{Agents, Harness, TranscriptUsage}

  @fixtures Path.expand("../fixtures/harnesses", __DIR__)
  @facts @fixtures |> Path.join("facts.json") |> File.read!() |> Jason.decode!()
  @names Path.expand("../fixtures/harness_names.json", __DIR__)
         |> File.read!()
         |> Jason.decode!()
         |> Map.fetch!("names")

  defp fixture(harness, file), do: Path.join([@fixtures, harness, file])

  test "each harness in the Go table has one module, which answers as the table does" do
    assert length(Harness.modules()) == length(@facts)

    for facts <- @facts do
      module = Harness.module(facts["name"])
      assert module, "no Shuttle.Harness module for #{facts["name"]}"
      assert Harness.module(facts["ledger"]) == module
      assert module.name() == facts["name"]
      assert module.ledger_name() == facts["ledger"]
      assert module.binary() == facts["binary"]
      assert module.identity() == facts["identity"]
      assert module.idle_signal?() == facts["idle_signal"]
      assert module.interrupts?() == facts["interrupts"]
      assert module.takes_paste?() == facts["delivery"] in ["paste", "inject"]
    end
  end

  test "names normalize to the shared address vocabulary" do
    for {spelling, canonical} <- @names do
      assert Harness.normalize(spelling) == canonical
      assert Harness.supported?(spelling)
    end

    assert Harness.ledger_name("claude") == "claude-code"
    assert Harness.ledger_name("claude-code") == "claude-code"
    assert Harness.ledger_name("unknown") == nil
    assert Harness.ledger_name(nil) == nil
    refute Harness.supported?("unknown")
  end

  test "each harness renders the fixture record's launch and resume command lines" do
    for %{"name" => name} <- @facts do
      cases = name |> fixture("commands.json") |> File.read!() |> Jason.decode!()
      agent = Agents.from_resolved(cases["agent"])

      opts = [
        session_id: cases["session"],
        work_dir: cases["work_dir"],
        felt_stores: cases["felt_stores"] || []
      ]

      expect = cases["expect"]

      assert Agents.build_command(agent, cases["prompt"], opts) == expect["launch"], name

      assert Agents.build_command(%{agent | headless: true}, cases["prompt"], opts) ==
               expect["launch_headless"],
             name

      assert Agents.build_resume_command(agent, cases["session"], cases["prompt"], opts) ==
               expect["resume"],
             name

      assert Agents.build_resume_command(agent, cases["session"], "  ", opts) ==
               expect["resume_quiet"],
             name
    end
  end

  test "each harness's readers take every record of its recorded transcript" do
    for %{"name" => name, "interrupts" => interrupts?} <- @facts do
      module = Harness.module(name)

      records =
        name
        |> fixture("transcript.jsonl")
        |> File.stream!()
        |> Enum.map(&Jason.decode!/1)

      for record <- records do
        assert is_list(module.usage_entries(record))
        turn = module.turn_record(record)
        assert turn in [nil, :other] or match?({:interrupted, _, _}, turn)
        if not interrupts?, do: assert(turn == nil)
      end
    end
  end

  @tag :tmp_dir
  test "an Antigravity worker's conversation is the one its prompt began since the dispatch", %{
    tmp_dir: tmp
  } do
    id = "e63c2d73-3d33-457e-9457-0ab8670fac39"
    work = Path.join(tmp, "work")
    File.mkdir_p!(work)
    brain = Path.join(tmp, "brain")
    logs = Path.join([brain, id, ".system_generated", "logs"])
    File.mkdir_p!(logs)
    File.cp!(fixture("antigravity", "transcript.jsonl"), Path.join(logs, "transcript_full.jsonl"))
    events = Path.join(tmp, "events.jsonl")
    Shuttle.Test.Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", brain)
    Shuttle.Test.Env.put_env("SHUTTLE_EVENTS_FILE", events)
    dispatched = ~U[2026-11-20 00:02:49Z]
    at = DateTime.to_unix(dispatched, :millisecond)

    start = fn id, cwd, at ->
      Jason.encode!(%{
        "type" => "session_start",
        "harness" => "antigravity",
        "sessionId" => id,
        "cwd" => cwd,
        "timestamp" => at
      }) <> "\n"
    end

    File.write!(events, start.(id, work, at + 1_000))

    agy = Shuttle.Harness.Antigravity
    assert {:ok, ^id} = agy.find_session(work, dispatched, fiber_id: "demo/fixture")
    assert :error = agy.find_session(work, dispatched, fiber_id: "demo/other")
    assert :error = agy.find_session(work, DateTime.add(dispatched, 60), fiber_id: "demo/fixture")
    assert agy.transcript_cwd(Path.join(logs, "transcript_full.jsonl")) == work
    assert Shuttle.Transcript.path(id) == Path.join(logs, "transcript_full.jsonl")
  end

  # Capture once matched `Fiber: a/b` as a substring, so a worker on fiber
  # `a/b` bound the conversation of a concurrently started `a/b-review` in the
  # same checkout (pi and Codex, and Antigravity after them). Real fiber ids
  # also carry `.` and non-ASCII letters (`.../comparison.partial`). Each
  # extending conversation starts later, so both scans meet it first.
  @tag :tmp_dir
  test "a fiber's capture never binds the conversation of a fiber whose id extends it", %{
    tmp_dir: tmp
  } do
    work = Path.join(tmp, "work")
    File.mkdir_p!(work)
    dispatched = DateTime.utc_now()

    fibers = [
      {"11111111-1111-4111-8111-111111111111", "a/b"},
      {"22222222-2222-4222-8222-222222222222", "a/b-review"},
      {"33333333-3333-4333-8333-333333333333", "a/b.c"},
      {"44444444-4444-4444-8444-444444444444", "a/bé"}
    ]

    prompt = fn fiber -> "You are a Shuttle worker.\nFiber: #{fiber}\nGo." end

    Shuttle.Test.Env.put_env("SHUTTLE_PI_SESSIONS_DIR", Path.join(tmp, "pi"))
    sessions = Shuttle.HarnessPaths.pi_sessions_dir(work)
    File.mkdir_p!(sessions)

    for {{id, fiber}, n} <- Enum.with_index(fibers, 1) do
      header = %{
        "type" => "session",
        "id" => id,
        "cwd" => work,
        "timestamp" => DateTime.to_iso8601(dispatched)
      }

      message = %{"type" => "message", "content" => prompt.(fiber)}

      File.write!(
        Path.join(sessions, "#{n}.jsonl"),
        Jason.encode!(header) <> "\n" <> Jason.encode!(message) <> "\n"
      )
    end

    for {id, fiber} <- fibers do
      assert {:ok, ^id} = Harness.Pi.find_session(work, dispatched, fiber_id: fiber)
    end

    brain = Path.join(tmp, "brain")
    Shuttle.Test.Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", brain)

    for {{id, fiber}, n} <- Enum.with_index(fibers, 1) do
      logs = Path.join([brain, id, ".system_generated", "logs"])
      File.mkdir_p!(logs)

      step = %{
        "source" => "USER_EXPLICIT",
        "type" => "USER_INPUT",
        "created_at" => DateTime.to_iso8601(DateTime.add(dispatched, 100 * n, :millisecond)),
        "content" => prompt.(fiber)
      }

      File.write!(Path.join(logs, "transcript_full.jsonl"), Jason.encode!(step) <> "\n")
    end

    for {id, fiber} <- fibers do
      assert {:ok, ^id} = Harness.Antigravity.find_session(work, dispatched, fiber_id: fiber)
    end
  end

  @tag :tmp_dir
  test "find_session ignores later transcript mentions and already-owned sessions", %{
    tmp_dir: tmp
  } do
    work = Path.join(tmp, "work")
    File.mkdir_p!(work)
    dispatched = DateTime.utc_now()

    orchestrator_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    child_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    parent_fiber = "unions/bmodes"
    child_fiber = "unions/bmodes/psf-floor-real-sky-lever"

    # Antigravity: orchestrator mentions child fiber only on line 2 (later turn).
    brain = Path.join(tmp, "brain")
    Shuttle.Test.Env.put_env("SHUTTLE_ANTIGRAVITY_BRAIN_DIR", brain)

    agy_step = fn text ->
      Jason.encode!(%{
        "type" => "USER_INPUT",
        "created_at" => DateTime.to_iso8601(dispatched),
        "content" => text
      })
    end

    orch_logs = Path.join([brain, orchestrator_id, ".system_generated", "logs"])
    File.mkdir_p!(orch_logs)

    File.write!(
      Path.join(orch_logs, "transcript_full.jsonl"),
      agy_step.("Fiber: #{parent_fiber}\n") <>
        "\n" <>
        Jason.encode!(%{"type" => "TOOL_OUTPUT", "content" => "Fiber: #{child_fiber}\n"}) <> "\n"
    )

    # Child must not bind the orchestrator's session just because line 2 mentions it.
    assert :error =
             Harness.Antigravity.find_session(work, dispatched, fiber_id: child_fiber)

    # Once the child's own session starts, it binds cleanly unless excluded.
    child_logs = Path.join([brain, child_id, ".system_generated", "logs"])
    File.mkdir_p!(child_logs)

    File.write!(
      Path.join(child_logs, "transcript_full.jsonl"),
      agy_step.("Fiber: #{child_fiber}\n") <> "\n"
    )

    assert {:ok, ^child_id} =
             Harness.Antigravity.find_session(work, dispatched, fiber_id: child_fiber)

    assert :error =
             Harness.Antigravity.find_session(work, dispatched,
               fiber_id: child_fiber,
               exclude: MapSet.new([child_id])
             )

    # Pi: header on line 1, parent prompt on line 2, mention of child on line 3.
    Shuttle.Test.Env.put_env("SHUTTLE_PI_SESSIONS_DIR", Path.join(tmp, "pi"))
    pi_sessions = Shuttle.HarnessPaths.pi_sessions_dir(work)
    File.mkdir_p!(pi_sessions)

    pi_header = fn id ->
      Jason.encode!(%{
        "type" => "session",
        "id" => id,
        "cwd" => work,
        "timestamp" => DateTime.to_iso8601(dispatched)
      })
    end

    File.write!(
      Path.join(pi_sessions, "2-orch.jsonl"),
      pi_header.(orchestrator_id) <>
        "\n" <>
        Jason.encode!(%{"type" => "message", "content" => "Fiber: #{parent_fiber}"}) <>
        "\n" <>
        Jason.encode!(%{"type" => "message", "content" => "Fiber: #{child_fiber}"}) <> "\n"
    )

    assert :error = Harness.Pi.find_session(work, dispatched, fiber_id: child_fiber)

    File.write!(
      Path.join(pi_sessions, "1-child.jsonl"),
      pi_header.(child_id) <>
        "\n" <>
        Jason.encode!(%{"type" => "message", "content" => "Fiber: #{child_fiber}"}) <> "\n"
    )

    assert {:ok, ^child_id} = Harness.Pi.find_session(work, dispatched, fiber_id: child_fiber)

    # The layout Pi writes: model, thinking level and a long system prompt first.
    message = fn role, text ->
      %{"type" => "message", "message" => %{"role" => role, "content" => text}}
    end

    preamble = [
      %{"type" => "model_change", "modelId" => "m"},
      %{"type" => "thinking_level_change", "thinkingLevel" => "high"},
      message.("system", String.duplicate("rules ", 10_000))
    ]

    for {name, id, prompt, later} <- [
          {"4-real-orch", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "a/parent", "a/child"},
          {"3-real-child", "dddddddd-dddd-4ddd-8ddd-dddddddddddd", "a/child", "a/other"}
        ] do
      records =
        preamble ++
          [message.("user", "Fiber: #{prompt}\nGo."), message.("toolResult", "Fiber: #{later}\n")]

      File.write!(
        Path.join(pi_sessions, name <> ".jsonl"),
        Enum.join([pi_header.(id) | Enum.map(records, &Jason.encode!/1)], "\n") <> "\n"
      )

      assert {:ok, ^id} = Harness.Pi.find_session(work, dispatched, fiber_id: prompt)
      assert Harness.initial_prompt_names_fiber?("pi", name, prompt)
      refute Harness.initial_prompt_names_fiber?("pi", name, later)
    end

    assert :error = Harness.Pi.find_session(work, dispatched, fiber_id: "a/other")

    assert :error =
             Harness.Pi.find_session(work, dispatched,
               fiber_id: child_fiber,
               exclude: MapSet.new([child_id])
             )
  end

  test "an Antigravity transcript's tail gives its latest turn's context and cache reads" do
    usage = TranscriptUsage.read(fixture("antigravity", "transcript.jsonl"), "antigravity")

    assert %{context: 13_687, cached: 11_435, hit_share: hit_share, at: at} = usage
    assert at == DateTime.to_unix(~U[2026-11-20 00:03:34Z], :millisecond)

    assert hit_share ==
             Float.round((11_212 + 11_348 + 11_435) / (13_261 + 13_393 + 13_476 + 13_687), 3)
  end

  test "Antigravity quota_dialog and quota_notice match lowercase esc close and status panels" do
    agy = Shuttle.Harness.Antigravity

    lowercase_menu = """
      Antigravity CLI  quota limit reached
      Quota limit reached  (Google AI Ultra)
      You are subscribed to the best Google AI plan.
      > Add AI credits
        Purchase top-up credits in your browser
        Switch model
        Continue with another available model (/model)
        Not now
        Wait until quota resets 5:05 AM
      Keyboard: ↑/↓ navigate  enter select  esc close
    """

    assert agy.dialog_answer(lowercase_menu) == [:escape]
    assert agy.quota_stop(lowercase_menu) == "gemini"

    claude_menu = lowercase_menu <> "  accept-edits · Claude Opus · high\n"
    assert agy.dialog_answer(claude_menu) == [:escape]
    assert agy.quota_stop(claude_menu) == "claude_gpt"

    # Quoted menu inside a live conversation must not trigger :escape or quota_stop.
    quoted = lowercase_menu <> "\nQuoted menu text.\n────\n> \n────\n  accept-edits · Gemini Neon\n"
    assert agy.dialog_answer(quoted) == []
    assert agy.quota_stop(quoted) == nil

    # Unrelated dialog with lowercase `esc close` (e.g. model picker) is not a quota dialog.
    model_picker = "Select model\n> Gemini Neon\n  Claude Opus\nKeyboard: ↑/↓ navigate  enter select  esc close\n"
    assert agy.dialog_answer(model_picker) == []
    assert agy.quota_stop(model_picker) == nil

    # Closed quota notice stays detected even when a swarm panel sits below the prompt.
    closed_with_swarm = """
    > Continue the run.
    ⚠ You've reached your quota limit. Resets 5:05 AM.
    Error ID: 00000000-0000-4000-8000-000000000000-9
    ────────────────────────────────────────────────────────────────────────────────
    >
    ────────────────────────────────────────────────────────────────────────────────
      ● Swarm(Window 1)  worker: waiting · 2 posts · alt+s board
    ────────────────────────────────────────────────────────────────────────────────
    ? for shortcuts                                         accept-edits · Gemini Neon · xhigh
    """

    assert agy.dialog_answer(closed_with_swarm) == []
    assert agy.quota_stop(closed_with_swarm) == "gemini"
  end
end
