import fs from "node:fs/promises";
import path from "node:path";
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
};

export type CrosspostState = {
  version: 1;
  /** Korean posts published before this moment are never cross-posted. */
  startedAt: string;
  lastRunAt?: string | undefined;
  posts: Record<string, PostRecord>;
  /** Refreshed Threads tokens, encrypted (see tokens.ts). */
  tokens?: Partial<Record<"ko" | "en", StoredToken>> | undefined;
  /** Older posts to cross-post on a schedule, most liked first. */
  queue?: QueuedPost[] | undefined;
  /** When the last post from the queue went out. */
  lastQueuedPostAt?: string | undefined;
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
  const posts = Object.fromEntries(
    Object.entries(state.posts).filter(
      ([, record]) => record.status === "posted" || new Date(record.updatedAt).getTime() >= cutoff
    )
  );
  return { ...state, posts };
}
