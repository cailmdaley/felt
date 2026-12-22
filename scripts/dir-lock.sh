#!/bin/sh
# Acquire an exclusive lock, break it when its holder is dead, and run a command.
#
# Usage: dir-lock.sh <label> <env-var> <lock> <wait-msg> [--record-dir] -- <cmd...>
#
# The lock is a symlink whose target names its owner: <pid>@<host>@<start>:<dir>.
# symlink(2) creates the name and the owner in one atomic step on every platform
# and filesystem the fleet uses, NFS included, so no lock ever lacks an owner.
# A PID means something only on the host that issued it, and home directories
# are shared between cluster nodes: only a waiter on the holder's own host may
# call the holder dead. Checkouts older than this format lock with a directory,
# which waits its turn here as theirs do behind a symlink.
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

node=$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n)
node=${node%%.*}
me="$$@$node@$(date +%s)"
mine="$me:$(pwd)"

owner_of() { readlink "$1" 2>/dev/null || true; }

# Remove the lock of a dead owner. Many waiters can see the same corpse, and a
# slow one must not remove the lock its successor has since taken. An owner's
# name is never reused, so whoever creates the marker bearing it is the only
# one that may remove that owner's lock, and does so only while it still stands.
# The marker is a file made under noclobber, not a directory: the Rust coreutils'
# mkdir succeeds when another process makes the directory between its look and
# its call, which would let two waiters through.
break_lock() {
  marker="$lock.break.${1%%:*}"
  (set -C; : > "$marker") 2>/dev/null || return 0
  [ "$(owner_of "$lock")" != "$1" ] || rm -f "$lock"
  rm -f "$marker"
}

release() { [ "$(owner_of "$lock")" != "$mine" ] || rm -f "$lock"; }

mkdir -p "$(dirname "$lock")"
trap release EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

waited=0
while :; do
  # ln would create the link inside a directory lock, so never offer it one.
  # Ownership is read back rather than taken from ln's status, which a network
  # filesystem can report as a failure after a retransmitted success.
  if [ -L "$lock" ] || [ ! -d "$lock" ]; then
    ln -s "$mine" "$lock" 2>/dev/null || true
  fi
  owner=$(owner_of "$lock")
  [ "$owner" != "$mine" ] || break

  holder_dir='?'
  if [ -n "$owner" ]; then
    id=${owner%%:*}
    holder_dir=${owner#*:}
    holder=${id%%@*}
    holder_node=${id#*@}
    holder_node=${holder_node%@*}
    if [ "$holder_node" != "$node" ]; then
      holder="$holder on $holder_node"
    elif ! kill -0 "$holder" 2>/dev/null; then
      break_lock "$owner"
      [ "$(owner_of "$lock")" = "$owner" ] || continue
    fi
  elif [ -d "$lock" ]; then
    holder=$(cat "$lock/pid" 2>/dev/null || true)
    holder_dir=$(cat "$lock/dir" 2>/dev/null || echo '?')
  else
    continue
  fi
  if [ "$waited" -eq 0 ]; then
    # shellcheck disable=SC2059 # the caller's message is the format
    if [ "$record_dir" -eq 1 ]; then
      msg=$(printf "$wait_msg" "${holder:-?}" "$holder_dir")
    else
      msg=$(printf "$wait_msg" "${holder:-?}")
    fi
    printf '%s: %s\n' "$label" "$msg" >&2
  fi
  waited=$((waited + 1))
  if [ "$waited" -ge 1800 ]; then
    echo "$label: gave up after 30 min; remove $lock (and any $lock.break.*) if no holder is running" >&2
    exit 1
  fi
  sleep 1
done

env "${env_var}=1" "$@"
