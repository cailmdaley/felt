#!/bin/sh
# install.sh — install felt and shuttle CLIs (and optionally the daemon release).
#
#   FELT_REPO         source repo (default cailmdaley/felt)
#   FELT_INSTALL_DIR  where both Go binaries land
#   FELT_VERSION      install this exact tag instead of the latest release
#   SHUTTLE_DAEMON=1  also install the shuttle daemon release
#   SHUTTLE_HOME      where the release lands (default ~/.local/share/shuttle)
set -eu

REPO="${FELT_REPO:-cailmdaley/felt}"

# FELT_INSTALL_DIR, else /usr/local/bin when writable, else ~/.local/bin (no sudo needed).
if [ -n "${FELT_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="$FELT_INSTALL_DIR"
elif [ -w /usr/local/bin ]; then
  INSTALL_DIR="/usr/local/bin"
else
  INSTALL_DIR="${HOME}/.local/bin"
fi

# Detect platform
OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin) ARCHIVE_OS="Darwin" ;;
  Linux)  ARCHIVE_OS="Linux" ;;
  *)      echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac

case "$ARCH" in
  x86_64)  ARCHIVE_ARCH="x86_64" ;;
  aarch64) ARCHIVE_ARCH="arm64" ;;
  arm64)   ARCHIVE_ARCH="arm64" ;;
  *)       echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

# Resolve the tag to install.
#
# FELT_VERSION pins an exact tag and skips the releases/latest lookup
# entirely. That lookup returns only the newest non-prerelease release, so
# pinning is the ONLY way to install a release candidate — by design: an RC
# must never reach someone who just ran the install line. Both `1.1.0-rc.1`
# and `v1.1.0-rc.1` are accepted; the tag itself carries the `v`.
if [ -n "${FELT_VERSION:-}" ]; then
  case "$FELT_VERSION" in
    v*) TAG="$FELT_VERSION" ;;
    *)  TAG="v${FELT_VERSION}" ;;
  esac
  echo "FELT_VERSION is set: installing pinned release ${TAG} (not the latest)."
else
  TAG="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" | grep '"tag_name"' | cut -d'"' -f4)"
  if [ -z "$TAG" ]; then
    echo "Failed to fetch latest release of ${REPO}" >&2
    exit 1
  fi
fi

# Fetch one release asset, or fail naming the tag and asset that were missing.
# Pinned installs land here most often — a typo'd or unpublished tag is the
# expected failure — so the message has to say which tag it tried rather than
# leaving a bare "curl: (22)" or a tar EOF error.
download_asset() {
  _url="https://github.com/${REPO}/releases/download/${TAG}/$1"
  if ! curl -fsSL "$_url" -o "$2"; then
    echo "Failed to download $1 for ${TAG}." >&2
    echo "  ${_url}" >&2
    echo "Check that the tag exists and publishes that asset:" >&2
    echo "  https://github.com/${REPO}/releases/tag/${TAG}" >&2
    exit 1
  fi
}

# Validate an extracted asset before replacing anything in the user's PATH.
# A GitHub tag can exist with an incomplete or mismatched asset if a release
# was interrupted; fail while the old installation is still intact.
verify_cli() {
  _binary="$1"
  _name="$2"
  _expected="${TAG#v}"
  if ! _output="$("$_binary" --version 2>/dev/null)"; then
    echo "Downloaded ${_name} could not run --version." >&2
    echo "Refusing to replace ${INSTALL_DIR}/${_name}." >&2
    exit 1
  fi
  _line="$(printf '%s\n' "$_output" | head -1)"
  _actual="$(printf '%s\n' "$_line" | awk '{print $3}')"
  if [ "$_actual" != "$_expected" ]; then
    echo "Downloaded ${_name} reports version '${_actual:-unknown}', expected ${_expected}." >&2
    echo "Refusing to replace ${INSTALL_DIR}/${_name}." >&2
    exit 1
  fi
}

# The daemon is an ERTS-bundled Mix release. Prove its VM starts on this host
# and verify the loaded application's version before replacing an installation.
verify_daemon_release() {
  _binary="$1"
  _expected="${TAG#v}"
  _err="$TMPDIR/shuttle-verify.err"
  if ! _line="$("$_binary" eval 'Application.load(:shuttle); IO.puts(Application.spec(:shuttle, :vsn))' 2>"$_err")"; then
    echo "The downloaded shuttle daemon's bundled Erlang runtime failed to start on this machine." >&2
    echo "Refusing to replace ${SHUTTLE_HOME}." >&2
    if [ -s "$_err" ]; then
      echo "Error from ${_binary}:" >&2
      sed 's/^/  /' "$_err" >&2
    fi
    echo "A \`GLIBC_... not found\` error means this host's C library is older than the" >&2
    echo "one the release was built against; the Go CLI pair is unaffected." >&2
    exit 1
  fi
  _actual="$(printf '%s\n' "$_line" | tail -1 | tr -d '[:space:]')"
  if [ "$_actual" != "$_expected" ]; then
    echo "Downloaded shuttle reports version '${_actual:-unknown}', expected ${_expected}." >&2
    echo "Refusing to replace ${SHUTTLE_HOME}." >&2
    exit 1
  fi
}

echo "Installing felt and shuttle ${TAG} (${OS}/${ARCH})..."

# Download and extract
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

download_asset "felt_${ARCHIVE_OS}_${ARCHIVE_ARCH}.tar.gz" "$TMPDIR/felt.tar.gz"
tar xzf "$TMPDIR/felt.tar.gz" -C "$TMPDIR"
verify_cli "$TMPDIR/felt" felt
verify_cli "$TMPDIR/shuttle" shuttle

# ── shuttle daemon release (opt-in) ────────────────────────────────────────
# SHUTTLE_DAEMON=1 also installs the ERTS-bundled Mix release. It lands in
# SHUTTLE_HOME (default ~/.local/share/shuttle); no Erlang, Elixir, or Node is
# needed on the target host. Runtime prerequisites: tmux and both Go CLIs.
if [ "${SHUTTLE_DAEMON:-0}" = "1" ]; then
  SHUTTLE_HOME="${SHUTTLE_HOME:-${HOME}/.local/share/shuttle}"

  echo "Installing shuttle daemon ${TAG} to ${SHUTTLE_HOME}..."
  download_asset "shuttled_${ARCHIVE_OS}_${ARCHIVE_ARCH}.tar.gz" "$TMPDIR/shuttled.tar.gz"
  tar xzf "$TMPDIR/shuttled.tar.gz" -C "$TMPDIR"
  verify_daemon_release "$TMPDIR/shuttled/bin/shuttled"
fi

# All requested assets are downloaded and checked before replacing any binary.
# An absent or mismatched daemon therefore leaves the existing CLI pair intact.
mkdir -p "$INSTALL_DIR"
mv "$TMPDIR/felt" "$INSTALL_DIR/felt"
mv "$TMPDIR/shuttle" "$INSTALL_DIR/shuttle"

echo "felt ${TAG} installed to ${INSTALL_DIR}/felt"
echo "shuttle ${TAG} installed to ${INSTALL_DIR}/shuttle"

if [ "${SHUTTLE_DAEMON:-0}" = "1" ]; then
  rm -rf "$SHUTTLE_HOME"
  mkdir -p "$(dirname "$SHUTTLE_HOME")"
  mv "$TMPDIR/shuttled" "$SHUTTLE_HOME"

  # Remote revival over SSH runs `$HOME/.local/bin/shuttle-launch` verbatim
  # (daemon/lib/shuttle/remote_registry.ex). Installing it here ensures a hub
  # can revive a fetched host after a crash without human intervention.
  if [ -x "${SHUTTLE_HOME}/bin/shuttle-launch" ]; then
    mkdir -p "${HOME}/.local/bin"
    cp "${SHUTTLE_HOME}/bin/shuttle-launch" "${HOME}/.local/bin/shuttle-launch"
    chmod +x "${HOME}/.local/bin/shuttle-launch"
  fi

  # ~/.shuttle holds the daemon's own state, and two things need it to exist:
  #
  #   repo  — shuttle-launch resolves the daemon release from $SHUTTLE_DIR,
  #           else this file, else its own parent directory. Revived over SSH
  #           it has no environment, and its parent here is ~/.local — which
  #           does not contain the release — so this points at SHUTTLE_HOME.
  #           scripts/bootstrap.sh writes the checkout path for source installs.
  #   dir    — the plugin's activity-event hook writes events only when the
  #           directory already exists, so the board's activity views stay
  #           empty until something creates it.
  mkdir -p "${HOME}/.shuttle"
  printf '%s\n' "${SHUTTLE_HOME}" > "${HOME}/.shuttle/repo"

  # tmux is not optional and not bundled: workers run inside tmux sessions, so
  # without it the daemon boots, serves the board, and silently dispatches
  # nothing. macOS ships no tmux, so on a fresh Mac this is the default state.
  # Warn rather than fail — the daemon is still useful read-only, and we would
  # rather install successfully than block on a package manager.
  if ! command -v tmux >/dev/null 2>&1; then
    echo
    echo "⚠️  tmux is not installed. shuttle runs every worker inside a tmux"
    echo "    session, so without it the daemon starts and shows a board but"
    echo "    cannot dispatch any work."
    case "$OS" in
      Darwin) echo "    Install it:  brew install tmux" ;;
      Linux)  echo "    Install it:  apt install tmux   (or your package manager)" ;;
    esac
    echo
  fi

  echo "shuttle daemon ${TAG} installed."
  echo "  Start it:   SHUTTLE_RELEASE='${SHUTTLE_HOME}' shuttle daemon start"
  # The release carries supervisor templates; the Go CLI renders and installs
  # them without a checkout or Makefile.
  echo "  Keep-alive: SHUTTLE_RELEASE='${SHUTTLE_HOME}' shuttle daemon install"
  echo "              (configure stores in ~/.config/shuttle/stores.json; see"
  echo "               https://cailmdaley.github.io/felt/shuttle/installation/)"
fi

# Wire up agent plugins for any detected agent CLI. The plugins are core
# to how felt feels — SessionStart and PreToolUse hooks surface active
# fibers at session start and gate non-felt tool use until the felt skill
# activates; a PostToolUse hook stamps updated-at when the agent edits a
# fiber file directly; and an activity-event hook records harness events
# for shuttle, writing nothing unless ~/.shuttle exists. They're how
# fibers stay visible across sessions without you needing to mention them.
# Setup commands are idempotent (re-running them refreshes registration)
# and the install can be cleanly reversed via `felt uninstall`.
if command -v claude >/dev/null 2>&1 || command -v codex >/dev/null 2>&1 || command -v pi >/dev/null 2>&1; then
  echo
  echo "Wiring up felt's agent plugins:"
  echo "  • Claude Code: marketplace + plugin + SessionStart / PreToolUse / PostToolUse hooks,"
  echo "                 plus an activity-event hook that writes nothing unless ~/.shuttle exists"
  echo "  • Codex:       marketplace + plugin (Codex asks you to trust the hooks on first run)"
  echo "  • pi:          package with the shared skills + an extension providing the"
  echo "                 same context injection, activation gate, and activity stream"
  echo "To remove later: felt uninstall"
  echo
fi
if command -v claude >/dev/null 2>&1; then
  echo "Setting up Claude Code plugin..."
  "${INSTALL_DIR}/felt" setup claude || \
    echo "  (Claude setup failed; run 'felt setup claude' manually)"
fi
if command -v codex >/dev/null 2>&1; then
  echo
  echo "Setting up Codex plugin..."
  "${INSTALL_DIR}/felt" setup codex || \
    echo "  (Codex setup failed; run 'felt setup codex' manually)"
fi
if command -v pi >/dev/null 2>&1; then
  echo
  echo "Setting up pi package..."
  "${INSTALL_DIR}/felt" setup pi || \
    echo "  (pi setup failed; run 'felt setup pi' manually)"
fi

# Last, so it is what the reader sees: every command printed above needs it.
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo
    echo "Your PATH does not have ${INSTALL_DIR} yet, so your shell won't find felt or shuttle."
    echo "Run this line, and add it to your shell's startup file (~/.bashrc or ~/.zshrc):"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
