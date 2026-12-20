import { App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import type GDriveDirectSyncPlugin from "./main.ts";
import { DRIVE_FILE_SCOPE, type ConflictPolicy, type SyncDirection, type SyncPlan } from "../types.ts";

export class ScanProgressModal extends Modal {
  private msgEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private fillEl!: HTMLElement;
  private readonly onCancel?: () => void;

  constructor(app: App, title: string, onCancel?: () => void) {
    super(app);
    this.titleEl.setText(title);
    this.onCancel = onCancel;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.msgEl = contentEl.createEl("p", { text: "در حال اسکن فایل‌ها..." });
    const track = contentEl.createEl("div", { cls: "gdrive-sync-progress-track" });
    this.fillEl = track.createEl("div", { cls: "gdrive-sync-progress-fill" });
    this.fillEl.style.width = "10%";
    this.detailEl = contentEl.createEl("p", { text: "" });
    this.detailEl.style.opacity = "0.75";
    this.detailEl.style.fontSize = "0.85em";
    this.detailEl.style.overflowWrap = "anywhere";
    if (this.onCancel) {
      const row = new Setting(contentEl).setClass("gdrive-sync-button-row");
      row.addButton((b) =>
        b.setButtonText("توقف سینک").onClick(() => {
          this.onCancel?.();
          this.msgEl.setText("در حال توقف و ذخیرهٔ پیشرفت...");
        })
      );
    }
  }

  update(completed: number, total: number, currentPath: string, phase?: string, failed = 0): void {
    if (!this.msgEl || !this.fillEl || !this.detailEl) return;
    if (phase === "saving") {
      this.msgEl.setText("در حال ذخیرهٔ شاخص و وضعیت سینک...");
      this.fillEl.style.width = "98%";
      this.detailEl.setText("");
      return;
    }
    if (phase === "syncing" && total > 0) {
      const pct = Math.min(100, Math.round((completed / total) * 100));
      this.msgEl.setText(
        `در حال سینک: ${completed} از ${total} فایل (${pct}%)${failed > 0 ? ` — ناموفق: ${failed}` : ""}`
      );
      this.fillEl.style.width = `${pct}%`;
    } else if (total > 0) {
      const pct = Math.min(100, Math.round((completed / total) * 100));
      this.msgEl.setText(`در حال مقایسه: ${completed} از ${total} فایل (${pct}%)`);
      this.fillEl.style.width = `${pct}%`;
    } else {
      this.msgEl.setText(currentPath === "Google Drive" ? "در حال دریافت فهرست Google Drive..." : "در حال اسکن فایل‌های محلی...");
      this.fillEl.style.width = currentPath === "Google Drive" ? "45%" : "15%";
    }
    this.detailEl.setText(currentPath);
  }
}

export class ConflictFilesModal extends Modal {
  private readonly paths: string[];

  constructor(app: App, paths: string[]) {
    super(app);
    this.paths = paths;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: `نسخه‌های تعارض موجود در Vault (${this.paths.length})` });
    if (this.paths.length === 0) {
      contentEl.createEl("p", { text: "هیچ فایل تعارضی پیدا نشد." });
      return;
    }
    const list = contentEl.createEl("ul");
    list.style.maxHeight = "320px";
    list.style.overflowY = "auto";
    for (const p of this.paths) {
      const li = list.createEl("li");
      const link = li.createEl("a", { text: p });
      link.style.cursor = "pointer";
      link.addEventListener("click", async () => {
        await this.app.workspace.openLinkText(p, "", false);
        this.close();
      });
    }
  }
}

export class FailedFilesModal extends Modal {
  private readonly failedFiles: Array<{ path: string; error: string }>;

  constructor(app: App, failedFiles: Array<{ path: string; error: string }>) {
    super(app);
    this.failedFiles = failedFiles;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: `فایل‌های ناموفق در آخرین سینک (${this.failedFiles.length})` });
    if (this.failedFiles.length === 0) {
      contentEl.createEl("p", { text: "هیچ خطایی ثبت نشده است." });
      return;
    }
    const list = contentEl.createEl("ul");
    list.style.maxHeight = "320px";
    list.style.overflowY = "auto";
    for (const f of this.failedFiles) {
      list.createEl("li", { text: `${f.path} — ${f.error}` });
    }
  }
}

export class DeviceCodeModal extends Modal {
  private readonly userCode: string;
  private readonly verificationUrl: string;
  private readonly onCancel: () => void;

  constructor(app: App, userCode: string, verificationUrl: string, onCancel: () => void) {
    super(app);
    this.userCode = userCode;
    this.verificationUrl = verificationUrl;
    this.onCancel = onCancel;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "تأیید ورود گوگل" });
    contentEl.createEl("p", {
      text: "این کد یک‌بارمصرف را کپی کنید، مرورگر سیستم را باز کنید و پس از واردکردن کد به Obsidian برگردید:",
    });

    const codeBox = contentEl.createEl("div", { text: this.userCode });
    codeBox.style.fontSize = "1.6em";
    codeBox.style.fontWeight = "bold";
    codeBox.style.letterSpacing = "0.08em";
    codeBox.style.textAlign = "center";
    codeBox.style.padding = "12px";
    codeBox.style.margin = "12px 0";
    codeBox.style.borderRadius = "8px";
    codeBox.style.background = "var(--background-secondary)";
    codeBox.style.userSelect = "text";

    const row = new Setting(contentEl);
    row.addButton((b) =>
      b.setButtonText("کپی کد").onClick(async () => {
        try {
          await navigator.clipboard.writeText(this.userCode);
          new Notice("کد در کلیپ‌بورد کپی شد.");
        } catch {
          new Notice("کد را به‌صورت دستی کپی کنید.");
        }
      })
    );
    row.addButton((b) =>
      b
        .setButtonText("باز کردن مرورگر")
        .setCta()
        .onClick(() => {
          window.open(this.verificationUrl, "_blank");
        })
    );
    row.addButton((b) =>
      b.setButtonText("انصراف").onClick(() => {
        this.onCancel();
        this.close();
      })
    );
  }
}

export class SyncPreviewModal extends Modal {
  private readonly plan: SyncPlan;
  private readonly onConfirm: () => Promise<void>;

  constructor(app: App, plan: SyncPlan, onConfirm: () => Promise<void>) {
    super(app);
    this.plan = plan;
    this.onConfirm = onConfirm;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "پیش‌نمایش سینک (Sync Preview)" });

    if (this.plan.confirmationReasons.length > 0) {
      const warn = contentEl.createEl("div");
      warn.style.padding = "8px";
      warn.style.marginBottom = "10px";
      warn.style.border = "1px solid var(--text-warning)";
      for (const r of this.plan.confirmationReasons) {
        warn.createEl("p", { text: `⚠️ ${r}` });
      }
    }

    const s = this.plan.summary;
    contentEl.createEl("p", {
      text: `آپلود: ${s.uploads} | دانلود: ${s.downloads} | انتقال به سطل زباله: ${s.deletes} | تعارض: ${s.conflicts} | تغییر نام: ${s.renames} | بدون تغییر: ${s.unchanged}`,
    });

    const list = contentEl.createEl("ul");
    list.style.maxHeight = "260px";
    list.style.overflowY = "auto";
    const visible = this.plan.actions.filter((a) => a.type !== "skip-unchanged").slice(0, 80);
    for (const a of visible) {
      list.createEl("li", { text: `[${a.type}] ${a.path} — ${a.reason}` });
    }
    if (visible.length === 0) {
      list.createEl("li", { text: "هیچ تغییری برای اعمال وجود ندارد." });
    }

    const btnRow = new Setting(contentEl).setClass("gdrive-sync-button-row");
    btnRow.addButton((b) =>
      b
        .setButtonText("تأیید و اجرای سینک")
        .setCta()
        .onClick(async () => {
          this.close();
          await this.onConfirm();
        })
    );
    btnRow.addButton((b) => b.setButtonText("انصراف").onClick(() => this.close()));
  }
}

export class GDriveSyncSettingTab extends PluginSettingTab {
  private readonly plugin: GDriveDirectSyncPlugin;
  private unsubscribeStatus: (() => void) | null = null;
  private liveBoxes: Array<{
    textEl: HTMLElement;
    trackEl: HTMLElement;
    fillEl: HTMLElement;
    pathEl: HTMLElement;
  }> = [];

  constructor(app: App, plugin: GDriveDirectSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override hide(): void {
    if (this.unsubscribeStatus) {
      this.unsubscribeStatus();
      this.unsubscribeStatus = null;
    }
    this.liveBoxes = [];
  }

  private createLiveProgressWidget(parent: HTMLElement): void {
    const textEl = parent.createEl("p", { text: "" });
    const trackEl = parent.createEl("div", { cls: "gdrive-sync-progress-track" });
    const fillEl = trackEl.createEl("div", { cls: "gdrive-sync-progress-fill" });
    const pathEl = parent.createEl("p", { text: "" });
    pathEl.style.opacity = "0.75";
    pathEl.style.fontSize = "0.85em";
    pathEl.style.overflowWrap = "anywhere";
    this.liveBoxes.push({ textEl, trackEl, fillEl, pathEl });
  }

  private updateLiveStatusBox(): void {
    if (this.liveBoxes.length === 0) return;
    const status = this.plugin.getStatusSnapshot();
    for (const box of this.liveBoxes) {
      if (status.syncing && status.progress) {
        const p = status.progress;
        const pct = p.total > 0 ? Math.round((p.completed / p.total) * 100) : p.phase === "saving" ? 98 : 25;
        box.trackEl.style.display = "block";
        box.fillEl.style.width = `${pct}%`;
        if (p.phase === "saving") {
          box.textEl.setText("در حال ذخیرهٔ شاخص و وضعیت سینک...");
        } else if (p.phase === "syncing" && p.total > 0) {
          box.textEl.setText(
            `در حال سینک: ${p.completed} از ${p.total} فایل (${pct}%)${p.failed > 0 ? ` — ناموفق: ${p.failed}` : ""}`
          );
        } else if (p.total > 0) {
          box.textEl.setText(`در حال مقایسه: ${p.completed} از ${p.total} فایل (${pct}%)`);
        } else {
          box.textEl.setText(
            p.currentPath === "Google Drive" ? "در حال دریافت فهرست Google Drive..." : "در حال اسکن فایل‌ها..."
          );
        }
        box.pathEl.setText(p.currentPath || "");
      } else {
        box.trackEl.style.display = "none";
        box.textEl.setText("");
        box.pathEl.setText("");
      }
    }
  }

  override display(): void {
    this.hide();
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "GDrive Direct Sync" });

    const status = this.plugin.getStatusSnapshot();
    const statusBox = containerEl.createEl("div", { cls: "gdrive-sync-status-box" });
    statusBox.createEl("p", {
      text: `وضعیت اتصال: ${status.connected ? "متصل" : "متصل نیست"} | آخرین سینک موفق: ${
        status.lastSuccessfulSyncAt ? new Date(status.lastSuccessfulSyncAt).toLocaleString() : "هرگز"
      }`,
    });
    statusBox.createEl("p", {
      text: `آخرین نتیجه: ${status.lastStatus} | تغییرات: ${status.lastChangesCount} | تعارض‌ها: ${status.lastConflictCount} | خطاها: ${status.lastFailedFiles.length}`,
    });
    this.createLiveProgressWidget(statusBox);
    this.updateLiveStatusBox();
    this.unsubscribeStatus = this.plugin.onStatusChange(() => this.updateLiveStatusBox());
    if (status.lastError) {
      statusBox.createEl("p", { text: `خطا: ${status.lastError}` });
    }
    if (status.lastFailedFiles.length > 0) {
      new Setting(statusBox).addButton((b) =>
        b
          .setButtonText(`مشاهدهٔ ${status.lastFailedFiles.length} فایل ناموفق`)
          .onClick(() => {
            new FailedFilesModal(this.app, status.lastFailedFiles).open();
          })
      );
    }

    containerEl.createEl("h3", { text: "۱. ورود گوگل (OAuth 2.0 Device Flow — بدون WebView)" });
    containerEl.createEl("p", {
      text: "مجوز و کلید کلاینت فقط در حافظهٔ محلی دستگاه نگهداری می‌شوند و هرگز در data.json یا فایل‌های سینک‌شده نوشته نمی‌شوند.",
    });

    const existingClient = this.plugin.secretStore.getClientConfig();
    let clientIdInput = existingClient?.clientId ?? "";
    let clientSecretInput = existingClient?.clientSecret ?? "";

    new Setting(containerEl)
      .setName("Google OAuth Client ID")
      .setDesc("کلاینت از نوع TV and Limited-Input devices در پروژهٔ Google Cloud شما (با scope حداقل drive.file).")
      .addText((t) =>
        t
          .setPlaceholder("xxxx.apps.googleusercontent.com")
          .setValue(clientIdInput)
          .onChange((v) => {
            clientIdInput = v.trim();
          })
      );

    new Setting(containerEl)
      .setName("Client Secret (اختیاری — فقط دستگاه محلی)")
      .setDesc("فقط در صورت نیاز Google برای کلاینت TV/Limited-Input. هرگز در Vault یا گیت ذخیره نمی‌شود.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("در صورت نیاز")
          .setValue(clientSecretInput)
          .onChange((v) => {
            clientSecretInput = v.trim();
          });
      });

    new Setting(containerEl)
      .setName("اتصال / ورود با مرورگر سیستم")
      .setClass("gdrive-sync-button-row")
      .setDesc("یک کد یک‌بارمصرف نشان می‌دهد و مرورگر سیستم را باز می‌کند؛ پس از تأیید، توکن با scope محدود drive.file دریافت می‌شود.")
      .addButton((b) =>
        b
          .setButtonText(status.connected ? "ورود مجدد" : "شروع ورود گوگل")
          .setCta()
          .onClick(async () => {
            if (!clientIdInput) {
              new Notice("ابتدا Client ID را وارد کنید.");
              return;
            }
            this.plugin.secretStore.setClientConfig({
              clientId: clientIdInput,
              clientSecret: clientSecretInput || undefined,
              scope: DRIVE_FILE_SCOPE,
            });
            await this.plugin.startInteractiveDeviceLogin();
            this.display();
          })
      )
      .addButton((b) =>
        b
          .setButtonText("خروج و لغو دسترسی")
          .onClick(async () => {
            await this.plugin.disconnectAndRevoke();
            this.display();
          })
      );

    containerEl.createEl("h3", { text: "۲. پوشهٔ Google Drive" });

    new Setting(containerEl)
      .setName("شناسهٔ پوشهٔ Drive (Folder ID)")
      .setDesc("برای تست اولیه، شناسهٔ پوشهٔ آزمایشی را وارد کنید یا دکمهٔ ساخت/یافتن پوشهٔ آزمایشی را بزنید.")
      .addText((t) =>
        t
          .setPlaceholder("Folder ID")
          .setValue(this.plugin.settings.remoteFolderId)
          .onChange(async (v) => {
            this.plugin.settings.remoteFolderId = v.trim();
            await this.plugin.saveSettings();
          })
      )
      .addButton((b) =>
        b.setButtonText("تست دسترسی").onClick(async () => {
          await this.plugin.verifyConfiguredFolder();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("ساخت/یافتن پوشهٔ اصلی Vault")
      .setDesc("یک پوشهٔ جدید و تمیز به نام Obsidian-Vault-Sync در Drive می‌سازد (بدون دست‌زدن به پوشه‌های قدیمی).")
      .addButton((b) =>
        b
          .setButtonText("ساخت پوشهٔ Obsidian-Vault-Sync")
          .setCta()
          .onClick(async () => {
            await this.plugin.ensureTestFolder("Obsidian-Vault-Sync");
            this.display();
          })
      );

    new Setting(containerEl)
      .setName("ساخت/یافتن پوشهٔ آزمایشی")
      .setDesc("یک پوشهٔ ایزوله با نام Obsidian-GDrive-Direct-Test در Drive می‌سازد (بدون دست‌زدن به پوشه‌های قدیمی).")
      .addButton((b) =>
        b.setButtonText("ساخت پوشهٔ تست").onClick(async () => {
          await this.plugin.ensureTestFolder("Obsidian-GDrive-Direct-Test");
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("آزمایش خواندن و ویرایش یک Markdown ساختگی")
      .setDesc("روی گوشی واقعی بررسی می‌کند که نوشتن و به‌روزرسانی همان driveId بدون ساخت فایل همنام کار می‌کند.")
      .addButton((b) =>
        b.setButtonText("اجرای تست Markdown").onClick(async () => {
          await this.plugin.runDriveSmokeTest();
          this.display();
        })
      );

    containerEl.createEl("h3", { text: "۳. تنظیمات سینک و محافظت از داده" });

    new Setting(containerEl)
      .setName("رفتار تعارض (Conflict Policy)")
      .setDesc("پیش‌فرض: ساخت نسخهٔ تعارض قابل بازیابی. گزینهٔ جدیدتر فقط با هشدار فعال شود.")
      .addDropdown((d) =>
        d
          .addOption("conflict-copy", "نسخهٔ تعارض قابل بازیابی (پیش‌فرض ایمن)")
          .addOption("newest-wins", "نسخهٔ جدیدتر (هشدار: احتمال بازنویسی)")
          .setValue(this.plugin.settings.conflictPolicy)
          .onChange(async (v) => {
            this.plugin.settings.conflictPolicy = v as ConflictPolicy;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("جهت سینک (Sync Direction)")
      .setDesc("پیش‌فرض: دوطرفه. برای آپلود اولیه یا بکاپ یک‌طرفه می‌توانید موقتاً تغییر دهید.")
      .addDropdown((d) =>
        d
          .addOption("both", "دوطرفه (پیش‌فرض)")
          .addOption("push-only", "فقط ارسال (Local → Drive)")
          .addOption("pull-only", "فقط دریافت (Drive → Local)")
          .setValue(this.plugin.settings.syncDirection)
          .onChange(async (v) => {
            this.plugin.settings.syncDirection = v as SyncDirection;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("تعداد آپلود/دانلود هم‌زمان (Concurrency)")
      .setDesc("پیش‌فرض ۴ (برای سینک اولیه ۳ تا ۴ برابر سریع‌تر است). اگر اینترنت ضعیف است ۲ بگذارید.")
      .addDropdown((d) =>
        d
          .addOption("1", "1 (تک‌به‌تک)")
          .addOption("2", "2")
          .addOption("3", "3")
          .addOption("4", "4 (پیشنهادی)")
          .addOption("6", "6 (سریع)")
          .setValue(String(this.plugin.settings.concurrency))
          .onChange(async (v) => {
            this.plugin.settings.concurrency = Math.max(1, Math.min(6, Number(v) || 4));
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("زمان‌بندی سینک خودکار در پیش‌زمینه (دقیقه)")
      .setDesc("۰ = فقط دستی. وقتی Obsidian بسته است سینک پس‌زمینه تضمین نمی‌شود.")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.autoSyncIntervalMinutes)).onChange(async (v) => {
          const n = Math.max(0, Math.floor(Number(v) || 0));
          this.plugin.settings.autoSyncIntervalMinutes = n;
          await this.plugin.saveSettings();
          this.plugin.restartAutoSyncTimer();
        })
      );

    new Setting(containerEl)
      .setName("سینک خودکار هنگام بازکردن Obsidian (تأخیر به ثانیه)")
      .setDesc("۰ = خاموش. مثلاً ۱۵ یعنی ۱۵ ثانیه بعد از ورود به Obsidian سینک اجرا شود.")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.syncOnStartupDelaySeconds)).onChange(async (v) => {
          this.plugin.settings.syncOnStartupDelaySeconds = Math.max(0, Math.floor(Number(v) || 0));
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("سینک خودکار پس از ذخیره/ویرایش یادداشت (Debounce به ثانیه)")
      .setDesc("۰ = خاموش. مثلاً ۳۰ یعنی ۳۰ ثانیه بعد از آخرین ویرایش سینک اجرا شود.")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.syncOnSaveDebounceSeconds)).onChange(async (v) => {
          this.plugin.settings.syncOnSaveDebounceSeconds = Math.max(0, Math.floor(Number(v) || 0));
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("نمایش اعلان‌ها (Notifications)")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.showNotifications).onChange(async (v) => {
          this.plugin.settings.showNotifications = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("سینک تنظیمات (.obsidian/*.json)")
      .setDesc("حتی در حالت روشن، data.json پلاگین‌ها و workspace.json و فایل‌های حساس مستثنا می‌شوند.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.syncSettings).onChange(async (v) => {
          this.plugin.settings.syncSettings = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("سینک نشانک‌ها (.obsidian/bookmarks.json)")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.syncBookmarks).onChange(async (v) => {
          this.plugin.settings.syncBookmarks = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("اجازهٔ سینک فایل‌های کلید/امضای شخصی (.jks, keystore.properties)")
      .setDesc("به‌صورت پیش‌فرض خاموش است. حتی با روشن‌کردن، توکن‌های OAuth، data.json پلاگین‌های سینک و workspace*.json مستثنا می‌مانند.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.syncUserKeystoreFiles).onChange(async (v) => {
          this.plugin.settings.syncUserKeystoreFiles = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("سینک تنظیمات داخلی پلاگین‌های دیگر (plugins/*/data.json)")
      .setDesc("هشدار: بعضی پلاگین‌ها ممکن است کلید/توکن داخل data.json داشته باشند. remotely-save و gdrive-direct-sync همیشه مستثنا می‌مانند.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.syncPluginDataFiles).onChange(async (v) => {
          this.plugin.settings.syncPluginDataFiles = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("مسیرهای استثناشده (extraExcludes)")
      .setDesc("با کاما جدا کنید (پیش‌فرض: .ticktick/cache, .ticktick/backups).")
      .addText((t) =>
        t
          .setPlaceholder(".ticktick/cache, .ticktick/backups")
          .setValue(this.plugin.settings.extraExcludes.join(", "))
          .onChange(async (v) => {
            this.plugin.settings.extraExcludes = v
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("ابزارهای تعارض و شاخص سینک")
      .setDesc("فایل‌های (conflict ...) را سریع پیدا کنید یا شاخص محلی را بدون حذف هیچ فایلی دوباره بسازید.")
      .setClass("gdrive-sync-button-row")
      .addButton((b) =>
        b.setButtonText("نمایش فایل‌های تعارض").onClick(() => {
          const conflicts = this.app.vault
            .getFiles()
            .filter((f) => f.path.includes("(conflict "))
            .map((f) => f.path);
          new ConflictFilesModal(this.app, conflicts).open();
        })
      )
      .addButton((b) =>
        b.setButtonText("بازسازی شاخص محلی (ایمن)").onClick(async () => {
          await this.plugin.resetLocalIndexOnly();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("اجرای سینک")
      .setClass("gdrive-sync-button-row")
      .addButton((b) =>
        b.setButtonText("پیش‌نمایش تغییرات").onClick(async () => {
          await this.plugin.runPreviewModal();
        })
      )
      .addButton((b) =>
        b
          .setButtonText("اجرای سینک الان")
          .setCta()
          .onClick(async () => {
            await this.plugin.runSyncInteractive(false);
            this.display();
          })
      )
      .addButton((b) =>
        b.setButtonText("توقف سینک").onClick(() => {
          this.plugin.cancelActiveSync();
        })
      );

    const bottomProgressBox = containerEl.createEl("div", { cls: "gdrive-sync-status-box" });
    this.createLiveProgressWidget(bottomProgressBox);
    this.updateLiveStatusBox();
  }
}
