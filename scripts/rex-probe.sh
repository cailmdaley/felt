#!/usr/bin/env bash
# Throwaway: what the newest Rex says about rex:// links.
set -u
d=$(mktemp -d); cd "$d"
curl -fsSL https://blob.superlogical.com/download/rex/snapshot/latest/rex-linux-amd64.tar.gz -o r.tgz && tar -xzf r.tgz
./rex version | head -1
echo "== commands"; ./rex --help
echo "== links in help"
walk() { local h; h=$(./rex "$@" --help 2>&1); grep -in 'rex://\|deep link\|tab link\|copy.*link' <<<"$h" | sed "s/^/[$*] /"
  [ $# -ge 3 ] && return
  for c in $(sed -n '/ommands:/,/^$/p' <<<"$h" | awk '/^  [a-z]/{print $1}'); do [ "$c" = help ] || walk "$@" "$c"; done; }
walk
echo "== open"; ./rex open --help
echo "== docs"; ./rex docs --help 2>&1 | head -30
echo "== api"; ./rex api --help 2>&1 | head -40
echo "== rex:// in the program's own texts"; grep -aoE '.{0,120}rex://.{0,160}' rex | tr -c '[:print:]\n' ' ' | sort -u | head -60
