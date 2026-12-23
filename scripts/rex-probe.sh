#!/usr/bin/env bash
# Throwaway: what the release channels and the newest Rex really offer.
set -u
say() { printf '\n===== %s\n' "$*"; }
base=https://blob.superlogical.com
for c in stable preview snapshot; do
  say "channel $c"; curl -sS -w '\nHTTP %{http_code}\n' "$base/api/releases/rex/$c" | head -c 1500
done
say install; sh bin/rex-install
export PATH="$HOME/.local/bin:$PATH"
ls -la ~/.local/bin; rex --version; rex version
say help; rex --help | head -80; rex send --help; rex api --help
root=$(mktemp -d /tmp/rp.XXXX); ep=unix://$root/s.sock
rex server run --help
rex server run --listen "$ep" --state-dir "$root/st" --max-sessions 8 >"$root/log" 2>&1 &
sleep 3
r() { rex --server "$ep" --autostart=false --timeout 8s "$@"; }
say whoami; r whoami; r api call whoami '{}' ; cat "$root/log" | head -20
say methods; r api --help; r api methods 2>&1 | head -200; r api ls 2>&1 | head -200
cat > "$root/recv.sh" <<'R'
stty raw -echo; printf '\033[?2004h'; exec cat -u > "$1"
R
say create
r api call session.create - <<J | tee "$root/created"
{"label":"probe","window":{"label":"probe","layout":{"block":{"type":"com.superlogical.terminal","config":{"command":["/bin/bash","$root/recv.sh","$root/in"]}}}}}
J
r session ls --json; r ls
