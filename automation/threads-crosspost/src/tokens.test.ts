import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { newState } from "./state.js";
import { decryptToken, encryptToken, resolveToken } from "./tokens.js";

const key = crypto.randomBytes(32);
const day = 24 * 60 * 60 * 1000;
const start = new Date("2026-12-12T00:00:00Z");

function refresher() {
  const calls: string[] = [];
  return {
    calls,
    refresh: async (token: string) => {
      calls.push(token);
      return { access_token: `${token}+r` };
    }
  };
}

test("tokens round-trip through encryption and never appear in plain text", () => {
  const blob = encryptToken("THAA-secret", key);
  assert.doesNotMatch(blob, /secret/);
  assert.equal(decryptToken(blob, key), "THAA-secret");
  assert.throws(() => decryptToken(blob, crypto.randomBytes(32)));
});

test("the secret is used first, refreshed after a week, and the refreshed token is reused", async () => {
  const state = newState(start);
  const { calls, refresh } = refresher();
  const resolve = (now: Date) => resolveToken({ account: "ko", secretToken: "seed", state, key, now, refresh });

  assert.equal(await resolve(start), "seed");
  assert.equal(await resolve(new Date(start.getTime() + 3 * day)), "seed");
  assert.equal(calls.length, 0);

  assert.equal(await resolve(new Date(start.getTime() + 8 * day)), "seed+r");
  assert.equal(await resolve(new Date(start.getTime() + 9 * day)), "seed+r");
  assert.deepEqual(calls, ["seed"]);
  assert.doesNotMatch(JSON.stringify(state), /seed\+r/);
});

test("a new repository secret replaces the stored token", async () => {
  const state = newState(start);
  const { refresh } = refresher();
  await resolveToken({ account: "en", secretToken: "old", state, key, now: start, refresh });
  await resolveToken({ account: "en", secretToken: "old", state, key, now: new Date(start.getTime() + 8 * day), refresh });
  const value = await resolveToken({ account: "en", secretToken: "new", state, key, now: new Date(start.getTime() + 9 * day), refresh });
  assert.equal(value, "new");
});

test("a failed refresh keeps the current token; no key means no storage", async () => {
  const state = newState(start);
  const failing = async () => {
    throw new Error("expired");
  };
  await resolveToken({ account: "ko", secretToken: "seed", state, key, now: start, refresh: failing });
  const value = await resolveToken({ account: "ko", secretToken: "seed", state, key, now: new Date(start.getTime() + 8 * day), refresh: failing });
  assert.equal(value, "seed");

  const plain = newState(start);
  assert.equal(await resolveToken({ account: "ko", secretToken: "seed", state: plain, key: undefined, now: start, refresh: failing }), "seed");
  assert.equal(plain.tokens, undefined);
});
