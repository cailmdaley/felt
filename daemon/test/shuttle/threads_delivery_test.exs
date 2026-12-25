defmodule Shuttle.ThreadsDeliveryTest do
  # Thread results: supersession, owner validation and delivery.
  use Shuttle.Test.ThreadsCase, async: true

  test "waking context for a fiber with no live worker keeps its wish", %{
    store: store,
    data: data
  } do
    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    hub = Enum.find(entries, &(Threads.address(&1.fiber) == "hub"))
    assert {:ok, :queued} = Shuttle.Delivery.context(hub, "A result", "wish-result", wake: true)
    [path] = Path.wildcard(Path.join(data, "mailboxes/fiber/*/pending/*.json"))

    assert %{
             "wishes" => %{"turn" => "ask", "if_costly" => "hold"},
             "request" => %{"wake" => false}
           } =
             path |> File.read!() |> Jason.decode!()

    refute File.exists?(Path.join(Path.dirname(Path.dirname(path)), "batches"))
  end

  test "a fiber's waiting count is its inbox's undelivered context and its routed results",
       %{store: store} do
    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    hub = Enum.find(entries, &(Threads.address(&1.fiber) == "hub"))
    uid = hub.fiber["uid"]

    routing = fn -> Enum.map(Shuttle.Test.InboxPublications.pending(), &elem(&1, 1)) end
    assert Threads.pending_results(entries, "test-host", routing.()) == {%{}, %{}}

    for {id, text} <- [{"m-1", "one"}, {"m-2", "two"}, {"m-2", "two"}],
        do: assert({:ok, :queued} = Shuttle.Delivery.context(hub, text, id))

    Shuttle.Test.InboxPublications.capture([
      {"thread-unsent",
       %{
         "owner" => "test-host",
         "store" => store,
         "parent_uid" => uid,
         "text" => "t",
         "wake" => false
       }}
    ])

    assert Threads.pending_results(entries, "test-host", routing.()) == {%{uid => 3}, %{}}
    assert Threads.pending_results(entries, "another-host", routing.()) == {%{}, %{}}
  end

  test "superseded close and ask publications are dropped after publisher restart", %{
    store: store
  } do
    alias Shuttle.Test.StubPostClient
    StubPostClient.start!()
    Env.put_app_env(:write_forward_client, StubPostClient)
    remotes = Path.join(store, "remotes.json")

    File.write!(
      remotes,
      Jason.encode!(%{
        defaults: %{discover: false},
        remotes: [%{name: "parent-host", url: "http://127.0.0.1:43210"}]
      })
    )

    Env.put_env("SHUTTLE_REMOTES_FILE", remotes)
    Env.put_app_env(:remotes, [%{name: "parent-host", port: 43210}])
    parent_path = Path.join(store, ".felt/hub/hub.md")

    File.write!(
      parent_path,
      File.read!(parent_path) |> String.replace("host: test-host", "host: parent-host")
    )

    for {verb, args, clear} <- [
          {"close", [], ["reopen", "hub/child", "--local"]},
          {"ask", ["Keep this question"], ["ask", "hub/child", "--clear"]}
        ] do
      StubPostClient.set_response({:error, :unavailable})

      assert {:ok, _} =
               CLI.run_in_store(
                 store,
                 [verb, "hub/child" | args] ++ if(verb == "close", do: ["--local"], else: [])
               )

      assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
      parent = Enum.find(entries, &(Threads.address(&1.fiber) == "hub"))
      StubPostClient.set_get_response({:ok, 200, Jason.encode!(%{fibers: [parent]})})
      Threads.deliver_results(entries, "test-host")
      assert StubPostClient.last() != nil
      assert {:ok, _} = CLI.run_in_store(store, clear)

      assert {:ok, _} =
               CLI.run_in_store(store, [
                 "set-outcome",
                 "hub/child",
                 "--outcome",
                 "Changed after publication",
                 "--local"
               ])

      assert {:ok, %{fibers: cleared}} = FiberDocuments.list(felt_stores: [store])
      StubPostClient.set_response({:ok, 202, ~s({"queued":true,"delivery":"context"})})
      # A new publisher process has no memory of the observed close or ask.
      StubPostClient.set_get_response({:ok, 200, Jason.encode!(%{fibers: [parent]})})
      Agent.update(Env.server!(StubPostClient), &Map.put(&1, :last, nil))
      task = Task.async(fn -> Threads.deliver_results(cleared, "test-host") end)
      Task.await(task, 30_000)
      assert StubPostClient.last() == nil
      assert Shuttle.Test.InboxPublications.pending() == []
      Agent.update(Env.server!(StubPostClient), &Map.put(&1, :last, nil))
      Threads.deliver_results(entries, "test-host")
      assert StubPostClient.last() == nil
    end
  end

  for initial_host <- ["test-host", "parent-host"] do
    @tag initial_host: initial_host
    test "pending result follows intended parent UID through rename, nest and host move from #{initial_host}",
         %{store: store, initial_host: initial_host} do
      alias Shuttle.Test.StubPostClient
      StubPostClient.start!()
      Env.put_app_env(:write_forward_client, StubPostClient)
      remotes = Path.join(store, "remotes.json")

      File.write!(
        remotes,
        Jason.encode!(%{
          defaults: %{discover: false},
          remotes: [
            %{name: "parent-host", url: "http://127.0.0.1:43210"},
            %{name: "new-host", url: "http://127.0.0.1:43211"}
          ]
        })
      )

      Env.put_env("SHUTTLE_REMOTES_FILE", remotes)

      Env.put_app_env(:remotes, [
        %{name: "parent-host", port: 43210},
        %{name: "new-host", port: 43211}
      ])

      parent_path = Path.join(store, ".felt/hub/hub.md")

      File.write!(
        parent_path,
        String.replace(File.read!(parent_path), "host: test-host", "host: #{initial_host}")
      )

      assert {:ok, _} = CLI.run_in_store(store, ["ask", "hub/child", "Keep the original text"])
      assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
      parent = Enum.find(entries, &(Threads.address(&1.fiber) == "hub"))
      uid = parent.fiber["uid"]
      assert is_binary(uid) and uid != Threads.address(parent.fiber)
      StubPostClient.set_response({:error, :unavailable})
      Env.put_app_env(:felt_runner, FailingMailboxRunner)
      Threads.deliver_results(entries, "test-host")
      Env.put_app_env(:felt_runner, Shuttle.Runner.Default)
      assert [{message_id, record}] = Shuttle.Test.InboxPublications.pending()
      assert {:ok, _} = CLI.run_felt(["-C", store, "add", "elsewhere", "Elsewhere"])
      assert {:ok, _} = CLI.run_felt(["-C", store, "nest", "hub/child", "elsewhere"])
      assert {:ok, _} = CLI.run_felt(["-C", store, "add", "group", "Group"])
      File.rename!(Path.join(store, ".felt/hub/hub.md"), Path.join(store, ".felt/hub/renamed.md"))
      File.rename!(Path.join(store, ".felt/hub"), Path.join(store, ".felt/renamed"))
      assert {:ok, _} = CLI.run_felt(["-C", store, "nest", "renamed", "group"])
      path = Path.join(store, ".felt/group/renamed/renamed.md")

      File.write!(
        path,
        String.replace(File.read!(path), "host: #{initial_host}", "host: new-host")
      )

      bytes = File.read!(path)
      File.rm!(path)
      Agent.update(Env.server!(StubPostClient), &Map.put(&1, :last, nil))
      assert [^record] = Threads.route_results()
      assert StubPostClient.last() == nil
      assert [{^message_id, ^record}] = Shuttle.Test.InboxPublications.pending()
      File.write!(path, bytes)
      assert {:ok, %{fibers: moved}} = FiberDocuments.list(felt_stores: [store])
      moved_parent = Enum.find(moved, &(&1.fiber["uid"] == uid))
      StubPostClient.set_get_response({:ok, 200, Jason.encode!(%{fibers: [moved_parent]})})
      StubPostClient.set_response({:ok, 202, ~s({"queued":true,"delivery":"context"})})
      # New publisher process: no in-memory placement or publication state.
      Task.async(fn -> Threads.route_results() end) |> Task.await(30_000)
      assert %{url: url, body: body} = StubPostClient.last()
      assert url =~ "43211"

      assert %{
               "fiber_id" => ^uid,
               "message_id" => ^message_id,
               "text" => "thread hub/child asked: Keep the original text"
             } = Jason.decode!(body)

      assert Shuttle.Test.InboxPublications.pending() == []
    end
  end

  test "for the orchestrator that asked, a close wakes, a quiet close supplies context, and an ask wakes, across retry and restart",
       %{store: store} do
    alias Shuttle.Test.StubPostClient
    StubPostClient.start!()
    Env.put_app_env(:write_forward_client, StubPostClient)
    Env.put_app_env(:remotes, [%{name: "parent-host", port: 43210}])
    path = Path.join(store, ".felt/hub/hub.md")
    File.write!(path, String.replace(File.read!(path), "host: test-host", "host: parent-host"))

    asked_by(store, "shuttle://parent-host/claude/11111111-1111-4111-8111-111111111111", :hub)

    for {verb, args, expected_wake} <- [
          {"close", ["--quiet", "--local"], false},
          {"ask", ["Needs a decision"], true},
          {"close", ["--local"], true}
        ] do
      assert {:ok, _} = CLI.run_in_store(store, ["reopen", "hub/child", "--local"])
      StubPostClient.set_response({:error, :unavailable})
      assert {:ok, _} = CLI.run_in_store(store, [verb, "hub/child" | args])
      assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
      parent = Enum.find(entries, &(Threads.address(&1.fiber) == "hub"))
      StubPostClient.set_get_response({:ok, 200, Jason.encode!(%{fibers: [parent]})})
      Threads.deliver_results(entries, "test-host")
      assert [{id, record}] = Shuttle.Test.InboxPublications.pending()
      assert record["wake"] == expected_wake
      original = StubPostClient.last().body |> Jason.decode!()
      assert original["wake"] == expected_wake
      StubPostClient.set_response({:ok, 202, ~s({"queued":true,"delivery":"context"})})

      Task.async(fn ->
        Shuttle.Inbox.boot_baseline()
        Threads.route_results()
      end)
      |> Task.await(30_000)

      assert StubPostClient.last().body |> Jason.decode!() == original
      assert original["message_id"] == id
      assert Shuttle.Test.InboxPublications.pending() == []
    end
  end

  test "fresh validation rejects archived closes and stale captures and replaced asks", %{
    store: store
  } do
    for {verb, args, supersede} <- [
          {"close", ["--local"], ["reopen", "hub/child", "--local"]},
          {"ask", ["First question"], ["ask", "hub/child", "Second question"]},
          {"close", ["--local"], ["close", "hub/child", "--tempered=true", "--local"]}
        ] do
      assert {:ok, _} = CLI.run_in_store(store, ["reopen", "hub/child", "--local"])
      assert {:ok, _} = CLI.run_in_store(store, [verb, "hub/child" | args])
      assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
      Threads.capture_results(entries, "test-host")
      [{id, record}] = Shuttle.Test.InboxPublications.pending()
      params = %{"signal" => record["signal"], "message_id" => id, "text" => record["text"]}
      assert {:ok, true} = Threads.signal_current(params, felt_stores: [store])

      assert %{"current" => true} =
               api_conn() |> post("/api/v1/thread-signals/current", params) |> json_response(200)

      assert {:ok, true} =
               Threads.signal_current(Map.delete(params, "signal"), felt_stores: [store])

      assert {:ok, _} = CLI.run_in_store(store, supersede)
      assert {:ok, false} = Threads.signal_current(params, felt_stores: [store])

      assert %{"current" => false} =
               api_conn() |> post("/api/v1/thread-signals/current", params) |> json_response(200)

      assert {:ok, false} =
               Threads.signal_current(Map.delete(params, "signal"), felt_stores: [store])

      # An old poll snapshot must not republish after the current document changed.
      Threads.deliver_results(entries, "test-host")
      assert Shuttle.Test.InboxPublications.pending() == []
    end
  end

  test "a handoff notice survives dispatch; later handoff, rest and close supersede it", %{
    store: store
  } do
    for superseding <- ["handoff", "rest", "close"] do
      assert {:ok, _} = CLI.run_in_store(store, ["reopen", "hub/child", "--local"])
      assert {:ok, _} = CLI.run_in_store(store, ["handoff", "hub/child"])
      assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
      Threads.capture_results(entries, "test-host")
      child = Enum.find(entries, &(Threads.address(&1.fiber) == "hub/child"))
      stamp = get_in(child.fiber, ["shuttle", "runtime", "handed_off_at"])

      [{id, record} | _] =
        Enum.filter(Shuttle.Test.InboxPublications.pending(), fn {_id, record} ->
          get_in(record, ["signal", "verb"]) == "handed off" and
            get_in(record, ["signal", "stamp"]) == stamp
        end)

      params = %{"signal" => record["signal"], "message_id" => id, "text" => record["text"]}
      assert {:ok, true} = Threads.signal_current(params, felt_stores: [store])

      later = DateTime.utc_now() |> DateTime.add(5, :second) |> DateTime.to_iso8601()

      assert {:ok, _} =
               CLI.run_in_store(store, ["mark-runtime", "hub/child", "--dispatched-at", later])

      assert {:ok, true} = Threads.signal_current(params, felt_stores: [store])

      args =
        if superseding == "handoff",
          do: [superseding, "hub/child"],
          else: [superseding, "hub/child", "--local"]

      assert {:ok, _} = CLI.run_in_store(store, args)
      assert {:ok, false} = Threads.signal_current(params, felt_stores: [store])

      if superseding in ["rest", "close"] do
        assert {:ok, _} =
                 CLI.run_in_store(store, [
                   "mark-runtime",
                   "hub/child",
                   "--thread-exit-verb",
                   ""
                 ])

        assert {:ok, _} = CLI.run_in_store(store, ["reopen", "hub/child", "--local"])
        assert {:ok, false} = Threads.signal_current(params, felt_stores: [store])
      end
    end
  end

  test "a second close after rearming publishes a new signal", %{store: store} do
    assert {:ok, _} = CLI.run_in_store(store, ["reopen", "hub/child", "--local"])
    assert {:ok, _} = CLI.run_in_store(store, ["close", "hub/child", "--local"])
    assert {:ok, %{fibers: first_entries}} = FiberDocuments.list(felt_stores: [store])
    Threads.capture_results(first_entries, "test-host")
    [{first_id, _}] = Shuttle.Test.InboxPublications.pending()
    Threads.route_results()
    assert Shuttle.Test.InboxPublications.pending() == []

    assert {:ok, _} = CLI.run_in_store(store, ["reopen", "hub/child", "--local"])
    assert {:ok, _} = CLI.run_in_store(store, ["close", "hub/child", "--local"])
    assert {:ok, %{fibers: second_entries}} = FiberDocuments.list(felt_stores: [store])
    Threads.capture_results(second_entries, "test-host")

    assert [{second_id, %{"signal" => %{"verb" => "closed"}}}] =
             Enum.reject(Shuttle.Test.InboxPublications.pending(), fn {id, _} ->
               id == first_id
             end)

    refute second_id == first_id

    Threads.route_results()
    assert Shuttle.Test.InboxPublications.pending() == []
  end

  test "validation follows the child's owner and keeps unavailable signals pending", %{
    store: store
  } do
    alias Shuttle.Test.StubPostClient
    StubPostClient.start!()
    Env.put_app_env(:write_forward_client, StubPostClient)
    Env.put_app_env(:remotes, [%{name: "child-host", port: 43210}])
    assert {:ok, _} = CLI.run_in_store(store, ["close", "hub/child", "--local"])
    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    Threads.capture_results(entries, "test-host")
    [{id, record}] = Shuttle.Test.InboxPublications.pending()
    child = Path.join(store, ".felt/hub/child/child.md")
    File.write!(child, String.replace(File.read!(child), "host: test-host", "host: child-host"))
    params = %{"signal" => record["signal"], "message_id" => id, "text" => record["text"]}
    StubPostClient.set_response({:error, :unavailable})
    assert {:error, _} = Threads.signal_current(params, felt_stores: [store])
    Threads.route_results()
    assert [{^id, pending_record}] = Shuttle.Test.InboxPublications.pending()
    assert pending_record["parent_uid"] == record["parent_uid"]
    assert pending_record["text"] == record["text"]
    refute Map.has_key?(pending_record, "parent_unresolved")
    StubPostClient.set_response({:ok, 200, ~s({"current":false})})
    assert {:ok, false} = Threads.signal_current(params, felt_stores: [store])
    assert %{url: url} = StubPostClient.last()
    assert url =~ "/api/v1/thread-signals/current"
    Threads.route_results()
    assert Shuttle.Test.InboxPublications.pending() == []
  end

  test "a missing mirror validates at the captured owner without a forwarding loop", %{
    store: store
  } do
    alias Shuttle.Test.StubPostClient
    StubPostClient.start!()
    Env.put_app_env(:write_forward_client, StubPostClient)
    Env.put_app_env(:remotes, [%{name: "child-host", port: 43210}])
    StubPostClient.set_response({:ok, 200, ~s({"current":true})})

    params = %{
      "signal" => %{
        "uid" => "missing-child",
        "verb" => "asked",
        "stamp" => "2026-10-30T00:00:00Z",
        "owner" => "child-host"
      },
      "message_id" => "thread-pending",
      "text" => "thread hub/new asked: Decide"
    }

    assert {:ok, true} = Threads.signal_current(params, felt_stores: [store])
    assert %{body: body} = StubPostClient.last()
    assert Jason.decode!(body) == Map.put(params, "forwarded", true)
    Agent.update(Env.server!(StubPostClient), &Map.put(&1, :last, nil))

    assert {:ok, false} =
             Threads.signal_current(Map.put(params, "forwarded", true), felt_stores: [store])

    assert StubPostClient.last() == nil
  end

  test "an old owner validation endpoint returning 404 delivers unvalidated", %{store: store} do
    alias Shuttle.Test.StubPostClient
    StubPostClient.start!()
    Env.put_app_env(:write_forward_client, StubPostClient)
    Env.put_app_env(:remotes, [%{name: "child-host", port: 43210}])
    assert {:ok, _} = CLI.run_in_store(store, ["close", "hub/child", "--local"])
    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    Threads.capture_results(entries, "test-host")
    [{id, record}] = Shuttle.Test.InboxPublications.pending()
    child = Path.join(store, ".felt/hub/child/child.md")
    File.write!(child, String.replace(File.read!(child), "host: test-host", "host: child-host"))
    StubPostClient.set_response({:ok, 404, "not found"})
    params = %{"signal" => record["signal"], "message_id" => id, "text" => record["text"]}

    assert {:ok, true} = Threads.signal_current(params, felt_stores: [store])
  end

  test "a legacy notice with no owner or local mirror is delivered unvalidated", %{store: store} do
    params = %{
      "text" => "thread hub/not-yet-synced closed: done",
      "message_id" => "thread-legacy"
    }

    assert {:ok, true} = Threads.signal_current(params, felt_stores: [store])

    ownerless = %{
      "signal" => %{"uid" => "not-yet-synced-uid", "verb" => "closed", "stamp" => "old"},
      "text" => params["text"],
      "message_id" => params["message_id"]
    }

    assert {:ok, true} = Threads.signal_current(ownerless, felt_stores: [store])
  end

  test "a legacy slug collision across stores is not validated against the first store", %{
    store: store
  } do
    second = store <> "-collision"
    File.mkdir_p!(second)
    File.cp_r!(Path.join(store, ".felt"), Path.join(second, ".felt"))
    on_exit(fn -> File.rm_rf(second) end)

    params = %{
      "text" => "thread hub/child closed: old result",
      "message_id" => "thread-legacy-collision"
    }

    assert {:ok, true} = Threads.signal_current(params, felt_stores: [store, second])
  end

  test "results reach only the nearest orchestrator and never propagate automatically", %{
    store: store,
    data: data
  } do
    assert {:ok, _} =
             CLI.run_in_store(store, [
               "thread",
               "hub/child",
               "Deep work",
               "--slug",
               "deep",
               "--disabled"
             ])

    assert {:ok, _} = CLI.run_in_store(store, ["close", "hub/child/deep", "--local"])
    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    parent = Enum.find(entries, &(Threads.address(&1.fiber) == "hub/child"))
    Threads.capture_results(entries, "test-host")
    assert [{_, %{"parent_uid" => uid}}] = Shuttle.Test.InboxPublications.pending()
    assert uid == parent.fiber["uid"]
    Threads.deliver_results(entries, "test-host")

    assert [
             %{
               "request" => %{
                 "text" =>
                   "thread hub/child/deep closed:  (the verdict is yours: temper, discard, or shuttle close hub/child/deep --review \"<why>\")"
               }
             }
           ] = pending(data)

    # Repeated delivery/polling does not manufacture a result for the hub.
    Threads.deliver_results(entries, "test-host")
    assert length(pending(data)) == 1
    assert Shuttle.Test.InboxPublications.pending() == []
    assert {:ok, %{fibers: latest}} = FiberDocuments.list(felt_stores: [store])
    child = Enum.find(latest, &(Threads.address(&1.fiber) == "hub/child"))
    assert child.fiber["status"] == "open"
    refute Map.has_key?(child.fiber, "closed_at")
  end

  test "a result resolved past its archived asking parent wakes the asking session, not the orchestrator",
       %{store: store, data: data} do
    assert {:ok, _} = CLI.run_felt(["-C", store, "edit", "hub", "-s", "active"])
    Env.put_server(Shuttle.Poller, start_supervised!({AdmissionProbe, self()}))

    assert {:ok, _} =
             CLI.run_in_store(store, [
               "thread",
               "hub/child",
               "Leaf",
               "--slug",
               "leaf",
               "--disabled"
             ])

    assert {:ok, %{fibers: before}} = FiberDocuments.list(felt_stores: [store])
    child = Enum.find(before, &(Threads.address(&1.fiber) == "hub/child"))
    hub = Enum.find(before, &(Threads.address(&1.fiber) == "hub"))
    session = "shuttle://test-host/claude/11111111-1111-4111-8111-111111111111"
    path = Path.join(store, ".felt/hub/child/leaf/leaf.md")

    File.write!(
      path,
      String.replace(
        File.read!(path),
        "        name: Investigate\n",
        "        name: Investigate\n        asked_by:\n            session: #{session}\n            fiber: #{child.fiber["uid"]}\n"
      )
    )

    assert {:ok, _} =
             CLI.run_in_store(store, ["close", "hub/child", "--tempered=true", "--local"])

    assert {:ok, _} = CLI.run_in_store(store, ["close", "hub/child/leaf", "--local"])
    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    Threads.capture_results(entries, "test-host")
    Threads.route_results(entries)

    assert [leaf] =
             Enum.filter(
               pending(data),
               &String.starts_with?(&1["request"]["text"], "thread hub/child/leaf closed:")
             )

    assert leaf["wishes"]["turn"] == "none"
    key = Shuttle.Delivery.context_key(hub)
    assert {:ok, out} = CLI.run(["inbox", "pending", "--waking", key])
    assert Jason.decode!(out)[key] == 0

    assert [{id, %{"session" => ^session, "text" => "thread hub/child/leaf closed:" <> _}}] =
             Enum.filter(
               Shuttle.Test.InboxPublications.pending(),
               &String.ends_with?(elem(&1, 0), "-asker")
             )

    assert id == leaf["request"]["message_id"] <> "-asker"
    Threads.deliver_results(entries, "test-host")
    hub_uid = hub.fiber["uid"]
    refute_receive {:flush_reached_admission, ^hub_uid}, 200
  end

  # A remote owner that holds every forward until the test releases it.
  defmodule SlowRemote do
    def get(_url, _timeout),
      do: {:ok, 200, Jason.encode!(%{fibers: [Shuttle.Env.app(:probe_remote_parent)]})}

    def get_file(url, timeout) do
      {:ok, status, body} = __MODULE__.get(url, timeout)
      {:ok, status, "application/json", body}
    end

    def post(_url, _body, _type, _timeout) do
      send(Shuttle.Env.app(:probe_owner), {:remote_blocked, self()})

      receive do
        :release_remote -> {:error, :timeout}
      end
    end
  end

  # `peer` owns the fiber `remote-parent`, behind `SlowRemote`.
  defp slow_peer!(store) do
    Env.put_app_env(:probe_owner, self())

    Env.put_app_env(:probe_remote_parent, %{
      felt_store: "/remote",
      fiber: %{"id" => "remote", "uid" => "remote-parent", "shuttle" => %{"host" => "peer"}}
    })

    Env.put_app_env(:write_forward_client, SlowRemote)
    Env.put_app_env(:remotes, [%{name: "peer", port: 43210}])
    remotes = Path.join(store, "remotes.json")

    File.write!(
      remotes,
      Jason.encode!(%{
        defaults: %{discover: false},
        remotes: [%{name: "peer", url: "http://127.0.0.1:43210"}]
      })
    )

    Env.put_env("SHUTTLE_REMOTES_FILE", remotes)
  end

  test "a placed local wake is consumed before a later slow remote handoff", %{store: store} do
    assert {:ok, _} = CLI.run_felt(["-C", store, "edit", "hub", "-s", "active"])
    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    parent = Enum.find(entries, &(Threads.address(&1.fiber) == "hub"))
    Env.put_server(Shuttle.Poller, start_supervised!({AdmissionProbe, self()}))

    slow_peer!(store)
    stamp = DateTime.to_iso8601(DateTime.utc_now())

    Shuttle.Test.InboxPublications.capture([
      {"local-first",
       %{
         "store" => store,
         "parent_uid" => parent.fiber["uid"],
         "parent_host" => "test-host",
         "text" => "local",
         "wake" => true,
         "retained_at" => stamp
       }},
      {"remote-second",
       %{
         "store" => store,
         "parent_uid" => "remote-parent",
         "parent_host" => "peer",
         "text" => "remote",
         "retained_at" => stamp
       }}
    ])

    task = Task.async(fn -> Threads.deliver_results([parent], "test-host") end)
    assert_receive {:remote_blocked, remote}, 10_000
    hub_uid = parent.fiber["uid"]
    assert_receive {:flush_reached_admission, ^hub_uid}, 2_000
    send(remote, :release_remote)
    Task.await(task, 30_000)
  end

  # Catches one unreachable host costing a pass a timeout for each result
  # queued for it, while every other fiber's results wait.
  test "a host that held one result too long keeps its others for the next poll", %{store: store} do
    Env.put_server(Shuttle.Poller, start_supervised!({AdmissionProbe, self()}))
    slow_peer!(store)

    record = %{
      "store" => store,
      "parent_uid" => "remote-parent",
      "parent_host" => "peer",
      "text" => "remote",
      "retained_at" => DateTime.to_iso8601(DateTime.utc_now())
    }

    Shuttle.Test.InboxPublications.capture([{"remote-one", record}, {"remote-two", record}])

    routing = Task.async(fn -> Shuttle.Threads.Results.route_results([], 0) end)
    assert_receive {:remote_blocked, remote}
    send(remote, :release_remote)
    assert [_, _] = Task.await(routing, 30_000)
    refute_received {:remote_blocked, _}
  end

  test "a parent resolved through another store's symlinked view is placed in its own store's inbox",
       %{store: store} do
    asked_by(store, "shuttle://test-host/claude/11111111-1111-4111-8111-111111111111", :hub)
    assert {:ok, _} = CLI.run_felt(["-C", store, "edit", "hub", "-s", "active"])
    other = Path.join(store, "other")
    File.mkdir_p!(other)
    assert {:ok, _} = CLI.run_felt(["-C", other, "init"])
    # The child moves to another registered store and keeps its pinned
    # parent; that store also has a symlinked view of the parent's subtree.
    File.rename!(Path.join(store, ".felt/hub/child"), Path.join(other, ".felt/child"))
    File.ln_s!(Path.join(store, ".felt/hub"), Path.join(other, ".felt/hub"))
    Env.put_env("SHUTTLE_STORES", other <> "," <> store)
    assert {:ok, _} = CLI.run_in_store(other, ["close", "child", "--local"])

    state = %Shuttle.Poller.State{
      felt_stores: [other, store],
      runner: SocketRunner,
      full_scan_budget_ms: 10_000,
      full_scan_min_interval_ms: 10_000
    }

    {candidates, stores, _, _, _} =
      Shuttle.Poller.Discovery.discover(state, %{other => :full, store => :full})

    {cache, _} = Shuttle.Poller.DocumentCache.refresh(%{document_cache: %{}}, candidates, stores)
    entries = Enum.map(cache, fn {_, cached} -> cached.entry end)
    Env.put_server(Shuttle.Poller, start_supervised!({AdmissionProbe, self()}))
    parent = Enum.find(entries, &(Threads.address(&1.fiber) == "hub"))
    assert parent.felt_store == store
    Threads.deliver_results(entries, "test-host")
    canonical = Shuttle.Delivery.context_key(parent)
    assert {:ok, out} = CLI.run(["inbox", "pending", "--waking", canonical])
    assert Jason.decode!(out) == %{canonical => 1}
    assert Shuttle.Test.InboxPublications.pending() == []
    hub_uid = parent.fiber["uid"]
    assert Threads.pending_results(entries, "test-host", []) == {%{hub_uid => 1}, %{}}
    assert_receive {:flush_reached_admission, ^hub_uid}
  end

  test "an archived constitution orchestrates nothing: its live threads report to the next one up",
       %{store: store, data: data} do
    assert {:ok, _} =
             CLI.run_in_store(store, [
               "thread",
               "hub/child",
               "Deep work",
               "--slug",
               "deep",
               "--disabled"
             ])

    assert {:ok, _} =
             CLI.run_in_store(store, ["close", "hub/child", "--tempered=true", "--local"])

    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    hub = Enum.find(entries, &(Threads.address(&1.fiber) == "hub"))
    deep = Enum.find(entries, &(Threads.address(&1.fiber) == "hub/child/deep"))
    assert Threads.orchestrator(deep, entries).fiber["uid"] == hub.fiber["uid"]

    stamped = Threads.put_orchestrators(entries)

    assert Enum.find(stamped, &(Threads.address(&1.fiber) == "hub/child/deep")).orchestrator ==
             hub.fiber["id"]

    assert [
             %{"id" => "hub/child", "state" => "Archived", "threads" => []},
             %{"id" => "hub/child/deep"}
           ] =
             Threads.tree("hub", store, entries, MapSet.new())

    assert Shuttle.Dispatcher.render_prompt("hub/child/deep", felt_store: store) =~
             "You are a thread of hub (Hub)."

    assert {:ok, _} = CLI.run_in_store(store, ["close", "hub/child/deep", "--local"])
    assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
    Threads.capture_results(entries, "test-host")
    hub_uid = hub.fiber["uid"]
    archived_uid = Enum.find(entries, &(Threads.address(&1.fiber) == "hub/child")).fiber["uid"]

    # Reviewed closes publish quiet verdict context; the live descendant still reports.
    assert [
             %{
               "parent_uid" => ^hub_uid,
               "text" => "thread hub/child closed (tempered):  (human verdict: tempered)"
             },
             %{
               "parent_uid" => ^archived_uid,
               "anchor_uid" => ^archived_uid,
               "parent_unresolved" => true,
               "text" =>
                 "thread hub/child/deep closed:  (the verdict is yours: temper, discard, or shuttle close hub/child/deep --review \"<why>\")"
             }
           ] =
             Shuttle.Test.InboxPublications.pending()
             |> Enum.map(&elem(&1, 1))
             |> Enum.sort_by(& &1["text"])

    Threads.deliver_results(entries, "test-host")

    assert "thread hub/child/deep closed:  (the verdict is yours: temper, discard, or shuttle close hub/child/deep --review \"<why>\")" in Enum.map(
             pending(data),
             & &1["request"]["text"]
           )

    assert Shuttle.Test.InboxPublications.pending() == []
  end

  describe "a worker stopped at a prompt" do
    @describetag first_boot: true

    setup %{data: data} do
      File.mkdir_p!(Path.join(data, "mailboxes"))
      hour_ago = DateTime.utc_now() |> DateTime.add(-1, :hour) |> DateTime.to_iso8601()
      File.write!(Path.join(data, "mailboxes/threads.json"), Jason.encode!(%{baseline: hour_ago}))
      events = Path.join(data, "events.jsonl")
      File.write!(events, "")
      Env.put_env("SHUTTLE_HUMAN", "Sam")
      Shuttle.Test.EventFiles.scope!(events, poll_interval_ms: 20)
      {:ok, events: events}
    end

    test "wakes its orchestrator once, naming the call, and not after the answer", %{
      store: store,
      data: data,
      events: events
    } do
      status(store, "open", "active")
      runs(store, "hub/child", "child-session")
      call = %{tool: "Bash", toolInput: %{command: "cd ~/notes &&\n cat .felt/a.md"}}
      hook(events, "child-session", "pre_tool_use", 130, call)
      hook(events, "child-session", "notification", 120, %{notificationKind: "permission_prompt"})
      await_phase("child-session", "attention")
      deliver(store)
      assert pending(data) == []

      # Past the two minutes in which Claude Code answers some prompts itself.
      hook(events, "late", "pre_tool_use", 400, call)
      hook(events, "late", "notification", 300, %{notificationKind: "permission_prompt"})
      # A peer's message queued behind the prompt leaves it up.
      hook(events, "late", "user_prompt_submit", 200, %{machine: true})
      runs(store, "hub/child", "late")
      await_phase("late", "attention")
      for _ <- 1..2, do: deliver(store)

      assert [%{"request" => %{"text" => text}, "wishes" => %{"turn" => "ask"}}] = pending(data)
      assert text =~ "thread hub/child stopped: The worker stopped at a prompt"
      assert text =~ "Its last call: Bash: cd ~/notes && cat .felt/a.md."
      assert text =~ "`shuttle attach hub/child`"
      # An orchestrated thread's stop is not the human's.
      assert posts() == []

      signal = signal(pending(data))
      assert Threads.signal_current(signal, felt_stores: [store]) == {:ok, true}
      hook(events, "late", "post_tool_use", 0, %{tool: "Bash"})
      await_phase("late", "working")
      assert Threads.signal_current(signal, felt_stores: [store]) == {:ok, false}
    end

    test "at the top level is posted to the human once per prompt", %{
      store: store,
      data: data,
      events: events
    } do
      runs(store, "hub", "hub-session")
      question = %{questions: [%{question: "Which kernel?"}]}

      hook(events, "hub-session", "pre_tool_use", 400, %{
        tool: "AskUserQuestion",
        toolInput: question
      })

      hook(events, "hub-session", "notification", 300, %{notificationKind: "permission_prompt"})
      await_phase("hub-session", "attention")
      for _ <- 1..2, do: deliver(store)

      assert [%{"text" => text, "to" => %{"label" => "Sam"}, "wake" => true}] = posts()
      assert text =~ "The worker stopped at a prompt"
      assert text =~ "Its last call: AskUserQuestion: Which kernel?"
      assert pending(data) == []

      # It says so once; the card carries the stop while it lasts, and an
      # earlier post keeps waiting.
      waiting = fn ->
        Shuttle.BoardFamily.waiting(Map.values(Shuttle.EventStream.board_records()))
      end

      assert waiting.() == %{}
      uid = hd(posts())["fiber"]
      earlier = System.system_time(:millisecond) - 1_000

      line = %{
        id: "earlier",
        type: "board",
        timestamp: earlier,
        kind: "post",
        fiber: uid,
        to: %{label: "Sam"},
        text: "Look at this figure."
      }

      File.write!(events, Jason.encode!(line) <> "\n", [:append])
      assert waiting.() == %{uid => %{"id" => "earlier", "at" => earlier}}
    end

    test "under an orchestrator that is not active is posted to the human", %{
      store: store,
      events: events
    } do
      for id <- ["hub", "hub/child"], do: runs(store, id, Path.basename(id) <> "-session")
      hook(events, "child-session", "pre_tool_use", 400, %{tool: "Read", toolInput: %{}})
      hook(events, "child-session", "notification", 300, %{notificationKind: "permission_prompt"})
      await_phase("child-session", "attention")
      deliver(store)
      assert [%{"text" => text}] = posts()
      assert text =~ "shuttle attach hub/child"
    end

    # a0ff8566, December 2026: an Antigravity command never returned, and its
    # worker counted as busy for 80 hours.
    test "or silent in a turn for six hours is reported the same way", %{
      store: store,
      data: data,
      events: events
    } do
      day_ago = DateTime.utc_now() |> DateTime.add(-1, :day) |> DateTime.to_iso8601()
      File.write!(Path.join(data, "mailboxes/threads.json"), Jason.encode!(%{baseline: day_ago}))
      status(store, "open", "active")
      child = Path.join(store, ".felt/hub/child/child.md")
      File.write!(child, String.replace(File.read!(child), ~r/^status: \w+$/m, "status: active"))
      runs(store, "hub/child", "child-session")
      call = %{tool: "run_command", toolInput: %{command: "cat > /tmp/none"}}
      hook(events, "child-session", "pre_tool_use", 5 * 3600, call)
      await_phase("child-session", "working")
      deliver(store)
      assert pending(data) == []

      hook(events, "stuck", "pre_tool_use", 7 * 3600, call)
      runs(store, "hub/child", "stuck")
      await_phase("stuck", "working")
      for _ <- 1..2, do: deliver(store)
      assert [%{"request" => %{"text" => text}}] = pending(data)
      assert text =~ "The worker's turn has reported nothing since"
      assert text =~ "Its last call: run_command: cat > /tmp/none."
    end

    test "is nothing to report when the turn had ended", %{
      store: store,
      data: data,
      events: events
    } do
      runs(store, "hub", "held")
      hook(events, "held", "pre_tool_use", 500, %{tool: "Bash", toolInput: %{command: "ls"}})
      hook(events, "held", "stop", 400, %{})
      hook(events, "held", "notification", 300, %{notificationKind: "permission_prompt"})
      await_phase("held", "attention")
      deliver(store)
      assert posts() == []
      assert pending(data) == []
    end

    defp deliver(store) do
      assert {:ok, %{fibers: entries}} = FiberDocuments.list(felt_stores: [store])
      Threads.deliver_results(entries, "test-host")
    end

    defp posts,
      do: for({_, %{"kind" => "post"} = post} <- Shuttle.EventStream.board_records(), do: post)

    defp signal([%{"request" => request}]),
      do: %{
        "signal" => request["thread_signal"],
        "message_id" => request["message_id"],
        "text" => request["text"]
      }

    defp await_phase(session, phase),
      do: await(fn -> Shuttle.Poller.session_activity()[session][:phase] == phase end)

    defp hook(events, session, type, seconds_ago, attrs) do
      line =
        Map.merge(attrs, %{
          id: "#{session}-#{System.unique_integer([:positive])}",
          type: type,
          sessionId: session,
          timestamp: System.system_time(:millisecond) - seconds_ago * 1_000,
          harness: "claude-code"
        })

      File.write!(events, Jason.encode!(line) <> "\n", [:append])
    end

    defp status(store, from, to) do
      path = Path.join(store, ".felt/hub/hub.md")
      text = File.read!(path)
      assert text =~ "status: #{from}\n"
      File.write!(path, String.replace(text, "status: #{from}\n", "status: #{to}\n"))
    end

    # The fiber's worker runs `session`, as a launch records it.
    defp runs(store, id, session) do
      path = Path.join([store, ".felt", id, Path.basename(id) <> ".md"])

      text =
        path
        |> File.read!()
        |> String.replace(~r/    runtime:\n        session_uuid: \S+\n/, "")
        |> String.replace(
          ~r/^shuttle:\n/m,
          "shuttle:\n    runtime:\n        session_uuid: #{session}\n"
        )

      File.write!(path, text)
    end
  end
end
