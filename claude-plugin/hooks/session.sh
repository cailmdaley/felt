#!/bin/bash
# SessionStart hook for the felt plugin.
#
# Delegates to `felt hook session`, which builds the SessionStart
# additionalContext JSON envelope in the binary with no external tools.

set -e
set -o pipefail

source "${0%/*}/felt-bin.sh"

if felt_hook_available; then
  if "$FELT_BIN" hook session 2>/dev/null; then exit 0; fi
fi

# Keep SessionStart non-blocking when felt is absent or too old.
cat <<'EOF'
{
  "hookSpecificOutput": {
    "hookEventName": "SessionStart",
    "additionalContext": "# Felt Workflow Context\n\n*The installed `felt` binary is missing or too old for this hook. Add it to PATH or install it at ~/.local/bin/felt to restore active-fiber listings.*\n"
  }
}
EOF
