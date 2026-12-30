defmodule Shuttle.Terminal.Composer do
  @moduledoc """
  Reads the box a terminal agent's human types in, from a styled capture of its
  screen (`c:Shuttle.Terminal.Backend.capture/3`). Each harness names the box's
  shape (`c:Shuttle.Harness.composer/1`): `:empty`, `:typed` when it holds text
  not yet sent, or `:unreadable` when the screen shows no such box, as under a
  dialog.

  An empty box may show placeholder text, which every harness draws dim,
  bright black, or neutral mid-gray; what a human types is none of those.
  """

  @type t :: :empty | :typed | :unreadable

  # Rex's capture holds the scrollback too; the box is at the bottom.
  @tail_lines 200

  @doc """
  The box between the screen's last horizontal rule and the one of the same
  width above it, its first line opening with `prompt`. A rule of another width
  is text someone pasted into the box.

  When `:below_box?` is given and returns true for the lines between the last
  two rules of that width and the footer below them (such as Antigravity's
  background-task panel), the box is the rule pair directly above that panel.
  """
  @spec ruled(String.t(), String.t(), keyword()) :: t()
  def ruled(screen, prompt, opts \\ []) do
    lines = lines(screen)
    below_box? = Keyword.get(opts, :below_box?)

    rules =
      for {{text, _}, at} <- Enum.with_index(lines),
          text =~ ~r/^─{3,}/u,
          do: {String.length(text), at}

    with {width, bottom} <- List.last(rules),
         same_width = for({^width, at} <- rules, do: at),
         {:ok, top, box_bottom} <- box_bounds(lines, same_width, bottom, below_box?) do
      [first | rest] = Enum.slice(lines, (top + 1)..(box_bottom - 1))
      read(first, prompt, &blank?([&1 | Enum.map(rest, fn {_, typed} -> typed end)]))
    else
      _ -> :unreadable
    end
  end

  defp box_bounds(lines, same_width, bottom, below_box?) do
    case Enum.reverse(same_width) do
      [^bottom, _ | _] = descending ->
        footer = Enum.slice(lines, (bottom + 1)..-1//1)
        step_above_panels(lines, descending, footer, below_box?)

      _ ->
        :error
    end
  end

  defp step_above_panels(lines, [bottom, mid | rest], footer, below_box?)
       when bottom > mid + 1 do
    with [top | _] <- rest,
         true <- is_function(below_box?, 2) and mid > top + 1,
         panel = Enum.slice(lines, (mid + 1)..(bottom - 1)),
         true <- below_box?.(panel, footer) do
      step_above_panels(lines, [mid | rest], footer, below_box?)
    else
      _ -> {:ok, mid, bottom}
    end
  end

  defp step_above_panels(_lines, _descending, _footer, _below_box?), do: :error

  @doc """
  The box whose first line is the screen's last to open with `prompt`, for a
  harness that draws no rules and always fills an empty box with a placeholder.
  """
  @spec prompted(String.t(), String.t()) :: t()
  def prompted(screen, prompt) do
    screen
    |> lines()
    |> Enum.reverse()
    |> Enum.find({"", ""}, fn {text, _} -> String.starts_with?(text, [prompt, "!"]) end)
    |> case do
      {^prompt, _} -> :typed
      first -> read(first, prompt, &blank?([&1]))
    end
  end

  # "!" in the prompt's place is the harness's shell mode, where a message
  # would run as a command.
  defp read({"!" <> _, _}, _prompt, _empty?), do: :typed

  defp read({text, typed}, prompt, empty?) do
    cond do
      not String.starts_with?(text, prompt) -> :unreadable
      empty?.(String.slice(typed, String.length(prompt)..-1//1)) -> :empty
      true -> :typed
    end
  end

  defp blank?(lines), do: Enum.all?(lines, &(String.trim(&1) == ""))

  # Each line as `{text, typed}`: what it shows, and the same with spaces where
  # the placeholder style is on.
  defp lines(screen) do
    {lines, _style} =
      screen
      |> String.split(~r/\r?\n/)
      |> Enum.take(-@tail_lines)
      |> Enum.map_reduce(%{dim: false, gray: false}, &line/2)

    lines
  end

  @token ~r/\e\[([\d;:?]*)([@-~])|\e\][^\a\e]*(?:\a|\e\\)|\e.|[^\e]+/u

  defp line(line, style) do
    {text, typed, style} =
      @token
      |> Regex.scan(line)
      |> Enum.reduce({"", "", style}, fn
        [_, params, "m"], {text, typed, style} ->
          {text, typed, params |> String.split(";") |> style(style)}

        # Rex writes blank cells as a move to the right.
        [_, params, "C"], {text, typed, style} ->
          blank = String.duplicate(" ", max(1, number(params)))
          {text <> blank, typed <> blank, style}

        ["\e" <> _ | _], acc ->
          acc

        [shown], {text, typed, style} ->
          masked = if style.dim or style.gray, do: String.replace(shown, ~r/./u, " "), else: shown
          {text <> shown, typed <> masked, style}
      end)

    {{String.trim_trailing(text), typed}, style}
  end

  defp style([], style), do: style

  defp style(["38", "5", color | rest], style),
    do: style(rest, %{style | gray: gray_256?(color)})

  defp style(["38", "2", r, g, b | rest], style),
    do: style(rest, %{style | gray: gray_rgb?(r, g, b)})

  defp style(["48", "5", _ | rest], style), do: style(rest, style)
  defp style(["48", "2", _, _, _ | rest], style), do: style(rest, style)

  defp style([code | rest], style) do
    style =
      case number(code) do
        0 -> %{dim: false, gray: false}
        2 -> %{style | dim: true}
        22 -> %{style | dim: false}
        90 -> %{style | gray: true}
        color when color in 30..39 or color in 91..97 -> %{style | gray: false}
        _ -> style
      end

    style(rest, style)
  end

  defp gray_256?(color) do
    n = number(color)
    n == 8 or n in 238..250
  end

  defp gray_rgb?(r, g, b) do
    r = number(r)
    g = number(g)
    b = number(b)
    r == g and g == b and r in 64..192
  end

  defp number(digits) do
    case Integer.parse(digits) do
      {n, _} -> n
      :error -> 0
    end
  end
end
