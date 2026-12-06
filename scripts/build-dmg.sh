#!/usr/bin/env bash
# Build a polished macOS DMG installer with Retina background, custom Finder
# icon layout (.DS_Store), embedded 安装说明.txt, and verified ad-hoc signature.
# Runs 100% headlessly via `dmgbuild` (no Finder / AppleScript required).
#
# Usage:
#   bash scripts/build-dmg.sh <path/to/Keypool.app> <output.dmg>
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${1:-}"
OUT_DMG="${2:-}"

if [[ -z "$APP_PATH" ]]; then
  if [[ -d "$ROOT/target/universal-apple-darwin/release/bundle/macos/Keypool.app" ]]; then
    APP_PATH="$ROOT/target/universal-apple-darwin/release/bundle/macos/Keypool.app"
  elif [[ -d "$ROOT/target/release/bundle/macos/Keypool.app" ]]; then
    APP_PATH="$ROOT/target/release/bundle/macos/Keypool.app"
  else
    echo "build-dmg: Keypool.app not found; pass path as arg 1" >&2
    exit 1
  fi
fi

if [[ ! -d "$APP_PATH" ]]; then
  echo "build-dmg: missing app bundle at $APP_PATH" >&2
  exit 1
fi

if [[ -z "$OUT_DMG" ]]; then
  VER="$(defaults read "$APP_PATH/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo "0.1.0")"
  OUT_DMG="$ROOT/Keypool-${VER}-universal.dmg"
fi

# Strip stray xattrs and guarantee a strictly valid bundle signature before packing.
xattr -cr "$APP_PATH" 2>/dev/null || true
if ! codesign --verify --deep --strict "$APP_PATH" >/dev/null 2>&1; then
  echo "build-dmg: applying ad-hoc bundle signature to $APP_PATH"
  codesign --force --deep --sign - "$APP_PATH"
fi
codesign --verify --deep --strict "$APP_PATH"

# Locate or bootstrap dmgbuild in a reusable temp venv (keeps system Python clean).
if command -v dmgbuild >/dev/null 2>&1; then
  DMGBUILD_BIN="$(command -v dmgbuild)"
else
  VENV_DIR="${TMPDIR:-/tmp}/keypool-dmgbuild-venv"
  if [[ ! -x "$VENV_DIR/bin/dmgbuild" ]]; then
    echo "build-dmg: installing dmgbuild into $VENV_DIR"
    python3 -m venv "$VENV_DIR"
    "$VENV_DIR/bin/pip" install --quiet --upgrade pip dmgbuild
  fi
  DMGBUILD_BIN="$VENV_DIR/bin/dmgbuild"
fi

mkdir -p "$(dirname "$OUT_DMG")"
rm -f "$OUT_DMG"

echo "build-dmg: packaging $(basename "$OUT_DMG") from $APP_PATH"
"$DMGBUILD_BIN" \
  -s "$ROOT/packaging/dmg-settings.py" \
  -D app="$APP_PATH" \
  -D readme="$ROOT/packaging/安装说明.txt" \
  -D background="$ROOT/packaging/dmg-background.tiff" \
  -D icon="$ROOT/src-tauri/icons/icon.icns" \
  "Keypool" \
  "$OUT_DMG"

ls -lh "$OUT_DMG"
