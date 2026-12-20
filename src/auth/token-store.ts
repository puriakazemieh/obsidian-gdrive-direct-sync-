import type { AuthTokens, OAuthClientConfig } from "../types.ts";

/**
 * Storage interface strictly separated from synced plugin data.json.
 * OAuth tokens and optional client secrets MUST NEVER be written into the Vault directory
 * or any file that gets synchronized to Google Drive.
 */
export interface SecretStore {
  getTokens(): AuthTokens | null;
  setTokens(tokens: AuthTokens | null): void;
  getClientConfig(): OAuthClientConfig | null;
  setClientConfig(config: OAuthClientConfig | null): void;
  clearAll(): void;
}

const TOKENS_KEY = "gdrive-direct-sync:tokens:v1";
const CLIENT_KEY = "gdrive-direct-sync:oauth-client:v1";

/**
 * Uses Obsidian's device-local app storage (window.localStorage scoped to app/vault),
 * which lives inside Electron/Android WebView app storage — NOT inside the synced Vault files.
 *
 * Security note: This prevents accidental sync/leakage into Git/Drive/Vault.
 * On Android/Desktop, true OS Keystore/DPAPI/Keychain encryption requires either
 * a small native helper or Obsidian's future SecretStorage API.
 */
export class DeviceLocalSecretStore implements SecretStore {
  private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;

  constructor(storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
    this.storage = storage ?? globalThis.localStorage;
  }

  getTokens(): AuthTokens | null {
    try {
      const raw = this.storage.getItem(TOKENS_KEY);
      if (!raw) return null;
      return JSON.parse(raw) as AuthTokens;
    } catch {
      return null;
    }
  }

  setTokens(tokens: AuthTokens | null): void {
    if (!tokens) {
      this.storage.removeItem(TOKENS_KEY);
      return;
    }
    this.storage.setItem(TOKENS_KEY, JSON.stringify(tokens));
  }

  getClientConfig(): OAuthClientConfig | null {
    try {
      const raw = this.storage.getItem(CLIENT_KEY);
      if (!raw) return null;
      return JSON.parse(raw) as OAuthClientConfig;
    } catch {
      return null;
    }
  }

  setClientConfig(config: OAuthClientConfig | null): void {
    if (!config) {
      this.storage.removeItem(CLIENT_KEY);
      return;
    }
    this.storage.setItem(CLIENT_KEY, JSON.stringify(config));
  }

  clearAll(): void {
    this.storage.removeItem(TOKENS_KEY);
    this.storage.removeItem(CLIENT_KEY);
  }
}
