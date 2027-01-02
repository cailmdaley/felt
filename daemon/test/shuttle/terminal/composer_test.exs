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

  test "antigravity input box is readable above a background task or timer panel" do
    rule = String.duplicate("─", 80)
    footer = "\e[38;5;8m? for shortcuts\e[0m            \e[38;5;2maccept-edits\e[0m\e[2m · Gemini Neon · xhigh · 1 task(s) · /tasks\e[0m"

    bare_with_job =
      "#{rule}\n\e[38;5;12m>\e[0m\n#{rule}\n  ● [01:16:29] JOBS=\"1102792,... running\n#{rule}\n#{footer}\n"

    placeholder_with_timer =
      "#{rule}\n\e[38;5;12m>\e[0m \e[38;5;8mAccept-edits mode: file edits auto-approved (shift+tab to cycle)\e[0m\n#{rule}\n  ● [01:16:36] 25m timer running\n#{rule}\n#{footer}\n"

    typed_with_job =
      "#{rule}\n\e[38;5;12m>\e[0m hold on\n#{rule}\n  ● [01:16:29] JOBS=\"1102792,... running\n#{rule}\n#{footer}\n"

    pasted_full_rule =
      "#{rule}\n\e[38;5;12m>\e[0m\n#{rule}\npasted text after a full-width rule\n#{rule}\n#{footer}\n"

    assert read("antigravity", bare_with_job) == :empty
    assert read("antigravity", placeholder_with_timer) == :empty
    assert read("antigravity", typed_with_job) == :typed
    assert read("antigravity", pasted_full_rule) == :unreadable
  end

  test "antigravity input box is readable above subagent and stacked status panels" do
    rule = String.duplicate("─", 90)

    subagent_footer =
      "\e[0m\e[38;5;8m? for shortcuts\e[17C\e[0m \e[0m\e[38;5;2maccept-edits\e[0m\e[2m · Gemini Neon · high · 2 subagents · /agents\e[0m"

    subagents_panel =
      "  \e[0m\e[38;5;220m●\e[0m Agent(self: Tailscale Doorway Builder)\e[0m\e[38;5;8m · Gemini Neon\e[0m  \e[0m\e[38;5;7mWorking\e[0m\e[38;5;8m · 2m12s\e[0m\n" <>
        "  \e[0m\e[38;5;220m●\e[0m Agent(self: CI Release Blocker Fixer)\e[0m\e[38;5;8m · Gemini Neon\e[0m  \e[0m\e[38;5;7mWorking\e[0m\e[38;5;8m · 10m46s\e[0m"

    bare_with_subagents =
      "#{rule}\n\e[0m\e[38;5;12m>\e[0m\n#{rule}\n#{subagents_panel}\n#{rule}\n#{subagent_footer}\n"

    placeholder_with_subagents =
      "#{rule}\n\e[38;5;12m>\e[0m \e[38;5;8mAccept-edits mode: file edits auto-approved (shift+tab to cycle)\e[0m\n#{rule}\n#{subagents_panel}\n#{rule}\n#{subagent_footer}\n"

    typed_with_subagents =
      "#{rule}\n\e[38;5;12m>\e[0m wait a sec\n#{rule}\n#{subagents_panel}\n#{rule}\n#{subagent_footer}\n"

    stacked_panels =
      "#{rule}\n\e[38;5;12m>\e[0m\n#{rule}\n  ● [09:07:01] make test running\n#{rule}\n#{subagents_panel}\n#{rule}\n" <>
        "? for shortcuts  accept-edits · Gemini Neon · high · 1 task(s) · /tasks · 2 subagents · /agents\n"

    pasted_full_rule_with_subagent_footer =
      "#{rule}\n\e[38;5;12m>\e[0m\n#{rule}\npasted text after a full-width rule\n#{rule}\n#{subagent_footer}\n"

    assert read("antigravity", bare_with_subagents) == :empty
    assert read("antigravity", placeholder_with_subagents) == :empty
    assert read("antigravity", typed_with_subagents) == :typed
    assert read("antigravity", stacked_panels) == :empty
    assert read("antigravity", pasted_full_rule_with_subagent_footer) == :unreadable

    swarm_panel =
      "#{rule}\n\e[0m\e[38;5;12m>\e[0m\n#{rule}\n" <>
        "  ● Swarm(Window 1)  worker: done · 4 posts · alt+s board\n#{rule}\n" <>
        "? for shortcuts  accept-edits · Gemini Neon · xhigh\n"

    assert read("antigravity", swarm_panel) == :empty
  end

  test "antigravity input box is readable above failed, done, or narrow swarm tray panels" do
    narrow = String.duplicate("─", 48)

    # Real Rex VT capture from a 48-column split window whose swarm members failed on quota.
    failed_swarm_narrow =
      "\e[0m\e[38;5;8m\e]8;;\e\\#{narrow}\e[0m\n" <>
        "\e[0m\e[38;5;12m>\e[0m \e[0m\e[38;5;8mAccept-edits mode: file edits auto-approve...\e[0m\n" <>
        "\e[0m\e[38;5;8m#{narrow}\e[0m\n" <>
        "  \e[0m\e[1m\e[38;5;1m⚠ 5 members fai…\e[0m\e[38;5;8m · \e[0m\e[38;5;12malt+s\e[0m\e[38;5;8m board · \e[0m\e[38;5;12malt+x\e[0m\e[38;5;8m dismiss\e[0m\n" <>
        "\e[0m\e[38;5;8m#{narrow}\e[0m\n" <>
        "\e[0m\e[38;5;8m? for shortcuts\e[0m\n"

    typed_above_failed_swarm =
      "#{narrow}\n\e[0m\e[38;5;12m>\e[0m hold on\n#{narrow}\n" <>
        "  ⚠ 5 members fai… · alt+s board · alt+x dismiss\n#{narrow}\n? for shortcuts\n"

    done_swarm =
      "#{narrow}\n\e[0m\e[38;5;12m>\e[0m\n#{narrow}\n" <>
        "  ✓ Swarm(Window 1) · alt+s board · alt+x dismiss\n#{narrow}\n? for shortcuts\n"

    single_member_failed =
      "#{narrow}\n\e[0m\e[38;5;12m>\e[0m\n#{narrow}\n" <>
        "  ⚠ researcher failed · alt+s board · alt+x dismiss\n#{narrow}\n? for shortcuts\n"

    pasted_rule_mentioning_swarm =
      "#{narrow}\n\e[0m\e[38;5;12m>\e[0m\n#{narrow}\n" <>
        "press alt+s board to check the swarm\n#{narrow}\n? for shortcuts\n"

    assert read("antigravity", failed_swarm_narrow) == :empty
    assert read("antigravity", typed_above_failed_swarm) == :typed
    assert read("antigravity", done_swarm) == :empty
    assert read("antigravity", single_member_failed) == :empty
    assert read("antigravity", pasted_rule_mentioning_swarm) == :unreadable
  end

  test "antigravity refuses an empty dimmed box while a modal quota dialog sits below it" do
    rule = String.duplicate("─", 80)

    styled_quota_dialog =
      "#{rule}\n" <>
        "\e[0m\e[38;5;12m>\e[0m \e[0m\e[38;5;8mAccept-edits mode: file edits auto-approved (shift+tab to cycle)\e[0m\n" <>
        "#{rule}\n" <>
        "Antigravity CLI  quota limit reached\n" <>
        "\e[0m\e[1mQuota limit reached\e[0m  \e[0m\e[2m(Google AI Ultra)\e[0m\n" <>
        "\e[0m\e[38;5;12m> Add AI credits\e[0m\n" <>
        "\e[0m\e[1mKeyboard: \e[0m\e[38;5;12m↑/↓\e[0m \e[0m\e[38;5;8mnavigate\e[0m  \e[0m\e[38;5;12menter\e[0m \e[0m\e[38;5;8mselect\e[0m  \e[0m\e[38;5;12mesc\e[0m \e[0m\e[38;5;8mclose\e[0m\n" <>
        "  \e[0m\e[38;5;2maccept-edits\e[0m\e[2m · Gemini Neon · xhigh\e[0m\n"

    assert read("antigravity", styled_quota_dialog) == :unreadable

    # A quoted quota menu scrolled above the input box does not block reading the box.
    quoted_above_box =
      "Quota limit reached  (Google AI Ultra)\n" <>
        "Keyboard: ↑/↓ navigate  enter select  esc close\n" <>
        "#{rule}\n" <>
        "\e[0m\e[38;5;12m>\e[0m \e[0m\e[38;5;8mAccept-edits mode: file edits auto-approved (shift+tab to cycle)\e[0m\n" <>
        "#{rule}\n" <>
        "\e[0m\e[38;5;8m? for shortcuts\e[0m\n"

    assert read("antigravity", quoted_above_box) == :empty
  end

  test "pi input box is readable while its top border carries the working spinner" do
    top =
      "\e[0m\e[38;2;171;128;191m── ⠼\e[0m \e[0m\e[38;2;171;128;191mWorking " <>
        String.duplicate("─", 62) <> "\e[0m"

    bottom = "\e[0m\e[38;2;171;128;191m" <> String.duplicate("─", 75) <> "\e[0m"
    footer = "\e[0m\e[38;2;134;134;134m/work/project (main)\e[0m\n"

    working_empty = "#{top}\n\e[0m\e[7m \e[0m\n#{bottom}\n#{footer}"
    working_typed = "#{top}\nwait a minute\e[0m\e[7m \e[0m\n#{bottom}\n#{footer}"

    assert read("pi", working_empty) == :empty
    assert read("pi", working_typed) == :typed
  end

  defp read(harness, screen), do: Shuttle.Harness.module(harness).composer(screen)
end
