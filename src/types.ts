export type ConflictPolicy = "conflict-copy" | "newest-wins";

export type SyncDirection = "both" | "push-only" | "pull-only";

export type PlatformKind = "android" | "desktop-windows" | "desktop-macos" | "ios" | "linux" | "unknown";

export interface SyncConfig {
  /** Google Drive root folder ID (explicitly chosen/confirmed by user). */
  remoteFolderId: string;
  /** Human-readable name for display only. */
  remoteFolderName: string;
  /** Unique device identifier used in conflict copy filenames. */
  deviceId: string;
  /** Sync direction mode. Default is two-way ("both"). */
  syncDirection: SyncDirection;
  /** Conflict handling strategy. Default is always recoverable conflict copy. */
  conflictPolicy: ConflictPolicy;
  /** When newest-wins is selected, still keep a backup copy of the overwritten local/remote version. */
  keepBackupOnNewestWins: boolean;
  /** Foreground auto-sync interval in minutes (0 = manual only). */
  autoSyncIntervalMinutes: number;
  /** Automatically run a sync X seconds after Obsidian loads (0 = disabled). */
  syncOnStartupDelaySeconds: number;
  /** Automatically run a sync X seconds after saving/modifying a file (0 = disabled). */
  syncOnSaveDebounceSeconds: number;
  /** Parallel upload/download worker count (1..6). Default 4 speeds up initial sync significantly. */
  concurrency: number;
  /** Show popup notices on sync start/finish/errors. */
  showNotifications: boolean;
  /** Sync Obsidian config files (.obsidian/*.json) excluding secrets/workspace. */
  syncSettings: boolean;
  /** Sync .obsidian/bookmarks.json specifically when enabled. */
  syncBookmarks: boolean;
  /** Explicit opt-in: allow syncing user-placed keystore/signing files (.jks, keystore.properties, etc.). OAuth tokens & sync plugin data.json stay excluded. */
  syncUserKeystoreFiles: boolean;
  /** Explicit opt-in: sync other plugins' data.json files (.obsidian/plugins/<name>/data.json). Always excludes remotely-save & gdrive-direct-sync data.json. */
  syncPluginDataFiles: boolean;
  /** Maximum fraction (0..1) of tracked files allowed to be deleted in one run without explicit approval. */
  massDeleteThresholdRatio: number;
  /** Minimum count of deletions before mass-delete guard triggers. */
  massDeleteThresholdCount: number;
  /** Additional user-configured ignore prefixes or exact paths. */
  extraExcludes: string[];
  /** Sync has completed at least one confirmed initial sync. */
  initialSyncCompleted: boolean;
}

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  remoteFolderId: "",
  remoteFolderName: "",
  deviceId: "device-unknown",
  syncDirection: "both",
  conflictPolicy: "conflict-copy",
  keepBackupOnNewestWins: true,
  autoSyncIntervalMinutes: 0,
  syncOnStartupDelaySeconds: 0,
  syncOnSaveDebounceSeconds: 0,
  concurrency: 4,
  showNotifications: true,
  syncSettings: true,
  syncBookmarks: true,
  syncUserKeystoreFiles: false,
  syncPluginDataFiles: false,
  massDeleteThresholdRatio: 0.25,
  massDeleteThresholdCount: 5,
  extraExcludes: [".ticktick/cache", ".ticktick/backups"],
  initialSyncCompleted: false,
};

export interface LocalFileMeta {
  /** Normalized vault-relative POSIX path (UTF-8 / Persian preserved, NFC). */
  path: string;
  size: number;
  mtimeMs: number;
  isFolder: boolean;
}

export interface RemoteFileMeta {
  /** Stable Google Drive file ID. */
  id: string;
  /** Normalized vault-relative POSIX path (UTF-8 / Persian preserved, NFC). */
  path: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTimeMs: number;
  /** Optional Drive md5Checksum (not present for Google Docs). */
  md5Checksum?: string;
  trashed: boolean;
  parentId?: string;
}

export interface SyncIndexEntry {
  path: string;
  driveId: string;
  localHash: string;
  remoteHash?: string;
  localMtimeMs: number;
  remoteMtimeMs: number;
  size: number;
  lastSyncedAt: number;
}

export type SyncIndex = Record<string, SyncIndexEntry>;

export type SyncActionType =
  | "upload-new"
  | "upload-update"
  | "download-new"
  | "download-update"
  | "rename-remote"
  | "trash-remote"
  | "trash-local"
  | "conflict-copy"
  | "newest-wins-local"
  | "newest-wins-remote"
  | "skip-unchanged"
  | "halt-duplicate-remote"
  | "halt-ambiguous-id";

export interface SyncAction {
  type: SyncActionType;
  path: string;
  driveId?: string;
  previousPath?: string;
  reason: string;
  conflictPath?: string;
  localSize?: number;
  localMtimeMs?: number;
  remoteSize?: number;
  remoteModifiedTimeMs?: number;
  remoteMd5Checksum?: string;
}

export interface SyncPlan {
  isFirstRun: boolean;
  localIsEmpty: boolean;
  remoteIsEmpty: boolean;
  requiresConfirmation: boolean;
  confirmationReasons: string[];
  actions: SyncAction[];
  halts: SyncAction[];
  summary: {
    uploads: number;
    downloads: number;
    deletes: number;
    conflicts: number;
    renames: number;
    unchanged: number;
    halts: number;
  };
}

export interface SyncRunResult {
  status: "success" | "halted" | "needs-confirmation" | "error" | "busy" | "cancelled";
  startedAt: number;
  finishedAt: number;
  plan?: SyncPlan;
  appliedCount: number;
  failedActions: Array<{ action: SyncAction; error: string }>;
  errorMessage?: string;
  conflictsCreated: string[];
  lastSuccessfulSyncAt?: number;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAtMs: number;
  scope: string;
  tokenType: string;
}

export interface OAuthClientConfig {
  /** Google OAuth client ID (public identifier; NOT a secret token for user data). */
  clientId: string;
  /** Optional client secret required by some Google TV/Limited-Input clients; NEVER synced or logged. */
  clientSecret?: string;
  /** Requested scope. Default is strictly minimal drive.file. */
  scope: string;
}

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

export interface SyncProgress {
  completed: number;
  total: number;
  failed: number;
  currentPath: string;
  phase: "scanning" | "syncing" | "saving" | "done" | "cancelled";
  decision?: string;
}

export interface SyncStatusSnapshot {
  connected: boolean;
  syncing: boolean;
  lastSuccessfulSyncAt: number | null;
  lastStatus: SyncRunResult["status"] | "idle";
  lastChangesCount: number;
  lastConflictCount: number;
  lastError: string | null;
  progress: SyncProgress | null;
  lastFailedFiles: Array<{ path: string; error: string }>;
}

export interface LocalStore {
  listFiles(): Promise<LocalFileMeta[]>;
  readBytes(path: string): Promise<Uint8Array>;
  writeBytes(path: string, data: Uint8Array, mtimeHintMs?: number): Promise<void>;
  /** Move local file to recoverable trash (never permanent unlink). */
  trash(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export interface RemoteListResult {
  files: RemoteFileMeta[];
  /** True only when all pages were fetched cleanly. */
  complete: boolean;
}

export interface DriveClient {
  listAllFiles(rootFolderId: string): Promise<RemoteListResult>;
  downloadBytes(fileId: string): Promise<Uint8Array>;
  uploadNewFile(
    rootFolderId: string,
    relativePath: string,
    data: Uint8Array,
    mimeType: string
  ): Promise<RemoteFileMeta>;
  updateFile(
    fileId: string,
    data: Uint8Array,
    mimeType: string,
    newName?: string
  ): Promise<RemoteFileMeta>;
  moveOrRenameFile(
    fileId: string,
    rootFolderId: string,
    newRelativePath: string
  ): Promise<RemoteFileMeta>;
  /** Move Drive file to Trash (trashed=true). Permanent delete is forbidden. */
  trashFile(fileId: string): Promise<void>;
  /** Optional fast single-file lookup by relative path (avoids full recursive listAllFiles during retry). */
  findFileByPath?(rootFolderId: string, relativePath: string): Promise<RemoteFileMeta | null>;
}
