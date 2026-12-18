#!/bin/sh
# Run a full test suite while holding this machine's one suite slot so
# concurrent workers on one host take turns instead of starving the daemon.
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
slot="${SHUTTLE_SUITE_SLOT:-$HOME/.shuttle/suite.slot}"
exec sh "$dir/dir-lock.sh" \
  "suite-slot" \
  "SHUTTLE_SUITE_SLOT_HELD" \
  "$slot" \
  "pid %s is running a suite from %s; waiting for this machine's slot (or interrupt, push, and let CI run it)" \
  --record-dir -- "$@"
