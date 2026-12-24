defmodule Shuttle.Terminal.RexTreeTest do
  use ExUnit.Case, async: true
  alias Shuttle.{Terminal, Rex, Test.Env, Test.FakeRex}
  alias Shuttle.Terminal.{RexBindings, RexTree}
  alias Shuttle.Terminal.Rex, as: Backend
  @moduletag :tmp_dir

  setup %{tmp_dir: dir} do
    Env.put_env("SHUTTLE_DATA_DIR", dir)
    Env.put_env("SHUTTLE_REX_BIN", "/bin/echo")
    Env.put_app_env(:fake_rex, start_supervised!({FakeRex, []}))
    Env.put_app_env(:terminal_backend, Backend)

    Shuttle.Test.RexFamilyStore.write(dir, [
      "work/design/rex",
      "work/design/rex/thread",
      "work/design/rex/thread/deep",
      "a/design/rex",
      "a/design/rex/thread"
    ])

    :ok
  end

  test "nested fixture orders tabs by path and counts constitutions, not live workers" do
    entries =
      for {path, suffix} <- [
            {"work/design/rex/thread/deep/leaf", ""},
            {"other/alone", ""},
            {"work/design/rex-other", ""},
            {"work/design/rex/thread", ""},
            {"work/design/rex", ""},
            {"work/design/rex/thread", " @remote-a"},
            {"work/design/rex/thread/deep", " @tmux"}
          ],
          do:
            Map.merge(
              RexTree.family(path, [
                %{"id" => "work/design/rex", "shuttle" => %{}},
                %{"id" => "work/design/rex/thread", "shuttle" => %{}},
                %{"id" => "work/design/rex/thread/deep", "shuttle" => %{}}
              ]),
              %{suffix: suffix, session_id: "session:family", window_id: path <> suffix}
            )

    assert Enum.map(
             RexTree.layout(entries, RexTree.names(Enum.map(entries, fn e -> e.fiber end))),
             &{&1.fiber, &1.label}
           ) == [
             {"other/alone", "alone"},
             {"work/design/rex", "rex"},
             {"work/design/rex/thread", "└ thread"},
             {"work/design/rex/thread", "└ thread @remote-a"},
             {"work/design/rex/thread/deep", "\u2003└ deep @tmux"},
             {"work/design/rex/thread/deep/leaf", "\u2003\u2003└ leaf"},
             {"work/design/rex-other", "rex-other"}
           ]

    assert [%{label: "leaf"}] =
             RexTree.layout(
               [%{fiber: "a/deep/leaf", session_id: "s"}],
               RexTree.names(["a/deep/leaf"])
             )
  end

  defmodule CachedPoller do
    use GenServer
    def start_link(entries), do: GenServer.start_link(__MODULE__, entries)

    def init(entries) do
      table = :ets.new(__MODULE__, [:set, :public])
      :ets.insert(table, {:thread_inputs, %{entries: entries}})
      :persistent_term.put({:shuttle_poller_published_state, self()}, table)
      {:ok, nil}
    end

    def terminate(_, _), do: :persistent_term.erase({:shuttle_poller_published_state, self()})
  end

  test "a family resolves from the Poller's cached Shuttle fibers, and from the stores for a fiber the cache lacks",
       %{tmp_dir: dir} do
    store = Path.join(dir, "family-store")

    cached =
      for {path, uid} <- [{"x/root", "U-ROOT"}, {"x/root/t", "U-T"}],
          do: %{fiber: %{"id" => path, "uid" => uid, "shuttle" => %{}}, felt_store: store}

    Env.put_server(Shuttle.Poller, start_supervised!({CachedPoller, cached}))

    # Nothing of x/ is on disk: only the cache knows it.
    assert {:ok, %{family: "x/root", depth: 1, uid: "U-T"}} = RexTree.resolve("x/root/t")

    assert {:ok, %{family: "work/design/rex", depth: 2}} =
             RexTree.resolve("work/design/rex/thread/deep")
  end

  test "worker and resume terminals resolve through their durable session identity" do
    uid = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
    session = "fork-session"

    records = [
      %{"fiber" => "work/source", "session" => "source-session", "uid" => uid},
      %{"fiber" => "work/fork", "session" => session, "uid" => uid}
    ]

    assert RexTree.fiber_for("worker-#{uid}-shuttle", records) == "work/fork"
    assert RexTree.fiber_for("resume-#{session}", records) == "work/fork"
    assert RexTree.fiber_for("unrelated", records) == nil
  end

  test "launch, claim and observed exit refresh only bound sessions; worker recovery labels survive" do
    FakeRex.sessions(%{
      "session:human" => %{
        label: "human",
        blocks: [%{"block_id" => "block:human", "label" => "human"}]
      }
    })

    assert :ok =
             Terminal.launch(FakeRex, "thread-worker", "/tmp", "sleep 30",
               fiber: "work/design/rex/thread"
             )

    assert :ok =
             Terminal.launch(FakeRex, "parent-worker", "/tmp", "sleep 30",
               fiber: "work/design/rex"
             )

    assert {:ok, doc} = RexBindings.read()
    parent = doc["bindings"]["parent-worker"]
    thread = doc["bindings"]["thread-worker"]
    assert {:ok, sessions} = Rex.sessions(FakeRex)
    assert parent["session_id"] == thread["session_id"]
    assert Enum.map(sessions, & &1["label"]) == ["human", "rex"]

    assert {:ok, [%{"label" => "rex"}, %{"label" => "└ thread"}]} =
             Rex.windows(FakeRex, parent["session_id"])

    assert [%{"label" => "thread-worker"}] =
             FakeRex.state().sessions[thread["session_id"]].blocks
             |> Enum.filter(&(&1["block_id"] == thread["block_id"]))
             |> Enum.map(&Map.take(&1, ["label"]))

    # Recovery uses block labels even after the display has become a tree.
    assert :ok = RexBindings.delete("thread-worker", thread)
    assert :present = Backend.probe(FakeRex, "thread-worker")
    assert :ok = RexBindings.put_fiber("thread-worker", "work/design/rex/thread")

    # Native claims address the worker block, not an arbitrary family sibling.
    assert :ok =
             Terminal.rename(FakeRex, parent["block_id"], "claimed-parent",
               fiber: "work/design/rex"
             )

    assert {:ok, [%{"label" => "rex"}, %{"label" => "└ thread"}]} =
             Rex.windows(FakeRex, parent["session_id"])

    assert [%{"label" => "claimed-parent"}] =
             FakeRex.state().sessions[parent["session_id"]].blocks
             |> Enum.filter(&(&1["block_id"] == parent["block_id"]))
             |> Enum.map(&Map.take(&1, ["label"]))

    before = FakeRex.calls()
    RexTree.refresh(FakeRex)

    refute Enum.any?(FakeRex.calls() -- before, fn {_, args, _} ->
             "session.set_label" in args or "session.move" in args
           end)

    # A natural exit leaves an empty Rex session until the backend observes it.
    FakeRex.sessions(
      Map.update!(FakeRex.state().sessions, parent["session_id"], fn s ->
        %{s | blocks: Enum.reject(s.blocks, &(&1["block_id"] == parent["block_id"]))}
      end)
    )

    assert :absent = Backend.probe(FakeRex, "claimed-parent")
    assert {:ok, sessions} = Rex.sessions(FakeRex)
    assert Enum.map(sessions, & &1["label"]) == ["human", "rex"]
    assert {:ok, [%{"label" => "└ thread"}]} = Rex.windows(FakeRex, thread["session_id"])

    refute Enum.any?(FakeRex.calls(), fn {_, args, _} ->
             "session:human" in args and
               Enum.any?(["session.move", "session.set_label", "session.destroy"], &(&1 in args))
           end)
  end

  test "listing workers observes Rex once without projecting the tree" do
    assert :ok = Terminal.launch(FakeRex, "worker", "/tmp", "sleep 30", fiber: "a/design/rex")
    before = FakeRex.calls()
    assert {:ok, _} = Terminal.list_workers(FakeRex)
    calls = FakeRex.calls() -- before
    assert Enum.count(calls, fn {_, argv, _} -> "session.list" in argv end) == 1

    refute Enum.any?(calls, fn {_, argv, _} ->
             "session.set_label" in argv or "session.move" in argv
           end)
  end

  test "unbound tmux workers and viewers do not scan Rex on status or locate" do
    tools = Path.join(Shuttle.data_dir(), "tools")
    File.mkdir_p!(tools)
    File.write!(Path.join(tools, "tmux"), "#!/bin/sh\nexit 0\n")
    File.chmod!(Path.join(tools, "tmux"), 0o755)
    Env.put_env("PATH", tools)
    FakeRex.reply("tmux", {"", 0})

    for name <- ["old-worker", "resume-session", "worker-01ARZ3NDEKTSV4RRFFQ69G5FAV-shuttle"],
        _ <- 1..3 do
      assert :alive = Terminal.status(FakeRex, name)
      assert Terminal.locate(FakeRex, name) == Terminal.Tmux
    end

    assert Enum.all?(FakeRex.calls(), fn {bin, _, _} -> bin == "tmux" end)
  end

  test "refresh resolves canonical terminal identity once and persists the fiber", %{tmp_dir: dir} do
    Env.put_env("SHUTTLE_SESSIONS_FILE", Path.join(dir, "sessions.jsonl"))
    tmux = "worker-01ARZ3NDEKTSV4RRFFQ69G5FAV-shuttle"

    Shuttle.SessionLedger.record(
      fiber: "work/fork",
      uid: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      session: "codex-session-42",
      tmux: tmux,
      harness: "codex",
      kind: :dispatch
    )

    assert :ok = Backend.launch(FakeRex, tmux, "/tmp", "worker.sh", [])
    RexTree.refresh(FakeRex)

    assert {:ok, %{"bindings" => %{^tmux => %{"fiber" => "work/fork"}}}} =
             RexBindings.read()

    File.rm!(Path.join(dir, "sessions.jsonl"))
    RexTree.refresh(FakeRex)
    assert {:ok, [%{"label" => "fork"}]} = Rex.sessions(FakeRex)
  end

  test "Rex I/O during refresh does not hold the bindings lock" do
    assert :ok = Terminal.launch(FakeRex, "worker", "/tmp", "sleep 30", fiber: "a/design/rex")
    parent = self()

    Env.put_app_env(:fake_rex_hook, fn
      "session.list" ->
        send(parent, {:projection_paused, self()})

        receive do
          :continue -> :ok
        after
          30_000 -> raise "projection barrier timed out"
        end

      _ ->
        :ok
    end)

    projection = Task.async(fn -> RexTree.refresh(FakeRex) end)
    assert_receive {:projection_paused, projector}
    update = Task.async(fn -> RexBindings.put_fiber("worker", "a/design/rex/thread") end)
    assert Task.yield(update, 10_000) == {:ok, :ok}
    send(projector, :continue)
    assert Task.await(projection, 30_000) == :ok
  end

  test "viewer bindings survive display drift and never reuse same-labelled unowned sessions" do
    label = "worker@remote-a"

    FakeRex.sessions(%{
      "session:human" => %{label: label, blocks: [%{"block_id" => "block:human"}]}
    })

    assert {:ok, sid} =
             Backend.viewer(FakeRex, label, ["sleep", "30"], fiber: "a/design/rex/thread")

    assert :ok = Terminal.launch(FakeRex, "parent", "/tmp", "sleep 30", fiber: "a/design/rex")
    assert {:ok, sessions} = Rex.sessions(FakeRex)
    assert Enum.map(sessions, & &1["label"]) == [label, "rex"]

    assert {:ok, [%{"label" => "rex"}, %{"label" => "└ thread @remote-a"}]} =
             Rex.windows(FakeRex, sid)

    assert {:ok, ^sid} =
             Backend.viewer(FakeRex, label, ["sleep", "30"], fiber: "a/design/rex/thread")

    assert Enum.count(FakeRex.calls(), fn {_, args, _} -> "session.create" in args end) == 1
    assert FakeRex.state().sessions["session:human"].label == label
    assert :ok = Terminal.close(FakeRex, "parent")
    assert FakeRex.state().sessions[sid].label == "rex"
    assert {:ok, [%{"label" => "└ thread @remote-a"}]} = Rex.windows(FakeRex, sid)
  end

  describe "names" do
    use ExUnitProperties

    property "are unique among live paths, end the path they name, and keep a generic leaf only for want of another" do
      segment = member_of(~w(orchestrator shapes psf unions x))
      path = map(list_of(segment, min_length: 1, max_length: 4), &Enum.join(&1, "/"))

      check all(paths <- uniq_list_of(path, max_length: 12, max_tries: 100)) do
        names = RexTree.names(paths)
        assert Enum.sort(Map.keys(names)) == Enum.sort(paths)
        assert length(Enum.uniq(Map.values(names))) == length(paths)
        for {path, name} <- names, do: assert(name in RexTree.readings(path))
      end
    end

    test "take from the path what tells them apart" do
      assert RexTree.names([
               "unions",
               "unions/shapes/orchestrator",
               "unions/3x2pt/orchestrator",
               "unions/detection",
               "unions/detection/orchestrator",
               "unions/detection/judge",
               "unions/psf/judge"
             ]) == %{
               "unions" => "unions",
               "unions/shapes/orchestrator" => "shapes",
               "unions/3x2pt/orchestrator" => "3x2pt",
               "unions/detection" => "detection",
               "unions/detection/orchestrator" => "detection/orchestrator",
               "unions/detection/judge" => "detection/judge",
               "unions/psf/judge" => "psf/judge"
             }
    end
  end

  describe "a sweep of a live family" do
    @root_uid "01ARZ3NDEKTSV4RRFFQ69G5FA0"
    @judge_uid "01ARZ3NDEKTSV4RRFFQ69G5FA1"
    @twin_uid "01ARZ3NDEKTSV4RRFFQ69G5FA2"

    setup %{tmp_dir: dir} do
      Env.put_app_env(:rex_runner, FakeRex)
      Env.put_app_env(:own_host_id, "test-host")
      host = Path.join(dir, "host.json")
      Env.put_env("SHUTTLE_HOST_CONFIG_FILE", host)
      %{host: host}
    end

    defp tree(dir, paths) do
      entries =
        for {uid, path} <- paths do
          fiber = %{
            "id" => path,
            "uid" => uid,
            "slug" => path,
            "status" => "active",
            "shuttle" => %{"host" => "test-host", "kind" => "oneshot"}
          }

          %{fiber: fiber, felt_store: Path.join(dir, "family-store")}
        end

      stop_supervised(CachedPoller)
      Env.put_server(Shuttle.Poller, start_supervised!({CachedPoller, entries}))
    end

    defp sweep do
      Shuttle.RexView.handle_info(:reconcile_pages, %{
        every_ms: 60_000,
        grace_ms: 1_800_000,
        behind: %{},
        reconcile_queued: false,
        pages: :ok
      })
    end

    defp tabs(sid) do
      {:ok, windows} = Rex.windows(FakeRex, sid)
      Map.new(windows, &{&1["label"], &1["window_id"]})
    end

    for pages <- [true, false] do
      test "renames tabs with their fibers and leaves a person's names (pages #{pages})", ctx do
        File.write!(
          ctx.host,
          ~s({"terminal":"rex","pages":{"enabled":#{unquote(pages)},"base":"http://hub.test"}})
        )

        tree(ctx.tmp_dir, [
          {@root_uid, "sky"},
          {@judge_uid, "sky/psf/judge"},
          {@twin_uid, "sky/shapes/judge"}
        ])

        for {uid, path} <- [
              {@root_uid, "sky"},
              {@judge_uid, "sky/psf/judge"},
              {@twin_uid, "sky/shapes/judge"}
            ] do
          name = "#{Path.basename(path)}-#{uid}-shuttle"
          assert :ok = Terminal.launch(FakeRex, name, "/tmp", "sleep 30", fiber: path)
        end

        sweep()
        {:ok, doc} = RexBindings.read()
        sid = doc["families"]["sky"]

        assert %{"sky" => _, "└ psf/judge" => judge, "└ shapes/judge" => twin} = tabs(sid)

        # The judge is renamed and the whole family's root with it.
        tree(ctx.tmp_dir, [
          {@root_uid, "heavens"},
          {@judge_uid, "heavens/psf/weigh"},
          {@twin_uid, "heavens/shapes/judge"}
        ])

        sweep()
        assert %{"heavens" => _, "└ weigh" => ^judge, "└ judge" => ^twin} = tabs(sid)
        assert {:ok, [%{"session_id" => ^sid, "label" => "heavens"}]} = Rex.sessions(FakeRex)

        block_labels = Enum.map(FakeRex.state().sessions[sid].blocks, & &1["label"])
        assert "judge-#{@judge_uid}-shuttle" in block_labels

        # Nothing left to do.
        before = length(FakeRex.calls())
        sweep()

        refute Enum.any?(Enum.drop(FakeRex.calls(), before), fn {_, args, _} ->
                 Enum.any?(args, &String.starts_with?(&1, ["session.set", "session.create"]))
               end)

        # A person names the tab; a later rename leaves it, and clearing gives it back.
        label =
          &Rex.call(FakeRex, "session.set_window_label", %{"window_id" => judge, "label" => &1},
            session: sid
          )

        label.("my judge")
        sweep()

        moved = [
          {@root_uid, "heavens"},
          {@judge_uid, "heavens/psf/measure"},
          {@twin_uid, "heavens/shapes/measure"}
        ]

        tree(ctx.tmp_dir, moved)
        sweep()
        RexTree.refresh(FakeRex)
        assert %{"my judge" => ^judge, "└ shapes/measure" => ^twin} = tabs(sid)

        {:ok, doc} = RexBindings.read()

        fibers =
          for {uid, path} <- moved,
              do: %{"uid" => uid, "id" => path, "shuttle" => %{"host" => "h"}}

        assert %{"fiber_id" => @judge_uid} =
                 Shuttle.RexFocus.title_target("my judge - heavens", doc, fibers, "h")

        label.("Window 89abcdef")
        RexTree.refresh(FakeRex)
        sweep()
        assert %{"└ psf/measure" => ^judge} = tabs(sid)
      end
    end
  end
end
