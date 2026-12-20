# GDrive Direct Sync for Obsidian

Standalone, Android-first two-way Google Drive sync plugin for Obsidian — **no Termux, no WebDAV bridge, no USB cable, no always-on PC, and no Node.js/Electron imports on mobile**.

پلاگین مستقل سینک دوطرفهٔ Obsidian Vault با Google Drive (Android-first) — **بدون نیاز به Termux، پل WebDAV، کابل USB، کامپیوتر روشن یا وابستگی Node.js/Electron روی موبایل**.

- [English Documentation](#english)
- [مستندات کامل فارسی](#persian)

---

<a id="english"></a>

## English

### Overview
`GDrive Direct Sync` connects Obsidian directly to Google Drive using the **official Google OAuth 2.0 Device Authorization Grant** (`https://oauth2.googleapis.com/device/code`) and the minimal **`https://www.googleapis.com/auth/drive.file`** scope.

Why **Device Flow** instead of `obsidian://` redirects or WebView logins?
- Google **Web Application** clients reject custom URI schemes such as `obsidian://`.
- Google **Desktop** clients rely on loopback (`http://127.0.0.1:<port>`), which Google blocks on Android mobile and Obsidian Mobile has no Node.js HTTP server.
- Google **Android** clients require owning the `md.obsidian` package signing SHA-1.
- Google **Device Flow** (`TVs and Limited Input devices`) is **officially supported** with `drive.file`, opens the **system browser** (never an embedded WebView), requires **no backend server**, and works identically on Android and Desktop.

> **Important `drive.file` scope note:** `drive.file` only grants access to files and folders created or explicitly opened by the **same OAuth client/project**. Create a new clean folder (e.g., `Obsidian-Vault-Sync`) from inside the plugin so it owns access cleanly.

### Key Features
- **Fast Two-Way Sync Engine** (`src/core/sync-engine.ts`):
  - Single-request flat Drive listing (`pageSize=1000`) with in-memory folder tree reconstruction.
  - `mtimeMs + size` local fast-path (skips reading & hashing unchanged files on subsequent syncs).
  - Pure-JS RFC 1321 **MD5** matching against Drive `md5Checksum` for zero-download first-run previews.
  - Bounded parallel worker pool (`concurrency: 1–6`, default `4`).
  - **Incremental checkpointing** every 10 files + clean **Cancel & Resume** via `AbortController`.
- **Resumable Uploads for Large Files** (`> 2 MB`):
  - Uses Google Drive's official `uploadType=resumable` protocol in `2 MB` chunks with `308 Resume Incomplete` recovery.
- **Data Safety First**:
  - Stable `path ↔ driveId` index — editing a file updates the same Drive ID instead of creating duplicates.
  - Rename/move detection preserves existing Drive IDs.
  - Duplicate remote filenames, ambiguous IDs, incomplete listings, `403`/`404`, and suspicious empty remote listings **halt safely** (never treated as deletions).
  - Mass-deletion guard with preview & confirmation; **Trash only** (permanent deletion is forbidden).
  - **First-run preview**: empty local vault defaults to pull-first; non-empty vault + non-empty Drive shows a merge confirmation plan.
  - **Conflict handling**: default **`conflict-copy`** preserves both versions (`<name> (conflict <device> <timestamp>).ext`); optional `newest-wins` keeps a backup copy when `keepBackupOnNewestWins` is enabled.
  - **Single-flight mutex** prevents concurrent sync runs; automatic retry with exponential backoff + `401` token refresh.
- **Mobile-First UX & Scheduling**:
  - Non-blocking bottom status bar (`GDrive: 12/45 (27%)`) — click to view live modal or cancel; auto-closes when finished.
  - Dual live progress bars inside Settings (top and right below sync buttons for narrow mobile screens).
  - Circular animated ribbon icon (`rotate-ccw` idle, spinning `refresh-cw` while syncing).
  - Configurable **startup delay**, **periodic foreground interval**, and **save-debounce** triggers.
  - Sync direction modes: `both`, `push-only`, `pull-only`.
  - Built-in **Failed Files** viewer, **Conflict Files** viewer, and safe **Rebuild Local Index** tool.
  - Full UTF-8 / Unicode NFC support for nested RTL/Persian paths and binary attachments.

### Security Model
- **Zero tokens in synced files:** OAuth tokens and optional `clientSecret` live in `DeviceLocalSecretStore` (device-local app storage, **never** written into `data.json` or inside the Vault).
- **Safe default exclusions (`src/core/filters.ts`):**
  - Always excluded: `.git`, `.trash`, `.DS_Store`, `Thumbs.db`, `node_modules`, `_debug_*`, `tokens.json`, `credentials.json`, `client_secret.json`, `.env`, `.obsidian/workspace*.json`, `.obsidian/plugin-backups/`, `.obsidian/cache`, `.obsidian/plugins/remotely-save/data.json`, `.obsidian/plugins/gdrive-direct-sync/data.json`.
  - Opt-in toggles: `syncSettings`, `syncBookmarks`, `syncUserKeystoreFiles` (`.jks`, `keystore.properties`, etc.), and `syncPluginDataFiles` (other plugins' `data.json` — warns that some plugins may store API keys/sessions).
  - User-configurable `extraExcludes` (defaults to `.ticktick/cache, .ticktick/backups`).
- **Zero Node.js/Electron imports in mobile bundle** (verified automatically by `npm run verify:mobile`).

> Note: Device-local WebView `localStorage` keeps tokens out of the Vault and Git, but is not hardware-backed OS Keystore/DPAPI encryption.

### Google Cloud Setup (One Time)
1. Open [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Go to **APIs & Services → Library** and enable **Google Drive API**.
3. Go to **APIs & Services → OAuth consent screen**:
   - Choose **External** (or Internal for Workspace).
   - While in **Testing** mode, add your Google email under **Test users**.
4. Go to **APIs & Services → Credentials → + Create Credentials → OAuth client ID**.
5. Select **Application type: `TVs and Limited Input devices`**, name it (e.g. `Obsidian Sync`), and click **Create**.
6. Copy the generated **`Client ID`** (and **`Client secret`** if shown). **Never commit or share your client secret.**

### Installation (Android & Desktop)
1. Build or download the release files: `main.js`, `manifest.json`, `styles.css`.
2. Copy them into `<YourVault>/.obsidian/plugins/gdrive-direct-sync/`.
3. Restart Obsidian → **Settings → Community plugins** → enable **GDrive Direct Sync**.
4. Open **Settings → GDrive Direct Sync**:
   - Enter your `Client ID` (and optional `Client secret` locally).
   - Click **Sign in with Google**, enter the displayed one-time code in your system browser (`https://www.google.com/device`), and approve.
   - On your **first device**: click **Create `Obsidian-Vault-Sync` folder** → click **Preview** → confirm first upload.
   - On **additional devices**: sign in with the same client credentials → paste the same **Folder ID** → click **Preview** → confirm sync.

### Development & Tests
```bash
npm install
npm test              # Runs unit tests (Node native --test)
npm run check         # TypeScript strict typecheck (tsc --noEmit)
npm run build         # Bundles main.js for browser/mobile (esbuild)
npm run verify:mobile # Ensures zero Node.js/Electron imports in main.js
```

Read-only vault audit helper:
```bash
node --experimental-strip-types scripts/audit-vault.mjs "/path/to/your/vault"
```

### Platform Verification Matrix

| Platform | Status | Notes |
|---|---|---|
| Unit tests (`FakeDriveClient`) | **PASS (20/20)** | Uploads, same-ID updates, duplicates, renames, conflicts, mass-delete guard, 401 refresh, retry dedup, clock-skew, progress/cancel/resume, direction filter, MD5 zero-download preview, resumable upload |
| **Android 14** (Obsidian `1.15.1`) | **Verified** | Real device OAuth Device Flow, UTF-8 Persian nested paths, round-trip sync, zero tokens in `data.json` |
| **Windows 11** (Obsidian `1.15.1`) | **Verified** | Fresh vault OAuth, pull-first, 620-file live vault upload (incl. 7–9 MB SVGs), round-trip with Android |
| **macOS / iOS / Linux** | **Untested** | Not claimed as supported until verified on real devices |

### Project Structure
```text
src/
  types.ts                 # Shared models, config defaults, interfaces
  core/
    sync-engine.ts         # Platform-agnostic sync planner & concurrent executor
    filters.ts             # Exclusion & secret-safety rules
    hash.ts                # Web Crypto SHA-256, NFC path normalization, conflict naming
    md5.ts                 # Pure-JS RFC 1321 MD5 for zero-download Drive matching
    retry.ts               # Error classification & exponential backoff with 401 refresh
  drive/
    drive-client.ts        # Google Drive REST v3 (flat listing, resumable upload, trash)
  auth/
    auth-provider.ts       # Official Google OAuth 2.0 Device Flow + PKCE helpers
    token-store.ts         # Device-local SecretStore (never written to data.json)
  obsidian/
    main.ts                # Plugin entry, ribbon icon, live status bar, scheduling
    settings-tab.ts        # Settings UI, progress widgets, modals (device code, preview, conflicts, errors)
    vault-adapter.ts       # Official Obsidian Vault/adapter & requestUrl HTTP sender
scripts/
  verify-no-node-imports.mjs
  audit-vault.mjs
test/
  sync-engine.test.ts
  drive-client.test.ts
```

### Migration & Rollback Best Practices
1. Take a full dated offline backup of your Vault before migrating.
2. Run `audit-vault.mjs` to review included/excluded files and large caches.
3. Disable any previous sync plugin (e.g., Remotely Save) without deleting its folder so you can roll back instantly by restoring `community-plugins.json`.
4. Seed a **new** Drive folder from your primary device first, then connect secondary devices after previewing.

### License
[MIT](./LICENSE)

---

<a id="persian"></a>

## مستندات کامل فارسی

### معرفی
**GDrive Direct Sync** یک پلاگین مستقل Obsidian برای سینک دوطرفهٔ Vault با Google Drive است — **بدون نیاز به Termux، پل WebDAV، کابل USB، کامپیوتر روشن یا اشتراک پولی**.

چرا از **OAuth 2.0 Device Authorization Grant** (`TVs and Limited Input devices`) با scope حداقلی **`drive.file`** استفاده شده است؟
- کلاینت **Web Application** گوگل آدرس بازگشت `obsidian://` را قبول نمی‌کند.
- کلاینت **Desktop** از `http://127.0.0.1` استفاده می‌کند که گوگل آن را روی Android مجاز نمی‌داند و Obsidian Mobile سرور Node.js ندارد.
- کلاینت **Android** نیازمند مالکیت امضای اپ `md.obsidian` است.
- **Device Flow** کاملاً رسمی است، مرورگر سیستم را باز می‌کند (نه WebView)، به هیچ سرور واسطی نیاز ندارد و یکسان روی Android و دسکتاپ کار می‌کند.

> **نکتهٔ مهم دربارهٔ `drive.file`:** این مجوز فقط فایل‌ها و پوشه‌هایی را می‌بیند که توسط **همان پروژه/کلاینت OAuth** ساخته یا باز شده‌اند. برای همین بهتر است پوشهٔ جدید و تمیزی مثل `Obsidian-Vault-Sync` را از داخل خود پلاگین بسازید.

### امکانات کلیدی
- **سرعت بالا و مصرف کم اینترنت:**
  - دریافت یک‌بارهٔ فهرست Drive (`pageSize=1000`) و ساخت درخت پوشه‌ها در حافظه.
  - مسیر سریع `mtimeMs + size` (در سینک‌های بعدی، فایل‌های بدون تغییر اصلاً از دیسک خوانده یا هش نمی‌شوند).
  - مقایسهٔ محلی با **MD5 خالص جاوااسکریپت** در پیش‌نمایش اولیه (صفر دانلود شبکه).
  - آپلود/دانلود موازی قابل تنظیم (`concurrency: 1–6`، پیش‌فرض `4`).
  - **آپلود قطعه‌ای (`Resumable Upload`)** برای فایل‌های بالای ۲ مگابایت با ادامه از آخرین بایت تأییدشده (`308`).
  - ذخیرهٔ **Checkpoint هر ۱۰ فایل** + دکمهٔ **توقف و ادامه** بدون آپلود تکراری.
- **محافظت از داده:**
  - ثبت دقیق `path ↔ driveId` (ویرایش فایل همان شناسه را آپدیت می‌کند و فایل همنام نمی‌سازد).
  - تشخیص تغییر نام و انتقال پوشه با حفظ `driveId`.
  - توقف امن روی فایل همنام، شناسهٔ مبهم، فهرست ناقص، خطای `403`/`404` یا خالی‌شدن مشکوک Drive.
  - محافظ حذف انبوه با پیش‌نمایش و تأیید؛ **حذف فقط از طریق Trash** (حذف دائمی ممنوع).
  - پیش‌فرض تعارض: ساخت نسخهٔ قابل بازیابی `(conflict ...)`؛ گزینهٔ اختیاری `newest-wins` همراه با بکاپ نسخهٔ مغلوب.
- **تجربهٔ کاربری موبایل و زمان‌بندی:**
  - نمایشگر غیرمزاحم در نوار وضعیت پایین صفحه (`GDrive: 12/45 (27%)`) که با کلیک، وضعیت زنده/توقف را نشان می‌دهد و پس از پایان خودکار بسته می‌شود.
  - نوار پیشرفت زنده داخل صفحهٔ تنظیمات (هم بالا و هم دقیقاً زیر دکمه‌های سینک برای گوشی).
  - آیکون چرخان دایره‌ای (`rotate-ccw` بیکار، `refresh-cw` چرخان هنگام سینک).
  - زمان‌بندی قابل تنظیم: هنگام بازکردن Obsidian، دوره‌ای هر چند دقیقه و پس از ذخیره/ویرایش یادداشت.
  - جهت سینک: دوطرفه، فقط ارسال (`push-only`) و فقط دریافت (`pull-only`).
  - ابزارهای نمایش فایل‌های ناموفق، نمایش فایل‌های تعارض و بازسازی ایمن شاخص محلی.
  - پشتیبانی کامل از مسیرها و نام‌های فارسی (Unicode NFC) و فایل‌های ضمیمهٔ باینری.

### امنیت و حریم خصوصی
- **صفر توکن در فایل‌های سینک‌شده:** توکن‌های OAuth و `clientSecret` فقط در `DeviceLocalSecretStore` (حافظهٔ محلی دستگاه) نگهداری می‌شوند و **هرگز** در `data.json` یا داخل Vault نوشته نمی‌شوند.
- **استثناهای ایمن پیش‌فرض:** `.git`، `.trash`، `_debug_*`، `tokens.json`، `credentials.json`، `client_secret.json`، `.env`، `.obsidian/workspace*.json`، `.obsidian/plugin-backups/`، `.obsidian/cache`، `remotely-save/data.json` و `gdrive-direct-sync/data.json`.
- گزینه‌های اختیاری (opt-in): `syncSettings`، `syncBookmarks`، `syncUserKeystoreFiles` (فایل‌های `.jks` و `keystore.properties`) و `syncPluginDataFiles` (فایل `data.json` پلاگین‌های دیگر — با هشدار وجود کلید/توکن).
- **صفر import از Node.js یا Electron** در باندل موبایل (`npm run verify:mobile`).

### راه‌اندازی یک‌بارهٔ Google Cloud
1. وارد [Google Cloud Console](https://console.cloud.google.com/) شوید و یک پروژه بسازید یا پروژهٔ فعلی را انتخاب کنید.
2. از **APIs & Services → Library** گزینهٔ **Google Drive API** را فعال کنید.
3. در **OAuth consent screen** (اگر حالت Testing است) ایمیل خودتان را به **Test users** اضافه کنید.
4. از **Credentials → + Create Credentials → OAuth client ID** یک کلاینت از نوع **`TVs and Limited Input devices`** بسازید.
5. `Client ID` و `Client secret` را فقط داخل دستگاه‌های خودتان استفاده کنید (**هرگز در چت یا Git قرار ندهید**).

### نصب روی Android و Windows
1. فایل‌های `main.js`، `manifest.json` و `styles.css` را در مسیر `<Vault>/.obsidian/plugins/gdrive-direct-sync/` کپی کنید.
2. Obsidian را ببندید و باز کنید و در **Settings → Community plugins** پلاگین **GDrive Direct Sync** را فعال کنید.
3. در تنظیمات پلاگین `Client ID` (و در صورت نیاز `Client secret`) را وارد کنید، روی **شروع ورود گوگل** بزنید و کد نمایش‌داده‌شده را در مرورگر سیستم (`https://www.google.com/device`) تأیید کنید.
4. روی **دستگاه اول:** دکمهٔ ساخت پوشهٔ `Obsidian-Vault-Sync` → **پیش‌نمایش تغییرات** → **تأیید و اجرای سینک**.
5. روی **دستگاه‌های بعدی:** ورود با همان مشخصات → واردکردن همان **Folder ID** → **پیش‌نمایش تغییرات** → **تأیید و اجرای سینک**.

### دستورهای ساخت، تست و ممیزی
```bash
npm install
npm test
npm run check
npm run build
npm run verify:mobile
node --experimental-strip-types scripts/audit-vault.mjs "/path/to/your/vault"
```

### وضعیت تست روی پلتفرم‌ها

| پلتفرم | وضعیت |
|---|---|
| تست‌های واحد (`FakeDriveClient`) | **پاس (۲۰/۲۰)** |
| **Android 14** (Obsidian `1.15.1`) | **تأییدشده روی دستگاه واقعی** |
| **Windows 11** (Obsidian `1.15.1`) | **تأییدشده روی دستگاه واقعی (۶۲۰ فایل)** |
| **macOS / iOS / Linux** | **تست‌نشده** |

### برنامهٔ انتقال امن و بازگشت (Rollback)
1. قبل از مهاجرت، از کل Vault یک بکاپ آفلاین تاریخ‌دار بگیرید.
2. با `audit-vault.mjs` فایل‌های مشمول و پوشه‌های سنگین/کش را بررسی کنید.
3. پلاگین سینک قبلی را فقط از `community-plugins.json` غیرفعال کنید (فایل‌هایش و پوشهٔ قدیمی Drive را حذف نکنید تا هر لحظه قابل بازگشت باشد).
4. ابتدا با یک دستگاه پوشهٔ جدید Drive را پر کنید و سپس دستگاه دوم را با پیش‌نمایش متصل کنید.

### مجوز
[MIT](./LICENSE)
