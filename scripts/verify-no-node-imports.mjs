import fs from "node:fs";
import path from "node:path";

const bundlePath = path.resolve("main.js");
if (!fs.existsSync(bundlePath)) {
  console.error("main.js not found. Run npm run build first.");
  process.exit(1);
}

const code = fs.readFileSync(bundlePath, "utf8");
const forbidden = [
  /require\(["'](?:node:)?(?:fs|path|http|https|crypto|os|net|tls|child_process|stream|buffer|url|zlib|util)["']\)/g,
  /require\(["']electron["']\)/g,
  /from\s+["'](?:node:)?(?:fs|path|http|https|crypto|os|net|tls|child_process|stream|buffer|url|zlib|util|electron)["']/g,
];

const hits = [];
for (const re of forbidden) {
  const matches = code.match(re);
  if (matches) hits.push(...matches);
}

if (hits.length > 0) {
  console.error("FAIL: Mobile bundle contains forbidden Node.js/Electron imports:", [...new Set(hits)]);
  process.exit(1);
}

console.log("PASS: main.js contains zero Node.js or Electron imports (safe for Obsidian Mobile / Android).");
