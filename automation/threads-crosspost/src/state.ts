import fs from "node:fs/promises";
import path from "node:path";
import type { LocalizeInput } from "./localize.js";
import type { StoredToken } from "./tokens.js";

export type PostStatus = "posted" | "skipped" | "dry_run" | "failed" | "gave_up" | "publishing";

export type PostRecord = {
  status: PostStatus;
  sourceTimestamp: string;
  sourcePermalink?: string | undefined;
  attempts: number;
  containerId?: string | undefined;
  targetId?: string | undefined;
  targetPermalink?: string | undefined;
  englishLength?: number | undefined;
  reason?: string | undefined;
  updatedAt: string;
};

/** An older Korean post waiting to be cross-posted a few at a time (see releaseFromQueue). */
export type QueuedPost = {
  id: string;
  /** Whose post it is: a Korean post to translate (default), or a past English post to post again. */
  account?: "ko" | "en" | undefined;
  likes: number;
  timestamp: string;
  permalink?: string | undefined;
  /** Put at the front by hand: keeps its place when the queue is sorted by likes. */
  first?: boolean | undefined;
};

export type CrosspostState = {
  version: 1;
  /** Korean posts published before this moment are never cross-posted. */
  startedAt: string;
  lastRunAt?: string | undefined;
  posts: Record<string, PostRecord>;
  /** Refreshed Threads ("ko", "en") and Instagram ("ig_ko", "ig_en") tokens, encrypted (see tokens.ts). */
  tokens?: Partial<Record<TokenAccount, StoredToken>> | undefined;
  /** Older posts to cross-post on a schedule, most liked first. */
  queue?: QueuedPost[] | undefined;
  /** When the last post from the queue went out. */
  lastQueuedPostAt?: string | undefined;
  /** Threads posts mirrored to Instagram, per account (see instagram.ts). */
  instagram?: Partial<Record<InstagramAccount, InstagramState>> | undefined;
  /** Korean Threads posts mirrored to the owner's LinkedIn profile (see linkedin.ts). */
  linkedin?: LinkedInState | undefined;
  /** Recent Korean posts with video, read by the YouTube step on the Mac (see youtube-feed.ts). */
  youtubeFeed?: YoutubeFeedItem[] | undefined;
  /** Older posts due on Instagram whose video the Mac has yet to edit (see instagram.ts). */
  editRequests?: YoutubeFeedItem[] | undefined;
  /** Posts whose English version the Mac has yet to write (see translate.ts). */
  translationRequests?: TranslationRequest[] | undefined;
};

export type TranslationRequest = {
  id: string;
  permalink?: string | undefined;
  /** When it was first asked for: a new date means it has to be written again. */
  askedAt: string;
  input: LocalizeInput;
  /** Links to the post's pictures by position, null for a video. They expire, so every run renews them. */
  images: Array<string | null>;
  /** From the queue of older posts, which holds the post until its slot. */
  fromQueue?: boolean | undefined;
};

export type YoutubeFeedItem = {
  id: string;
  permalink: string;
  text: string;
  timestamp: string;
  /** Links to the post's videos, in order. They expire, so they are renewed while the post is listed. */
  videos: string[];
  fetchedAt: string;
};

export type TokenAccount = "ko" | "en" | "ig_ko" | "ig_en";

/** The Korean Threads account goes to the Korean Instagram account, the English one to the English. */
export type InstagramAccount = "ko" | "en";

export type InstagramStatus = "posted" | "skipped" | "dry_run" | "failed" | "gave_up" | "publishing";

export type InstagramRecord = {
  status: InstagramStatus;
  sourceTimestamp: string;
  sourcePermalink?: string | undefined;
  attempts: number;
  containerId?: string | undefined;
  mediaId?: string | undefined;
  permalink?: string | undefined;
  reason?: string | undefined;
  updatedAt: string;
};

export type InstagramState = {
  /** Since when each post has been waiting for its edited video. */
  waitingForEdit?: Record<string, string> | undefined;
  /** Threads posts published before this moment only reach Instagram through the queue. */
  startedAt: string;
  /** Keyed by the Threads post id. */
  posts: Record<string, InstagramRecord>;
  /** Older liked posts waiting to go out a few a day, most liked first. */
  queue?: QueuedPost[] | undefined;
  /** When anything last went out on this Instagram account; the queue keeps its distance from it. */
  lastPostAt?: string | undefined;
  /** When the last post from the queue went out. */
  lastQueuedPostAt?: string | undefined;
};

export type LinkedInStatus = "posted" | "skipped" | "dry_run" | "failed" | "gave_up" | "publishing";

export type LinkedInRecord = {
  status: LinkedInStatus;
  sourceTimestamp: string;
  sourcePermalink?: string | undefined;
  attempts: number;
  kind?: string | undefined;
  postUrn?: string | undefined;
  permalink?: string | undefined;
  reason?: string | undefined;
  updatedAt: string;
};

export type LinkedInState = {
  /** Threads posts published before this moment are not mirrored to LinkedIn. */
  startedAt: string;
  /** Keyed by the Threads post id. */
  posts: Record<string, LinkedInRecord>;
  lastPostAt?: string | undefined;
};

/**
 * Records are kept this long after they were last updated. Posted records are kept for good:
 * they are what stops an older post from being cross-posted twice.
 */
const RETENTION_DAYS = 60;

export async function loadState(file: string): Promise<CrosspostState | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  if (raw.trim() === "") {
    return undefined;
  }
  const parsed = JSON.parse(raw) as CrosspostState;
  if (parsed.version !== 1 || typeof parsed.startedAt !== "string" || typeof parsed.posts !== "object") {
    throw new Error(`Unrecognized state file format: ${file}`);
  }
  return parsed;
}

export async function saveState(file: string, state: CrosspostState): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
}

export function newState(startedAt: Date): CrosspostState {
  return { version: 1, startedAt: startedAt.toISOString(), posts: {} };
}

export function pruneState(state: CrosspostState, now: Date): CrosspostState {
  const cutoff = now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const keep = <T extends { status: string; updatedAt: string }>(records: Record<string, T>) =>
    Object.fromEntries(
      Object.entries(records).filter(
        ([, record]) => record.status === "posted" || new Date(record.updatedAt).getTime() >= cutoff
      )
    );
  const pruned: CrosspostState = { ...state, posts: keep(state.posts) };
  if (state.instagram) {
    pruned.instagram = Object.fromEntries(
      Object.entries(state.instagram).map(([account, bucket]) => [account, { ...bucket, posts: keep(bucket.posts) }])
    );
  }
  if (state.linkedin) {
    pruned.linkedin = { ...state.linkedin, posts: keep(state.linkedin.posts) };
  }
  return pruned;
}
