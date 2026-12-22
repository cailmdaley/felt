#!/bin/sh
# build-daemon-release.sh <out>: assemble this checkout's daemon release into
# <out>, with ui/dist inside when it holds a bundle. The one build recipe:
# `make daemon`, scripts/build-linux-release.sh and release.yml all run it.
#
# SHUTTLE_VERSION, when set, is the version the release reports. Mix, its
# caches and MIX_DEPS_PATH / MIX_BUILD_ROOT come from the caller's environment.
set -eu

case "${1:?usage: $0 <out>}" in /*) out=$1 ;; *) out=$PWD/$1 ;; esac
cd "$(dirname "$0")/../daemon"
export MIX_ENV=prod

mix deps.get
mix shuttle.gen_version
mix compile
# Mix rewrites the .app file, which carries the version, only when mix.exs is
# newer than it. SHUTTLE_VERSION touches no mtime, so without --force a warm
# _build keeps the version of the build before. After compile: before it, the
# .app would record an empty module list.
mix compile.app --force
mix release shuttled --path "$out" --overwrite

[ -f ../ui/dist/index.html ] || exit 0
for app in "$out"/lib/shuttle-*; do
  mkdir -p "$app/priv/ui"
  rm -rf "$app/priv/ui/dist"
  cp -R ../ui/dist "$app/priv/ui/"
done
