#!/usr/bin/env node
/**
 * Generate a clean, categorized Markdown changelog from commits between
 * `<prev_tag>..HEAD` (or recent commits if no previous tag exists).
 *
 * Used by GitHub Actions CI for both the GitHub Release body AND the
 * `notes` field of Tauri updater's `latest.json` so users see the exact
 * same changelog right inside the in-app update dialog.
 *
 * Usage:
 *   node scripts/generate-changelog.mjs [--from v0.2.3] [--repo owner/name] [--tag v0.3.0] [--out /tmp/changelog.md]
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SECTIONS = [
  { key: "breaking", title: "⚠️ 破坏性变更" },
  { key: "feat", title: "✨ 新功能" },
  { key: "fix", title: "🐛 问题修复" },
  { key: "polish", title: "🎨 界面与体验优化" },
  { key: "infra", title: "🔧 构建与工程" },
  { key: "other", title: "📝 其他更新" },
];

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

function classifyCommit(subject, body) {
  const cleanedSubject = subject.replace(/\s*\[skip release\]\s*/gi, " ").trim();
  const match = cleanedSubject.match(/^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i);
  const hasBreakingFooter = /^BREAKING[ -]CHANGE:/m.test(body);

  if (!match) {
    return {
      section: hasBreakingFooter ? "breaking" : "other",
      scope: null,
      text: cleanedSubject,
    };
  }

  const type = match[1].toLowerCase();
  const scope = match[2]?.trim() || null;
  const bang = Boolean(match[3]);
  const text = match[4].trim();

  if (bang || hasBreakingFooter) {
    return { section: "breaking", scope, text };
  }
  if (type === "feat") {
    return { section: "feat", scope, text };
  }
  if (type === "fix") {
    return { section: "fix", scope, text };
  }
  if (type === "style" || type === "perf" || type === "refactor") {
    return { section: "polish", scope, text };
  }
  if (
    type === "build" ||
    type === "ci" ||
    type === "docs" ||
    type === "chore" ||
    type === "test"
  ) {
    return { section: "infra", scope, text };
  }
  return { section: "other", scope, text };
}

function parseArgs(argv) {
  const opts = { from: "", repo: "", tag: "", out: "" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--from") opts.from = (argv[++i] ?? "").trim();
    else if (arg === "--repo") opts.repo = (argv[++i] ?? "").trim();
    else if (arg === "--tag") opts.tag = (argv[++i] ?? "").trim();
    else if (arg === "--out") opts.out = (argv[++i] ?? "").trim();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const logArgs = opts.from
    ? ["log", `${opts.from}..HEAD`, "--no-merges", "--format=%h%x1f%s%x1f%b%x1e"]
    : ["log", "-n", "12", "--no-merges", "--format=%h%x1f%s%x1f%b%x1e"];

  const raw = git(logArgs);
  const grouped = new Map(SECTIONS.map((s) => [s.key, []]));

  for (const record of raw.split("\x1e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const [hash, subject = "", body = ""] = trimmed.split("\x1f");
    if (!subject.trim()) continue;
    const item = classifyCommit(subject, body);
    const prefix = item.scope ? `**${item.scope}**: ` : "";
    grouped.get(item.section).push(`- ${prefix}${item.text} (\`${hash}\`)`);
  }

  const parts = [];
  for (const section of SECTIONS) {
    const items = grouped.get(section.key);
    if (items.length === 0) continue;
    parts.push(`### ${section.title}\n${items.join("\n")}`);
  }

  if (parts.length === 0) {
    parts.push("### 📝 更新内容\n- 常规稳定性与性能维护。");
  }

  if (opts.repo && opts.from && opts.tag) {
    parts.push(
      `**完整变更对比**: https://github.com/${opts.repo}/compare/${opts.from}...${opts.tag}`
    );
  }

  const markdown = parts.join("\n\n") + "\n";
  if (opts.out) {
    writeFileSync(opts.out, markdown, "utf8");
  } else {
    process.stdout.write(markdown);
  }
}

main();
