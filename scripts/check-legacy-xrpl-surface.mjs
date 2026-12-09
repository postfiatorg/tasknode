#!/usr/bin/env node
// Standalone zero-dependency audit script that scans server/, src/, and shared/
// and outputs a deterministic JSON inventory of remaining legacy XRPL / postfiatd
// references (`xrpl`, `ripple-*`, `postfiatd`, `ws.testnet.postfiat.org`).
//
// Usage:
//   node scripts/check-legacy-xrpl-surface.mjs [--fail-on-any] [--root <dir>]

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_SCAN_DIRS = Object.freeze(["server", "src", "shared"]);

export const LEGACY_SURFACE_CATEGORIES = Object.freeze([
  "xrpl",
  "ripple-*",
  "postfiatd",
  "ws.testnet.postfiat.org",
]);

const SCANNED_EXTENSIONS = new Set([
  ".cjs",
  ".js",
  ".json",
  ".jsx",
  ".mjs",
  ".sql",
  ".ts",
  ".tsx",
]);

const IGNORED_DIR_NAMES = new Set([
  ".git",
  "dist",
  "node_modules",
  "wasm",
]);

function isTokenChar(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45
  );
}

function findRippleTokens(line) {
  const lower = line.toLowerCase();
  const tokens = [];
  let index = lower.indexOf("ripple-");
  while (index !== -1) {
    let end = index + "ripple-".length;
    while (end < lower.length && isTokenChar(lower.charCodeAt(end))) {
      end += 1;
    }
    const token = lower.slice(index, end);
    if (token.length > "ripple-".length) {
      tokens.push(token);
    }
    index = lower.indexOf("ripple-", end);
  }
  return tokens;
}

function scanLineMatches(line, lineNumber) {
  const lower = line.toLowerCase();
  const matches = [];

  if (lower.includes("xrpl")) {
    matches.push({ line: lineNumber, category: "xrpl", token: "xrpl" });
  }

  const rippleTokens = findRippleTokens(line);
  if (rippleTokens.length > 0) {
    const uniqueTokens = [...new Set(rippleTokens)].sort();
    for (const token of uniqueTokens) {
      matches.push({ line: lineNumber, category: "ripple-*", token });
    }
  }

  if (lower.includes("postfiatd")) {
    matches.push({ line: lineNumber, category: "postfiatd", token: "postfiatd" });
  }

  if (lower.includes("ws.testnet.postfiat.org")) {
    matches.push({
      line: lineNumber,
      category: "ws.testnet.postfiat.org",
      token: "ws.testnet.postfiat.org",
    });
  }

  return matches;
}

function collectFilesRecursive(rootDir, relDir, out) {
  const absDir = path.join(rootDir, relDir);
  if (!existsSync(absDir)) return;
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIR_NAMES.has(entry.name)) continue;
      collectFilesRecursive(rootDir, path.posix.join(relDir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!SCANNED_EXTENSIONS.has(ext)) continue;
    out.push(path.posix.join(relDir, entry.name));
  }
}

export function scanLegacyXrplSurface({
  rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  scanDirs = DEFAULT_SCAN_DIRS,
  failOnAny = false,
} = {}) {
  const normalizedDirs = [...scanDirs].map((dir) => String(dir || "").trim()).filter(Boolean);
  const filesToScan = [];
  for (const dir of normalizedDirs) {
    collectFilesRecursive(rootDir, dir, filesToScan);
  }
  filesToScan.sort((a, b) => a.localeCompare(b));

  const byCategory = {
    xrpl: 0,
    "ripple-*": 0,
    postfiatd: 0,
    "ws.testnet.postfiat.org": 0,
  };

  const matchedFiles = [];
  let totalMatches = 0;

  for (const relPath of filesToScan) {
    const absPath = path.join(rootDir, ...relPath.split("/"));
    const raw = readFileSync(absPath);
    if (raw.includes(0)) continue;
    const lines = raw.toString("utf8").split("\n");
    const fileMatches = [];
    const fileCategories = new Set();

    for (let i = 0; i < lines.length; i += 1) {
      const lineMatches = scanLineMatches(lines[i], i + 1);
      for (const match of lineMatches) {
        fileMatches.push(match);
        fileCategories.add(match.category);
        byCategory[match.category] += 1;
        totalMatches += 1;
      }
    }

    if (fileMatches.length > 0) {
      matchedFiles.push({
        path: relPath,
        matchCount: fileMatches.length,
        categories: [...fileCategories].sort(),
        matches: fileMatches,
      });
    }
  }

  return {
    ok: failOnAny ? totalMatches === 0 : true,
    failOnAny: Boolean(failOnAny),
    scannedDirs: normalizedDirs,
    totalFilesScanned: filesToScan.length,
    matchedFileCount: matchedFiles.length,
    totalMatches,
    byCategory,
    files: matchedFiles,
  };
}

function parseArgs(argv = []) {
  let failOnAny = false;
  let rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--fail-on-any") {
      failOnAny = true;
    } else if (arg === "--root" && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { failOnAny, rootDir };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectExecution()) {
  const { failOnAny, rootDir } = parseArgs(process.argv.slice(2));
  const report = scanLegacyXrplSurface({ rootDir, failOnAny });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (failOnAny && report.totalMatches > 0) {
    process.exit(1);
  }
}
