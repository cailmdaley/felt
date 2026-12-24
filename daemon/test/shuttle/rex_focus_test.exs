defmodule Shuttle.Test.RexTitleRunner do
  def cmd(command, args, opts) do
    send(Shuttle.Env.app(:rex_title_observer), {:title_command, command, args, opts})
    Shuttle.Env.app(:rex_title_result)
  end
end

defmodule Shuttle.RexFocusTest do
  use ExUnit.Case, async: true
  alias Shuttle.RexFocus
  @moduletag :tmp_dir

  defp event(sid \\ "session:a", wid \\ "window:a") do
    %{
      "type" => "session_event",
      "payload" => %{
        "session_id" => sid,
        "event" => %{"type" => "active_window_changed", "payload" => %{"window_id" => wid}}
      }
    }
  end

  defp owner_event(sid, bid, owner \\ "client:app", reason \\ "take") do
    payload = %{"block_id" => bid, "reason" => reason}
    payload = if is_nil(owner), do: payload, else: Map.put(payload, "owner", owner)

    %{
      "type" => "session_event",
      "payload" => %{
        "session_id" => sid,
        "event" => %{"type" => "block_owner_changed", "payload" => payload}
      }
    }
  end

  defp bindings do
    %{
      "bindings" => %{
        "worker" => %{
          "session_id" => "session:a",
          "window_id" => "window:a",
          "fiber" => "project/task",
          "family" => "project/task",
          "depth" => 0
        }
      }
    }
  end

  defp fibers do
    [%{"id" => "project/task", "name" => "Task", "shuttle" => %{"host" => "test-host"}}]
  end

  test "a worker window selects its constitution through the shared voice target" do
    assert %{"fiber_id" => "project/task", "origin" => "test-host", "name" => "Task"} =
             RexFocus.target(event(), bindings(), fibers())
  end

  test "non-worker windows, another session's window and plain fibers leave the target alone" do
    assert nil == RexFocus.target(event("session:a", "window:other"), bindings(), fibers())
    assert nil == RexFocus.target(event("session:other", "window:a"), bindings(), fibers())
    assert nil == RexFocus.target(event(), bindings(), [%{"id" => "project/task"}])

    assert nil ==
             RexFocus.target(event(), bindings(), [%{"id" => "project/task", "shuttle" => %{}}])

    assert nil == RexFocus.target(%{"type" => "client_changed"}, bindings(), fibers())
  end

  test "title mapping uses worker and session labels, rejects program titles, and two windows on one fiber name it" do
    bindings = bindings()

    assert %{"fiber_id" => "project/task"} =
             RexFocus.title_target("task - task", bindings, fibers())

    assert nil == RexFocus.title_target("", bindings, fibers())
    assert nil == RexFocus.title_target("zsh ~ - task", bindings, fibers())
    assert nil == RexFocus.title_target("task - another/session", bindings, fibers())

    assert nil ==
             RexFocus.title_target("task - task", bindings, [%{"id" => "project/task"}])

    child = put_in(bindings, ["bindings", "worker", "depth"], 2)
    child = put_in(child, ["bindings", "worker", "family"], "project/root")

    assert %{"fiber_id" => "project/task"} =
             RexFocus.title_target("\u2060\u2003└ task - root", child, fibers())

    # A second window on the same fiber, as a reopened conversation beside its worker.
    twice = put_in(bindings, ["bindings", "another"], bindings["bindings"]["worker"])

    assert %{"fiber_id" => "project/task"} =
             RexFocus.title_target("task - task", twice, fibers())

    # A waiting family session's leading "● " mark is stripped during normalization.
    assert %{"fiber_id" => "project/task"} =
             RexFocus.title_target("task - ● task", bindings, fibers())

    assert %{"fiber_id" => "project/task"} =
             RexFocus.title_target("\u2060\u2003└ task - ● root", child, fibers())
  end

  test "places, family views and Desk map cleanly through rex.json for events and titles" do
    root = %{
      "id" => "01ROOT",
      "uid" => "01ROOT",
      "slug" => "project/root",
      "name" => "Root",
      "shuttle" => %{"host" => "test-host"}
    }

    child = %{
      "id" => "01CHILD",
      "uid" => "01CHILD",
      "slug" => "project/root/sub",
      "name" => "Sub",
      "shuttle" => %{"host" => "test-host"}
    }

    doc = %{
      "bindings" => %{},
      "places" => %{
        "01CHILD" => %{
          "session_id" => "session:fam",
          "window_id" => "window:place",
          "family" => "project/root",
          "fiber" => "project/root/sub",
          "depth" => 1
        }
      },
      "views" => %{
        "project/root" => %{
          "session_id" => "session:fam",
          "window_id" => "window:view",
          "family" => "project/root",
          "fiber" => "project/root",
          "uid" => "01ROOT"
        }
      },
      "desk" => %{
        "session_id" => "session:desk",
        "window_id" => "window:desk",
        "page_block_id" => "block:desk"
      }
    }

    fibers = [root, child]

    # active_window_changed events
    assert %{"fiber_id" => "01CHILD", "origin" => "test-host", "name" => "Sub"} =
             RexFocus.target(event("session:fam", "window:place"), doc, fibers)

    assert %{"fiber_id" => "01ROOT", "origin" => "test-host", "name" => "Root"} =
             RexFocus.target(event("session:fam", "window:view"), doc, fibers)

    assert nil == RexFocus.target(event("session:desk", "window:desk"), doc, fibers)

    # macOS window titles
    assert %{"fiber_id" => "01CHILD", "origin" => "test-host", "name" => "Sub"} =
             RexFocus.title_target("\u2060└ sub - root", doc, fibers)

    assert %{"fiber_id" => "01CHILD", "origin" => "test-host", "name" => "Sub"} =
             RexFocus.title_target("\u2060└ sub - ● root", doc, fibers)

    assert %{"fiber_id" => "01ROOT", "origin" => "test-host", "name" => "Root"} =
             RexFocus.title_target("root - root", doc, fibers)

    assert %{"fiber_id" => "01ROOT", "origin" => "test-host", "name" => "Root"} =
             RexFocus.title_target("root - ● root", doc, fibers)

    assert nil == RexFocus.title_target("Desk - Desk", doc, fibers)
  end

  test "switching to the Desk session leaves the voice target unchanged", c do
    title = start_supervised!({Agent, fn -> {:ok, "task - task"} end}, id: :desk_title)

    {watcher, _, _} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        title: fn -> Agent.get(title, & &1) end
      )

    assert_receive {:selected, %{"fiber_id" => "project/task"}}

    Agent.update(title, fn _ -> {:ok, "Desk - Desk"} end)
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:selected, _}, 30
  end

  test "a remote worker's window resolves through the served fiber tree to its origin" do
    hub = %{
      "id" => "01HUB",
      "uid" => "01HUB",
      "slug" => "science/unions/unions-hub",
      "name" => "UNIONS hub",
      "shuttle" => %{"host" => "fir"}
    }

    child = %{
      "id" => "01CHILD",
      "uid" => "01CHILD",
      "slug" => "science/unions/unions-hub/onecov",
      "name" => "OneCov",
      "shuttle" => %{"host" => "fir"}
    }

    # The loom's local copy of the same fiber, as the Mac serves it.
    local_copy = %{child | "id" => "science/unions/unions-hub/onecov"}
    fibers = fibers() ++ [hub, local_copy, child]

    assert %{"fiber_id" => "01CHILD", "origin" => "fir", "name" => "OneCov"} ==
             RexFocus.title_target(
               "\u2060└ onecov - unions/unions-hub",
               bindings(),
               fibers,
               "mac"
             )

    assert %{"fiber_id" => "01HUB", "origin" => "fir"} =
             RexFocus.title_target("unions-hub - unions/unions-hub", bindings(), fibers, "mac")

    assert %{"fiber_id" => "01CHILD", "origin" => "fir", "name" => "OneCov"} ==
             RexFocus.title_target(
               "\u2060└ onecov - ● unions/unions-hub",
               bindings(),
               fibers,
               "mac"
             )

    # Wrong depth or session label, or the worker's own host, names nothing.
    assert nil == RexFocus.title_target("onecov - unions/unions-hub", bindings(), fibers, "mac")
    assert nil == RexFocus.title_target("└ onecov - unions/other", bindings(), fibers, "mac")
    assert nil == RexFocus.title_target("└ onecov - unions/unions-hub", bindings(), fibers, "fir")

    # The same labels on two hosts are ambiguous.
    twin = %{child | "uid" => "01TWIN", "id" => "01TWIN", "shuttle" => %{"host" => "nibi"}}

    assert nil ==
             RexFocus.title_target(
               "└ onecov - unions/unions-hub",
               bindings(),
               fibers ++ [twin],
               "mac"
             )

    # A live orchestrator shows its parent's name, unless a live path ends in it.
    path = "science/unions/unions-hub/shapes"

    parent =
      %{child | "uid" => "01P", "id" => "01P", "slug" => path} |> Map.put("status", "active")

    chief = %{parent | "uid" => "01C", "id" => "01C", "slug" => path <> "/orchestrator"}
    chief_title = "\u2060\u2003└ shapes - unions-hub"
    lone = [hub, %{parent | "status" => "closed"}, chief]

    assert %{"fiber_id" => "01C"} =
             RexFocus.title_target(chief_title, bindings(), lone, "mac")

    assert %{"fiber_id" => "01P"} =
             RexFocus.title_target(
               "└ shapes - unions-hub",
               bindings(),
               [hub, parent, chief],
               "mac"
             )

    # A local binding wins over a remote fiber with the same labels.
    remote_task = %{"id" => "01R", "slug" => "project/task", "shuttle" => %{"host" => "fir"}}

    assert %{"origin" => "test-host"} =
             RexFocus.title_target(
               "task - task",
               bindings(),
               fibers() ++ [remote_task],
               "mac"
             )
  end

  test "accessibility polling routes across sessions, ignores blanks, and never overwrites later board selection",
       c do
    title = start_supervised!({Agent, fn -> {:ok, "task - task"} end})
    other = %{"fiber" => "other/work", "family" => "other/work", "depth" => 0}
    all_bindings = put_in(bindings(), ["bindings", "other"], other)

    all_fibers =
      fibers() ++
        [%{"id" => "other/work", "name" => "Work", "shuttle" => %{"host" => "test-host"}}]

    {watcher, active, pids} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        title: fn -> Agent.get(title, & &1) end,
        bindings: fn -> {:ok, all_bindings} end,
        fibers: fn -> all_fibers end
      )

    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    refute File.exists?(pids)
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:selected, _}

    Agent.update(title, fn _ -> {:ok, ""} end)
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:selected, _}
    Agent.update(title, fn _ -> {:ok, "work - work"} end)
    send(watcher, :tick)
    assert_receive {:selected, %{"fiber_id" => "other/work"}}

    Agent.update(title, fn _ -> {:ok, "zsh ~ - task"} end)
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:selected, _}
    Agent.update(active, fn _ -> false end)
    Agent.update(title, fn _ -> {:ok, "task - task"} end)
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:selected, _}
    Agent.update(active, fn _ -> true end)
    send(watcher, :tick)
    assert_receive {:selected, %{"fiber_id" => "project/task"}}
  end

  test "late bindings are retried but unrelated binding writes cannot override the board", c do
    observed = start_supervised!({Agent, fn -> %{"bindings" => %{}} end})

    {watcher, _, _} =
      watcher(c.tmp_dir, true,
        title: fn -> {:ok, "task - task"} end,
        bindings: fn -> {:ok, Agent.get(observed, & &1)} end
      )

    :sys.get_state(watcher)
    refute_receive {:selected, _}
    Agent.update(observed, fn _ -> bindings() end)
    send(watcher, :tick)
    assert_receive {:selected, %{"fiber_id" => "project/task"}}

    Agent.update(observed, &Map.put(&1, "viewers", %{"new-viewer" => %{}}))
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:selected, _}
  end

  test "cold fiber inventory is retried without a title or binding change", c do
    inventory = start_supervised!({Agent, fn -> [] end})

    {watcher, _, _} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        title: fn -> {:ok, "task - task"} end,
        fibers: fn -> Agent.get(inventory, & &1) end
      )

    :sys.get_state(watcher)
    refute_receive {:selected, _}
    Agent.update(inventory, fn _ -> fibers() end)
    send(watcher, :tick)
    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:selected, _}
  end

  test "missing AX access warns once, falls back to events, and recovers without retaining the stream",
       c do
    parent = self()
    title = start_supervised!({Agent, fn -> {:error, :accessibility} end})

    {watcher, _, pids} =
      watcher(c.tmp_dir, true,
        title: fn -> Agent.get(title, & &1) end,
        warn: fn message -> send(parent, {:warning, message}) end
      )

    assert_receive {:warning, nil}
    assert_receive {:warning, message}
    assert message =~ "Accessibility"
    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    [pid] = read_pids(pids)
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:warning, _}
    Agent.update(title, fn _ -> {:ok, "task - task"} end)
    send(watcher, :tick)
    assert_receive {:warning, nil}
    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    assert :sys.get_state(watcher).port == nil
    eventually(fn -> not alive?(pid) end)
    refute_receive {:warning, _}
  end

  test "AX recovery cannot reselect an unchanged worker over a later board choice", c do
    title = start_supervised!({Agent, fn -> {:ok, "task - task"} end})

    {watcher, _, _} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        title: fn -> Agent.get(title, & &1) end,
        command: fn -> nil end
      )

    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    Agent.update(title, fn _ -> {:error, :unavailable} end)
    send(watcher, :tick)
    :sys.get_state(watcher)
    Agent.update(title, fn _ -> {:ok, "task - task"} end)
    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive {:selected, _}
  end

  test "Rex coming to the front re-asserts its worker; titles behind another app never route",
       c do
    front = start_supervised!({Agent, fn -> true end}, id: :front)
    title = start_supervised!({Agent, fn -> {:ok, "task - task"} end}, id: :title)
    other = %{"fiber" => "other/work", "family" => "other/work", "depth" => 0}

    {watcher, _, _} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        front?: fn -> Agent.get(front, & &1) end,
        title: fn -> Agent.get(title, & &1) end,
        bindings: fn -> {:ok, put_in(bindings(), ["bindings", "other"], other)} end,
        fibers: fn ->
          fibers() ++
            [%{"id" => "other/work", "name" => "Work", "shuttle" => %{"host" => "test-host"}}]
        end
      )

    tick = fn ->
      send(watcher, :tick)
      :sys.get_state(watcher)
    end

    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    tick.()
    refute_receive {:selected, _}

    Agent.update(front, fn _ -> false end)
    tick.()
    Agent.update(title, fn _ -> {:ok, "work - work"} end)
    tick.()
    refute_receive {:selected, _}

    Agent.update(front, fn _ -> true end)
    tick.()
    assert_receive {:selected, %{"fiber_id" => "other/work"}}
    tick.()
    refute_receive {:selected, _}

    Agent.update(front, fn _ -> false end)
    tick.()
    Agent.update(front, fn _ -> true end)
    tick.()
    assert_receive {:selected, %{"fiber_id" => "other/work"}}
  end

  test "following that starts with Rex in front routes its worker to voice at once", c do
    following = start_supervised!({Agent, fn -> false end}, id: :following)

    {watcher, _, _} =
      watcher(c.tmp_dir, false,
        poll_ms: 60_000,
        active?: fn -> Agent.get(following, & &1) end,
        title: fn -> {:ok, "task - task"} end
      )

    tick = fn ->
      send(watcher, :tick)
      :sys.get_state(watcher)
    end

    tick.()
    refute_receive {:selected, _}, 30
    Agent.update(following, fn _ -> true end)
    tick.()
    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    tick.()
    refute_receive {:selected, _}, 30
  end

  test "behind, the title is not polled once ready, and an unmatched one retries slowly", c do
    parent = self()
    front = start_supervised!({Agent, fn -> false end}, id: :front)

    {watcher, _, _} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        slow_every: 4,
        front?: fn -> Agent.get(front, & &1) end,
        title: fn ->
          send(parent, :title_read)
          {:ok, "nobody - nowhere"}
        end,
        fibers: fn ->
          send(parent, :fibers_read)
          []
        end
      )

    ticks = fn n ->
      for _ <- 1..n, do: send(watcher, :tick)
      :sys.get_state(watcher)
    end

    drain = fn drain, tag, n ->
      receive do
        ^tag -> drain.(drain, tag, n + 1)
      after
        0 -> n
      end
    end

    ticks.(1)
    assert drain.(drain, :title_read, 0) >= 1
    ticks.(8)
    assert drain.(drain, :title_read, 0) == 0

    Agent.update(front, fn _ -> true end)
    ticks.(1)
    drain.(drain, :fibers_read, 0)
    ticks.(8)
    assert drain.(drain, :fibers_read, 0) == 2
  end

  test "voice off polls nothing", c do
    parent = self()

    {watcher, _, _} =
      watcher(c.tmp_dir, false,
        poll_ms: 60_000,
        title: fn ->
          send(parent, :title_read)
          {:ok, "task - task"}
        end
      )

    send(watcher, :tick)
    :sys.get_state(watcher)
    refute_receive :title_read, 30
  end

  test "a fiber copied on two hosts resolves to its live copy" do
    copy = fn host, status ->
      %{
        "id" => "project/hub/leg",
        "uid" => "01LEG",
        "slug" => "project/hub/leg",
        "status" => status,
        "shuttle" => %{"host" => host}
      }
    end

    hub = %{"id" => "project/hub", "slug" => "project/hub", "shuttle" => %{"host" => "fir"}}
    {window, session} = {"\u2514 leg", "project/hub"}
    title = window <> " - " <> session
    empty = %{"bindings" => %{}}

    assert %{"origin" => "fir", "fiber_id" => "01LEG"} =
             RexFocus.title_target(
               title,
               empty,
               [hub, copy.("fir", "active"), copy.("nibi", "open")],
               "mac"
             )

    assert nil ==
             RexFocus.title_target(
               title,
               empty,
               [hub, copy.("fir", "active"), copy.("nibi", "active")],
               "mac"
             )
  end

  test "the frontmost listener replaces per-tick reads and closes with the watch", c do
    parent = self()
    listener = Path.join(c.tmp_dir, "listener.sh")
    listener_pids = Path.join(c.tmp_dir, "listener-pids")
    File.write!(listener, "#!/bin/sh\necho $$ >> \"$1\"\nexec sleep 300\n")
    File.chmod!(listener, 0o700)
    title = start_supervised!({Agent, fn -> {:ok, "task - task"} end}, id: :title)
    other = %{"fiber" => "other/work", "family" => "other/work", "depth" => 0}

    {watcher, active, _} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        front?: fn ->
          send(parent, :front_read)
          true
        end,
        front_events: fn -> {listener, [listener_pids]} end,
        title: fn -> Agent.get(title, & &1) end,
        bindings: fn -> {:ok, put_in(bindings(), ["bindings", "other"], other)} end,
        fibers: fn ->
          fibers() ++
            [%{"id" => "other/work", "name" => "Work", "shuttle" => %{"host" => "test-host"}}]
        end
      )

    tick = fn ->
      send(watcher, :tick)
      :sys.get_state(watcher)
    end

    became = fn bundle ->
      port = :sys.get_state(watcher).front_port

      line =
        ~s(Notification: kLSNotifyBecameFrontmost time=+0.0s  dataRef={ "ApplicationType"="Foreground", "CFBundleIdentifier"="#{bundle}", "LSASN"=ASN:0x0-0x1: })

      send(watcher, {port, {:data, {:eol, line}}})
      tick.()
    end

    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    assert_receive :front_read
    tick.()
    tick.()
    refute_receive :front_read, 30

    became.("com.apple.Safari")
    Agent.update(title, fn _ -> {:ok, "work - work"} end)
    tick.()
    refute_receive {:selected, _}, 30

    became.("dev.coey.rexweb")
    assert_receive {:selected, %{"fiber_id" => "other/work"}}
    refute_receive :front_read, 30

    # Clicking from RexWeb back into Rex keeps following uninterrupted.
    became.("com.superlogical.rex")
    Agent.update(title, fn _ -> {:ok, "task - task"} end)
    tick.()
    assert_receive {:selected, %{"fiber_id" => "project/task"}}

    Shuttle.Test.IsolatedRex.await_file(listener_pids)
    [pid] = read_pids(listener_pids)
    Agent.update(active, fn _ -> false end)
    tick.()
    assert :sys.get_state(watcher).front_port == nil
    eventually(fn -> not alive?(pid) end)
  end

  test "the frontmost read recognises Rex and RexWeb by bundle and counts a failed read as Rex" do
    Shuttle.Test.Env.put_app_env(:rex_title_observer, self())

    Shuttle.Test.Env.put_app_env(
      :rex_title_result,
      {~s([ NULL ]  ASN:0x0-0x19019: \n    bundleID="com.superlogical.rex"\n), 0}
    )

    assert RexFocus.rex_front?(Shuttle.Test.RexTitleRunner)
    assert_receive {:title_command, "/usr/bin/lsappinfo", ["front"], _}
    assert_receive {:title_command, "/usr/bin/lsappinfo", ["info", "-only", "bundleid", _], _}

    Shuttle.Test.Env.put_app_env(
      :rex_title_result,
      {~s([ NULL ]  ASN:0x0-0x19020: \n    bundleID="dev.coey.rexweb"\n), 0}
    )

    assert RexFocus.rex_front?(Shuttle.Test.RexTitleRunner)
    Shuttle.Test.Env.put_app_env(:rex_title_result, {~s(    bundleID="com.apple.Safari"\n), 0})
    refute RexFocus.rex_front?(Shuttle.Test.RexTitleRunner)
    Shuttle.Test.Env.put_app_env(:rex_title_result, {"timed out", :timeout})
    assert RexFocus.rex_front?(Shuttle.Test.RexTitleRunner)
  end

  test "the bounded title read classifies a missing grant and a missing helper", %{
    tmp_dir: tmp_dir
  } do
    Shuttle.Test.Env.put_app_env(:rex_title_observer, self())
    Shuttle.Test.Env.put_app_env(:rex_title_result, {"└ task - root\n", 0})
    helper = Path.join(tmp_dir, "shuttle-rex-title")
    File.write!(helper, "")
    File.chmod!(helper, 0o755)

    assert {:ok, "└ task - root"} =
             RexFocus.read_title(Shuttle.Test.RexTitleRunner, helper)

    assert_receive {:title_command, ^helper, [], opts}
    assert opts[:timeout_ms] == 1_500
    assert opts[:max_output_bytes] == 4_096
    Shuttle.Test.Env.put_app_env(:rex_title_result, {"", 3})
    assert {:error, :accessibility} = RexFocus.read_title(Shuttle.Test.RexTitleRunner, helper)
    Shuttle.Test.Env.put_app_env(:rex_title_result, {"timed out", :timeout})
    assert {:error, :unavailable} = RexFocus.read_title(Shuttle.Test.RexTitleRunner, helper)
    File.rm!(helper)
    assert {:error, :no_helper} = RexFocus.read_title(Shuttle.Test.RexTitleRunner, helper)
  end

  test "tmux hosts neither consult voice nor start a Rex stream" do
    Shuttle.Test.Env.put_app_env(:terminal_backend, Shuttle.Terminal.Tmux)
    parent = self()

    watcher =
      start_supervised!(
        {RexFocus,
         name: nil,
         command: fn ->
           send(parent, :stream_started)
           nil
         end}
      )

    assert :sys.get_state(watcher).port == nil
    refute_receive :stream_started
  end

  test "watcher reconnects after a stream exit and closes its CLI when following stops", c do
    {watcher, active, pids} = watcher(c.tmp_dir)
    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    [first] = read_pids(pids)
    System.cmd("kill", ["-TERM", to_string(first)])
    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    [^first, second] = read_pids(pids)
    assert second != first

    Agent.update(active, fn _ -> false end)
    send(watcher, :tick)
    assert :sys.get_state(watcher).port == nil
    eventually(fn -> not alive?(second) end)
    refute_receive {:selected, _}
  end

  test "supervisor restart reaps the old stream, including an untrappable owner exit", c do
    {watcher, _active, pids} = watcher(c.tmp_dir)
    assert_receive {:selected, _}
    [first] = read_pids(pids)
    monitor = Process.monitor(watcher)
    Process.exit(watcher, :kill)
    assert_receive {:DOWN, ^monitor, :process, ^watcher, :killed}
    assert_receive {:selected, _}
    [^first, second] = read_pids(pids)
    eventually(fn -> not alive?(first) end)
    assert alive?(second)
    stop_supervised!(RexFocus)
    eventually(fn -> not alive?(second) end)
  end

  test "off does not launch a stream and an in-flight event after off cannot change the target",
       c do
    # Only the test's ticks run, so none closes the stream before the late event.
    {watcher, active, pids} = watcher(c.tmp_dir, false, poll_ms: 60_000)
    assert :sys.get_state(watcher).port == nil
    refute File.exists?(pids)
    Agent.update(active, fn _ -> true end)
    send(watcher, :tick)
    assert_receive {:selected, _}
    port = :sys.get_state(watcher).port
    Agent.update(active, fn _ -> false end)
    send(watcher, {port, {:data, {:eol, Jason.encode!(event())}}})
    assert :sys.get_state(watcher).port == port
    refute_receive {:selected, _}
    send(watcher, :tick)
    assert :sys.get_state(watcher).port == nil
  end

  test "unrelated events do not inventory fibers or bindings", c do
    parent = self()
    {watcher, _active, _pids} = watcher(c.tmp_dir)
    assert_receive {:selected, _}
    port = :sys.get_state(watcher).port
    state = :sys.get_state(watcher)

    :sys.replace_state(watcher, fn s ->
      %{
        s
        | fibers: fn ->
            send(parent, :inventoried)
            state.fibers.()
          end
      }
    end)

    send(watcher, {port, {:data, {:eol, ~s({"type":"client_joined"})}}})
    :sys.get_state(watcher)
    refute_receive :inventoried

    send(
      watcher,
      {port,
       {:data, {:eol, Jason.encode!(owner_event("session:a", "block:a", "client:app", "create"))}}}
    )

    :sys.get_state(watcher)
    refute_receive :inventoried
  end

  test "block_owner_changed maps worker, place and view blocks on take and ignores create, disconnect, empty owner and Desk" do
    root = %{
      "id" => "01ROOT",
      "uid" => "01ROOT",
      "slug" => "project/root",
      "name" => "Root",
      "shuttle" => %{"host" => "test-host"}
    }

    worker = %{
      "id" => "01WORK",
      "uid" => "01WORK",
      "slug" => "project/root/work",
      "name" => "Work",
      "shuttle" => %{"host" => "test-host"}
    }

    child = %{
      "id" => "01CHILD",
      "uid" => "01CHILD",
      "slug" => "project/root/sub",
      "name" => "Sub",
      "shuttle" => %{"host" => "test-host"}
    }

    doc = %{
      "bindings" => %{
        "worker" => %{
          "session_id" => "session:fam",
          "window_id" => "window:work",
          "block_id" => "block:work-chat",
          "page_block_id" => "block:work-page",
          "fiber" => "project/root/work",
          "family" => "project/root",
          "depth" => 1
        }
      },
      "places" => %{
        "01CHILD" => %{
          "session_id" => "session:fam",
          "window_id" => "window:place",
          "page_block_id" => "block:place-page",
          "family" => "project/root",
          "fiber" => "project/root/sub",
          "depth" => 1
        }
      },
      "views" => %{
        "project/root" => %{
          "session_id" => "session:fam",
          "window_id" => "window:view",
          "page_block_id" => "block:view-page",
          "family" => "project/root",
          "fiber" => "project/root",
          "uid" => "01ROOT"
        }
      },
      "desk" => %{
        "session_id" => "session:desk",
        "window_id" => "window:desk",
        "page_block_id" => "block:desk"
      }
    }

    fibers = [root, worker, child]

    assert %{"fiber_id" => "01WORK", "origin" => "test-host", "name" => "Work"} =
             RexFocus.target(owner_event("session:fam", "block:work-chat"), doc, fibers)

    assert %{"fiber_id" => "01WORK", "origin" => "test-host", "name" => "Work"} =
             RexFocus.target(owner_event("session:fam", "block:work-page"), doc, fibers)

    assert %{"fiber_id" => "01CHILD", "origin" => "test-host", "name" => "Sub"} =
             RexFocus.target(owner_event("session:fam", "block:place-page"), doc, fibers)

    assert %{"fiber_id" => "01ROOT", "origin" => "test-host", "name" => "Root"} =
             RexFocus.target(owner_event("session:fam", "block:view-page"), doc, fibers)

    # Ignored reasons, empty/missing owners, Desk blocks, and unknown blocks
    assert nil ==
             RexFocus.target(
               owner_event("session:fam", "block:work-chat", "client:app", "create"),
               doc,
               fibers
             )

    assert nil ==
             RexFocus.target(
               owner_event("session:fam", "block:work-chat", "client:app", "disconnect"),
               doc,
               fibers
             )

    assert nil ==
             RexFocus.target(
               owner_event("session:fam", "block:work-chat", nil, "take"),
               doc,
               fibers
             )

    assert nil ==
             RexFocus.target(
               owner_event("session:fam", "block:work-chat", "", "take"),
               doc,
               fibers
             )

    assert nil ==
             RexFocus.target(
               put_in(
                 owner_event("session:fam", "block:work-chat"),
                 ["payload", "event", "payload", "owner"],
                 nil
               ),
               doc,
               fibers
             )

    assert nil == RexFocus.target(owner_event("session:desk", "block:desk"), doc, fibers)
    assert nil == RexFocus.target(owner_event("session:fam", "block:unknown"), doc, fibers)
  end

  test "stream routes cross-session block_owner_changed events when title polling is inactive",
       c do
    other = %{
      "session_id" => "session:b",
      "window_id" => "window:b",
      "block_id" => "block:b-chat",
      "page_block_id" => "block:b-page",
      "fiber" => "other/work",
      "family" => "other/work",
      "depth" => 0
    }

    doc = put_in(bindings(), ["bindings", "other"], other)

    all_fibers =
      fibers() ++
        [%{"id" => "other/work", "name" => "Work", "shuttle" => %{"host" => "test-host"}}]

    {watcher, _active, _pids} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        bindings: fn -> {:ok, doc} end,
        fibers: fn -> all_fibers end
      )

    assert_receive {:selected, %{"fiber_id" => "project/task"}}
    port = :sys.get_state(watcher).port

    # Daemon creation and disconnect events do not steal focus.
    send(
      watcher,
      {port,
       {:data,
        {:eol, Jason.encode!(owner_event("session:b", "block:b-chat", "client:app", "create"))}}}
    )

    send(
      watcher,
      {port,
       {:data,
        {:eol,
         Jason.encode!(owner_event("session:b", "block:b-chat", "client:app", "disconnect"))}}}
    )

    :sys.get_state(watcher)
    refute_receive {:selected, _}, 30

    # Switching sessions on Rex iOS claims ownership with reason: "take".
    send(
      watcher,
      {port,
       {:data,
        {:eol, Jason.encode!(owner_event("session:b", "block:b-page", "client:ios", "take"))}}}
    )

    assert_receive {:selected, %{"fiber_id" => "other/work", "origin" => "test-host"}}
  end

  test "initial owner sync routes on stream start and drops stale results after stop or live event",
       c do
    parent = self()
    silent_script = Path.join(c.tmp_dir, "silent.sh")
    File.write!(silent_script, "#!/bin/sh\nexec sleep 300\n")
    File.chmod!(silent_script, 0o700)

    initial_target = %{
      "fiber_id" => "project/task",
      "origin" => "test-host",
      "name" => "Task"
    }

    # 1. Routes when Listen turns on and initial owner probe resolves.
    {watcher, active, _pids} =
      watcher(c.tmp_dir, true,
        poll_ms: 60_000,
        command: fn -> {silent_script, []} end,
        initial_owner: fn _doc, _fibers -> initial_target end
      )

    assert_receive {:selected, ^initial_target}

    # 2. Stale result after Listen stops never applies.
    Agent.update(active, fn _ -> false end)
    send(watcher, :tick)
    :sys.get_state(watcher)

    :sys.replace_state(watcher, fn s ->
      %{
        s
        | initial_owner: fn _doc, _fibers ->
            send(parent, {:probe_started, self()})

            receive do
              :release -> initial_target
            end
          end
      }
    end)

    Agent.update(active, fn _ -> true end)
    send(watcher, :tick)
    assert_receive {:probe_started, probe_pid}

    Agent.update(active, fn _ -> false end)
    send(watcher, :tick)
    :sys.get_state(watcher)

    send(probe_pid, :release)
    :sys.get_state(watcher)
    refute_receive {:selected, _}, 30

    # 3. Stale initial probe result after a live event already arrived never overwrites it.
    other = %{
      "session_id" => "session:b",
      "window_id" => "window:b",
      "block_id" => "block:b-chat",
      "fiber" => "other/work",
      "family" => "other/work",
      "depth" => 0
    }

    doc = put_in(bindings(), ["bindings", "other"], other)

    all_fibers =
      fibers() ++
        [%{"id" => "other/work", "name" => "Work", "shuttle" => %{"host" => "test-host"}}]

    :sys.replace_state(watcher, fn s ->
      %{s | bindings: fn -> {:ok, doc} end, fibers: fn -> all_fibers end}
    end)

    Agent.update(active, fn _ -> true end)
    send(watcher, :tick)
    assert_receive {:probe_started, probe_pid2}
    port = :sys.get_state(watcher).port

    send(
      watcher,
      {port,
       {:data,
        {:eol, Jason.encode!(owner_event("session:b", "block:b-chat", "client:ios", "take"))}}}
    )

    assert_receive {:selected, %{"fiber_id" => "other/work"}}

    send(probe_pid2, :release)
    :sys.get_state(watcher)
    refute_receive {:selected, _}, 30
  end

  test "resolve_owned_target resolves unique app-owned fiber and rejects Desk, CLI and ambiguous ownership" do
    doc = %{
      "bindings" => %{
        "worker-a" => %{
          "session_id" => "session:a",
          "window_id" => "window:a",
          "block_id" => "block:a-chat",
          "page_block_id" => "block:a-page",
          "fiber" => "project/task",
          "family" => "project/task"
        },
        "worker-b" => %{
          "session_id" => "session:b",
          "window_id" => "window:b",
          "block_id" => "block:b-chat",
          "fiber" => "other/work",
          "family" => "other/work"
        }
      },
      "desk" => %{
        "session_id" => "session:desk",
        "window_id" => "window:desk",
        "page_block_id" => "block:desk"
      }
    }

    all_fibers =
      fibers() ++
        [%{"id" => "other/work", "name" => "Work", "shuttle" => %{"host" => "test-host"}}]

    app = %{
      "client_id" => "client:ios",
      "info" => %{"kind" => "app", "platform" => "ios"},
      "connection_state" => "connected"
    }

    disconnected_app = %{
      "client_id" => "client:old-ios",
      "info" => %{"kind" => "app", "platform" => "ios"},
      "connection_state" => "disconnected"
    }

    cli = %{
      "client_id" => "client:cli",
      "info" => %{"kind" => "cli", "platform" => "linux"},
      "connection_state" => "connected"
    }

    view_with = fn blocks -> %{"windows" => [%{"layers" => [%{"blocks" => blocks}]}]} end

    # Unique app-owned fiber (chat + page block + unrelated shell block in same window).
    views = %{
      "session:a" =>
        view_with.([
          %{"block_id" => "block:a-chat", "owner" => "client:ios"},
          %{"block_id" => "block:a-page", "owner" => "client:ios"},
          %{"block_id" => "block:extra-shell", "owner" => "client:ios"}
        ]),
      "session:b" => view_with.([%{"block_id" => "block:b-chat"}])
    }

    assert %{"fiber_id" => "project/task", "origin" => "test-host", "name" => "Task"} =
             RexFocus.resolve_owned_target([app, cli], views, doc, all_fibers)

    # Desk-only ownership returns nil.
    desk_views = %{
      "session:desk" => view_with.([%{"block_id" => "block:desk", "owner" => "client:ios"}]),
      "session:a" => view_with.([%{"block_id" => "block:a-chat"}])
    }

    assert nil == RexFocus.resolve_owned_target([app], desk_views, doc, all_fibers)

    # Active window wins over stale block ownership on inactive tabs in the same session.
    multi_tab_doc =
      put_in(doc, ["bindings", "worker-a2"], %{
        "session_id" => "session:a",
        "window_id" => "window:a2",
        "block_id" => "block:a2-chat",
        "fiber" => "other/work",
        "family" => "project/task"
      })

    multi_tab_views = %{
      "session:a" => %{
        "active_window_id" => "window:a2",
        "windows" => [
          %{
            "window_id" => "window:a",
            "layers" => [%{"blocks" => [%{"block_id" => "block:a-chat", "owner" => "client:ios"}]}]
          },
          %{
            "window_id" => "window:a2",
            "layers" => [
              %{"blocks" => [%{"block_id" => "block:a2-chat", "owner" => "client:ios"}]}
            ]
          }
        ]
      }
    }

    assert %{"fiber_id" => "other/work", "origin" => "test-host", "name" => "Work"} =
             RexFocus.resolve_owned_target([app], multi_tab_views, multi_tab_doc, all_fibers)

    # Ambiguous multi-fiber ownership across sessions returns nil.
    ambiguous_views = %{
      "session:a" => view_with.([%{"block_id" => "block:a-chat", "owner" => "client:ios"}]),
      "session:b" => view_with.([%{"block_id" => "block:b-chat", "owner" => "client:ios"}])
    }

    assert nil == RexFocus.resolve_owned_target([app], ambiguous_views, doc, all_fibers)

    # Non-app CLI owner and disconnected app clients are ignored.
    cli_views = %{
      "session:a" => view_with.([%{"block_id" => "block:a-chat", "owner" => "client:cli"}])
    }

    assert nil == RexFocus.resolve_owned_target([app, cli], cli_views, doc, all_fibers)

    disconnected_views = %{
      "session:a" => view_with.([%{"block_id" => "block:a-chat", "owner" => "client:old-ios"}])
    }

    assert nil ==
             RexFocus.resolve_owned_target(
               [disconnected_app, cli],
               disconnected_views,
               doc,
               all_fibers
             )
  end

  describe "a phone on another host" do
    setup do
      Shuttle.Test.Env.put_app_env(:terminal_backend, Shuttle.Terminal.Rex)
      :ok
    end

    test "a listening recorder on the event stream keeps its watch on the fleet; one off does not",
         c do
      parent = self()
      {watcher, active, _} = watcher(c.tmp_dir, true, renew: fn -> send(parent, :renewed) end)
      assert_receive :renewed
      # The watch lasts longer than many ticks.
      refute_receive :renewed, 150

      Agent.update(active, fn _ -> false end)
      send(watcher, :tick)
      :sys.get_state(watcher)
      refute_receive :renewed, 100
      Agent.update(active, fn _ -> true end)
      assert_receive :renewed
    end

    test "a watching host tells the recorder the thread its phone took, and moves nothing here",
         c do
      parent = self()

      {watcher, _, pids} =
        watcher(c.tmp_dir, false,
          phone_on?: fn sid -> sid == "session:a" end,
          initial_phone: nil,
          tell: fn recorder, target -> send(parent, {:told, recorder, target}) end
        )

      assert :sys.get_state(watcher).port == nil
      RexFocus.watch("hub", 60, watcher)
      assert_receive {:told, "hub", %{"fiber_id" => "project/task", "origin" => "test-host"}}
      refute_receive {:selected, _}, 30

      # The watch ends by itself and takes its stream with it.
      [pid] = read_pids(pids)
      RexFocus.watch("hub", 0, watcher)
      eventually(fn -> not alive?(pid) end)
      assert :sys.get_state(watcher).port == nil
    end

    test "a worker or desktop app moving a watching host's window tells the recorder nothing",
         c do
      parent = self()

      {watcher, _, _} =
        watcher(c.tmp_dir, false,
          phone_on?: fn sid -> send(parent, {:asked, sid}) && false end,
          initial_phone: nil,
          tell: fn _, target -> send(parent, {:told, target}) end
        )

      RexFocus.watch("hub", 60, watcher)
      assert_receive {:asked, "session:a"}
      refute_receive {:told, _}, 50
    end

    test "a worker opening a window cannot swallow the phone's own move", c do
      parent = self()

      other = %{"session_id" => "session:b", "window_id" => "window:b", "fiber" => "other/work"}
      doc = put_in(bindings(), ["bindings", "other"], other)
      work = %{"id" => "other/work", "name" => "Work", "shuttle" => %{"host" => "test-host"}}

      {watcher, _, _} =
        watcher(c.tmp_dir, false,
          bindings: fn -> {:ok, doc} end,
          fibers: fn -> [work | fibers()] end,
          phone_on?: fn sid ->
            send(parent, {:asked, sid, self()})
            receive do: (:answer -> sid == "session:a")
          end,
          initial_phone: nil,
          tell: fn _, target -> send(parent, {:told, target["fiber_id"]}) end
        )

      RexFocus.watch("hub", 60, watcher)
      assert_receive {:asked, "session:a", phone}
      port = :sys.get_state(watcher).port
      worker_window = Jason.encode!(event("session:b", "window:b"))
      send(watcher, {port, {:data, {:eol, worker_window}}})
      assert_receive {:asked, "session:b", worker}
      send(worker, :answer)
      send(phone, :answer)
      assert_receive {:told, "project/task"}
      refute_receive {:told, _}, 30
    end

    test "the recorder moves the voice only once the phone has left its own sessions", c do
      parent = self()
      {:ok, away} = Agent.start_link(fn -> false end)

      {watcher, active, _} =
        watcher(c.tmp_dir, true,
          renew: fn -> :ok end,
          phone_away?: fn -> send(parent, :checked) && Agent.get(away, & &1) end
        )

      assert_receive {:selected, %{"fiber_id" => "project/task"}}
      there = %{"fiber_id" => "far/work", "origin" => "far", "name" => "Far"}

      # Its old server can lag: the check waits for it to let go.
      RexFocus.phone_took(there, watcher)
      assert_receive :checked
      refute_receive {:selected, _}, 50
      Agent.update(away, fn _ -> true end)
      assert_receive {:selected, ^there}, 2_000

      # Coming back wins over a move still being checked.
      Agent.update(away, fn _ -> false end)
      RexFocus.phone_took(there, watcher)
      port = :sys.get_state(watcher).port
      send(watcher, {port, {:data, {:eol, Jason.encode!(event())}}})
      assert_receive {:selected, %{"fiber_id" => "project/task"}}
      Agent.update(away, fn _ -> true end)
      refute_receive {:selected, _}, 600

      Agent.update(active, fn _ -> false end)
      RexFocus.phone_took(there, watcher)
      refute_receive {:selected, _}, 50
    end
  end

  defmodule PhoneRunner do
    @moduledoc false
    def cmd(_bin, args, _opts) do
      reply = Shuttle.Env.app(:phone_rex, nil)

      cond do
        "client" in args -> {Jason.encode!(%{"clients" => reply.clients}), 0}
        "session.list" in args -> {Jason.encode!(%{"sessions" => sessions(reply)}), 0}
        "session.view" in args -> view(reply, args)
      end
    end

    defp sessions(reply), do: for({sid, _} <- reply.owners, do: %{"session_id" => sid})

    defp view(reply, args) do
      {_, owner} = Enum.find(reply.owners, fn {sid, _} -> sid in args end)
      block = %{"block_id" => "block:1", "owner" => owner}
      {Jason.encode!(%{"windows" => [%{"layers" => [%{"blocks" => [block]}]}]}), 0}
    end
  end

  test "only a connected phone counts as being on a session" do
    alias Shuttle.RexFocus.Phone
    Shuttle.Test.Env.put_env("SHUTTLE_REX_BIN", "/bin/sh")

    app = fn id, platform, state ->
      %{
        "client_id" => id,
        "info" => %{"kind" => "app", "platform" => platform},
        "connection_state" => state
      }
    end

    rex = fn clients, owners ->
      Shuttle.Test.Env.put_app_env(:phone_rex, %{clients: clients, owners: owners})
    end

    phone = app.("client:phone", "ios", "connected")
    desk = app.("client:desk", "macos", "connected")

    rex.([phone, desk], %{"session:a" => "client:phone", "session:b" => "client:desk"})
    assert Phone.on?("session:a", PhoneRunner)
    refute Phone.on?("session:b", PhoneRunner)
    refute Phone.away?(PhoneRunner)

    # Left open on a desktop elsewhere, a session is not where the phone is.
    rex.([phone, desk], %{"session:a" => nil, "session:b" => "client:desk"})
    assert Phone.away?(PhoneRunner)

    rex.([app.("client:phone", "ios", "lost")], %{"session:a" => "client:phone"})
    refute Phone.on?("session:a", PhoneRunner)
    assert Phone.away?(PhoneRunner)
  end

  defp watcher(root, enabled \\ true, overrides \\ []) do
    pids = Path.join(root, "pids")
    script = Path.join(root, "events.sh")
    event_file = Path.join(root, "event.json")
    File.write!(event_file, Jason.encode!(event()) <> "\n")

    File.write!(script, """
    #!/bin/sh
    echo $$ >> "$1"
    cat "$2"
    exec sleep 300
    """)

    File.chmod!(script, 0o700)
    active = start_supervised!({Agent, fn -> enabled end}, id: :active)
    parent = self()

    watcher =
      start_supervised!(
        {RexFocus,
         Keyword.merge(
           [
             name: nil,
             title: nil,
             front?: fn -> true end,
             front_events: fn -> nil end,
             poll_ms: 25,
             active?: fn -> Agent.get(active, & &1) end,
             slow_every: 1,
             command: fn -> {script, [pids, event_file]} end,
             bindings: fn -> {:ok, bindings()} end,
             fibers: &fibers/0,
             initial_owner: nil,
             renew: fn -> :ok end,
             target: fn target ->
               send(parent, {:selected, target})
               {:ok, %{}}
             end
           ],
           overrides
         )}
      )

    {watcher, active, pids}
  end

  defp read_pids(path),
    do: path |> File.read!() |> String.split() |> Enum.map(&String.to_integer/1)

  defp alive?(pid) do
    {_, status} = System.cmd("kill", ["-0", to_string(pid)], stderr_to_stdout: true)
    status == 0
  end

  defp eventually(check, attempts \\ 3_000)
  defp eventually(check, 0), do: assert(check.())

  defp eventually(check, attempts) do
    unless check.() do
      receive do
      after
        10 -> eventually(check, attempts - 1)
      end
    end
  end
end
