// Mirrors Threads posts with media to Instagram: the Korean Threads account to the Korean Instagram
// account, the English Threads account (already translated, with localized images) to the English one.
// Text-only posts are left out. A video becomes a Reel, one image an image post, several a carousel.
// The Korean account shows only videos with a cover we made: they go out as edited for YouTube, once the
// Mac has made that version, and posts with pictures stay on Threads.
// Older liked posts go out from a queue a few a day, never in a burst.

import {
  insideHours,
  parseThreadsTime,
  planMedia,
  QUEUE_SCAN_MAX_PAGES,
  QUEUE_SCAN_START,
  QUEUE_SLACK_MS,
  type MediaPlan,
  type QueueSchedule,
  type SourceApi
} from "./crosspost.js";
import type { InstagramContainerParams, InstagramContainerStatus } from "./instagram-api.js";
import type { SharedShort } from "./shorts-share.js";
import type {
  CrosspostState,
  InstagramAccount,
  InstagramRecord,
  InstagramState,
  InstagramStatus,
  QueuedPost
} from "./state.js";
import { POST_FIELDS, type ThreadsPost } from "./threads-api.js";

export type InstagramTarget = {
  createContainer(params: InstagramContainerParams): Promise<string>;
  waitForContainer(containerId: string): Promise<void>;
  containerStatus(containerId: string): Promise<{ status_code: InstagramContainerStatus }>;
  publish(containerId: string): Promise<string>;
  getMedia<T extends object>(id: string, fields: string): Promise<T>;
};

export type InstagramDeps = {
  /** The Threads account this Instagram account mirrors. */
  source: SourceApi;
  /** Required unless dryRun. */
  target?: InstagramTarget | undefined;
  /** A JPEG copy in a shape Instagram accepts (4:5 to 1.91:1), or undefined if the original already is. */
  fitImage?: ((url: string) => Promise<string | undefined>) | undefined;
  /** A public copy Instagram can fetch, used when it could not fetch the original (images become JPEG). */
  rehostMedia?: ((url: string, type: "IMAGE" | "VIDEO") => Promise<string>) | undefined;
  /** Edited versions of posts' videos (the YouTube Shorts) with their covers. When given, nothing else goes out. */
  edited?: { find(postId: string): Promise<SharedShort | undefined>; done(postId: string): Promise<void> } | undefined;
  now?: () => Date;
  persist?: (state: CrosspostState) => Promise<void>;
};

export type InstagramOptions = {
  dryRun: boolean;
  minAgeMinutes: number;
  maxAgeHours: number;
  /** New posts per run and account; kept low so the account never posts in a burst. */
  maxPerRun: number;
  maxAttempts: number;
};

export type InstagramProcessed = {
  account: InstagramAccount;
  sourceId: string;
  sourcePermalink?: string | undefined;
  outcome: Exclude<InstagramStatus, "publishing">;
  kind?: string | undefined;
  permalink?: string | undefined;
  reason?: string | undefined;
  fromQueue?: boolean | undefined;
};

/** Instagram allows 2,200 characters in a caption. */
const CAPTION_LIMIT = 2200;
const QUEUE_TRIES_PER_RUN = 3;
/** A queued post does not go out right behind another post. */
const QUEUE_DISTANCE_MS = 30 * 60_000;
/** After this long without an edited video (the Mac is off, or could not make it) the post is left out. New posts are looked at for 24 hours. */
const EDIT_WAIT_HOURS = 22;
const RETRYABLE: ReadonlySet<InstagramStatus> = new Set(["failed", "publishing"]);

export function instagramBucket(state: CrosspostState, account: InstagramAccount, now: Date): InstagramState {
  state.instagram ??= {};
  let bucket = state.instagram[account];
  if (!bucket) {
    bucket = { startedAt: now.toISOString(), posts: {} };
    state.instagram[account] = bucket;
  }
  return bucket;
}

function hasMedia(post: ThreadsPost): boolean {
  return post.media_type === "IMAGE" || post.media_type === "VIDEO" || post.media_type === "CAROUSEL_ALBUM";
}

function isOwnTopLevelPost(post: ThreadsPost): boolean {
  if (post.media_product_type && post.media_product_type !== "THREADS") return false;
  return post.media_type !== "REPOST_FACADE" && !post.reposted_post;
}

function alreadyOnInstagram(bucket: InstagramState, id: string): boolean {
  const status = bucket.posts[id]?.status;
  return status === "posted" || status === "publishing";
}

/** New Threads posts with media (since the Instagram step was turned on), oldest first. */
export function selectInstagramCandidates(
  posts: ThreadsPost[],
  bucket: InstagramState,
  options: Pick<InstagramOptions, "minAgeMinutes" | "maxAgeHours" | "maxPerRun">,
  now: Date
): ThreadsPost[] {
  const startedAt = new Date(bucket.startedAt).getTime();
  const eligible: Array<{ post: ThreadsPost; time: number }> = [];
  for (const post of posts) {
    if (!isOwnTopLevelPost(post) || !hasMedia(post)) continue;
    const time = parseThreadsTime(post.timestamp);
    if (Number.isNaN(time) || time < startedAt) continue;
    const ageMinutes = (now.getTime() - time) / 60_000;
    if (ageMinutes > options.maxAgeHours * 60 || ageMinutes < options.minAgeMinutes) continue;
    const record = bucket.posts[post.id];
    if (record && !RETRYABLE.has(record.status)) continue;
    eligible.push({ post, time });
  }
  eligible.sort((a, b) => a.time - b.time);
  return eligible.slice(0, options.maxPerRun).map((entry) => entry.post);
}

/** Posts new Threads posts with media to the matching Instagram account. */
export async function mirrorNewPosts(
  state: CrosspostState,
  account: InstagramAccount,
  deps: InstagramDeps,
  options: InstagramOptions
): Promise<InstagramProcessed[]> {
  if (!options.dryRun && !deps.target) throw new Error("An Instagram client is required when not in dry-run mode.");
  const now = (deps.now ?? (() => new Date()))();
  const bucket = instagramBucket(state, account, now);
  const since = new Date(Math.max(new Date(bucket.startedAt).getTime(), now.getTime() - options.maxAgeHours * 3600_000));
  const posts = await deps.source.listOwnPosts({ since });
  const processed: InstagramProcessed[] = [];
  let sent = 0;
  for (const post of selectInstagramCandidates(posts, bucket, { ...options, maxPerRun: Infinity }, now)) {
    if (sent >= options.maxPerRun) break;
    const edit = await editFor(post, bucket, deps, options, now);
    // A post waiting for its edit does not hold up the ones after it.
    if (edit.wait) continue;
    if (edit.leaveOut) {
      processed.push(leaveOut(post, account, bucket, edit.leaveOut, now));
      continue;
    }
    sent++;
    processed.push(await processForInstagram(post, account, bucket, state, deps, options, now, edit.short));
  }
  await deps.persist?.(state);
  return processed;
}

type Edit = {
  short?: SharedShort | undefined;
  /** Not ready yet; the videos to edit, if known. */
  wait?: string[] | undefined;
  /** Why the post does not go to Instagram at all. */
  leaveOut?: string | undefined;
};

/** The edited video of a post that is only video, whether to wait for it, or why the post is left out. */
async function editFor(
  post: ThreadsPost,
  bucket: InstagramState,
  deps: InstagramDeps,
  options: Pick<InstagramOptions, "dryRun">,
  now: Date
): Promise<Edit> {
  // Already handed to Instagram by a run that stopped halfway.
  if (!deps.edited || bucket.posts[post.id]?.status === "publishing") return {};
  if (post.media_type === "IMAGE") return { leaveOut: PICTURES };
  try {
    const videos = videosOnly(await planMedia(post, deps.source));
    if (!videos) return { leaveOut: PICTURES };
    if (options.dryRun) return {};
    const short = await deps.edited.find(post.id);
    if (short) return short.cover ? { short } : { leaveOut: "The edited video has no cover." };
    const since = ((bucket.waitingForEdit ??= {})[post.id] ??= now.toISOString());
    if (now.getTime() - Date.parse(since) < EDIT_WAIT_HOURS * 3600_000) return { wait: videos };
    return { leaveOut: `No edited video after ${EDIT_WAIT_HOURS} hours.` };
  } catch {
    // Not knowing whether an edit is ready must not decide anything: look again next run.
    return { wait: [] };
  }
}

const PICTURES = "Only videos with a cover go to this account.";

function leaveOut(post: ThreadsPost, account: InstagramAccount, bucket: InstagramState, reason: string, now: Date): InstagramProcessed {
  bucket.posts[post.id] = {
    status: "skipped",
    sourceTimestamp: new Date(parseThreadsTime(post.timestamp)).toISOString(),
    sourcePermalink: post.permalink,
    attempts: bucket.posts[post.id]?.attempts ?? 0,
    reason,
    updatedAt: now.toISOString()
  };
  if (bucket.waitingForEdit) delete bucket.waitingForEdit[post.id];
  return { account, sourceId: post.id, sourcePermalink: post.permalink, outcome: "skipped", reason };
}

/** The edit holds only the videos, so a carousel with pictures has none. */
function videosOnly(plan: MediaPlan): string[] | undefined {
  if (plan.kind === "video") return [plan.url];
  if (plan.kind === "carousel" && plan.items.every((item) => item.type === "VIDEO")) return plan.items.map((item) => item.url);
  return undefined;
}

/** Queues every older post with media and at least `minLikes` likes that is not on Instagram yet. */
export async function fillInstagramQueue(
  state: CrosspostState,
  account: InstagramAccount,
  source: SourceApi,
  minLikes: number,
  now: Date
): Promise<{ added: number; total: number; scanned: number }> {
  if (!source.likeCount) throw new Error("This source cannot read like counts.");
  const bucket = instagramBucket(state, account, now);
  const queue = bucket.queue ?? [];
  const queued = new Set(queue.map((item) => item.id));
  const startedAt = new Date(bucket.startedAt).getTime();
  const posts = await source.listOwnPosts({ since: QUEUE_SCAN_START, maxPages: QUEUE_SCAN_MAX_PAGES });
  let added = 0;
  for (const post of posts) {
    if (!isOwnTopLevelPost(post) || !hasMedia(post)) continue;
    if (queued.has(post.id) || alreadyOnInstagram(bucket, post.id)) continue;
    // Newer posts are mirrored as they come.
    if (parseThreadsTime(post.timestamp) >= startedAt) continue;
    const likes = await source.likeCount(post.id);
    if (likes < minLikes) continue;
    queue.push({ id: post.id, account, likes, timestamp: post.timestamp, permalink: post.permalink });
    added++;
  }
  bucket.queue = queue.sort((a, b) => Number(b.first ?? false) - Number(a.first ?? false) || (a.first ? 0 : b.likes - a.likes));
  return { added, total: bucket.queue.length, scanned: posts.length };
}

/** Puts posts named by link or id at the front of the queue, in that order. Threads' own like counts can lag days behind. */
export async function queueInstagramFirst(
  state: CrosspostState,
  account: InstagramAccount,
  source: SourceApi,
  wanted: string[],
  now: Date
): Promise<{ first: string[]; already: string[]; missing: string[] }> {
  const bucket = instagramBucket(state, account, now);
  const code = (link: string | undefined) => link?.replace(/[?#].*$/, "").replace(/\/+$/, "").split("/").pop();
  const posts = await source.listOwnPosts({ since: QUEUE_SCAN_START, maxPages: QUEUE_SCAN_MAX_PAGES });
  const first: QueuedPost[] = [];
  const already: string[] = [];
  const missing: string[] = [];
  for (const name of wanted) {
    const post = posts.find((candidate) => candidate.id === name || code(candidate.permalink) === code(name));
    if (!post || !isOwnTopLevelPost(post) || !hasMedia(post)) missing.push(name);
    else if (alreadyOnInstagram(bucket, post.id)) already.push(name);
    else if (!first.some((item) => item.id === post.id)) {
      const likes = (await source.likeCount?.(post.id)) ?? 0;
      first.push({ id: post.id, account, likes, timestamp: post.timestamp, permalink: post.permalink, first: true });
    }
  }
  const moved = new Set(first.map((item) => item.id));
  bucket.queue = [...first, ...(bucket.queue ?? []).filter((item) => !moved.has(item.id))];
  return { first: first.map((item) => item.permalink ?? item.id), already, missing };
}

export function instagramSlotOpen(bucket: InstagramState | undefined, schedule: QueueSchedule, now: Date): boolean {
  if (!bucket?.queue?.length) return false;
  if (!insideHours(schedule, now)) return false;
  const since = (at: string | undefined) => (at ? now.getTime() - Date.parse(at) : Infinity);
  return since(bucket.lastQueuedPostAt) >= schedule.intervalHours * 3600_000 - QUEUE_SLACK_MS && since(bucket.lastPostAt) >= QUEUE_DISTANCE_MS;
}

/** Posts the next queued post if the slot is open. New posts do not use up the slot, or on busy days no older post would go out. */
export async function releaseInstagramQueue(
  state: CrosspostState,
  account: InstagramAccount,
  deps: InstagramDeps,
  options: InstagramOptions,
  schedule: QueueSchedule
): Promise<InstagramProcessed[]> {
  const now = (deps.now ?? (() => new Date()))();
  const bucket = state.instagram?.[account];
  if (!bucket || !instagramSlotOpen(bucket, schedule, now)) return [];
  const queue = bucket.queue!;
  const processed: InstagramProcessed[] = [];
  const held: QueuedPost[] = [];
  state.editRequests = [];
  for (let tries = 0; tries < QUEUE_TRIES_PER_RUN && queue.length; tries++) {
    const next = queue.shift() as QueuedPost;
    if (alreadyOnInstagram(bucket, next.id)) {
      tries--;
      continue;
    }
    let post: ThreadsPost;
    try {
      post = await deps.source.getMedia<ThreadsPost>(next.id, POST_FIELDS);
    } catch {
      continue; // Deleted or no longer readable.
    }
    const edit = await editFor(post, bucket, deps, options, now);
    if (edit.wait) {
      held.push(next);
      if (edit.wait.length) {
        state.editRequests.push({
          id: post.id,
          permalink: post.permalink ?? "",
          text: post.text ?? "",
          timestamp: new Date(parseThreadsTime(post.timestamp)).toISOString(),
          videos: edit.wait,
          fetchedAt: now.toISOString()
        });
      }
      continue;
    }
    if (edit.leaveOut) {
      processed.push({ ...leaveOut(post, account, bucket, edit.leaveOut, now), fromQueue: true });
      tries--;
      continue;
    }
    const result = await processForInstagram(post, account, bucket, state, deps, options, now, edit.short);
    processed.push({ ...result, fromQueue: true });
    if (result.outcome === "failed") queue.push(next);
    if (result.outcome === "posted" || result.outcome === "dry_run" || result.outcome === "failed") {
      bucket.lastPostAt = bucket.lastQueuedPostAt = now.toISOString();
      break;
    }
  }
  queue.unshift(...held);
  await deps.persist?.(state);
  return processed;
}

type PostablePlan = Exclude<MediaPlan, { kind: "unsupported" | "text" }> & { cover?: string | undefined };

async function processForInstagram(
  post: ThreadsPost,
  account: InstagramAccount,
  bucket: InstagramState,
  state: CrosspostState,
  deps: InstagramDeps,
  options: InstagramOptions,
  now: Date,
  edited?: SharedShort | undefined
): Promise<InstagramProcessed> {
  const existing = bucket.posts[post.id];
  const base = { account, sourceId: post.id, sourcePermalink: post.permalink };
  const record = async (status: InstagramStatus, fields: Omit<Partial<InstagramRecord>, "status" | "updatedAt"> = {}) => {
    bucket.posts[post.id] = {
      status,
      sourceTimestamp: new Date(parseThreadsTime(post.timestamp)).toISOString(),
      sourcePermalink: post.permalink,
      attempts: existing?.attempts ?? 0,
      ...fields,
      updatedAt: now.toISOString()
    };
    await deps.persist?.(state);
  };
  const published = async (containerId: string, mediaId: string | undefined, kind?: string): Promise<InstagramProcessed> => {
    const target = deps.target!;
    const permalink = mediaId
      ? await target
          .getMedia<{ permalink?: string }>(mediaId, "permalink")
          .then((media) => media.permalink)
          .catch(() => undefined)
      : undefined;
    bucket.lastPostAt = now.toISOString();
    await record("posted", { containerId, mediaId, permalink });
    if (bucket.waitingForEdit) delete bucket.waitingForEdit[post.id];
    // Only tidying up: a leftover copy does no harm.
    await deps.edited?.done(post.id).catch(() => undefined);
    return { ...base, outcome: "posted", kind, permalink };
  };

  let kind: string | undefined;
  try {
    // A previous run created the container but stopped before confirming the publish.
    if (existing?.status === "publishing" && existing.containerId && !options.dryRun && deps.target) {
      // If the status cannot be read, this throws and the next run tries again: never risk a second post.
      const { status_code } = await deps.target.containerStatus(existing.containerId);
      if (status_code === "PUBLISHED") return await published(existing.containerId, undefined);
      if (status_code === "FINISHED") {
        return await published(existing.containerId, await deps.target.publish(existing.containerId));
      }
      // Expired or failed: start over with a new container below.
    }

    const plan: MediaPlan & { cover?: string | undefined } = edited
      ? { kind: "video", url: edited.video, cover: edited.cover }
      : await planMedia(post, deps.source);
    if (plan.kind === "unsupported") {
      await record("skipped", { reason: plan.reason });
      return { ...base, outcome: "skipped", reason: plan.reason };
    }
    if (plan.kind === "text") {
      const reason = "Text-only post: nothing to post on Instagram.";
      await record("skipped", { reason });
      return { ...base, outcome: "skipped", reason };
    }
    kind = plan.kind === "video" ? "reel" : plan.kind;
    const caption = [...(post.text?.trim() ?? "")].slice(0, CAPTION_LIMIT).join("");

    if (options.dryRun) {
      await record("dry_run");
      return { ...base, outcome: "dry_run", kind };
    }

    const target = deps.target!;
    const fitted = deps.fitImage ? await fitImages(plan, deps.fitImage) : plan;
    let containerId: string;
    try {
      containerId = await buildContainer(target, fitted, caption);
    } catch (error) {
      if (!deps.rehostMedia) throw error;
      // Instagram could not fetch or use the original files; give it copies on a host it accepts.
      containerId = await buildContainer(target, await rehostPlan(plan, deps.rehostMedia), caption);
    }
    await record("publishing", { containerId });
    return await published(containerId, await target.publish(containerId), kind);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const attempts = (existing?.attempts ?? 0) + 1;
    const current = bucket.posts[post.id];
    const resumable = current?.status === "publishing" && current.containerId ? current.containerId : undefined;
    const status: InstagramStatus = attempts >= options.maxAttempts ? "gave_up" : resumable ? "publishing" : "failed";
    await record(status, { attempts, reason, ...(resumable ? { containerId: resumable } : {}) });
    return { ...base, outcome: status === "gave_up" ? "gave_up" : "failed", kind, reason };
  }
}

async function fitImages(plan: PostablePlan, fit: (url: string) => Promise<string | undefined>): Promise<PostablePlan> {
  const fitOne = async (url: string) => (await fit(url).catch(() => undefined)) ?? url;
  if (plan.kind === "image") return { kind: "image", url: await fitOne(plan.url) };
  if (plan.kind === "video") return plan;
  const items = [];
  for (const item of plan.items) items.push(item.type === "IMAGE" ? { ...item, url: await fitOne(item.url) } : item);
  return { kind: "carousel", items };
}

async function rehostPlan(
  plan: PostablePlan,
  rehost: (url: string, type: "IMAGE" | "VIDEO") => Promise<string>
): Promise<PostablePlan> {
  if (plan.kind === "image") return { kind: "image", url: await rehost(plan.url, "IMAGE") };
  if (plan.kind === "video") return { ...plan, url: await rehost(plan.url, "VIDEO") };
  const items = [];
  for (const item of plan.items) items.push({ ...item, url: await rehost(item.url, item.type) });
  return { kind: "carousel", items };
}

/** Creates the container (children first for a carousel) and waits until Instagram has processed it. */
async function buildContainer(target: InstagramTarget, plan: PostablePlan, caption: string): Promise<string> {
  const withCaption = caption ? { caption } : {};
  let containerId: string;
  switch (plan.kind) {
    case "image":
      containerId = await target.createContainer({ image_url: plan.url, ...withCaption });
      break;
    case "video":
      containerId = await target.createContainer({
        media_type: "REELS",
        video_url: plan.url,
        ...(plan.cover ? { cover_url: plan.cover } : {}),
        ...withCaption
      });
      break;
    case "carousel": {
      const children: string[] = [];
      for (const item of plan.items) {
        children.push(
          await target.createContainer(
            item.type === "IMAGE"
              ? { image_url: item.url, is_carousel_item: true }
              : { media_type: "VIDEO", video_url: item.url, is_carousel_item: true }
          )
        );
      }
      for (const child of children) await target.waitForContainer(child);
      containerId = await target.createContainer({ media_type: "CAROUSEL", children, ...withCaption });
      break;
    }
  }
  await target.waitForContainer(containerId);
  return containerId;
}
