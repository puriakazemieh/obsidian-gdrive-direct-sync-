/**
 * Pure Web/JS SHA-256 hex digest with zero Node.js dependencies.
 * Uses Web Crypto API when available (Obsidian Desktop & Android WebView & Node 24).
 */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.subtle) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
    const bytes = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i] ?? 0;
      hex += b.toString(16).padStart(2, "0");
    }
    return hex;
  }
  throw new Error("Web Crypto subtle.digest is unavailable in this environment.");
}

export function normalizeVaultPath(rawPath: string): string {
  // Normalize slashes, trim leading ./ or /, collapse duplicate slashes, enforce Unicode NFC for Persian/UTF-8.
  const nfc = rawPath.normalize("NFC");
  return nfc
    .replace(/\\/g, "/")
    .replace(/^(\.\/|\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
}

export function guessMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown; charset=utf-8";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".canvas")) return "application/json; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".zip")) return "application/zip";
  return "application/octet-stream";
}

export function buildConflictPath(originalPath: string, deviceId: string, timestampMs: number): string {
  const normalized = normalizeVaultPath(originalPath);
  const slashIdx = normalized.lastIndexOf("/");
  const dir = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : "";
  const fileName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = fileName.lastIndexOf(".");
  const base = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const ext = dotIdx > 0 ? fileName.slice(dotIdx) : "";
  const iso = new Date(timestampMs).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const safeDevice = deviceId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "device";
  return `${dir}${base} (conflict ${safeDevice} ${iso})${ext}`;
}
