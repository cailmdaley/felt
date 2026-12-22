# Opening conversations

A worker keeps running where Shuttle launched it.
Opening its conversation gives you another view of that work; it doesn't move the process to your laptop, browser, or phone.
A live worker's pill names its turn (**question**, **idle**, **blocked**, **working**, **starting**, **no signal**) and opens the terminal that owns it.

## Supported routes

**Rex** is the primary rich workspace backend: it groups workers into constitution-family sessions with tree-ordered tabs, inline pages, and click-to-open from the board.
**tmux** is the portable baseline: `shuttle attach <fiber>` works in any terminal emulator with no extra setup.

| Worker | Runs in | Open it with |
|---|---|---|
| Claude Code | Selected host's Rex (primary) or tmux (portable baseline) backend | Rex app, `shuttle attach` in any terminal, or Claude browser/app when Remote Control has connected. |
| Codex | Selected host's Rex (primary) or tmux (portable baseline) backend | Rex app, or `shuttle attach` in any terminal. |
| Pi | Selected host's Rex (primary) or tmux (portable baseline) backend | Rex app, or `shuttle attach` in any terminal. |
| Antigravity | Selected host's Rex (primary) or tmux (portable baseline) backend | Rex app, or `shuttle attach` in any terminal. |

## Choose where conversations open

The console under an open constitution offers **Open conversation** in its menu, and a row its conversation icon (›_), whenever its conversation has somewhere to open on your device, including phones; on a desktop with no worker up, it reopens the last session on its host.
Tap the console or the conversation icon in a constitution's view, or press `c` while its view is open, to open the remembered destination.
Long-press or right-click the console to pick from all available destinations, even when there is only one.
The check mark identifies the destination a tap uses.

The board remembers your terminal, Rex, Claude browser, or Claude app preference in this browser.
A terminal worker opens through the selected host's terminal backend; a Rex worker opens in Rex, while a tmux worker attaches in the calling terminal.
On a phone, a worker on a Rex host opens in the Rex app; another worker opens its Claude web link when Remote Control has connected, and otherwise shows no destination.

## Rex

For a Rex-held worker, `shuttle attach <fiber>` asks the local daemon to select the worker in the Rex app; it does not render the worker in the calling TTY.
A tmux-held worker attaches in the calling TTY, including on a Rex-configured host.
The board opens local Rex workers in the app and opens local or remote tmux workers in Rex viewer windows, using SSH for remote tmux.
Workers and viewers share a session for their constitution family, even when its root has no live worker.
Each worker has one tab, labelled with its fiber leaf and indented by constitution depth; remote viewer tabs also show ` @host`.
Opening selects both the family's session and the worker's window.
For a worker held by another host's Rex server, first add the owner in the Rex app ([which URL](installation.md#adding-a-host-to-the-rex-app)); the owner then selects the worker in that attached client.
[Installation](installation.md#rex-terminal-backend) covers the required app settings and privacy grant.

## tmux

On tmux-configured hosts, run `shuttle attach <fiber>` from any terminal emulator to attach directly to a local or remote worker's tmux session.
On macOS, start the tmux server yourself from a terminal window (`tmux new-session -d -s shuttle-anchor`) so macOS privacy (TCC) charges worker file and microphone access to that terminal rather than to the daemon binary.
For a remote tmux terminal opened through a Rex hub, configure an SSH destination even if the fleet API uses Tailscale; see [Connect your machines](remotes.md#personal-machines-with-tailscale).

## Claude Remote Control

Enable Remote Control on the machine running Claude, using your signed-in Claude session.
For an existing worker, attach to it and run `/remote-control`.
To enable it for future interactive sessions, use Claude's `/config` and turn on **Enable Remote Control for all sessions**.
Complete Claude's confirmation and verify that the session reports a connected link.
Account and organization requirements are documented in [Claude's Remote Control guide](https://code.claude.com/docs/en/remote-control).

Shuttle reads that link from the session's transcript; it does not turn Remote Control on just because you chose a browser or app opener.
Browser opening uses the recorded `claude.ai` URL.
App opening uses the Claude URL handler, so the Claude app must be installed and able to handle it; use the browser option if that handler isn't available.

Remote Control isn't needed for tmux attachment or for the Shuttle board itself.
The Claude process and its host must remain running whichever view you use.

## Check the chosen route

Use a disposable task and click its worker control.
For Rex, confirm the app selects the worker's window.
For tmux, run `shuttle attach <fiber>` and confirm you reach the existing tmux conversation and can detach without stopping it.
For Claude, confirm the browser or app shows that same conversation with a connected Remote Control session.
A window opening is only the first half of the check.
