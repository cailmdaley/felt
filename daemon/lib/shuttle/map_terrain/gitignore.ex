defmodule Shuttle.MapTerrain.Gitignore do
  @moduledoc "Pure-Elixir `.gitignore` parser and matcher used during terrain discovery."

  require Logger
  alias Shuttle.FS

  # ── Pure-Elixir .gitignore matching ──

  @doc false
  def load_gitignore(path) do
    case FS.read(path) do
      {:ok, content} -> parse_gitignore(content)
      {:error, _} -> []
    end
  end

  @doc false
  def parse_gitignore(content) when is_binary(content) do
    content
    |> String.split("\n")
    |> Enum.reduce([], fn raw_line, acc ->
      line = raw_line |> String.trim_trailing("\r") |> strip_trailing_unescaped_spaces()

      cond do
        line == "" or String.starts_with?(line, "#") ->
          acc

        true ->
          {negated?, rest} =
            case line do
              "!" <> r -> {true, r}
              "\\!" <> r -> {false, "!" <> r}
              "\\#" <> r -> {false, "#" <> r}
              other -> {false, other}
            end

          {dir_only?, pattern} =
            if String.ends_with?(rest, "/") do
              {true, String.trim_trailing(rest, "/")}
            else
              {false, rest}
            end

          if pattern == "" do
            acc
          else
            {anchored?, normalized} =
              case pattern do
                "/" <> r -> {true, r}
                r -> {String.contains?(r, "/"), r}
              end

            case compile_gitignore_glob(normalized) do
              {:ok, regex} ->
                [
                  %{
                    negated?: negated?,
                    dir_only?: dir_only?,
                    anchored?: anchored?,
                    regex: regex
                  }
                  | acc
                ]

              {:error, reason} ->
                Logger.warning(
                  "Shuttle.MapTerrain: failed to compile .gitignore pattern #{inspect(line)} (#{inspect(reason)}); failing closed"
                )

                if negated? do
                  acc
                else
                  [
                    %{
                      negated?: false,
                      dir_only?: false,
                      anchored?: false,
                      regex: ~r/\A.*\z/s
                    }
                    | acc
                  ]
                end
            end
          end
      end
    end)
    |> Enum.reverse()
  end

  @doc false
  def ignored?(_rel_path, []), do: false

  def ignored?(rel_path, rules) when is_binary(rel_path) and is_list(rules) do
    normalized = String.trim_leading(rel_path, "/")
    dirs = ancestor_dirs(normalized)

    if Enum.any?(dirs, &path_ignored?(&1, true, rules)) do
      true
    else
      path_ignored?(normalized, false, rules)
    end
  end

  @doc """
  Whether the repository that the absolute `path` lies in keeps it out of Git,
  by any `.gitignore` from the repository's root down to the file. False for a
  file in no repository.
  """
  @spec keeps_out?(Path.t()) :: boolean()
  def keeps_out?(path) do
    {inside, above} =
      path
      |> Path.dirname()
      |> Stream.iterate(&Path.dirname/1)
      |> Enum.take(length(Path.split(path)))
      |> Enum.split_while(&(not FS.exists?(Path.join(&1, ".git"))))

    case above do
      [] ->
        false

      [root | _] ->
        Enum.any?([root | inside], fn dir ->
          ignored?(Path.relative_to(path, dir), load_gitignore(Path.join(dir, ".gitignore")))
        end)
    end
  end

  defp path_ignored?(path, is_dir?, rules) do
    basename = Path.basename(path)

    Enum.reduce(rules, false, fn rule, ignored_so_far ->
      if rule.dir_only? and not is_dir? do
        ignored_so_far
      else
        target = if rule.anchored?, do: path, else: basename

        if Regex.match?(rule.regex, target) do
          not rule.negated?
        else
          ignored_so_far
        end
      end
    end)
  end

  defp ancestor_dirs(rel_path) do
    case String.split(rel_path, "/") do
      [_file] ->
        []

      parts ->
        parts
        |> Enum.drop(-1)
        |> Enum.scan(fn seg, acc -> acc <> "/" <> seg end)
    end
  end

  defp strip_trailing_unescaped_spaces(line) do
    case Regex.run(~r/^(.*?)(\s+)$/, line) do
      [_, prefix, _spaces] ->
        if String.ends_with?(prefix, "\\") do
          line
        else
          prefix
        end

      _ ->
        line
    end
  end

  defp compile_gitignore_glob(pattern) do
    regex_str = "\\A" <> glob_to_regex(pattern) <> "\\z"

    case Regex.compile(regex_str) do
      {:ok, regex} -> {:ok, regex}
      {:error, reason} -> {:error, reason}
    end
  end

  defp glob_to_regex(pattern), do: glob_chars(pattern, [])

  defp glob_chars("", acc), do: acc |> Enum.reverse() |> IO.iodata_to_binary()
  defp glob_chars("**/" <> rest, acc), do: glob_chars(rest, ["(?:.*/)?" | acc])
  defp glob_chars("/**" <> rest, acc), do: glob_chars(rest, ["(?:/.*)?" | acc])
  defp glob_chars("**" <> rest, acc), do: glob_chars(rest, [".*" | acc])
  defp glob_chars("*" <> rest, acc), do: glob_chars(rest, ["[^/]*" | acc])
  defp glob_chars("?" <> rest, acc), do: glob_chars(rest, ["[^/]" | acc])

  defp glob_chars("\\" <> <<c::utf8, rest::binary>>, acc) do
    glob_chars(rest, [Regex.escape(<<c::utf8>>) | acc])
  end

  defp glob_chars("[" <> rest, acc) do
    case parse_char_class(rest) do
      {:ok, class_regex, remaining} -> glob_chars(remaining, [class_regex | acc])
      :error -> glob_chars(rest, ["\\[" | acc])
    end
  end

  defp glob_chars(<<c::utf8, rest::binary>>, acc) do
    glob_chars(rest, [Regex.escape(<<c::utf8>>) | acc])
  end

  defp parse_char_class(str) do
    {negated, after_neg} =
      case str do
        "!" <> r -> {"^", r}
        "^" <> r -> {"^", r}
        r -> {"", r}
      end

    {initial_items, scan_str} =
      case after_neg do
        "]" <> r -> {[{:escaped, "]"}], r}
        r -> {[], r}
      end

    case scan_char_class(scan_str, initial_items) do
      {:ok, [], _remaining} ->
        :error

      {:ok, items, remaining} ->
        body = items |> Enum.reverse() |> format_class_items([])
        {:ok, "[" <> negated <> body <> "]", remaining}

      :error ->
        :error
    end
  end

  defp scan_char_class("", _acc), do: :error
  defp scan_char_class("]" <> rest, acc), do: {:ok, acc, rest}

  defp scan_char_class("\\" <> <<c::utf8, rest::binary>>, acc),
    do: scan_char_class(rest, [{:escaped, <<c::utf8>>} | acc])

  defp scan_char_class(<<c::utf8, rest::binary>>, acc),
    do: scan_char_class(rest, [{:char, <<c::utf8>>} | acc])

  defp format_class_items([], acc), do: acc |> Enum.reverse() |> IO.iodata_to_binary()

  defp format_class_items([{:char, a}, {:char, "-"}, {:char, b} | rest], acc) do
    format_class_items(rest, [escape_class_char(a) <> "-" <> escape_class_char(b) | acc])
  end

  defp format_class_items([{_, ch} | rest], acc) do
    format_class_items(rest, [escape_class_char(ch) | acc])
  end

  defp escape_class_char("\\"), do: "\\\\"
  defp escape_class_char("]"), do: "\\]"
  defp escape_class_char("["), do: "\\["
  defp escape_class_char("^"), do: "\\^"
  defp escape_class_char("-"), do: "\\-"
  defp escape_class_char(ch), do: ch
end
