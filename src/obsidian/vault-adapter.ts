import { normalizePath, requestUrl, TFile, type App } from "obsidian";
import type { HttpRequest, HttpResponse, HttpSender } from "../drive/drive-client.ts";
import type { LocalFileMeta, LocalStore } from "../types.ts";
import { normalizeVaultPath } from "../core/hash.ts";

/**
 * Obsidian official Vault adapter (supports UTF-8 Persian paths and binary attachments).
 * Uses vault.trash() — never permanent deletion.
 */
export class ObsidianVaultStore implements LocalStore {
  private readonly app: App;

  constructor(app: App) {
    this.app = app;
  }

  async listFiles(): Promise<LocalFileMeta[]> {
    const byPath = new Map<string, LocalFileMeta>();

    // 1. All visible vault files via official cache (fast).
    for (const f of this.app.vault.getFiles()) {
      const p = normalizeVaultPath(f.path);
      byPath.set(p, {
        path: p,
        size: f.stat.size,
        mtimeMs: f.stat.mtime,
        isFolder: false,
      });
    }

    // 2. Also walk dot-folders skipped by vault.getFiles() (.obsidian and .ticktick/journal|reports).
    // Skip heavy excluded subtrees (.ticktick/cache, .ticktick/backups, plugin-backups) immediately.
    const hiddenRoots = [this.app.vault.configDir || ".obsidian", ".ticktick"];
    const skipPrefixes = new Set([
      ".ticktick/cache",
      ".ticktick/backups",
      ".obsidian/plugin-backups",
      ".obsidian/cache",
    ]);

    const walkHidden = async (dir: string): Promise<void> => {
      const normDir = normalizeVaultPath(dir);
      if (skipPrefixes.has(normDir.toLowerCase())) return;
      const exists = await this.app.vault.adapter.exists(normDir);
      if (!exists) return;

      let listing: { files: string[]; folders: string[] };
      try {
        listing = await this.app.vault.adapter.list(normDir);
      } catch {
        return;
      }

      for (const file of listing.files) {
        const p = normalizeVaultPath(file);
        if (byPath.has(p)) continue;
        try {
          const st = await this.app.vault.adapter.stat(p);
          if (st) {
            byPath.set(p, {
              path: p,
              size: st.size,
              mtimeMs: st.mtime,
              isFolder: false,
            });
          }
        } catch {
          // ignore unreadable entry
        }
      }

      for (const folder of listing.folders) {
        await walkHidden(folder);
      }
    };

    for (const root of hiddenRoots) {
      await walkHidden(root);
    }

    return [...byPath.values()];
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const target = normalizePath(path);
    const abstract = this.app.vault.getAbstractFileByPath(target);
    if (abstract instanceof TFile) {
      const buf = await this.app.vault.readBinary(abstract);
      return new Uint8Array(buf);
    }
    const buf = await this.app.vault.adapter.readBinary(target);
    return new Uint8Array(buf);
  }

  async writeBytes(path: string, data: Uint8Array, mtimeHintMs?: number): Promise<void> {
    const target = normalizePath(path);
    const isHidden = target.startsWith(".") || target.includes("/.");
    const slash = target.lastIndexOf("/");
    if (slash > 0) {
      const dir = target.slice(0, slash);
      await this.ensureFolder(dir);
    }
    const copy = new ArrayBuffer(data.byteLength);
    new Uint8Array(copy).set(data);
    if (isHidden) {
      await this.app.vault.adapter.writeBinary(target, copy, mtimeHintMs ? { mtime: mtimeHintMs } : undefined);
      return;
    }
    const existing = this.app.vault.getAbstractFileByPath(target);
    if (existing instanceof TFile) {
      await this.app.vault.modifyBinary(existing, copy, mtimeHintMs ? { mtime: mtimeHintMs } : undefined);
    } else {
      await this.app.vault.createBinary(target, copy, mtimeHintMs ? { mtime: mtimeHintMs } : undefined);
    }
  }

  async trash(path: string): Promise<void> {
    const target = normalizePath(path);
    const existing = this.app.vault.getAbstractFileByPath(target);
    if (existing instanceof TFile) {
      // system=false moves into Obsidian's recoverable .trash folder inside vault (cross-platform, Android-safe)
      await this.app.vault.trash(existing, false);
      return;
    }
    // Hidden dot-folder files aren't in vault cache: move into .trash/ instead of permanent unlink.
    if (await this.app.vault.adapter.exists(target)) {
      const trashTarget = normalizePath(`.trash/${target}`);
      const slash = trashTarget.lastIndexOf("/");
      if (slash > 0) await this.ensureFolder(trashTarget.slice(0, slash));
      const data = await this.app.vault.adapter.readBinary(target);
      await this.app.vault.adapter.writeBinary(trashTarget, data);
      await this.app.vault.adapter.remove(target);
    }
  }

  async exists(path: string): Promise<boolean> {
    const target = normalizePath(path);
    return this.app.vault.adapter.exists(target);
  }

  private async ensureFolder(dir: string): Promise<void> {
    const parts = normalizePath(dir).split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = await this.app.vault.adapter.exists(current);
      if (!existing) {
        await this.app.vault.createFolder(current);
      }
    }
  }
}

/**
 * Uses Obsidian's official requestUrl() API, which bypasses browser CORS on BOTH
 * Desktop and Android Mobile without importing Node.js http/https!
 */
export const obsidianHttpSender: HttpSender = async (req: HttpRequest): Promise<HttpResponse> => {
  let body: string | ArrayBuffer | undefined;
  if (req.body instanceof Uint8Array) {
    const copy = new ArrayBuffer(req.body.byteLength);
    new Uint8Array(copy).set(req.body);
    body = copy;
  } else {
    body = req.body;
  }

  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body,
    throw: false,
  });

  return {
    status: res.status,
    headers: res.headers,
    text: () => res.text,
    json: <T = unknown>() => res.json as T,
    arrayBuffer: () => res.arrayBuffer,
  };
};
