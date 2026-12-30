#!/bin/sh
# LaunchAgent wrapper for Litestream.
#
# Install at ~/.config/opencode/litestream/litestream-wrapper.sh and chmod 700.
# The companion LaunchAgent plist invokes this script with /bin/sh.
#
# Override any path below with an environment variable in the plist's
# EnvironmentVariables dictionary if your layout differs.

set -eu
umask 077

LITESTREAM_BIN="${LITESTREAM_BIN:-$HOME/.local/bin/litestream}"
LITESTREAM_CONFIG="${LITESTREAM_CONFIG:-$HOME/.config/opencode/litestream/litestream.yml}"
LITESTREAM_ENV_FILE="${LITESTREAM_ENV_FILE:-$HOME/.config/opencode/litestream/env}"
LITESTREAM_STATE_DIR="${LITESTREAM_STATE_DIR:-$HOME/.local/state/opencode-litestream}"

fail() {
  printf 'opencode-litestream: %s\n' "$1" >&2
  exit "${2:-78}"
}

[ -x "$LITESTREAM_BIN" ] || fail "Litestream binary is missing or not executable: $LITESTREAM_BIN"
[ -f "$LITESTREAM_CONFIG" ] || fail "Litestream config is missing: $LITESTREAM_CONFIG"
[ -f "$LITESTREAM_ENV_FILE" ] || fail "Credential env file is missing: $LITESTREAM_ENV_FILE"

case "$(uname -s)" in
  Darwin) ENV_MODE="$(stat -f '%Lp' "$LITESTREAM_ENV_FILE")" ;;
  *) ENV_MODE="$(stat -c '%a' "$LITESTREAM_ENV_FILE")" ;;
esac

[ "$ENV_MODE" = "600" ] || fail "Credential env file must have mode 600 (found $ENV_MODE): chmod 600 $LITESTREAM_ENV_FILE"

mkdir -p "$LITESTREAM_STATE_DIR"
chmod 700 "$LITESTREAM_STATE_DIR"

set -a
# shellcheck disable=SC1090
. "$LITESTREAM_ENV_FILE"
set +a

exec "$LITESTREAM_BIN" replicate -config "$LITESTREAM_CONFIG"
