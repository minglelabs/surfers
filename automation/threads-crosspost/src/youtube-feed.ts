// The list of recent Korean Threads posts with video, kept in the state file for the YouTube step.
// That step runs on the owner's Mac (its subtitle tool only exists there) and has no Threads token,
// so the crosspost run, which has one, leaves the posts and fresh links to their videos here.

import { parseThreadsTime, planMedia, type SourceApi } from "./crosspost.js";
import type { CrosspostState, YoutubeFeedItem } from "./state.js";
import type { ThreadsPost } from "./threads-api.js";

/** How long a post stays listed: a Mac that was off this long still catches up. */
export const FEED_DAYS = 7;
/** Carousel items take one request each, so their links are reused for this long. */
const REFRESH_HOURS = 6;
/** Likes take one request per post, so they are counted again only this often. */
const LIKES_HOURS = 1;
const LIKES_AT_ONCE = 8;

export async function updateYoutubeFeed(state: CrosspostState, source: SourceApi, now: Date): Promise<number> {
  const since = new Date(now.getTime() - FEED_DAYS * 24 * 60 * 60 * 1000);
  const known = new Map((state.youtubeFeed ?? []).map((item) => [item.id, item]));
  const feed: YoutubeFeedItem[] = [];
  for (const post of await source.listOwnPosts({ since })) {
    if (post.media_type !== "VIDEO" && post.media_type !== "CAROUSEL_ALBUM") continue;
    const before = known.get(post.id);
    const fresh = before && now.getTime() - Date.parse(before.fetchedAt) < REFRESH_HOURS * 60 * 60 * 1000;
    const reuse = post.media_type === "CAROUSEL_ALBUM" && fresh;
    feed.push({
      id: post.id,
      permalink: post.permalink ?? "",
      text: post.text ?? "",
      timestamp: new Date(parseThreadsTime(post.timestamp)).toISOString(),
      videos: reuse ? before.videos : await videoUrls(post, source),
      fetchedAt: reuse ? before.fetchedAt : now.toISOString(),
      likes: before?.likes,
      likesAt: before?.likesAt
    });
  }
  await countLikes(feed, source, now);
  // Carousels of pictures only stay listed (with no videos) so they are not looked up again every run.
  state.youtubeFeed = feed;
  return feed.filter((item) => item.videos.length > 0).length;
}

/** Only posts that did well go to YouTube, and the Mac has no Threads token to count likes itself. */
async function countLikes(feed: YoutubeFeedItem[], source: SourceApi, now: Date): Promise<void> {
  const { likeCount } = source;
  if (!likeCount) return;
  const due = feed.filter((item) => item.videos.length > 0 && !(now.getTime() - Date.parse(item.likesAt ?? "") < LIKES_HOURS * 60 * 60 * 1000));
  for (let i = 0; i < due.length; i += LIKES_AT_ONCE) {
    await Promise.all(
      due.slice(i, i + LIKES_AT_ONCE).map(async (item) => {
        try {
          item.likes = await likeCount.call(source, item.id);
          item.likesAt = now.toISOString();
        } catch {
          // The last count stays; the next run tries again.
        }
      })
    );
  }
}

async function videoUrls(post: ThreadsPost, source: SourceApi): Promise<string[]> {
  const plan = await planMedia(post, source);
  if (plan.kind === "video") return [plan.url];
  if (plan.kind === "carousel") return plan.items.filter((item) => item.type === "VIDEO").map((item) => item.url);
  return [];
}
