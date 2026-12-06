#!/usr/bin/env node
/**
 * Compute (and optionally apply) the next SemVer version from Git tags +
 * Conventional Commits since the latest `vX.Y.Z` tag.
 *
 * Rules (when --bump=auto):
 *   - No `vX.Y.Z` tag exists yet -> use current `src-tauri/tauri.conf.json` version (e.g. 0.1.0)
 *   - Commits since last tag include `BREAKING CHANGE` or `type!:` -> major bump
 *   - Commits since last tag include `feat:` / `feat(...):`        -> minor bump
 *   - Otherwise                                                    -> patch bump
 *
 * Usage:
 *   node scripts/next-version.mjs [--bump auto|patch|minor|major] [--override X.Y.Z] [--apply] [--github-output]
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

function parseSemver(raw) {
  const m = raw.trim().match(SEMVER_RE);
  if (!m) {
    throw new Error(`Invalid semver version: "${raw}" (expected X.Y.Z)`);
  }
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function formatSemver([major, minor, patch]) {
  return `${major}.${minor}.${patch}`;
}

function getLatestSemverTag() {
  const out = git(["tag", "--list", "v[0-9]*.[0-9]*.[0-9]*", "--sort=-v:refname"]);
  if (!out) return null;
  for (const line of out.split("\n")) {
    const tag = line.trim();
    if (/^v\d+\.\d+\.\d+$/.test(tag)) {
      return tag;
    }
  }
  return null;
}

function tagExists(tag) {
  const out = git(["tag", "--list", tag]);
  return out.split("\n").some((line) => line.trim() === tag);
}

function detectBumpFromCommits(range) {
  const raw = git(["log", range, "--format=%B%x1e"]);
  if (!raw) return "patch";

  const commits = raw
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean);

  let bump = "patch";
  for (const msg of commits) {
    const subject = msg.split("\n")[0] ?? "";
    if (
      /^[a-z]+(\([^)]+\))?!:/i.test(subject) ||
      /^BREAKING[ -]CHANGE:/m.test(msg)
    ) {
      return "major";
    }
    if (/^feat(\([^)]+\))?:/i.test(subject)) {
      bump = "minor";
    }
  }
  return bump;
}

function bumpTuple([major, minor, patch], bump) {
  switch (bump) {
    case "major":
      return [major + 1, 0, 0];
    case "minor":
      return [major, minor + 1, 0];
    case "patch":
      return [major, minor, patch + 1];
    default:
      throw new Error(`Unsupported bump type: "${bump}"`);
  }
}

function readBaseVersion() {
  const confPath = path.join(ROOT, "src-tauri/tauri.conf.json");
  const conf = JSON.parse(readFileSync(confPath, "utf8"));
  return formatSemver(parseSemver(conf.version));
}

function applyVersion(version) {
  // 1. package.json
  const pkgPath = path.join(ROOT, "package.json");
  const pkgRaw = readFileSync(pkgPath, "utf8");
  const pkgNext = pkgRaw.replace(
    /("version"\s*:\s*)"[^"]+"/,
    `$1"${version}"`
  );
  if (pkgNext === pkgRaw && !pkgRaw.includes(`"version": "${version}"`)) {
    throw new Error("Failed to update version in package.json");
  }
  writeFileSync(pkgPath, pkgNext, "utf8");

  // 2. src-tauri/tauri.conf.json
  const tauriPath = path.join(ROOT, "src-tauri/tauri.conf.json");
  const tauriRaw = readFileSync(tauriPath, "utf8");
  const tauriNext = tauriRaw.replace(
    /("version"\s*:\s*)"[^"]+"/,
    `$1"${version}"`
  );
  if (tauriNext === tauriRaw && !tauriRaw.includes(`"version": "${version}"`)) {
    throw new Error("Failed to update version in src-tauri/tauri.conf.json");
  }
  writeFileSync(tauriPath, tauriNext, "utf8");

  // 3. Cargo.toml ([workspace.package] section only)
  const cargoPath = path.join(ROOT, "Cargo.toml");
  const cargoRaw = readFileSync(cargoPath, "utf8");
  const cargoNext = cargoRaw.replace(
    /(\[workspace\.package\][\s\S]*?^version\s*=\s*)"[^"]+"/m,
    `$1"${version}"`
  );
  if (
    cargoNext === cargoRaw &&
    !/\[workspace\.package\][\s\S]*?^version\s*=\s*"([^"]+)"/m.test(cargoRaw)
  ) {
    throw new Error("Failed to update [workspace.package] version in Cargo.toml");
  }
  writeFileSync(cargoPath, cargoNext, "utf8");
}

function parseArgs(argv) {
  const opts = {
    bump: "auto",
    override: "",
    apply: false,
    githubOutput: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bump") {
      opts.bump = argv[++i] ?? "auto";
    } else if (arg === "--override") {
      opts.override = (argv[++i] ?? "").trim();
    } else if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--github-output") {
      opts.githubOutput = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const prevTag = getLatestSemverTag();

  let version;
  let resolvedBump;

  if (opts.override) {
    version = formatSemver(parseSemver(opts.override));
    resolvedBump = "override";
  } else if (!prevTag) {
    const base = parseSemver(readBaseVersion());
    if (opts.bump === "auto") {
      version = formatSemver(base);
      resolvedBump = "initial";
    } else {
      version = formatSemver(bumpTuple(base, opts.bump));
      resolvedBump = opts.bump;
    }
  } else {
    const prevTuple = parseSemver(prevTag);
    resolvedBump =
      opts.bump === "auto"
        ? detectBumpFromCommits(`${prevTag}..HEAD`)
        : opts.bump;
    version = formatSemver(bumpTuple(prevTuple, resolvedBump));
  }

  const tag = `v${version}`;
  if (tagExists(tag)) {
    throw new Error(`Tag ${tag} already exists. Provide a higher --override version.`);
  }

  if (opts.apply) {
    applyVersion(version);
  }

  if (opts.githubOutput && process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `version=${version}`,
        `tag=${tag}`,
        `prev_tag=${prevTag ?? ""}`,
        `bump=${resolvedBump}`,
      ].join("\n") + "\n",
      "utf8"
    );
  }

  console.log(
    JSON.stringify({ version, tag, prevTag: prevTag ?? null, bump: resolvedBump })
  );
}

main();
