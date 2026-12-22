defmodule Shuttle.FeltStoresTest do
  use ExUnit.Case, async: true

  alias Shuttle.FeltStores

  describe "empty resolution (the de-loom invariant)" do
    test "configured_stores/0 is [] when nothing is configured — no implicit ~/loom default" do
      Shuttle.Test.Env.delete_env("SHUTTLE_STORES")
      # An explicit override at an absent path keeps resolution genuinely empty
      # instead of reading the user's real ~/.config/shuttle/stores.json.
      Shuttle.Test.Env.put_env("SHUTTLE_STORES_FILE", Path.join(tmp_dir(), "absent.json"))

      assert FeltStores.configured_stores() == []
    end

    test "SHUTTLE_STORES env still wins over an absent registry" do
      Shuttle.Test.Env.put_env("SHUTTLE_STORES_FILE", Path.join(tmp_dir(), "absent.json"))
      store = tmp_dir()
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)

      assert FeltStores.configured_stores() == [Path.expand(store)]
    end

    # Under EMFILE the registry exists but cannot be opened. Caching `[]` from
    # that read made every later request re-walk the store tree inline.
    test "an unreadable registry keeps the last good expansion" do
      Shuttle.Test.Env.delete_env("SHUTTLE_STORES")
      store = tmp_dir()
      File.mkdir_p!(Path.join(store, ".felt"))
      registry = Path.join(tmp_dir(), "stores.json")
      File.write!(registry, Jason.encode!(%{"felt_stores" => [store]}))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES_FILE", registry)

      assert FeltStores.configured_stores() == [Path.expand(store)]

      File.chmod!(registry, 0o000)
      on_exit(fn -> File.chmod(registry, 0o644) end)

      assert FeltStores.configured_stores() == [Path.expand(store)]
      assert FeltStores.refresh_expanded_stores() == [Path.expand(store)]

      File.chmod!(registry, 0o644)
      assert FeltStores.configured_stores() == [Path.expand(store)]
    end
  end

  # The cases internal/shuttlecli/stores_test.go runs over the CLI's reader.
  describe "stores.json reads as the CLI reads it" do
    %{"cases" => [_ | _] = cases} =
      "../fixtures/stores/cases.json"
      |> Path.expand(__DIR__)
      |> File.read!()
      |> Jason.decode!()

    for %{"name" => name} = fixture <- cases do
      @tag fixture: fixture
      test name, %{fixture: fixture} do
        registry = Path.join(tmp_dir(), "stores.json")
        File.write!(registry, fixture["file"])
        Shuttle.Test.Env.put_env("SHUTTLE_STORES_FILE", registry)

        case fixture["env"] do
          nil -> Shuttle.Test.Env.delete_env("SHUTTLE_STORES")
          env -> Shuttle.Test.Env.put_env("SHUTTLE_STORES", env)
        end

        read =
          Shuttle.PathListConfig.read_configured(%{
            env: "SHUTTLE_STORES",
            config_env: "SHUTTLE_STORES_FILE",
            default_path: "~/.config/shuttle/stores.json",
            json_key: "felt_stores",
            second_key: "notes_only"
          })

        case fixture["expect"] do
          nil ->
            assert read == {:error, :malformed}

          expect ->
            assert {:ok, {starting, notes_only}} = read
            assert Enum.uniq(starting ++ notes_only) == Enum.map(expect, &Path.expand/1)
        end
      end
    end
  end

  describe "cold registry failures" do
    for surface <- [:resolve, :list, :index, :get, :cached_index] do
      @tag surface: surface
      test "#{surface} reports unavailability instead of absence", %{surface: surface} do
        Shuttle.Test.Env.delete_env("SHUTTLE_STORES")
        registry = Path.join(tmp_dir(), "stores.json")
        File.ln_s!(registry, registry)
        Shuttle.Test.Env.put_env("SHUTTLE_STORES_FILE", registry)

        result =
          case surface do
            :resolve ->
              FeltStores.resolve_fiber("existing")

            :list ->
              Shuttle.FiberDocuments.list()

            :index ->
              Shuttle.FiberDocuments.index()

            :get ->
              Shuttle.FiberDocuments.get("existing")

            :cached_index ->
              Shuttle.Test.Env.start_scoped!({Shuttle.FiberIndex, name: nil})
              Shuttle.FiberIndex.fetch()
          end

        if surface == :resolve do
          assert {:error, :unavailable} = result
        else
          assert {:error, [%{error: "felt store registry unavailable"}]} = result
        end
      end
    end
  end

  test "strict registry reads recover and retain a last-good list" do
    Shuttle.Test.Env.delete_env("SHUTTLE_STORES")
    registry = Path.join(tmp_dir(), "stores.json")
    File.ln_s!(registry, registry)
    Shuttle.Test.Env.put_env("SHUTTLE_STORES_FILE", registry)
    assert {:error, :unavailable} = FeltStores.read_configured_stores()
    assert FeltStores.configured_stores() == []

    store = tmp_dir()

    Shuttle.RuntimeDocuments.change(registry, fn ->
      File.rm!(registry)
      File.write!(registry, Jason.encode!(%{"felt_stores" => [store]}))
    end)

    assert {:ok, [^store]} = FeltStores.read_configured_stores()

    Shuttle.RuntimeDocuments.change(registry, fn ->
      File.rm!(registry)
      File.ln_s!(registry, registry)
    end)

    assert {:ok, [^store]} = FeltStores.read_configured_stores()
  end

  describe "store_for_fiber/1" do
    test "resolves a loom-resident fiber by its full store-relative slug" do
      loom = tmp_dir()
      write_fiber(Path.join(loom, ".felt"), ["ai-futures", "portolan", "debug"])
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert {:ok, host} = FeltStores.store_for_fiber("ai-futures/portolan/debug")
      assert Path.expand(host) == Path.expand(loom)
    end

    test "resolves a nested fiber by its full slug, and felt fuzzy-matches the bare leaf" do
      loom = tmp_dir()
      write_fiber(Path.join(loom, ".felt"), ["a", "b"])
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert {:ok, _} = FeltStores.store_for_fiber("a/b")

      # Resolution now asks felt, and `felt show b` fuzzy-matches the bare leaf
      # to its addressable slug `a/b` (basename match) — the same fiber every
      # other felt surface resolves `b` to. The resolver therefore returns the
      # real fiber's address and physical path rather than the old daemon-strict
      # `:not_found`. A looser match, never a wrong-fiber one.
      assert {:ok, %{fiber_id: "a/b"}} = FeltStores.resolve_fiber("b")
    end

    # The candide topology: a project's .felt symlinked into loom as a sub-path.
    # The canonical id is the bare leaf (realpath lands in the project's .felt),
    # while the file is reachable under loom only via the symlinked prefix. The
    # project store is auto-discovered from the loom symlink, so the fiber is
    # owned by its physically-rooting project store (where its felt history also
    # lives) — not loom.
    test "resolves a project-resident (prefix-drop) fiber to its project store" do
      loom = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))
      write_fiber(Path.join(project, ".felt"), ["review-ngmix-v2-pr740"])
      File.ln_s!(Path.join(project, ".felt"), Path.join([loom, ".felt", "shapepipe"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert {:ok, host} = FeltStores.store_for_fiber("review-ngmix-v2-pr740")
      assert same_dir?(host, project)
    end

    # Regression: a FLAT fiber (`<leaf>.md` directly in .felt, no enclosing
    # `<leaf>/` dir) must resolve by its leaf. The first canonical-resolver fix
    # only matched the dir-contained layout, so flat fibers 400'd "fiber not
    # found" — e.g. dragging "SP Validation Restructuring" to In flight.
    test "resolves a flat fiber (`<leaf>.md` directly in the store)" do
      loom = tmp_dir()
      felt = Path.join(loom, ".felt")
      File.mkdir_p!(felt)
      File.write!(Path.join(felt, "flat-fiber.md"), "---\nname: Flat\n---\n\nBody.\n")
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert {:ok, host} = FeltStores.store_for_fiber("flat-fiber")
      assert Path.expand(host) == Path.expand(loom)
    end

    # The exact sp-validation-restructuring shape: a flat fiber inside a
    # symlinked sub-store, resolved by its bare leaf to its project store.
    test "resolves a flat fiber inside a symlinked store to its project store" do
      loom = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))
      pfelt = Path.join(project, ".felt")
      File.mkdir_p!(pfelt)
      File.write!(Path.join(pfelt, "sp-validation-restructuring.md"), "---\nname: SP\n---\n")
      File.ln_s!(pfelt, Path.join([loom, ".felt", "sp_validation"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert {:ok, host} = FeltStores.store_for_fiber("sp-validation-restructuring")
      assert same_dir?(host, project)
    end

    test "resolves an intrinsic UID to the felt address and store" do
      loom = tmp_dir()
      uid = "01KTCWJ8F2DF0VY3E6W92Q7H8M"
      write_fiber(Path.join(loom, ".felt"), ["tests", "uid-card"], id: uid)
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert {:ok, %{store: host, fiber_id: "tests/uid-card", uid: ^uid, path: path}} =
               FeltStores.resolve_fiber(uid)

      assert Path.expand(host) == Path.expand(loom)
      assert path =~ "uid-card.md"
      assert {:ok, ^host} = FeltStores.store_for_fiber(uid)
    end

    test "returns :not_found for an unknown fiber" do
      loom = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert {:error, :not_found} = FeltStores.store_for_fiber("does-not-exist")
    end
  end

  defmodule DiscoveryRunner do
    @behaviour Shuttle.Runner

    def cmd("shuttle", ["scan-substores", "--root", _dir, "--max-depth", "17"] = args, opts) do
      send(self(), {:discovery, args, opts})
      Process.sleep(Shuttle.Env.app(:discovery_delay_ms, 0))
      Shuttle.Env.app(:discovery_result)
    end
  end

  # Fails discovery for the roots in `:failing_roots`, as `{reason, status}`
  # by root, and runs the real scan for every other root.
  defmodule PartialDiscoveryRunner do
    @behaviour Shuttle.Runner

    def cmd("shuttle", ["scan-substores", "--root", root | _] = args, opts) do
      case Shuttle.Env.app(:failing_roots, %{}) do
        %{^root => result} -> result
        _ -> Shuttle.Runner.Default.cmd("shuttle", args, opts)
      end
    end
  end

  @running_as_root elem(System.cmd("id", ["-u"]), 0) |> String.trim() == "0"

  defmodule RaisingDiscoveryRunner do
    @behaviour Shuttle.Runner

    def cmd("shuttle", _args, _opts) do
      send(self(), :discovery_launch)
      :erlang.error(Shuttle.Env.app(:discovery_launch_error))
    end
  end

  describe "configured_stores/0 symlinked-substore discovery" do
    test "a changed base never inherits another base's expansion on discovery failure" do
      old_store = tmp_dir()
      project = tmp_dir()
      current_store = tmp_dir()
      File.mkdir_p!(Path.join(old_store, ".felt"))
      File.mkdir_p!(Path.join(project, ".felt"))
      File.mkdir_p!(Path.join(current_store, ".felt"))
      File.ln_s!(Path.join(project, ".felt"), Path.join([old_store, ".felt", "project"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", old_store)
      assert [_, _] = FeltStores.configured_stores()

      Shuttle.Test.Env.put_env("SHUTTLE_STORES", current_store)
      Shuttle.Test.Env.put_app_env(:felt_stores_runner, DiscoveryRunner)
      Shuttle.Test.Env.put_app_env(:discovery_result, {"failed", 1})

      assert FeltStores.configured_stores() == [current_store]
      assert_received {:discovery, _, _}
      assert FeltStores.configured_stores() == [current_store]
      refute_received {:discovery, _, _}
      key = Shuttle.Env.scope_key({FeltStores, :expanded_stores})
      assert {{[^current_store], [], %{}}, [^current_store], _} = :persistent_term.get(key)
    end

    for reason <- [:system_limit, :eagain, :emfile], warm? <- [false, true] do
      @tag launch_error: reason, warm_cache: warm?
      test "launch error #{reason} retains and caches the fallback (warm cache: #{warm?})",
           %{launch_error: reason, warm_cache: warm?} do
        store = tmp_dir()
        project = tmp_dir()
        File.mkdir_p!(Path.join(store, ".felt"))
        File.mkdir_p!(Path.join(project, ".felt"))
        File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "project"]))
        Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)

        expected =
          if warm? do
            good = FeltStores.configured_stores()
            assert [_, _] = good
            key = Shuttle.Env.scope_key({FeltStores, :expanded_stores})
            {base, expanded, walked_at} = :persistent_term.get(key)
            :persistent_term.put(key, {base, expanded, walked_at - 600_000})
            good
          else
            [store]
          end

        Shuttle.Test.Env.put_app_env(:felt_stores_runner, RaisingDiscoveryRunner)
        Shuttle.Test.Env.put_app_env(:discovery_launch_error, reason)
        assert FeltStores.refresh_expanded_stores() == expected
        assert_received :discovery_launch
        assert FeltStores.configured_stores() == expected
        assert FeltStores.refresh_expanded_stores() == expected
        refute_received :discovery_launch
      end
    end

    test "oversized real child output retains the expansion and never publishes a truncated scan" do
      store = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join(store, ".felt"))
      File.mkdir_p!(Path.join(project, ".felt"))
      File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "project"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
      good = FeltStores.configured_stores()
      assert [_, _] = good
      key = Shuttle.Env.scope_key({FeltStores, :expanded_stores})
      {base, expanded, walked_at} = :persistent_term.get(key)
      :persistent_term.put(key, {base, expanded, walked_at - 600_000})

      # A real process through Runner.Default, with more than the 4 MiB ceiling.
      Shuttle.Test.FakeCli.install!(%{
        "shuttle" => "#!/bin/sh\ndd if=/dev/zero bs=1048576 count=5 2>/dev/null\n"
      })

      assert FeltStores.refresh_expanded_stores() == good
      assert FeltStores.configured_stores() == good
      assert {^base, ^good, attempted_at} = :persistent_term.get(key)
      assert attempted_at > walked_at - 600_000
    end

    test "real scan-substores discovers nested external .felt roots without descending links" do
      store = tmp_dir()
      project = tmp_dir()
      hidden = tmp_dir()
      gateway = tmp_dir()
      nested = Path.join([store, ".felt", "real", "nested"])
      internal = Path.join([store, ".felt", "internal", ".felt"])
      File.mkdir_p!(nested)
      File.mkdir_p!(internal)
      File.mkdir_p!(Path.join(project, ".felt"))
      File.mkdir_p!(Path.join(hidden, ".felt"))
      File.write!(Path.join(nested, "companion.md"), "body")
      # Newlines in link names require NUL-delimited child output.
      File.ln_s!(Path.join(project, ".felt"), Path.join(nested, "project\nlink"))
      File.ln_s!(internal, Path.join(nested, "inside"))
      File.ln_s!(Path.join(hidden, ".felt"), Path.join(gateway, "hidden"))
      File.ln_s!(gateway, Path.join(nested, "gateway"))
      File.ln_s!(Path.join(project, "missing"), Path.join(nested, "dangling"))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)

      # No injected runner: this exercises the shuttle binary on PATH.
      assert [base, discovered] = FeltStores.configured_stores()
      assert same_dir?(base, store)
      assert same_dir?(discovered, project)
    end

    test "real scan-substores includes links at depth 17 but excludes depth 18" do
      store = tmp_dir()
      included = tmp_dir()
      excluded = tmp_dir()
      depth16 = Path.join([store, ".felt" | List.duplicate("dir", 16)])
      File.mkdir_p!(Path.join(depth16, "deeper"))
      File.mkdir_p!(Path.join(included, ".felt"))
      File.mkdir_p!(Path.join(excluded, ".felt"))
      File.ln_s!(Path.join(included, ".felt"), Path.join(depth16, "included"))
      File.ln_s!(Path.join(excluded, ".felt"), Path.join([depth16, "deeper", "excluded"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)

      assert [base, discovered] = FeltStores.configured_stores()
      assert same_dir?(base, store)
      assert same_dir?(discovered, included)
    end

    for status <- [1, 127, :timeout] do
      @tag discovery_status: status
      test "discovery failure #{inspect(status)} retains the last good expansion without request retries",
           %{discovery_status: status} do
        store = tmp_dir()
        project = tmp_dir()
        File.mkdir_p!(Path.join(store, ".felt"))
        File.mkdir_p!(Path.join(project, ".felt"))
        File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "project"]))
        Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
        good = FeltStores.configured_stores()
        assert [_, _] = good

        key = Shuttle.Env.scope_key({FeltStores, :expanded_stores})
        {base, expanded, walked_at} = :persistent_term.get(key)
        :persistent_term.put(key, {base, expanded, walked_at - 600_000})
        Shuttle.Test.Env.put_app_env(:felt_stores_runner, DiscoveryRunner)
        # Even partial stdout from a failed child must not publish a partial list.
        Shuttle.Test.Env.put_app_env(:discovery_result, {"partial\0", status})

        assert FeltStores.refresh_expanded_stores() == good
        assert_received {:discovery, _, opts}
        assert opts[:timeout_ms] == 60_000
        assert opts[:stderr_to_stdout] == false
        assert FeltStores.configured_stores() == good
        assert FeltStores.refresh_expanded_stores() == good
        refute_received {:discovery, _, _}

        # A subsequent poll refresh can recover and publish an empty discovery.
        {base, expanded, walked_at} = :persistent_term.get(key)
        :persistent_term.put(key, {base, expanded, walked_at - 600_000})
        Shuttle.Test.Env.put_app_env(:discovery_result, {"", 0})
        assert FeltStores.refresh_expanded_stores() == [store]
        assert_received {:discovery, _, _}
      end
    end

    test "the cache stamps a discovery when it finishes, so a slow failure still waits to retry" do
      store = tmp_dir()
      File.mkdir_p!(Path.join(store, ".felt"))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
      Shuttle.Test.Env.put_app_env(:felt_stores_runner, DiscoveryRunner)
      Shuttle.Test.Env.put_app_env(:discovery_result, {"timed out", :timeout})
      Shuttle.Test.Env.put_app_env(:discovery_delay_ms, 200)

      started = System.monotonic_time(:millisecond)

      ExUnit.CaptureLog.capture_log(fn ->
        assert FeltStores.refresh_expanded_stores() == [store]
      end)

      key = Shuttle.Env.scope_key({FeltStores, :expanded_stores})
      assert {_base, _expanded, walked_at} = :persistent_term.get(key)
      assert walked_at >= started + 200

      assert FeltStores.refresh_expanded_stores() == [store]
      assert_received {:discovery, _, _}
      refute_received {:discovery, _, _}
    end

    for {result, reason} <- [
          {{"shuttle scan-substores timed out after 60000ms", :timeout},
           "timeout: shuttle scan-substores timed out after 60000ms"},
          {{"shuttle exceeded output byte limit", :output_limit},
           "output_limit: shuttle exceeded output byte limit"},
          {{"shuttle: command not found", 127}, "exit 127: shuttle: command not found"},
          {{"shuttle: permission denied", 126}, "exit 126: shuttle: permission denied"},
          {{"/partial/link\0", 1}, "exit 1"}
        ] do
      @tag discovery_result: result, reason: reason
      test "discovery error #{inspect(result)} reads as #{inspect(reason)}",
           %{discovery_result: result, reason: reason} do
        store = tmp_dir()
        File.mkdir_p!(Path.join(store, ".felt"))
        Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
        Shuttle.Test.Env.put_app_env(:felt_stores_runner, DiscoveryRunner)
        Shuttle.Test.Env.put_app_env(:discovery_result, result)

        log =
          ExUnit.CaptureLog.capture_log(fn ->
            assert FeltStores.configured_stores() == [store]
          end)

        assert FeltStores.substore_discovery_errors() == [%{path: store, reason: reason}]
        assert log =~ "Substore discovery failed for #{store}"
        assert log =~ "no substores known yet, retrying in 30s"
      end
    end

    test "a launch failure reads as launch_failed with the error's message" do
      store = tmp_dir()
      File.mkdir_p!(Path.join(store, ".felt"))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
      Shuttle.Test.Env.put_app_env(:felt_stores_runner, RaisingDiscoveryRunner)
      Shuttle.Test.Env.put_app_env(:discovery_launch_error, :eagain)

      ExUnit.CaptureLog.capture_log(fn -> FeltStores.configured_stores() end)

      assert [%{path: ^store, reason: "launch_failed: " <> message}] =
               FeltStores.substore_discovery_errors()

      assert message =~ "eagain"
    end

    test "one store's failure keeps the other stores' fresh discovery, and recovery is per store" do
      [a, b, pa, pa2, pb] = for _ <- 1..5, do: tmp_dir()
      for dir <- [a, b, pa, pa2, pb], do: File.mkdir_p!(Path.join(dir, ".felt"))
      File.ln_s!(Path.join(pb, ".felt"), Path.join([b, ".felt", "pb"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", "#{a},#{b}")
      Shuttle.Test.Env.put_app_env(:felt_stores_runner, PartialDiscoveryRunner)
      a_root = FeltStores.store_felt_realpath(a)
      b_root = FeltStores.store_felt_realpath(b)
      key = Shuttle.Env.scope_key({FeltStores, :expanded_stores})

      age = fn ->
        {base, expanded, walked_at} = :persistent_term.get(key)
        :persistent_term.put(key, {base, expanded, walked_at - 31_000})
      end

      sorted = fn stores ->
        stores |> Enum.map(&elem(Shuttle.Realpath.resolve(&1), 1)) |> Enum.sort()
      end

      # Cold: B fails, A's link is still discovered.
      File.ln_s!(Path.join(pa, ".felt"), Path.join([a, ".felt", "pa"]))
      Shuttle.Test.Env.put_app_env(:failing_roots, %{b_root => {"", 1}})

      log = ExUnit.CaptureLog.capture_log(fn -> FeltStores.configured_stores() end)
      assert sorted.(FeltStores.configured_stores()) == sorted.([a, b, pa])
      assert FeltStores.substore_discovery_errors() == [%{path: b, reason: "exit 1"}]
      assert log =~ "Substore discovery failed for #{b}"

      # Still failing: A's new link lands on the 30 s retry; a repeat failure
      # does not warn again.
      File.ln_s!(Path.join(pa2, ".felt"), Path.join([a, ".felt", "pa2"]))
      age.()
      log = ExUnit.CaptureLog.capture_log(fn -> FeltStores.refresh_expanded_stores() end)
      assert sorted.(FeltStores.configured_stores()) == sorted.([a, b, pa, pa2])
      refute log =~ "Substore discovery failed"

      # A changed reason warns again.
      Shuttle.Test.Env.put_app_env(:failing_roots, %{b_root => {"", 2}})
      age.()
      log = ExUnit.CaptureLog.capture_log(fn -> FeltStores.refresh_expanded_stores() end)
      assert log =~ "Substore discovery failed for #{b}"
      assert log =~ "exit 2; keeping its last discovered substores"

      # B recovers while A fails: B's recovery is noted, B's substore appears,
      # and A keeps its last discovered substores.
      Shuttle.Test.Env.put_app_env(:failing_roots, %{a_root => {"", 1}})
      age.()

      log =
        ExUnit.CaptureLog.capture_log([level: :info], fn ->
          FeltStores.refresh_expanded_stores()
        end)

      assert log =~ "Substore discovery recovered for #{b}"
      assert log =~ "Substore discovery failed for #{a}"
      assert sorted.(FeltStores.configured_stores()) == sorted.([a, b, pa, pa2, pb])
      assert FeltStores.substore_discovery_errors() == [%{path: a, reason: "exit 1"}]

      # Full recovery publishes a clean expansion and clears the errors.
      File.rm!(Path.join([a, ".felt", "pa"]))
      Shuttle.Test.Env.put_app_env(:failing_roots, %{})
      age.()

      log =
        ExUnit.CaptureLog.capture_log([level: :info], fn ->
          FeltStores.refresh_expanded_stores()
        end)

      assert log =~ "Substore discovery recovered for #{a}"
      assert sorted.(FeltStores.configured_stores()) == sorted.([a, b, pa2, pb])
      assert FeltStores.substore_discovery_errors() == []
    end

    test "a failed discovery is reported, logged once, retried sooner, and cleared on recovery" do
      store = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join(store, ".felt"))
      File.mkdir_p!(Path.join(project, ".felt"))
      File.ln_s!(Path.join(project, ".felt"), Path.join([store, ".felt", "project"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
      good = FeltStores.configured_stores()
      assert [_, _] = good
      assert FeltStores.substore_discovery_errors() == []

      key = Shuttle.Env.scope_key({FeltStores, :expanded_stores})

      age = fn ms ->
        {base, expanded, walked_at} = :persistent_term.get(key)
        :persistent_term.put(key, {base, expanded, walked_at - ms})
      end

      Shuttle.Test.Env.put_app_env(:felt_stores_runner, DiscoveryRunner)
      Shuttle.Test.Env.put_app_env(:discovery_result, {"", 1})

      # A healthy expansion keeps the full refresh period.
      age.(31_000)
      assert FeltStores.refresh_expanded_stores() == good
      refute_received {:discovery, _, _}

      age.(300_000)

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert FeltStores.refresh_expanded_stores() == good
        end)

      assert_received {:discovery, _, _}
      assert log =~ "Substore discovery failed for #{store}"
      assert log =~ "exit 1"
      assert FeltStores.substore_discovery_errors() == [%{path: store, reason: "exit 1"}]

      conn = ShuttleWeb.VersionController.show(Plug.Test.conn(:get, "/api/v1/version"), %{})

      assert [%{"path" => ^store, "reason" => "exit 1"}] =
               Jason.decode!(conn.resp_body)["substore_discovery_errors"]

      # Immediate reads stay cached; the poller retries after 30 s, not 300 s.
      assert FeltStores.configured_stores() == good
      assert FeltStores.refresh_expanded_stores() == good
      refute_received {:discovery, _, _}

      age.(31_000)

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert FeltStores.refresh_expanded_stores() == good
        end)

      assert_received {:discovery, _, _}
      refute log =~ "Substore discovery failed"

      age.(31_000)
      Shuttle.Test.Env.put_app_env(:discovery_result, {"", 0})
      assert FeltStores.refresh_expanded_stores() == [store]
      assert_received {:discovery, _, _}
      assert FeltStores.substore_discovery_errors() == []
    end

    @tag skip: @running_as_root && "root reads every directory"
    test "real scan-substores reports an unreadable .felt root as a discovery error" do
      store = tmp_dir()
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)
      File.chmod!(felt, 0)
      on_exit(fn -> File.chmod(felt, 0o755) end)
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)

      ExUnit.CaptureLog.capture_log(fn ->
        assert FeltStores.configured_stores() == [store]
      end)

      assert [%{path: ^store, reason: "exit 1"}] = FeltStores.substore_discovery_errors()
    end

    test "real scan-substores scans a configured symlink-.felt root without following nested links" do
      store = tmp_dir()
      backing = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join([backing, ".felt", "nested"]))
      File.mkdir_p!(Path.join(project, ".felt"))
      File.ln_s!(Path.join(backing, ".felt"), Path.join(store, ".felt"))
      File.ln_s!(Path.join(project, ".felt"), Path.join([backing, ".felt", "nested", "project"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)

      assert [discovered, base] = FeltStores.configured_stores()
      assert same_dir?(discovered, project)
      assert same_dir?(base, store)
    end

    test "a failed config-change discovery does not cache an empty expansion" do
      Shuttle.Test.Env.delete_env("SHUTTLE_STORES")
      Shuttle.Test.Env.put_env("SHUTTLE_STORES_FILE", Path.join(tmp_dir(), "absent.json"))
      assert FeltStores.configured_stores() == []

      store = tmp_dir()
      File.mkdir_p!(Path.join(store, ".felt"))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
      Shuttle.Test.Env.put_app_env(:felt_stores_runner, DiscoveryRunner)
      Shuttle.Test.Env.put_app_env(:discovery_result, {"timeout", :timeout})

      assert FeltStores.configured_stores() == [store]
      assert_received {:discovery, _, _}
      assert FeltStores.configured_stores() == [store]
      refute_received {:discovery, _, _}
    end

    test "cold discovery failure caches the base list rather than retrying on reads" do
      store = tmp_dir()
      File.mkdir_p!(Path.join(store, ".felt"))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", store)
      Shuttle.Test.Env.put_app_env(:felt_stores_runner, DiscoveryRunner)
      Shuttle.Test.Env.put_app_env(:discovery_result, {"timeout", :timeout})

      assert FeltStores.configured_stores() == [store]
      assert_received {:discovery, _, _}
      assert FeltStores.configured_stores() == [store]
      refute_received {:discovery, _, _}
    end

    # The candide topology: a project's `.felt` symlinked into loom. The poller
    # enumerates a fiber only from the store it physically roots in, so the
    # project root must be a store. Following the loom symlink auto-discovers it,
    # so configuring just loom suffices.
    test "auto-discovers a symlinked substore's project root from a configured loom" do
      loom = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))
      File.mkdir_p!(Path.join(project, ".felt"))
      File.ln_s!(Path.join(project, ".felt"), Path.join([loom, ".felt", "shapepipe"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      hosts = FeltStores.configured_stores()

      assert Enum.any?(hosts, &same_dir?(&1, loom))
      assert Enum.any?(hosts, &same_dir?(&1, project))
    end

    # Candide's REAL topology nests substores under the tree mirror:
    # loom/.felt/science/unions/shapepipe -> project/.felt. Discovery must recurse
    # into real subdirectories, not just read the top level of loom/.felt — else
    # the project store is never found and its fibers vanish from the kanban (the
    # exact bug that drove the shapepipe constitution to be copied into loom).
    test "auto-discovers a NESTED symlinked substore (science/unions/shapepipe)" do
      loom = tmp_dir()
      project = tmp_dir()
      nested = Path.join([loom, ".felt", "science", "unions"])
      File.mkdir_p!(nested)
      File.mkdir_p!(Path.join(project, ".felt"))
      File.ln_s!(Path.join(project, ".felt"), Path.join(nested, "shapepipe"))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      hosts = FeltStores.configured_stores()

      assert Enum.any?(hosts, &same_dir?(&1, loom))
      assert Enum.any?(hosts, &same_dir?(&1, project))
    end

    # The walk recurses into real dirs only; it must NOT follow a symlink during
    # traversal (that could loop or wander into another store's tree). A substore
    # hidden behind an intermediate symlinked directory is therefore intentionally
    # NOT discovered — only direct substore links (entry -> .../.felt) are.
    test "does not traverse THROUGH an intermediate symlinked directory" do
      loom = tmp_dir()
      elsewhere = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))

      inner = Path.join(elsewhere, "inner")
      File.mkdir_p!(inner)
      File.mkdir_p!(Path.join(project, ".felt"))
      # A genuine substore link, but parked behind a symlinked gateway directory.
      File.ln_s!(Path.join(project, ".felt"), Path.join(inner, "shapepipe"))
      File.ln_s!(elsewhere, Path.join([loom, ".felt", "gateway"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      hosts = FeltStores.configured_stores()

      refute Enum.any?(hosts, &same_dir?(&1, project))
      assert hosts == [Path.expand(loom)]
    end

    # Freshness is the POLLER's job: `configured_stores/0` only reads the
    # published expansion (so no board request ever pays for the walk), and
    # `refresh_expanded_stores/0` — called from the poll Task — is what re-walks.
    test "the read path serves the cache; the poller's refresh republishes" do
      loom = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))
      File.mkdir_p!(Path.join(project, ".felt"))
      link = Path.join([loom, ".felt", "shapepipe"])
      File.ln_s!(Path.join(project, ".felt"), link)
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert length(FeltStores.configured_stores()) == 2
      File.rm!(link)
      # Still 2: the read path did not touch the filesystem.
      assert length(FeltStores.configured_stores()) == 2

      # Age the published entry past the refresh cadence, as the clock would.
      key = Shuttle.Env.scope_key({FeltStores, :expanded_stores})
      {base, expanded, walked_at} = :persistent_term.get(key)
      :persistent_term.put(key, {base, expanded, walked_at - 600_000})

      assert FeltStores.refresh_expanded_stores() == [Path.expand(loom)]
      assert FeltStores.configured_stores() == [Path.expand(loom)]
    end

    test "skips a dangling substore symlink" do
      loom = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))
      File.ln_s!("/no/such/path/.felt", Path.join([loom, ".felt", "ghost"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert FeltStores.configured_stores() == [Path.expand(loom)]
    end

    test "skips a symlink to a non-.felt directory" do
      loom = tmp_dir()
      other = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))
      File.ln_s!(other, Path.join([loom, ".felt", "not-a-substore"]))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", loom)

      assert FeltStores.configured_stores() == [Path.expand(loom)]
    end

    # Realpath dedup is load-bearing: a store reached via two spellings of the
    # same real dir must be listed once, or its fibers enumerate twice (dispatch
    # race). Here `alias` is a symlink to `project`, and `project` is also
    # discovered via loom's substore link — they share a `.felt` realpath.
    test "dedups by realpath when the same store is reached two ways" do
      loom = tmp_dir()
      project = tmp_dir()
      File.mkdir_p!(Path.join(loom, ".felt"))
      File.mkdir_p!(Path.join(project, ".felt"))
      File.ln_s!(Path.join(project, ".felt"), Path.join([loom, ".felt", "shapepipe"]))

      alias_link = Path.join(tmp_dir(), "alias")
      File.ln_s!(project, alias_link)
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", "#{loom},#{alias_link}")

      hosts = FeltStores.configured_stores()

      # `alias_link` (explicit) and `project` (discovered via loom) are the same
      # real dir, so exactly one survives the realpath dedup.
      assert Enum.count(hosts, &same_dir?(&1, project)) == 1
    end

    # Regression (the lightcone topology). A project store whose `.felt` is a REAL
    # directory, plus a parent store whose own `.felt` is a SYMLINK into it — both
    # configured, sharing one `.felt` realpath. The dedup keeps exactly one, and it
    # MUST be the real-directory store: the poller's `list_shuttle_fibers/2` returns
    # `{:ok, []}` for any store whose `.felt` is a symlink, so keeping the symlink
    # store would make every fiber under that realpath vanish from dispatch and the
    # kanban. The symlink store is configured FIRST, so a naive first-wins `uniq_by`
    # would keep it (the pre-fix bug).
    test "dedup keeps the real-.felt store over a symlink-.felt store sharing its realpath" do
      parent = tmp_dir()
      project = Path.join(parent, "lightcone")
      File.mkdir_p!(Path.join(project, ".felt"))
      File.ln_s!(Path.join(project, ".felt"), Path.join(parent, ".felt"))
      Shuttle.Test.Env.put_env("SHUTTLE_STORES", "#{parent},#{project}")

      hosts = FeltStores.configured_stores()

      survivors =
        Enum.filter(hosts, &same_dir?(Path.join(&1, ".felt"), Path.join(project, ".felt")))

      assert length(survivors) == 1
      [survivor] = survivors
      assert File.lstat!(Path.join(survivor, ".felt")).type == :directory
    end
  end

  describe "timeout is world-unknown, never absence" do
    # A wedged felt (runner :timeout) must surface as {:error, :timeout}, not
    # {:error, :not_found}: consumers treat :not_found as authoritative absence
    # and would act against the wrong store (the review's kanban-Resume bug).
    defmodule TimeoutRunner do
      @behaviour Shuttle.Runner
      def cmd("felt", _args, _opts), do: {"felt timed out after 60000ms", :timeout}
    end

    # One store wedged, another resolving: the positive answer must win.
    defmodule SplitRunner do
      @behaviour Shuttle.Runner

      def cmd("felt", ["-C", host, "show", _id, "-j"], _opts) do
        if String.contains?(host, "wedged") do
          {"felt timed out after 60000ms", :timeout}
        else
          {Jason.encode!(%{
             "id" => "debug",
             "path" => Path.join(Shuttle.FeltStores.store_felt_realpath(host), "debug/debug.md")
           }), 0}
        end
      end
    end

    test "resolve_fiber/2 and store_for_fiber/2 report {:error, :timeout}, not :not_found" do
      Shuttle.Test.Env.put_app_env(:felt_stores_runner, TimeoutRunner)
      store = tmp_dir()

      assert {:error, :timeout} = FeltStores.resolve_fiber("some/fiber", [store])
      assert {:error, :timeout} = FeltStores.store_for_fiber("some/fiber", [store])
    end

    test "a positive resolution from another store wins over a wedged one" do
      Shuttle.Test.Env.put_app_env(:felt_stores_runner, SplitRunner)
      wedged = Path.join(tmp_dir(), "wedged")
      healthy = tmp_dir()
      File.mkdir_p!(Path.join(wedged, ".felt"))
      File.mkdir_p!(Path.join(healthy, ".felt"))

      assert {:ok, %{fiber_id: "debug"}} = FeltStores.resolve_fiber("debug", [wedged, healthy])
    end
  end

  defp write_fiber(felt_dir, slug_segments, opts \\ []) do
    leaf = List.last(slug_segments)
    dir = Path.join([felt_dir | slug_segments])
    File.mkdir_p!(dir)
    path = Path.join(dir, "#{leaf}.md")

    id_field =
      case Keyword.get(opts, :id) do
        nil -> ""
        id -> "id: #{id}\n"
      end

    File.write!(path, "---\n#{id_field}name: #{leaf}\n---\n\nBody.\n")
    path
  end

  defp tmp_dir do
    dir = Path.join(System.tmp_dir!(), "felt_stores_test_#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)
    dir
  end

  # Same on-disk directory regardless of path spelling — robust to macOS's
  # `/var -> /private/var` and to a store returned in realpath form.
  defp same_dir?(a, b) do
    with {:ok, sa} <- File.stat(a), {:ok, sb} <- File.stat(b) do
      {sa.major_device, sa.minor_device, sa.inode} == {sb.major_device, sb.minor_device, sb.inode}
    else
      _ -> false
    end
  end
end
