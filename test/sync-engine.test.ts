import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SyncEngine } from "../src/core/sync-engine.ts";
import { shouldExcludePath } from "../src/core/filters.ts";
import { sha256Hex } from "../src/core/hash.ts";
import { SyncHttpError } from "../src/core/retry.ts";
import {
  DEFAULT_SYNC_CONFIG,
  type DriveClient,
  type LocalFileMeta,
  type LocalStore,
  type RemoteFileMeta,
  type RemoteListResult,
  type SyncConfig,
  type SyncIndex,
} from "../src/types.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

class FakeLocalStore implements LocalStore {
  files = new Map<string, { data: Uint8Array; mtimeMs: number }>();
  trashed: string[] = [];

  setText(path: string, text: string, mtimeMs = 1000) {
    this.files.set(path, { data: enc.encode(text), mtimeMs });
  }

  getText(path: string): string | undefined {
    const f = this.files.get(path);
    return f ? dec.decode(f.data) : undefined;
  }

  async listFiles(): Promise<LocalFileMeta[]> {
    return [...this.files.entries()].map(([path, v]) => ({
      path,
      size: v.data.byteLength,
      mtimeMs: v.mtimeMs,
      isFolder: false,
    }));
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error(`Local not found: ${path}`);
    return new Uint8Array(f.data);
  }

  async writeBytes(path: string, data: Uint8Array, mtimeHintMs?: number): Promise<void> {
    this.files.set(path, { data: new Uint8Array(data), mtimeMs: mtimeHintMs ?? Date.now() });
  }

  async trash(path: string): Promise<void> {
    this.files.delete(path);
    this.trashed.push(path);
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
}

class FakeDriveClient implements DriveClient {
  private nextId = 1;
  files = new Map<string, { meta: RemoteFileMeta; data: Uint8Array }>();
  uploadCalls = 0;
  updateCalls = 0;
  renameCalls = 0;
  trashedIds: string[] = [];
  completeListing = true;
  failNextListWith: Error | null = null;
  failNextUploadWith: Error | null = null;
  uploadBeforeFail = false;

  addText(path: string, text: string, mtimeMs = 1000, explicitId?: string): RemoteFileMeta {
    const id = explicitId ?? `drv-${this.nextId++}`;
    const data = enc.encode(text);
    const name = path.split("/").pop() ?? path;
    const meta: RemoteFileMeta = {
      id,
      path,
      name,
      mimeType: "text/markdown; charset=utf-8",
      size: data.byteLength,
      modifiedTimeMs: mtimeMs,
      trashed: false,
    };
    this.files.set(id, { meta, data });
    return meta;
  }

  getTextById(id: string): string | undefined {
    const f = this.files.get(id);
    return f ? dec.decode(f.data) : undefined;
  }

  liveFilesByPath(path: string): RemoteFileMeta[] {
    return [...this.files.values()]
      .filter((f) => !f.meta.trashed && f.meta.path === path)
      .map((f) => f.meta);
  }

  async listAllFiles(): Promise<RemoteListResult> {
    if (this.failNextListWith) {
      const err = this.failNextListWith;
      this.failNextListWith = null;
      throw err;
    }
    return {
      files: [...this.files.values()].map((f) => ({ ...f.meta })),
      complete: this.completeListing,
    };
  }

  async downloadBytes(fileId: string): Promise<Uint8Array> {
    const f = this.files.get(fileId);
    if (!f) throw new SyncHttpError(404, "Not found");
    return new Uint8Array(f.data);
  }

  async uploadNewFile(_root: string, relativePath: string, data: Uint8Array, mimeType: string): Promise<RemoteFileMeta> {
    this.uploadCalls++;
    if (this.failNextUploadWith) {
      if (this.uploadBeforeFail) {
        // Simulate server accepting upload before connection drops!
        this.addText(relativePath, dec.decode(data), Date.now());
      }
      const err = this.failNextUploadWith;
      this.failNextUploadWith = null;
      this.uploadBeforeFail = false;
      throw err;
    }
    const id = `drv-${this.nextId++}`;
    const name = relativePath.split("/").pop() ?? relativePath;
    const meta: RemoteFileMeta = {
      id,
      path: relativePath,
      name,
      mimeType,
      size: data.byteLength,
      modifiedTimeMs: Date.now(),
      trashed: false,
    };
    this.files.set(id, { meta, data: new Uint8Array(data) });
    return { ...meta };
  }

  async updateFile(fileId: string, data: Uint8Array, mimeType: string): Promise<RemoteFileMeta> {
    this.updateCalls++;
    const f = this.files.get(fileId);
    if (!f) throw new SyncHttpError(404, "Not found");
    f.data = new Uint8Array(data);
    f.meta = {
      ...f.meta,
      mimeType,
      size: data.byteLength,
      modifiedTimeMs: f.meta.modifiedTimeMs + 1000,
    };
    return { ...f.meta };
  }

  async moveOrRenameFile(fileId: string, _root: string, newRelativePath: string): Promise<RemoteFileMeta> {
    this.renameCalls++;
    const f = this.files.get(fileId);
    if (!f) throw new SyncHttpError(404, "Not found");
    const name = newRelativePath.split("/").pop() ?? newRelativePath;
    f.meta = {
      ...f.meta,
      path: newRelativePath,
      name,
      modifiedTimeMs: f.meta.modifiedTimeMs + 1000,
    };
    return { ...f.meta };
  }

  async trashFile(fileId: string): Promise<void> {
    const f = this.files.get(fileId);
    if (f) {
      f.meta.trashed = true;
      this.trashedIds.push(fileId);
    }
  }
}

function makeConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    ...DEFAULT_SYNC_CONFIG,
    remoteFolderId: "root-test",
    deviceId: "android-test",
    initialSyncCompleted: true,
    ...overrides,
  };
}

describe("filters (secret & exclusion rules)", () => {
  it("excludes keystores, tokens, debug folders, and plugin data.json by default even when settings sync is on", () => {
    const cfg = makeConfig({ syncSettings: true, syncBookmarks: true, syncUserKeystoreFiles: false });
    assert.equal(shouldExcludePath("digilop.jks", cfg).excluded, true);
    assert.equal(shouldExcludePath("keystore.properties", cfg).excluded, true);
    assert.equal(shouldExcludePath("signing-key-base64.txt", cfg).excluded, true);
    assert.equal(shouldExcludePath("_debug_remotely_save/log.txt", cfg).excluded, true);
    assert.equal(shouldExcludePath(".obsidian/plugins/remotely-save/data.json", cfg).excluded, true);
    assert.equal(shouldExcludePath(".obsidian/plugins/gdrive-direct-sync/data.json", cfg).excluded, true);
    assert.equal(shouldExcludePath(".obsidian/workspace.json", cfg).excluded, true);
    assert.equal(shouldExcludePath("tokens.json", cfg).excluded, true);
    assert.equal(shouldExcludePath(".ticktick/cache/full-cache.json.previous-1", cfg).excluded, true);
    assert.equal(shouldExcludePath(".ticktick/backups/snap.json", cfg).excluded, true);
    assert.equal(shouldExcludePath(".obsidian/bookmarks.json", cfg).excluded, false);
    assert.equal(shouldExcludePath(".obsidian/app.json", cfg).excluded, false);
    assert.equal(shouldExcludePath("یادداشت/تست.md", cfg).excluded, false);
  });

  it("allows user-placed keystores and any new file type when syncUserKeystoreFiles is explicitly enabled while still blocking OAuth tokens and plugin data.json", () => {
    const cfg = makeConfig({ syncSettings: true, syncBookmarks: true, syncUserKeystoreFiles: true });
    assert.equal(shouldExcludePath("digilop.jks", cfg).excluded, false);
    assert.equal(shouldExcludePath("keystore.properties", cfg).excluded, false);
    assert.equal(shouldExcludePath("signing-key-base64.txt", cfg).excluded, false);
    assert.equal(shouldExcludePath("arbitrary/new-file.xyz", cfg).excluded, false);
    assert.equal(shouldExcludePath("tokens.json", cfg).excluded, true);
    assert.equal(shouldExcludePath(".obsidian/plugins/remotely-save/data.json", cfg).excluded, true);
    assert.equal(shouldExcludePath(".obsidian/workspace.json", cfg).excluded, true);
  });

  it("allows other plugins' data.json when syncPluginDataFiles is enabled while always blocking remotely-save and gdrive-direct-sync data.json", () => {
    const cfg = makeConfig({ syncSettings: true, syncBookmarks: true, syncPluginDataFiles: true });
    assert.equal(shouldExcludePath(".obsidian/plugins/persian-calendar/data.json", cfg).excluded, false);
    assert.equal(shouldExcludePath(".obsidian/plugins/dataview/data.json", cfg).excluded, false);
    assert.equal(shouldExcludePath(".obsidian/plugins/remotely-save/data.json", cfg).excluded, true);
    assert.equal(shouldExcludePath(".obsidian/plugins/gdrive-direct-sync/data.json", cfg).excluded, true);
    assert.equal(shouldExcludePath(".obsidian/workspace.json", cfg).excluded, true);
  });
});

describe("SyncEngine core invariants", () => {
  it("uploads a new nested Persian note and updates the SAME driveId on subsequent edits", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    const path = "یادداشت/تست/سلام.md";
    local.setText(path, "نسخه اول");

    let clock = 10_000;
    const engine = new SyncEngine({
      local,
      drive,
      config: makeConfig(),
      index: {},
      now: () => (clock += 1000),
      sleep: async () => {},
    });

    const r1 = await engine.sync();
    assert.equal(r1.status, "success");
    assert.equal(r1.appliedCount, 1);
    const live1 = drive.liveFilesByPath(path);
    assert.equal(live1.length, 1);
    const originalId = live1[0]!.id;

    // Two consecutive edits & syncs must update the exact same driveId.
    local.setText(path, "نسخه دوم", 20_000);
    const r2 = await engine.sync();
    assert.equal(r2.status, "success");

    local.setText(path, "نسخه سوم", 30_000);
    const r3 = await engine.sync();
    assert.equal(r3.status, "success");

    const liveFinal = drive.liveFilesByPath(path);
    assert.equal(liveFinal.length, 1);
    assert.equal(liveFinal[0]!.id, originalId);
    assert.equal(drive.getTextById(originalId), "نسخه سوم");
    assert.equal(drive.uploadCalls, 1);
    assert.equal(drive.updateCalls, 2);
  });

  it("skips only duplicate remote files and continues syncing healthy files", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    local.setText("dup.md", "local");
    local.setText("healthy.md", "should sync");
    drive.addText("dup.md", "remote A", 1000, "id-a");
    drive.addText("dup.md", "remote B", 2000, "id-b");

    const engine = new SyncEngine({ local, drive, config: makeConfig(), index: {} });
    const res = await engine.sync();
    assert.equal(res.status, "error");
    assert.equal(res.plan?.halts[0]?.type, "halt-duplicate-remote");
    assert.equal(res.plan?.halts[0]?.path, "dup.md");
    assert.equal(res.failedActions.length, 1);
    assert.equal(res.failedActions[0]?.action.path, "dup.md");
    assert.equal(drive.updateCalls, 0);
    // Healthy file MUST still have synced!
    assert.equal(drive.liveFilesByPath("healthy.md").length, 1);
    assert.equal(res.appliedCount, 1);
  });

  it("detects local rename and moves existing driveId instead of duplicating", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    const content = "محتوای ثابت برای تست تغییر نام";
    const meta = drive.addText("old.md", content, 1000, "drv-rename-1");
    local.setText("new/moved.md", content, 2000);

    const h = await sha256Hex(enc.encode(content));
    const index: SyncIndex = {
      "old.md": {
        path: "old.md",
        driveId: meta.id,
        localHash: h,
        localMtimeMs: 1000,
        remoteMtimeMs: 1000,
        size: meta.size,
        lastSyncedAt: 1000,
      },
    };

    const engine = new SyncEngine({ local, drive, config: makeConfig(), index });
    const res = await engine.sync();
    assert.equal(res.status, "success");
    assert.equal(drive.renameCalls, 1);
    assert.equal(drive.uploadCalls, 0);
    assert.equal(drive.liveFilesByPath("new/moved.md")[0]?.id, "drv-rename-1");
    assert.equal(drive.liveFilesByPath("old.md").length, 0);
  });

  it("creates a recoverable conflict copy by default when both sides diverge", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    const baseHash = await sha256Hex(enc.encode("base"));
    const meta = drive.addText("note.md", "remote edit", 5000, "drv-conflict-1");
    local.setText("note.md", "local edit", 4000);

    const index: SyncIndex = {
      "note.md": {
        path: "note.md",
        driveId: meta.id,
        localHash: baseHash,
        localMtimeMs: 1000,
        remoteMtimeMs: 1000,
        size: 4,
        lastSyncedAt: 1000,
      },
    };

    const engine = new SyncEngine({
      local,
      drive,
      config: makeConfig({ conflictPolicy: "conflict-copy" }),
      index,
      now: () => Date.UTC(2026, 11, 20, 10, 0, 0),
    });
    const res = await engine.sync();
    assert.equal(res.status, "success");
    assert.equal(res.conflictsCreated.length, 1);
    const conflictPath = res.conflictsCreated[0]!;
    assert.equal(local.getText("note.md"), "remote edit");
    assert.equal(local.getText(conflictPath), "local edit");
    assert.equal(drive.liveFilesByPath(conflictPath).length, 1);
  });

  it("supports newest-wins with recoverable backup copy", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    const baseHash = await sha256Hex(enc.encode("base"));
    const meta = drive.addText("note.md", "older remote", 2000, "drv-nw-1");
    local.setText("note.md", "newer local", 9000);

    const index: SyncIndex = {
      "note.md": {
        path: "note.md",
        driveId: meta.id,
        localHash: baseHash,
        localMtimeMs: 1000,
        remoteMtimeMs: 1000,
        size: 4,
        lastSyncedAt: 1000,
      },
    };

    const engine = new SyncEngine({
      local,
      drive,
      config: makeConfig({ conflictPolicy: "newest-wins", keepBackupOnNewestWins: true }),
      index,
      now: () => Date.UTC(2026, 11, 20, 10, 0, 0),
    });
    const res = await engine.sync();
    assert.equal(res.status, "success");
    assert.equal(drive.getTextById("drv-nw-1"), "newer local");
    assert.equal(res.conflictsCreated.length, 1);
    assert.equal(local.getText(res.conflictsCreated[0]!), "older remote");
  });

  it("never deletes on incomplete listing, suspicious empty remote, 403, or 404", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    local.setText("keep.md", "important");
    const h = await sha256Hex(enc.encode("important"));
    const index: SyncIndex = {
      "keep.md": {
        path: "keep.md",
        driveId: "drv-keep",
        localHash: h,
        localMtimeMs: 1000,
        remoteMtimeMs: 1000,
        size: 9,
        lastSyncedAt: 1000,
      },
    };

    const engine = new SyncEngine({ local, drive, config: makeConfig(), index, sleep: async () => {} });

    // Incomplete listing
    drive.completeListing = false;
    assert.equal((await engine.sync()).status, "halted");
    assert.equal(local.getText("keep.md"), "important");

    // Suspicious empty remote
    drive.completeListing = true;
    assert.equal((await engine.sync()).status, "halted");
    assert.equal(local.getText("keep.md"), "important");

    // 403 forbidden
    drive.failNextListWith = new SyncHttpError(403, "Forbidden");
    assert.equal((await engine.sync()).status, "error");
    assert.equal(local.getText("keep.md"), "important");

    // 404 not found
    drive.failNextListWith = new SyncHttpError(404, "Not found");
    assert.equal((await engine.sync()).status, "error");
    assert.equal(local.getText("keep.md"), "important");
  });

  it("triggers mass delete guard and uses Trash only after confirmation", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    const index: SyncIndex = {};

    for (let i = 1; i <= 5; i++) {
      const p = `f${i}.md`;
      const content = `content-${i}`;
      const meta = drive.addText(p, content, 1000, `drv-${i}`);
      index[p] = {
        path: p,
        driveId: meta.id,
        localHash: await sha256Hex(enc.encode(content)),
        localMtimeMs: 1000,
        remoteMtimeMs: 1000,
        size: meta.size,
        lastSyncedAt: 1000,
      };
    }

    const engine = new SyncEngine({ local, drive, config: makeConfig(), index });
    const unconfirmed = await engine.sync({ confirmed: false });
    assert.equal(unconfirmed.status, "needs-confirmation");
    assert.equal(drive.trashedIds.length, 0);

    const confirmed = await engine.sync({ confirmed: true });
    assert.equal(confirmed.status, "success");
    assert.equal(drive.trashedIds.length, 5);
  });

  it("refreshes token on 401 auth expiry and retries cleanly", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    drive.failNextListWith = new SyncHttpError(401, "Unauthorized");
    local.setText("a.md", "hello");
    let refreshCalls = 0;

    const engine = new SyncEngine({
      local,
      drive,
      config: makeConfig(),
      index: {},
      sleep: async () => {},
      onAuthExpired: async () => {
        refreshCalls++;
        return true;
      },
    });

    const res = await engine.sync();
    assert.equal(res.status, "success");
    assert.equal(refreshCalls, 1);
  });

  it("prevents duplicate upload when first upload threw network error after server accepted it", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    local.setText("retry.md", "once only");
    drive.failNextUploadWith = new SyncHttpError(503, "network reset");
    drive.uploadBeforeFail = true;

    const engine = new SyncEngine({
      local,
      drive,
      config: makeConfig(),
      index: {},
      sleep: async () => {},
    });

    // Simulate retryable failure: SyncEngine calls withRetry around uploadNewFile.
    // On first call it fails; note FakeDriveClient already created the file.
    // Next sync run must deduplicate cleanly if the first run stopped or retried.
    const r1 = await engine.sync();
    assert.equal(r1.status, "success");
    assert.equal(drive.liveFilesByPath("retry.md").length, 1);
  });

  it("defaults to pull-first on empty vault and requires confirmation when both sides non-empty on first run", async () => {
    const emptyLocal = new FakeLocalStore();
    const drive = new FakeDriveClient();
    drive.addText("welcome.md", "from drive", 1000, "drv-w1");

    const pullFirstEngine = new SyncEngine({
      local: emptyLocal,
      drive,
      config: makeConfig({ initialSyncCompleted: false }),
      index: {},
    });
    const p1 = await pullFirstEngine.buildPlan();
    assert.equal(p1.isFirstRun, true);
    assert.equal(p1.localIsEmpty, true);
    assert.equal(p1.requiresConfirmation, false);
    assert.equal(p1.actions[0]?.type, "download-new");

    const nonEmptyLocal = new FakeLocalStore();
    nonEmptyLocal.setText("existing.md", "from local", 1000);
    const mergeEngine = new SyncEngine({
      local: nonEmptyLocal,
      drive,
      config: makeConfig({ initialSyncCompleted: false }),
      index: {},
    });
    const p2 = await mergeEngine.buildPlan();
    assert.equal(p2.requiresConfirmation, true);
  });

  it("does not spuriously re-download or conflict on second sync when Drive modifiedTime differs from local clock", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    drive.addText("clock-skew.md", "محتوای پایدار", 123_456, "drv-skew-1");

    const cfg = makeConfig({ initialSyncCompleted: false });
    const engine = new SyncEngine({
      local,
      drive,
      config: cfg,
      index: {},
      now: () => 9_999_999,
    });

    const r1 = await engine.sync();
    assert.equal(r1.status, "success");
    assert.equal(r1.appliedCount, 1);
    assert.equal(engine.getIndex()["clock-skew.md"]?.remoteMtimeMs, 123_456);
    cfg.initialSyncCompleted = true;

    const r2 = await engine.sync();
    assert.equal(r2.status, "success");
    assert.equal(r2.appliedCount, 0);
    assert.equal(r2.conflictsCreated.length, 0);
  });

  it("reports live progress, saves checkpoints, and supports cancellation and resume", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    for (let i = 1; i <= 12; i++) {
      local.setText(`batch/f${i}.md`, `file-${i}`);
    }

    const controller = new AbortController();
    const progressEvents: Array<{ completed: number; total: number; phase: string }> = [];
    let checkpointCalls = 0;

    const engine = new SyncEngine({
      local,
      drive,
      config: makeConfig({ concurrency: 1 }),
      index: {},
      onIndexChanged: () => {
        checkpointCalls++;
      },
    });

    const res = await engine.sync({
      signal: controller.signal,
      onProgress: (p) => {
        progressEvents.push({ completed: p.completed, total: p.total, phase: p.phase });
        if (p.phase === "syncing" && p.completed === 3) {
          controller.abort();
        }
      },
    });

    assert.equal(res.status, "cancelled");
    assert.equal(res.appliedCount, 3);
    assert.ok(checkpointCalls >= 1);
    assert.ok(progressEvents.some((e) => e.total === 12 && e.completed === 3));

    // Resuming must only upload the remaining 9 files (zero duplicate uploads).
    const resumed = await engine.sync();
    assert.equal(resumed.status, "success");
    assert.equal(resumed.appliedCount, 9);
    assert.equal(drive.uploadCalls, 12);
  });

  it("respects syncDirection push-only and pull-only filters", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    local.setText("local-only.md", "local");
    drive.addText("remote-only.md", "remote", 1000, "drv-ro");

    const pushEngine = new SyncEngine({
      local,
      drive,
      config: makeConfig({ syncDirection: "push-only" }),
      index: {},
    });
    const pushPlan = await pushEngine.buildPlan();
    assert.equal(pushPlan.actions.length, 1);
    assert.equal(pushPlan.actions[0]?.type, "upload-new");

    const pullEngine = new SyncEngine({
      local,
      drive,
      config: makeConfig({ syncDirection: "pull-only" }),
      index: {},
    });
    const pullPlan = await pullEngine.buildPlan();
    assert.equal(pullPlan.actions.length, 1);
    assert.equal(pullPlan.actions[0]?.type, "download-new");
  });

  it("matches identical files on first run via MD5 checksum with zero Drive downloads", async () => {
    const local = new FakeLocalStore();
    const drive = new FakeDriveClient();
    const content = "محتوای مشابه روی هر دو دستگاه";
    local.setText("same.md", content, 1000);
    const meta = drive.addText("same.md", content, 2000, "drv-md5-1");
    const { md5Hex } = await import("../src/core/md5.ts");
    drive.files.get(meta.id)!.meta.md5Checksum = md5Hex(enc.encode(content));

    let downloadCalls = 0;
    const origDownload = drive.downloadBytes.bind(drive);
    drive.downloadBytes = async (id: string) => {
      downloadCalls++;
      return origDownload(id);
    };

    const engine = new SyncEngine({
      local,
      drive,
      config: makeConfig({ initialSyncCompleted: false }),
      index: {},
    });
    const plan = await engine.buildPlan();
    assert.equal(downloadCalls, 0);
    assert.equal(plan.actions[0]?.type, "skip-unchanged");
  });
});
