// Which posts are good enough for Instagram and YouTube. A post passes with enough likes on its first day,
// or at once when it gets half of them within ten minutes: news is stale by the time slower posts are known to do well.

import type { YoutubeFeedItem } from "./state.js";

/** Both in the Mac jobs' folder. */
export const LIKES_FILE = "likes.json";
export const URGENT_FILE = "urgent.json";

export type PostLikes = {
  count: number;
  /** When they were last read. */
  at: string;
  passed?: "likes" | "fast" | undefined;
};
export type LikesState = {
  posts: Record<string, PostLikes>;
  /** Posts whose likes could not be read, and when that was last tried. */
  missed?: Record<string, string> | undefined;
  /** After a refusal nothing is read before this moment. */
  pausedUntil?: string | undefined;
  /** Since when no likes could be read at all, and whether the owner was told. */
  unread?: { since: string; told?: boolean | undefined } | undefined;
};

export type LikesDeps = {
  feed: YoutubeFeedItem[];
  /** Likes a post has on Threads right now. */
  read(permalink: string): Promise<number>;
  /** Keeps every reading, to see later which early pace really leads to enough likes. */
  record(reading: { id: string; permalink: string; minutes: number; count: number }): Promise<void>;
  notify(message: string): Promise<void>;
  log(message: string): void;
  now?: () => Date;
};

export type LikesOptions = { enough: number; fast: number };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Ten minutes, and two more because a new post takes up to eleven to be listed. */
const FAST_WITHIN = 12 * MINUTE;
const DAY = 24 * HOUR;
const AT_ONCE = 4;
/** The embed pages refuse many requests in a row. */
const PER_RUN = 8;
const PAUSE = 5 * MINUTE;
/** Without likes nothing new goes up, so the owner hears about it after this long. */
const ALARM = DAY;

function due(age: number, last: PostLikes | undefined, options: LikesOptions, now: number): boolean {
  if (!last) return true;
  if (last.count >= options.enough) return false;
  const since = now - Date.parse(last.at);
  // One last look when the day is over decides.
  if (age >= DAY) return age - since < DAY;
  if (age <= FAST_WITHIN) return true;
  return since >= (age < HOUR ? 10 * MINUTE : HOUR) - MINUTE / 2;
}

export async function readLikes(state: LikesState, deps: LikesDeps, options: LikesOptions): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  if (state.pausedUntil && Date.parse(state.pausedUntil) > now.getTime()) return;
  state.pausedUntil = undefined;
  const listed = deps.feed.filter((item) => item.videos.length > 0 && Date.parse(item.timestamp) <= now.getTime());
  const age = (item: YoutubeFeedItem) => now.getTime() - Date.parse(item.timestamp);
  const missed = Object.fromEntries(listed.flatMap(({ id }) => (state.missed?.[id] ? [[id, state.missed[id]]] : [])));
  state.missed = missed;
  state.posts = Object.fromEntries(listed.flatMap(({ id }) => (state.posts[id] ? [[id, state.posts[id]]] : [])));
  // The newest first: only they can still be fast.
  const items = listed
    // One unreadable post (deleted, say) is tried again now and then, not every minute.
    .filter((item) => !missed[item.id] || age(item) <= FAST_WITHIN || now.getTime() - Date.parse(missed[item.id]!) >= HOUR)
    .filter((item) => due(age(item), state.posts[item.id], options, now.getTime()))
    .sort((a, b) => age(a) - age(b))
    .slice(0, PER_RUN);
  if (items.length === 0) return;

  const problems: string[] = [];
  for (let i = 0; i < items.length; i += AT_ONCE) {
    await Promise.all(
      items.slice(i, i + AT_ONCE).map(async (item) => {
        const { id, permalink } = item;
        let count: number;
        try {
          count = await deps.read(permalink);
        } catch (error) {
          problems.push(`${permalink}: ${error instanceof Error ? error.message : String(error)}`);
          missed[id] = now.toISOString();
          return;
        }
        delete missed[id];
        const before = state.posts[id]?.passed;
        const passed = before ?? (count >= options.enough ? "likes" : age(item) <= FAST_WITHIN && count >= options.fast ? "fast" : undefined);
        state.posts[id] = { count, at: now.toISOString(), passed };
        await deps.record({ id, permalink, minutes: Math.round(age(item) / MINUTE), count });
        if (passed && !before) deps.log(`${permalink}: ${count} likes, goes to Instagram and YouTube (${passed})`);
      })
    );
  }
  if (problems.length > 0) deps.log(`Likes not read for ${problems.length} of ${items.length} posts: ${problems[0]}`);
  if (problems.length < items.length) {
    state.unread = undefined;
    return;
  }
  if (items.length > 1) state.pausedUntil = new Date(now.getTime() + PAUSE).toISOString();
  state.unread ??= { since: now.toISOString() };
  if (!state.unread.told && now.getTime() - Date.parse(state.unread.since) >= ALARM) {
    state.unread.told = true;
    await deps.notify("스레드 좋아요 수를 하루째 못 읽어서 인스타와 유튜브에 새 글이 안 올라가고 있어요.");
  }
}
