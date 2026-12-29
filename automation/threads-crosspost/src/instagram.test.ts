import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  fillInstagramQueue,
  instagramSlotOpen,
  mirrorNewPosts,
  queueInstagramFirst,
  releaseInstagramQueue,
  type InstagramOptions,
  type InstagramTarget
} from "./instagram.js";
import { InstagramClient, refreshInstagramToken } from "./instagram-api.js";
import { fitForInstagram } from "./instagram-media.js";
import { pairShorts, type SharedShort } from "./shorts-share.js";
import { newState, pruneState, type CrosspostState } from "./state.js";
import type { InstagramContainerParams } from "./instagram-api.js";
import type { ThreadsPost } from "./threads-api.js";

const NOW = new Date("2026-12-16T03:00:00Z"); // 12:00 in Seoul
const options: InstagramOptions = { dryRun: false, minAgeMinutes: 1, maxAgeHours: 24, maxPerRun: 1, maxAttempts: 2 };
const schedule = { intervalHours: 5, startHour: 9, endHour: 22, timeZone: "Asia/Seoul" };

function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "+0000");
}

function post(id: string, minutes: number, { noMedia, ...extra }: Partial<ThreadsPost> & { noMedia?: boolean } = {}): ThreadsPost {
  const made: ThreadsPost = {
    id,
    media_type: "IMAGE",
    media_product_type: "THREADS",
    media_url: `https://cdn.threads/${id}.jpg`,
    text: `한국어 캡션 ${id}`,
    timestamp: minutesAgo(minutes),
    permalink: `https://www.threads.com/@surfers.ai/post/${id}`,
    ...extra
  };
  if (noMedia) delete made.media_url;
  return made;
}

function fakeSource(posts: ThreadsPost[], children: Record<string, { media_type: string; media_url: string }> = {}, likes: Record<string, number> = {}) {
  return {
    async listOwnPosts() {
      return posts;
    },
    async getMedia<T extends object>(id: string): Promise<T> {
      return (children[id] ?? posts.find((p) => p.id === id)) as T;
    },
    async likeCount(id: string) {
      return likes[id] ?? 0;
    }
  };
}

function fakeInstagram(options: { failUrl?: (url: string) => boolean; status?: string } = {}) {
  const containers: InstagramContainerParams[] = [];
  const published: string[] = [];
  const target: InstagramTarget = {
    async createContainer(params) {
      const url = params.image_url ?? params.video_url;
      if (url && options.failUrl?.(url)) throw new Error("Media could not be fetched");
      containers.push(params);
      return `c${containers.length}`;
    },
    async waitForContainer() {},
    async containerStatus() {
      return { status_code: options.status ?? "FINISHED" };
    },
    async publish(containerId) {
      published.push(containerId);
      return `ig-${containerId}`;
    },
    async getMedia<T extends object>(id: string): Promise<T> {
      return { permalink: `https://www.instagram.com/p/${id}/` } as T;
    }
  };
  return { target, containers, published };
}

/** A state whose Instagram step was turned on two hours ago. */
function stateStartedEarlier(): CrosspostState {
  const state = newState(new Date(NOW.getTime() - 48 * 3600_000));
  state.instagram = { ko: { startedAt: new Date(NOW.getTime() - 2 * 3600_000).toISOString(), posts: {} } };
  return state;
}

test("an image post goes out as an image with the same caption; text-only posts are left out", async () => {
  const state = stateStartedEarlier();
  const { target, containers, published } = fakeInstagram();
  const source = fakeSource([post("text", 30, { media_type: "TEXT_POST", noMedia: true }), post("img", 20)]);
  const result = await mirrorNewPosts(state, "ko", { source, target, now: () => NOW }, options);
  assert.deepEqual(result.map((r) => [r.sourceId, r.outcome, r.kind]), [["img", "posted", "image"]]);
  assert.deepEqual(containers, [{ image_url: "https://cdn.threads/img.jpg", caption: "한국어 캡션 img" }]);
  assert.deepEqual(published, ["c1"]);
  assert.equal(state.instagram!.ko!.posts.img!.status, "posted");
  assert.equal(state.instagram!.ko!.posts.img!.permalink, "https://www.instagram.com/p/ig-c1/");
  assert.equal(state.instagram!.ko!.posts.text, undefined);
  assert.equal(state.instagram!.ko!.lastPostAt, NOW.toISOString());

  // Nothing posts twice.
  const again = await mirrorNewPosts(state, "ko", { source, target, now: () => NOW }, options);
  assert.equal(again.length, 0);
  assert.equal(published.length, 1);
});

test("a video becomes a Reel and several images a carousel", async () => {
  const state = stateStartedEarlier();
  const { target, containers } = fakeInstagram();
  const source = fakeSource(
    [post("vid", 50, { media_type: "VIDEO", media_url: "https://cdn.threads/v.mp4" }), post("car", 40, { media_type: "CAROUSEL_ALBUM", noMedia: true, children: { data: [{ id: "k1" }, { id: "k2" }] } })],
    { k1: { media_type: "IMAGE", media_url: "https://cdn.threads/k1.jpg" }, k2: { media_type: "VIDEO", media_url: "https://cdn.threads/k2.mp4" } }
  );
  const result = await mirrorNewPosts(state, "ko", { source, target, now: () => NOW }, { ...options, maxPerRun: 2 });
  assert.deepEqual(result.map((r) => r.kind), ["reel", "carousel"]);
  assert.deepEqual(containers, [
    { media_type: "REELS", video_url: "https://cdn.threads/v.mp4", caption: "한국어 캡션 vid" },
    { image_url: "https://cdn.threads/k1.jpg", is_carousel_item: true },
    { media_type: "VIDEO", video_url: "https://cdn.threads/k2.mp4", is_carousel_item: true },
    { media_type: "CAROUSEL", children: ["c2", "c3"], caption: "한국어 캡션 car" }
  ]);
});

test("posts from before the Instagram step was turned on, and more than maxPerRun, wait", async () => {
  const state = stateStartedEarlier();
  const { target, published } = fakeInstagram();
  const source = fakeSource([post("old", 180), post("a", 30), post("b", 20)]);
  const result = await mirrorNewPosts(state, "ko", { source, target, now: () => NOW }, options);
  assert.deepEqual(result.map((r) => r.sourceId), ["a"]);
  assert.equal(published.length, 1);
});

test("the first run only marks the start; nothing older goes out", async () => {
  const state = newState(new Date(NOW.getTime() - 48 * 3600_000));
  const { target, published } = fakeInstagram();
  const result = await mirrorNewPosts(state, "ko", { source: fakeSource([post("a", 30)]), target, now: () => NOW }, options);
  assert.equal(result.length, 0);
  assert.equal(published.length, 0);
  assert.equal(state.instagram!.ko!.startedAt, NOW.toISOString());
});

test("a dry run records the post without calling Instagram, so it never goes out later", async () => {
  const state = stateStartedEarlier();
  const source = fakeSource([post("a", 30)]);
  const result = await mirrorNewPosts(state, "ko", { source, now: () => NOW }, { ...options, dryRun: true });
  assert.deepEqual(result.map((r) => r.outcome), ["dry_run"]);
  const { target, published } = fakeInstagram();
  await mirrorNewPosts(state, "ko", { source, target, now: () => NOW }, options);
  assert.equal(published.length, 0);
});

test("images are fitted first, and media Instagram cannot fetch is retried from copies", async () => {
  const state = stateStartedEarlier();
  const { target, containers } = fakeInstagram({ failUrl: (url) => url.startsWith("https://cdn.threads/") && url.endsWith(".mp4") });
  const source = fakeSource([post("img", 30), post("vid", 20, { media_type: "VIDEO", media_url: "https://cdn.threads/v.mp4" })]);
  const rehosted: string[] = [];
  const deps = {
    source,
    target,
    now: () => NOW,
    fitImage: async (url: string) => (url.endsWith("img.jpg") ? "https://github.com/fitted.jpg" : undefined),
    rehostMedia: async (url: string, type: "IMAGE" | "VIDEO") => {
      rehosted.push(`${type} ${url}`);
      return "https://github.com/copy.mp4";
    }
  };
  const result = await mirrorNewPosts(state, "ko", deps, { ...options, maxPerRun: 2 });
  assert.deepEqual(result.map((r) => r.outcome), ["posted", "posted"]);
  assert.equal(containers[0]!.image_url, "https://github.com/fitted.jpg");
  assert.deepEqual(rehosted, ["VIDEO https://cdn.threads/v.mp4"]);
  assert.equal(containers[1]!.video_url, "https://github.com/copy.mp4");
});

test("a failure is retried once, then given up", async () => {
  const state = stateStartedEarlier();
  const { target } = fakeInstagram({ failUrl: () => true });
  const source = fakeSource([post("a", 30)]);
  const first = await mirrorNewPosts(state, "ko", { source, target, now: () => NOW }, options);
  assert.equal(first[0]!.outcome, "failed");
  const second = await mirrorNewPosts(state, "ko", { source, target, now: () => NOW }, options);
  assert.equal(second[0]!.outcome, "gave_up");
  const third = await mirrorNewPosts(state, "ko", { source, target, now: () => NOW }, options);
  assert.equal(third.length, 0);
});

test("an interrupted publish is finished from its container, or recorded if it already went out", async () => {
  for (const [status, publishes] of [["FINISHED", 1], ["PUBLISHED", 0]] as const) {
    const state = stateStartedEarlier();
    state.instagram!.ko!.posts.a = { status: "publishing", containerId: "c9", attempts: 0, sourceTimestamp: NOW.toISOString(), updatedAt: NOW.toISOString() };
    const { target, containers, published } = fakeInstagram({ status });
    const result = await mirrorNewPosts(state, "ko", { source: fakeSource([post("a", 30)]), target, now: () => NOW }, options);
    assert.equal(result[0]!.outcome, "posted");
    assert.equal(containers.length, 0);
    assert.equal(published.length, publishes);
    assert.equal(state.instagram!.ko!.posts.a!.status, "posted");
  }
});

test("the queue takes liked older posts with media only, and releases one per slot", async () => {
  const state = stateStartedEarlier();
  const posts = [
    post("liked", 60 * 24 * 30),
    post("more", 60 * 24 * 20),
    post("few", 60 * 24 * 10),
    post("text", 60 * 24 * 5, { media_type: "TEXT_POST", noMedia: true }),
    post("new", 30)
  ];
  const source = fakeSource(posts, {}, { liked: 12, more: 40, few: 3, text: 99, new: 50 });
  const filled = await fillInstagramQueue(state, "ko", source, 10, NOW);
  assert.equal(filled.added, 2);
  assert.deepEqual(state.instagram!.ko!.queue!.map((q) => q.id), ["more", "liked"]);

  const { target, published } = fakeInstagram();
  const deps = { source, target, now: () => NOW };
  const first = await releaseInstagramQueue(state, "ko", deps, options, schedule);
  assert.deepEqual(first.map((r) => [r.sourceId, r.outcome, r.fromQueue]), [["more", "posted", true]]);
  // The next one waits for the interval.
  assert.equal((await releaseInstagramQueue(state, "ko", deps, options, schedule)).length, 0);
  assert.equal(published.length, 1);
  // Filling again does not queue what is already posted or queued.
  assert.equal((await fillInstagramQueue(state, "ko", source, 10, NOW)).added, 0);
});

test("named posts go first in their order, and stay there when the queue is filled again", async () => {
  const state = stateStartedEarlier();
  const posts = [post("a", 9000), post("b", 8000), post("c", 7000), post("d", 6000), post("text", 5000, { media_type: "TEXT_POST", noMedia: true })];
  const source = fakeSource(posts, {}, { a: 90, b: 40, c: 3, d: 50 });
  state.instagram!.ko!.posts.d = { status: "posted", sourceTimestamp: minutesAgo(6000), attempts: 1, updatedAt: minutesAgo(10) };
  await fillInstagramQueue(state, "ko", source, 30, NOW);
  const result = await queueInstagramFirst(state, "ko", source, ["https://www.threads.com/@surfers.ai/post/c?x=1", "b", "d", "text", "nope"], NOW);
  assert.deepEqual(result.first.map((link) => link.split("/").pop()), ["c", "b"]);
  assert.deepEqual([result.already, result.missing], [["d"], ["text", "nope"]]);
  await fillInstagramQueue(state, "ko", source, 1, NOW);
  assert.deepEqual(state.instagram!.ko!.queue!.map((q) => q.id), ["c", "b", "a"]);
});

test("the queue has its own interval, leaves a gap after a new post and stays inside the hours", () => {
  const state = stateStartedEarlier();
  const bucket = state.instagram!.ko!;
  bucket.queue = [{ id: "x", likes: 10, timestamp: minutesAgo(99999) }];
  assert.equal(instagramSlotOpen(bucket, schedule, NOW), true);
  bucket.lastPostAt = minutesAgo(10);
  assert.equal(instagramSlotOpen(bucket, schedule, NOW), false);
  bucket.lastPostAt = minutesAgo(60);
  assert.equal(instagramSlotOpen(bucket, schedule, NOW), true);
  bucket.lastQueuedPostAt = minutesAgo(60);
  assert.equal(instagramSlotOpen(bucket, schedule, NOW), false);
  bucket.lastQueuedPostAt = minutesAgo(300);
  assert.equal(instagramSlotOpen(bucket, schedule, NOW), true);
  assert.equal(instagramSlotOpen(bucket, schedule, new Date("2026-12-16T15:00:00Z")), false); // midnight in Seoul
});

test("pruning keeps posted Instagram records and drops old other ones", () => {
  const state = stateStartedEarlier();
  const old = new Date(NOW.getTime() - 90 * 24 * 3600_000).toISOString();
  state.instagram!.ko!.posts = {
    p: { status: "posted", attempts: 0, sourceTimestamp: old, updatedAt: old },
    s: { status: "skipped", attempts: 0, sourceTimestamp: old, updatedAt: old }
  };
  assert.deepEqual(Object.keys(pruneState(state, NOW).instagram!.ko!.posts), ["p"]);
});

test("the Instagram client sends the token as a header, never in the URL, and polls status_code", async () => {
  const seen: Array<{ url: URL; init: RequestInit }> = [];
  const replies: unknown[] = [{ user_id: "1784", username: "surfers.ai" }, { id: "c1" }, { status_code: "IN_PROGRESS" }, { status_code: "FINISHED" }, { id: "m1" }];
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    seen.push({ url: new URL(String(input)), init: init ?? {} });
    return new Response(JSON.stringify(replies.shift()));
  }) as typeof fetch;
  const client = new InstagramClient("secret-ig", "https://graph.instagram.com/v27.0", fetchImpl, async () => {});
  const id = await client.createContainer({ media_type: "REELS", video_url: "https://x/v.mp4", caption: "안녕" });
  await client.waitForContainer(id);
  assert.equal(await client.publish(id), "m1");
  assert.equal(seen[0]!.url.pathname, "/v27.0/me");
  assert.equal(seen[1]!.url.pathname, "/v27.0/1784/media");
  assert.equal((seen[1]!.init.body as URLSearchParams).get("media_type"), "REELS");
  assert.equal(seen[2]!.url.searchParams.get("fields"), "status_code,status");
  assert.equal(seen[4]!.url.pathname, "/v27.0/1784/media_publish");
  assert.equal((seen[4]!.init.body as URLSearchParams).get("creation_id"), "c1");
  for (const { url, init } of seen) {
    assert.doesNotMatch(url.toString(), /secret-ig/);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer secret-ig");
  }
});

test("Instagram errors do not leak the token, and refresh uses ig_refresh_token", async () => {
  const fetchImpl = (async (input: URL | string) => {
    const url = new URL(String(input));
    if (url.pathname === "/refresh_access_token") {
      assert.equal(url.searchParams.get("grant_type"), "ig_refresh_token");
      return new Response(JSON.stringify({ access_token: "new", expires_in: 5184000 }));
    }
    return new Response(JSON.stringify({ error: { message: "Invalid OAuth access token", code: 190 } }), { status: 400 });
  }) as typeof fetch;
  const client = new InstagramClient("secret-ig", undefined, fetchImpl);
  await assert.rejects(client.me(), (error: Error) => !error.message.includes("secret-ig") && /Invalid OAuth/.test(error.message));
  assert.equal((await refreshInstagramToken("secret-ig", undefined, fetchImpl)).access_token, "new");
});

test("tall screenshots and PNGs are padded into a JPEG Instagram accepts; fitting JPEGs are left alone", async () => {
  const tall = await sharp({ create: { width: 600, height: 1300, channels: 3, background: "#123456" } }).png().toBuffer();
  const out = await fitForInstagram(tall);
  assert.equal(out.changed, true);
  const meta = await sharp(out.bytes).metadata();
  assert.equal(meta.format, "jpeg");
  assert.ok(Math.abs(meta.width! / meta.height! - 0.8) < 0.01);
  assert.equal(meta.height, 1300);

  const wide = await sharp({ create: { width: 2000, height: 500, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();
  const wideOut = await sharp((await fitForInstagram(wide)).bytes).metadata();
  assert.equal(wideOut.width, 1440);
  assert.ok(Math.abs(wideOut.width! / wideOut.height! - 1.91) < 0.01);

  const fine = await sharp({ create: { width: 1080, height: 1350, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();
  assert.equal((await fitForInstagram(fine)).changed, false);
});

test("a Facebook-login token publishes through graph.facebook.com to the Page's Instagram account", async () => {
  const { instagramApiBaseFor, FACEBOOK_GRAPH_API_BASE, DEFAULT_INSTAGRAM_API_BASE } = await import("./instagram-api.js");
  assert.equal(instagramApiBaseFor("EAAtoken", DEFAULT_INSTAGRAM_API_BASE), FACEBOOK_GRAPH_API_BASE);
  assert.equal(instagramApiBaseFor("IGAAtoken", DEFAULT_INSTAGRAM_API_BASE), DEFAULT_INSTAGRAM_API_BASE);

  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    urls.push(url.pathname);
    if (url.pathname.endsWith("/me")) return new Response(JSON.stringify({ id: "user1" }), { status: 200 });
    if (url.pathname.endsWith("/me/accounts")) {
      return new Response(
        JSON.stringify({ data: [{ id: "p0" }, { id: "p1", instagram_business_account: { id: "ig9", username: "surfers.ai" } }] }),
        { status: 200 }
      );
    }
    if (url.pathname.endsWith("/ig9/media")) return new Response(JSON.stringify({ id: "c1" }), { status: 200 });
    return new Response(JSON.stringify({ error: { message: "nope" } }), { status: 400 });
  }) as typeof fetch;
  const client = new InstagramClient("EAAsecret", FACEBOOK_GRAPH_API_BASE, fetchImpl);
  assert.deepEqual(await client.me(), { user_id: "ig9", username: "surfers.ai" });
  assert.equal(await client.createContainer({ image_url: "https://x/a.jpg" }), "c1");
  assert.deepEqual(urls, ["/v27.0/me", "/v27.0/me/accounts", "/v27.0/ig9/media"]);
});

test("a video waits for its edited version, holds nothing up, and is left out if none comes", async () => {
  const state = stateStartedEarlier();
  const { target, containers } = fakeInstagram();
  const source = fakeSource([post("vid", 50, { media_type: "VIDEO", media_url: "https://cdn.threads/v.mp4" }), post("vid2", 20, { media_type: "VIDEO", media_url: "https://cdn.threads/v2.mp4" })]);
  const ready = new Map<string, SharedShort>([["vid2", { video: "https://github.com/2.mp4", cover: "https://github.com/2.jpg" }]]);
  const done: string[] = [];
  const edited = { find: async (id: string) => ready.get(id), done: async (id: string) => void done.push(id) };
  const first = await mirrorNewPosts(state, "ko", { source, target, edited, now: () => NOW }, options);
  assert.deepEqual(first.map((r) => r.sourceId), ["vid2"]);
  assert.deepEqual(Object.keys(state.instagram!.ko!.waitingForEdit!), ["vid"]);

  const late = structuredClone(state);
  ready.set("vid", { video: "https://github.com/short.mp4", cover: "https://github.com/short.jpg" });
  await mirrorNewPosts(state, "ko", { source, target, edited, now: () => NOW }, options);
  assert.equal(containers.at(-1)!.video_url, "https://github.com/short.mp4");
  assert.equal(containers.at(-1)!.cover_url, "https://github.com/short.jpg");
  assert.equal(containers.at(-1)!.media_type, "REELS");
  assert.ok(done.includes("vid"));
  assert.deepEqual(state.instagram!.ko!.waitingForEdit, {});

  ready.clear();
  const before = containers.length;
  const muchLater = new Date(NOW.getTime() + 22 * 3600_000);
  const [left] = await mirrorNewPosts(late, "ko", { source, target, edited, now: () => muchLater }, options);
  assert.deepEqual([left!.sourceId, left!.outcome], ["vid", "skipped"]);
  assert.equal(containers.length, before);
  assert.deepEqual(late.instagram!.ko!.waitingForEdit, {});
});

test("with edited videos, pictures and videos without a cover are left out and do not use up the run", async () => {
  const state = stateStartedEarlier();
  const { target, containers } = fakeInstagram();
  const video = (id: string, minutes: number) => post(id, minutes, { media_type: "VIDEO", media_url: `https://cdn.threads/${id}.mp4` });
  const source = fakeSource([post("img", 60), video("bare", 50), video("good", 40)]);
  const edited = {
    find: async (id: string) => ({ video: `https://github.com/${id}.mp4`, cover: id === "good" ? "https://github.com/good.jpg" : undefined }),
    done: async () => undefined
  };
  const result = await mirrorNewPosts(state, "ko", { source, target, edited, now: () => NOW }, options);
  assert.deepEqual(result.map((r) => [r.sourceId, r.outcome]), [["img", "skipped"], ["bare", "skipped"], ["good", "posted"]]);
  assert.equal(containers.length, 1);
  assert.deepEqual(await mirrorNewPosts(state, "ko", { source, target, edited, now: () => NOW }, options), []);
});

test("a video never goes out without its cover, and a copy keeps it", async () => {
  const state = stateStartedEarlier();
  const { target, containers } = fakeInstagram();
  const create = target.createContainer.bind(target);
  target.createContainer = async (params) => {
    if (!params.video_url?.endsWith("?copy")) throw new Error("Media could not be fetched");
    return create(params);
  };
  const source = fakeSource([post("vid", 50, { media_type: "VIDEO", media_url: "https://cdn.threads/v.mp4" })]);
  const edited = { find: async () => ({ video: "https://github.com/short.mp4", cover: "https://github.com/short.jpg" }), done: async () => undefined };
  const rehostMedia = async (url: string) => `${url}?copy`;
  const [result] = await mirrorNewPosts(state, "ko", { source, target, edited, rehostMedia, now: () => NOW }, options);
  assert.equal(result!.outcome, "posted");
  assert.equal(containers.at(-1)!.video_url, "https://github.com/short.mp4?copy");
  assert.equal(containers.at(-1)!.cover_url, "https://github.com/short.jpg");
});

test("a shared video is paired with its cover, and ready without one", () => {
  const asset = (name: string, state = "uploaded") => ({ name, state, url: `https://github.com/${name}` });
  const pairs = pairShorts([asset("1.jpg"), asset("1.mp4"), asset("2.mp4"), asset("3.jpg"), asset("4.mp4", "starter")]);
  assert.deepEqual([...pairs], [
    ["1", { video: "https://github.com/1.mp4", cover: "https://github.com/1.jpg" }],
    ["2", { video: "https://github.com/2.mp4", cover: undefined }]
  ]);
});

test("nothing is decided while it is unknown whether the edit is ready; a carousel with pictures is left out", async () => {
  const state = stateStartedEarlier();
  const { target, containers } = fakeInstagram();
  const source = fakeSource(
    [post("vid", 50, { media_type: "VIDEO", media_url: "https://cdn.threads/v.mp4" }), post("car", 40, { media_type: "CAROUSEL_ALBUM", noMedia: true, children: { data: [{ id: "k1" }, { id: "k2" }] } })],
    { k1: { media_type: "IMAGE", media_url: "https://cdn.threads/k1.jpg" }, k2: { media_type: "VIDEO", media_url: "https://cdn.threads/k2.mp4" } }
  );
  const edited = { find: async () => Promise.reject(new Error("GitHub is down")), done: async () => undefined };
  const result = await mirrorNewPosts(state, "ko", { source, target, edited, now: () => NOW }, { ...options, maxPerRun: 5 });
  assert.deepEqual(result.map((r) => [r.sourceId, r.outcome]), [["car", "skipped"]]);
  assert.equal(containers.length, 0);
  assert.equal(state.instagram!.ko!.posts.vid, undefined);
});

test("a queued video asks for its edit, keeps its place and lets the next one go; queued pictures drop out", async () => {
  const state = stateStartedEarlier();
  const video = (id: string, minutes: number) => post(id, minutes, { media_type: "VIDEO", media_url: `https://cdn.threads/${id}.mp4` });
  const old = [video("vid", 9999), post("i1", 9998), post("i2", 9997), post("i3", 9996), post("i4", 9995), video("ready", 9994)];
  state.instagram!.ko!.queue = old.map((p, i) => ({ id: p.id, likes: 50 - i, timestamp: p.timestamp }));
  const { target } = fakeInstagram();
  const edited = {
    find: async (id: string) => (id === "ready" ? { video: "https://github.com/r.mp4", cover: "https://github.com/r.jpg" } : undefined),
    done: async () => undefined
  };
  const result = await releaseInstagramQueue(state, "ko", { source: fakeSource(old), target, edited, now: () => NOW }, options, schedule);
  assert.deepEqual(result.filter((r) => r.outcome === "posted").map((r) => r.sourceId), ["ready"]);
  assert.deepEqual(state.instagram!.ko!.queue!.map((q) => q.id), ["vid"]);
  assert.deepEqual(state.editRequests!.map((r) => [r.id, r.videos]), [["vid", ["https://cdn.threads/vid.mp4"]]]);
});
