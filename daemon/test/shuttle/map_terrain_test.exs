defmodule Shuttle.MapTerrainTest do
  use ExUnit.Case, async: true

  alias Shuttle.MapTerrain
  alias Shuttle.Test.{Env, FiberUid}

  @moduletag :tmp_dir

  defmodule CountingRunner do
    @behaviour Shuttle.Runner

    def cmd("shuttle", args, _opts) do
      if agent = Shuttle.Env.app(:map_terrain_counter) do
        Agent.update(agent, fn n -> n + 1 end)
      end

      store = store_arg(args)

      case Shuttle.Env.app(:map_terrain_responses) do
        %{} = responses when is_map_key(responses, store) ->
          responses[store]

        _ ->
          rows = Shuttle.Env.app(:map_terrain_rows, %{})
          {Jason.encode!(Map.get(rows, store, [])), 0}
      end
    end

    defp store_arg(["-C", store | _]), do: store
    defp store_arg([_ | rest]), do: store_arg(rest)
    defp store_arg([]), do: nil
  end

  defp write_git_person(repo_root, person) do
    git_dir = Path.join(repo_root, ".git")
    File.mkdir_p!(git_dir)
    File.write!(Path.join(git_dir, "config"), "[felt]\n\tperson = #{person}\n")
  end

  defp write_fiber(felt_dir, id, content) do
    leaf = Path.basename(id)
    path = Path.join([felt_dir, id, leaf <> ".md"])
    File.mkdir_p!(Path.dirname(path))
    File.write!(path, content)
    path
  end

  defp fiber_row(id, overrides \\ %{}) do
    Map.merge(
      %{
        "id" => id,
        "uid" => FiberUid.for(id),
        "name" => id |> Path.basename() |> String.capitalize(),
        "status" => "open",
        "created_at" => "2026-11-15T12:00:00Z",
        "modified_at" => "2026-11-20T12:00:00Z",
        "tags" => []
      },
      overrides
    )
  end

  describe "pure-Elixir .gitignore matching" do
    test "supports directory rules, globs, anchored paths, and negation" do
      rules =
        MapTerrain.parse_gitignore("""
        # comment
        .felt/life/secret/
        *.tmp
        /root-only.md
        drafts/*.md
        !drafts/keep.md
        **/cache/**
        """)

      assert MapTerrain.ignored?(".felt/life/secret/note.md", rules)
      assert MapTerrain.ignored?(".felt/life/secret/sub/deep.md", rules)
      refute MapTerrain.ignored?(".felt/life/public/note.md", rules)

      assert MapTerrain.ignored?("any/dir/scratch.tmp", rules)
      refute MapTerrain.ignored?("any/dir/scratch.md", rules)

      assert MapTerrain.ignored?("root-only.md", rules)
      refute MapTerrain.ignored?("nested/root-only.md", rules)

      assert MapTerrain.ignored?("drafts/drop.md", rules)
      refute MapTerrain.ignored?("drafts/keep.md", rules)

      assert MapTerrain.ignored?("a/b/cache/x.md", rules)
      assert MapTerrain.ignored?("cache/x.md", rules)
    end

    test "escapes regex metacharacters in character classes cleanly" do
      rules =
        MapTerrain.parse_gitignore("""
        note-[a-z].md
        item-[!0-9].md
        special-[a^b\\[].md
        literal-[]x].md
        """)

      assert MapTerrain.ignored?("note-k.md", rules)
      refute MapTerrain.ignored?("note-5.md", rules)

      assert MapTerrain.ignored?("item-a.md", rules)
      refute MapTerrain.ignored?("item-3.md", rules)

      assert MapTerrain.ignored?("special-^.md", rules)
      assert MapTerrain.ignored?("special-[.md", rules)
      refute MapTerrain.ignored?("special-z.md", rules)

      assert MapTerrain.ignored?("literal-].md", rules)
      assert MapTerrain.ignored?("literal-x.md", rules)
      refute MapTerrain.ignored?("literal-y.md", rules)
    end

    test "fails closed when a .gitignore pattern fails to compile" do
      # Out-of-order range [z-a] fails PCRE compilation: non-negated rule fails closed
      # (ignores conservatively), negated rule does not un-ignore anything.
      rules = MapTerrain.parse_gitignore("[z-a].md\n")
      assert MapTerrain.ignored?("anything/secret.md", rules)

      neg_rules = MapTerrain.parse_gitignore("*.md\n![z-a].md\n")
      assert MapTerrain.ignored?("keep.md", neg_rules)
    end
  end

  describe "ms_to_iso/1" do
    test "formats valid millisecond timestamps and safely returns nil for out-of-range values" do
      assert MapTerrain.ms_to_iso(1_700_000_000_000) == "2023-11-14T22:13:20.000Z"
      assert MapTerrain.ms_to_iso(0) == nil
      assert MapTerrain.ms_to_iso(-1) == nil
      assert MapTerrain.ms_to_iso(nil) == nil
      # Year > 9999 (e.g. max 48-bit ULID timestamp) returns nil instead of raising.
      assert MapTerrain.ms_to_iso(281_474_976_710_655) == nil
      assert MapTerrain.ms_to_iso(999_999_999_999_999_999) == nil
    end
  end

  describe "city_state/6" do
    test "maps live columns, turns, active asks, and fallback document status" do
      assert MapTerrain.city_state("tempered", nil, "closed", nil, "oneshot") == "closed"
      assert MapTerrain.city_state("discarded", nil, "closed", nil, "oneshot") == "closed"
      assert MapTerrain.city_state("in_flight", "question", "active", nil, "oneshot") == "ask"
      assert MapTerrain.city_state("in_flight", "blocked", "active", nil, "oneshot") == "ask"
      assert MapTerrain.city_state("in_flight", "idle", "active", nil, "oneshot") == "working"
      assert MapTerrain.city_state("awaiting_review", "none", "closed", nil, "oneshot") == "review"
      assert MapTerrain.city_state("in_flight", "working", "active", nil, "oneshot") == "working"
      assert MapTerrain.city_state("drafts", "none", "open", nil, "oneshot") == "draft"
      assert MapTerrain.city_state("resting", "none", "open", "stashed", "oneshot") == "resting"

      assert MapTerrain.city_state("roles", "question", "open", nil, "standing") == "ask"
      assert MapTerrain.city_state("roles", "none", "open", nil, "standing") == "resting"
      assert MapTerrain.city_state("resting", "blocked", "open", "stashed", "oneshot") == "ask"
      assert MapTerrain.city_state("resting", "idle", "open", "stashed", "oneshot") == "resting"

      # Active non-empty ask promotes to ask; stale/empty/whitespace asks do not
      assert MapTerrain.city_state("resting", "none", "open", "stashed", "oneshot", %{"text" => "stale"}) == "resting"
      assert MapTerrain.city_state("in_flight", "working", "active", nil, "oneshot", %{}) == "working"
      assert MapTerrain.city_state("in_flight", "working", "active", nil, "oneshot", %{"text" => "   "}) == "working"
      assert MapTerrain.city_state("in_flight", "working", "active", nil, "oneshot", %{"text" => "Need input"}) == "ask"
      assert MapTerrain.city_state("awaiting_review", "none", "closed", nil, "oneshot", %{"text" => "old ask"}) == "review"

      assert MapTerrain.city_state(nil, nil, "closed", nil, "oneshot") == "closed"
      assert MapTerrain.city_state(nil, nil, "active", nil, "oneshot", %{"text" => "Offline ask"}) == "ask"
      assert MapTerrain.city_state(nil, nil, "active", nil, "oneshot", %{"text" => "  "}) == "resting"
      assert MapTerrain.city_state(nil, nil, "open", nil, "oneshot", %{"text" => "Stale ask"}) == "draft"
      assert MapTerrain.city_state(nil, nil, "open", "stashed", "oneshot") == "resting"
      assert MapTerrain.city_state(nil, nil, "open", nil, "standing") == "resting"
      assert MapTerrain.city_state(nil, nil, "active", nil, "oneshot") == "resting"
      assert MapTerrain.city_state(nil, nil, "open", nil, "oneshot") == "draft"
    end
  end

  describe "build/1" do
    test "filters .gitignore rules, configured exclude entries, and escaping symlinks across base and mounted substores",
         %{tmp_dir: dir} do
      store = Path.join(dir, "main-store")
      felt = Path.join(store, ".felt")
      shared_store = Path.join(dir, "shared-store")
      shared_felt = Path.join(shared_store, ".felt")
      outside = Path.join(dir, "outside-secret.md")

      File.mkdir_p!(felt)
      File.mkdir_p!(shared_felt)
      File.write!(outside, "---\nname: Outside\n---\nsecret")
      File.ln_s!(shared_felt, Path.join(felt, "shared"))

      File.write!(Path.join(store, ".gitignore"), ".felt/ignored-dir/\n*.secret.md\n")
      File.write!(Path.join(felt, ".gitignore"), "felt-ignored/\n")
      File.write!(Path.join(shared_store, ".gitignore"), ".felt/hidden/\n")

      # Allowed base fibers (5 fibers under alpha -> full continent)
      for n <- 1..5 do
        id = "alpha/note-#{n}"
        write_fiber(felt, id, "---\nname: Note #{n}\n---\nbody #{n}\n")
      end

      # Configured exclude & gitignored base fibers
      write_fiber(felt, "life/private-zone/diary", "---\nname: Diary\n---\nprivate")
      write_fiber(felt, "scratch/drafts/note", "---\nname: Draft\n---\nprivate")
      write_fiber(felt, "ignored-dir/skip", "---\nname: Ignored\n---\nskip")
      write_fiber(felt, "felt-ignored/skip2", "---\nname: Felt Ignored\n---\nskip")

      # Escaping symlink directly inside .felt
      File.mkdir_p!(Path.join(felt, "escape"))
      File.ln_s!(outside, Path.join(felt, "escape/escape.md"))

      # Mounted substore fibers (5 fibers under shared/beta -> shared continent)
      for n <- 1..5 do
        write_fiber(shared_felt, "beta/item-#{n}", "---\nname: Shared #{n}\n---\nshared body")
      end

      # Gitignored in mounted substore
      write_fiber(shared_felt, "hidden/secret", "---\nname: Hidden\n---\nsecret")

      rows =
        Enum.map(1..5, &fiber_row("alpha/note-#{&1}")) ++
          [
            fiber_row("life/private-zone/diary"),
            fiber_row("scratch/drafts/note"),
            fiber_row("ignored-dir/skip"),
            fiber_row("felt-ignored/skip2"),
            fiber_row("escape"),
            fiber_row("shared/hidden/secret")
          ] ++
          Enum.map(1..5, &fiber_row("shared/beta/item-#{&1}"))

      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain} =
               MapTerrain.build(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{
                   merge: %{},
                   display: %{},
                   exclude: ["private-zone", "scratch/drafts"],
                   guild_roots: []
                 }
               )

      continent_ids = Enum.map(terrain["continents"], & &1["id"])
      assert continent_ids == ["alpha", "shared/beta"]

      alpha = Enum.find(terrain["continents"], &(&1["id"] == "alpha"))
      beta = Enum.find(terrain["continents"], &(&1["id"] == "shared/beta"))

      assert alpha["total"] == 5
      assert alpha["shared"] == false
      assert beta["total"] == 5
      assert beta["shared"] == true

      all_item_ids =
        terrain["areas"]
        |> Enum.flat_map(& &1["fiberItems"])
        |> Enum.map(& &1["id"])

      refute "life/private-zone/diary" in all_item_ids
      refute "scratch/drafts/note" in all_item_ids
      refute "ignored-dir/skip" in all_item_ids
      refute "felt-ignored/skip2" in all_item_ids
      refute "escape" in all_item_ids
      refute "shared/hidden/secret" in all_item_ids
    end

    test "computes wikilinks, code-fence stripping, citedBy, areaLinks, domainLinks, guild, shoals, and live overlay",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)

      # Continent A with two areas (a1, a2) and two constitutions (parent + child)
      a1_uid = FiberUid.for("alpha/a1")
      a2_uid = FiberUid.for("alpha/a1/sub")
      b1_uid = FiberUid.for("beta/b1")

      a1_path =
        write_fiber(
          felt,
          "alpha/a1",
          """
          ---
          name: Alpha Hub
          see: "[[alpha/a2|A2]]"
          ---
          Links to [[alpha/a2#section]] and [[beta/b1]].
          Ignored in code: `[[alpha/ignored-inline]]`
          ```
          [[alpha/ignored-fence]]
          ```
          """
        )

      # Sibling tapestry.html triggers hasTapestry: true
      File.write!(Path.join(Path.dirname(a1_path), "tapestry.html"), "<html></html>")

      write_fiber(felt, "alpha/a1/sub", "---\nname: Sub\n---\nLinks back to [[alpha/a2]].\n")
      write_fiber(felt, "alpha/a2", "---\nname: Area Two\n---\nPlain note.\n")
      write_fiber(felt, "alpha/a3", "---\nname: Area Three\n---\nPlain note.\n")
      write_fiber(felt, "alpha/a4", "---\nname: Area Four\n---\nPlain note.\n")

      # Continent B (5 fibers)
      for n <- 1..5 do
        write_fiber(felt, "beta/b#{n}", "---\nname: Beta #{n}\n---\nRef [[alpha/a1]].\n")
      end

      # Guild root
      write_fiber(felt, "roles/steward", "---\nname: Steward\n---\nGuild role.\n")
      write_fiber(felt, "practices/testing", "---\nname: Testing\n---\nGuild practice.\n")

      # Small stray -> shoals
      write_fiber(felt, "misc-note/one", "---\nname: Misc One\n---\nStray.\n")

      # Small stray tagged "task" -> dropped
      write_fiber(felt, "chore", "---\nname: Chore\n---\nDropped reminder.\n")

      rows = [
        fiber_row("alpha/a1", %{
          "uid" => a1_uid,
          "name" => "Alpha Hub",
          "status" => "active",
          "tags" => ["decision"],
          "shuttle" => %{
            "host" => "host-a",
            "agent" => "claude-opus",
            "kind" => "oneshot",
            "role" => "orchestrator",
            "channel" => "ops"
          }
        }),
        fiber_row("alpha/a1/sub", %{
          "uid" => a2_uid,
          "name" => "Alpha Sub",
          "status" => "active",
          "depends_on" => ["beta/b1"],
          "inputs" => [%{"from" => "alpha/a2"}],
          "shuttle" => %{"host" => "host-b", "kind" => "standing"}
        }),
        fiber_row("alpha/a2"),
        fiber_row("alpha/a3"),
        fiber_row("alpha/a4"),
        fiber_row("beta/b1", %{
          "uid" => b1_uid,
          "status" => "closed",
          "tempered" => false,
          "shuttle" => %{"host" => "host-a", "kind" => "oneshot"}
        }),
        fiber_row("beta/b2"),
        fiber_row("beta/b3"),
        fiber_row("beta/b4"),
        fiber_row("beta/b5"),
        fiber_row("roles/steward"),
        fiber_row("practices/testing"),
        fiber_row("misc-note/one"),
        fiber_row("chore", %{"tags" => ["task"]})
      ]

      live_by_uid = %{
        a1_uid => %{
          column: "in_flight",
          turn: "working",
          origin: "host-a",
          rex_session: "Alpha"
        },
        a2_uid => %{
          column: "in_flight",
          turn: "question",
          origin: "host-b",
          rex_session: nil
        }
      }

      origins = %{
        "host-a" => %{"stale" => false, "fibers" => 2},
        "host-b" => %{"stale" => true, "fibers" => 1}
      }

      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain} =
               MapTerrain.build(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {live_by_uid, origins},
                 map_config: %{merge: %{}, display: %{}}
               )

      assert terrain["origins"] == origins

      cont_by_id = Map.new(terrain["continents"], &{&1["id"], &1})
      assert Map.keys(cont_by_id) |> Enum.sort() == ["alpha", "beta", "guild", "shoals"]
      assert cont_by_id["guild"]["kind"] == "guild"
      assert cont_by_id["guild"]["name"] == "Practices & Roles"
      assert cont_by_id["guild"]["total"] == 2
      assert cont_by_id["shoals"]["kind"] == "shoals"
      assert cont_by_id["shoals"]["name"] == "Unfiled Shoals"
      assert cont_by_id["shoals"]["total"] == 1
      assert cont_by_id["alpha"]["decisionCount"] == 1

      # areaLinks requires w >= 2: alpha/a1 -> alpha/a2 happens twice (a1 + a1/sub both link a2)
      assert %{"a" => "alpha/a1", "b" => "alpha/a2", "w" => 2} in terrain["areaLinks"]

      area_by_id = Map.new(terrain["areas"], &{&1["id"], &1})
      assert area_by_id["alpha/a1"]["uid"] == a1_uid
      assert area_by_id["alpha/a1"]["bornAt"] == "2026-11-15T12:00:00.000Z"
      refute Map.has_key?(Enum.find(terrain["continents"], &(&1["id"] == "alpha")), "uid")

      # domainLinks between alpha and beta: 5 beta fibers link alpha/a1 + 2 alpha fibers link beta/b1 = 7
      assert %{"a" => "alpha", "b" => "beta", "w" => 7} in terrain["domainLinks"]

      city_by_id = Map.new(terrain["cities"], &{&1["id"], &1})

      a1_city = city_by_id["alpha/a1"]
      assert a1_city["state"] == "working"
      assert a1_city["live"] == true
      assert a1_city["origin"] == "host-a"
      assert a1_city["host"] == "host-a"
      assert a1_city["rexSession"] == "Alpha"
      assert a1_city["hasTapestry"] == true
      assert a1_city["isOrchestrator"] == true
      assert a1_city["citedBy"] == 5

      a2_city = city_by_id["alpha/a1/sub"]
      assert a2_city["state"] == "ask"
      assert a2_city["parent"] == "alpha/a1"
      assert a2_city["origin"] == "host-b"
      assert a2_city["kind"] == "standing"

      b1_city = city_by_id["beta/b1"]
      assert b1_city["state"] == "closed"
      assert b1_city["tempered"] == false
      assert b1_city["live"] == false
      assert b1_city["citedBy"] == 2
    end

    test "identity_fields falls back to ULID timestamp, omits unknown bornAt, and guards empty uid",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)

      # 01ARZ3NDEKTSV4RRFFQ69G5FAV encodes 2016-07-30T23:54:10.259Z
      ulid_only = "01ARZ3NDEKTSV4RRFFQ69G5FAV"

      for id <- ["gamma/from-ulid", "gamma/non-ulid", "gamma/empty-uid", "gamma/extra1", "gamma/extra2"] do
        write_fiber(felt, id, "---\nname: #{id}\n---\n")
      end

      rows = [
        fiber_row("gamma/from-ulid", %{"uid" => ulid_only, "created_at" => nil}),
        fiber_row("gamma/non-ulid", %{"uid" => "custom-id", "created_at" => nil}),
        fiber_row("gamma/empty-uid", %{"uid" => "", "created_at" => "2026-11-15T12:00:00Z"}),
        fiber_row("gamma/extra1"),
        fiber_row("gamma/extra2")
      ]

      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain} =
               MapTerrain.build(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      area_by_id = Map.new(terrain["areas"], &{&1["id"], &1})
      assert area_by_id["gamma/from-ulid"]["uid"] == ulid_only
      assert area_by_id["gamma/from-ulid"]["bornAt"] == "2016-07-30T23:54:10.259Z"

      assert area_by_id["gamma/non-ulid"]["uid"] == "custom-id"
      refute Map.has_key?(area_by_id["gamma/non-ulid"], "bornAt")

      refute Map.has_key?(area_by_id["gamma/empty-uid"], "uid")
      assert area_by_id["gamma/empty-uid"]["bornAt"] == "2026-11-15T12:00:00.000Z"
    end

    test "applies optional map.json merge, display, quiet, exclude, and guild_roots, ignoring unknown keys",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      shared_store = Path.join(dir, "shared-store")
      shared_felt = Path.join(shared_store, ".felt")
      File.mkdir_p!(felt)
      File.mkdir_p!(shared_felt)
      File.ln_s!(shared_felt, Path.join(felt, "team"))

      for n <- 1..5 do
        write_fiber(felt, "part-a/f#{n}", "---\nname: A#{n}\n---\n")
        write_fiber(felt, "part-b/f#{n}", "---\nname: B#{n}\n---\n")
        write_fiber(shared_felt, "quiet-proj/q#{n}", "---\nname: Q#{n}\n---\n")
      end

      write_fiber(felt, "meta/note", "---\nname: Meta\n---\n")
      write_fiber(felt, "vault/secret", "---\nname: Secret\n---\n")

      rows =
        Enum.map(1..5, &fiber_row("part-a/f#{&1}")) ++
          Enum.map(1..5, &fiber_row("part-b/f#{&1}")) ++
          Enum.map(1..5, &fiber_row("team/quiet-proj/q#{&1}")) ++
          [fiber_row("meta/note"), fiber_row("vault/secret")]

      config_path = Path.join(dir, "map.json")

      File.write!(
        config_path,
        Jason.encode!(%{
          "merge" => %{"part-a" => "unified", "part-b" => "unified"},
          "display" => %{"unified" => "Unified Lab"},
          "quiet" => ["unified"],
          "exclude" => ["vault"],
          "guild_roots" => ["meta"],
          "shared_rollup" => %{
            "mount" => "team",
            "target" => "team/archive",
            "max_cities" => 2
          }
        })
      )

      Env.put_env("SHUTTLE_MAP_CONFIG", config_path)
      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain} =
               MapTerrain.build(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}}
               )

      assert terrain["mapConfig"] == %{"quiet" => ["unified"]}

      cont_by_id = Map.new(terrain["continents"], &{&1["id"], &1})
      assert Map.keys(cont_by_id) |> Enum.sort() == ["guild", "team/quiet-proj", "unified"]
      assert cont_by_id["guild"]["total"] == 1
      assert cont_by_id["unified"]["name"] == "Unified Lab"
      assert cont_by_id["unified"]["total"] == 10
      assert cont_by_id["team/quiet-proj"]["total"] == 5

      unified_areas =
        terrain["areas"]
        |> Enum.filter(&(&1["continent"] == "unified"))
        |> Enum.map(& &1["id"])
        |> Enum.sort()

      assert unified_areas == ["part-a", "part-b"]

      all_ids = terrain["areas"] |> Enum.flat_map(& &1["fiberItems"]) |> Enum.map(& &1["id"])
      refute "vault/secret" in all_ids
    end

    test "rolls up shared-mount subtrees owned solely by another person into one continent per person without config",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      shared_store = Path.join(dir, "shared-store")
      shared_felt = Path.join(shared_store, ".felt")
      File.mkdir_p!(felt)
      File.mkdir_p!(shared_felt)
      File.ln_s!(shared_felt, Path.join(felt, "team"))

      # Subtree owned solely by Bob (with >2 active cities and qualified + bare roles) -> rolls into team/bob.
      for n <- 1..5 do
        write_fiber(shared_felt, "bob-big/c#{n}", "---\nname: Bob Big #{n}\n---\n")
      end

      # Small subtree owned solely by Bob (<=4 fibers, 0 cities) -> rolls into team/bob rather than shoals.
      write_fiber(shared_felt, "bob-small/note", "---\nname: Bob Small\n---\n")

      # Subtree owned solely by Carol (mix of qualified + bare known person) -> rolls into team/carol.
      for n <- 1..5 do
        write_fiber(shared_felt, "carol-proj/c#{n}", "---\nname: Carol #{n}\n---\n")
      end

      # Two-collaborator subtree (Bob and Carol, neither Alice) -> stays its own continent.
      for n <- 1..6 do
        write_fiber(shared_felt, "bc-collab/x#{n}", "---\nname: Collab #{n}\n---\n")
      end

      # Joint subtree with both Alice (own person) and Bob -> stays its own continent.
      for n <- 1..5 do
        write_fiber(shared_felt, "joint/j#{n}", "---\nname: Joint #{n}\n---\n")
      end

      # Unowned subtree (no roles at all) -> stays its own continent.
      for n <- 1..5 do
        write_fiber(shared_felt, "reference/r#{n}", "---\nname: Ref #{n}\n---\n")
      end

      # Bare-office-only subtree with an office never seen as <office>/<person> -> unowned, stays its own continent.
      for n <- 1..5 do
        write_fiber(shared_felt, "office-only/o#{n}", "---\nname: Office #{n}\n---\n")
      end

      # Legacy shuttle.role/shuttle.person fallback without top-level role -> rolls into team/bob.
      write_fiber(shared_felt, "bob-legacy/l1", "---\nname: Bob Legacy\n---\n")

      # Base-store subtree with another person's role and a stray task fiber -> never rolled up, task still drops.
      for n <- 1..5 do
        write_fiber(felt, "personal-proj/p#{n}", "---\nname: Personal #{n}\n---\n")
      end

      write_fiber(felt, "stray-task", "---\nname: Stray Task\ntags: [task]\n---\n")

      rows =
        Enum.map(1..5, fn n ->
          fiber_row("team/bob-big/c#{n}", %{
            "role" => if(rem(n, 2) == 0, do: "modeller/bob", else: "bob"),
            "status" => "active",
            "shuttle" => %{"host" => "partner-box", "kind" => "oneshot"}
          })
        end) ++
          [
            fiber_row("team/bob-small/note", %{"role" => "analyst/bob"}),
            fiber_row("team/bob-legacy/l1", %{
              "shuttle" => %{"host" => "partner-box", "kind" => "oneshot", "role" => "modeller", "person" => "bob"}
            })
          ] ++
          Enum.map(1..5, fn n ->
            fiber_row("team/carol-proj/c#{n}", %{
              "role" => if(n == 1, do: "analyst/carol", else: "carol")
            })
          end) ++
          Enum.map(1..3, &fiber_row("team/bc-collab/x#{&1}", %{"role" => "modeller/bob"})) ++
          Enum.map(4..6, &fiber_row("team/bc-collab/x#{&1}", %{"role" => "analyst/carol"})) ++
          [
            fiber_row("team/joint/j1", %{"role" => "alice"}),
            fiber_row("team/joint/j2", %{"role" => "modeller/bob"}),
            fiber_row("team/joint/j3", %{"role" => "modeller/bob"}),
            fiber_row("team/joint/j4"),
            fiber_row("team/joint/j5")
          ] ++
          Enum.map(1..5, &fiber_row("team/reference/r#{&1}")) ++
          Enum.map(1..5, &fiber_row("team/office-only/o#{&1}", %{"role" => "reviewer"})) ++
          Enum.map(1..5, &fiber_row("personal-proj/p#{&1}", %{"role" => "modeller/bob"})) ++
          [fiber_row("stray-task", %{"tags" => ["task"], "role" => "modeller/bob"})]

      write_git_person(store, "alice")
      write_git_person(shared_store, "alice")
      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain} =
               MapTerrain.build(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      cont_by_id = Map.new(terrain["continents"], &{&1["id"], &1})

      assert Map.keys(cont_by_id) |> Enum.sort() == [
               "personal-proj",
               "team/bc-collab",
               "team/bob",
               "team/carol",
               "team/joint",
               "team/office-only",
               "team/reference"
             ]

      assert cont_by_id["team/bob"]["name"] == "Bob"
      assert cont_by_id["team/bob"]["shared"] == true
      assert cont_by_id["team/bob"]["total"] == 7
      assert cont_by_id["team/bob"]["cities"] == 6

      assert cont_by_id["team/carol"]["name"] == "Carol"
      assert cont_by_id["team/carol"]["total"] == 5

      bob_areas =
        terrain["areas"]
        |> Enum.filter(&(&1["continent"] == "team/bob"))
        |> Enum.map(& &1["id"])
        |> Enum.sort()

      assert bob_areas == ["team/bob-big", "team/bob-legacy", "team/bob-small"]
    end

    test "a store named beside the first draws as one mounted there by a symlink does", %{tmp_dir: dir} do
      # One pair of stores twice, the links between them spelled for each arrangement.
      build = fn arrangement, to_team, to_home ->
        home = Path.join([dir, arrangement, "home"])
        team = Path.join([dir, arrangement, "team-repo"])

        for n <- 1..5 do
          write_fiber(Path.join(home, ".felt"), "plans/p#{n}", "See [[#{to_team}proj/x#{n}]].\n")
          write_fiber(Path.join(team, ".felt"), "proj/x#{n}", "From [[#{to_home}plans/p#{n}]], with [[proj/x1]].\n")
          write_fiber(Path.join(team, ".felt"), "bobs/b#{n}", "[[proj/x2]]\n")
        end

        # One id in both stores: each store's bare link means its own.
        write_fiber(Path.join(home, ".felt"), "proj/x1", "home's\n")
        for repo <- [home, team], do: write_git_person(repo, "alice")

        home_rows = [fiber_row("proj/x1") | Enum.map(1..5, &fiber_row("plans/p#{&1}"))]

        team_rows = fn prefix ->
          for n <- 1..5, {id, role} <- [{"proj/x#{n}", "alice"}, {"bobs/b#{n}", "editor/bob"}] do
            fiber_row(prefix <> id, %{"role" => role, "uid" => FiberUid.for("team/" <> id)})
          end
        end

        {home, team, home_rows, team_rows}
      end

      terrain = fn stores, named, rows ->
        Env.put_app_env(:map_terrain_rows, rows)

        {:ok, terrain} =
          MapTerrain.build(
            stores: stores,
            named_stores: named,
            runner: CountingRunner,
            composite: {%{}, %{}},
            now: ~U[2026-12-01 00:00:00Z],
            map_config: %{merge: %{}, display: %{}}
          )

        terrain
      end

      {home, team, home_rows, team_rows} = build.("mounted", "team/", "")
      File.ln_s!(Path.join(team, ".felt"), Path.join(home, ".felt/team"))
      rows = %{home => home_rows ++ team_rows.("team/"), team => team_rows.("")}
      mounted = terrain.([home], [], rows)
      # Listed as well, so that its notes may start work, it is still drawn once.
      assert terrain.([home, team], [], rows) == mounted

      {home, team, home_rows, team_rows} = build.("named", "team:", "home:")
      named = [{"home", Path.join(home, ".felt")}, {"team", Path.join(team, ".felt")}]
      siblings = terrain.([home, team], named, %{home => home_rows, team => team_rows.("")})

      assert "team/bob" in Enum.map(siblings["continents"], & &1["id"])

      assert siblings["domainLinks"] == [
               %{"a" => "plans", "b" => "team/proj", "w" => 10},
               %{"a" => "team/bob", "b" => "team/proj", "w" => 5}
             ]

      assert siblings == mounted
    end

    test "reads felt.person from a real shared git repository when rolling up", %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      shared_store = Path.join(dir, "shared-repo")
      shared_felt = Path.join(shared_store, ".felt")
      File.mkdir_p!(felt)
      File.mkdir_p!(shared_felt)
      File.ln_s!(shared_felt, Path.join(felt, "team"))

      {_, 0} = System.cmd("git", ["-C", shared_store, "init", "-q"])
      {_, 0} = System.cmd("git", ["-C", shared_store, "config", "felt.person", "alice"])

      for n <- 1..5 do
        write_fiber(shared_felt, "other-work/w#{n}", "---\nname: Work #{n}\n---\n")
      end

      rows = Enum.map(1..5, &fiber_row("team/other-work/w#{&1}", %{"role" => "modeller/bob"}))
      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain} =
               MapTerrain.build(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      assert [%{"id" => "team/bob", "name" => "Bob", "total" => 5}] = terrain["continents"]
    end

    test "reads felt.person from a linked worktree gitdir and parses quotes and comments", %{
      tmp_dir: dir
    } do
      common = Path.join(dir, "common.git")
      gitdir = Path.join(common, "worktrees/wt1")
      wt = Path.join(dir, "wt1")
      File.mkdir_p!(gitdir)
      File.mkdir_p!(wt)
      File.write!(Path.join(wt, ".git"), "gitdir: #{gitdir}\n")
      File.write!(Path.join(gitdir, "commondir"), "../..\n")

      File.write!(
        Path.join(common, "config"),
        """
        [core]
        \trepositoryformatversion = 0
        [felt "other"]
        \tperson = ignored
        [Felt]
        \tperson = "Alice" # inline comment
        """
      )

      assert MapTerrain.read_felt_person(wt) == "alice"
    end

    test "returns {:error, reason} when configured stores are non-empty and every store fails, and {:ok, empty} when stores is []",
         %{tmp_dir: dir} do
      store1 = Path.join(dir, "s1")
      store2 = Path.join(dir, "s2")
      File.mkdir_p!(Path.join(store1, ".felt"))
      File.mkdir_p!(Path.join(store2, ".felt"))

      Env.put_app_env(:map_terrain_responses, %{
        store1 => {"boom-1", 1},
        store2 => {"boom-2", 2}
      })

      assert {:error, {:command_error, 2, "boom-2"}} =
               MapTerrain.build(
                 stores: [store1, store2],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      assert {:ok, empty} =
               MapTerrain.build(
                 stores: [],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      assert empty["continents"] == []
      assert empty["areas"] == []
      assert empty["cities"] == []
    end

    test "handles out-of-range ULID timestamps without raising", %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)
      write_fiber(felt, "proj/huge", "---\nname: Huge\n---\n")

      row =
        fiber_row("proj/huge", %{
          "uid" => "7ZZZZZZZZZ0000000000000000",
          "created_at" => nil,
          "modified_at" => nil
        })

      Env.put_app_env(:map_terrain_rows, %{store => [row]})

      assert {:ok, terrain} =
               MapTerrain.build(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      assert [%{"lastUpdated" => nil}] = terrain["continents"]
    end

    test "dates a fiber by its own record before its file, and passes on which felt calls untended",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)
      for id <- ~w(proj/copied proj/kept), do: write_fiber(felt, id, "---\nname: N\n---\n")

      now = DateTime.utc_now()
      day = fn n -> now |> DateTime.add(-n * 86_400, :second) |> DateTime.to_iso8601() end

      # A move to another machine wrote both files today.
      dates = %{"created_at" => day.(400), "modified_at" => day.(0)}

      rows = [
        fiber_row("proj/copied", Map.merge(dates, %{"touched_at" => day.(300), "untended" => true})),
        fiber_row("proj/kept", Map.merge(dates, %{"touched_at" => day.(1), "untended" => false}))
      ]

      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain} =
               MapTerrain.build(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      by_segment = Map.new(terrain["tree"], &{Enum.at(&1, 1), &1})
      copied = by_segment["copied"]
      kept = by_segment["kept"]

      assert Enum.at(copied, 6) == 33
      assert Enum.at(copied, 7) == 0.0
      assert Enum.at(kept, 6) == 1
      assert Enum.at(kept, 7) > 0.9
    end
  end

  describe "fetch/1 ETS caching and stale-while-revalidate" do
    test "serves fresh entries from ETS, serves stale while revalidating asynchronously, and coalesces concurrent refreshes",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)
      write_fiber(felt, "proj/a", "---\nname: A\n---\n")
      write_fiber(felt, "proj/b", "---\nname: B\n---\n")

      counter = start_supervised!({Agent, fn -> 0 end})
      Env.put_app_env(:map_terrain_counter, counter)
      Env.put_app_env(:map_terrain_rows, %{store => [fiber_row("proj/a")]})
      MapTerrain.clear_cache()
      on_exit(fn -> MapTerrain.clear_cache() end)

      opts = [
        stores: [store],
        runner: CountingRunner,
        composite: {%{}, %{}},
        map_config: %{merge: %{}, display: %{}}
      ]

      # Cold miss builds synchronously and populates ETS.
      assert :ets.whereis(:shuttle_map_terrain_cache) != :undefined
      assert {:ok, first} = MapTerrain.fetch(opts ++ [monotonic_ms: 1_000])
      assert Agent.get(counter, & &1) == 1
      assert [%{"total" => 1}] = first["continents"]

      # Fresh hit (< 120s) returns cached payload without rebuilding.
      assert {:ok, second} = MapTerrain.fetch(opts ++ [monotonic_ms: 60_000])
      assert second == first
      assert Agent.get(counter, & &1) == 1

      # Mutate backing data and trigger stale fetch (>= 120s): returns stale payload
      # immediately while a single coalesced background task refreshes ETS.
      Env.put_app_env(:map_terrain_rows, %{store => [fiber_row("proj/a"), fiber_row("proj/b")]})
      parent = self()
      stale_opts = opts ++ [monotonic_ms: 121_000, on_refresh: fn -> send(parent, :refreshed) end]

      assert {:ok, stale1} = MapTerrain.fetch(stale_opts)
      assert stale1 == first
      assert {:ok, stale2} = MapTerrain.fetch(stale_opts)
      assert stale2 == first

      assert_receive :refreshed
      refute_receive :refreshed, 50
      assert Agent.get(counter, & &1) == 2

      # Next fetch reads the refreshed entry from ETS.
      assert {:ok, refreshed} = MapTerrain.fetch(opts ++ [monotonic_ms: 121_000])
      assert [%{"total" => 2}] = refreshed["continents"]
      assert Agent.get(counter, & &1) == 2

      # Payload and citers index live under separate ETS keys so citers/2 never copies payload.
      cache_key = Shuttle.Env.scope_key({MapTerrain, :cache})
      assert [{_, _, _}] = :ets.lookup(:shuttle_map_terrain_cache, {:payload, cache_key})
      assert [{_, _, _}] = :ets.lookup(:shuttle_map_terrain_cache, {:index, cache_key})
      assert :ets.lookup(:shuttle_map_terrain_cache, cache_key) == []
      :ets.delete(:shuttle_map_terrain_cache, {:payload, cache_key})
      assert {:ok, %{"id" => "proj/a", "total" => 0}} =
               MapTerrain.citers("proj/a", opts ++ [monotonic_ms: 121_000])
      assert Agent.get(counter, & &1) == 2

      # clear_cache/0 forces a synchronous rebuild.
      MapTerrain.clear_cache()
      assert {:ok, _after_clear} = MapTerrain.fetch(opts ++ [monotonic_ms: 122_000])
      assert Agent.get(counter, & &1) == 3
    end
  end

  describe "the snapshot of the last build" do
    setup %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)
      write_fiber(felt, "proj/a", "---\nname: A\n---\n")
      write_fiber(felt, "proj/b", "---\nname: B\n---\nsee [[proj/a]]\n")

      counter = start_supervised!({Agent, fn -> 0 end})
      Env.put_env("SHUTTLE_DATA_DIR", Path.join(dir, "data"))
      Env.put_app_env(:map_terrain_counter, counter)
      Env.put_app_env(:map_terrain_rows, %{store => [fiber_row("proj/a"), fiber_row("proj/b")]})
      on_exit(fn -> MapTerrain.clear_cache() end)

      opts = [
        stores: [store],
        runner: CountingRunner,
        composite: {%{}, %{}},
        map_config: %{merge: %{}, display: %{}}
      ]

      {:ok, opts: opts, counter: counter}
    end

    defp restart_daemon do
      key = Shuttle.Env.scope_key({MapTerrain, :cache})
      for slot <- [:payload, :index, :body, :names], do: :ets.delete(:shuttle_map_terrain_cache, {slot, key})
    end

    test "answers a restarted daemon at once, with a refresh behind it", %{
      opts: opts,
      counter: counter
    } do
      assert {:ok, body, :fresh} = MapTerrain.fetch_body(opts)
      assert {:ok, names} = MapTerrain.names("proj", opts)
      assert %{"tree" => rows} = names.gzip |> :zlib.gunzip() |> Jason.decode!()
      assert [[-1, "proj", _, _], [0, "a", "A", _], [0, "b", "B", _]] = rows
      assert Agent.get(counter, & &1) == 1

      restart_daemon()
      parent = self()
      opts = opts ++ [on_refresh: fn -> send(parent, :refreshed) end]
      assert {:ok, ^body, :stale} = MapTerrain.fetch_body(opts)
      assert_receive :refreshed, 5_000
      assert Agent.get(counter, & &1) == 2

      # Nothing changed, so the rebuilt map keeps its validator.
      assert {:ok, rebuilt, :fresh} = MapTerrain.fetch_body(opts)
      assert rebuilt.etag == body.etag
      assert MapTerrain.names("proj", opts) == {:ok, names}
    end

    test "is ignored when it was built from another map config, or cannot be read", %{
      opts: opts,
      counter: counter
    } do
      assert {:ok, _body, :fresh} = MapTerrain.fetch_body(opts)
      restart_daemon()

      other = Keyword.put(opts, :map_config, %{exclude: ["proj/b"]} |> Map.merge(opts[:map_config]))
      assert {:ok, _body, :fresh} = MapTerrain.fetch_body(other)
      assert Agent.get(counter, & &1) == 2

      restart_daemon()
      File.write!(Path.join(Shuttle.data_dir(), "map-terrain.snapshot"), "not a term")
      assert {:ok, _body, :fresh} = MapTerrain.fetch_body(other)
      assert Agent.get(counter, & &1) == 3
    end
  end

  describe "tree emission, lineage-excluding citations, and citers/2" do
    defp rebuild_tree_ids(rows) do
      rows
      |> Enum.with_index()
      |> Enum.reduce(%{}, fn {[parent_idx, seg | _], idx}, acc ->
        id =
          cond do
            parent_idx == -1 -> seg
            String.starts_with?(seg, "/") -> String.slice(seg, 1..-1//1)
            true -> Map.fetch!(acc, parent_idx) <> "/" <> seg
          end

        Map.put(acc, idx, id)
      end)
    end

    test "rebuilds exact ids across nested paths, mounts, rollups, merges, guild and shoals and matches citers/2",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      shared_store = Path.join(dir, "shared-store")
      shared_felt = Path.join(shared_store, ".felt")
      File.mkdir_p!(felt)
      File.mkdir_p!(shared_felt)
      File.ln_s!(shared_felt, Path.join(felt, "team"))

      # Tree under alpha:
      # alpha (dir index fiber)
      #   alpha/dir1 (dir index fiber)
      #     alpha/dir1/sub (virtual dir - no index .md!)
      #       alpha/dir1/sub/leaf1
      #       alpha/dir1/sub/leaf2
      #   alpha/dir2 (dir index fiber)
      #     alpha/dir2/ext1
      #     alpha/dir2/ext2
      # Plus beta/b1..b5 (another continent), roles/steward (guild), stray/x (shoals),
      # mounted substore team/ with shared project team/joint/j1..j5 and ownership rollup
      # team/bob-work/w1 -> team/bob, plus config.merge part-a + part-b -> unified.
      #
      # Links:
      # - Lineal links (MUST NOT count):
      #   alpha -> alpha/dir1, alpha -> alpha/dir1/sub/leaf1
      #   alpha/dir1 -> alpha, alpha/dir1 -> alpha/dir1/sub/leaf1
      #   alpha/dir1/sub/leaf1 -> alpha/dir1, alpha/dir1/sub/leaf1 -> alpha
      # - Internal sibling link inside alpha/dir1/sub:
      #   alpha/dir1/sub/leaf1 -> alpha/dir1/sub/leaf2
      #   (Counts for leaf2, MUST NOT count for alpha/dir1/sub, alpha/dir1, or alpha!)
      # - External multi-target links from alpha/dir2/ext1:
      #   ext1 -> leaf1 (twice!) and ext1 -> leaf2 and ext1 -> alpha/dir1
      #   (Counts once for leaf1, once for leaf2, once for dir1 fiber, ONCE for dir1/sub with count=2, ONCE for dir1 dir with count=3, NOT for alpha!)
      # - External link from beta/b1:
      #   beta/b1 -> leaf1 and beta/b1 -> alpha/dir2/ext1
      #   (Counts for leaf1, dir1/sub, dir1, alpha, ext1, dir2!)
      write_fiber(
        felt,
        "alpha",
        "---\nname: Alpha Root\n---\n[[alpha/dir1]] [[alpha/dir1/sub/leaf1]]\n"
      )

      write_fiber(
        felt,
        "alpha/dir1",
        "---\nname: Dir One\n---\n[[alpha]] [[alpha/dir1/sub/leaf1]]\n"
      )

      write_fiber(
        felt,
        "alpha/dir1/sub/leaf1",
        "---\nname: Leaf One\n---\n[[alpha/dir1]] [[alpha]] [[alpha/dir1/sub/leaf2]]\n"
      )

      write_fiber(felt, "alpha/dir1/sub/leaf2", "---\nname: Leaf Two\n---\nNo links.\n")

      write_fiber(
        felt,
        "alpha/dir2",
        "---\nname: Dir Two\n---\nLinks [[alpha/dir1/sub/leaf2]]\n"
      )

      write_fiber(
        felt,
        "alpha/dir2/ext1",
        "---\nname: Ext One\n---\n[[alpha/dir1/sub/leaf1]] [[alpha/dir1/sub/leaf1#sec]] [[alpha/dir1/sub/leaf2]] [[alpha/dir1]]\n"
      )

      write_fiber(felt, "alpha/dir2/ext2", "---\nname: Ext Two\n---\nPlain.\n")

      write_fiber(
        felt,
        "beta/b1",
        "---\nname: Beta One\n---\n[[alpha/dir1/sub/leaf1]] [[alpha/dir2/ext1]]\n"
      )

      for n <- 2..5 do
        write_fiber(felt, "beta/b#{n}", "---\nname: Beta #{n}\n---\nRef [[beta/b1]].\n")
      end

      write_fiber(felt, "roles/steward", "---\nname: Steward\n---\nRef [[alpha/dir1/sub/leaf1]].\n")
      write_fiber(felt, "stray/x", "---\nname: Stray X\n---\n")

      for n <- 1..5 do
        write_fiber(shared_felt, "joint/j#{n}", "---\nname: Joint #{n}\n---\n")
        write_fiber(felt, "part-a/f#{n}", "---\nname: Part A #{n}\n---\n")
        write_fiber(felt, "part-b/f#{n}", "---\nname: Part B #{n}\n---\nRef [[part-a/f1]].\n")
      end

      write_fiber(shared_felt, "bob-work/w1", "---\nname: Bob Work\n---\nRef [[team/joint/j1]].\n")

      rows =
        [
          fiber_row("alpha"),
          fiber_row("alpha/dir1"),
          fiber_row("alpha/dir1/sub/leaf1", %{"tags" => ["decision"]}),
          fiber_row("alpha/dir1/sub/leaf2"),
          fiber_row("alpha/dir2"),
          fiber_row("alpha/dir2/ext1", %{
            "status" => "active",
            "shuttle" => %{"host" => "host-a", "kind" => "oneshot"}
          }),
          fiber_row("alpha/dir2/ext2"),
          fiber_row("beta/b1", %{
            "status" => "active",
            "shuttle" => %{"host" => "host-b", "kind" => "oneshot"}
          }),
          fiber_row("beta/b2"),
          fiber_row("beta/b3"),
          fiber_row("beta/b4"),
          fiber_row("beta/b5"),
          fiber_row("roles/steward"),
          fiber_row("stray/x"),
          fiber_row("team/bob-work/w1", %{"role" => "modeller/bob"})
        ] ++
          Enum.map(1..5, &fiber_row("team/joint/j#{&1}")) ++
          Enum.map(1..5, &fiber_row("part-a/f#{&1}")) ++
          Enum.map(1..5, &fiber_row("part-b/f#{&1}"))

      write_git_person(store, "alice")
      write_git_person(shared_store, "alice")
      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain, index} =
               MapTerrain.build_with_index(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{
                   merge: %{"part-a" => "unified", "part-b" => "unified"},
                   display: %{},
                   pins: %{}
                 }
               )

      tree = terrain["tree"]
      id_by_idx = rebuild_tree_ids(tree)
      row_by_id = Map.new(Enum.with_index(tree), fn {row, idx} -> {id_by_idx[idx], row} end)

      # Every tree row has a unique id and topological parent index (< idx).
      assert map_size(row_by_id) == length(tree)

      for {[parent_idx | _], idx} <- Enum.with_index(tree) do
        assert parent_idx < idx
      end

      # Every input fiber id (plus virtual dirs, mounts, rollups, merges, guild, shoals) is rebuilt exactly.
      for r <- rows do
        assert Map.has_key?(row_by_id, r["id"]), "missing #{r["id"]} in rebuilt tree"
      end

      assert Map.has_key?(row_by_id, "alpha/dir1/sub")
      assert Map.has_key?(row_by_id, "guild")
      assert Map.has_key?(row_by_id, "shoals")
      assert Map.has_key?(row_by_id, "team/joint")
      assert Map.has_key?(row_by_id, "team/bob")
      assert Map.has_key?(row_by_id, "team/bob-work")
      assert Map.has_key?(row_by_id, "unified")
      assert Map.has_key?(row_by_id, "part-a")
      assert Map.has_key?(row_by_id, "part-b")

      # Merged continent areas match depth-1 tree nodes and citation counts.
      assert Enum.find(terrain["areas"], &(&1["id"] == "part-a"))["citedBy"] == 5
      assert Enum.at(row_by_id["part-a"], 9) == 5
      assert {:ok, %{"total" => 5}} = MapTerrain.citers("part-a", index: index)
      assert {:ok, %{"total" => 1}} = MapTerrain.citers("team/joint", index: index)

      # Virtual dir has is_fiber=0, is_directory=8
      sub_row = row_by_id["alpha/dir1/sub"]
      assert Enum.at(sub_row, 6) == 8
      assert length(sub_row) == 10

      # leaf1: cited by ext1 (once despite duplicate link), beta/b1, roles/steward = 3. Lineal links from alpha & alpha/dir1 excluded.
      leaf1_row = row_by_id["alpha/dir1/sub/leaf1"]
      assert Enum.at(leaf1_row, 4) == 3
      assert {:ok, leaf1_citers} = MapTerrain.citers("alpha/dir1/sub/leaf1", index: index)
      assert leaf1_citers["isDirectory"] == false
      assert leaf1_citers["total"] == 3
      assert length(leaf1_citers["citers"]) == 3
      assert Enum.map(leaf1_citers["citers"], & &1["id"]) |> Enum.sort() == [
               "alpha/dir2/ext1",
               "beta/b1",
               "roles/steward"
             ]

      # Sorted by citer's own citers desc: beta/b1 has 4 own citers (b2..b5), ext1 has 1 (beta/b1), steward has 0
      assert Enum.map(leaf1_citers["citers"], & &1["id"]) == [
               "beta/b1",
               "alpha/dir2/ext1",
               "roles/steward"
             ]

      # leaf2: cited by leaf1 (sibling, non-lineal!), alpha/dir2, alpha/dir2/ext1 = 3.
      assert Enum.at(row_by_id["alpha/dir1/sub/leaf2"], 4) == 3
      assert {:ok, leaf2_citers} = MapTerrain.citers("alpha/dir1/sub/leaf2", index: index)
      assert leaf2_citers["total"] == 3

      # Directory alpha/dir1/sub: external citers are ext1 (count=2: leaf1+leaf2), alpha/dir2 (count=1: leaf2),
      # beta/b1 (count=1: leaf1), roles/steward (count=1: leaf1) = 4. leaf1->leaf2 internal link excluded!
      assert Enum.at(sub_row, 9) == 4
      assert {:ok, sub_citers} = MapTerrain.citers("alpha/dir1/sub", index: index)
      assert sub_citers["isDirectory"] == true
      assert sub_citers["total"] == 4
      assert length(sub_citers["citers"]) == 4
      ext1_entry = Enum.find(sub_citers["citers"], &(&1["id"] == "alpha/dir2/ext1"))
      assert ext1_entry["count"] == 2
      assert ext1_entry["host"] == "host-a"
      assert ext1_entry["isThread"] == true

      # Directory alpha/dir1: own fiber citers = 1 (ext1 only; alpha & leaf1 are lineal).
      # Subtree citers = 4 (ext1 with count=3, alpha/dir2 count=1, beta/b1 count=1, roles/steward count=1).
      dir1_row = row_by_id["alpha/dir1"]
      assert Enum.at(dir1_row, 4) == 1
      assert Enum.at(dir1_row, 9) == 4
      area_dir1 = Enum.find(terrain["areas"], &(&1["id"] == "alpha/dir1"))
      assert area_dir1["citedBy"] == 4

      assert {:ok, dir1_citers} = MapTerrain.citers("alpha/dir1", index: index)
      assert dir1_citers["total"] == 4
      assert Enum.find(dir1_citers["citers"], &(&1["id"] == "alpha/dir2/ext1"))["count"] == 3

      # scope: "fiber" on directory index fiber matches its own fiber count (1)
      assert {:ok, dir1_fiber_citers} = MapTerrain.citers("alpha/dir1", index: index, scope: "fiber")
      assert dir1_fiber_citers["isDirectory"] == false
      assert dir1_fiber_citers["total"] == 1
      assert Enum.map(dir1_fiber_citers["citers"], & &1["id"]) == ["alpha/dir2/ext1"]

      # Continent alpha: external citers = beta/b1 (count=2) and roles/steward (count=1) = 2.
      cont_alpha = Enum.find(terrain["continents"], &(&1["id"] == "alpha"))
      assert cont_alpha["citedBy"] == 2
      assert {:ok, alpha_citers} = MapTerrain.citers("alpha", index: index)
      assert alpha_citers["total"] == 2
      assert length(alpha_citers["citers"]) == 2

      # Missing id returns :not_found
      assert {:error, :not_found} = MapTerrain.citers("no/such/fiber", index: index)
    end

    test "counts outside fibers citing only a directory's or continent's index fiber so badges and citers/2 agree on every directory",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)

      # alpha (continent index) -> alpha/dir1 (dir index) -> alpha/dir1/leaf
      # alpha/dir2/only-index cites ONLY alpha/dir1 (the directory index fiber, not any child).
      # beta/b1 cites ONLY alpha (the continent index fiber, not any child).
      # beta/b2 cites ONLY alpha/dir1 (outside alpha, citing only dir1's index).
      write_fiber(felt, "alpha", "---\nname: Alpha\n---\nRoot index.\n")
      write_fiber(felt, "alpha/dir1", "---\nname: Dir One\n---\nDir index.\n")
      write_fiber(felt, "alpha/dir1/leaf", "---\nname: Leaf\n---\nChild of dir1.\n")
      write_fiber(felt, "alpha/dir2/only-index", "---\nname: Only Index\n---\nSee [[alpha/dir1]].\n")
      write_fiber(felt, "alpha/dir2/other", "---\nname: Other\n---\nPlain.\n")

      write_fiber(felt, "beta/b1", "---\nname: Beta One\n---\nSee [[alpha]].\n")
      write_fiber(felt, "beta/b2", "---\nname: Beta Two\n---\nSee [[alpha/dir1]].\n")

      for n <- 3..5 do
        write_fiber(felt, "beta/b#{n}", "---\nname: Beta #{n}\n---\nPlain.\n")
      end

      rows = [
        fiber_row("alpha"),
        fiber_row("alpha/dir1"),
        fiber_row("alpha/dir1/leaf"),
        fiber_row("alpha/dir2/only-index"),
        fiber_row("alpha/dir2/other"),
        fiber_row("beta/b1"),
        fiber_row("beta/b2"),
        fiber_row("beta/b3"),
        fiber_row("beta/b4"),
        fiber_row("beta/b5")
      ]

      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain, index} =
               MapTerrain.build_with_index(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      tree = terrain["tree"]
      id_by_idx = rebuild_tree_ids(tree)
      row_by_id = Map.new(Enum.with_index(tree), fn {row, idx} -> {id_by_idx[idx], row} end)

      # alpha/dir1: cited by alpha/dir2/only-index and beta/b2 (both citing ONLY the index fiber) -> 2
      assert Enum.at(row_by_id["alpha/dir1"], 4) == 2
      assert Enum.at(row_by_id["alpha/dir1"], 9) == 2
      assert Enum.find(terrain["areas"], &(&1["id"] == "alpha/dir1"))["citedBy"] == 2
      assert {:ok, dir1_citers} = MapTerrain.citers("alpha/dir1", index: index)
      assert dir1_citers["isDirectory"] == true
      assert dir1_citers["total"] == 2
      assert Enum.map(dir1_citers["citers"], & &1["id"]) |> Enum.sort() == ["alpha/dir2/only-index", "beta/b2"]

      # alpha (continent): cited by beta/b1 (citing ONLY continent index) and beta/b2 (citing alpha/dir1) -> 2
      assert Enum.at(row_by_id["alpha"], 4) == 1
      assert Enum.at(row_by_id["alpha"], 9) == 2
      assert Enum.find(terrain["continents"], &(&1["id"] == "alpha"))["citedBy"] == 2
      assert {:ok, alpha_citers} = MapTerrain.citers("alpha", index: index)
      assert alpha_citers["isDirectory"] == true
      assert alpha_citers["total"] == 2
      assert Enum.map(alpha_citers["citers"], & &1["id"]) |> Enum.sort() == ["beta/b1", "beta/b2"]

      # Every directory in the tree must agree with citers/2.
      for {id, row} <- row_by_id, length(row) == 10 do
        badge = Enum.at(row, 9)
        assert {:ok, res} = MapTerrain.citers(id, index: index)
        assert res["total"] == badge, "directory #{id}: badge=#{badge}, citers total=#{res["total"]}"
        assert length(res["citers"]) == badge
      end
    end

    test "keeps root and child node ids unambiguous when a real root matches a virtual, rollup, or merge continent target",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      shared_store = Path.join(dir, "shared-store")
      shared_felt = Path.join(shared_store, ".felt")
      File.mkdir_p!(felt)
      File.mkdir_p!(shared_felt)
      File.ln_s!(shared_felt, Path.join(felt, "team"))

      # Case 1: real `guild/note` (1 fiber -> would otherwise route to shoals) + `roles/steward` (-> guild).
      write_fiber(felt, "guild/note", "---\nname: Guild Note\n---\nRef [[stray/x]].\n")
      write_fiber(felt, "roles/steward", "---\nname: Steward\n---\nRef [[stray/x]].\n")
      write_fiber(felt, "stray/x", "---\nname: Stray X\n---\nRef [[roles/steward]].\n")

      # Case 2: real `team/bob/note` (1 unowned fiber -> would otherwise route to shoals) + `team/bob-work/w1` (-> team/bob).
      write_fiber(shared_felt, "bob/note", "---\nname: Bob Note\n---\n")
      write_fiber(shared_felt, "bob-work/w1", "---\nname: Bob Work\n---\nRef [[stray/x]].\n")

      # Case 3: merge `src` -> `dest` while `dest/note` (1 fiber -> would otherwise route to shoals).
      write_fiber(felt, "dest/note", "---\nname: Dest Note\n---\n")

      for n <- 1..5 do
        write_fiber(felt, "src/s#{n}", "---\nname: Src #{n}\n---\n")
      end

      rows =
        [
          fiber_row("guild/note"),
          fiber_row("roles/steward"),
          fiber_row("stray/x"),
          fiber_row("team/bob/note"),
          fiber_row("team/bob-work/w1", %{"role" => "modeller/bob"}),
          fiber_row("dest/note")
        ] ++ Enum.map(1..5, &fiber_row("src/s#{&1}"))

      write_git_person(store, "alice")
      write_git_person(shared_store, "alice")
      Env.put_app_env(:map_terrain_rows, %{store => rows})

      assert {:ok, terrain, index} =
               MapTerrain.build_with_index(
                 stores: [store],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{"src" => "dest"}, display: %{}}
               )

      tree = terrain["tree"]
      id_by_idx = rebuild_tree_ids(tree)
      ids = Enum.map(0..(length(tree) - 1), &Map.fetch!(id_by_idx, &1))

      # Every row has a unique id and topological parent index (< idx).
      assert length(ids) == length(Enum.uniq(ids))

      for {[parent_idx | _], idx} <- Enum.with_index(tree) do
        assert parent_idx < idx, "row #{idx} (#{id_by_idx[idx]}) has forward parent #{parent_idx}"
      end

      row_by_id = Map.new(Enum.with_index(tree), fn {row, idx} -> {id_by_idx[idx], row} end)

      for r <- rows do
        assert Map.has_key?(row_by_id, r["id"]), "missing #{r["id"]} in tree"
      end

      # External citation between guild and shoals is preserved (not dropped as lineal).
      assert Enum.at(row_by_id["stray/x"], 4) == 3
      assert {:ok, %{"total" => 3}} = MapTerrain.citers("stray/x", index: index)
      assert {:ok, %{"total" => 1}} = MapTerrain.citers("roles/steward", index: index)

      # Every directory badge matches citers/2.
      for {id, row} <- row_by_id, length(row) == 10 do
        badge = Enum.at(row, 9)
        assert {:ok, res} = MapTerrain.citers(id, index: index)
        assert res["total"] == badge, "directory #{id}: badge=#{badge}, citers total=#{res["total"]}"
      end
    end

    test "deduplicates identical relative fiber ids across multiple base stores so own_citers matches citers/2",
         %{tmp_dir: dir} do
      store1 = Path.join(dir, "s1")
      store2 = Path.join(dir, "s2")
      felt1 = Path.join(store1, ".felt")
      felt2 = Path.join(store2, ".felt")
      File.mkdir_p!(felt1)
      File.mkdir_p!(felt2)

      write_fiber(felt1, "proj/a", "---\nname: A1\n---\nRef [[proj/b]].\n")
      write_fiber(felt2, "proj/a", "---\nname: A2\n---\nRef [[proj/b]].\n")
      write_fiber(felt1, "proj/b", "---\nname: B\n---\n")

      for n <- 1..4 do
        write_fiber(felt1, "proj/p#{n}", "---\nname: P#{n}\n---\n")
      end

      Env.put_app_env(:map_terrain_rows, %{
        store1 => [fiber_row("proj/a"), fiber_row("proj/b")] ++ Enum.map(1..4, &fiber_row("proj/p#{&1}")),
        store2 => [fiber_row("proj/a")]
      })

      assert {:ok, terrain, index} =
               MapTerrain.build_with_index(
                 stores: [store1, store2],
                 runner: CountingRunner,
                 composite: {%{}, %{}},
                 map_config: %{merge: %{}, display: %{}}
               )

      id_by_idx = rebuild_tree_ids(terrain["tree"])
      row_by_id = Map.new(Enum.with_index(terrain["tree"]), fn {row, idx} -> {id_by_idx[idx], row} end)

      assert Enum.at(row_by_id["proj/b"], 4) == 1
      assert {:ok, %{"total" => 1, "citers" => [%{"id" => "proj/a", "count" => 1}]}} =
               MapTerrain.citers("proj/b", index: index)
    end

    test "file wikilink cache skips unchanged reads, reloads modified files, and prunes deleted files",
         %{tmp_dir: dir} do
      store = Path.join(dir, "store")
      felt = Path.join(store, ".felt")
      File.mkdir_p!(felt)

      a_path = write_fiber(felt, "proj/a", "---\nname: A\n---\nRef [[proj/b]].\n")
      b_path = write_fiber(felt, "proj/b", "---\nname: B\n---\nPlain.\n")
      c_path = write_fiber(felt, "proj/c", "---\nname: C\n---\nPlain.\n")

      for n <- 1..3 do
        write_fiber(felt, "proj/p#{n}", "---\nname: P#{n}\n---\nPlain.\n")
      end

      rows = [
        fiber_row("proj/a"),
        fiber_row("proj/b"),
        fiber_row("proj/c")
        | Enum.map(1..3, &fiber_row("proj/p#{&1}"))
      ]

      Env.put_app_env(:map_terrain_rows, %{store => rows})
      MapTerrain.clear_cache()
      on_exit(fn -> MapTerrain.clear_cache() end)

      opts = [
        stores: [store],
        runner: CountingRunner,
        composite: {%{}, %{}},
        map_config: %{merge: %{}, display: %{}}
      ]

      Code.ensure_loaded!(Shuttle.FS)
      real_a = Path.expand(a_path)
      real_b = Path.expand(b_path)
      real_c = Path.expand(c_path)
      fiber_files = MapSet.new([real_a, real_b, real_c])

      trace_reads = fn fun ->
        tracer =
          spawn(fn ->
            loop = fn loop, paths ->
              receive do
                {:trace, _pid, :call, {Shuttle.FS, :read, [path]}} -> loop.(loop, [path | paths])
                {:stop, from} -> send(from, {:traced_reads, paths})
              end
            end

            loop.(loop, [])
          end)

        session_name = :"map_terrain_reads_#{System.unique_integer([:positive])}"
        trace_session = :trace.session_create(session_name, tracer, [])
        :trace.function(trace_session, {Shuttle.FS, :read, 1}, true, [:local])
        :trace.process(trace_session, self(), true, [:call, :set_on_spawn])

        result =
          try do
            fun.()
          after
            :trace.session_destroy(trace_session)
          end

        send(tracer, {:stop, self()})

        paths =
          receive do
            {:traced_reads, paths} -> paths
          end

        {result, Enum.filter(paths, &MapSet.member?(fiber_files, Path.expand(&1)))}
      end

      # Cold build reads every fiber file once.
      {{:ok, _terrain, index1}, cold_fiber_reads} =
        trace_reads.(fn -> MapTerrain.build_with_index(opts) end)

      assert MapSet.new(Enum.map(cold_fiber_reads, &Path.expand/1)) == fiber_files
      assert {:ok, %{"total" => 1}} = MapTerrain.citers("proj/b", index: index1)
      assert {:ok, %{"total" => 0}} = MapTerrain.citers("proj/c", index: index1)

      # Warm rebuild reads zero fiber markdown files.
      {{:ok, _terrain, index2}, warm_fiber_reads} =
        trace_reads.(fn -> MapTerrain.build_with_index(opts) end)

      assert warm_fiber_reads == []
      assert {:ok, %{"total" => 1}} = MapTerrain.citers("proj/b", index: index2)

      # Modifying a file invalidates its cache entry and reloads the new links.
      File.write!(a_path, "---\nname: A\n---\nNow references [[proj/c]] instead.\n")
      assert {:ok, _terrain, index3} = MapTerrain.build_with_index(opts)
      assert {:ok, %{"total" => 0}} = MapTerrain.citers("proj/b", index: index3)
      assert {:ok, %{"total" => 1}} = MapTerrain.citers("proj/c", index: index3)

      # Deleting a file prunes its entry from the ETS file-link cache.
      cache_key = Shuttle.Env.scope_key({MapTerrain, :cache})
      assert :ets.select(:shuttle_map_terrain_cache, [{{{{:file_links, cache_key}, :"$1"}, :_, :_}, [], [:"$1"]}])
             |> Enum.any?(&String.ends_with?(&1, "c.md"))

      File.rm!(c_path)
      Env.put_app_env(:map_terrain_rows, %{store => Enum.reject(rows, &(&1["id"] == "proj/c"))})
      assert {:ok, _terrain, _index4} = MapTerrain.build_with_index(opts)

      refute :ets.select(:shuttle_map_terrain_cache, [{{{{:file_links, cache_key}, :"$1"}, :_, :_}, [], [:"$1"]}])
             |> Enum.any?(&String.ends_with?(&1, "c.md"))
    end
  end
end
