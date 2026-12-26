import { Notice, Platform, Plugin, setIcon } from "obsidian";
import {
  DEFAULT_SYNC_CONFIG,
  type PlatformKind,
  type SyncConfig,
  type SyncIndex,
  type SyncProgress,
  type SyncStatusSnapshot,
} from "../types.ts";
import { SyncEngine } from "../core/sync-engine.ts";
import { GoogleDriveRestClient } from "../drive/drive-client.ts";
import { GoogleDeviceFlowAuthProvider } from "../auth/auth-provider.ts";
import { DeviceLocalSecretStore } from "../auth/token-store.ts";
import { ObsidianVaultStore, obsidianHttpSender } from "./vault-adapter.ts";
import { DeviceCodeModal, GDriveSyncSettingTab, ScanProgressModal, SyncPreviewModal } from "./settings-tab.ts";

interface PersistedPluginState {
  config: SyncConfig;
  index: SyncIndex;
  lastSuccessfulSyncAt: number | null;
  lastChangesCount: number;
  lastConflictCount: number;
  lastFailedFiles?: Array<{ path: string; error: string }>;
}

function detectPlatformKind(): PlatformKind {
  if (Platform.isAndroidApp) return "android";
  if (Platform.isIosApp) return "ios";
  if (Platform.isWin) return "desktop-windows";
  if (Platform.isMacOS) return "desktop-macos";
  if (Platform.isLinux) return "linux";
  return "unknown";
}

export default class GDriveDirectSyncPlugin extends Plugin {
  override settings: SyncConfig = { ...DEFAULT_SYNC_CONFIG };
  index: SyncIndex = {};
  secretStore!: DeviceLocalSecretStore;

  private authProvider!: GoogleDeviceFlowAuthProvider;
  private driveClient!: GoogleDriveRestClient;
  private engine!: SyncEngine;
  private statusBarEl: HTMLElement | null = null;
  private ribbonIconEl: HTMLElement | null = null;
  private statusListeners = new Set<() => void>();
  private timerId: number | null = null;
  private startupTimerId: number | null = null;
  private saveDebounceTimerId: number | null = null;
  private syncAbortController: AbortController | null = null;
  private status: SyncStatusSnapshot = {
    connected: false,
    syncing: false,
    lastSuccessfulSyncAt: null,
    lastStatus: "idle",
    lastChangesCount: 0,
    lastConflictCount: 0,
    lastError: null,
    progress: null,
    lastFailedFiles: [],
  };

  override async onload(): Promise<void> {
    this.secretStore = new DeviceLocalSecretStore();
    await this.loadSettings();

    this.authProvider = new GoogleDeviceFlowAuthProvider({ send: obsidianHttpSender });
    this.driveClient = new GoogleDriveRestClient({
      getAccessToken: () => this.ensureValidAccessToken(),
      send: obsidianHttpSender,
    });

    const localStore = new ObsidianVaultStore(this.app);
    this.engine = new SyncEngine({
      local: localStore,
      drive: this.driveClient,
      config: this.settings,
      index: this.index,
      onIndexChanged: async (nextIndex) => {
        this.index = nextIndex;
        await this.saveSettings();
      },
      onAuthExpired: () => this.tryRefreshToken(),
    });

    // Ready for optional future HTTPS relay callback (obsidian://gdrive-direct-sync-auth)
    this.registerObsidianProtocolHandler("gdrive-direct-sync-auth", async () => {
      new Notice("GDrive Direct Sync: دریافت callback انجام شد (مسیر relay اختیاری هنوز فعال نشده است).");
    });

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.style.cursor = "pointer";
    this.statusBarEl.title = "GDrive Direct Sync — کلیک برای جزئیات یا توقف";
    this.statusBarEl.addEventListener("click", () => {
      if (this.status.syncing) {
        let unsubscribe: (() => void) | null = null;
        const m = new ScanProgressModal(this.app, "وضعیت سینک Google Drive", () => {
          this.cancelActiveSync();
        });
        const origOnClose = m.onClose.bind(m);
        m.onClose = () => {
          unsubscribe?.();
          unsubscribe = null;
          origOnClose();
        };
        m.open();
        const refresh = () => {
          if (!this.status.syncing) {
            m.close();
            return;
          }
          const p = this.status.progress;
          if (p) m.update(p.completed, p.total, p.currentPath, p.phase, p.failed);
        };
        refresh();
        unsubscribe = this.onStatusChange(refresh);
      } else {
        void this.runSyncInteractive(false);
      }
    });
    this.updateStatusBar();

    this.ribbonIconEl = this.addRibbonIcon("rotate-ccw", "GDrive Direct Sync", async () => {
      await this.runSyncInteractive(false);
    });

    this.addCommand({
      id: "gdrive-direct-sync-now",
      name: "Run Google Drive sync now",
      callback: () => this.runSyncInteractive(false),
    });

    this.addCommand({
      id: "gdrive-direct-sync-preview",
      name: "Preview Google Drive sync changes",
      callback: () => this.runPreviewModal(),
    });

    this.addCommand({
      id: "gdrive-direct-smoke-test",
      name: "Run Drive Markdown smoke test",
      callback: () => this.runDriveSmokeTest(),
    });

    this.addSettingTab(new GDriveSyncSettingTab(this.app, this));
    this.restartAutoSyncTimer();

    this.addCommand({
      id: "gdrive-direct-sync-cancel",
      name: "Cancel active Google Drive sync",
      callback: () => this.cancelActiveSync(),
    });

    // Optional sync-on-save debounced trigger
    this.registerEvent(
      this.app.vault.on("modify", () => {
        this.scheduleSyncOnSave();
      })
    );
    this.registerEvent(
      this.app.vault.on("create", () => {
        this.scheduleSyncOnSave();
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", () => {
        this.scheduleSyncOnSave();
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", () => {
        this.scheduleSyncOnSave();
      })
    );

    // Optional sync-on-startup timer
    const startupSec = this.settings.syncOnStartupDelaySeconds;
    if (startupSec > 0 && this.settings.remoteFolderId && this.getStatusSnapshot().connected) {
      this.startupTimerId = window.setTimeout(() => {
        void this.runSyncInteractive(false, "auto_init");
      }, startupSec * 1000);
    }
  }

  override onunload(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.startupTimerId !== null) {
      window.clearTimeout(this.startupTimerId);
      this.startupTimerId = null;
    }
    if (this.saveDebounceTimerId !== null) {
      window.clearTimeout(this.saveDebounceTimerId);
      this.saveDebounceTimerId = null;
    }
    this.syncAbortController?.abort();
  }

  private scheduleSyncOnSave(): void {
    const sec = this.settings.syncOnSaveDebounceSeconds;
    if (sec <= 0 || !this.settings.remoteFolderId || !this.getStatusSnapshot().connected) return;
    if (this.saveDebounceTimerId !== null) {
      window.clearTimeout(this.saveDebounceTimerId);
    }
    this.saveDebounceTimerId = window.setTimeout(() => {
      this.saveDebounceTimerId = null;
      if (!this.status.syncing) {
        void this.runSyncInteractive(false, "auto_save");
      }
    }, sec * 1000);
  }

  cancelActiveSync(): void {
    if (this.syncAbortController && this.status.syncing) {
      this.syncAbortController.abort();
      this.notify("در حال متوقف‌کردن سینک پس از ذخیرهٔ پیشرفت…");
    }
  }

  private notify(message: string, timeout?: number): void {
    if (this.settings.showNotifications) {
      new Notice(message, timeout);
    }
  }

  getStatusSnapshot(): SyncStatusSnapshot {
    const tokens = this.secretStore.getTokens();
    return {
      ...this.status,
      connected: Boolean(tokens?.accessToken),
    };
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PersistedPluginState> | null;
    const platformKind = detectPlatformKind();
    this.settings = {
      ...DEFAULT_SYNC_CONFIG,
      deviceId: `${platformKind}-${Math.random().toString(36).slice(2, 6)}`,
      ...(raw?.config ?? {}),
    };
    this.index = raw?.index ?? {};
    this.status.lastSuccessfulSyncAt = raw?.lastSuccessfulSyncAt ?? null;
    this.status.lastChangesCount = raw?.lastChangesCount ?? 0;
    this.status.lastConflictCount = raw?.lastConflictCount ?? 0;
    this.status.lastFailedFiles = raw?.lastFailedFiles ?? [];
  }

  async saveSettings(): Promise<void> {
    // STRICTLY NO tokens, secrets, or clientSecret stored inside data.json!
    const state: PersistedPluginState = {
      config: this.settings,
      index: this.index,
      lastSuccessfulSyncAt: this.status.lastSuccessfulSyncAt,
      lastChangesCount: this.status.lastChangesCount,
      lastConflictCount: this.status.lastConflictCount,
      lastFailedFiles: this.status.lastFailedFiles.slice(0, 100),
    };
    await this.saveData(state);
  }

  restartAutoSyncTimer(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    const mins = this.settings.autoSyncIntervalMinutes;
    if (mins > 0) {
      this.timerId = window.setInterval(() => {
        void this.runSyncInteractive(false, "auto_interval");
      }, mins * 60 * 1000);
    }
  }

  onStatusChange(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private notifyStatusListeners(): void {
    for (const fn of this.statusListeners) {
      try {
        fn();
      } catch {
        // ignore listener errors
      }
    }
  }

  private updateStatusBar(): void {
    if (this.ribbonIconEl) {
      setIcon(this.ribbonIconEl, this.status.syncing ? "refresh-cw" : "rotate-ccw");
      this.ribbonIconEl.toggleClass("gdrive-sync-spinning", this.status.syncing);
    }
    this.notifyStatusListeners();
    if (!this.statusBarEl) return;
    const s = this.getStatusSnapshot();
    let label = `GDrive: OK (${s.lastChangesCount})`;
    if (s.syncing) {
      const p = s.progress;
      if (p && p.phase === "syncing" && p.total > 0) {
        const pct = Math.round((p.completed / p.total) * 100);
        label = `GDrive: ${p.completed}/${p.total} (${pct}%)${p.failed > 0 ? ` ⚠${p.failed}` : ""}`;
      } else if (p && p.phase === "saving") {
        label = "GDrive: Saving…";
      } else {
        label = "GDrive: Scanning…";
      }
    } else if (!s.connected) {
      label = "GDrive: Disconnected";
    } else if (s.lastStatus === "error" || s.lastStatus === "halted") {
      label = `GDrive: Issue (${s.lastFailedFiles.length})`;
    } else if (s.lastStatus === "cancelled") {
      label = "GDrive: Cancelled";
    }
    this.statusBarEl.setText(label);
  }

  private async ensureValidAccessToken(): Promise<string> {
    const tokens = this.secretStore.getTokens();
    if (!tokens?.accessToken) {
      throw new Error("Not signed in to Google Drive.");
    }
    if (Date.now() < tokens.expiresAtMs - 60_000) {
      return tokens.accessToken;
    }
    const refreshed = await this.tryRefreshToken();
    if (!refreshed) {
      throw new Error("Google OAuth token expired and could not be refreshed. Please sign in again.");
    }
    const next = this.secretStore.getTokens();
    if (!next?.accessToken) throw new Error("Missing refreshed access token.");
    return next.accessToken;
  }

  private async tryRefreshToken(): Promise<boolean> {
    const tokens = this.secretStore.getTokens();
    const client = this.secretStore.getClientConfig();
    if (!tokens?.refreshToken || !client?.clientId) return false;
    try {
      const updated = await this.authProvider.refreshAccessToken(client, tokens.refreshToken);
      this.secretStore.setTokens(updated);
      return true;
    } catch {
      return false;
    }
  }

  async startInteractiveDeviceLogin(): Promise<void> {
    const client = this.secretStore.getClientConfig();
    if (!client?.clientId) {
      new Notice("Client ID تنظیم نشده است.");
      return;
    }
    const abortController = new AbortController();
    let codeModal: DeviceCodeModal | null = null;
    try {
      const start = await this.authProvider.startDeviceAuthorization(client);
      try {
        await navigator.clipboard.writeText(start.userCode);
      } catch {
        // Ignore clipboard errors on older mobile WebViews.
      }
      codeModal = new DeviceCodeModal(this.app, start.userCode, start.verificationUrl, () => {
        abortController.abort();
      });
      codeModal.open();
      window.open(start.verificationUrl, "_blank");

      const tokens = await this.authProvider.pollForTokens(client, start, abortController.signal);
      codeModal.close();
      this.secretStore.setTokens(tokens);
      this.status.lastError = null;
      this.updateStatusBar();
      new Notice("ورود به Google Drive با موفقیت انجام شد.");
    } catch (err) {
      codeModal?.close();
      const msg = err instanceof Error ? err.message : String(err);
      this.status.lastError = msg;
      this.updateStatusBar();
      new Notice(`خطای ورود گوگل: ${msg}`, 10000);
    }
  }

  async disconnectAndRevoke(): Promise<void> {
    const tokens = this.secretStore.getTokens();
    if (tokens?.refreshToken || tokens?.accessToken) {
      try {
        await this.authProvider.revokeToken(tokens.refreshToken ?? tokens.accessToken);
      } catch {
        // Always clear locally even if network revoke fails.
      }
    }
    this.secretStore.setTokens(null);
    this.status.lastError = null;
    this.updateStatusBar();
    new Notice("خروج انجام شد و مجوز محلی پاک شد.");
  }

  async verifyConfiguredFolder(): Promise<void> {
    if (!this.settings.remoteFolderId) {
      new Notice("شناسهٔ پوشه خالی است.");
      return;
    }
    try {
      const info = await this.driveClient.verifyFolderAccess(this.settings.remoteFolderId);
      this.settings.remoteFolderName = info.name;
      await this.saveSettings();
      new Notice(`دسترسی تأیید شد: ${info.name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.status.lastError = msg;
      new Notice(`خطا در بررسی پوشه: ${msg}`, 10000);
    }
  }

  async ensureTestFolder(name: string): Promise<void> {
    try {
      const folder = await this.driveClient.createOrFindRootFolder(name);
      this.settings.remoteFolderId = folder.id;
      this.settings.remoteFolderName = folder.name;
      await this.saveSettings();
      new Notice(`${folder.created ? "ساخته شد" : "یافته شد"}: ${folder.name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.status.lastError = msg;
      new Notice(`خطا در ساخت پوشهٔ آزمایشی: ${msg}`, 10000);
    }
  }

  async runDriveSmokeTest(): Promise<void> {
    if (!this.settings.remoteFolderId) {
      new Notice("ابتدا پوشهٔ آزمایشی را انتخاب یا ایجاد کنید.");
      return;
    }
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const testPath = "تست/یادداشت-آزمایشی.md";
    const v1 = `# تست ۱\nپلتفرم: ${detectPlatformKind()}\nزمان: ${new Date().toISOString()}\n`;
    const v2 = `${v1}\n## ویرایش ۲\nبه‌روزرسانی روی همان شناسه.\n`;
    try {
      const created = await this.driveClient.uploadNewFile(
        this.settings.remoteFolderId,
        testPath,
        encoder.encode(v1),
        "text/markdown; charset=utf-8"
      );
      const updated = await this.driveClient.updateFile(
        created.id,
        encoder.encode(v2),
        "text/markdown; charset=utf-8"
      );
      const downloaded = decoder.decode(await this.driveClient.downloadBytes(created.id));
      const sameId = created.id === updated.id;
      const matches = downloaded === v2;
      if (sameId && matches) {
        new Notice(`تست موفق! driveId ثابت ماند (${created.id.slice(0, 8)}…) و محتوای فارسی تأیید شد.`, 10000);
      } else {
        new Notice(`تست ناموفق: sameId=${sameId}, matches=${matches}`, 10000);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.status.lastError = msg;
      new Notice(`خطای تست Markdown: ${msg}`, 10000);
    }
  }

  async runPreviewModal(): Promise<void> {
    if (!this.settings.remoteFolderId) {
      this.notify("ابتدا پوشهٔ Drive را تنظیم کنید.");
      return;
    }
    const progressModal = new ScanProgressModal(this.app, "در حال آماده‌سازی پیش‌نمایش سینک");
    progressModal.open();
    try {
      const plan = await this.engine.buildPlan((p) => {
        this.status.progress = p;
        this.updateStatusBar();
        progressModal.update(p.completed, p.total, p.currentPath);
      });
      progressModal.close();
      new SyncPreviewModal(this.app, plan, async () => {
        await this.runSyncInteractive(true);
      }).open();
    } catch (err) {
      progressModal.close();
      const msg = err instanceof Error ? err.message : String(err);
      this.status.lastError = msg;
      this.notify(`خطای پیش‌نمایش: ${msg}`, 10000);
    }
  }

  async resetLocalIndexOnly(): Promise<void> {
    this.index = {};
    this.engine.setIndex({});
    this.settings.initialSyncCompleted = false;
    this.status.lastFailedFiles = [];
    this.status.lastError = null;
    this.status.lastStatus = "idle";
    await this.saveSettings();
    this.updateStatusBar();
    this.notify("شاخص محلی در فایل و حافظه پاک شد (هیچ فایلی در Vault یا Drive حذف نشد).");
  }

  async runSyncInteractive(
    confirmed: boolean,
    source: "manual" | "auto_init" | "auto_interval" | "auto_save" = "manual"
  ): Promise<void> {
    if (!this.settings.remoteFolderId) {
      this.notify("ابتدا پوشهٔ Drive را در تنظیمات انتخاب کنید.");
      return;
    }
    if (this.status.syncing) {
      const stage = this.status.progress?.phase ?? "running";
      this.notify(`New command ${source} stops because GDrive Direct Sync is already running in stage ${stage}!`, 6000);
      return;
    }
    this.status.syncing = true;
    this.status.progress = { completed: 0, total: 0, failed: 0, currentPath: "", phase: "scanning" };
    this.syncAbortController = new AbortController();

    const formatNotice = (p: SyncProgress): string => {
      const pad = (n: number, len: number) => String(n).padStart(len, "0");
      if (p.phase === "scanning") {
        if (p.total > 0) {
          const w = String(p.total).length;
          return `GDrive (${source}): Comparing ${pad(p.completed, w)}/${p.total}`;
        }
        return p.currentPath === "Google Drive"
          ? `GDrive (${source}): Fetching Google Drive listing...`
          : `GDrive (${source}): Scanning local files...`;
      }
      if (p.phase === "saving") {
        return `GDrive (${source}): Saving sync index...`;
      }
      const w = Math.max(2, String(p.total).length);
      const dec = p.decision ? `, decision=${p.decision}` : "";
      const pathPart = p.currentPath ? `, path=${p.currentPath}` : "";
      const failPart = p.failed > 0 ? `, failed=${p.failed}` : "";
      return `GDrive (${source}): Syncing progress=${pad(p.completed, w)}/${pad(p.total, w)}${dec}${pathPart}${failPart}`;
    };

    let progressNotice: Notice | null = null;
    if (this.settings.showNotifications) {
      this.notify(`GDrive Direct Sync starts running (source=${source})`, 4000);
      progressNotice = new Notice(formatNotice(this.status.progress), 0);
    }

    this.updateStatusBar();
    try {
      const res = await this.engine.sync({
        confirmed,
        signal: this.syncAbortController.signal,
        onProgress: (p: SyncProgress) => {
          this.status.progress = p;
          this.updateStatusBar();
          if (progressNotice) {
            progressNotice.setMessage(formatNotice(p));
          }
        },
      });
      progressNotice?.hide();
      progressNotice = null;
      this.status.lastStatus = res.status;
      this.status.lastChangesCount = res.appliedCount;
      this.status.lastConflictCount = res.conflictsCreated.length;
      this.status.lastError = res.errorMessage ?? null;
      this.status.lastFailedFiles = res.failedActions.map((fa) => ({
        path: fa.action.path,
        error: fa.error,
      }));

      if (res.status === "needs-confirmation" && res.plan) {
        new SyncPreviewModal(this.app, res.plan, async () => {
          await this.runSyncInteractive(true, source);
        }).open();
        return;
      }

      if (res.status === "success") {
        this.settings.initialSyncCompleted = true;
        this.status.lastSuccessfulSyncAt = res.lastSuccessfulSyncAt ?? Date.now();
        await this.saveSettings();
        this.notify(
          `GDrive (${source}) finished: ${res.appliedCount} applied, ${res.conflictsCreated.length} conflicts.`
        );
      } else if (res.status === "cancelled") {
        await this.saveSettings();
        this.notify(`GDrive (${source}) cancelled (${res.appliedCount} saved).`);
      } else if (res.status === "halted") {
        await this.saveSettings();
        this.notify(`GDrive (${source}) halted (safety): ${res.errorMessage}`, 12000);
      } else if (res.status === "busy") {
        this.notify(`New command ${source} stops because GDrive Direct Sync is already running!`);
      } else {
        await this.saveSettings();
        this.notify(`GDrive (${source}) error: ${res.errorMessage} (${res.appliedCount} saved)`, 10000);
      }
    } finally {
      progressNotice?.hide();
      this.status.syncing = false;
      this.syncAbortController = null;
      this.updateStatusBar();
    }
  }
}
