#!/usr/bin/env bash
# Inject packaging/安装说明.txt into the newest Tauri-built .dmg so users
# see Gatekeeper / xattr instructions next to Keypool.app when they open it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UNIVERSAL_DMG_DIR="$ROOT/target/universal-apple-darwin/release/bundle/dmg"
DEFAULT_DMG_DIR="$ROOT/target/release/bundle/dmg"
README_SRC="$ROOT/packaging/安装说明.txt"
README_NAME="安装说明.txt"

if [[ ! -f "$README_SRC" ]]; then
  echo "embed-install-readme: missing $README_SRC" >&2
  exit 1
fi

# shellcheck disable=SC2012
if [[ -n "${1:-}" ]]; then
  SRC_DMG="$1"
else
  if [[ -d "$UNIVERSAL_DMG_DIR" ]] && ls "$UNIVERSAL_DMG_DIR"/*.dmg >/dev/null 2>&1; then
    DMG_DIR="$UNIVERSAL_DMG_DIR"
  elif [[ -d "$DEFAULT_DMG_DIR" ]]; then
    DMG_DIR="$DEFAULT_DMG_DIR"
  else
    echo "embed-install-readme: no dmg dir under target/ (skip)" >&2
    exit 0
  fi
  SRC_DMG="$(ls -t "$DMG_DIR"/*.dmg 2>/dev/null | head -n 1 || true)"
fi
if [[ -z "$SRC_DMG" || ! -f "$SRC_DMG" ]]; then
  echo "embed-install-readme: no .dmg to patch (skip)" >&2
  exit 0
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/keypool-dmg.XXXXXX")"
cleanup() {
  if [[ -n "${MOUNT_DIR:-}" && -d "$MOUNT_DIR" ]]; then
    hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1 || true
  fi
  # Detach any leftover attach from this run
  if [[ -n "${DEVICE:-}" ]]; then
    hdiutil detach "$DEVICE" -force >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

RW_DMG="$WORK/rw.dmg"
MOUNT_DIR="$WORK/mount"
mkdir -p "$MOUNT_DIR"

echo "embed-install-readme: patching $(basename "$SRC_DMG")"

# Read-write clone (UDIF read/write).
hdiutil convert "$SRC_DMG" -format UDRW -o "$RW_DMG" -quiet

# Leave room for the readme (universal binaries are larger than single-arch).
hdiutil resize -size 120m "$RW_DMG" >/dev/null

# Attach without auto-opening Finder.
attach_out="$(hdiutil attach -readwrite -noverify -noautoopen "$RW_DMG")"
DEVICE="$(echo "$attach_out" | awk 'NR==1 {print $1}')"
# Last column of the last line is the mount point (may contain spaces — rare).
VOL_PATH="$(echo "$attach_out" | awk 'END { for (i=3; i<=NF; i++) printf "%s%s", (i>3?" ":""), $i; print "" }')"

if [[ -z "$VOL_PATH" || ! -d "$VOL_PATH" ]]; then
  echo "embed-install-readme: failed to resolve mount point" >&2
  echo "$attach_out" >&2
  exit 1
fi

cp -f "$README_SRC" "$VOL_PATH/$README_NAME"
# Ensure shipped files carry no stray quarantine/FinderInfo xattrs.
xattr -cr "$VOL_PATH/$README_NAME" 2>/dev/null || true

APP_IN_DMG="$VOL_PATH/Keypool.app"
if [[ -d "$APP_IN_DMG" ]]; then
  xattr -cr "$APP_IN_DMG" 2>/dev/null || true
  if ! codesign --verify --deep --strict "$APP_IN_DMG" >/dev/null 2>&1; then
    echo "embed-install-readme: applying ad-hoc bundle signature to Keypool.app"
    codesign --force --deep --sign - "$APP_IN_DMG"
  fi
  codesign --verify --deep --strict "$APP_IN_DMG"
fi
sync

# Spotlight / mds on macOS CI runners can briefly hold the volume busy right after copy.
detached=0
for _ in 1 2 3 4 5; do
  if hdiutil detach "$DEVICE" -quiet 2>/dev/null; then
    detached=1
    break
  fi
  sleep 2
done
if [[ "$detached" -eq 0 ]]; then
  hdiutil detach "$DEVICE" -force -quiet
fi
DEVICE=""

OUT_DMG="$WORK/out.dmg"
hdiutil convert "$RW_DMG" -format UDZO -imagekey zlib-level=9 -o "$OUT_DMG" -quiet

# Replace the original in place (same name, atomic-ish).
cp -f "$OUT_DMG" "$SRC_DMG"
echo "embed-install-readme: added $README_NAME → $SRC_DMG"
