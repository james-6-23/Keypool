#!/usr/bin/env bash
# After `tauri build --bundles app`:
# Build the styled Keypool-<version>-universal.dmg (with Retina background,
# Finder layout, and 安装说明.txt) directly into the project root.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UNIVERSAL_APP="$ROOT/target/universal-apple-darwin/release/bundle/macos/Keypool.app"
DEFAULT_APP="$ROOT/target/release/bundle/macos/Keypool.app"

if [[ -d "$UNIVERSAL_APP" ]]; then
  APP_PATH="$UNIVERSAL_APP"
  ARCH_SUFFIX="universal"
elif [[ -d "$DEFAULT_APP" ]]; then
  APP_PATH="$DEFAULT_APP"
  ARCH_SUFFIX="$(uname -m)"
else
  echo "copy-dmg: no Keypool.app found under target/ (skip)" >&2
  exit 0
fi

VER="$(defaults read "$APP_PATH/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo "0.1.0")"
rm -f "$ROOT"/Keypool_*.dmg "$ROOT"/Keypool-*.dmg

OUT_DMG="$ROOT/Keypool-${VER}-${ARCH_SUFFIX}.dmg"
bash "$ROOT/scripts/build-dmg.sh" "$APP_PATH" "$OUT_DMG"
echo "copy-dmg: updated $OUT_DMG"
