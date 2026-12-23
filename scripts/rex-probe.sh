#!/usr/bin/env bash
# Throwaway: paste and Enter as one input, on stable, preview and snapshot.
set -u
say() { printf '\n===== %s\n' "$*"; }
base=https://blob.superlogical.com
for c in stable preview snapshot; do
  say "channel $c"
  d=$(mktemp -d /tmp/rp.XXXX)
  curl -fsSL "$base/download/rex/$c/latest/rex-linux-amd64.tar.gz" -o "$d/r.tgz" || continue
  tar -tzf "$d/r.tgz"; tar -xzf "$d/r.tgz" -C "$d"
  R=$d/rex; $R version | head -1
  "$R" server run --listen "unix://$d/s.sock" --state-dir "$d/st" --max-sessions 8 >"$d/log" 2>&1 & srv=$!
  sleep 2
  r() { "$R" --server "unix://$d/s.sock" --autostart=false --timeout 8s "$@"; }
  printf 'stty raw -echo; printf "\\033[?2004h"; exec cat -u > "$1"\n' > "$d/recv.sh"
  r api call session.create - <<J >"$d/created"
{"label":"probe","initial_windows":[{"window_label":"probe","layout":{"block":{"flavor":"com.superlogical.terminal.shell","label":"probe","options":{"shell":"none","command":["bash","$d/recv.sh","$d/in"],"cwd":"$d","exit":{"on_completion":true}}}}}]}
J
  cat "$d/created"; sleep 1
  sid=$(jq -r '.. | .session_id? // empty' "$d/created" | head -1); bid=$(grep -o 'block:[0-9a-f-]*' "$d/created" | head -1)
  echo "sid=$sid bid=$bid"
  for m in input com.superlogical.terminal.input no_such_method; do
    : > "$d/in"
    echo "-- $m"
    jq -nc --arg b "$bid" --arg m "$m" '{block_id:$b,method:$m,args:{parts:[{paste:"first\nsecond"},{key:"enter"}]}}' | r api call -s "$sid" block.method -; echo "exit $?"
    sleep 0.3; cat -v "$d/in"; echo
  done
  echo "-- describe"; r api describe -s "$sid" com.superlogical.terminal.input | head -70
  say "timing $c"; time (for i in 1 2 3 4 5 6 7 8 9 10; do r session ls --json >/dev/null; done)
  kill $srv
done
