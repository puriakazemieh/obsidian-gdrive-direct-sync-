import fs from "node:fs";
import path from "node:path";
import { shouldExcludePath } from "../src/core/filters.ts";
import { DEFAULT_SYNC_CONFIG } from "../src/types.ts";

const vaultRoot = process.argv[2];
if (!vaultRoot) {
  console.error("Usage: node --experimental-strip-types scripts/audit-vault.mjs <path-to-obsidian-vault>");
  process.exit(1);
}
if (!fs.existsSync(vaultRoot)) {
  console.error("Vault path not found:", vaultRoot);
  process.exit(1);
}

const config = {
  ...DEFAULT_SYNC_CONFIG,
  syncSettings: true,
  syncBookmarks: true,
  syncUserKeystoreFiles: true,
  extraExcludes: [".ticktick/cache", ".ticktick/backups"],
};

let totalFiles = 0;
let includedFiles = 0;
let excludedFiles = 0;
let includedBytes = 0;
const excludeReasons = new Map();
const sampleExcluded = [];
const extCounts = new Map();

function walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const rel = path.relative(vaultRoot, full).replace(/\\/g, "/");
    if (e.isDirectory()) {
      if (e.name === ".git" || e.name === ".trash" || e.name === "node_modules") {
        excludedFiles++;
        const key = `dir:${e.name}`;
        excludeReasons.set(key, (excludeReasons.get(key) ?? 0) + 1);
        continue;
      }
      walk(full);
    } else if (e.isFile()) {
      totalFiles++;
      const res = shouldExcludePath(rel, config);
      if (res.excluded) {
        excludedFiles++;
        const reason = res.reason ?? "excluded";
        excludeReasons.set(reason, (excludeReasons.get(reason) ?? 0) + 1);
        if (sampleExcluded.length < 15) sampleExcluded.push(`${rel} (${reason})`);
      } else {
        includedFiles++;
        try {
          includedBytes += fs.statSync(full).size;
        } catch {
          // ignore
        }
        const ext = path.extname(e.name).toLowerCase() || "(no-ext)";
        extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
      }
    }
  }
}

walk(vaultRoot);

console.log("=== READ-ONLY VAULT PRE-MIGRATION AUDIT ===");
console.log("Vault:", vaultRoot);
console.log("Total files scanned:", totalFiles);
console.log("Included for sync:", includedFiles, `(${(includedBytes / (1024 * 1024)).toFixed(2)} MB)`);
console.log("Excluded (safety/config):", excludedFiles);
console.log("\nTop included extensions:");
for (const [ext, count] of [...extCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  console.log(`  ${ext}: ${count}`);
}
console.log("\nExclusion breakdown:");
for (const [reason, count] of [...excludeReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
  console.log(`  ${reason}: ${count}`);
}
console.log("\nSample excluded files (names only, NO contents read):");
for (const s of sampleExcluded) {
  console.log(`  - ${s}`);
}
