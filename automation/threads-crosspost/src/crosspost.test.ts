import test from "node:test";
import assert from "node:assert/strict";
import {
  fillQueue,
  interleaveQueue,
  parseThreadsTime,
  queueSlotOpen,
  releaseFromQueue,
  runCrosspost,
  selectCandidates,
  selectRequestedPost,
  type CrosspostOptions,
  type QueueSchedule,
  type TargetApi
} from "./crosspost.js";
import type { LocalizeInput, LocalizeResult } from "./localize.js";
import { newState, pruneState, type CrosspostState } from "./state.js";
import type { ContainerParams, ThreadsPost } from "./threads-api.js";
import type { Translation, TranslationDesk } from "./translate.js";

const NOW = new Date("2026-12-12T12:00:00Z");
const options: CrosspostOptions = { dryRun: false, minAgeMinutes: 15, maxAgeHours: 24, maxPerRun: 3, maxAttempts: 2 };

function minutesAgo(minutes: number): string {
  // Threads formats offsets as +0000.
  return new Date(NOW.getTime() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "+0000");
}

function koPost(id: string, minutes: number, extra: Partial<ThreadsPost> = {}): ThreadsPost {
  return { id, media_type: "TEXT_POST", media_product_type: "THREADS", text: `한국어 글 ${id}`, timestamp: minutesAgo(minutes), permalink: `https://www.threads.com/@surfers.ai/post/${id}`, ...extra };
}

function fakeTarget() {
  const containers: ContainerParams[] = [];
  const published: string[] = [];
  const target: TargetApi = {
    async createContainer(params) {
      containers.push(params);
      return `container-${containers.length}`;
    },
    async waitForContainer() {},
    async publish(containerId) {
      published.push(containerId);
      return `en-${containerId}`;
    },
    async getMedia<T extends object>(id: string): Promise<T> {
      return { permalink: `https://www.threads.com/@en/post/${id}` } as T;
    }
  };
  return { target, containers, published };
}

function fakeSource(posts: ThreadsPost[], children: Record<string, { media_type: string; media_url: string }> = {}) {
  return {
    async listOwnPosts() {
      return posts;
    },
    async getMedia<T extends object>(id: string): Promise<T> {
      return children[id] as T;
    }
  };
}

function localizer(result: (input: LocalizeInput) => LocalizeResult) {
  const calls: LocalizeInput[] = [];
  return {
    calls,
    localize: async (input: LocalizeInput) => {
      calls.push(input);
      return result(input);
    }
  };
}

/** A desk where every English version is ready. */
function desk(localize: (input: LocalizeInput) => Promise<LocalizeResult>, image: (url: string) => string | undefined = () => undefined): TranslationDesk {
  return {
    async find({ input, images }) {
      const result: LocalizeResult = input.text ? await localize(input) : { decision: "post", text: "", length: 0, revisions: 0 };
      const swapped = images.flatMap((url, i) => (url && image(url) ? [[i, image(url)!] as const] : []));
      return { source: input.text, result, images: Object.fromEntries(swapped) };
    },
    async drop() {}
  };
}

const english = (text = "English version.") => (): LocalizeResult => ({ decision: "post", text, length: text.length, revisions: 0 });
const startedLongAgo = (): CrosspostState => newState(new Date(NOW.getTime() - 48 * 3600_000));

test("parseThreadsTime accepts the +0000 offset format", () => {
  assert.equal(parseThreadsTime("2026-12-11T13:07:12+0000"), Date.parse("2026-12-11T13:07:12Z"));
});

test("selectCandidates keeps new, old-enough, unhandled posts, oldest first", () => {
  const state = newState(new Date(NOW.getTime() - 3 * 3600_000));
  state.posts.done = { status: "posted", sourceTimestamp: NOW.toISOString(), attempts: 0, updatedAt: NOW.toISOString() };
  state.posts.retry = { status: "failed", sourceTimestamp: NOW.toISOString(), attempts: 1, updatedAt: NOW.toISOString() };
  const posts = [
    koPost("young", 5),
    koPost("done", 30),
    koPost("retry", 40),
    koPost("b", 60),
    koPost("a", 120),
    koPost("before-start", 200),
    koPost("repost", 50, { media_type: "REPOST_FACADE" })
  ];
  const { candidates, waiting } = selectCandidates(posts, state, options, NOW);
  assert.deepEqual(candidates.map((post) => post.id), ["a", "b", "retry"]);
  assert.equal(waiting, 1);
});

test("new posts outside the posting hours are held, and go out once the hours open", async () => {
  const hours = { startHour: 9, endHour: 20, timeZone: "America/New_York" };
  // NOW is 07:00 in New York: a post from 18:00 Korean time waits.
  const state = startedLongAgo();
  const posts = [koPost("evening-kst", 60), koPost("young", 5)];
  const held = selectCandidates(posts, state, { ...options, postHours: hours }, NOW);
  assert.deepEqual(held.candidates, []);
  assert.equal(held.held, 1);
  assert.equal(held.waiting, 1);

  const { target, published } = fakeTarget();
  const early = await runCrosspost(state, { source: fakeSource(posts), target, translations: desk(localizer(english()).localize), now: () => NOW }, { ...options, postHours: hours });
  assert.equal(early.processed.length, 0);
  assert.equal(early.held, 1);
  assert.equal(published.length, 0);

  const nineAm = new Date("2026-12-12T14:05:00Z");
  const later = await runCrosspost(state, { source: fakeSource(posts), target, translations: desk(localizer(english()).localize), now: () => nineAm }, { ...options, postHours: hours });
  assert.deepEqual(later.processed.map((item) => item.sourceId), ["evening-kst", "young"]);
  assert.equal(published.length, 2);
});

test("without posting hours, new posts go out at any time", () => {
  const { candidates, held } = selectCandidates([koPost("a", 60)], startedLongAgo(), options, NOW);
  assert.deepEqual(candidates.map((post) => post.id), ["a"]);
  assert.equal(held, undefined);
});

test("selectRequestedPost finds an older post by link, and not one already posted", () => {
  const state = newState(NOW);
  state.posts.done = { status: "posted", sourceTimestamp: NOW.toISOString(), attempts: 0, updatedAt: NOW.toISOString() };
  const posts = [koPost("old", 600), koPost("skipped", 700), koPost("done", 800)];
  state.posts.skipped = { status: "skipped", sourceTimestamp: NOW.toISOString(), attempts: 0, updatedAt: NOW.toISOString() };
  assert.deepEqual(selectRequestedPost(posts, state, "https://www.threads.com/@surfers.ai/post/old?xmt=abc").candidates.map((p) => p.id), ["old"]);
  assert.deepEqual(selectRequestedPost(posts, state, "skipped").candidates.map((p) => p.id), ["skipped"]);
  assert.deepEqual(selectRequestedPost(posts, state, "done").candidates, []);
  assert.deepEqual(selectRequestedPost([koPost("car", 900, { text: "독일 자동차 유튜버" }), ...posts], state, "자동차").candidates.map((p) => p.id), ["car"]);
  assert.throws(() => selectRequestedPost(posts, state, "한국어"), /matches 3 posts/);
  assert.throws(() => selectRequestedPost(posts, state, "missing"), /not found/);
});

test("a dry run records drafts but never touches the English account", async () => {
  const state = startedLongAgo();
  const { localize } = localizer(english("Dry run draft."));
  const report = await runCrosspost(state, { source: fakeSource([koPost("p1", 30)]), translations: desk(localize), now: () => NOW }, { ...options, dryRun: true });
  assert.equal(report.processed[0]!.outcome, "dry_run");
  assert.equal(report.processed[0]!.englishText, "Dry run draft.");
  assert.equal(state.posts.p1!.status, "dry_run");
});

test("a text post is published once with the topic tag, and not again on the next run", async () => {
  const state = startedLongAgo();
  const { target, containers, published } = fakeTarget();
  const { localize, calls } = localizer(english());
  const deps = { source: fakeSource([koPost("p1", 30)]), target, translations: desk(localize), now: () => NOW };
  const report = await runCrosspost(state, deps, { ...options, topicTag: "AI Threads" });
  assert.equal(report.processed[0]!.outcome, "posted");
  assert.deepEqual(containers, [{ media_type: "TEXT", text: "English version.", topic_tag: "AI Threads" }]);
  assert.deepEqual(published, ["container-1"]);
  assert.equal(state.posts.p1!.targetId, "en-container-1");

  const again = await runCrosspost(state, deps, options);
  assert.equal(again.processed.length, 0);
  assert.equal(calls.length, 1);
});

test("video and carousel media are re-posted from the Korean post", async () => {
  const state = startedLongAgo();
  const { target, containers } = fakeTarget();
  const posts = [
    koPost("video", 50, { media_type: "VIDEO", media_url: "https://cdn/video.mp4" }),
    koPost("album", 40, { media_type: "CAROUSEL_ALBUM", children: { data: [{ id: "c1" }, { id: "c2" }] } })
  ];
  const source = fakeSource(posts, {
    c1: { media_type: "IMAGE", media_url: "https://cdn/1.jpg" },
    c2: { media_type: "VIDEO", media_url: "https://cdn/2.mp4" }
  });
  await runCrosspost(state, { source, target, translations: desk(localizer(english()).localize), now: () => NOW }, options);
  assert.deepEqual(containers, [
    { media_type: "VIDEO", video_url: "https://cdn/video.mp4", text: "English version." },
    { media_type: "IMAGE", image_url: "https://cdn/1.jpg", is_carousel_item: true },
    { media_type: "VIDEO", video_url: "https://cdn/2.mp4", is_carousel_item: true },
    { media_type: "CAROUSEL", children: ["container-2", "container-3"], text: "English version." }
  ]);
});

test("image-only posts go out without calling the model", async () => {
  const state = startedLongAgo();
  const { target, containers } = fakeTarget();
  const { localize, calls } = localizer(english());
  const post = koPost("img", 30, { media_type: "IMAGE", media_url: "https://cdn/i.jpg", text: "" });
  await runCrosspost(state, { source: fakeSource([post]), target, translations: desk(localize), now: () => NOW }, options);
  assert.equal(calls.length, 0);
  assert.deepEqual(containers, [{ media_type: "IMAGE", image_url: "https://cdn/i.jpg" }]);
});

test("skipped posts are recorded and never published", async () => {
  const state = startedLongAgo();
  const { target, containers } = fakeTarget();
  const { localize } = localizer(() => ({ decision: "skip", reason: "About Surfers recruiting." }));
  const report = await runCrosspost(state, { source: fakeSource([koPost("p1", 30)]), target, translations: desk(localize), now: () => NOW }, options);
  assert.equal(report.processed[0]!.outcome, "skipped");
  assert.equal(containers.length, 0);
  assert.equal(state.posts.p1!.status, "skipped");
});

test("a post that keeps failing is retried once, then given up", async () => {
  const state = startedLongAgo();
  const { target } = fakeTarget();
  const { localize, calls } = localizer(() => ({ decision: "failed", reason: "Too long", lastDraft: "x", length: 600 }));
  const deps = { source: fakeSource([koPost("p1", 30)]), target, translations: desk(localize), now: () => NOW };
  const first = await runCrosspost(state, deps, options);
  assert.equal(first.newFailures, 1);
  assert.equal(state.posts.p1!.status, "failed");
  await runCrosspost(state, deps, options);
  assert.equal(state.posts.p1!.status, "gave_up");
  await runCrosspost(state, deps, options);
  assert.equal(calls.length, 2);
});

test("an interrupted publish is finished from the saved container, without re-localizing", async () => {
  const state = startedLongAgo();
  state.posts.p1 = { status: "publishing", containerId: "saved-container", englishLength: 120, sourceTimestamp: NOW.toISOString(), attempts: 0, updatedAt: NOW.toISOString() };
  const { target, containers, published } = fakeTarget();
  const { localize, calls } = localizer(english());
  await runCrosspost(state, { source: fakeSource([koPost("p1", 30)]), target, translations: desk(localize), now: () => NOW }, options);
  assert.equal(calls.length, 0);
  assert.equal(containers.length, 0);
  assert.deepEqual(published, ["saved-container"]);
  assert.equal(state.posts.p1!.status, "posted");
});

test("a quote of an own cross-posted post quotes its English version; links become link previews", async () => {
  const state = startedLongAgo();
  state.posts.older = { status: "posted", targetId: "en-older", sourceTimestamp: NOW.toISOString(), attempts: 0, updatedAt: NOW.toISOString() };
  const { target, containers } = fakeTarget();
  const post = koPost("q", 30, { is_quote_post: true, quoted_post: { id: "older" }, link_attachment_url: "https://example.com/a" });
  await runCrosspost(state, { source: fakeSource([post]), target, translations: desk(localizer(english()).localize), now: () => NOW }, options);
  assert.deepEqual(containers, [
    { media_type: "TEXT", text: "English version.", quote_post_id: "en-older", link_attachment: "https://example.com/a" }
  ]);
});

test("a video Threads cannot fetch is retried once with a re-hosted copy", async () => {
  const state = startedLongAgo();
  const { target, containers, published } = fakeTarget();
  target.waitForContainer = async (id) => {
    if (id === "container-1") throw new Error("Container container-1 is ERROR: UNKNOWN");
  };
  const rehosted: string[] = [];
  const report = await runCrosspost(
    state,
    {
      source: fakeSource([koPost("v", 30, { media_type: "VIDEO", media_url: "https://cdn.example/v.mp4" })]),
      target,
      translations: desk(localizer(english()).localize),
      now: () => NOW,
      rehostMedia: async (url) => {
        rehosted.push(url);
        return "https://github.com/copy.mp4";
      }
    },
    options
  );
  assert.equal(report.processed[0]!.outcome, "posted");
  assert.deepEqual(rehosted, ["https://cdn.example/v.mp4"]);
  assert.equal(containers[1]!.video_url, "https://github.com/copy.mp4");
  assert.deepEqual(published, ["container-2"]);
});

test("min likes picks liked posts from before setup, skips cross-posted ones, and never skips by rule", async () => {
  const state = newState(NOW);
  state.posts.done = { status: "posted", sourceTimestamp: NOW.toISOString(), attempts: 0, updatedAt: NOW.toISOString() };
  const likes: Record<string, number> = { popular: 50, quiet: 3, done: 99 };
  const source = {
    ...fakeSource([koPost("popular", 300), koPost("quiet", 200), koPost("done", 100)]),
    likeCount: async (id: string) => likes[id] ?? 0
  };
  const { target, published } = fakeTarget();
  const { localize, calls } = localizer(english());
  const report = await runCrosspost(state, { source, target, translations: desk(localize), now: () => NOW }, { ...options, minLikes: 10 });
  assert.deepEqual(report.processed.map((p) => p.sourceId), ["popular"]);
  assert.equal(calls[0]!.requested, true);
  assert.equal(published.length, 1);
});

const schedule: QueueSchedule = { intervalHours: 3, startHour: 9, endHour: 20, timeZone: "UTC" };

function queueSource(posts: ThreadsPost[], likes: Record<string, number>) {
  return {
    async listOwnPosts() {
      return posts;
    },
    async getMedia<T extends object>(id: string): Promise<T> {
      const post = posts.find((candidate) => candidate.id === id);
      if (!post) throw new Error("gone");
      return post as T;
    },
    likeCount: async (id: string) => likes[id] ?? 0
  };
}

test("fillQueue queues liked older posts, most liked first, without cross-posted or queued ones", async () => {
  const state = newState(NOW);
  state.posts.done = { status: "posted", sourceTimestamp: NOW.toISOString(), attempts: 0, updatedAt: NOW.toISOString() };
  const posts = [koPost("a", 9000), koPost("b", 8000), koPost("quiet", 7000), koPost("done", 6000)];
  const source = queueSource(posts, { a: 12, b: 300, quiet: 2, done: 999 });
  assert.deepEqual(await fillQueue(state, source, 10), { added: 2, total: 2, scanned: 4 });
  assert.deepEqual(state.queue!.map((item) => item.id), ["b", "a"]);
  assert.equal((await fillQueue(state, source, 10)).added, 0);
});

test("the queue releases one post per slot, inside the hours, and skips stale ones without losing the slot", async () => {
  const state = newState(NOW);
  const posts = [koPost("stale", 9000), koPost("fresh", 8000), koPost("later", 7000)];
  state.queue = posts.map((post) => ({ id: post.id, likes: 10, timestamp: post.timestamp }));
  const { target, published } = fakeTarget();
  const { localize, calls } = localizer((input) =>
    input.text.includes("stale") ? { decision: "skip", reason: "Old news." } : english()()
  );
  const deps = { source: queueSource(posts, {}), target, translations: desk(localize), now: () => NOW };

  const first = await releaseFromQueue(state, deps, options, schedule);
  assert.deepEqual(first.map((item) => item.outcome), ["skipped", "posted"]);
  assert.ok(calls[0]!.publishedAt);
  assert.equal(published.length, 1);
  assert.deepEqual(state.queue.map((item) => item.id), ["later"]);

  assert.deepEqual(await releaseFromQueue(state, deps, options, schedule), [], "the next slot is 3 hours away");
  const later = new Date(NOW.getTime() + 3 * 3600_000);
  assert.equal(queueSlotOpen(state, schedule, later), true);
  assert.equal(queueSlotOpen(state, schedule, new Date("2026-12-12T21:00:00Z")), false, "outside the hours");
});

test("pruning keeps posted records for good, so old posts are never cross-posted twice", () => {
  const state = newState(NOW);
  const old = "2026-01-01T00:00:00.000Z";
  state.posts.posted = { status: "posted", sourceTimestamp: old, attempts: 0, updatedAt: old };
  state.posts.skipped = { status: "skipped", sourceTimestamp: old, attempts: 0, updatedAt: old };
  state.posts.recent = { status: "skipped", sourceTimestamp: old, attempts: 0, updatedAt: NOW.toISOString() };
  assert.deepEqual(Object.keys(pruneState(state, NOW).posts).sort(), ["posted", "recent"]);
});

test("images with Korean text in a carousel are swapped for their English versions, videos are left alone", async () => {
  const state = startedLongAgo();
  const { target, containers } = fakeTarget();
  const post = koPost("c", 30, { media_type: "CAROUSEL_ALBUM", children: { data: [{ id: "i1" }, { id: "v1" }, { id: "i2" }] } });
  const source = fakeSource([post], {
    i1: { media_type: "IMAGE", media_url: "https://cdn/i1.jpg" },
    v1: { media_type: "VIDEO", media_url: "https://cdn/v1.mp4" },
    i2: { media_type: "IMAGE", media_url: "https://cdn/i2.jpg" }
  });
  const report = await runCrosspost(
    state,
    {
      source,
      target,
      translations: desk(localizer(english()).localize, (url) => (url.endsWith("i1.jpg") ? "https://github.com/i1-en.png" : undefined)),
      now: () => NOW
    },
    options
  );
  assert.equal(report.processed[0]!.imagesTranslated, 1);
  assert.deepEqual(
    containers.slice(0, 3).map((c) => c.image_url ?? c.video_url),
    ["https://github.com/i1-en.png", "https://cdn/v1.mp4", "https://cdn/i2.jpg"]
  );
});

test("the global account's own past liked posts are queued, not its cross-posts or newer posts, and take turns with Korean ones", async () => {
  const state = newState(new Date(NOW.getTime() - 60 * 60_000));
  state.posts.k1 = { status: "posted", targetId: "en-cross", sourceTimestamp: NOW.toISOString(), attempts: 0, updatedAt: NOW.toISOString() };
  state.queue = [
    { id: "ko-a", likes: 500, timestamp: NOW.toISOString() },
    { id: "ko-b", likes: 100, timestamp: NOW.toISOString() }
  ];
  const enPosts = [koPost("en-old", 9000), koPost("en-big", 8000), koPost("en-cross", 9000), koPost("en-new", 10), koPost("en-quiet", 9000)];
  const source = queueSource(enPosts, { "en-old": 20, "en-big": 90, "en-cross": 50, "en-new": 50, "en-quiet": 3 });
  assert.equal((await fillQueue(state, source, 10, "en")).added, 2);
  assert.deepEqual(state.queue!.map((item) => item.id), ["ko-a", "en-big", "ko-b", "en-old"]);
  assert.deepEqual(interleaveQueue([]), []);
});

test("a queued English post goes out again with its own text, read from the English account, without image translation", async () => {
  const state = newState(NOW);
  const enPost = koPost("en-old", 9000, { text: "An old English hit." });
  state.queue = [{ id: "en-old", account: "en", likes: 20, timestamp: enPost.timestamp }];
  const { target, containers } = fakeTarget();
  const { localize, calls } = localizer((input) => ({ decision: "post", text: input.text, length: input.text.length, revisions: 0 }));
  const report = await releaseFromQueue(
    state,
    {
      source: queueSource([], {}),
      englishSource: queueSource([enPost], {}),
      target,
      translations: desk(localize, () => "never"),
      now: () => NOW
    },
    options,
    schedule
  );
  assert.equal(report[0]!.outcome, "posted");
  assert.equal(calls[0]!.alreadyEnglish, true);
  assert.equal(containers[0]!.text, "An old English hit.");
  assert.equal(containers[0]!.media_type, "TEXT");
  assert.equal(state.posts["en-old"]!.status, "posted");
});

/** A desk that starts empty, as while the Mac is still writing. */
function slowDesk() {
  const ready = new Map<string, Translation>();
  const desk: TranslationDesk = {
    find: async ({ id }) => ready.get(id),
    drop: async (id) => void ready.delete(id)
  };
  const write = (id: string, source: string, result: LocalizeResult = english()()) => ready.set(id, { source, result, images: {} });
  return { desk, ready, write };
}

test("a post is asked of the Mac, waits without counting as a failure, and goes out once written", async () => {
  const state = startedLongAgo();
  const { target, published } = fakeTarget();
  const { desk: translations, ready, write } = slowDesk();
  const post = koPost("p1", 30, { media_type: "IMAGE", media_url: "https://cdn/i.jpg" });
  const deps = { source: fakeSource([post]), target, translations, now: () => NOW };
  const first = await runCrosspost(state, deps, options);
  assert.deepEqual([first.processed.length, first.newFailures, first.translating], [0, 0, 1]);
  assert.equal(state.posts.p1, undefined);
  assert.deepEqual(state.translationRequests!.map(({ id, images }) => [id, images]), [["p1", ["https://cdn/i.jpg"]]]);

  const later = new Date(NOW.getTime() + 600_000);
  await runCrosspost(state, { ...deps, now: () => later }, options);
  assert.equal(state.translationRequests![0]!.askedAt, NOW.toISOString(), "still the same request");

  write("p1", post.text!);
  const last = await runCrosspost(state, deps, options);
  assert.equal(last.processed[0]!.outcome, "posted");
  assert.equal(published.length, 1);
  assert.deepEqual(state.translationRequests, []);
  assert.equal(ready.size, 0);
});

test("a post edited after it was written is asked for again; so is one the model failed on", async () => {
  const state = startedLongAgo();
  const { target, published } = fakeTarget();
  const { desk: translations, ready, write } = slowDesk();
  const deps = { source: fakeSource([koPost("p1", 30)]), target, translations, now: () => NOW };
  write("p1", "예전 글");
  assert.equal((await runCrosspost(state, deps, options)).translating, 1);
  assert.equal(ready.size, 0);
  write("p1", "한국어 글 p1", { decision: "failed", reason: "Too long" });
  assert.equal((await runCrosspost(state, deps, options)).newFailures, 1);
  assert.deepEqual([ready.size, state.translationRequests!.length], [0, 0]);
  assert.equal((await runCrosspost(state, deps, options)).translating, 1);
  assert.equal(published.length, 0);
});

test("a post the Mac took too long for, or one picked by hand, still goes out; a deleted one is forgotten", async () => {
  const state = startedLongAgo();
  const { target } = fakeTarget();
  const { desk: translations, write } = slowDesk();
  const old = koPost("old", 40 * 60);
  const picked = koPost("picked", 50 * 60);
  const ask = (id: string, requested: boolean) => ({ id, askedAt: NOW.toISOString(), input: { text: `한국어 글 ${id}`, media: "text" as const, requested }, images: [] });
  state.translationRequests = [ask("old", false), ask("picked", true), ask("deleted", false)];
  const deps = { source: { ...queueSource([old, picked], {}), listOwnPosts: async () => [] }, target, translations, now: () => NOW };
  assert.equal((await runCrosspost(state, deps, options)).translating, 2);
  const [first, second] = state.translationRequests!;
  assert.ok(first!.input.publishedAt, "the model may skip it as old news");
  assert.deepEqual([second!.input.requested, second!.input.publishedAt], [true, undefined]);
  write("old", old.text!);
  write("picked", picked.text!);
  assert.deepEqual((await runCrosspost(state, deps, options)).processed.map((item) => item.outcome), ["posted", "posted"]);
});

test("a queued post waits at the front for its English version without using up the slot", async () => {
  const state = newState(NOW);
  const posts = [koPost("a", 9000), koPost("b", 8000)];
  state.queue = posts.map((post) => ({ id: post.id, likes: 10, timestamp: post.timestamp }));
  const { target } = fakeTarget();
  const { desk: translations, write } = slowDesk();
  const deps = { source: queueSource(posts, {}), target, translations, now: () => NOW };
  assert.deepEqual(await releaseFromQueue(state, deps, options, schedule), []);
  assert.deepEqual([state.queue.map((item) => item.id), state.lastQueuedPostAt], [["a", "b"], undefined]);
  assert.equal((await runCrosspost(state, { ...deps, source: fakeSource([]) }, options)).translating, 0, "left to the queue");
  write("a", posts[0]!.text!);
  assert.equal((await releaseFromQueue(state, deps, options, schedule))[0]!.outcome, "posted");
});
