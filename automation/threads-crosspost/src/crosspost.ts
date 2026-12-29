import type { MediaKind } from "./localize.js";
import type { CrosspostState, PostRecord, PostStatus, QueuedPost, TranslationRequest } from "./state.js";
import type { ContainerParams, ThreadsPost } from "./threads-api.js";
import type { TranslationDesk } from "./translate.js";
import { POST_FIELDS as POST_FIELDS_FOR_QUEUE, ThreadsApiError } from "./threads-api.js";

export type SourceApi = {
  listOwnPosts(options: { since: Date; maxPages?: number }): Promise<ThreadsPost[]>;
  getMedia<T extends object>(id: string, fields: string): Promise<T>;
  /** Lifetime likes of one post (Threads insights). */
  likeCount?(id: string): Promise<number>;
};

export type TargetApi = {
  createContainer(params: ContainerParams): Promise<string>;
  waitForContainer(containerId: string): Promise<void>;
  publish(containerId: string): Promise<string>;
  getMedia<T extends object>(id: string, fields: string): Promise<T>;
};

export type CrosspostOptions = {
  dryRun: boolean;
  minAgeMinutes: number;
  maxAgeHours: number;
  maxPerRun: number;
  maxAttempts: number;
  topicTag?: string | undefined;
  /** Cross-post just this post (id or permalink), even if it predates the setup; it is never skipped. */
  onlyPost?: string | undefined;
  /** Cross-post every post from the last maxAgeHours with at least this many likes, even ones before setup. */
  minLikes?: number | undefined;
  /** New posts go out only inside these local hours; ones published outside wait for the next opening. */
  postHours?: PostHours | undefined;
};

/** Local hours [startHour, endHour) in timeZone. */
export type PostHours = { startHour: number; endHour: number; timeZone: string };

export function insideHours(hours: PostHours, now: Date): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: hours.timeZone, hour: "numeric", hourCycle: "h23" }).format(now)
  );
  return hour >= hours.startHour && hour < hours.endHour;
}

export type CrosspostDeps = {
  source: SourceApi;
  /** Required unless dryRun. */
  target?: TargetApi | undefined;
  /** The English versions, written on the Mac. */
  translations: TranslationDesk;
  now?: () => Date;
  /**
   * Copies a media file to a public URL Threads accepts. Threads rejects its own CDN URLs for
   * video (container status ERROR), so a media post that fails is retried once with copies.
   */
  rehostMedia?: ((url: string) => Promise<string>) | undefined;
  /** The English account read as a source, for posting its own past posts again from the queue. */
  englishSource?: SourceApi | undefined;
  /** Called after every state change so an interrupted run never posts twice. */
  persist?: (state: CrosspostState) => Promise<void>;
};

export type ProcessedPost = {
  sourceId: string;
  sourcePermalink?: string | undefined;
  /** "waiting": the Mac has yet to write its English version. */
  outcome: Exclude<PostStatus, "publishing"> | "waiting";
  englishText?: string | undefined;
  englishLength?: number | undefined;
  targetPermalink?: string | undefined;
  reason?: string | undefined;
  /** Images whose Korean text was replaced with English. */
  imagesTranslated?: number | undefined;
};

export type RunReport = {
  processed: ProcessedPost[];
  /** Posts that failed during this run (a non-zero count fails the CI job so someone hears about it). */
  newFailures: number;
  /** Posts younger than the minimum age; they are picked up by a later run. */
  waiting: number;
  /** New posts held until the posting hours open (US daytime by default). */
  held?: number | undefined;
  /** Posts asked of the Mac whose English version is not there yet. */
  translating?: number | undefined;
  /** Older posts still in the queue. */
  queued?: number | undefined;
};

export type MediaPlan =
  | { kind: "text" }
  | { kind: "image"; url: string }
  | { kind: "video"; url: string }
  | { kind: "carousel"; items: Array<{ type: "IMAGE" | "VIDEO"; url: string }> }
  | { kind: "unsupported"; reason: string };

const RETRYABLE: ReadonlySet<PostStatus> = new Set(["failed", "publishing"]);

export async function runCrosspost(
  state: CrosspostState,
  deps: CrosspostDeps,
  options: CrosspostOptions
): Promise<RunReport> {
  if (!options.dryRun && !deps.target) {
    throw new Error("A target account client is required when not in dry-run mode.");
  }
  const now = (deps.now ?? (() => new Date()))();
  const startedAt = new Date(state.startedAt);
  const lookback = new Date(now.getTime() - options.maxAgeHours * 60 * 60 * 1000);
  const requested = Boolean(options.onlyPost) || options.minLikes !== undefined;
  const since = options.onlyPost
    ? new Date(now.getTime() - ONLY_POST_LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
    : requested || startedAt < lookback
      ? lookback
      : startedAt;

  const posts = await deps.source.listOwnPosts({ since });
  const { candidates, waiting, held }: { candidates: ThreadsPost[]; waiting: number; held?: number } = options.onlyPost
    ? selectRequestedPosts(posts, state, options.onlyPost)
    : options.minLikes !== undefined
      ? await selectLikedPosts(posts, state, options.minLikes, deps.source)
      : selectCandidates(posts, state, options, now);

  const processed: ProcessedPost[] = [];
  let newFailures = 0;
  let translating = 0;
  if (!requested) candidates.push(...(await postsStillAskedFor(state, candidates, deps)));
  for (const post of candidates) {
    const result = await processPost(post, state, deps, options, now);
    if (result.outcome === "waiting") {
      translating++;
      continue;
    }
    if (result.outcome === "failed" || result.outcome === "gave_up") {
      newFailures++;
    }
    processed.push(result);
  }

  state.lastRunAt = now.toISOString();
  await deps.persist?.(state);
  return { processed, newFailures, waiting, held, translating };
}

/** Posts the Mac was asked for that no longer come up by themselves: picked by hand, or too old by now. */
async function postsStillAskedFor(state: CrosspostState, candidates: ThreadsPost[], deps: CrosspostDeps): Promise<ThreadsPost[]> {
  const found: ThreadsPost[] = [];
  for (const { id, fromQueue } of state.translationRequests ?? []) {
    if (fromQueue || candidates.some((post) => post.id === id)) continue;
    const post = alreadyCrossPosted(state, id)
      ? undefined
      : await deps.source.getMedia<ThreadsPost>(id, POST_FIELDS_FOR_QUEUE).catch(() => undefined);
    // Posted meanwhile, deleted, or no longer readable.
    if (post) found.push(post);
    else await forgetTranslation(state, deps, id);
  }
  return found;
}

async function forgetTranslation(state: CrosspostState, deps: CrosspostDeps, id: string): Promise<void> {
  state.translationRequests = (state.translationRequests ?? []).filter((request) => request.id !== id);
  // A leftover file is harmless, so failing to delete it must not stop the run.
  await deps.translations.drop(id).catch((error: unknown) => console.log(`English version of ${id} not deleted: ${error}`));
}

const ONLY_POST_LOOKBACK_DAYS = 7;

function alreadyCrossPosted(state: CrosspostState, id: string): boolean {
  const status = state.posts[id]?.status;
  return status === "posted" || status === "publishing";
}

/** Several requests separated by commas or new lines; each is a link, an id or a few words. */
export function selectRequestedPosts(
  posts: ThreadsPost[],
  state: CrosspostState,
  wanted: string
): { candidates: ThreadsPost[]; waiting: number } {
  const found = new Map<string, ThreadsPost>();
  for (const one of wanted.split(/[,\n]/).map((part) => part.trim()).filter(Boolean)) {
    for (const post of selectRequestedPost(posts, state, one).candidates) found.set(post.id, post);
  }
  return { candidates: [...found.values()].sort(byTime), waiting: 0 };
}

/** Posts with at least `minLikes` likes that were not cross-posted yet, oldest first. */
export async function selectLikedPosts(
  posts: ThreadsPost[],
  state: CrosspostState,
  minLikes: number,
  source: SourceApi
): Promise<{ candidates: ThreadsPost[]; waiting: number }> {
  if (!source.likeCount) throw new Error("This source cannot read like counts.");
  const candidates: ThreadsPost[] = [];
  for (const post of posts) {
    if (post.media_product_type && post.media_product_type !== "THREADS") continue;
    if (post.media_type === "REPOST_FACADE" || post.reposted_post) continue;
    if (alreadyCrossPosted(state, post.id)) continue;
    if ((await source.likeCount(post.id)) >= minLikes) candidates.push(post);
  }
  return { candidates: candidates.sort(byTime), waiting: 0 };
}

function byTime(a: ThreadsPost, b: ThreadsPost): number {
  return parseThreadsTime(a.timestamp) - parseThreadsTime(b.timestamp);
}

/** The post the author named by id or permalink, unless it was already cross-posted. */
export function selectRequestedPost(
  posts: ThreadsPost[],
  state: CrosspostState,
  wanted: string
): { candidates: ThreadsPost[]; waiting: number } {
  // Accept an id, a permalink (matched by its last path segment, the short code), or a few words of the text.
  const key = wanted.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  const shortCode = key.split("/").pop() ?? key;
  let post = posts.find(
    (candidate) => candidate.id === key || candidate.permalink?.replace(/\/+$/, "").split("/").pop() === shortCode
  );
  if (!post) {
    const byText = posts.filter((candidate) => candidate.text?.includes(wanted.trim()));
    if (byText.length > 1) {
      const links = byText.map((candidate) => candidate.permalink ?? candidate.id).join(", ");
      throw new Error(`"${wanted}" matches ${byText.length} posts; use one link instead: ${links}`);
    }
    post = byText[0];
  }
  if (!post) {
    throw new Error(`Post not found among the Korean account's posts from the last ${ONLY_POST_LOOKBACK_DAYS} days: ${wanted}`);
  }
  if (alreadyCrossPosted(state, post.id)) return { candidates: [], waiting: 0 };
  return { candidates: [post], waiting: 0 };
}

export function selectCandidates(
  posts: ThreadsPost[],
  state: CrosspostState,
  options: Pick<CrosspostOptions, "minAgeMinutes" | "maxAgeHours" | "maxPerRun" | "postHours">,
  now: Date
): { candidates: ThreadsPost[]; waiting: number; held?: number } {
  const startedAt = new Date(state.startedAt).getTime();
  let waiting = 0;
  const eligible: Array<{ post: ThreadsPost; time: number }> = [];

  for (const post of posts) {
    if (post.media_product_type && post.media_product_type !== "THREADS") continue;
    if (post.media_type === "REPOST_FACADE" || post.reposted_post) continue;
    const time = parseThreadsTime(post.timestamp);
    if (Number.isNaN(time) || time < startedAt) continue;
    const ageMinutes = (now.getTime() - time) / 60_000;
    if (ageMinutes > options.maxAgeHours * 60) continue;
    const record = state.posts[post.id];
    if (record && !RETRYABLE.has(record.status)) continue;
    if (ageMinutes < options.minAgeMinutes) {
      waiting++;
      continue;
    }
    eligible.push({ post, time });
  }

  if (options.postHours && eligible.length && !insideHours(options.postHours, now)) {
    return { candidates: [], waiting, held: eligible.length };
  }
  eligible.sort((a, b) => a.time - b.time);
  return { candidates: eligible.slice(0, options.maxPerRun).map((entry) => entry.post), waiting };
}

export type QueueSchedule = {
  /** Hours between two posts from the queue. */
  intervalHours: number;
  /** Local hours [startHour, endHour) in timeZone when queued posts may go out. */
  startHour: number;
  endHour: number;
  timeZone: string;
};

/** Earliest post we look at when filling the queue: the API refuses `since` before 2023-07-05 07:00 UTC. */
export const QUEUE_SCAN_START = new Date("2023-07-06T00:00:00Z");
export const QUEUE_SCAN_MAX_PAGES = 100;
/** Cron runs drift by a few minutes; this keeps a 3-hour interval from slipping to 3h10m. */
export const QUEUE_SLACK_MS = 15 * 60_000;
/** Posts the model skips as out of date do not use up the slot; this many are tried per run. */
const QUEUE_TRIES_PER_RUN = 3;

/** Adds every post with at least `minLikes` likes that is not cross-posted or queued yet. */
export async function fillQueue(
  state: CrosspostState,
  source: SourceApi,
  minLikes: number,
  account: "ko" | "en" = "ko"
): Promise<{ added: number; total: number; scanned: number }> {
  if (!source.likeCount) throw new Error("This source cannot read like counts.");
  const queue = state.queue ?? [];
  const queued = new Set(queue.map((item) => item.id));
  // English posts this system made are cross-posts, not the account's own past posts.
  const ownCrossPosts = new Set(Object.values(state.posts).map((record) => record.targetId).filter(Boolean));
  const startedAt = new Date(state.startedAt).getTime();
  const posts = await source.listOwnPosts({ since: QUEUE_SCAN_START, maxPages: QUEUE_SCAN_MAX_PAGES });
  let added = 0;
  for (const post of posts) {
    if (post.media_product_type && post.media_product_type !== "THREADS") continue;
    if (post.media_type === "REPOST_FACADE" || post.reposted_post) continue;
    if (queued.has(post.id) || alreadyCrossPosted(state, post.id)) continue;
    if (account === "en" && (ownCrossPosts.has(post.id) || parseThreadsTime(post.timestamp) >= startedAt)) continue;
    const likes = await source.likeCount(post.id);
    if (likes < minLikes) continue;
    queue.push({ id: post.id, account, likes, timestamp: post.timestamp, permalink: post.permalink });
    added++;
  }
  state.queue = interleaveQueue(queue);
  return { added, total: state.queue.length, scanned: posts.length };
}

/** Most liked first within each account, alternating Korean and English so neither waits behind the other. */
export function interleaveQueue(queue: QueuedPost[]): QueuedPost[] {
  const byLikes = (a: QueuedPost, b: QueuedPost) => b.likes - a.likes;
  const ko = queue.filter((item) => (item.account ?? "ko") === "ko").sort(byLikes);
  const en = queue.filter((item) => item.account === "en").sort(byLikes);
  const result: QueuedPost[] = [];
  for (let i = 0; i < Math.max(ko.length, en.length); i++) {
    if (ko[i]) result.push(ko[i]!);
    if (en[i]) result.push(en[i]!);
  }
  return result;
}

export function queueSlotOpen(state: CrosspostState, schedule: QueueSchedule, now: Date): boolean {
  if (!state.queue?.length) return false;
  if (!insideHours(schedule, now)) return false;
  if (!state.lastQueuedPostAt) return true;
  const elapsed = now.getTime() - new Date(state.lastQueuedPostAt).getTime();
  return elapsed >= schedule.intervalHours * 3600_000 - QUEUE_SLACK_MS;
}

/** Cross-posts the next post from the queue if its slot is open. */
export async function releaseFromQueue(
  state: CrosspostState,
  deps: CrosspostDeps,
  options: CrosspostOptions,
  schedule: QueueSchedule
): Promise<ProcessedPost[]> {
  const now = (deps.now ?? (() => new Date()))();
  if (!queueSlotOpen(state, schedule, now)) return [];
  const processed: ProcessedPost[] = [];
  for (let tries = 0; tries < QUEUE_TRIES_PER_RUN && state.queue?.length; tries++) {
    const next = state.queue.shift() as QueuedPost;
    if (alreadyCrossPosted(state, next.id)) {
      tries--;
      continue;
    }
    const english = next.account === "en";
    const source = english ? deps.englishSource : deps.source;
    if (!source) continue;
    let post: ThreadsPost;
    try {
      post = await source.getMedia<ThreadsPost>(next.id, POST_FIELDS_FOR_QUEUE);
    } catch {
      // Deleted or no longer readable: drop it.
      continue;
    }
    const postDeps = english ? { ...deps, source } : deps;
    const result = await processPost(post, state, postDeps, options, now, { fromQueue: true, alreadyEnglish: english });
    if (result.outcome === "waiting") {
      // Keeps its place and the slot stays open until the Mac has written it.
      state.queue.unshift(next);
      break;
    }
    processed.push(result);
    if (result.outcome === "failed") state.queue.push(next);
    if (result.outcome === "posted" || result.outcome === "dry_run" || result.outcome === "failed") {
      state.lastQueuedPostAt = now.toISOString();
      break;
    }
  }
  await deps.persist?.(state);
  return processed;
}

/** Threads returns offsets like "+0000", which Date.parse does not accept everywhere. */
export function parseThreadsTime(timestamp: string): number {
  return Date.parse(timestamp.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
}

async function processPost(...args: Parameters<typeof crossPost>): Promise<ProcessedPost> {
  const [post, state, deps] = args;
  const result = await crossPost(...args);
  // After a failure to publish, the English version is kept for the next try.
  if (result.outcome !== "waiting" && result.outcome !== "failed") await forgetTranslation(state, deps, post.id);
  return result;
}

async function crossPost(
  post: ThreadsPost,
  state: CrosspostState,
  deps: CrosspostDeps,
  options: CrosspostOptions,
  now: Date,
  mode: { fromQueue?: boolean; alreadyEnglish?: boolean } = {}
): Promise<ProcessedPost> {
  const existing = state.posts[post.id];
  const base = { sourceId: post.id, sourcePermalink: post.permalink };
  const record = async (
    status: PostStatus,
    fields: Omit<Partial<PostRecord>, "status" | "updatedAt"> = {}
  ): Promise<void> => {
    state.posts[post.id] = {
      status,
      sourceTimestamp: new Date(parseThreadsTime(post.timestamp)).toISOString(),
      sourcePermalink: post.permalink,
      attempts: existing?.attempts ?? 0,
      ...fields,
      updatedAt: now.toISOString()
    };
    await deps.persist?.(state);
  };

  try {
    // A previous run created the container but stopped before confirming the publish.
    // Publishing the same container again returns the existing post, so this cannot duplicate.
    if (existing?.status === "publishing" && existing.containerId && !options.dryRun && deps.target) {
      const { containerId, englishLength } = existing;
      const targetPermalink = await publishContainer(deps.target, containerId, async (targetId, permalink) =>
        record("posted", { containerId, englishLength, targetId, targetPermalink: permalink })
      );
      return { ...base, outcome: "posted", targetPermalink, englishLength: existing.englishLength };
    }

    const plan = await planMedia(post, deps.source);
    if (plan.kind === "unsupported") {
      await record("skipped", { reason: plan.reason });
      return { ...base, outcome: "skipped", reason: plan.reason };
    }

    const sourceText = post.text?.trim() ?? "";
    let englishText = "";
    let englishLength = 0;
    if (sourceText === "" && plan.kind === "text") {
      await record("skipped", { reason: "The post has no text or media." });
      return { ...base, outcome: "skipped", reason: "The post has no text or media." };
    }
    const earlier = state.translationRequests?.find((request) => request.id === post.id);
    const requested = Boolean(options.onlyPost) || options.minLikes !== undefined || Boolean(earlier?.input.requested);
    // An older post is told apart so that news nobody needs any more is skipped.
    const publishedAt = parseThreadsTime(post.timestamp);
    const late = mode.fromQueue || (!requested && now.getTime() - publishedAt > options.maxAgeHours * 3600_000);
    const request: TranslationRequest = {
      id: post.id,
      permalink: post.permalink,
      askedAt: earlier?.input.text === sourceText ? earlier.askedAt : now.toISOString(),
      input: {
        text: sourceText,
        media: plan.kind as MediaKind,
        linkAttachment: post.link_attachment_url,
        isQuote: Boolean(post.is_quote_post),
        requested,
        publishedAt: late ? new Date(publishedAt).toISOString() : undefined,
        alreadyEnglish: mode.alreadyEnglish
      },
      images: mode.alreadyEnglish ? [] : imagesOf(plan),
      fromQueue: mode.fromQueue
    };
    let images: Record<string, string> = {};
    if (sourceText !== "" || request.images.some(Boolean)) {
      const translation = await deps.translations.find(request);
      if (translation?.source !== sourceText) {
        // Not written yet, or the post was edited since.
        if (translation) await forgetTranslation(state, deps, post.id);
        state.translationRequests = [...(state.translationRequests ?? []).filter(({ id }) => id !== post.id), request];
        await deps.persist?.(state);
        return { ...base, outcome: "waiting" };
      }
      const localized = translation.result;
      if (localized.decision === "skip") {
        await record("skipped", { reason: localized.reason });
        return { ...base, outcome: "skipped", reason: localized.reason };
      }
      if (localized.decision === "failed") {
        // The Mac writes a new one for the next try.
        await forgetTranslation(state, deps, post.id);
        const detail = localized.lastDraft ? ` Last draft (${localized.length} chars): ${localized.lastDraft}` : "";
        return await recordFailure(localized.reason, detail);
      }
      englishText = localized.text;
      englishLength = localized.length;
      images = translation.images;
    }

    if (options.dryRun) {
      await record("dry_run", { englishLength });
      return { ...base, outcome: "dry_run", englishText, englishLength };
    }

    const target = deps.target!;
    const quotePostId = resolveQuote(post, state);
    const linkAttachment =
      plan.kind === "text" && post.link_attachment_url && !englishText.includes(post.link_attachment_url)
        ? post.link_attachment_url
        : undefined;
    const extras = { quotePostId, linkAttachment, topicTag: options.topicTag };
    const finalPlan = withEnglishImages(plan, images);
    let containerId: string;
    try {
      containerId = await buildContainer(target, finalPlan, englishText, extras);
    } catch (error) {
      if (finalPlan.kind !== "text" && deps.rehostMedia) {
        // Threads could not fetch the original media; give it copies at URLs it accepts.
        const copy = await rehostPlan(finalPlan, deps.rehostMedia);
        containerId = await buildContainer(target, copy, englishText, extras);
      } else if (quotePostId && error instanceof ThreadsApiError) {
        // A quote of a deleted or private post should not block the post itself.
        containerId = await buildContainer(target, finalPlan, englishText, { ...extras, quotePostId: undefined });
      } else {
        throw error;
      }
    }
    await record("publishing", { containerId, englishLength });

    const targetPermalink = await publishContainer(target, containerId, async (targetId, permalink) =>
      record("posted", { containerId, englishLength, targetId, targetPermalink: permalink })
    );
    return { ...base, outcome: "posted", englishText, englishLength, targetPermalink, imagesTranslated: Object.keys(images).length };
  } catch (error) {
    return await recordFailure(error instanceof Error ? error.message : String(error), "");
  }

  async function recordFailure(reason: string, detail: string): Promise<ProcessedPost> {
    const attempts = (existing?.attempts ?? 0) + 1;
    const current = state.posts[post.id];
    // If the container already exists, the next run should finish publishing it, not start over.
    const resumable = current?.status === "publishing" && current.containerId ? current : undefined;
    const status: PostStatus = attempts >= options.maxAttempts ? "gave_up" : resumable ? "publishing" : "failed";
    await record(status, {
      attempts,
      reason,
      ...(resumable ? { containerId: resumable.containerId, englishLength: resumable.englishLength } : {})
    });
    return { ...base, outcome: status === "gave_up" ? "gave_up" : "failed", reason: reason + detail };
  }
}

async function publishContainer(
  target: TargetApi,
  containerId: string,
  onPublished: (targetId: string, permalink: string | undefined) => Promise<void>
): Promise<string | undefined> {
  await target.waitForContainer(containerId);
  const targetId = await target.publish(containerId);
  const permalink = await target
    .getMedia<{ permalink?: string }>(targetId, "permalink")
    .then((media) => media.permalink)
    .catch(() => undefined);
  await onPublished(targetId, permalink);
  return permalink;
}

export async function planMedia(post: ThreadsPost, source: SourceApi): Promise<MediaPlan> {
  switch (post.media_type) {
    case "TEXT_POST":
      return { kind: "text" };
    case "IMAGE":
      return post.media_url ? { kind: "image", url: post.media_url } : unsupported("The image has no media_url.");
    case "VIDEO":
      return post.media_url ? { kind: "video", url: post.media_url } : unsupported("The video has no media_url.");
    case "CAROUSEL_ALBUM": {
      const items: Array<{ type: "IMAGE" | "VIDEO"; url: string }> = [];
      for (const child of (post.children?.data ?? []).slice(0, 20)) {
        const media = await source.getMedia<{ media_type?: string; media_url?: string }>(child.id, "id,media_type,media_url");
        if ((media.media_type === "IMAGE" || media.media_type === "VIDEO") && media.media_url) {
          items.push({ type: media.media_type, url: media.media_url });
        } else {
          return unsupported(`Carousel item ${child.id} (${media.media_type ?? "unknown"}) cannot be re-posted.`);
        }
      }
      if (items.length === 1) {
        const [only] = items;
        return only!.type === "IMAGE" ? { kind: "image", url: only!.url } : { kind: "video", url: only!.url };
      }
      return items.length > 1 ? { kind: "carousel", items } : unsupported("The carousel has no items.");
    }
    default:
      return unsupported(`Media type ${post.media_type} is not supported.`);
  }
}

function unsupported(reason: string): MediaPlan {
  return { kind: "unsupported", reason };
}

/**
 * When the Korean post quotes one of the account's own posts, quote its English version
 * (or nothing, if it was never cross-posted). Posts by other accounts are quoted as they are.
 */
function resolveQuote(post: ThreadsPost, state: CrosspostState): string | undefined {
  const quotedId = post.is_quote_post ? post.quoted_post?.id : undefined;
  if (!quotedId) return undefined;
  const own = state.posts[quotedId];
  if (own) return own.status === "posted" ? own.targetId : undefined;
  return quotedId;
}

/** Creates the container and waits until Threads has fetched and processed its media. */
async function buildContainer(
  target: TargetApi,
  plan: Exclude<MediaPlan, { kind: "unsupported" }>,
  text: string,
  extras: { quotePostId?: string | undefined; linkAttachment?: string | undefined; topicTag?: string | undefined }
): Promise<string> {
  const containerId = await createContainerFor(target, plan, text, extras);
  await target.waitForContainer(containerId);
  return containerId;
}

/** Links to the plan's pictures by position, null for a video. */
function imagesOf(plan: Exclude<MediaPlan, { kind: "unsupported" }>): Array<string | null> {
  if (plan.kind === "image") return [plan.url];
  return plan.kind === "carousel" ? plan.items.map((item) => (item.type === "IMAGE" ? item.url : null)) : [];
}

function withEnglishImages<T extends Exclude<MediaPlan, { kind: "unsupported" }>>(plan: T, images: Record<string, string>): T {
  if (plan.kind === "image") return { ...plan, url: images[0] ?? plan.url };
  if (plan.kind !== "carousel") return plan;
  return { ...plan, items: plan.items.map((item, i) => ({ ...item, url: images[i] ?? item.url })) };
}

async function rehostPlan(
  plan: Exclude<MediaPlan, { kind: "unsupported" | "text" }>,
  rehost: (url: string) => Promise<string>
): Promise<Exclude<MediaPlan, { kind: "unsupported" | "text" }>> {
  if (plan.kind === "carousel") {
    const items = [];
    for (const item of plan.items) items.push({ ...item, url: await rehost(item.url) });
    return { kind: "carousel", items };
  }
  return { ...plan, url: await rehost(plan.url) };
}

async function createContainerFor(
  target: TargetApi,
  plan: Exclude<MediaPlan, { kind: "unsupported" }>,
  text: string,
  extras: { quotePostId?: string | undefined; linkAttachment?: string | undefined; topicTag?: string | undefined }
): Promise<string> {
  const common: Omit<ContainerParams, "media_type"> = {
    ...(text ? { text } : {}),
    ...(extras.quotePostId ? { quote_post_id: extras.quotePostId } : {}),
    ...(extras.topicTag ? { topic_tag: extras.topicTag } : {})
  };
  switch (plan.kind) {
    case "text":
      return target.createContainer({
        media_type: "TEXT",
        ...common,
        ...(extras.linkAttachment ? { link_attachment: extras.linkAttachment } : {})
      });
    case "image":
      return target.createContainer({ media_type: "IMAGE", image_url: plan.url, ...common });
    case "video":
      return target.createContainer({ media_type: "VIDEO", video_url: plan.url, ...common });
    case "carousel": {
      const children: string[] = [];
      for (const item of plan.items) {
        children.push(
          await target.createContainer(
            item.type === "IMAGE"
              ? { media_type: "IMAGE", image_url: item.url, is_carousel_item: true }
              : { media_type: "VIDEO", video_url: item.url, is_carousel_item: true }
          )
        );
      }
      for (const child of children) {
        await target.waitForContainer(child);
      }
      return target.createContainer({ media_type: "CAROUSEL", children, ...common });
    }
  }
}
