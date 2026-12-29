defmodule Shuttle.Terminal.ComposerTest do
  use ExUnit.Case, async: true

  # Each fixture is the bottom of a real screen, `<harness>-<backend>-<state>`:
  # Claude Code 2.1.358, agy 1.6.4, Pi 1.10.0 and Codex 0.166.0, captured from
  # `tmux capture-pane -e` and `rex capture --format vt`.
  @fixtures Path.wildcard(Path.expand("../../fixtures/composer/*.ansi", __DIR__))

  for path <- @fixtures do
    [harness, backend, state] = path |> Path.basename(".ansi") |> String.split("-")
    expected = if state in ["empty", "after_turn"], do: :empty, else: :typed

    test "#{harness} in #{backend}, #{state}: #{expected}" do
      assert read(unquote(harness), File.read!(unquote(path))) == unquote(expected)
    end
  end

  test "every harness has an empty and a typed screen from both backends" do
    names = Enum.map(@fixtures, &Path.basename(&1, ".ansi"))

    for harness <- ~w(antigravity claude codex pi),
        backend <- ~w(rex tmux),
        state <- ~w(empty typed),
        do: assert("#{harness}-#{backend}-#{state}" in names)
  end

  test "a screen without the box is never read as empty" do
    for {harness, file} <- [
          {"antigravity", "antigravity/quota-dialog-screen.txt"},
          {"claude", "claude/folder-trust-screen.txt"}
        ],
        screen <- ["", "starting\n", File.read!(Path.expand("../../fixtures/#{file}", __DIR__))],
        do: assert(read(harness, screen) != :empty)

    assert read("pi", "") == :unreadable
    assert read("codex", "") == :unreadable
  end

  test "a rule the human pasted is text in the box, not its border" do
    rule = String.duplicate("─", 40)
    assert read("pi", "#{rule}\nhello\n─────\n\n#{rule}\n") == :typed
  end

  test "shell mode is the human's" do
    rule = String.duplicate("─", 40)
    for h <- ~w(antigravity claude), do: assert(read(h, "#{rule}\n!\n#{rule}\n") == :typed)
  end

  test "truecolor mid-gray placeholder is empty, while black or white text is typed" do
    rule = String.duplicate("─", 40)

    assert read(
             "claude",
             "#{rule}\n❯ \e[0m\e[38;2;95;95;95myes, post it and update the description\e[0m\n#{rule}\n"
           ) == :empty

    assert read(
             "claude",
             "#{rule}\n❯ \e[0m\e[38;2;0;0;0mactual typed words\e[0m\n#{rule}\n"
           ) == :typed

    assert read(
             "claude",
             "#{rule}\n❯ \e[0m\e[38;2;255;255;255mactual typed words\e[0m\n#{rule}\n"
           ) == :typed
  end

  defp read(harness, screen), do: Shuttle.Harness.module(harness).composer(screen)
end
