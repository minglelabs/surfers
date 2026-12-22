// Uploads new Korean Threads posts with video to YouTube as Shorts, one per run, oldest first.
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
};

export type YoutubeState = {
  version: 1;
  /** Posts published before this moment are not uploaded. */
  startedAt: string;
  /** Why uploads are stopped; cleared with the resume command. */
  paused?: string | undefined;
  posts: Record<string, YoutubeRecord>;
};

export type YoutubeTarget = {
  channel(): Promise<Channel>;
  findUpload(channel: Channel, permalink: string): Promise<string | undefined>;
  upload(file: string, meta: { title: string; description: string; synthetic: boolean; privacy: string }): Promise<string>;
  statuses(ids: string[]): Promise<VideoStatus[]>;
};

export type YoutubeDeps = {
  feed: YoutubeFeedItem[];
  target: YoutubeTarget;
  make(item: YoutubeFeedItem): Promise<Short>;
  persist(state: YoutubeState): Promise<void>;
  notify(message: string): Promise<void>;
  log(message: string): void;
  now?: () => Date;
};

export type YoutubeOptions = { handle: string; privacy: string; minAgeMinutes: number; maxAttempts: number; maxPerRun: number };

/** Uploads are watched for takedowns this long. */
const WATCH_DAYS = 14;

export function newYoutubeState(now: Date): YoutubeState {
  return { version: 1, startedAt: now.toISOString(), posts: {} };
}

export function nextPosts(feed: YoutubeFeedItem[], state: YoutubeState, options: YoutubeOptions, now: Date): YoutubeFeedItem[] {
  const started = Date.parse(state.startedAt);
  const newest = now.getTime() - options.minAgeMinutes * 60_000;
  return feed
    .filter((item) => item.videos.length > 0)
    .filter((item) => Date.parse(item.timestamp) >= started && Date.parse(item.timestamp) <= newest)
    .filter((item) => {
      const record = state.posts[item.id];
      return !record || record.status === "failed";
    })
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

export async function runYoutube(state: YoutubeState, deps: YoutubeDeps, options: YoutubeOptions): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  await checkUploads(state, deps, now);
  if (state.paused) {
    deps.log(`Uploads are paused: ${state.paused}`);
    return 0;
  }
  const due = nextPosts(deps.feed, state, options, now);
  if (due.length === 0) {
    deps.log("Nothing to upload.");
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
      const short = await deps.make(item);
      const title = uploadTitle(short.title);
      const videoId = await deps.target.upload(short.file, {
        title,
        description: uploadDescription(item.text, item.permalink),
        synthetic: short.synthetic,
        privacy: options.privacy
      });
      await save({ status: "uploaded", videoId, title, uploadedAt: now.toISOString() });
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
    }
  }
}
