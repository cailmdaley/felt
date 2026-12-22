#!/bin/sh
# toolchain-env.sh: print the pins in .github/el8-toolchain.env as NAME=VALUE
# lines, for $GITHUB_ENV, with the two short versions derived from them that
# setup-beam and Elixir's download names take: OTP_MAJOR and ELIXIR_MINOR.
set -eu
pins=$(dirname "$0")/../.github/el8-toolchain.env
. "$pins"
grep -E '^[A-Z0-9_]+=' "$pins"
echo "OTP_MAJOR=${EL8_OTP_VERSION%%.*}"
echo "ELIXIR_MINOR=${EL8_ELIXIR_VERSION%.*}"
