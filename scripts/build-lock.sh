#!/bin/sh
# Run a command while holding this checkout's build lock so concurrent builds
# take turns instead of overwriting ui/dist and bin/rel-built.
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$dir/.." && pwd)
exec sh "$dir/dir-lock.sh" \
  "build-lock" \
  "SHUTTLE_BUILD_LOCK_HELD" \
  "$root/bin/.build.lock" \
  "another build holds $root/bin/.build.lock (pid %s); waiting" \
  -- "$@"
