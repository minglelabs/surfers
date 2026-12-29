import test from "node:test";
import assert from "node:assert/strict";
import { newState, type YoutubeFeedItem } from "./state.js";
import type { ThreadsPost } from "./threads-api.js";
import { parseClientFile, YoutubeClient, YoutubeError } from "./youtube-api.js";
import { keepShort, steadyFetch } from "./youtube-media.js";
import { embedLikes, likesIn } from "./threads-likes.js";
import { updateYoutubeFeed } from "./youtube-feed.js";
import { bodyLength, captionRoom, captionsFor, fitNarration, layoutFor, narrationLines, phraseRows, titleRows, uploadDescription, uploadTitle, wrap } from "./youtube-layout.js";
import { newYoutubeState, nextPosts, nextQueued, runEdits, runYoutube, type YoutubeDeps, type YoutubeOptions, type YoutubeState } from "./youtube.js";

const NOW = new Date("2026-12-22T12:00:00Z");
const options: YoutubeOptions = { handle: "@surfersai", privacy: "public", minAgeMinutes: 15, minLikes: 10, maxAttempts: 2, maxPerRun: 1 };
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function item(id: string, minutes: number, extra: Partial<YoutubeFeedItem> = {}): YoutubeFeedItem {
  return {
    id,
    permalink: `https://www.threads.com/@surfers.ai/post/${id}`,
    text: `본문 ${id}`,
    timestamp: minutesAgo(minutes),
    videos: ["https://cdn.example/v.mp4"],
    fetchedAt: minutesAgo(0),
    ...extra
  };
}

function started(minutes = 600): YoutubeState {
  return newYoutubeState(new Date(NOW.getTime() - minutes * 60_000));
}

function setup(feed: YoutubeFeedItem[], extra: { handle?: string; existing?: string; makeError?: Error; uploadError?: Error; coverError?: Error; statuses?: object[]; likes?: (permalink: string) => number } = {}) {
  const uploads: Array<{ title: string; description: string; privacy: string; publishAt?: string | undefined }> = [];
  const notes: string[] = [];
  const covers: string[][] = [];
  let made = 0;
  const deps: YoutubeDeps = {
    feed,
    now: () => NOW,
    target: {
      channel: async () => ({ id: "c", title: "Surfers", handle: extra.handle ?? "@surfersai", uploads: "UU" }),
      findUpload: async () => extra.existing,
      upload: async (_file, meta) => {
        if (extra.uploadError) throw extra.uploadError;
        uploads.push(meta);
        return `yt${uploads.length}`;
      },
      statuses: async (ids) => (extra.statuses as never) ?? ids.map((id) => ({ id, uploadStatus: "processed", blocked: false })),
      setCover: async (id, file) => {
        if (extra.coverError) throw extra.coverError;
        covers.push([id, file]);
      }
    },
    make: async () => {
      made++;
      if (extra.makeError) throw extra.makeError;
      return { file: "short.mp4", title: "제목 <1>", synthetic: false, seconds: 30, notes: [], cover: "cover.jpg" };
    },
    likes: async (permalink) => (extra.likes ? extra.likes(permalink) : 10),
    persist: async () => undefined,
    notify: async (message) => void notes.push(message),
    log: () => undefined
  };
  return { deps, uploads, notes, covers, made: () => made };
}

test("the feed lists posts with video and reuses carousel links", async () => {
  const lookups: string[] = [];
  const posts: ThreadsPost[] = [
    { id: "v", media_type: "VIDEO", media_url: "https://cdn/v", text: "영상", timestamp: "2026-12-22T10:00:00+0000", permalink: "p/v" },
    { id: "t", media_type: "TEXT_POST", text: "글", timestamp: "2026-12-22T10:00:00+0000" },
    { id: "c", media_type: "CAROUSEL_ALBUM", timestamp: "2026-12-22T09:00:00+0000", children: { data: [{ id: "c1" }, { id: "c2" }] } }
  ];
  const source = {
    listOwnPosts: async () => posts,
    getMedia: async <T extends object>(id: string) => {
      lookups.push(id);
      return { media_type: id === "c1" ? "IMAGE" : "VIDEO", media_url: `https://cdn/${id}` } as T;
    }
  };
  const state = newState(NOW);
  assert.equal(await updateYoutubeFeed(state, source, NOW), 2);
  assert.deepEqual(state.youtubeFeed?.map((entry) => entry.videos), [["https://cdn/v"], ["https://cdn/c2"]]);
  await updateYoutubeFeed(state, source, new Date(NOW.getTime() + 60 * 60_000));
  assert.deepEqual(lookups, ["c1", "c2"]);
  await updateYoutubeFeed(state, source, new Date(NOW.getTime() + 8 * 60 * 60_000));
  assert.equal(lookups.length, 4);
});

test("narration leaves out links, emoji and chat filler but keeps the words", () => {
  assert.deepEqual(narrationLines("아인슈타인 vs 호킹 ㄷㄷ;;\n\n🔥 놀랍다 https://a.b/c\n- 첫째 항목\nhttps://x.com/1\n\"1984년\"\n👇"), [
    "아인슈타인 vs 호킹",
    "놀랍다",
    "첫째 항목",
    '"1984년"'
  ]);
});

test("rows stay within the width and captions cover the whole line", () => {
  assert.ok(wrap("사람들은 이제 다리오 아모데이를 빅 브라더에 비유하고 있습니다", 18).every((row) => row.length <= 18));
  assert.ok(wrap("가".repeat(50), 18).every((row) => row.length <= 18));
  const captions = captionsFor("하나 둘 셋 넷 다섯 여섯 일곱 여덟 아홉 열 열하나 열둘 열셋 열넷 열다섯 열여섯", 1, 6);
  assert.ok(captions.length > 1);
  assert.ok(captions.every((caption) => caption.rows <= 2));
  assert.ok(Math.abs(captions.reduce((sum, caption) => sum + caption.duration, 0) - 6) < 1e-9);
  assert.ok(titleRows("아주 긴 제목이 들어와도 화면을 다 덮지는 않게 합니다 정말로요").length <= 3);
});

test("text sits right above a wide video and on top of a tall one", () => {
  for (const shape of [{ width: 1920, height: 1080 }, { width: 960, height: 720 }, { width: 720, height: 720 }]) {
    const layout = layoutFor(shape, 2);
    const top = (1 - (9 / 16) * (shape.height / shape.width)) / 2;
    assert.equal(layout.overlay, false);
    assert.ok(layout.captionY(2) < top && layout.subtitleY < top);
    assert.ok(layout.titleY > 0.03 && layout.titleY < layout.captionY(2) - 0.05, JSON.stringify([layout.titleY, layout.captionY(2)]));
  }
  assert.equal(layoutFor({ width: 1080, height: 1920 }, 2).overlay, true);
});

test("captions break where suggested, but never change the text", () => {
  const line = "사람들은 이제 다리오 아모데이를 빅 브라더에 비유하고 있습니다";
  const rows = ["사람들은 이제", "다리오 아모데이를", "빅 브라더에 비유하고 있습니다"];
  assert.deepEqual(phraseRows(line, rows), rows);
  assert.deepEqual(phraseRows(line, ["사람들은", "다리오 아모데이를"]), wrap(line, 18));
  assert.deepEqual(phraseRows(line, [line]), wrap(line, 18));
  assert.equal(captionsFor(line, 0, 3, rows, 3).length, 1);
  assert.deepEqual(captionsFor("가 나 다 라", 0, 4, ["가", "나", "다", "라"], 3).map((caption) => caption.rows), [2, 2]);
});

test("three caption rows only where they stay clear of the title", () => {
  for (const shape of [{ width: 1920, height: 1080 }, { width: 960, height: 720 }, { width: 720, height: 720 }]) {
    const rows = captionRoom(shape, 2);
    const layout = layoutFor(shape, 2, rows);
    const titleBottom = layout.titleY + 0.056 * 0.95;
    assert.ok(titleBottom <= layout.captionY(rows) - (rows * 0.056 * 0.62) / 2 + 1e-9, JSON.stringify([shape, rows]));
  }
  assert.equal(captionRoom({ width: 960, height: 720 }, 2), 3);
  assert.equal(captionRoom({ width: 720, height: 720 }, 2), 2);
});

test("a long video is cut where a sentence ends and stays a Short", () => {
  assert.equal(bodyLength(60, 10, []), 60);
  assert.equal(bodyLength(400, 15, []), 160);
  const cues = [{ s: 100, e: 150, t: {} }, { s: 150, e: 170, t: {} }];
  assert.ok(Math.abs(bodyLength(400, 15, cues) - 150.2) < 1e-9);
  assert.equal(fitNarration([{ duration: 50 }, { duration: 50 }], 90).length, 1);
});

test("titles and descriptions follow YouTube's rules", () => {
  assert.equal(uploadTitle("<b>제목</b>"), "b제목/b");
  assert.equal([...uploadTitle("가".repeat(150))].length, 100);
  assert.ok(uploadDescription("본문 <링크>", "https://t/p").endsWith("https://t/p"));
  assert.doesNotMatch(uploadDescription("본문 <링크>", "p"), /[<>]/);
});

test("only new posts with video are due, oldest first", () => {
  const state = started(120);
  state.posts.done = { status: "uploaded", permalink: "", attempts: 1, updatedAt: NOW.toISOString() };
  const feed = [item("young", 5), item("b", 30), item("a", 60), item("done", 70), item("old", 500), item("pictures", 40, { videos: [] })];
  state.likes = Object.fromEntries(feed.map((entry) => [entry.id, { count: 10, at: NOW.toISOString() }]));
  assert.deepEqual(nextPosts(feed, state, { ...options, maxPerRun: 9 }, NOW).map((entry) => entry.id), ["a", "b"]);
});

test("a post waits until it has enough likes, read once an hour", async () => {
  const state = started();
  const counts: Record<string, number> = { few: 9, liked: 10 };
  const asked: string[] = [];
  const { deps, uploads } = setup([item("few", 90), item("liked", 60)], {
    likes: (permalink) => {
      const id = permalink.split("/").pop()!;
      asked.push(id);
      return counts[id]!;
    }
  });
  const runAfter = (minutes: number) => runYoutube(state, { ...deps, now: () => new Date(NOW.getTime() + minutes * 60_000) }, options);
  await runAfter(0);
  counts.few = 12;
  await runAfter(10);
  assert.deepEqual([Object.keys(state.posts), asked], [["liked"], ["few", "liked"]]);
  await runAfter(61);
  assert.deepEqual([Object.keys(state.posts), uploads.length], [["liked", "few"], 2]);
  await runAfter(130);
  assert.deepEqual([asked.length, state.likes], [3, {}]);
});

test("likes that cannot be read keep the last count, and are reported once after a day", async () => {
  const state = started();
  state.likes = { a: { count: 4, at: minutesAgo(90) } };
  const { deps, uploads, notes } = setup([item("a", 100)], {
    likes: () => {
      throw new Error("The embed page answered 429.");
    }
  });
  for (const hours of [0, 12, 25, 27]) await runYoutube(state, { ...deps, now: () => new Date(NOW.getTime() + hours * 3600_000) }, options);
  assert.equal(state.likes.a?.count, 4);
  assert.deepEqual([uploads.length, notes.length], [0, 1]);
  await runYoutube(state, { ...deps, likes: async () => 30, now: () => new Date(NOW.getTime() + 29 * 3600_000) }, options);
  assert.deepEqual([uploads.length, state.likesUnread], [1, undefined]);
});

test("likes are the first count on the embed page", async () => {
  const page = (...counts: string[]) =>
    `<b class="ActionBarCount">8</b><div class="ActionBarContainer">${counts
      .map((count) => `<span class="ActionBarIcon"><svg></svg>${count && `<span class="ActionBarCount">${count}</span>`}</span>`)
      .join("")}</div>`;
  assert.deepEqual([likesIn(page("469", "84")), likesIn(page("", "3")), likesIn(page("1,234", "")), likesIn(page("1.2K", "5"))], [469, 0, 1234, 1200]);
  // The post we quote comes first, with its own counts.
  assert.deepEqual([likesIn(page("2.4K", "101") + page("1", "1")), likesIn(page("2.4K", "101") + page("", "1"))], [1, 0]);
  assert.throws(() => likesIn("<html></html>"), /no counts/);
  assert.throws(() => likesIn(page("many")), /unknown count: many/);
  const urls: string[] = [];
  const fake = (async (url: string) => {
    urls.push(url);
    return urls.length > 1 ? new Response("", { status: 429 }) : new Response(page("7"));
  }) as unknown as typeof fetch;
  assert.equal(await embedLikes("https://www.threads.com/@a/post/b/", fake), 7);
  await assert.rejects(embedLikes("https://www.threads.com/@a/post/b", fake), /answered 429/);
  assert.deepEqual(new Set(urls), new Set(["https://www.threads.com/@a/post/b/embed/"]));
});

test("a post is uploaded once", async () => {
  const state = started();
  const { deps, uploads } = setup([item("a", 60)]);
  assert.equal(await runYoutube(state, deps, options), 0);
  await runYoutube(state, deps, options);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]!.title, "제목 1");
  assert.match(uploads[0]!.description, /post\/a$/);
  assert.equal(state.posts.a?.videoId, "yt1");
});

test("an upload already on the channel is not repeated", async () => {
  const state = started();
  const { deps, uploads, made } = setup([item("a", 60)], { existing: "ytX" });
  await runYoutube(state, deps, options);
  assert.equal(uploads.length + made(), 0);
  assert.equal(state.posts.a?.videoId, "ytX");
});

const queued = (id: string, publishAt?: string) => ({
  id, permalink: `p/${id}`, file: `${id}.mp4`, title: id, description: id, synthetic: false, publishAt
});

test("queued Shorts go up scheduled, after new posts and only close to their time", async () => {
  const state = started();
  state.queue = [queued("q1", "2026-12-23T03:00:00.000Z"), queued("q2", "2026-12-26T03:00:00.000Z")];
  const { deps, uploads } = setup([item("a", 60)]);
  for (let i = 0; i < 4; i++) await runYoutube(state, deps, options);
  assert.deepEqual(uploads.map((upload) => upload.publishAt), [undefined, "2026-12-23T03:00:00.000Z"]);
  assert.deepEqual(state.queue.map((entry) => entry.id), ["q2"]);
  assert.equal(state.posts.q1?.status, "uploaded");
});

test("a queued Short without a time goes public before everything else", async () => {
  const state = started();
  state.queue = [queued("q1"), queued("q2", "2026-12-23T03:00:00.000Z")];
  const { deps, uploads } = setup([item("a", 60)]);
  await runYoutube(state, deps, options);
  assert.deepEqual([uploads[0]?.title, uploads[0]?.publishAt, uploads[0]?.privacy], ["q1", undefined, "public"]);
  assert.deepEqual(state.queue.map((entry) => entry.id), ["q2"]);
});

test("a queued Short marked first goes up before new posts, but only close to its time", async () => {
  const state = started();
  state.queue = [
    { ...queued("q1", "2026-12-23T03:00:00.000Z"), first: true },
    { ...queued("q2", "2026-12-26T03:00:00.000Z"), first: true }
  ];
  const { deps, uploads } = setup([item("a", 60)]);
  for (let i = 0; i < 3; i++) await runYoutube(state, deps, options);
  assert.deepEqual(uploads.map((upload) => upload.publishAt), ["2026-12-23T03:00:00.000Z", undefined]);
  assert.deepEqual(state.queue.map((entry) => entry.id), ["q2"]);
});

test("a post in the queue is not uploaded as a new post as well", async () => {
  const state = started();
  state.queue = [queued("a", "2026-12-26T03:00:00.000Z")];
  const { deps, uploads } = setup([item("a", 60)]);
  await runYoutube(state, deps, options);
  assert.equal(uploads.length, 0);
});

test("a late queue moves on by whole days and keeps its rhythm", () => {
  const state = started();
  state.queue = [queued("q1", "2026-12-20T09:00:00.000Z"), queued("q2", "2026-12-20T12:00:00.000Z")];
  assert.equal(nextQueued(state, NOW)?.publishAt, "2026-12-23T09:00:00.000Z");
  assert.equal(state.queue[1]?.publishAt, "2026-12-23T12:00:00.000Z");
});

test("after the daily limit nothing is made or uploaded for a while", async () => {
  const state = started();
  const { deps, made } = setup([item("a", 60)], { uploadError: new YoutubeError("full", 400, "uploadLimitExceeded") });
  assert.equal(await runYoutube(state, deps, options), 0);
  assert.equal(await runYoutube(state, deps, options), 0);
  assert.equal(made(), 1);
  assert.equal(state.posts.a, undefined);
  assert.equal(await runYoutube(state, { ...deps, now: () => new Date(NOW.getTime() + 4 * 3600_000) }, options), 0);
  assert.equal(made(), 2);
});

test("nothing goes to another channel", async () => {
  const { deps, uploads } = setup([item("a", 60)], { handle: "@someoneelse" });
  await assert.rejects(runYoutube(started(), deps, options), /not @surfersai/);
  assert.equal(uploads.length, 0);
});

test("a broken video is retried, then given up with a notice", async () => {
  const state = started();
  const { deps, notes } = setup([item("a", 60)], { makeError: new Error("broken") });
  assert.equal(await runYoutube(state, deps, options), 1);
  assert.equal(state.posts.a?.status, "failed");
  await runYoutube(state, deps, options);
  assert.equal(state.posts.a?.status, "gave_up");
  assert.equal(notes.length, 1);
});

test("a quota or sign-in error does not use up the post's attempts", async () => {
  const state = started();
  const { deps } = setup([item("a", 60)], { uploadError: new YoutubeError("quota", 403, "quotaExceeded") });
  await assert.rejects(runYoutube(state, deps, options), /quota/);
  assert.equal(state.posts.a, undefined);
});

test("a takedown pauses uploads", async () => {
  for (const statuses of [[], [{ id: "yt1", uploadStatus: "rejected", rejectionReason: "copyright", blocked: false }]]) {
    const state = started();
    state.posts.x = { status: "uploaded", videoId: "yt1", permalink: "", attempts: 1, updatedAt: minutesAgo(30), uploadedAt: minutesAgo(30) };
    const { deps, uploads, notes } = setup([item("a", 60)], { statuses });
    await runYoutube(state, deps, options);
    await runYoutube(state, deps, options);
    assert.ok(state.paused);
    assert.equal(uploads.length, 0);
    assert.equal(notes.length, 1);
  }
});

test("only a desktop client file is accepted", () => {
  assert.equal(parseClientFile('{"installed":{"client_id":"id"}}').client_id, "id");
  assert.throws(() => parseClientFile('{"web":{"client_id":"id"}}'), /데스크톱/);
});

test("API errors carry the reason but not the token", async () => {
  const fake = (async () =>
    new Response(JSON.stringify({ error: { message: "nope", errors: [{ reason: "quotaExceeded" }] } }), { status: 403 })) as typeof fetch;
  await assert.rejects(new YoutubeClient("SECRET", fake).channel(), (error: YoutubeError) => {
    assert.equal(error.reason, "quotaExceeded");
    assert.doesNotMatch(error.message, /SECRET/);
    return true;
  });
});

test("a scheduled video is private until its time", async () => {
  const bodies: string[] = [];
  const fake = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") bodies.push(String(init.body));
    return new Response(JSON.stringify({ id: "v" }), { headers: { location: "https://upload.example/1" } });
  }) as typeof fetch;
  const client = new YoutubeClient("t", fake);
  const meta = { title: "t", description: "d", synthetic: false, privacy: "public" };
  await client.upload("package.json", { ...meta, publishAt: "2026-12-23T03:00:00Z" });
  await client.upload("package.json", meta);
  const [scheduled, direct] = bodies.map((body) => JSON.parse(body).status);
  assert.deepEqual([scheduled.privacyStatus, scheduled.publishAt], ["private", "2026-12-23T03:00:00Z"]);
  assert.deepEqual([direct.privacyStatus, direct.publishAt], ["public", undefined]);
});

test("a broken connection is tried again, and gives up with the reason", async (t) => {
  let calls = 0;
  const broken = () => Promise.reject(new TypeError("fetch failed", { cause: new Error("ECONNRESET") }));
  t.mock.method(globalThis, "fetch", () => (++calls < 3 ? broken() : Promise.resolve(new Response("ok"))));
  assert.equal(await (await steadyFetch("http://127.0.0.1:1/x", {}, 4, 1)).text(), "ok");
  assert.equal(calls, 3);
  t.mock.method(globalThis, "fetch", broken);
  await assert.rejects(steadyFetch("http://127.0.0.1:1/x", {}, 2, 1), /127\.0\.0\.1:1: ECONNRESET/);
});

test("a correction that would wrap onto the picture is dropped", () => {
  assert.equal(keepShort("One model, one model attacking us should", "One model attacking us should", 32), "One model attacking us should");
  assert.equal(keepShort("Claude Opus", "clawed opus", 32), "Claude Opus");
});

test("Shorts for Instagram are made once, handed over, and reused for YouTube", async () => {
  const state = started();
  const feed = [item("a", 60), item("b", 30), item("young", 5)];
  const made: string[] = [];
  const shared: string[] = [];
  let offline = true;
  const deps = {
    wanted: feed,
    make: async (post: YoutubeFeedItem) => {
      made.push(post.id);
      return { file: `made/${post.id}.mp4`, title: `제목 ${post.id}`, synthetic: false, seconds: 30, notes: [] };
    },
    share: async (id: string) => {
      if (offline) throw new Error("offline");
      shared.push(id);
    },
    remove: async () => undefined,
    persist: async () => undefined,
    log: () => undefined,
    now: () => NOW
  };
  assert.equal(await runEdits(state, deps, options), 1);
  assert.deepEqual([made, shared], [["b"], []]);
  offline = false;
  await runEdits(state, deps, options);
  await runEdits(state, deps, options);
  assert.deepEqual(made, ["b", "a"]);
  assert.deepEqual(shared.sort(), ["a", "b"]);

  const youtube = setup([feed[0]!]);
  await runYoutube(state, youtube.deps, options);
  assert.equal(youtube.made(), 0);
  assert.equal(youtube.uploads[0]!.title, "제목 a");
});

test("a cover goes on once YouTube has processed the video, and only once", async () => {
  const state = started();
  const statuses = [{ id: "yt1", uploadStatus: "uploaded", blocked: false }];
  const { deps, covers } = setup([item("a", 60)], { statuses });
  await runYoutube(state, deps, options);
  await runYoutube(state, deps, options);
  assert.deepEqual(covers, []);
  statuses[0]!.uploadStatus = "processed";
  await runYoutube(state, deps, options);
  await runYoutube(state, deps, options);
  assert.deepEqual(covers, [["yt1", "cover.jpg"]]);
  assert.equal(state.posts.a!.cover, undefined);
});

test("the newest covers go first, and too many at once only means a pause", async () => {
  const state = started();
  for (const [id, minutes] of [["old", 900], ["new", 100]] as const) {
    state.posts[id] = { status: "uploaded", permalink: id, videoId: `v-${id}`, attempts: 1, updatedAt: minutesAgo(minutes), uploadedAt: minutesAgo(minutes), cover: `${id}.jpg` };
  }
  const { deps, covers } = setup([], { statuses: ["v-old", "v-new"].map((id) => ({ id, uploadStatus: "processed", blocked: false })) });
  const setCover = deps.target.setCover;
  deps.target.setCover = async (id, file) => {
    if (covers.length > 0) throw new YoutubeError("too many", 429, "uploadRateLimitExceeded");
    await setCover(id, file);
  };
  await runYoutube(state, deps, options);
  assert.deepEqual(covers, [["v-new", "new.jpg"]]);
  assert.deepEqual([state.posts.old!.cover, state.posts.old!.coverTries], ["old.jpg", undefined]);
  assert.equal(state.coversAfter, new Date(NOW.getTime() + 3600_000).toISOString());
  deps.target.setCover = setCover;
  await runYoutube(state, { ...deps, now: () => new Date(NOW.getTime() + 61 * 60_000) }, options);
  assert.deepEqual(covers[1], ["v-old", "old.jpg"]);
});

test("a video YouTube never finishes processing is reported once", async () => {
  const state = started();
  const { deps, notes } = setup([item("a", 60)], { statuses: [{ id: "yt1", uploadStatus: "uploaded", blocked: false }] });
  for (const hours of [0, 1, 25, 26]) await runYoutube(state, { ...deps, now: () => new Date(NOW.getTime() + hours * 3600_000) }, options);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /처리하다 멈춘 영상.*제목/);
  assert.equal(state.paused, undefined);
});

test("a refused cover waits hours, is given up in the end, and never stops uploads", async () => {
  const state = started();
  const { deps, uploads } = setup([item("a", 60), item("b", 50), item("c", 40)], { coverError: new Error("daily limit") });
  await runYoutube(state, deps, options);
  await runYoutube(state, deps, options);
  assert.equal(state.coversAfter, new Date(NOW.getTime() + 3 * 3600_000).toISOString());
  await runYoutube(state, deps, options);
  assert.equal(uploads.length, 3);
  assert.equal(state.posts.a!.coverTries, 1);
  for (let i = 1; i <= 7; i++) await runYoutube(state, { ...deps, now: () => new Date(NOW.getTime() + i * 3 * 3600_000) }, options);
  assert.equal(state.posts.a!.cover, undefined);
  assert.equal(state.posts.b!.cover, "cover.jpg");
});
