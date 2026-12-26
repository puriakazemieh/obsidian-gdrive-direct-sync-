import type {
  DriveClient,
  LocalFileMeta,
  LocalStore,
  RemoteFileMeta,
  SyncAction,
  SyncConfig,
  SyncIndex,
  SyncIndexEntry,
  SyncPlan,
  SyncProgress,
  SyncRunResult,
} from "../types.ts";
import { shouldExcludePath } from "./filters.ts";
import { buildConflictPath, guessMimeType, normalizeVaultPath, sha256Hex } from "./hash.ts";
import { md5Hex } from "./md5.ts";
import { classifyError, withRetry } from "./retry.ts";

export interface SyncEngineOptions {
  local: LocalStore;
  drive: DriveClient;
  config: SyncConfig;
  index: SyncIndex;
  onIndexChanged?: (index: SyncIndex) => Promise<void> | void;
  onAuthExpired?: () => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxRetryAttempts?: number;
}

export class SyncEngine {
  private running = false;
  private readonly local: LocalStore;
  private readonly drive: DriveClient;
  private readonly config: SyncConfig;
  private index: SyncIndex;
  private readonly onIndexChanged?: (index: SyncIndex) => Promise<void> | void;
  private readonly onAuthExpired?: () => Promise<boolean>;
  private readonly now: () => number;
  private readonly sleep?: (ms: number) => Promise<void>;
  private readonly maxRetryAttempts: number;

  constructor(opts: SyncEngineOptions) {
    this.local = opts.local;
    this.drive = opts.drive;
    this.config = opts.config;
    this.index = { ...opts.index };
    this.onIndexChanged = opts.onIndexChanged;
    this.onAuthExpired = opts.onAuthExpired;
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep;
    this.maxRetryAttempts = opts.maxRetryAttempts ?? 3;
  }

  getIndex(): SyncIndex {
    return { ...this.index };
  }

  setIndex(nextIndex: SyncIndex): void {
    this.index = { ...nextIndex };
    this.lastRemoteFilesSnapshot = [];
  }

  isRunning(): boolean {
    return this.running;
  }

  private async retry<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, {
      maxAttempts: this.maxRetryAttempts,
      sleep: this.sleep,
      onAuthExpired: this.onAuthExpired,
    });
  }

  private lastRemoteFilesSnapshot: RemoteFileMeta[] = [];

  /**
   * Build a read-only sync plan without modifying local or Drive files.
   * Uses local MD5 vs Drive md5Checksum + size fast-path so first-run preview never downloads 200 MB.
   */
  async buildPlan(onProgress?: (progress: SyncProgress) => void): Promise<SyncPlan> {
    onProgress?.({ completed: 0, total: 0, failed: 0, currentPath: "Local files", phase: "scanning" });
    const localAll = await this.local.listFiles();
    const localFiles = localAll
      .filter((f) => !f.isFolder)
      .map((f) => ({ ...f, path: normalizeVaultPath(f.path) }))
      .filter((f) => !shouldExcludePath(f.path, this.config).excluded);

    onProgress?.({ completed: 0, total: 0, failed: 0, currentPath: "Google Drive", phase: "scanning" });
    const remoteList = await this.retry(() => this.drive.listAllFiles(this.config.remoteFolderId));
    if (!remoteList.complete) {
      this.lastRemoteFilesSnapshot = [];
      return this.makeHaltedPlan(
        localFiles.length === 0,
        remoteList.files.length === 0,
        [
          {
            type: "halt-ambiguous-id",
            path: "/",
            reason: "incomplete-remote-listing: Google Drive listing did not finish all pages; refusing to sync or delete.",
          },
        ]
      );
    }
    this.lastRemoteFilesSnapshot = remoteList.files;

    const remoteFiles = remoteList.files
      .filter((f) => !f.trashed)
      .map((f) => ({ ...f, path: normalizeVaultPath(f.path) }))
      .filter((f) => !shouldExcludePath(f.path, this.config).excluded);

    const indexedEntries = Object.values(this.index);
    const localIsEmpty = localFiles.length === 0;
    const remoteIsEmpty = remoteFiles.length === 0;
    const isFirstRun = !this.config.initialSyncCompleted;

    // Suspicious empty remote listing guard: never wipe local vault if remote suddenly looks empty.
    if (remoteIsEmpty && indexedEntries.length > 0 && !isFirstRun) {
      return this.makeHaltedPlan(localIsEmpty, remoteIsEmpty, [
        {
          type: "halt-ambiguous-id",
          path: "/",
          reason: `suspicious-empty-remote: Remote returned 0 files but index tracks ${indexedEntries.length} file(s). Refusing to treat as mass deletion.`,
        },
      ]);
    }

    const halts: SyncAction[] = [];
    const actions: SyncAction[] = [];
    const confirmationReasons: string[] = [];

    // Detect duplicate remote paths & duplicate driveIds (per-file isolation: skip ONLY the conflicting file(s) so the rest of the vault keeps syncing!)
    const remoteByPath = new Map<string, RemoteFileMeta[]>();
    const remoteById = new Map<string, RemoteFileMeta[]>();

    for (const rf of remoteFiles) {
      const byP = remoteByPath.get(rf.path) ?? [];
      byP.push(rf);
      remoteByPath.set(rf.path, byP);

      const byI = remoteById.get(rf.id) ?? [];
      byI.push(rf);
      remoteById.set(rf.id, byI);
    }

    const blockedPaths = new Set<string>();

    for (const [path, dupes] of remoteByPath.entries()) {
      if (dupes.length > 1) {
        blockedPaths.add(path);
        halts.push({
          type: "halt-duplicate-remote",
          path,
          reason: `Duplicate remote files (${dupes.length}) found at "${path}" with IDs: ${dupes.map((d) => d.id).join(", ")}`,
        });
      }
    }

    for (const [id, dupes] of remoteById.entries()) {
      if (dupes.length > 1) {
        for (const d of dupes) blockedPaths.add(d.path);
        halts.push({
          type: "halt-ambiguous-id",
          path: dupes[0]?.path ?? id,
          driveId: id,
          reason: `Ambiguous Drive ID ${id} mapped to multiple paths: ${dupes.map((d) => d.path).join(", ")}`,
        });
      }
    }

    const localByPath = new Map<string, LocalFileMeta>();
    for (const lf of localFiles) {
      localByPath.set(lf.path, lf);
    }

    const remoteSingleByPath = new Map<string, RemoteFileMeta>();
    for (const [p, arr] of remoteByPath.entries()) {
      if (arr[0]) remoteSingleByPath.set(p, arr[0]);
    }

    // Track local hash cache for change detection & rename detection
    const localHashCache = new Map<string, string>();
    const getLocalHash = async (p: string): Promise<string> => {
      const cached = localHashCache.get(p);
      if (cached) return cached;
      const bytes = await this.local.readBytes(p);
      const h = await sha256Hex(bytes);
      localHashCache.set(p, h);
      return h;
    };

    // Detect local renames (exact content match from deleted indexed path -> new local path)
    const deletedLocalIndexed: SyncIndexEntry[] = [];
    const newLocalPaths: LocalFileMeta[] = [];

    for (const [idxPath, entry] of Object.entries(this.index)) {
      if (!localByPath.has(idxPath) && remoteSingleByPath.has(idxPath)) {
        deletedLocalIndexed.push(entry);
      }
    }

    for (const lf of localFiles) {
      if (!this.index[lf.path] && !remoteSingleByPath.has(lf.path)) {
        newLocalPaths.push(lf);
      }
    }

    const renamedOldPaths = new Set<string>();
    const renamedNewPaths = new Set<string>();

    for (const newFile of newLocalPaths) {
      const newHash = await getLocalHash(newFile.path);
      const match = deletedLocalIndexed.find(
        (oldEntry) => !renamedOldPaths.has(oldEntry.path) && oldEntry.localHash === newHash
      );
      if (match) {
        const rf = remoteSingleByPath.get(match.path);
        const remoteUnchanged = rf
          ? this.isRemoteUnchanged(rf, match)
          : false;
        if (rf && remoteUnchanged) {
          renamedOldPaths.add(match.path);
          renamedNewPaths.add(newFile.path);
          actions.push({
            type: "rename-remote",
            path: newFile.path,
            previousPath: match.path,
            driveId: rf.id,
            localSize: newFile.size,
            remoteSize: rf.size,
            reason: `Local rename detected (${match.path} -> ${newFile.path}) matching SHA-256`,
          });
        }
      }
    }

    // Union of all paths to evaluate
    const allPaths = [...new Set<string>([
      ...localByPath.keys(),
      ...remoteSingleByPath.keys(),
      ...Object.keys(this.index),
    ])].sort((a, b) => a.localeCompare(b));

    let comparedCount = 0;
    const totalToCompare = allPaths.length;

    for (const path of allPaths) {
      comparedCount++;
      if (comparedCount % 25 === 0 || comparedCount === totalToCompare) {
        onProgress?.({
          completed: comparedCount,
          total: totalToCompare,
          failed: 0,
          currentPath: path,
          phase: "scanning",
        });
      }
      if (renamedOldPaths.has(path) || renamedNewPaths.has(path) || blockedPaths.has(path)) continue;

      const lf = localByPath.get(path);
      const rf = remoteSingleByPath.get(path);
      const entry = this.index[path];

      // Case 1: Only local exists
      if (lf && !rf) {
        if (entry) {
          // Was previously synced, now missing on remote -> remote deleted it, unless local changed too.
          const localHash = await getLocalHash(path);
          if (localHash === entry.localHash) {
            actions.push({
              type: "trash-local",
              path,
              driveId: entry.driveId,
              localSize: lf.size,
              reason: "Deleted on Drive since last sync; local file unchanged.",
            });
          } else {
            // Local edited after remote deleted -> re-upload to avoid silent data loss!
            actions.push({
              type: "upload-new",
              path,
              localSize: lf.size,
              reason: "Remote file was deleted, but local file has unsynced edits; re-uploading to prevent data loss.",
            });
          }
        } else {
          actions.push({
            type: "upload-new",
            path,
            localSize: lf.size,
            reason: "New local file.",
          });
        }
        continue;
      }

      // Case 2: Only remote exists
      if (!lf && rf) {
        if (entry) {
          const remoteUnchanged = this.isRemoteUnchanged(rf, entry);
          if (remoteUnchanged) {
            actions.push({
              type: "trash-remote",
              path,
              driveId: rf.id,
              remoteSize: rf.size,
              reason: "Deleted locally since last sync; remote file unchanged.",
            });
          } else {
            // Remote edited after local delete -> re-download to prevent silent loss!
          actions.push({
            type: "download-new",
            path,
            driveId: rf.id,
            remoteSize: rf.size,
            remoteModifiedTimeMs: rf.modifiedTimeMs,
            remoteMd5Checksum: rf.md5Checksum,
            reason: "Local file was deleted, but Drive file was updated; restoring locally to prevent data loss.",
          });
        }
      } else {
        actions.push({
          type: "download-new",
          path,
          driveId: rf.id,
          remoteSize: rf.size,
          remoteModifiedTimeMs: rf.modifiedTimeMs,
          remoteMd5Checksum: rf.md5Checksum,
          reason: isFirstRun && localIsEmpty
            ? "Initial pull-first sync from Drive into empty vault."
            : "New remote file on Drive.",
        });
      }
        continue;
      }

      // Case 3: Neither exists (stale index entry)
      if (!lf && !rf) {
        continue;
      }

      // Case 4: Both local and remote exist
      if (lf && rf) {
        if (entry && entry.driveId !== rf.id) {
          halts.push({
            type: "halt-ambiguous-id",
            path,
            driveId: rf.id,
            reason: `Drive ID changed unexpectedly for ${path} (indexed=${entry.driveId}, remote=${rf.id}).`,
          });
          continue;
        }

        if (!entry) {
          // Fast zero-download baseline check:
          // 1. Different byte sizes are guaranteed different content.
          if (lf.size !== rf.size) {
            actions.push(this.buildConflictAction(path, lf, rf, "Both sides exist with different sizes and no prior sync baseline."));
            continue;
          }
          // 2. Same size + Drive md5Checksum -> compare pure-JS local MD5 with ZERO network download!
          if (rf.md5Checksum) {
            const localBytes = await this.local.readBytes(path);
            const localMd5 = md5Hex(localBytes);
            if (localMd5 === rf.md5Checksum.toLowerCase()) {
              actions.push({
                type: "skip-unchanged",
                path,
                driveId: rf.id,
                localSize: lf.size,
                remoteSize: rf.size,
                remoteModifiedTimeMs: rf.modifiedTimeMs,
                remoteMd5Checksum: rf.md5Checksum,
                reason: "Identical content (MD5 match); recording baseline.",
              });
            } else {
              actions.push(this.buildConflictAction(path, lf, rf, "Both sides have different content (MD5 mismatch) with no prior sync baseline."));
            }
            continue;
          }
          // 3. Fallback only when Drive does not provide md5Checksum (rare).
          const localHash = await getLocalHash(path);
          const remoteBytes = await this.retry(() => this.drive.downloadBytes(rf.id));
          const remoteHash = await sha256Hex(remoteBytes);
          if (localHash === remoteHash) {
            actions.push({
              type: "skip-unchanged",
              path,
              driveId: rf.id,
              localSize: lf.size,
              remoteSize: rf.size,
              remoteModifiedTimeMs: rf.modifiedTimeMs,
              remoteMd5Checksum: rf.md5Checksum,
              reason: "Identical content on both sides; recording baseline.",
            });
          } else {
            actions.push(this.buildConflictAction(path, lf, rf, "Both sides have different content with no prior sync baseline."));
          }
          continue;
        }

        // Fast-path: if size and local mtimeMs match the last synced baseline, skip reading & hashing 200 MB of unchanged files!
        const localMtimeUnchanged = lf.size === entry.size && lf.mtimeMs === entry.localMtimeMs;
        const localChanged = localMtimeUnchanged ? false : (await getLocalHash(path)) !== entry.localHash;
        const remoteChanged = !this.isRemoteUnchanged(rf, entry);

        if (!localChanged && !remoteChanged) {
          actions.push({
            type: "skip-unchanged",
            path,
            driveId: rf.id,
            localSize: lf.size,
            localMtimeMs: lf.mtimeMs,
            remoteSize: rf.size,
            remoteModifiedTimeMs: rf.modifiedTimeMs,
            remoteMd5Checksum: rf.md5Checksum,
            reason: "Unchanged on both sides.",
          });
        } else if (localChanged && !remoteChanged) {
          actions.push({
            type: "upload-update",
            path,
            driveId: rf.id,
            localSize: lf.size,
            localMtimeMs: lf.mtimeMs,
            remoteSize: rf.size,
            reason: "Local file changed; updating existing Drive ID.",
          });
        } else if (!localChanged && remoteChanged) {
          actions.push({
            type: "download-update",
            path,
            driveId: rf.id,
            localSize: lf.size,
            remoteSize: rf.size,
            remoteModifiedTimeMs: rf.modifiedTimeMs,
            remoteMd5Checksum: rf.md5Checksum,
            reason: "Drive file changed; downloading update.",
          });
        } else {
          // Both changed! Download remote to double check whether content actually differs.
          const localHash = await getLocalHash(path);
          const remoteBytes = await this.retry(() => this.drive.downloadBytes(rf.id));
          const remoteHash = await sha256Hex(remoteBytes);
          if (remoteHash === localHash) {
            actions.push({
              type: "skip-unchanged",
              path,
              driveId: rf.id,
              localSize: lf.size,
              remoteSize: rf.size,
              remoteModifiedTimeMs: rf.modifiedTimeMs,
              remoteMd5Checksum: rf.md5Checksum,
              reason: "Both sides changed timestamps but content hash is identical.",
            });
          } else {
            actions.push(this.buildConflictAction(path, lf, rf, "Both local and Drive modified since last sync."));
          }
        }
      }
    }

    // First-run merge confirmation guard
    if (isFirstRun && !localIsEmpty && !remoteIsEmpty) {
      confirmationReasons.push(
        "First run with non-empty local vault and non-empty Drive folder: review merge plan before overwriting or deleting anything."
      );
    }

    // Apply sync direction filter (both | push-only | pull-only)
    const dirFiltered = actions.filter((a) => {
      if (this.config.syncDirection === "push-only") {
        return a.type !== "download-new" && a.type !== "download-update" && a.type !== "trash-local";
      }
      if (this.config.syncDirection === "pull-only") {
        return (
          a.type !== "upload-new" &&
          a.type !== "upload-update" &&
          a.type !== "rename-remote" &&
          a.type !== "trash-remote"
        );
      }
      return true;
    });

    const summary = this.summarizeActions(dirFiltered);
    summary.halts = halts.length;
    const trackedCount = Math.max(1, indexedEntries.length, localFiles.length, remoteFiles.length);
    if (
      summary.deletes >= this.config.massDeleteThresholdCount &&
      summary.deletes / trackedCount >= this.config.massDeleteThresholdRatio
    ) {
      confirmationReasons.push(
        `Mass deletion guard triggered: ${summary.deletes} file(s) scheduled to move to Trash (${Math.round((summary.deletes / trackedCount) * 100)}% of tracked files).`
      );
    }

    return {
      isFirstRun,
      localIsEmpty,
      remoteIsEmpty,
      requiresConfirmation: confirmationReasons.length > 0,
      confirmationReasons,
      actions: dirFiltered,
      halts,
      summary,
    };
  }

  /**
   * Execute sync: builds plan, enforces safety guards, runs actions with bounded concurrency,
   * reports live progress, saves incremental checkpoints, and supports clean cancellation.
   */
  async sync(
    opts: {
      confirmed?: boolean;
      previewOnly?: boolean;
      onProgress?: (progress: SyncProgress) => void;
      signal?: AbortSignal;
    } = {}
  ): Promise<SyncRunResult> {
    if (this.running) {
      return {
        status: "busy",
        startedAt: this.now(),
        finishedAt: this.now(),
        appliedCount: 0,
        failedActions: [],
        conflictsCreated: [],
        errorMessage: "Another sync is already in progress.",
      };
    }

    this.running = true;
    const startedAt = this.now();
    const failedActions: Array<{ action: SyncAction; error: string }> = [];
    const conflictsCreated: string[] = [];
    let appliedCount = 0;

    try {
      opts.onProgress?.({ completed: 0, total: 0, failed: 0, currentPath: "", phase: "scanning" });
      const plan = await this.buildPlan(opts.onProgress);

      // Vault-wide halts (incomplete or suspiciously empty Drive listing) must still stop the entire sync.
      const globalHalts = plan.halts.filter((h) => h.path === "/");
      if (globalHalts.length > 0) {
        return {
          status: "halted",
          startedAt,
          finishedAt: this.now(),
          plan,
          appliedCount: 0,
          failedActions: [],
          conflictsCreated: [],
          errorMessage: globalHalts.map((h) => h.reason).join(" | "),
        };
      }

      // Per-file halts (duplicate remote filename or ambiguous Drive ID on one file) are isolated:
      // record them in failedActions and continue syncing all other healthy files.
      for (const h of plan.halts) {
        failedActions.push({ action: h, error: h.reason });
      }

      if (opts.previewOnly) {
        return {
          status: plan.requiresConfirmation ? "needs-confirmation" : "success",
          startedAt,
          finishedAt: this.now(),
          plan,
          appliedCount: 0,
          failedActions: [],
          conflictsCreated: [],
        };
      }

      if (plan.requiresConfirmation && !opts.confirmed) {
        return {
          status: "needs-confirmation",
          startedAt,
          finishedAt: this.now(),
          plan,
          appliedCount: 0,
          failedActions: [],
          conflictsCreated: [],
          errorMessage: plan.confirmationReasons.join(" | "),
        };
      }

      // Reuse remote snapshot from buildPlan() instead of doing a second full Drive tree scan!
      const existingRemoteByPath = new Map<string, RemoteFileMeta>();
      for (const rf of this.lastRemoteFilesSnapshot) {
        if (!rf.trashed) {
          existingRemoteByPath.set(normalizeVaultPath(rf.path), rf);
        }
      }

      const newIndex: SyncIndex = { ...this.index };
      const workItems = plan.actions.filter((a) => a.type !== "skip-unchanged");
      const skipItems = plan.actions.filter((a) => a.type === "skip-unchanged");

      // Record baseline for unchanged items ONLY when missing from index or local mtime needs refresh.
      for (const action of skipItems) {
        const existing = newIndex[action.path];
        if (!action.driveId) continue;
        if (existing && existing.driveId === action.driveId && existing.size === action.localSize && existing.localMtimeMs === action.localMtimeMs && existing.remoteMtimeMs === action.remoteModifiedTimeMs) {
          continue; // Pure fast-path: zero disk reads!
        }
        const bytes = await this.local.readBytes(action.path);
        const h = await sha256Hex(bytes);
        newIndex[action.path] = {
          path: action.path,
          driveId: action.driveId,
          localHash: h,
          remoteHash: action.remoteMd5Checksum,
          localMtimeMs: action.localMtimeMs ?? this.now(),
          remoteMtimeMs: action.remoteModifiedTimeMs ?? this.now(),
          size: bytes.byteLength,
          lastSyncedAt: this.now(),
        };
      }

      const totalWork = workItems.length;
      let completedWork = 0;
      let sinceLastCheckpoint = 0;
      let cancelled = false;
      let checkpointChain = Promise.resolve();

      const reportProgress = (
        currentPath: string,
        phase: SyncProgress["phase"] = "syncing",
        decision?: string
      ) => {
        opts.onProgress?.({
          completed: completedWork,
          total: totalWork,
          failed: failedActions.length,
          currentPath,
          phase,
          decision,
        });
      };

      const saveCheckpoint = () => {
        this.index = { ...newIndex };
        if (!this.onIndexChanged) return;
        const snapshot = { ...newIndex };
        checkpointChain = checkpointChain.then(async () => {
          await this.onIndexChanged!(snapshot);
        });
      };

      const processAction = async (action: SyncAction): Promise<void> => {
        if (opts.signal?.aborted) {
          cancelled = true;
          return;
        }
        reportProgress(action.path, "syncing", action.type);
        try {
          if (action.type === "upload-new") {
            const bytes = await this.local.readBytes(action.path);
            const mime = guessMimeType(action.path);
            let alreadyRemote = existingRemoteByPath.get(action.path);
            let uploadAttempt = 0;
            const remoteMeta = await this.retry(async () => {
              uploadAttempt++;
              if (uploadAttempt > 1 && !alreadyRemote) {
                if (this.drive.findFileByPath) {
                  const single = await this.drive.findFileByPath(this.config.remoteFolderId, action.path);
                  if (single) alreadyRemote = single;
                } else {
                  const check = await this.drive.listAllFiles(this.config.remoteFolderId);
                  if (check.complete) {
                    alreadyRemote = check.files.find(
                      (rf) => !rf.trashed && normalizeVaultPath(rf.path) === action.path
                    );
                  }
                }
              }
              if (alreadyRemote) {
                return this.drive.updateFile(alreadyRemote.id, bytes, mime);
              }
              return this.drive.uploadNewFile(this.config.remoteFolderId, action.path, bytes, mime);
            });
            existingRemoteByPath.set(action.path, remoteMeta);
            const hash = await sha256Hex(bytes);
            newIndex[action.path] = {
              path: action.path,
              driveId: remoteMeta.id,
              localHash: hash,
              remoteHash: remoteMeta.md5Checksum,
              localMtimeMs: action.localMtimeMs ?? this.now(),
              remoteMtimeMs: remoteMeta.modifiedTimeMs,
              size: bytes.byteLength,
              lastSyncedAt: this.now(),
            };
            appliedCount++;
          } else if (action.type === "upload-update" && action.driveId) {
            const bytes = await this.local.readBytes(action.path);
            const mime = guessMimeType(action.path);
            const remoteMeta = await this.retry(() => this.drive.updateFile(action.driveId!, bytes, mime));
            const hash = await sha256Hex(bytes);
            newIndex[action.path] = {
              path: action.path,
              driveId: remoteMeta.id,
              localHash: hash,
              remoteHash: remoteMeta.md5Checksum,
              localMtimeMs: action.localMtimeMs ?? this.now(),
              remoteMtimeMs: remoteMeta.modifiedTimeMs,
              size: bytes.byteLength,
              lastSyncedAt: this.now(),
            };
            appliedCount++;
          } else if ((action.type === "download-new" || action.type === "download-update") && action.driveId) {
            const bytes = await this.retry(() => this.drive.downloadBytes(action.driveId!));
            await this.local.writeBytes(action.path, bytes);
            const hash = await sha256Hex(bytes);
            newIndex[action.path] = {
              path: action.path,
              driveId: action.driveId,
              localHash: hash,
              remoteHash: action.remoteMd5Checksum,
              localMtimeMs: this.now(),
              remoteMtimeMs: action.remoteModifiedTimeMs ?? this.now(),
              size: bytes.byteLength,
              lastSyncedAt: this.now(),
            };
            appliedCount++;
          } else if (action.type === "rename-remote" && action.driveId && action.previousPath) {
            const remoteMeta = await this.retry(() =>
              this.drive.moveOrRenameFile(action.driveId!, this.config.remoteFolderId, action.path)
            );
            const bytes = await this.local.readBytes(action.path);
            const hash = await sha256Hex(bytes);
            delete newIndex[action.previousPath];
            newIndex[action.path] = {
              path: action.path,
              driveId: remoteMeta.id,
              localHash: hash,
              remoteHash: remoteMeta.md5Checksum,
              localMtimeMs: this.now(),
              remoteMtimeMs: remoteMeta.modifiedTimeMs,
              size: bytes.byteLength,
              lastSyncedAt: this.now(),
            };
            appliedCount++;
          } else if (action.type === "trash-remote" && action.driveId) {
            await this.retry(() => this.drive.trashFile(action.driveId!));
            delete newIndex[action.path];
            appliedCount++;
          } else if (action.type === "trash-local") {
            await this.local.trash(action.path);
            delete newIndex[action.path];
            appliedCount++;
          } else if (action.type === "conflict-copy" && action.driveId && action.conflictPath) {
            const localBytes = await this.local.readBytes(action.path);
            const remoteBytes = await this.retry(() => this.drive.downloadBytes(action.driveId!));
            const conflictPath = action.conflictPath;
            const mime = guessMimeType(conflictPath);

            await this.local.writeBytes(conflictPath, localBytes);
            const conflictRemote = await this.retry(() =>
              this.drive.uploadNewFile(this.config.remoteFolderId, conflictPath, localBytes, mime)
            );
            const conflictHash = await sha256Hex(localBytes);
            newIndex[conflictPath] = {
              path: conflictPath,
              driveId: conflictRemote.id,
              localHash: conflictHash,
              remoteHash: conflictRemote.md5Checksum,
              localMtimeMs: this.now(),
              remoteMtimeMs: conflictRemote.modifiedTimeMs,
              size: localBytes.byteLength,
              lastSyncedAt: this.now(),
            };

            await this.local.writeBytes(action.path, remoteBytes);
            const remoteHash = await sha256Hex(remoteBytes);
            newIndex[action.path] = {
              path: action.path,
              driveId: action.driveId,
              localHash: remoteHash,
              remoteHash: action.remoteMd5Checksum,
              localMtimeMs: this.now(),
              remoteMtimeMs: action.remoteModifiedTimeMs ?? this.now(),
              size: remoteBytes.byteLength,
              lastSyncedAt: this.now(),
            };

            conflictsCreated.push(conflictPath);
            appliedCount++;
          } else if (action.type === "newest-wins-local" && action.driveId) {
            const localBytes = await this.local.readBytes(action.path);
            const remoteBytes = await this.retry(() => this.drive.downloadBytes(action.driveId!));
            if (this.config.keepBackupOnNewestWins && action.conflictPath) {
              await this.local.writeBytes(action.conflictPath, remoteBytes);
              conflictsCreated.push(action.conflictPath);
            }
            const mime = guessMimeType(action.path);
            const remoteMeta = await this.retry(() => this.drive.updateFile(action.driveId!, localBytes, mime));
            const hash = await sha256Hex(localBytes);
            newIndex[action.path] = {
              path: action.path,
              driveId: remoteMeta.id,
              localHash: hash,
              remoteHash: remoteMeta.md5Checksum,
              localMtimeMs: this.now(),
              remoteMtimeMs: remoteMeta.modifiedTimeMs,
              size: localBytes.byteLength,
              lastSyncedAt: this.now(),
            };
            appliedCount++;
          } else if (action.type === "newest-wins-remote" && action.driveId) {
            const localBytes = await this.local.readBytes(action.path);
            const remoteBytes = await this.retry(() => this.drive.downloadBytes(action.driveId!));
            if (this.config.keepBackupOnNewestWins && action.conflictPath) {
              await this.local.writeBytes(action.conflictPath, localBytes);
              conflictsCreated.push(action.conflictPath);
            }
            await this.local.writeBytes(action.path, remoteBytes);
            const hash = await sha256Hex(remoteBytes);
            newIndex[action.path] = {
              path: action.path,
              driveId: action.driveId,
              localHash: hash,
              remoteHash: action.remoteMd5Checksum,
              localMtimeMs: this.now(),
              remoteMtimeMs: action.remoteModifiedTimeMs ?? this.now(),
              size: remoteBytes.byteLength,
              lastSyncedAt: this.now(),
            };
            appliedCount++;
          }
        } catch (err) {
          failedActions.push({
            action,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          completedWork++;
          sinceLastCheckpoint++;
          if (sinceLastCheckpoint >= 10) {
            sinceLastCheckpoint = 0;
            saveCheckpoint();
          }
          reportProgress(action.path, "syncing", action.type);
        }
      };

      // Bounded parallel worker pool (default 4, safe range 1..6) for dramatically faster initial syncs!
      const concurrency = Math.max(1, Math.min(6, Math.floor(this.config.concurrency || 4)));
      let cursor = 0;
      const runWorker = async (): Promise<void> => {
        while (cursor < workItems.length) {
          if (opts.signal?.aborted) {
            cancelled = true;
            return;
          }
          const idx = cursor++;
          const item = workItems[idx];
          if (!item) return;
          await processAction(item);
        }
      };

      reportProgress("", "syncing");
      const workerCount = Math.min(concurrency, Math.max(1, workItems.length));
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      reportProgress("", "saving");
      this.index = { ...newIndex };
      await checkpointChain;
      if (this.onIndexChanged) {
        await this.onIndexChanged(this.index);
      }

      const finishedAt = this.now();
      if (cancelled) {
        reportProgress("", "cancelled");
        return {
          status: "cancelled",
          startedAt,
          finishedAt,
          plan,
          appliedCount,
          failedActions,
          conflictsCreated,
          errorMessage: `Cancelled after applying ${appliedCount} of ${totalWork} file(s). Progress saved.`,
        };
      }

      reportProgress("", "done");
      if (failedActions.length > 0) {
        return {
          status: "error",
          startedAt,
          finishedAt,
          plan,
          appliedCount,
          failedActions,
          conflictsCreated,
          errorMessage: `${failedActions.length} action(s) failed during sync.`,
        };
      }

      return {
        status: "success",
        startedAt,
        finishedAt,
        plan,
        appliedCount,
        failedActions: [],
        conflictsCreated,
        lastSuccessfulSyncAt: finishedAt,
      };
    } catch (err) {
      const kind = classifyError(err);
      return {
        status: "error",
        startedAt,
        finishedAt: this.now(),
        appliedCount,
        failedActions,
        conflictsCreated,
        errorMessage: `[${kind}] ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      this.running = false;
    }
  }

  private isRemoteUnchanged(rf: RemoteFileMeta, entry: SyncIndexEntry): boolean {
    if (entry.remoteHash && rf.md5Checksum) {
      return entry.remoteHash === rf.md5Checksum;
    }
    return rf.modifiedTimeMs === entry.remoteMtimeMs && rf.size === entry.size;
  }

  private buildConflictAction(
    path: string,
    lf: LocalFileMeta,
    rf: RemoteFileMeta,
    reason: string
  ): SyncAction {
    const conflictPath = buildConflictPath(path, this.config.deviceId, this.now());
    if (this.config.conflictPolicy === "newest-wins") {
      if (lf.mtimeMs >= rf.modifiedTimeMs) {
        return {
          type: "newest-wins-local",
          path,
          driveId: rf.id,
          conflictPath,
          localSize: lf.size,
          remoteSize: rf.size,
          remoteModifiedTimeMs: rf.modifiedTimeMs,
          remoteMd5Checksum: rf.md5Checksum,
          reason: `${reason} (newest-wins: local kept${this.config.keepBackupOnNewestWins ? ", remote backed up" : ""})`,
        };
      }
      return {
        type: "newest-wins-remote",
        path,
        driveId: rf.id,
        conflictPath,
        localSize: lf.size,
        remoteSize: rf.size,
        remoteModifiedTimeMs: rf.modifiedTimeMs,
        remoteMd5Checksum: rf.md5Checksum,
        reason: `${reason} (newest-wins: Drive kept${this.config.keepBackupOnNewestWins ? ", local backed up" : ""})`,
      };
    }
    return {
      type: "conflict-copy",
      path,
      driveId: rf.id,
      conflictPath,
      localSize: lf.size,
      remoteSize: rf.size,
      remoteModifiedTimeMs: rf.modifiedTimeMs,
      remoteMd5Checksum: rf.md5Checksum,
      reason: `${reason} (creating recoverable conflict copy: ${conflictPath})`,
    };
  }

  private makeHaltedPlan(localIsEmpty: boolean, remoteIsEmpty: boolean, halts: SyncAction[]): SyncPlan {
    return {
      isFirstRun: !this.config.initialSyncCompleted,
      localIsEmpty,
      remoteIsEmpty,
      requiresConfirmation: false,
      confirmationReasons: [],
      actions: [],
      halts,
      summary: {
        uploads: 0,
        downloads: 0,
        deletes: 0,
        conflicts: 0,
        renames: 0,
        unchanged: 0,
        halts: halts.length,
      },
    };
  }

  private summarizeActions(actions: SyncAction[]): SyncPlan["summary"] {
    let uploads = 0;
    let downloads = 0;
    let deletes = 0;
    let conflicts = 0;
    let renames = 0;
    let unchanged = 0;
    let halts = 0;

    for (const a of actions) {
      switch (a.type) {
        case "upload-new":
        case "upload-update":
          uploads++;
          break;
        case "download-new":
        case "download-update":
          downloads++;
          break;
        case "trash-local":
        case "trash-remote":
          deletes++;
          break;
        case "conflict-copy":
        case "newest-wins-local":
        case "newest-wins-remote":
          conflicts++;
          break;
        case "rename-remote":
          renames++;
          break;
        case "skip-unchanged":
          unchanged++;
          break;
        case "halt-duplicate-remote":
        case "halt-ambiguous-id":
          halts++;
          break;
      }
    }

    return { uploads, downloads, deletes, conflicts, renames, unchanged, halts };
  }
}
