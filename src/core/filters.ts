import type { SyncConfig } from "../types.ts";
import { normalizeVaultPath } from "./hash.ts";

/**
 * Paths and patterns that must NEVER be synced to Google Drive under any configuration
 * (secrets, keystores, OAuth tokens, private backups, debug artifacts, ephemeral workspace state).
 */
const ALWAYS_EXCLUDED_SEGMENTS = new Set([
  ".git",
  ".trash",
  ".DS_Store",
  "Thumbs.db",
  "node_modules",
]);

const ALWAYS_EXCLUDED_PREFIXES = [
  "_debug_",
  ".obsidian/plugin-backups/",
  ".obsidian/plugins/gdrive-direct-sync/tokens",
  ".obsidian/plugins/gdrive-direct-sync/data.json",
  ".obsidian/plugins/remotely-save/data.json",
  ".obsidian/workspace.json",
  ".obsidian/workspace-mobile.json",
  ".obsidian/cache",
];

const USER_KEYSTORE_EXTENSIONS = [
  ".jks",
  ".keystore",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
];

const USER_KEYSTORE_FILENAMES = new Set([
  "keystore.properties",
  "signing-key-base64.txt",
]);

const ALWAYS_EXCLUDED_TOKEN_FILENAMES = new Set([
  "tokens.json",
  "credentials.json",
  "client_secret.json",
  ".env",
]);

const SECRET_FILE_RE = /(^|\/)(tokens?|credentials?|client_secret|oauth)(\.[^/]+)?\.json$/i;

export function shouldExcludePath(rawPath: string, config: SyncConfig): { excluded: boolean; reason?: string } {
  const path = normalizeVaultPath(rawPath);
  if (!path) return { excluded: true, reason: "empty-path" };

  const segments = path.split("/");
  const fileName = segments[segments.length - 1] ?? "";
  const lower = path.toLowerCase();
  const lowerName = fileName.toLowerCase();

  for (const seg of segments) {
    if (ALWAYS_EXCLUDED_SEGMENTS.has(seg)) {
      return { excluded: true, reason: `excluded-segment:${seg}` };
    }
  }

  for (const prefix of ALWAYS_EXCLUDED_PREFIXES) {
    if (lower.startsWith(prefix.toLowerCase())) {
      return { excluded: true, reason: `excluded-prefix:${prefix}` };
    }
  }

  // OAuth tokens & API credentials are ALWAYS excluded, even when user opts into keystore sync.
  if (ALWAYS_EXCLUDED_TOKEN_FILENAMES.has(lowerName) || lowerName.endsWith(".env") || SECRET_FILE_RE.test(lower)) {
    return { excluded: true, reason: `excluded-oauth-secret:${fileName}` };
  }

  // User-placed signing/keystore files are excluded by default, unless explicitly opted in.
  if (!config.syncUserKeystoreFiles) {
    if (USER_KEYSTORE_FILENAMES.has(lowerName)) {
      return { excluded: true, reason: `excluded-sensitive-file:${fileName}` };
    }
    for (const ext of USER_KEYSTORE_EXTENSIONS) {
      if (lowerName.endsWith(ext)) {
        return { excluded: true, reason: `excluded-secret-ext:${ext}` };
      }
    }
  }

  // Handle .obsidian directory rules
  if (lower.startsWith(".obsidian/")) {
    if (lower === ".obsidian/bookmarks.json") {
      return config.syncBookmarks
        ? { excluded: false }
        : { excluded: true, reason: "bookmarks-sync-disabled" };
    }
    if (!config.syncSettings) {
      return { excluded: true, reason: "settings-sync-disabled" };
    }
    // Even when settings sync is enabled, exclude other plugins' data.json unless explicitly opted in.
    // (remotely-save and gdrive-direct-sync data.json are ALWAYS excluded earlier via ALWAYS_EXCLUDED_PREFIXES.)
    if (/^\.obsidian\/plugins\/[^/]+\/data\.json$/i.test(lower) && !config.syncPluginDataFiles) {
      return { excluded: true, reason: "plugin-data-may-contain-credentials" };
    }
  }

  // User-defined extra excludes (prefix or exact match)
  for (const rawRule of config.extraExcludes) {
    const rule = normalizeVaultPath(rawRule);
    if (!rule) continue;
    if (path === rule || path.startsWith(`${rule}/`) || lower === rule.toLowerCase() || lower.startsWith(`${rule.toLowerCase()}/`)) {
      return { excluded: true, reason: `user-exclude:${rule}` };
    }
  }

  return { excluded: false };
}
