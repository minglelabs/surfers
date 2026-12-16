// Threads tokens last 60 days and can be refreshed. The refreshed token is kept in the state
// file, encrypted with AES-256-GCM under CROSSPOST_STATE_KEY (a random repository secret), so
// the repository secrets never need to be rewritten.

import crypto from "node:crypto";
import type { CrosspostState, TokenAccount } from "./state.js";

const REFRESH_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

export type StoredToken = {
  /** Fingerprint of the repository secret this token descends from. A new secret starts over. */
  seed: string;
  cipher: string;
  refreshedAt: string;
};

export function fingerprint(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export function encryptToken(token: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

export function decryptToken(blob: string, key: Buffer): string {
  const raw = Buffer.from(blob, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

export function parseStateKey(value: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error("CROSSPOST_STATE_KEY must be 32 random bytes in base64.");
  }
  return key;
}

/**
 * Returns the newest usable token for an account and refreshes it once a week.
 * Without a key, the repository secret is used as is and nothing is stored.
 */
export async function resolveToken(options: {
  account: TokenAccount;
  secretToken: string;
  state: CrosspostState;
  key: Buffer | undefined;
  now: Date;
  refresh: (token: string) => Promise<{ access_token: string }>;
  log?: (message: string) => void;
}): Promise<string> {
  const { account, secretToken, state, key, now, refresh } = options;
  const log = options.log ?? (() => {});
  if (!key) {
    return secretToken;
  }

  const seed = fingerprint(secretToken);
  const stored = state.tokens?.[account];
  let token = secretToken;
  let refreshedAt = now;
  if (stored && stored.seed === seed) {
    try {
      token = decryptToken(stored.cipher, key);
      refreshedAt = new Date(stored.refreshedAt);
    } catch {
      log(`${account}: stored token could not be decrypted (new key?), starting from the repository secret.`);
    }
  }

  if (now.getTime() - refreshedAt.getTime() >= REFRESH_EVERY_MS) {
    try {
      token = (await refresh(token)).access_token;
      refreshedAt = now;
      log(`${account}: token refreshed for another 60 days.`);
    } catch (error) {
      log(`${account}: token refresh failed, using the current token: ${error instanceof Error ? error.message : error}`);
    }
  }

  state.tokens = { ...state.tokens, [account]: { seed, cipher: encryptToken(token, key), refreshedAt: refreshedAt.toISOString() } };
  return token;
}
