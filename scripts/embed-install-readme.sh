#!/usr/bin/env bash
# Inject packaging/安装说明.txt into the newest Tauri-built .dmg so users
# see Gatekeeper / xattr instructions next to Keypool.app when they open it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DMG_DIR="$ROOT/target/release/bundle/dmg"
README_SRC="$ROOT/packaging/安装说明.txt"
README_NAME="安装说明.txt"

if [[ ! -f "$README_SRC" ]]; then
  echo "embed-install-readme: missing $README_SRC" >&2
  exit 1
fi

if [[ ! -d "$DMG_DIR" ]]; then
  echo "embed-install-readme: no dmg dir at $DMG_DIR (skip)" >&2
  exit 0
fi

# shellcheck disable=SC2012
SRC_DMG="$(ls -t "$DMG_DIR"/*.dmg 2>/dev/null | head -n 1 || true)"
if [[ -z "$SRC_DMG" ]]; then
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

# Leave room for the readme (Tauri dmgs are often packed tight).
hdiutil resize -size 80m "$RW_DMG" >/dev/null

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
# Ensure the file is visible and not quarantined inside the image we ship.
xattr -cr "$VOL_PATH/$README_NAME" 2>/dev/null || true
sync

hdiutil detach "$DEVICE" -quiet
DEVICE=""

OUT_DMG="$WORK/out.dmg"
hdiutil convert "$RW_DMG" -format UDZO -imagekey zlib-level=9 -o "$OUT_DMG" -quiet

# Replace the original in place (same name, atomic-ish).
cp -f "$OUT_DMG" "$SRC_DMG"
echo "embed-install-readme: added $README_NAME → $SRC_DMG"
