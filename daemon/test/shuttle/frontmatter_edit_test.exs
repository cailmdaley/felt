defmodule Shuttle.FrontmatterEditTest do
  use ExUnit.Case, async: true

  alias Shuttle.FrontmatterEdit

  describe "scalar/1 — real YAML quoting, never Elixir inspect/1" do
    test "bare felt-vocabulary tokens pass through unquoted" do
      assert FrontmatterEdit.scalar("active") == "active"
      assert FrontmatterEdit.scalar("life/french/practice") == "life/french/practice"
      assert FrontmatterEdit.scalar("01J8ZQ3V5E7Y9K2M4N6P8R0T1W") == "01J8ZQ3V5E7Y9K2M4N6P8R0T1W"
      assert FrontmatterEdit.scalar("claude-opus-5.6") == "claude-opus-5.6"
      assert FrontmatterEdit.scalar("1.2.3") == "1.2.3"
      assert FrontmatterEdit.scalar("http://127.0.0.1:4000") == "http://127.0.0.1:4000"
    end

    # Catches a string that comes back as a boolean, null, number, time or
    # mapping, for this reader or for a YAML 1.1 one.
    test "a string that unquoted would read as something else is quoted" do
      for value <-
            ~w(true False NULL y no On 123 -7 +1 007 0x1F 0o17 0b10 1_000 1.5 1. .5 1e3 .inf -.Inf .nan) ++
              ~w(12:30 2026-06-14 2026-6-1 2026-06-14T08:00:00Z @home - --- ... key:) do
        assert FrontmatterEdit.scalar(value) == ~s("#{value}")

        rendered = FrontmatterEdit.render(%{"v" => value, "list" => [value]})
        assert YamlElixir.read_from_string!(rendered) == %{"v" => value, "list" => [value]}
      end

      # Only `$` would let the newline through unescaped.
      assert FrontmatterEdit.scalar("a\n") == ~S("a\n")
    end

    test "values needing quotes get YAML double-quotes with minimal escapes" do
      # A space forces quoting; embedded quotes are backslash-escaped — this is
      # YAML, not Elixir inspect (which would be identical here, but the contract
      # is YAML-shaped, e.g. it would NOT prefix with a sigil or use Elixir-only
      # escapes).
      assert FrontmatterEdit.scalar(~s(Cail: "much better")) == ~s("Cail: \\"much better\\"")
      assert FrontmatterEdit.scalar("a\tb") == ~s("a\\tb")
    end

    test "booleans, nil, numbers" do
      assert FrontmatterEdit.scalar(true) == "true"
      assert FrontmatterEdit.scalar(false) == "false"
      assert FrontmatterEdit.scalar(nil) == "null"
      assert FrontmatterEdit.scalar(7) == "7"
    end
  end

  describe "apply/2 — surgical, byte-stable edits" do
    @fm """
    name: Daily practice
    status: open
    outcome: |-
        Line one with a "quote" and unicode σ → ✓.
        ---
        Line two.
    shuttle:
      kind: standing
      next_due_at: 2026-06-15T08:00:00Z
      schedule:
        expr: "0 8 * * *"
    """

    test "put replaces only the targeted key's line, block scalar untouched" do
      out = FrontmatterEdit.apply(@fm, [{:put, "status", "closed"}])

      assert out =~ "status: closed"
      refute out =~ "status: open"
      # Every block-scalar line survives verbatim.
      assert out =~ ~s(    Line one with a "quote" and unicode σ → ✓.)
      assert out =~ "    ---"
      assert out =~ "outcome: |-"
      # No other key moved or changed.
      assert out =~ "name: Daily practice"
    end

    test "put appends a new key when absent" do
      out = FrontmatterEdit.apply(@fm, [{:put, "closed-at", "2026-06-14T09:00:00Z"}])
      assert out =~ "closed-at: 2026-06-14T09:00:00Z"
      # Appended after the existing content, not interleaved.
      assert String.ends_with?(out, "closed-at: 2026-06-14T09:00:00Z\n")
    end

    test "delete removes a top-level key and its whole value span (block scalar)" do
      out = FrontmatterEdit.apply(@fm, [{:delete, "outcome"}])
      refute out =~ "outcome:"
      refute out =~ "Line one"
      refute out =~ "Line two"
      # Sibling keys and the nested block are intact.
      assert out =~ "status: open"
      assert out =~ "kind: standing"
    end

    test "delete_nested removes a child key from inside a block, siblings intact" do
      out = FrontmatterEdit.apply(@fm, [{:delete_nested, "shuttle", "next_due_at"}])
      refute out =~ "next_due_at:"
      assert out =~ "kind: standing"
      assert out =~ "schedule:"
      assert out =~ ~s(    expr: "0 8 * * *")
    end

    test "nested runtime edits preserve same-named keys deeper in unknown configuration" do
      for indent <- [2, 4], operation <- [:put, :delete] do
        pad = String.duplicate(" ", indent)

        fm =
          "shuttle:\n#{pad}custom:\n#{pad}#{pad}runtime:\n#{pad}#{pad}#{pad}keep: yes\n#{pad}runtime: {handed_off_at: old}\n"

        op =
          if operation == :put,
            do: {:put_nested, "shuttle", "runtime", %{"thread_exit_verb" => "closed"}},
            else: {:delete_nested, "shuttle", "runtime"}

        out = FrontmatterEdit.apply(fm, [op])
        assert {:ok, parsed} = YamlElixir.read_from_string(out)
        assert parsed["shuttle"]["custom"]["runtime"]["keep"] == "yes"
        assert out =~ "#{pad}#{pad}#{pad}keep: yes"
      end
    end

    test "comments do not determine nested mapping indentation" do
      fm = "shuttle:\n # operator note\n  kind: standing\n  runtime: {handed_off_at: old}\n"

      for op <- [
            {:put_nested, "shuttle", "runtime", %{"thread_exit_verb" => "closed"}},
            {:delete_nested, "shuttle", "runtime"}
          ] do
        out = FrontmatterEdit.apply(fm, [op])
        assert {:ok, parsed} = YamlElixir.read_from_string(out)
        assert parsed["shuttle"]["kind"] == "standing"
        assert out =~ " # operator note"

        case op do
          {:put_nested, _, _, _} ->
            assert parsed["shuttle"]["runtime"] == %{"thread_exit_verb" => "closed"}

          _ ->
            refute Map.has_key?(parsed["shuttle"], "runtime")
        end
      end
    end

    test "nested runtime maps can be updated without dropping unknown fields or inline maps" do
      for indent <- [2, 4] do
        pad = String.duplicate(" ", indent)

        fm =
          "name: test\nshuttle:\n#{pad}host: testhost\n#{pad}runtime: {handed_off_at: old, custom: keep}\n#{pad}kind: oneshot\n"

        {:ok, before} = YamlElixir.read_from_string(fm)
        runtime = Map.put(before["shuttle"]["runtime"], "thread_exit_verb", "rearmed")

        out = FrontmatterEdit.apply(fm, [{:put_nested, "shuttle", "runtime", runtime}])
        {:ok, after_edit} = YamlElixir.read_from_string(out)

        assert after_edit["shuttle"]["runtime"] == %{
                 "handed_off_at" => "old",
                 "custom" => "keep",
                 "thread_exit_verb" => "rearmed"
               }

        assert after_edit["shuttle"]["host"] == "testhost"
        assert after_edit["name"] == "test"
        assert out =~ "#{pad}host: testhost"
        assert out =~ "#{pad}kind: oneshot"
      end
    end

    test "no-op edits are byte-identical (idempotency contract)" do
      # Deleting an absent key and re-putting an identical value is a no-op.
      out = FrontmatterEdit.apply(@fm, [{:delete, "tempered"}, {:put, "status", "open"}])
      assert out == @fm
    end

    test "key order is preserved (no alphabetical reordering)" do
      out = FrontmatterEdit.apply(@fm, [{:put, "status", "closed"}])

      keys =
        for line <- String.split(out, "\n"), m = Regex.run(~r/^(\w[\w\-]*):/, line), do: hd(tl(m))

      assert keys == ["name", "status", "outcome", "shuttle"]
    end
  end

  describe "render/1 — fresh map → YAML block (creation-path emit)" do
    test "nested map + scalars render as valid YAML that round-trips" do
      extra = %{
        "shuttle" => %{"kind" => "oneshot", "host" => "cineca", "project_dir" => "/leonardo/cmbx"},
        "horizon" => "now"
      }

      {:ok, parsed} = YamlElixir.read_from_string(FrontmatterEdit.render(extra))
      assert parsed == extra
    end

    test "multi-line string renders as a |- block scalar, never an escaped one-liner" do
      outcome = "First line, Cail: \"much better\"\n---\nSecond chunk, unicode δκ → σ ≥ done"
      out = FrontmatterEdit.render(%{"outcome" => outcome})

      assert out =~ "outcome: |-"
      refute out =~ ~s(outcome: ")
      {:ok, parsed} = YamlElixir.read_from_string(out)
      assert parsed["outcome"] == outcome
    end

    test "embedded quotes + unicode in a single-line value round-trip as YAML (not inspect/1)" do
      {:ok, parsed} =
        FrontmatterEdit.render(%{"name" => "Cail said \"hi\" — δ"})
        |> YamlElixir.read_from_string()

      assert parsed["name"] == "Cail said \"hi\" — δ"
    end

    test "spliced after felt-native frontmatter, the whole document parses" do
      native = "id: 01ABC\nname: Test\nstatus: active\n"

      extra = %{
        "shuttle" => %{"kind" => "oneshot", "host" => "dapmcw68"},
        "outcome" => "line one\nline two"
      }

      {:ok, parsed} = YamlElixir.read_from_string(native <> FrontmatterEdit.render(extra))
      assert parsed["shuttle"]["kind"] == "oneshot"
      assert parsed["outcome"] == "line one\nline two"
      assert parsed["status"] == "active"
    end
  end
end
