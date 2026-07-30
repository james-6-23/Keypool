#!/usr/bin/env bash
# After `tauri build`, copy the newest .dmg into the project root so the
# distributable is easy to find without digging through target/.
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

# Drop previous root copies so version bumps don't leave stale files.
rm -f "$ROOT"/Keypool_*.dmg

name="$(basename "$latest")"
cp -f "$latest" "$ROOT/$name"
echo "copy-dmg: updated $ROOT/$name"
