import fs from "node:fs/promises";
import { loadCrosspostState } from "./crosspost-state.js";
import { LIKES_FILE, readLikes, URGENT_FILE, type LikesState } from "./likes.js";
import { inHome, installJob, notify, readJson, removeJob, writePrivate } from "./mac-job.js";
import { embedLikes } from "./threads-likes.js";

const USAGE = `Usage: pnpm likes <command>

  run                    Read the likes of new posts; those that do well go to Instagram and YouTube
  urgent <part of link>  Let a post through at once, whatever its likes
  install | uninstall    Read them every minute in the background on this Mac
`;

const LABEL = "com.minglelabs.surfers-likes";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

async function run(): Promise<void> {
  let feed;
  try {
    feed = (await loadCrosspostState()).youtubeFeed ?? [];
  } catch (error) {
    // Offline or GitHub is down: the next run tries again.
    log(`Not now: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    return;
  }
  const state = (await readJson<LikesState>(inHome(LIKES_FILE))) ?? { posts: {} };
  await readLikes(
    state,
    {
      feed,
      read: (permalink) => embedLikes(permalink),
      record: (reading) => fs.appendFile(inHome("likes-history.jsonl"), `${JSON.stringify(reading)}\n`),
      notify: (message) => notify("Surfers 좋아요", message),
      log
    },
    { enough: 10, fast: 5 }
  );
  await writePrivate(inHome(LIKES_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

/** In a file of its own, so the job never overwrites it. */
async function urgent(link: string | undefined): Promise<void> {
  const item = link ? (await loadCrosspostState()).youtubeFeed?.find((entry) => entry.permalink.includes(link) && entry.videos.length > 0) : undefined;
  if (!item) throw new Error("No listed post with video matches. A new post is listed within about ten minutes.");
  const ids = new Set(await readJson<string[]>(inHome(URGENT_FILE)));
  await writePrivate(inHome(URGENT_FILE), JSON.stringify([...ids.add(item.id)].slice(-200)));
  console.log(`${item.permalink} goes to Instagram and YouTube without waiting for likes.`);
}

async function main(): Promise<void> {
  switch (process.argv[2]) {
    case "run":
      return run();
    case "urgent":
      return urgent(process.argv[3]);
    case "install":
      return installJob({ label: LABEL, script: "likes-cli.ts", everySeconds: 60, log: "likes.log" });
    case "uninstall":
      return removeJob(LABEL);
    default:
      console.log(USAGE);
      if (process.argv[2]) process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
