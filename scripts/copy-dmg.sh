#!/usr/bin/env bash
# After `tauri build`:
# 1) embed packaging/安装说明.txt into the newest .dmg (xattr / Gatekeeper help)
# 2) copy the newest .dmg into the project root (normalizing universal naming to
#    Keypool-<version>-universal.dmg) so the distributable is easy to find.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UNIVERSAL_DMG_DIR="$ROOT/target/universal-apple-darwin/release/bundle/dmg"
DEFAULT_DMG_DIR="$ROOT/target/release/bundle/dmg"

if [[ -d "$UNIVERSAL_DMG_DIR" ]] && ls "$UNIVERSAL_DMG_DIR"/*.dmg >/dev/null 2>&1; then
  DMG_DIR="$UNIVERSAL_DMG_DIR"
elif [[ -d "$DEFAULT_DMG_DIR" ]]; then
  DMG_DIR="$DEFAULT_DMG_DIR"
else
  echo "copy-dmg: no bundle dir under target/ (skip)" >&2
  exit 0
fi

# shellcheck disable=SC2012
latest="$(ls -t "$DMG_DIR"/*.dmg 2>/dev/null | head -n 1 || true)"
if [[ -z "$latest" ]]; then
  echo "copy-dmg: no .dmg produced (skip — not a macOS dmg build?)" >&2
  exit 0
fi

# Gatekeeper work-around note for users who got the dmg via QQ/WeChat/browser.
bash "$ROOT/scripts/embed-install-readme.sh" "$latest"

# Drop previous root copies so version bumps don't leave stale files.
rm -f "$ROOT"/Keypool_*.dmg "$ROOT"/Keypool-*.dmg

raw_name="$(basename "$latest")"
if [[ "$raw_name" =~ ^Keypool_(.+)_universal\.dmg$ ]]; then
  name="Keypool-${BASH_REMATCH[1]}-universal.dmg"
else
  name="$raw_name"
fi

cp -f "$latest" "$ROOT/$name"
echo "copy-dmg: updated $ROOT/$name"
