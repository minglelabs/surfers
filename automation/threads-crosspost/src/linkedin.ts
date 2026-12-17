// Mirrors new posts of the Korean Threads account to the owner's LinkedIn profile, text and all:
// the post's text plus the account's own replies under it (the rest of a Threads thread), with its
// image, images or video. Only posts published after the LinkedIn step was turned on go out; older
// ones were already scheduled on LinkedIn by hand.

import { parseThreadsTime, planMedia, type MediaPlan, type SourceApi } from "./crosspost.js";
import type { LinkedInPostContent } from "./linkedin-api.js";
import type { CrosspostState, LinkedInRecord, LinkedInState, LinkedInStatus } from "./state.js";
import type { ThreadsPost } from "./threads-api.js";

export type LinkedInTarget = {
  uploadImage(bytes: Buffer): Promise<string>;
  uploadVideo(bytes: Buffer): Promise<string>;
  createPost(commentary: string, content: LinkedInPostContent): Promise<string>;
};

export type LinkedInSource = SourceApi & {
  /** Texts of the account's own replies under a post (the rest of the thread), oldest first. */
  ownThreadReplies?(id: string): Promise<string[]>;
};

export type LinkedInDeps = {
  source: LinkedInSource;
  /** Required unless dryRun. */
  target?: LinkedInTarget | undefined;
  /** Downloads a Threads media file. */
  download: (url: string) => Promise<{ bytes: Buffer; type: string }>;
  /** Converts an image LinkedIn may not take (WebP, HEIC…) to JPEG; returns the bytes unchanged otherwise. */
  toLinkedInImage?: ((bytes: Buffer, type: string) => Promise<Buffer>) | undefined;
  now?: () => Date;
  persist?: (state: CrosspostState) => Promise<void>;
};

export type LinkedInOptions = {
  dryRun: boolean;
  /** Waits this long after a post so the rest of the thread (a link, say) is there too. */
  minAgeMinutes: number;
  maxAgeHours: number;
  maxPerRun: number;
  maxAttempts: number;
};

export type LinkedInProcessed = {
  sourceId: string;
  sourcePermalink?: string | undefined;
  outcome: Exclude<LinkedInStatus, "publishing">;
  kind?: string | undefined;
  permalink?: string | undefined;
  reason?: string | undefined;
};

/** LinkedIn allows 3,000 characters in a post. */
export const COMMENTARY_LIMIT = 3000;
/** LinkedIn takes 2 to 20 images in one post. */
const MAX_IMAGES = 20;

/** Lines that only make sense on Threads (a follow prompt, a pointer to the next reply). */
const THREADS_ONLY_LINE = /팔로우하고 매일 AI|^\s*👇\s*$/;

export function linkedInBucket(state: CrosspostState, now: Date): LinkedInState {
  state.linkedin ??= { startedAt: now.toISOString(), posts: {} };
  return state.linkedin;
}

function isOwnTopLevelPost(post: ThreadsPost): boolean {
  if (post.media_product_type && post.media_product_type !== "THREADS") return false;
  return post.media_type !== "REPOST_FACADE" && !post.reposted_post;
}

/** The post and its thread as one LinkedIn post. */
export function buildCommentary(parts: Array<string | undefined>): string {
  const cleaned = parts
    .map((part) =>
      (part ?? "")
        .split("\n")
        .filter((line) => !THREADS_ONLY_LINE.test(line))
        .map((line) => line.trimEnd())
        .join("\n")
        .trim()
    )
    .filter(Boolean);
  const text = cleaned.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  return [...text].slice(0, COMMENTARY_LIMIT).join("");
}

/** New posts (since the LinkedIn step was turned on) old enough for their thread to be complete, oldest first. */
export function selectLinkedInCandidates(
  posts: ThreadsPost[],
  bucket: LinkedInState,
  options: Pick<LinkedInOptions, "minAgeMinutes" | "maxAgeHours" | "maxPerRun">,
  now: Date
): ThreadsPost[] {
  const startedAt = new Date(bucket.startedAt).getTime();
  const eligible: Array<{ post: ThreadsPost; time: number }> = [];
  for (const post of posts) {
    if (!isOwnTopLevelPost(post)) continue;
    const time = parseThreadsTime(post.timestamp);
    if (Number.isNaN(time) || time < startedAt) continue;
    const ageMinutes = (now.getTime() - time) / 60_000;
    if (ageMinutes > options.maxAgeHours * 60 || ageMinutes < options.minAgeMinutes) continue;
    const record = bucket.posts[post.id];
    // "publishing" means a run stopped mid-post; it is handled (never retried blindly) below.
    if (record && record.status !== "failed" && record.status !== "publishing") continue;
    eligible.push({ post, time });
  }
  eligible.sort((a, b) => a.time - b.time);
  return eligible.slice(0, options.maxPerRun).map((entry) => entry.post);
}

export async function mirrorToLinkedIn(
  state: CrosspostState,
  deps: LinkedInDeps,
  options: LinkedInOptions
): Promise<LinkedInProcessed[]> {
  if (!options.dryRun && !deps.target) throw new Error("A LinkedIn client is required when not in dry-run mode.");
  const now = (deps.now ?? (() => new Date()))();
  const bucket = linkedInBucket(state, now);
  const since = new Date(Math.max(new Date(bucket.startedAt).getTime(), now.getTime() - options.maxAgeHours * 3600_000));
  const posts = await deps.source.listOwnPosts({ since });
  const processed: LinkedInProcessed[] = [];
  for (const post of selectLinkedInCandidates(posts, bucket, options, now)) {
    processed.push(await processForLinkedIn(post, bucket, state, deps, options, now));
  }
  await deps.persist?.(state);
  return processed;
}

type PostablePlan = Exclude<MediaPlan, { kind: "unsupported" }>;

/** What goes on LinkedIn: it has no mixed image/video posts, so a mixed carousel keeps its images. */
export function linkedInMedia(plan: PostablePlan):
  | { kind: "text" }
  | { kind: "image"; url: string }
  | { kind: "video"; url: string }
  | { kind: "multiImage"; urls: string[]; dropped: number } {
  if (plan.kind !== "carousel") return plan;
  const images = plan.items.filter((item) => item.type === "IMAGE").map((item) => item.url).slice(0, MAX_IMAGES);
  const dropped = plan.items.length - images.length;
  if (images.length >= 2) return { kind: "multiImage", urls: images, dropped };
  if (images.length === 1) return { kind: "image", url: images[0]! };
  return { kind: "video", url: plan.items[0]!.url };
}

async function processForLinkedIn(
  post: ThreadsPost,
  bucket: LinkedInState,
  state: CrosspostState,
  deps: LinkedInDeps,
  options: LinkedInOptions,
  now: Date
): Promise<LinkedInProcessed> {
  const existing = bucket.posts[post.id];
  const base = { sourceId: post.id, sourcePermalink: post.permalink };
  const record = async (status: LinkedInStatus, fields: Omit<Partial<LinkedInRecord>, "status" | "updatedAt"> = {}) => {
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

  if (existing?.status === "publishing") {
    // The post may be live already, and LinkedIn cannot be asked: never risk a second copy.
    const reason = "A previous run stopped while posting. Check LinkedIn by hand; it is not posted again.";
    await record("gave_up", { reason });
    return { ...base, outcome: "gave_up", reason };
  }

  let kind: string | undefined;
  try {
    const plan = await planMedia(post, deps.source);
    if (plan.kind === "unsupported") {
      await record("skipped", { reason: plan.reason });
      return { ...base, outcome: "skipped", reason: plan.reason };
    }
    // Reading replies needs the threads_read_replies permission; without it, the post goes out alone.
    let replies: string[] = [];
    let repliesNote: string | undefined;
    if (deps.source.ownThreadReplies) {
      try {
        replies = await deps.source.ownThreadReplies(post.id);
      } catch (error) {
        repliesNote = `The rest of the thread was not read: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const commentary = buildCommentary([post.text, ...replies]);
    const media = linkedInMedia(plan);
    kind = media.kind;
    if (media.kind === "text" && !commentary) {
      const reason = "The post has no text and no media.";
      await record("skipped", { reason });
      return { ...base, outcome: "skipped", reason };
    }
    const dropped = media.kind === "multiImage" && media.dropped ? `${media.dropped} video(s) left out: LinkedIn cannot mix them with images.` : undefined;
    const note = [dropped, repliesNote].filter(Boolean).join(" ") || undefined;

    if (options.dryRun) {
      await record("dry_run", { kind, ...(note ? { reason: note } : {}) });
      return { ...base, outcome: "dry_run", kind, reason: note };
    }

    const target = deps.target!;
    const image = async (url: string) => {
      const file = await deps.download(url);
      const bytes = deps.toLinkedInImage ? await deps.toLinkedInImage(file.bytes, file.type) : file.bytes;
      return target.uploadImage(bytes);
    };
    let content: LinkedInPostContent;
    switch (media.kind) {
      case "text":
        content = { kind: "text" };
        break;
      case "image":
        content = { kind: "image", image: await image(media.url) };
        break;
      case "video":
        content = { kind: "video", video: await target.uploadVideo((await deps.download(media.url)).bytes) };
        break;
      case "multiImage": {
        const images: string[] = [];
        for (const url of media.urls) images.push(await image(url));
        content = { kind: "multiImage", images };
        break;
      }
    }

    await record("publishing", { kind });
    const postUrn = await target.createPost(commentary, content);
    const permalink = `https://www.linkedin.com/feed/update/${postUrn}/`;
    bucket.lastPostAt = now.toISOString();
    await record("posted", { kind, postUrn, permalink, ...(note ? { reason: note } : {}) });
    return { ...base, outcome: "posted", kind, permalink, reason: note };
  } catch (error) {
    // createPost either created the post or threw, so an error here means nothing went live.
    const reason = error instanceof Error ? error.message : String(error);
    const attempts = (existing?.attempts ?? 0) + 1;
    const status: LinkedInStatus = attempts >= options.maxAttempts ? "gave_up" : "failed";
    await record(status, { attempts, reason, kind });
    return { ...base, outcome: status, kind, reason };
  }
}
