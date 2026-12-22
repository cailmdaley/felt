defmodule ShuttleWeb.VoiceForwardRegressionTest do
  use ExUnit.Case, async: true

  import Shuttle.Test.ForwardStub
  import Shuttle.Test.PollerHelpers

  alias Shuttle.Test.FeltStoreRunner, as: MockRunner
  alias Shuttle.Test.{Env, StubPostClient}
  alias Shuttle.Voice.TranscriptRelay.Worker

  setup do
    MockRunner.start!()
    MockRunner.reset()
    root = MockRunner.felt_root()
    Env.put_env("SHUTTLE_STORES", root)
    Env.put_app_env(:felt_runner, MockRunner)
    on_exit(fn -> File.rm_rf(root) end)

    {:ok, poller} =
      start_poller!(runner: MockRunner, poll_interval_ms: 600_000, felt_stores: [root])

    await_boot_cycle!(poller)
    :ok
  end

  test "an obsolete relay-side record cannot prevent forwarding to the owner" do
    stub_forward(
      "voice-owner",
      "http://localhost:4002",
      {:ok, 200, Jason.encode!(%{delivered: true, delivery: "input"})},
      StubPostClient
    )

    # The relay died after `record-begin` in voice-forwards, before the POST.
    assert {:ok, out} =
             Shuttle.CLI.run(
               [
                 "inbox",
                 "record-begin",
                 "--from",
                 "human",
                 "--source",
                 "voice",
                 "--",
                 "voice-forwards",
                 "voice-crash-before-post"
               ],
               input: "words\n",
               input_eof: true
             )

    assert %{"created" => true} = Jason.decode!(out)

    # Recovery repeats the handoff.
    result =
      Worker.deliver(%{
        fiber_id: "frozen-fiber",
        origin: "voice-owner",
        message_id: "voice-crash-before-post",
        text: "words\n"
      })

    assert {200, %{"delivered" => true}} = result
    assert [_] = StubPostClient.posts()
  end
end

defmodule Shuttle.VoiceFailureLaneRegressionTest do
  use ExUnit.Case, async: true
  alias Shuttle.Voice.TranscriptRelay
  alias Shuttle.Test.Env
  @moduletag :tmp_dir

  @a %{
    "fiber_id" => "fiber-a",
    "origin" => "owner",
    "text" => "first\n",
    "message_id" => "voice-a"
  }
  @b %{@a | "text" => "second\n", "message_id" => "voice-b"}

  # A relay recovered with `outbox`, its clock at 1 s and its owner unreachable.
  defp recover(root, outbox) do
    Env.put_env("SHUTTLE_DATA_DIR", root)
    Env.put_env("SHUTTLE_VOICE_FILE", Path.join(root, "voice.json"))
    directory = Path.join(root, "relays")
    File.mkdir_p!(directory)
    transcript = Path.join(root, "voice.txt")
    File.write!(transcript, "")
    digest = :crypto.hash(:sha256, "old") |> Base.encode16(case: :lower)
    file = Path.join(directory, digest <> ".json")

    config = %{
      "launch" => "old",
      "created_at" => "2026-11-06T10:00:00Z",
      "kind" => "voice",
      "transcript" => transcript,
      "routes_path" => Path.join(root, "routes.jsonl"),
      "ended" => true,
      "outbox" => outbox
    }

    File.write!(file, Jason.encode!(config))
    clock = :atomics.new(1, [])
    :atomics.put(clock, 1, 1_000)
    reachable = :atomics.new(1, [])
    parent = self()

    deliver = fn message ->
      if :atomics.get(reachable, 1) == 1 do
        send(parent, {:delivered, message.message_id})
        {200, %{delivered: true}}
      else
        send(parent, {:unreachable, message.message_id})
        {502, %{delivered: false, reason: "forward_failed"}}
      end
    end

    name = Module.concat(__MODULE__, "S#{System.unique_integer([:positive])}")

    start_supervised!(
      {TranscriptRelay,
       [
         name: name,
         directory: directory,
         poll_ms: 10,
         deliver: deliver,
         observe: fn -> {:ok, %{capture: nil}} end,
         clock: fn -> :atomics.get(clock, 1) end,
         thresholds: fn -> %{"words" => 10, "quiet_seconds" => 4} end,
         cold: fn _ -> false end,
         played: fn -> [] end
       ]}
    )

    %{
      coordinator: Module.concat(name, Coordinator),
      file: file,
      pass: &:atomics.add(clock, 1, &1),
      answer: fn -> :atomics.put(reachable, 1, 1) end
    }
  end

  defp await(fun, n \\ 500)
  defp await(_fun, 0), do: flunk("the relay did not settle")

  defp await(fun, n) do
    unless fun.() do
      Process.sleep(10)
      await(fun, n - 1)
    end
  end

  defp saved(relay), do: relay.file |> File.read!() |> Jason.decode!()

  test "words for an unreachable owner wait, and go out once it answers", %{tmp_dir: root} do
    relay = recover(root, [@a])
    assert_receive {:unreachable, "voice-a"}, 2_000
    await(fn -> match?(%{"outbox" => [%{"retry_at" => 6_000}]}, saved(relay)) end)
    refute_receive {_, "voice-a"}, 100

    relay.answer.()
    relay.pass.(5_000)
    assert_receive {:delivered, "voice-a"}, 2_000
    await(fn -> saved(relay)["completed"] end)
    assert :sys.get_state(relay.coordinator).lanes == %{}
  end

  test "recovered and later batches follow the waiting one in order", %{tmp_dir: root} do
    relay = recover(root, [@a, @b])
    assert_receive {:unreachable, "voice-a"}, 2_000

    # A later recording speaks to the same fiber.
    later =
      Task.async(fn ->
        GenServer.call(
          relay.coordinator,
          {:deliver,
           %{fiber_id: "fiber-a", origin: "owner", text: "later\n", message_id: "voice-c"}},
          5_000
        )
      end)

    await(fn -> match?(%{"outbox" => [%{"retry_at" => _}, _]}, saved(relay)) end)
    refute_receive {_, "voice-c"}, 100
    relay.answer.()
    relay.pass.(5_000)
    assert {200, %{delivered: true}} = Task.await(later)
    await(fn -> saved(relay)["completed"] end)

    # The waiting words go out again while the later ones stand behind them.
    delivered =
      for _ <- 1..3 do
        assert_received {:delivered, id}
        id
      end

    assert delivered == ~w(voice-a voice-b voice-c)
  end

  test "words are given up after ten minutes, and free their lane", %{tmp_dir: root} do
    relay = recover(root, [@a])
    assert_receive {:unreachable, "voice-a"}, 2_000
    await(fn -> match?(%{"outbox" => [%{"retry_at" => _}]}, saved(relay)) end)
    relay.pass.(600_000)
    await(fn -> saved(relay)["completed"] end)
    assert :sys.get_state(relay.coordinator).lanes == %{}
  end
end

defmodule Shuttle.PulseRecordFailureRegressionTest do
  use ExUnit.Case, async: true
  import Shuttle.Test.PollerHelpers
  alias Shuttle.Pulse
  alias Shuttle.Test.{Env, FeltStoreRunner}

  defmodule RejectRecordRunner do
    def cmd("shuttle", ["inbox", "record-begin" | _], _opts) do
      send(Shuttle.Env.app(:record_failure_pid), :record_refused)
      {"cannot write inbox record", 1}
    end

    def cmd(command, args, opts), do: FeltStoreRunner.cmd(command, args, opts)
  end

  setup do
    FeltStoreRunner.start!()

    FeltStoreRunner.set_shuttle("watch", """
    kind: oneshot
    agent: claude-sonnet
    pulse: 1m
    resolved:
      pulse_interval_ms: 60000
    """)

    parent = self()
    phase = start_supervised!({Agent, fn -> %{} end})
    Env.put_app_env(:waiting_phases_source, fn -> Agent.get(phase, & &1) end)

    Env.put_app_env(:pulse_sender, fn payload ->
      send(parent, {:pulse_sent, self(), payload})
      {:ok, 200, %{"status" => "accepted"}}
    end)

    {:ok, poller} =
      start_poller!(
        runner: FeltStoreRunner,
        felt_stores: [FeltStoreRunner.felt_root()],
        poll_interval_ms: 60_000,
        heartbeat_interval_ms: 60_000
      )

    await_boot_cycle!(poller)
    [worker] = Map.values(:sys.get_state(poller).running)
    uuid = worker.session_uuid
    Agent.update(phase, fn _ -> %{uuid => %{last_event_at: 0, phase: "waiting", since: 0}} end)
    %{poller: poller, uuid: uuid}
  end

  defp await(fun, n \\ 3000)

  defp await(fun, n) when n > 0,
    do:
      if(fun.(),
        do: :ok,
        else:
          (
            Process.sleep(5)
            await(fun, n - 1)
          )
      )

  defp await(_, 0), do: flunk("pulse job did not finish")

  test "a failed record-begin releases an idle Claude worker's reservation",
       %{poller: poller} do
    Env.put_app_env(:felt_runner, RejectRecordRunner)
    Env.put_app_env(:record_failure_pid, self())

    :sys.replace_state(poller, fn state ->
      [key] = Map.keys(state.pulses)
      put_in(state.pulses[key]["next_tick"], "2026-01-01T00:00:00Z")
    end)

    send(poller, :run_poll_cycle)
    assert_receive :record_refused

    await(fn ->
      :sys.get_state(poller).poll_cycles > 0 and :sys.get_state(poller).pulse_jobs == %{}
    end)

    refute_received {:pulse_sent, _, _}
    [row] = Map.values(Pulse.load())
    assert row["state"] == "scheduled"
    refute row["pending"]
  end
end
