import test from "node:test";
import assert from "node:assert/strict";
import { refreshLongLivedToken, ThreadsApiError, ThreadsClient } from "./threads-api.js";

type Seen = { url: URL; method: string; body: URLSearchParams | undefined };

function fakeFetch(responses: unknown[]): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    seen.push({ url: new URL(String(input)), method: init?.method ?? "GET", body: init?.body as URLSearchParams | undefined });
    const next = responses.shift();
    const status = (next as { __status?: number })?.__status ?? 200;
    return new Response(JSON.stringify(next ?? {}), { status });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const noSleep = async () => {};

test("listOwnPosts follows paging and sends since as unix seconds", async () => {
  const { fetchImpl, seen } = fakeFetch([
    { data: [{ id: "1" }], paging: { next: "https://graph.threads.com/v1.0/me/threads?after=abc" } },
    { data: [{ id: "2" }] }
  ]);
  const client = new ThreadsClient("secret-token", undefined, fetchImpl, noSleep);
  const posts = await client.listOwnPosts({ since: new Date("2026-12-12T00:00:00Z") });
  assert.deepEqual(posts.map((post) => post.id), ["1", "2"]);
  assert.equal(seen[0]!.url.searchParams.get("since"), "1797033600");
  assert.equal(seen[1]!.url.searchParams.get("after"), "abc");
  assert.equal(seen[1]!.url.searchParams.get("access_token"), "secret-token");
});

test("createContainer posts form fields and the token in the body, not the URL", async () => {
  const { fetchImpl, seen } = fakeFetch([{ id: "c1" }]);
  const client = new ThreadsClient("secret-token", undefined, fetchImpl, noSleep);
  const id = await client.createContainer({ media_type: "CAROUSEL", text: "Hi", children: ["a", "b"], topic_tag: "AI" });
  assert.equal(id, "c1");
  assert.equal(seen[0]!.method, "POST");
  assert.equal(seen[0]!.url.search, "");
  assert.equal(seen[0]!.body!.get("children"), "a,b");
  assert.equal(seen[0]!.body!.get("access_token"), "secret-token");
});

test("API errors carry Meta's message but never the token", async () => {
  const { fetchImpl } = fakeFetch([{ __status: 400, error: { message: "Invalid parameter", code: 100 } }]);
  const client = new ThreadsClient("secret-token", undefined, fetchImpl, noSleep);
  await assert.rejects(client.publish("c1"), (error: unknown) => {
    assert.ok(error instanceof ThreadsApiError);
    assert.match(error.message, /Invalid parameter/);
    assert.doesNotMatch(error.message, /secret-token/);
    assert.equal(error.code, 100);
    return true;
  });
});

test("waitForContainer polls until FINISHED and fails on ERROR", async () => {
  const ok = fakeFetch([{ status: "IN_PROGRESS" }, { status: "FINISHED" }]);
  await new ThreadsClient("t", undefined, ok.fetchImpl, noSleep).waitForContainer("c1");
  assert.equal(ok.seen.length, 2);

  const bad = fakeFetch([{ status: "ERROR", error_message: "Media download failed" }]);
  await assert.rejects(new ThreadsClient("t", undefined, bad.fetchImpl, noSleep).waitForContainer("c1"), /Media download failed/);
});

test("refreshLongLivedToken calls the refresh endpoint on the API origin", async () => {
  const { fetchImpl, seen } = fakeFetch([{ access_token: "new", expires_in: 5184000 }]);
  const result = await refreshLongLivedToken("old", undefined, fetchImpl);
  assert.equal(result.access_token, "new");
  assert.equal(seen[0]!.url.origin + seen[0]!.url.pathname, "https://graph.threads.com/refresh_access_token");
  assert.equal(seen[0]!.url.searchParams.get("grant_type"), "th_refresh_token");
});
