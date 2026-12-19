#!/bin/sh
# Acquire an exclusive directory lock (atomic via mkdir on every platform and
# filesystem the fleet uses), break locks held by dead PIDs, and run a command.
#
# Usage: dir-lock.sh <label> <env-var> <lock-dir> <wait-msg> [--record-dir] -- <cmd...>
set -eu
label=$1
env_var=$2
lock=$3
wait_msg=$4
shift 4

record_dir=0
if [ "${1:-}" = "--record-dir" ]; then
  record_dir=1
  shift
fi
[ "${1:-}" = "--" ] && shift

eval "held=\${${env_var}:-}"
[ -n "$held" ] && exec "$@"

mkdir -p "$(dirname "$lock")"
waited=0
while ! mkdir "$lock" 2>/dev/null; do
  holder=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    rm -rf "$lock"
    continue
  fi
  if [ "$waited" -eq 0 ]; then
    if [ "$record_dir" -eq 1 ]; then
      holder_dir=$(cat "$lock/dir" 2>/dev/null || echo '?')
      msg=$(printf "$wait_msg" "${holder:-?}" "$holder_dir")
    else
      msg=$(printf "$wait_msg" "${holder:-?}")
    fi
    printf '%s: %s\n' "$label" "$msg" >&2
  fi
  waited=$((waited + 1))
  if [ "$waited" -ge 1800 ]; then
    echo "$label: gave up after 30 min; remove $lock if no holder is running" >&2
    exit 1
  fi
  sleep 1
done

echo $$ > "$lock/pid"
[ "$record_dir" -eq 1 ] && pwd > "$lock/dir"
trap 'rm -rf "$lock"' EXIT INT TERM
env "${env_var}=1" "$@"
