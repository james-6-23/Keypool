#!/usr/bin/env bash
# Package & sign the macOS Universal `.app.tar.gz` updater bundle and emit
# Tauri v2's `latest.json` manifest with the categorized Changelog.
#
# Requires `TAURI_SIGNING_PRIVATE_KEY` (or `TAURI_SIGNING_PRIVATE_KEY_PATH`)
# in the environment.
#
# Usage:
#   bash scripts/build-updater.sh <Keypool.app> <version> <tag> <changelog.md> <repo> <out_dir>
set -euo pipefail

APP_PATH="${1:?missing Keypool.app path}"
VERSION="${2:?missing semver version (e.g. 0.3.0)}"
TAG="${3:?missing release tag (e.g. v0.3.0)}"
CHANGELOG_FILE="${4:?missing changelog markdown file}"
REPO="${5:?missing owner/repo (e.g. james-6-23/Keypool)}"
OUT_DIR="${6:-.}"

if [[ ! -d "$APP_PATH" ]]; then
  echo "build-updater: missing app bundle at $APP_PATH" >&2
  exit 1
fi

if [[ ! -f "$CHANGELOG_FILE" ]]; then
  echo "build-updater: missing changelog file at $CHANGELOG_FILE" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

TAR_NAME="Keypool-${VERSION}-universal.app.tar.gz"
TAR_PATH="${OUT_DIR}/${TAR_NAME}"
SIG_PATH="${TAR_PATH}.sig"
LATEST_JSON="${OUT_DIR}/latest.json"

rm -f "$TAR_PATH" "$SIG_PATH" "$LATEST_JSON"

echo "build-updater: archiving $(basename "$APP_PATH") -> $TAR_NAME"
COPYFILE_DISABLE=1 tar -czf "$TAR_PATH" -C "$(dirname "$APP_PATH")" "$(basename "$APP_PATH")"

echo "build-updater: signing $TAR_NAME with Tauri Ed25519 signer"
pnpm tauri signer sign -p "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" "$TAR_PATH"

if [[ ! -f "$SIG_PATH" ]]; then
  echo "build-updater: expected signature file at $SIG_PATH" >&2
  exit 1
fi

DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${TAG}/${TAR_NAME}"

node - "$VERSION" "$CHANGELOG_FILE" "$SIG_PATH" "$DOWNLOAD_URL" "$LATEST_JSON" <<'NODE'
const fs = require("fs");
const [version, changelogPath, sigPath, url, outPath] = process.argv.slice(2);
const notes = fs.readFileSync(changelogPath, "utf8").trim();
const signature = fs.readFileSync(sigPath, "utf8").trim();

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    "darwin-aarch64": { signature, url },
    "darwin-x86_64": { signature, url },
  },
};

fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log("build-updater: wrote", outPath);
NODE

ls -lh "$TAR_PATH" "$SIG_PATH" "$LATEST_JSON"
