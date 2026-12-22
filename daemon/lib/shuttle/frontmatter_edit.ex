defmodule Shuttle.FrontmatterEdit do
  @moduledoc """
  Surgical, line-level edits to YAML frontmatter text.

  Round-tripping a fiber document through a general YAML emitter reorders keys
  across machines and collapses multi-line block scalars like `outcome: |-`.
  This module instead operates on the raw frontmatter text directly — used by
  fiber creation (`ShuttleWeb.FiberController`) and document helpers — parsing
  top-level entries into opaque spans, applying targeted line edits, and
  re-emitting every untouched byte verbatim.

  Operations:

    * `{:put, key, value}` — set/replace a top-level scalar key's value (e.g.
      `status: active`). Appends the key at the end if absent. `value` is
      emitted with `FrontmatterEdit.scalar/1` (real YAML quoting, never
      `inspect/1`).
    * `{:delete, key}` — drop a top-level key and its whole value span.
    * `{:delete_nested, parent, child}` — drop a child key (and its span) from
      within the `parent:` block (e.g. a runtime key under `shuttle:`).
  `apply/2` returns the new frontmatter text. The lifecycle store reconstructs
  the file as `"---\n" <> apply(raw_fm, ops) <> "---\n" <> body`.
  """

  @typedoc "A single surgical edit operation."
  @type op ::
          {:put, String.t(), term()}
          | {:delete, String.t()}
          | {:delete_nested, String.t(), String.t()}
          | {:put_nested, String.t(), String.t(), term()}

  @doc """
  Apply a list of `op`s to the raw frontmatter `text`, returning new text.

  The text is the frontmatter body only — no `---` fences. Trailing newline of
  the original is preserved.
  """
  @spec apply(String.t(), [op()]) :: String.t()
  def apply(text, ops) when is_binary(text) and is_list(ops) do
    {lines, trailing} = split_lines(text)

    lines
    |> parse_entries()
    |> apply_ops(ops)
    |> render_entries()
    |> Kernel.<>(trailing)
  end

  # ── YAML scalar emission (real quoting, never Elixir inspect/1) ──────────────

  @doc """
  Render a scalar `value` as a single-line YAML scalar.

  Bare tokens (the felt key vocabulary: idents, slugs, paths) pass through
  unquoted; everything else is double-quoted with the minimal YAML escapes
  (`\\`, `"`, control chars), including a string that unquoted would read back
  as another type: `"true"`, `"123"`, `"2026-06-14"`. The Go writer quotes the
  same ones. This is the value used by `{:put, ...}`, and it deliberately does
  NOT use `inspect/1` (which would emit Elixir string syntax, not YAML).
  """
  @spec scalar(term()) :: String.t()
  def scalar(true), do: "true"
  def scalar(false), do: "false"
  def scalar(nil), do: "null"
  def scalar(value) when is_integer(value), do: Integer.to_string(value)
  def scalar(value) when is_float(value), do: Float.to_string(value)

  def scalar(value) when is_binary(value) do
    cond do
      value == "" -> ~s("")
      bare?(value) and not typed?(value) and not syntax?(value) -> value
      true -> yaml_double_quote(value)
    end
  end

  # A bare (unquoted) YAML scalar: the felt-key vocabulary — identifiers,
  # slugs, paths. Anything outside this gets double-quoted so the emitted value
  # parses back to the same string.
  defp bare?(value), do: String.match?(value, ~r{\A[A-Za-z0-9_/.\-:@+]+\z})

  # What a YAML 1.1 or 1.2 reader takes for a boolean, null, number or time.
  # Go's reader ignores every underscore in a number.
  defp typed?(value) do
    number = String.replace(value, "_", "")

    value =~ ~r/\A(true|false|null|y|n|yes|no|on|off|[-+]?\.inf|\.nan)\z/i or
      value =~ ~r/\A[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(t.*)?\z/i or
      number =~ ~r/\A[-+]?0(x[0-9a-f]+|o[-+]?[0-7]+|b[-+]?[01]+)\z/i or
      number =~ ~r/\A[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)(e[-+]?[0-9]+)?\z/i or
      number =~ ~r/\A[-+]?[0-9]+(:[0-5]?[0-9])+(\.[0-9]*)?\z/
  end

  # What it takes for structure: an indicator, a document marker, a mapping key.
  defp syntax?(value),
    do: value =~ ~r/\A(@|-\z|---|\.\.\.)/ or String.ends_with?(value, ":")

  defp yaml_double_quote(value) do
    escaped =
      value
      |> String.replace("\\", "\\\\")
      |> String.replace("\"", "\\\"")
      |> String.replace("\n", "\\n")
      |> String.replace("\t", "\\t")

    ~s(") <> escaped <> ~s(")
  end

  # ── fresh emission (map → YAML block) ────────────────────────────────────────

  @doc """
  Render a map of frontmatter keys to a fresh YAML block — the emit counterpart
  to `apply/2`'s surgical edit. Used by the fiber-CREATION path to splice
  non-native keys (the `shuttle:` block, an authored `outcome`, …) into a newly
  minted fiber. Nested maps recurse; lists become `- item` sequences; multi-line
  strings become `|-` block scalars (never `inspect/1`-escaped one-liners — the
  corruption that vanished cmbx); single-line values use `scalar/1`. Keys are
  emitted in sorted order: a fresh map carries no authored order to preserve, and
  determinism keeps creation byte-stable.
  """
  @spec render(map()) :: String.t()
  def render(map) when is_map(map), do: render_map(map, 0)

  defp render_map(map, indent) do
    map
    |> Enum.sort_by(fn {key, _} -> to_string(key) end)
    |> Enum.map_join("", fn {key, value} -> render_field(to_string(key), value, indent) end)
  end

  defp render_field(key, value, indent) when is_map(value) do
    "#{indent(indent)}#{key}:\n" <> render_map(value, indent + 2)
  end

  defp render_field(key, value, indent) when is_list(value) do
    "#{indent(indent)}#{key}:\n" <>
      Enum.map_join(value, "", fn item -> "#{indent(indent + 2)}- #{scalar(item)}\n" end)
  end

  defp render_field(key, value, indent) when is_binary(value) do
    if String.contains?(value, "\n") do
      render_block_scalar(key, value, indent)
    else
      "#{indent(indent)}#{key}: #{scalar(value)}\n"
    end
  end

  defp render_field(key, value, indent), do: "#{indent(indent)}#{key}: #{scalar(value)}\n"

  # A multi-line string as a `|-` block scalar (strip-chomped: no trailing blank
  # line), each content line indented two past the key. Blank lines stay blank so
  # they don't carry trailing whitespace.
  defp render_block_scalar(key, value, indent) do
    child = indent + 2

    body =
      value
      |> String.trim_trailing("\n")
      |> String.split("\n")
      |> Enum.map_join("\n", fn
        "" -> ""
        line -> indent(child) <> line
      end)

    "#{indent(indent)}#{key}: |-\n#{body}\n"
  end

  defp indent(n), do: String.duplicate(" ", n)

  # ── parsing ──────────────────────────────────────────────────────────────────

  # Split the text into lines, remembering whether it ended with a newline so we
  # can re-emit it byte-identically. We split on "\n" without trimming so an
  # empty trailing line (text ending in "\n") yields a final "" element we drop.
  defp split_lines(""), do: {[], ""}

  defp split_lines(text) do
    trailing = if String.ends_with?(text, "\n"), do: "\n", else: ""

    lines =
      text
      |> String.split("\n")
      |> drop_trailing_empty(trailing)

    {lines, trailing}
  end

  defp drop_trailing_empty(parts, "\n"), do: List.delete_at(parts, -1)
  defp drop_trailing_empty(parts, ""), do: parts

  # Group raw lines into top-level entries. A top-level entry begins at a line
  # whose first non-space column is 0 and that looks like `key:` or `key: value`.
  # Every following line that is more-indented (or blank) belongs to that entry's
  # value span (block scalars, nested maps, flow continuations) and is carried
  # verbatim. Lines before the first key (rare; e.g. a stray comment) are kept as
  # a preamble entry with key `nil`.
  defp parse_entries(lines) do
    lines
    |> Enum.reduce({[], nil}, fn line, {entries, current} ->
      case top_level_key(line) do
        {:ok, key} ->
          {push(entries, current), %{key: key, lines: [line]}}

        :no ->
          case current do
            nil -> {push(entries, %{key: nil, lines: [line]}), nil}
            %{lines: ls} = c -> {entries, %{c | lines: [line | ls]}}
          end
      end
    end)
    |> then(fn {entries, current} -> push(entries, current) end)
    |> Enum.reverse()
    |> Enum.map(fn %{lines: ls} = e -> %{e | lines: Enum.reverse(ls)} end)
  end

  defp push(entries, nil), do: entries
  defp push(entries, entry), do: [entry | entries]

  # A top-level key line: zero indentation and a `key:` (optionally followed by a
  # value). Returns the key string. Comments and blank lines are not keys.
  defp top_level_key(line) do
    case Regex.run(~r{^([A-Za-z0-9_][A-Za-z0-9_\-./]*):(?:\s|$)}, line) do
      [_, key] -> {:ok, key}
      nil -> :no
    end
  end

  # ── applying ops ─────────────────────────────────────────────────────────────

  defp apply_ops(entries, ops), do: Enum.reduce(ops, entries, &apply_op(&2, &1))

  # felt writes its own times as YAML times, unquoted.
  @felt_times ~w(created-at updated-at closed-at outcome-at)

  defp apply_op(entries, {:put, key, value}) do
    plain? = key in @felt_times and is_binary(value) and bare?(value)
    line = "#{key}: #{if plain?, do: value, else: scalar(value)}"

    if Enum.any?(entries, &(&1.key == key)) do
      Enum.map(entries, fn
        %{key: ^key} -> %{key: key, lines: [line]}
        other -> other
      end)
    else
      entries ++ [%{key: key, lines: [line]}]
    end
  end

  defp apply_op(entries, {:put_nested, parent, child, value}) do
    child_lines = fn indent ->
      render_field(child, value, indent) |> String.trim_trailing("\n") |> String.split("\n")
    end

    if Enum.any?(entries, &(&1.key == parent)) do
      Enum.map(entries, fn
        %{key: ^parent, lines: lines} = e ->
          indentation =
            lines
            |> tl()
            |> Enum.reject(&(blank?(&1) or comment?(&1)))
            |> Enum.map(&indent_of/1)
            |> Enum.filter(&(&1 > 0))
            |> Enum.min(fn -> 2 end)

          %{e | lines: drop_nested_key(lines, child) ++ child_lines.(indentation)}

        other ->
          other
      end)
    else
      entries ++ [%{key: parent, lines: [parent <> ":" | child_lines.(2)]}]
    end
  end

  defp apply_op(entries, {:delete, key}) do
    Enum.reject(entries, &(&1.key == key))
  end

  defp apply_op(entries, {:delete_nested, parent, child}) do
    Enum.map(entries, fn
      %{key: ^parent, lines: lines} = e -> %{e | lines: drop_nested_key(lines, child)}
      other -> other
    end)
  end

  # Within a block's lines (the `parent:` line followed by indented children),
  # drop the `child:` line and any deeper-indented continuation lines under it.
  # The child's own indentation defines the span: subsequent lines that are
  # blank or indented strictly deeper than the child line belong to its value.
  defp drop_nested_key([header | rest], child) do
    [header | reject_child_span(rest, child)]
  end

  defp reject_child_span(lines, child) do
    direct_indent =
      lines
      |> Enum.reject(&(blank?(&1) or comment?(&1)))
      |> Enum.map(&indent_of/1)
      |> Enum.filter(&(&1 > 0))
      |> Enum.min(fn -> 0 end)

    {kept, _} =
      Enum.reduce(lines, {[], :scanning}, fn line, {kept, state} ->
        case state do
          # Inside the dropped child's value span: keep swallowing blank or
          # deeper-indented lines; the first line at/above the child's indent
          # ends the span and is re-examined as a normal line.
          {:dropping, child_indent} ->
            if blank?(line) or indent_of(line) > child_indent do
              {kept, {:dropping, child_indent}}
            else
              step(line, child, direct_indent, kept)
            end

          :scanning ->
            step(line, child, direct_indent, kept)
        end
      end)

    Enum.reverse(kept)
  end

  # One line of the scan: if it's the child header, start dropping its span;
  # otherwise keep it.
  defp step(line, child, direct_indent, kept) do
    if indent_of(line) == direct_indent and match_child_header?(line, child) do
      {kept, {:dropping, indent_of(line)}}
    else
      {[line | kept], :scanning}
    end
  end

  defp match_child_header?(line, child) do
    Regex.match?(~r{^\s+#{Regex.escape(child)}:(?:\s|$)}, line)
  end

  defp indent_of(line) do
    case Regex.run(~r{^(\s*)}, line) do
      [_, ws] -> String.length(ws)
      _ -> 0
    end
  end

  defp blank?(line), do: String.trim(line) == ""
  defp comment?(line), do: String.starts_with?(String.trim_leading(line), "#")

  # ── rendering ────────────────────────────────────────────────────────────────

  # Join lines with "\n" separators only (no terminator) — `apply/2` re-appends
  # the original's `trailing` ("\n" iff it ended with one). This keeps the
  # final-newline byte-identical to the input.
  defp render_entries(entries) do
    entries
    |> Enum.flat_map(& &1.lines)
    |> Enum.join("\n")
  end
end
