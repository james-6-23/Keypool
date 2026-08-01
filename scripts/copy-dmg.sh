#!/usr/bin/env bash
# After `tauri build`:
# 1) embed packaging/安装说明.txt into the dmg (xattr / Gatekeeper help)
# 2) copy the newest .dmg into the project root so the distributable is
#    easy to find without digging through target/.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DMG_DIR="$ROOT/target/release/bundle/dmg"

if [[ ! -d "$DMG_DIR" ]]; then
  echo "copy-dmg: no bundle dir at $DMG_DIR (skip)" >&2
  exit 0
fi

# shellcheck disable=SC2012
latest="$(ls -t "$DMG_DIR"/*.dmg 2>/dev/null | head -n 1 || true)"
if [[ -z "$latest" ]]; then
  echo "copy-dmg: no .dmg produced (skip — not a macOS dmg build?)" >&2
  exit 0
fi

# Gatekeeper work-around note for users who got the dmg via QQ/WeChat/browser.
bash "$ROOT/scripts/embed-install-readme.sh"

# Drop previous root copies so version bumps don't leave stale files.
rm -f "$ROOT"/Keypool_*.dmg

name="$(basename "$latest")"
cp -f "$latest" "$ROOT/$name"
echo "copy-dmg: updated $ROOT/$name"
