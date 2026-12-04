defmodule Shuttle.DaemonHeartbeatTest do
  use ExUnit.Case, async: true

  alias Shuttle.DaemonHeartbeat

  setup do
    dir = Path.join(System.tmp_dir!(), "shuttle-hb-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)
    %{path: Path.join(dir, "heartbeat.json")}
  end

  # A ceiling of ~30 s, reached only when the condition never holds: a passing
  # test returns as soon as it does, however loaded the machine.
  defp wait_for(fun, tries \\ 3_000) do
    cond do
      fun.() -> true
      tries == 0 -> false
      true -> Process.sleep(10) && wait_for(fun, tries - 1)
    end
  end

  describe "writing" do
    test "steady-state writes don't walk parent directories", %{path: path} do
      :ok = DaemonHeartbeat.write(path, booted_at: 1)
      session = :trace.session_create(:heartbeat_dirs, self(), [])
      on_exit(fn -> :trace.session_destroy(session) end)
      :trace.function(session, {Shuttle.FS, :mkdir_p, 1}, true, [:local])

      task =
        Task.async(fn ->
          receive do
            :write -> DaemonHeartbeat.write(path, booted_at: 2)
          end
        end)

      :trace.process(session, task.pid, true, [:call])
      send(task.pid, :write)
      assert Task.await(task, 30_000) == :ok
      delivered = :trace.delivered(session, :all)
      assert_receive {:trace_delivered, :all, ^delivered}
      refute_receive {:trace, _, :call, {Shuttle.FS, :mkdir_p, _}}, 0
      assert {:ok, %{"booted_at" => 2}} = DaemonHeartbeat.read(path)

      File.rm_rf!(Path.dirname(path))
      :ok = DaemonHeartbeat.write(path, booted_at: 3)
      assert {:ok, %{"booted_at" => 3}} = DaemonHeartbeat.read(path)
    end

    test "write_async writes the record", %{path: path} do
      pid = DaemonHeartbeat.write_async(path, booted_at: 1, held: false, boots: [1])
      assert is_pid(pid)
      assert wait_for(fn -> match?({:ok, _}, DaemonHeartbeat.read(path)) end)
      assert {:ok, %{"held" => false, "boots" => [1]}} = DaemonHeartbeat.read(path)
    end
  end

  # ── verdict ──
  #
  # A heartbeat that releases on its own, judged at `@now`: written 4s ago by
  # a released incarnation up half an hour, one boot in the ring.
  @now 1_800_000_000_000

  defp hb(fields \\ %{}) do
    booted_at = @now - 1_800_000

    {:ok,
     Map.merge(
       %{
         "v" => 1,
         "listen" => "tcp://127.0.0.1:4101",
         "host" => "fleet-host",
         "node" => "login01",
         "held" => false,
         "at" => @now - 4_000,
         "booted_at" => booted_at,
         "boots" => [booted_at]
       },
       fields
     )}
  end

  defp judge(read_result, observed \\ %{}) do
    DaemonHeartbeat.verdict(
      read_result,
      Map.merge(
        %{
          now_ms: @now,
          host: "fleet-host",
          node: "login01",
          listen: "tcp://127.0.0.1:4101"
        },
        observed
      )
    )
  end

  describe "verdict" do
    test "a released sibling listener cannot authorize a held instance", %{path: path} do
      {:ok, released} = hb()
      held = Map.put(released, "held", true)
      File.write!(path, Jason.encode!(held))
      # The other live listener writes after this instance's held heartbeat.
      File.write!(path, Jason.encode!(Map.put(released, "listen", "tcp://127.0.0.1:4101")))
      assert {:hold, _} = judge(DaemonHeartbeat.read(path), %{listen: "tcp://127.0.0.1:4102"})
    end

    test "a heartbeat without listener identity holds" do
      {:ok, record} = hb()
      assert {:hold, _} = judge({:ok, Map.delete(record, "listen")})
    end

    test "the baseline heartbeat releases" do
      assert {:release, _} = judge(hb())
    end

    test "three boots in the window, this one included, release; four hold" do
      at = @now - 3_000

      two_before = %{
        "at" => at,
        "booted_at" => at - 100_000,
        "boots" => [at - 200_000, at - 100_000]
      }

      assert {:release, _} = judge(hb(two_before))

      three_before = %{two_before | "boots" => [at - 300_000, at - 200_000, at - 100_000]}
      assert {:hold, reason} = judge(hb(three_before))
      assert reason =~ "4 daemon boots"
    end

    test "a heartbeat from another login node sharing this $HOME holds" do
      # Same fleet identity (own_host_id), different machine: an idle daemon
      # there keeps a fresh heartbeat with no workers, which is no evidence
      # about this node's restart.
      assert {:hold, reason} = judge(hb(), %{node: "login02"})
      assert reason =~ "login01"
    end

    test "a heartbeat written while still held, or with no held stamp, holds" do
      assert {:hold, reason} = judge(hb(%{"held" => true}))
      assert reason =~ "still quarantined"
      {:ok, record} = hb()
      assert {:hold, _} = judge({:ok, Map.delete(record, "held")})
    end

    test "a heartbeat stamped with another host id holds" do
      assert {:hold, _} = judge(hb(), %{host: "other-host"})
    end

    test "a heartbeat with no host or node stamp holds" do
      {:ok, record} = hb()
      assert {:hold, _} = judge({:ok, Map.delete(record, "node")})
      assert {:hold, _} = judge({:ok, Map.delete(record, "host")})
    end

    test "write then read round-trips the host and node stamps", %{path: path} do
      :ok = DaemonHeartbeat.write(path, booted_at: 1, host: "fleet-host", node: "login01")
      assert {:ok, %{"host" => "fleet-host", "node" => "login01"}} = DaemonHeartbeat.read(path)
    end

    test "the previous incarnation's run length: 90_000ms releases, 89_999ms holds" do
      at = @now - 3_000
      assert {:release, _} = judge(hb(%{"at" => at, "booted_at" => at - 90_000}))
      assert {:hold, reason} = judge(hb(%{"at" => at, "booted_at" => at - 89_999}))
      assert reason =~ "crash loop"
    end

    test "how long ago the previous incarnation stopped does not matter" do
      # A deploy seconds ago, a laptop back from a night off, a login node
      # back after maintenance: a healthy, released run releases either way.
      day_ago = @now - 86_400_000
      assert {:release, _} = judge(hb(%{"at" => day_ago, "booted_at" => day_ago - 1_800_000}))
      assert {:release, _} = judge(hb(%{"at" => @now + 60_000}))
    end

    test "boots older than the window do not count" do
      at = @now - 3_000
      old = for k <- 1..5, do: @now - 600_001 - k
      assert {:release, _} = judge(hb(%{"at" => at, "booted_at" => at - 100_000, "boots" => old}))
    end
  end
end
