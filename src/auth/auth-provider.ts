import type { AuthTokens, OAuthClientConfig } from "../types.ts";
import { DRIVE_FILE_SCOPE } from "../types.ts";
import type { HttpSender } from "../drive/drive-client.ts";

export interface DeviceCodeStartResult {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Generates RFC 7636 PKCE verifier/challenge and CSRF state using pure Web Crypto.
 * Used when an optional HTTPS redirect relay is approved and enabled.
 */
export async function generatePkcePair(): Promise<PkcePair> {
  const verifierBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(verifierBytes);
  const codeVerifier = toBase64Url(verifierBytes);

  const stateBytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(stateBytes);
  const state = toBase64Url(stateBytes);

  const encoded = new TextEncoder().encode(codeVerifier);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  const codeChallenge = toBase64Url(new Uint8Array(digest));

  return { codeVerifier, codeChallenge, state };
}

/**
 * Official Google OAuth 2.0 Device Authorization Grant provider.
 * Works on Android AND Desktop inside Obsidian with NO WebView login, NO loopback hack,
 * NO Termux, and NO backend server. Supports the minimal `drive.file` scope.
 */
function normalizeClientId(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .trim();
}

export class GoogleDeviceFlowAuthProvider {
  private readonly send: HttpSender;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: { send: HttpSender; sleep?: (ms: number) => Promise<void> }) {
    this.send = opts.send;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async startDeviceAuthorization(config: OAuthClientConfig): Promise<DeviceCodeStartResult> {
    const scope = config.scope || DRIVE_FILE_SCOPE;
    const body = new URLSearchParams({
      client_id: normalizeClientId(config.clientId),
      scope,
    }).toString();

    const res = await this.send({
      url: "https://oauth2.googleapis.com/device/code",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });

    const data = res.json<{
      device_code?: string;
      user_code?: string;
      verification_url?: string;
      expires_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
    }>();

    if (res.status < 200 || res.status >= 300 || !data.device_code || !data.user_code || !data.verification_url) {
      throw new Error(
        `Google Device Authorization failed (${res.status}): ${data.error ?? "unknown_error"} ${data.error_description ?? ""}`.trim()
      );
    }

    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUrl: data.verification_url,
      expiresInSeconds: data.expires_in ?? 1800,
      intervalSeconds: Math.max(5, data.interval ?? 5),
    };
  }

  async pollForTokens(
    config: OAuthClientConfig,
    start: DeviceCodeStartResult,
    signal?: AbortSignal
  ): Promise<AuthTokens> {
    const deadline = Date.now() + start.expiresInSeconds * 1000;
    let intervalMs = Math.max(5000, start.intervalSeconds * 1000);

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new Error("Authorization cancelled by user.");
      }

      await this.sleep(intervalMs);

      const params = new URLSearchParams({
        client_id: normalizeClientId(config.clientId),
        device_code: start.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      });
      if (config.clientSecret?.trim()) {
        params.set("client_secret", config.clientSecret.trim());
      }

      const res = await this.send({
        url: "https://oauth2.googleapis.com/token",
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });

      const data = res.json<{
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
        token_type?: string;
        error?: string;
        error_description?: string;
      }>();

      if (res.status >= 200 && res.status < 300 && data.access_token) {
        return {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
          scope: data.scope ?? config.scope,
          tokenType: data.token_type ?? "Bearer",
        };
      }

      if (data.error === "authorization_pending") {
        continue;
      }
      if (data.error === "slow_down") {
        intervalMs += 5000;
        continue;
      }
      throw new Error(
        `Token polling failed (${res.status}): ${data.error ?? "unknown_error"} ${data.error_description ?? ""}`.trim()
      );
    }

    throw new Error("Device authorization code expired before approval.");
  }

  async refreshAccessToken(config: OAuthClientConfig, refreshToken: string): Promise<AuthTokens> {
    const params = new URLSearchParams({
      client_id: normalizeClientId(config.clientId),
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });
    if (config.clientSecret?.trim()) {
      params.set("client_secret", config.clientSecret.trim());
    }

    const res = await this.send({
      url: "https://oauth2.googleapis.com/token",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });

    const data = res.json<{
      access_token?: string;
      expires_in?: number;
      scope?: string;
      token_type?: string;
      error?: string;
      error_description?: string;
    }>();

    if (res.status < 200 || res.status >= 300 || !data.access_token) {
      throw new Error(
        `Token refresh failed (${res.status}): ${data.error ?? "unknown_error"} ${data.error_description ?? ""}`.trim()
      );
    }

    return {
      accessToken: data.access_token,
      refreshToken,
      expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
      scope: data.scope ?? config.scope,
      tokenType: data.token_type ?? "Bearer",
    };
  }

  async revokeToken(token: string): Promise<void> {
    const params = new URLSearchParams({ token });
    await this.send({
      url: "https://oauth2.googleapis.com/revoke",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
  }
}
