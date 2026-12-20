import type { DriveClient, RemoteFileMeta, RemoteListResult } from "../types.ts";
import { normalizeVaultPath } from "../core/hash.ts";
import { SyncHttpError } from "../core/retry.ts";

export interface HttpRequest {
  url: string;
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: string | ArrayBuffer | Uint8Array;
}

export interface HttpResponse {
  status: number;
  headers?: Record<string, string>;
  text: () => string;
  json: <T = unknown>() => T;
  arrayBuffer: () => ArrayBuffer;
}

const RESUMABLE_THRESHOLD_BYTES = 2 * 1024 * 1024; // 2 MB
const RESUMABLE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB (multiple of 256 KB per Google Drive spec)

export type HttpSender = (req: HttpRequest) => Promise<HttpResponse>;

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";

interface DriveRawFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  md5Checksum?: string;
  trashed?: boolean;
  parents?: string[];
}

function escapeQueryValue(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export class GoogleDriveRestClient implements DriveClient {
  private readonly getAccessToken: () => Promise<string>;
  private readonly send: HttpSender;
  private readonly folderIdCache = new Map<string, string>();

  constructor(opts: { getAccessToken: () => Promise<string>; send: HttpSender }) {
    this.getAccessToken = opts.getAccessToken;
    this.send = opts.send;
  }

  private async request(req: HttpRequest): Promise<HttpResponse> {
    const token = await this.getAccessToken();
    const res = await this.send({
      ...req,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(req.headers ?? {}),
      },
    });
    if (res.status < 200 || res.status >= 300) {
      let detail = "";
      try {
        detail = res.text().slice(0, 300);
      } catch {
        detail = `HTTP ${res.status}`;
      }
      throw new SyncHttpError(res.status, `Drive API error ${res.status}: ${detail}`);
    }
    return res;
  }

  /**
   * Lists all non-folder files recursively under rootFolderId.
   * Fast path: fetches ALL drive.file-visible items in 1-2 flat HTTP requests (pageSize=1000)
   * and reconstructs relative paths in memory under rootFolderId (10x faster than subfolder BFS!).
   */
  async listAllFiles(rootFolderId: string): Promise<RemoteListResult> {
    if (!rootFolderId) {
      throw new SyncHttpError(400, "Drive rootFolderId is not configured.");
    }

    const allItems: DriveRawFile[] = [];
    let pageToken: string | undefined;
    let pages = 0;

    do {
      pages++;
      if (pages > 50) {
        return { files: [], complete: false };
      }
      const params = new URLSearchParams({
        q: "trashed = false",
        fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum,trashed,parents)",
        pageSize: "1000",
        supportsAllDrives: "false",
      });
      if (pageToken) params.set("pageToken", pageToken);

      const res = await this.request({
        url: `${DRIVE_API}/files?${params.toString()}`,
        method: "GET",
      });
      const body = res.json<{ nextPageToken?: string; files?: DriveRawFile[] }>();
      for (const f of body.files ?? []) {
        allItems.push(f);
      }
      pageToken = body.nextPageToken;
    } while (pageToken);

    // Group items by parent ID and walk strictly under rootFolderId in memory.
    const byParent = new Map<string, DriveRawFile[]>();
    for (const f of allItems) {
      for (const pid of f.parents ?? []) {
        const arr = byParent.get(pid) ?? [];
        arr.push(f);
        byParent.set(pid, arr);
      }
    }

    const result: RemoteFileMeta[] = [];
    const visitedFolders = new Set<string>([rootFolderId]);
    const queue: Array<{ folderId: string; prefix: string }> = [{ folderId: rootFolderId, prefix: "" }];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = byParent.get(current.folderId) ?? [];
      for (const f of children) {
        const relPath = normalizeVaultPath(current.prefix ? `${current.prefix}/${f.name}` : f.name);
        if (f.mimeType === FOLDER_MIME) {
          this.folderIdCache.set(`${rootFolderId}:${relPath}`, f.id);
          if (!visitedFolders.has(f.id)) {
            visitedFolders.add(f.id);
            queue.push({ folderId: f.id, prefix: relPath });
          }
        } else {
          result.push({
            id: f.id,
            path: relPath,
            name: f.name.normalize("NFC"),
            mimeType: f.mimeType,
            size: Number(f.size ?? 0),
            modifiedTimeMs: f.modifiedTime ? Date.parse(f.modifiedTime) : 0,
            md5Checksum: f.md5Checksum,
            trashed: Boolean(f.trashed),
            parentId: current.folderId,
          });
        }
      }
    }

    return { files: result, complete: true };
  }

  async downloadBytes(fileId: string): Promise<Uint8Array> {
    const res = await this.request({
      url: `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`,
      method: "GET",
    });
    return new Uint8Array(res.arrayBuffer());
  }

  async findOrCreateFolderByPath(rootFolderId: string, folderPath: string): Promise<string> {
    const norm = normalizeVaultPath(folderPath);
    if (!norm) return rootFolderId;

    const segments = norm.split("/").filter(Boolean);
    let parentId = rootFolderId;
    let built = "";

    for (const seg of segments) {
      built = built ? `${built}/${seg}` : seg;
      const cacheKey = `${rootFolderId}:${built}`;
      const cached = this.folderIdCache.get(cacheKey);
      if (cached) {
        parentId = cached;
        continue;
      }

      const q = `'${escapeQueryValue(parentId)}' in parents and name = '${escapeQueryValue(seg)}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
      const params = new URLSearchParams({
        q,
        fields: "files(id,name)",
        pageSize: "10",
      });
      const res = await this.request({
        url: `${DRIVE_API}/files?${params.toString()}`,
        method: "GET",
      });
      const found = res.json<{ files?: Array<{ id: string; name: string }> }>().files ?? [];

      if (found.length > 1) {
        throw new SyncHttpError(409, `Duplicate Drive folders found for "${built}" (${found.map((f) => f.id).join(", ")})`);
      }

      if (found[0]) {
        parentId = found[0].id;
      } else {
        const createRes = await this.request({
          url: `${DRIVE_API}/files?fields=id,name`,
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            name: seg,
            mimeType: FOLDER_MIME,
            parents: [parentId],
          }),
        });
        const created = createRes.json<{ id: string }>();
        parentId = created.id;
      }
      this.folderIdCache.set(cacheKey, parentId);
    }

    return parentId;
  }

  async createOrFindRootFolder(folderName: string): Promise<{ id: string; name: string; created: boolean }> {
    const q = `'root' in parents and name = '${escapeQueryValue(folderName)}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const params = new URLSearchParams({ q, fields: "files(id,name)", pageSize: "10" });
    const res = await this.request({
      url: `${DRIVE_API}/files?${params.toString()}`,
      method: "GET",
    });
    const found = res.json<{ files?: Array<{ id: string; name: string }> }>().files ?? [];
    if (found[0]) {
      return { id: found[0].id, name: found[0].name, created: false };
    }
    const createdRes = await this.request({
      url: `${DRIVE_API}/files?fields=id,name`,
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        name: folderName,
        mimeType: FOLDER_MIME,
      }),
    });
    const created = createdRes.json<{ id: string; name: string }>();
    return { id: created.id, name: created.name, created: true };
  }

  async verifyFolderAccess(folderId: string): Promise<{ id: string; name: string; mimeType: string; trashed: boolean }> {
    const res = await this.request({
      url: `${DRIVE_API}/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed`,
      method: "GET",
    });
    return res.json<{ id: string; name: string; mimeType: string; trashed: boolean }>();
  }

  async uploadNewFile(
    rootFolderId: string,
    relativePath: string,
    data: Uint8Array,
    mimeType: string
  ): Promise<RemoteFileMeta> {
    const norm = normalizeVaultPath(relativePath);
    const slash = norm.lastIndexOf("/");
    const dir = slash >= 0 ? norm.slice(0, slash) : "";
    const fileName = slash >= 0 ? norm.slice(slash + 1) : norm;

    const parentId = await this.findOrCreateFolderByPath(rootFolderId, dir);

    // Use Google Drive Resumable Upload for large files (> 2 MB) so transient drops resume from the last confirmed byte.
    if (data.byteLength > RESUMABLE_THRESHOLD_BYTES) {
      return this.uploadResumable({
        url: `${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id,name,mimeType,size,modifiedTime,md5Checksum,trashed,parents`,
        method: "POST",
        metadata: { name: fileName, parents: [parentId] },
        data,
        mimeType,
        pathHint: norm,
        parentId,
      });
    }

    const boundary = `obs_gdrive_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const encoder = new TextEncoder();

    const metadata = JSON.stringify({
      name: fileName,
      parents: [parentId],
    });

    const body = concatBytes([
      encoder.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
      encoder.encode(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
      data,
      encoder.encode(`\r\n--${boundary}--`),
    ]);

    const res = await this.request({
      url: `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,md5Checksum,trashed,parents`,
      method: "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body,
    });

    const raw = res.json<DriveRawFile>();
    return {
      id: raw.id,
      path: norm,
      name: raw.name.normalize("NFC"),
      mimeType: raw.mimeType,
      size: Number(raw.size ?? data.byteLength),
      modifiedTimeMs: raw.modifiedTime ? Date.parse(raw.modifiedTime) : Date.now(),
      md5Checksum: raw.md5Checksum,
      trashed: Boolean(raw.trashed),
      parentId,
    };
  }

  private getHeaderCI(headers: Record<string, string> | undefined, name: string): string | undefined {
    if (!headers) return undefined;
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return v;
    }
    return undefined;
  }

  private async uploadResumable(opts: {
    url: string;
    method: "POST" | "PATCH";
    metadata?: Record<string, unknown>;
    data: Uint8Array;
    mimeType: string;
    pathHint: string;
    parentId?: string;
  }): Promise<RemoteFileMeta> {
    const token = await this.getAccessToken();
    const total = opts.data.byteLength;
    const initRes = await this.send({
      url: opts.url,
      method: opts.method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": opts.mimeType,
        "X-Upload-Content-Length": String(total),
      },
      body: JSON.stringify(opts.metadata ?? {}),
    });

    if (initRes.status < 200 || initRes.status >= 300) {
      throw new SyncHttpError(initRes.status, `Resumable init failed (${initRes.status}): ${initRes.text().slice(0, 200)}`);
    }

    const sessionUrl = this.getHeaderCI(initRes.headers, "location");
    if (!sessionUrl) {
      throw new SyncHttpError(500, "Resumable upload session URL missing from Location header.");
    }

    let offset = 0;
    let attempts = 0;
    while (offset < total) {
      const end = Math.min(total, offset + RESUMABLE_CHUNK_BYTES);
      const chunk = opts.data.subarray(offset, end);
      const res = await this.send({
        url: sessionUrl,
        method: "PUT",
        headers: {
          "Content-Type": opts.mimeType,
          "Content-Range": `bytes ${offset}-${end - 1}/${total}`,
        },
        body: chunk,
      });

      if (res.status === 200 || res.status === 201) {
        const raw = res.json<DriveRawFile>();
        return {
          ...this.toRemoteMeta(raw, opts.pathHint),
          size: Number(raw.size ?? total),
          parentId: opts.parentId ?? raw.parents?.[0],
        };
      }

      if (res.status === 308) {
        const rangeHeader = this.getHeaderCI(res.headers, "range");
        const match = rangeHeader?.match(/bytes=0-(\d+)/i);
        offset = match?.[1] ? Number(match[1]) + 1 : end;
        attempts = 0;
        continue;
      }

      attempts++;
      if ((res.status === 429 || res.status >= 500) && attempts < 4) {
        await new Promise((r) => setTimeout(r, 500 * attempts));
        // Query Google Drive for last confirmed byte before retrying chunk.
        const statusRes = await this.send({
          url: sessionUrl,
          method: "PUT",
          headers: { "Content-Range": `bytes */${total}` },
        });
        if (statusRes.status === 200 || statusRes.status === 201) {
          const raw = statusRes.json<DriveRawFile>();
          return {
            ...this.toRemoteMeta(raw, opts.pathHint),
            size: Number(raw.size ?? total),
            parentId: opts.parentId ?? raw.parents?.[0],
          };
        }
        if (statusRes.status === 308) {
          const rangeHeader = this.getHeaderCI(statusRes.headers, "range");
          const match = rangeHeader?.match(/bytes=0-(\d+)/i);
          if (match?.[1]) offset = Number(match[1]) + 1;
        }
        continue;
      }

      throw new SyncHttpError(res.status, `Resumable chunk failed (${res.status}): ${res.text().slice(0, 200)}`);
    }

    throw new SyncHttpError(500, "Resumable upload ended without completion response.");
  }

  async updateFile(
    fileId: string,
    data: Uint8Array,
    mimeType: string,
    newName?: string
  ): Promise<RemoteFileMeta> {
    if (data.byteLength > RESUMABLE_THRESHOLD_BYTES) {
      return this.uploadResumable({
        url: `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=resumable&fields=id,name,mimeType,size,modifiedTime,md5Checksum,trashed,parents`,
        method: "PATCH",
        metadata: newName ? { name: newName } : {},
        data,
        mimeType,
        pathHint: newName ?? fileId,
      });
    }

    const boundary = `obs_gdrive_upd_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const encoder = new TextEncoder();

    if (newName) {
      const metadata = JSON.stringify({ name: newName });
      const body = concatBytes([
        encoder.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
        encoder.encode(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
        data,
        encoder.encode(`\r\n--${boundary}--`),
      ]);
      const res = await this.request({
        url: `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,md5Checksum,trashed,parents`,
        method: "PATCH",
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body,
      });
      const raw = res.json<DriveRawFile>();
      return this.toRemoteMeta(raw, newName);
    }

    const res = await this.request({
      url: `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,mimeType,size,modifiedTime,md5Checksum,trashed,parents`,
      method: "PATCH",
      headers: { "Content-Type": mimeType },
      body: data,
    });
    const raw = res.json<DriveRawFile>();
    return this.toRemoteMeta(raw, raw.name);
  }

  async moveOrRenameFile(
    fileId: string,
    rootFolderId: string,
    newRelativePath: string
  ): Promise<RemoteFileMeta> {
    const norm = normalizeVaultPath(newRelativePath);
    const slash = norm.lastIndexOf("/");
    const dir = slash >= 0 ? norm.slice(0, slash) : "";
    const fileName = slash >= 0 ? norm.slice(slash + 1) : norm;

    const currentRes = await this.request({
      url: `${DRIVE_API}/files/${encodeURIComponent(fileId)}?fields=id,parents`,
      method: "GET",
    });
    const current = currentRes.json<{ id: string; parents?: string[] }>();
    const newParentId = await this.findOrCreateFolderByPath(rootFolderId, dir);
    const removeParents = (current.parents ?? []).filter((p) => p !== newParentId).join(",");

    const params = new URLSearchParams({
      fields: "id,name,mimeType,size,modifiedTime,md5Checksum,trashed,parents",
    });
    if (removeParents) params.set("removeParents", removeParents);
    if (!(current.parents ?? []).includes(newParentId)) params.set("addParents", newParentId);

    const res = await this.request({
      url: `${DRIVE_API}/files/${encodeURIComponent(fileId)}?${params.toString()}`,
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ name: fileName }),
    });
    const raw = res.json<DriveRawFile>();
    return this.toRemoteMeta(raw, norm);
  }

  async trashFile(fileId: string): Promise<void> {
    await this.request({
      url: `${DRIVE_API}/files/${encodeURIComponent(fileId)}`,
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ trashed: true }),
    });
  }

  /**
   * Fast single-file lookup under rootFolderId by relative path (1-2 API calls instead of full tree scan).
   */
  async findFileByPath(rootFolderId: string, relativePath: string): Promise<RemoteFileMeta | null> {
    const norm = normalizeVaultPath(relativePath);
    const slash = norm.lastIndexOf("/");
    const dir = slash >= 0 ? norm.slice(0, slash) : "";
    const fileName = slash >= 0 ? norm.slice(slash + 1) : norm;

    let parentId = rootFolderId;
    if (dir) {
      const cacheKey = `${rootFolderId}:${dir}`;
      const cached = this.folderIdCache.get(cacheKey);
      if (!cached) {
        return null;
      }
      parentId = cached;
    }

    const q = `'${escapeQueryValue(parentId)}' in parents and name = '${escapeQueryValue(fileName)}' and mimeType != '${FOLDER_MIME}' and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: "files(id,name,mimeType,size,modifiedTime,md5Checksum,trashed,parents)",
      pageSize: "5",
    });
    const res = await this.request({
      url: `${DRIVE_API}/files?${params.toString()}`,
      method: "GET",
    });
    const files = res.json<{ files?: DriveRawFile[] }>().files ?? [];
    return files[0] ? this.toRemoteMeta(files[0], norm) : null;
  }

  private toRemoteMeta(raw: DriveRawFile, pathHint: string): RemoteFileMeta {
    return {
      id: raw.id,
      path: normalizeVaultPath(pathHint),
      name: raw.name.normalize("NFC"),
      mimeType: raw.mimeType,
      size: Number(raw.size ?? 0),
      modifiedTimeMs: raw.modifiedTime ? Date.parse(raw.modifiedTime) : Date.now(),
      md5Checksum: raw.md5Checksum,
      trashed: Boolean(raw.trashed),
      parentId: raw.parents?.[0],
    };
  }
}
