import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCommentary,
  COMMENTARY_LIMIT,
  linkedInMedia,
  mirrorToLinkedIn,
  type LinkedInOptions,
  type LinkedInTarget
} from "./linkedin.js";
import { escapeCommentary, LinkedInClient, type LinkedInPostContent } from "./linkedin-api.js";
import { newState, pruneState, type CrosspostState } from "./state.js";
import type { ThreadsPost } from "./threads-api.js";

const NOW = new Date("2026-12-17T03:00:00Z");
const options: LinkedInOptions = { dryRun: false, minAgeMinutes: 15, maxAgeHours: 24, maxPerRun: 3, maxAttempts: 2 };

function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "+0000");
}

function post(id: string, minutes: number, extra: Partial<ThreadsPost> = {}): ThreadsPost {
  return {
    id,
    media_type: "TEXT_POST",
    media_product_type: "THREADS",
    text: `본문 ${id}`,
    timestamp: minutesAgo(minutes),
    permalink: `https://www.threads.com/@surfers.ai/post/${id}`,
    ...extra
  };
}

function fakeSource(posts: ThreadsPost[], replies: Record<string, string[]> = {}, children: Record<string, object> = {}) {
  return {
    async listOwnPosts() {
      return posts;
    },
    async getMedia<T extends object>(id: string): Promise<T> {
      return (children[id] ?? posts.find((p) => p.id === id)) as T;
    },
    async ownThreadReplies(id: string) {
      return replies[id] ?? [];
    }
  };
}

function fakeLinkedIn(failPost = false) {
  const posts: Array<{ commentary: string; content: LinkedInPostContent }> = [];
  const uploads: string[] = [];
  const target: LinkedInTarget = {
    async uploadImage(bytes) {
      uploads.push(`image:${bytes.toString()}`);
      return `urn:li:image:${uploads.length}`;
    },
    async uploadVideo(bytes) {
      uploads.push(`video:${bytes.toString()}`);
      return `urn:li:video:${uploads.length}`;
    },
    async createPost(commentary, content) {
      if (failPost) throw new Error("LinkedIn API POST /rest/posts failed (HTTP 422): bad");
      posts.push({ commentary, content });
      return `urn:li:share:${posts.length}`;
    }
  };
  return { target, posts, uploads };
}

const download = async (url: string) => ({ bytes: Buffer.from(url), type: "image/jpeg" });

function startedState(): CrosspostState {
  const state = newState(new Date("2026-01-01T00:00:00Z"));
  state.linkedin = { startedAt: minutesAgo(120), posts: {} };
  return state;
}

test("buildCommentary joins the thread and drops Threads-only lines", () => {
  const text = buildCommentary(["첫 줄\n\n둘째 줄  \n👇", "팔로우하고 매일 AI 소식 받아보세요\nhttps://example.com/a", undefined, "  "]);
  assert.equal(text, "첫 줄\n\n둘째 줄\n\nhttps://example.com/a");
  assert.equal([...buildCommentary(["가".repeat(COMMENTARY_LIMIT + 10)])].length, COMMENTARY_LIMIT);
});

test("escapeCommentary escapes LinkedIn markup characters", () => {
  assert.equal(escapeCommentary("GPT-6.3 (아스트라) #AI @me [x] a_b ~ *"), "GPT-6.3 \\(아스트라\\) \\#AI \\@me \\[x\\] a\\_b \\~ \\*");
});

test("linkedInMedia keeps the images of a mixed carousel", () => {
  const mixed = linkedInMedia({
    kind: "carousel",
    items: [
      { type: "IMAGE", url: "a" },
      { type: "VIDEO", url: "v" },
      { type: "IMAGE", url: "b" }
    ]
  });
  assert.deepEqual(mixed, { kind: "multiImage", urls: ["a", "b"], dropped: 1 });
  assert.deepEqual(linkedInMedia({ kind: "carousel", items: [{ type: "IMAGE", url: "a" }, { type: "VIDEO", url: "v" }] }), {
    kind: "image",
    url: "a"
  });
  assert.deepEqual(linkedInMedia({ kind: "carousel", items: [{ type: "VIDEO", url: "v" }, { type: "VIDEO", url: "w" }] }), {
    kind: "video",
    url: "v"
  });
});

test("mirrors only new posts old enough for their thread, with the thread's text", async () => {
  const state = startedState();
  const linkedin = fakeLinkedIn();
  const posts = [
    post("old", 300), // before LinkedIn was turned on
    post("young", 5), // the thread may still be growing
    post("img", 30, { media_type: "IMAGE", media_url: "https://cdn/img.jpg" }),
    post("text", 60),
    post("repost", 40, { media_type: "REPOST_FACADE", reposted_post: { id: "x" } })
  ];
  const result = await mirrorToLinkedIn(
    state,
    { source: fakeSource(posts, { text: ["https://example.com/source"] }), target: linkedin.target, download, now: () => NOW },
    options
  );
  assert.deepEqual(result.map((r) => [r.sourceId, r.outcome, r.kind]), [
    ["text", "posted", "text"],
    ["img", "posted", "image"]
  ]);
  assert.equal(linkedin.posts[0]!.commentary, "본문 text\n\nhttps://example.com/source");
  assert.deepEqual(linkedin.posts[1]!.content, { kind: "image", image: "urn:li:image:1" });
  assert.equal(state.linkedin!.posts.img!.permalink, "https://www.linkedin.com/feed/update/urn:li:share:2/");
  assert.equal(state.linkedin!.posts.old, undefined);

  // A second run posts nothing again.
  const again = await mirrorToLinkedIn(state, { source: fakeSource(posts), target: linkedin.target, download, now: () => NOW }, options);
  assert.deepEqual(again, []);
  assert.equal(linkedin.posts.length, 2);
});

test("uploads a video and every image of a carousel", async () => {
  const state = startedState();
  const linkedin = fakeLinkedIn();
  const posts = [
    post("vid", 50, { media_type: "VIDEO", media_url: "https://cdn/v.mp4" }),
    post("car", 40, { media_type: "CAROUSEL_ALBUM", children: { data: [{ id: "c1" }, { id: "c2" }] } })
  ];
  const children = {
    c1: { media_type: "IMAGE", media_url: "https://cdn/1.jpg" },
    c2: { media_type: "IMAGE", media_url: "https://cdn/2.jpg" }
  };
  await mirrorToLinkedIn(state, { source: fakeSource(posts, {}, children), target: linkedin.target, download, now: () => NOW }, options);
  assert.deepEqual(linkedin.uploads, ["video:https://cdn/v.mp4", "image:https://cdn/1.jpg", "image:https://cdn/2.jpg"]);
  assert.deepEqual(linkedin.posts[0]!.content, { kind: "video", video: "urn:li:video:1" });
  assert.deepEqual(linkedin.posts[1]!.content, { kind: "multiImage", images: ["urn:li:image:2", "urn:li:image:3"] });
});

test("a post still goes out when the thread's replies cannot be read", async () => {
  const state = startedState();
  const linkedin = fakeLinkedIn();
  const source = {
    ...fakeSource([post("a", 30)]),
    async ownThreadReplies(): Promise<string[]> {
      throw new Error("Threads API GET /a/conversation failed (HTTP 403)");
    }
  };
  const result = await mirrorToLinkedIn(state, { source, target: linkedin.target, download, now: () => NOW }, options);
  assert.equal(result[0]!.outcome, "posted");
  assert.match(result[0]!.reason ?? "", /rest of the thread was not read/);
  assert.equal(linkedin.posts[0]!.commentary, "본문 a");
});

test("a dry run records the post without a client", async () => {
  const state = startedState();
  const result = await mirrorToLinkedIn(state, { source: fakeSource([post("a", 30)]), download, now: () => NOW }, { ...options, dryRun: true });
  assert.deepEqual(result.map((r) => r.outcome), ["dry_run"]);
  assert.equal(state.linkedin!.posts.a!.status, "dry_run");
});

test("a failed post is retried once, then given up", async () => {
  const state = startedState();
  const failing = fakeLinkedIn(true);
  const deps = { source: fakeSource([post("a", 30)]), target: failing.target, download, now: () => NOW };
  assert.equal((await mirrorToLinkedIn(state, deps, options))[0]!.outcome, "failed");
  assert.equal((await mirrorToLinkedIn(state, deps, options))[0]!.outcome, "gave_up");
  assert.deepEqual(await mirrorToLinkedIn(state, deps, options), []);
});

test("a post left mid-publish by a stopped run is never posted again", async () => {
  const state = startedState();
  state.linkedin!.posts.a = { status: "publishing", sourceTimestamp: minutesAgo(30), attempts: 0, updatedAt: NOW.toISOString() };
  const linkedin = fakeLinkedIn();
  const result = await mirrorToLinkedIn(state, { source: fakeSource([post("a", 30)]), target: linkedin.target, download, now: () => NOW }, options);
  assert.equal(result[0]!.outcome, "gave_up");
  assert.equal(linkedin.posts.length, 0);
});

test("the first run starts the clock: earlier posts never go to LinkedIn", async () => {
  const state = newState(new Date("2026-01-01T00:00:00Z"));
  const linkedin = fakeLinkedIn();
  const result = await mirrorToLinkedIn(state, { source: fakeSource([post("a", 30)]), target: linkedin.target, download, now: () => NOW }, options);
  assert.deepEqual(result, []);
  assert.equal(state.linkedin!.startedAt, NOW.toISOString());
});

test("pruneState keeps posted LinkedIn records", () => {
  const state = startedState();
  state.linkedin!.posts = {
    kept: { status: "posted", sourceTimestamp: "2026-01-01T00:00:00Z", attempts: 0, updatedAt: "2026-01-01T00:00:00Z" },
    dropped: { status: "skipped", sourceTimestamp: "2026-01-01T00:00:00Z", attempts: 0, updatedAt: "2026-01-01T00:00:00Z" }
  };
  assert.deepEqual(Object.keys(pruneState(state, NOW).linkedin!.posts), ["kept"]);
});

test("LinkedInClient posts as the token's member with the versioned headers", async () => {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method ?? "GET", headers: init.headers as Record<string, string>, body: init.body as string });
    if (url.endsWith("/v2/userinfo")) return new Response(JSON.stringify({ sub: "abc", name: "Nam" }), { status: 200 });
    if (url.endsWith("/rest/posts")) return new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:99" } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const client = new LinkedInClient("secret-token", "https://api.test", "202611", fetchImpl);
  assert.equal(await client.createPost("안녕 (테스트)", { kind: "text" }), "urn:li:share:99");
  const postCall = calls.find((c) => c.url.endsWith("/rest/posts"))!;
  assert.equal(postCall.headers["linkedin-version"], "202611");
  assert.equal(postCall.headers["x-restli-protocol-version"], "2.0.0");
  const body = JSON.parse(postCall.body!);
  assert.equal(body.author, "urn:li:person:abc");
  assert.equal(body.commentary, "안녕 \\(테스트\\)");
  assert.equal(body.visibility, "PUBLIC");
  assert.equal(body.content, undefined);
});

test("LinkedInClient posts and uploads as the company page when given its id, without asking who the member is", async () => {
  const calls: Array<{ url: string; body: any }> = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    if (url.includes("/rest/images")) {
      return new Response(JSON.stringify({ value: { uploadUrl: "https://up/1", image: "urn:li:image:1" } }), { status: 200 });
    }
    if (url === "https://up/1") return new Response("", { status: 201 });
    return new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:7" } });
  }) as typeof fetch;
  const client = new LinkedInClient("t", "https://api.test", "202611", fetchImpl, async () => {}, "12345");
  const image = await client.uploadImage(Buffer.from("x"));
  await client.createPost("hi", { kind: "image", image });
  assert.equal(calls.some((call) => call.url.includes("userinfo")), false);
  assert.equal(calls[0]!.body.initializeUploadRequest.owner, "urn:li:organization:12345");
  assert.equal(calls.at(-1)!.body.author, "urn:li:organization:12345");
});

test("LinkedInClient uploads video parts and finalizes with their ETags", async () => {
  const puts: string[] = [];
  let finalize: { uploadedPartIds: string[] } | undefined;
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/v2/userinfo")) return new Response(JSON.stringify({ sub: "abc" }), { status: 200 });
    if (url.includes("action=initializeUpload")) {
      return new Response(
        JSON.stringify({
          value: {
            video: "urn:li:video:1",
            uploadToken: "",
            uploadInstructions: [
              { uploadUrl: "https://up/1", firstByte: 0, lastByte: 3 },
              { uploadUrl: "https://up/2", firstByte: 4, lastByte: 5 }
            ]
          }
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://up/")) {
      puts.push(Buffer.from(init.body as Uint8Array).toString());
      return new Response("", { status: 200, headers: { etag: `etag-${puts.length}` } });
    }
    if (url.includes("action=finalizeUpload")) {
      finalize = JSON.parse(init.body as string).finalizeUploadRequest;
      return new Response("", { status: 200 });
    }
    if (url.includes("/rest/videos/")) return new Response(JSON.stringify({ status: "AVAILABLE" }), { status: 200 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const client = new LinkedInClient("t", "https://api.test", "202611", fetchImpl, async () => {});
  assert.equal(await client.uploadVideo(Buffer.from("abcdef")), "urn:li:video:1");
  assert.deepEqual(puts, ["abcd", "ef"]);
  assert.deepEqual(finalize?.uploadedPartIds, ["etag-1", "etag-2"]);
});

test("LinkedIn errors never include the token", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ message: "Invalid access token" }), { status: 401 })) as typeof fetch;
  const client = new LinkedInClient("secret-token", "https://api.test", "202611", fetchImpl);
  await assert.rejects(client.me(), (error: Error) => !error.message.includes("secret-token") && error.message.includes("401"));
});
