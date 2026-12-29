// Uploads Korean Threads posts with video to YouTube as Shorts once they have enough likes on Threads,
// one per run, oldest first, and finished Shorts of older posts from a queue.
// If YouTube takes a video down, uploads stop until the owner has looked: three copyright strikes
// can close a channel.

import type { YoutubeFeedItem } from "./state.js";
import type { Short } from "./youtube-media.js";
import type { Channel, VideoStatus } from "./youtube-api.js";
import { YoutubeError } from "./youtube-api.js";
import { uploadDescription, uploadTitle } from "./youtube-layout.js";

export type YoutubeRecord = {
  status: "uploaded" | "failed" | "gave_up" | "taken_down";
  permalink: string;
  attempts: number;
  videoId?: string | undefined;
  title?: string | undefined;
  reason?: string | undefined;
  uploadedAt?: string | undefined;
  updatedAt: string;
  /** Cover still to be put on the video: YouTube takes it only after processing. */
  cover?: string | undefined;
  coverTries?: number | undefined;
};

export type YoutubeState = {
  version: 1;
  /** Posts published before this moment are not uploaded. */
  startedAt: string;
  /** Why uploads are stopped; cleared with the resume command. */
  paused?: string | undefined;
  posts: Record<string, YoutubeRecord>;
  /** Finished Shorts waiting to be uploaded, in the order they go public. */
  queue?: QueuedShort[] | undefined;
  /** YouTube refused more uploads for the day; nothing is tried before this moment. */
  limitedUntil?: string | undefined;
  /** Shorts made ahead for Instagram, by post id; the YouTube upload uses the same file. */
  made?: Record<string, MadeShort> | undefined;
  /** YouTube refused a cover; none is tried before this moment. */
  coversAfter?: string | undefined;
  /** Likes on Threads of the posts that wait for enough of them. */
  likes?: Record<string, { count: number; at: string }> | undefined;
  /** Since when no likes could be read at all, and whether the owner was told. */
  likesUnread?: { since: string; told?: boolean | undefined } | undefined;
};

export type MadeShort = {
  attempts: number;
  madeAt: string;
  /** Left out while making it has failed. */
  short?: Short | undefined;
  /** Handed over to the Instagram step. */
  shared?: boolean | undefined;
};

export type QueuedShort = {
  id: string;
  permalink: string;
  file: string;
  title: string;
  description: string;
  synthetic: boolean;
  /** Left out: goes public at once, as soon as YouTube takes it. */
  publishAt?: string | undefined;
  /** Goes up before new posts once its time is close (older posts that did well). */
  first?: boolean | undefined;
  attempts?: number | undefined;
  cover?: string | undefined;
};

export type YoutubeTarget = {
  channel(): Promise<Channel>;
  findUpload(channel: Channel, permalink: string): Promise<string | undefined>;
  upload(file: string, meta: { title: string; description: string; synthetic: boolean; privacy: string; publishAt?: string | undefined }): Promise<string>;
  statuses(ids: string[]): Promise<VideoStatus[]>;
  setCover(videoId: string, file: string): Promise<void>;
};

export type YoutubeDeps = {
  feed: YoutubeFeedItem[];
  target: YoutubeTarget;
  make(item: YoutubeFeedItem): Promise<Short>;
  /** Likes a post has on Threads right now. */
  likes(permalink: string): Promise<number>;
  persist(state: YoutubeState): Promise<void>;
  notify(message: string): Promise<void>;
  log(message: string): void;
  now?: () => Date;
};

export type YoutubeOptions = {
  handle: string;
  privacy: string;
  minAgeMinutes: number;
  /** A post waits until it has this many likes on Threads. */
  minLikes: number;
  maxAttempts: number;
  maxPerRun: number;
};

/** Uploads are watched for takedowns this long. */
const WATCH_DAYS = 14;
const HOUR = 60 * 60 * 1000;
/** Queued Shorts go up this long before they are due, so a day without uploads does no harm. */
const QUEUE_LEAD = 48 * HOUR;
/** How long to wait after YouTube's daily limit; it frees up bit by bit. */
const LIMIT_PAUSE = 3 * HOUR;
/** Shorter when a finished Short is next in line: trying it again costs nothing. */
const LIMIT_PAUSE_URGENT = HOUR;
/** Likes of waiting posts are read again this often. */
const LIKES_EVERY = HOUR;
const LIKES_AT_ONCE = 4;
/** Without likes nothing new goes up, so the owner hears about it after this long. */
const LIKES_ALARM = 24 * HOUR;
const COVERS_PER_RUN = 10;
/** After a refusal (channel not verified, say) the next try is this much later. */
const COVER_PAUSE = 3 * HOUR;
/** Shorter when YouTube has just had enough: it takes about ten covers in a row. */
const COVER_LIMIT_PAUSE = HOUR;
const COVER_TRIES = 8;
/** Processing takes minutes. A video still at it after this long never finishes and never appears. */
const STUCK_AFTER = 24 * HOUR;

export function newYoutubeState(now: Date): YoutubeState {
  return { version: 1, startedAt: now.toISOString(), posts: {} };
}

/** Listed posts with video that are not on YouTube yet, whatever their likes. */
function notUploaded(feed: YoutubeFeedItem[], state: YoutubeState, options: YoutubeOptions, now: Date): YoutubeFeedItem[] {
  const started = Date.parse(state.startedAt);
  const newest = now.getTime() - options.minAgeMinutes * 60_000;
  // A queued post has its own time to go public.
  const queued = new Set(state.queue?.map((item) => item.id));
  return feed
    .filter((item) => item.videos.length > 0)
    .filter((item) => Date.parse(item.timestamp) >= started && Date.parse(item.timestamp) <= newest)
    .filter((item) => {
      const record = state.posts[item.id];
      return !queued.has(item.id) && (!record || record.status === "failed");
    });
}

export function nextPosts(feed: YoutubeFeedItem[], state: YoutubeState, options: YoutubeOptions, now: Date): YoutubeFeedItem[] {
  return notUploaded(feed, state, options, now)
    .filter((item) => (state.likes?.[item.id]?.count ?? 0) >= options.minLikes)
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    .slice(0, options.maxPerRun);
}

/** A person's own handle, however it is written. */
const sameHandle = (a: string, b: string) => a.replace(/^@/, "").toLowerCase() === b.replace(/^@/, "").toLowerCase();

export function requireChannel(channel: Channel, handle: string): void {
  if (!sameHandle(channel.handle, handle)) {
    throw new Error(`Signed in to the channel ${channel.title} (${channel.handle}), not ${handle}. Nothing was uploaded.`);
  }
}

/** Made Shorts are kept this long after they are no longer needed for sure. */
const KEEP_MADE = 3 * 24 * HOUR;

export type EditDeps = {
  /** Posts Instagram is waiting for. */
  wanted: YoutubeFeedItem[];
  /** Makes the Short and puts it where it stays. */
  make(item: YoutubeFeedItem): Promise<Short>;
  share(id: string, file: string, cover?: string | undefined): Promise<void>;
  remove(file: string): Promise<void>;
  persist(state: YoutubeState): Promise<void>;
  log(message: string): void;
  now?: () => Date;
};

/** Makes the next Short Instagram waits for, newest post first, and hands over the finished ones. */
export async function runEdits(state: YoutubeState, deps: EditDeps, options: Pick<YoutubeOptions, "minAgeMinutes" | "maxAttempts">): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  const made = (state.made ??= {});
  let failures = 0;
  const next = deps.wanted
    .filter((item) => Date.parse(item.timestamp) <= now.getTime() - options.minAgeMinutes * 60_000)
    .filter((item) => !made[item.id]?.short && (made[item.id]?.attempts ?? 0) < options.maxAttempts)
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
  if (next) {
    const entry: MadeShort = { attempts: (made[next.id]?.attempts ?? 0) + 1, madeAt: now.toISOString() };
    made[next.id] = entry;
    try {
      entry.short = await deps.make(next);
      deps.log(`${next.permalink}: edited for Instagram "${entry.short.title}"`);
    } catch (error) {
      failures++;
      deps.log(`${next.permalink}: not edited: ${error instanceof Error ? error.message : String(error)}`);
    }
    await deps.persist(state);
  }
  for (const item of deps.wanted) {
    const entry = made[item.id];
    if (!entry?.short || entry.shared) continue;
    try {
      await deps.share(item.id, entry.short.file, entry.short.cover);
      entry.shared = true;
      deps.log(`${item.permalink}: handed over to Instagram`);
    } catch (error) {
      failures++;
      deps.log(`${item.permalink}: not handed over: ${error instanceof Error ? error.message : String(error)}`);
    }
    await deps.persist(state);
  }
  for (const [id, entry] of Object.entries(made)) {
    if (now.getTime() - Date.parse(entry.madeAt) < KEEP_MADE) continue;
    if (entry.short) await deps.remove(entry.short.file);
    delete made[id];
    await deps.persist(state);
  }
  return failures;
}

export async function runYoutube(state: YoutubeState, deps: YoutubeDeps, options: YoutubeOptions): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  await checkUploads(state, deps, now);
  if (state.paused) {
    deps.log(`Uploads are paused: ${state.paused}`);
    return 0;
  }
  await setCovers(state, deps, now);
  if (state.limitedUntil && Date.parse(state.limitedUntil) > now.getTime()) {
    deps.log(`YouTube's daily limit is reached; next try after ${state.limitedUntil}.`);
    return 0;
  }
  state.limitedUntil = undefined;
  await countLikes(state, deps, options, now);
  try {
    return await uploadNext(state, deps, options, now);
  } catch (error) {
    if (!(error instanceof YoutubeError && error.reason === "uploadLimitExceeded")) throw error;
    state.limitedUntil = new Date(now.getTime() + (urgent(state) ? LIMIT_PAUSE_URGENT : LIMIT_PAUSE)).toISOString();
    await deps.persist(state);
    deps.log(`YouTube takes no more videos for now; next try after ${state.limitedUntil}.`);
    return 0;
  }
}

/** Reads the likes of posts that are not on YouTube yet, until they have enough. */
async function countLikes(state: YoutubeState, deps: YoutubeDeps, options: YoutubeOptions, now: Date): Promise<void> {
  const waiting = notUploaded(deps.feed, state, options, now);
  const before = state.likes ?? {};
  const likes: NonNullable<YoutubeState["likes"]> = {};
  for (const { id } of waiting) if (before[id]) likes[id] = before[id];
  state.likes = likes;
  const due = waiting.filter(({ id }) => {
    const last = likes[id];
    return !last || (last.count < options.minLikes && now.getTime() - Date.parse(last.at) >= LIKES_EVERY);
  });
  if (due.length === 0) return;

  const problems: string[] = [];
  for (let i = 0; i < due.length; i += LIKES_AT_ONCE) {
    await Promise.all(
      due.slice(i, i + LIKES_AT_ONCE).map(async ({ id, permalink }) => {
        let count = likes[id]?.count ?? 0;
        try {
          count = await deps.likes(permalink);
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
        }
        likes[id] = { count, at: now.toISOString() };
      })
    );
  }
  if (problems.length > 0) deps.log(`Likes not read for ${problems.length} of ${due.length} posts: ${problems[0]}`);
  if (problems.length < due.length) {
    state.likesUnread = undefined;
  } else {
    const unread = (state.likesUnread ??= { since: now.toISOString() });
    if (!unread.told && now.getTime() - Date.parse(unread.since) >= LIKES_ALARM) {
      unread.told = true;
      await deps.notify("스레드 좋아요 수를 하루째 못 읽어서 유튜브에 새 글이 안 올라가고 있어요.");
    }
  }
  await deps.persist(state);
}

async function uploadNext(state: YoutubeState, deps: YoutubeDeps, options: YoutubeOptions, now: Date): Promise<number> {
  const queued = nextQueued(state, now);
  const due = nextPosts(deps.feed, state, options, now);
  if (queued && (urgent(state) || due.length === 0)) return uploadQueued(state, deps, options, now);
  if (due.length === 0) {
    const waiting = notUploaded(deps.feed, state, options, now).length;
    deps.log(waiting ? `Nothing to upload: ${waiting} posts have fewer than ${options.minLikes} likes.` : "Nothing to upload.");
    return 0;
  }
  const channel = await deps.target.channel();
  requireChannel(channel, options.handle);

  let failures = 0;
  for (const item of due) {
    const attempts = (state.posts[item.id]?.attempts ?? 0) + 1;
    const save = async (record: Partial<YoutubeRecord> & Pick<YoutubeRecord, "status">) => {
      state.posts[item.id] = { permalink: item.permalink, attempts, updatedAt: now.toISOString(), ...record };
      await deps.persist(state);
    };
    // An upload that went through just before the Mac went to sleep is only visible on the channel.
    const existing = item.permalink ? await deps.target.findUpload(channel, item.permalink) : undefined;
    if (existing) {
      await save({ status: "uploaded", videoId: existing, uploadedAt: now.toISOString() });
      deps.log(`${item.permalink}: already on YouTube (${existing}).`);
      continue;
    }
    try {
      const short = state.made?.[item.id]?.short ?? (await deps.make(item));
      const title = uploadTitle(short.title);
      const videoId = await deps.target.upload(short.file, {
        title,
        description: uploadDescription(item.text, item.permalink),
        synthetic: short.synthetic,
        privacy: options.privacy
      });
      await save({ status: "uploaded", videoId, title, uploadedAt: now.toISOString(), cover: short.cover });
      deps.log(`${item.permalink}: uploaded https://www.youtube.com/shorts/${videoId} "${title}" (${short.notes.join(", ")})`);
    } catch (error) {
      // Sign-in and quota problems are not this post's fault: it stays in line.
      if (error instanceof YoutubeError && (error.status === 401 || error.status === 403 || error.reason === "invalid_grant" || error.reason === "uploadLimitExceeded")) {
        throw error;
      }
      failures++;
      const reason = error instanceof Error ? error.message : String(error);
      const final = attempts >= options.maxAttempts;
      await save({ status: final ? "gave_up" : "failed", reason });
      deps.log(`${item.permalink}: ${final ? "gave up" : "failed"}: ${reason}`);
      if (final) await deps.notify(`유튜브에 못 올린 글이 있어요: ${item.permalink}`);
    }
  }
  return failures;
}

/** The next queued Short does not wait for new posts. */
const urgent = ({ queue: [next] = [] }: YoutubeState) => next !== undefined && (!next.publishAt || next.first === true);

/** The first queued Short, once it is close enough. If its time has passed, the whole queue moves on by days. */
export function nextQueued(state: YoutubeState, now: Date): QueuedShort | undefined {
  const queue = state.queue ?? [];
  const first = queue[0];
  if (!first?.publishAt) return first;
  const late = now.getTime() + HOUR / 4 - Date.parse(first.publishAt);
  if (late > 0) {
    const shift = Math.ceil(late / (24 * HOUR)) * 24 * HOUR;
    for (const item of queue) if (item.publishAt) item.publishAt = new Date(Date.parse(item.publishAt) + shift).toISOString();
  }
  return Date.parse(first.publishAt) - now.getTime() <= QUEUE_LEAD ? first : undefined;
}

async function uploadQueued(state: YoutubeState, deps: YoutubeDeps, options: YoutubeOptions, now: Date): Promise<number> {
  const item = nextQueued(state, now)!;
  const channel = await deps.target.channel();
  requireChannel(channel, options.handle);
  const attempts = (item.attempts ?? 0) + 1;
  const finish = async (record: Partial<YoutubeRecord> & Pick<YoutubeRecord, "status">) => {
    state.posts[item.id] = { permalink: item.permalink, attempts, title: item.title, updatedAt: now.toISOString(), ...record };
    state.queue = state.queue!.filter((other) => other !== item);
    await deps.persist(state);
  };
  try {
    const { title, description, synthetic, publishAt, cover } = item;
    const videoId =
      (await deps.target.findUpload(channel, item.permalink)) ??
      (await deps.target.upload(item.file, { title, description, synthetic, publishAt, privacy: options.privacy }));
    await finish({ status: "uploaded", videoId, uploadedAt: publishAt ?? now.toISOString(), cover });
    deps.log(`${item.permalink}: goes public ${publishAt ?? "now"} https://www.youtube.com/shorts/${videoId} "${title}"`);
    return 0;
  } catch (error) {
    if (error instanceof YoutubeError && (error.status === 401 || error.status === 403 || error.reason === "invalid_grant" || error.reason === "uploadLimitExceeded")) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    deps.log(`${item.permalink}: failed: ${reason}`);
    if (attempts >= options.maxAttempts) {
      await finish({ status: "gave_up", reason });
      await deps.notify(`유튜브에 못 올린 글이 있어요: ${item.permalink}`);
    } else {
      item.attempts = attempts;
      await deps.persist(state);
    }
    return 1;
  }
}

const tooManyCovers = (error: unknown) => error instanceof YoutubeError && error.reason === "uploadRateLimitExceeded";

/** Puts the covers on videos YouTube has finished processing. A missing cover never holds up an upload. */
async function setCovers(state: YoutubeState, deps: YoutubeDeps, now: Date): Promise<void> {
  if (state.coversAfter && Date.parse(state.coversAfter) > now.getTime()) return;
  // The newest first: those are the ones people are about to see.
  const waiting = Object.values(state.posts)
    .filter((record) => record.cover && record.videoId && record.status === "uploaded")
    .sort((a, b) => Date.parse(b.uploadedAt ?? b.updatedAt) - Date.parse(a.uploadedAt ?? a.updatedAt))
    .slice(0, 50);
  if (waiting.length === 0) return;
  try {
    const statuses = await deps.target.statuses(waiting.map((record) => record.videoId!));
    const processed = new Set(statuses.filter((status) => status.uploadStatus === "processed").map((status) => status.id));
    for (const record of waiting.filter((entry) => processed.has(entry.videoId!)).slice(0, COVERS_PER_RUN)) {
      try {
        await deps.target.setCover(record.videoId!, record.cover!);
      } catch (error) {
        // Too many covers at once says nothing about this one.
        if (!tooManyCovers(error)) {
          record.coverTries = (record.coverTries ?? 0) + 1;
          if (record.coverTries >= COVER_TRIES) record.cover = undefined;
        }
        throw error;
      }
      record.cover = record.coverTries = undefined;
      await deps.persist(state);
      deps.log(`${record.permalink}: cover set`);
    }
    state.coversAfter = undefined;
  } catch (error) {
    // The others would be refused for the same reason.
    state.coversAfter = new Date(now.getTime() + (tooManyCovers(error) ? COVER_LIMIT_PAUSE : COVER_PAUSE)).toISOString();
    await deps.persist(state);
    deps.log(`Covers are not set for now, next try after ${state.coversAfter}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkUploads(state: YoutubeState, deps: YoutubeDeps, now: Date): Promise<void> {
  const since = now.getTime() - WATCH_DAYS * 24 * 60 * 60 * 1000;
  const watched = Object.values(state.posts)
    .filter((record) => record.status === "uploaded" && record.videoId && Date.parse(record.uploadedAt ?? record.updatedAt) >= since)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 50);
  if (watched.length === 0) return;
  const statuses = new Map((await deps.target.statuses(watched.map((record) => record.videoId!))).map((status) => [status.id, status]));
  for (const record of watched) {
    const status = statuses.get(record.videoId!);
    const problem = !status
      ? "the video is gone from the channel"
      : status.uploadStatus === "rejected" || status.uploadStatus === "failed" || status.uploadStatus === "deleted"
        ? `YouTube ${status.uploadStatus} the video (${status.rejectionReason ?? status.failureReason ?? "no reason given"})`
        : undefined;
    if (problem) {
      record.status = "taken_down";
      record.reason = problem;
      record.updatedAt = now.toISOString();
      state.paused = `${problem}: https://www.youtube.com/watch?v=${record.videoId}`;
      await deps.persist(state);
      await deps.notify("유튜브 영상이 내려가서 자동 업로드를 멈췄어요. YouTube 스튜디오를 확인해 주세요.");
    } else if (status?.blocked && !record.reason) {
      record.reason = "blocked in some countries (usually a copyright claim)";
      await deps.persist(state);
      await deps.notify("유튜브 영상 하나가 일부 나라에서 막혔어요 (저작권 신고일 수 있어요).");
    } else if (status?.uploadStatus === "uploaded" && !record.reason && now.getTime() - Date.parse(record.updatedAt) >= STUCK_AFTER) {
      record.reason = "YouTube never finished processing it";
      await deps.persist(state);
      deps.log(`${record.permalink}: ${record.reason} (${record.videoId})`);
      await deps.notify(`유튜브가 처리하다 멈춘 영상이 있어요. 다시 올려야 해요: ${record.title ?? record.permalink}`);
    }
  }
}
