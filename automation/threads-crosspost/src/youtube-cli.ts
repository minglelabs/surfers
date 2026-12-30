import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { config as loadDotenv, parse as parseDotenv } from "dotenv";
import { inHome, installJob, notify as notifyOwner, readJson, removeJob, writePrivate } from "./mac-job.js";
import { LIKES_FILE, URGENT_FILE, type LikesState } from "./likes.js";
import { shareShort } from "./shorts-share.js";
import type { CrosspostState, YoutubeFeedItem } from "./state.js";
import { accessTokenFrom, parseClientFile, signIn, YoutubeClient } from "./youtube-api.js";
import { makeShort, type MediaConfig, type Short } from "./youtube-media.js";
import { newYoutubeState, requireChannel, runEdits, runYoutube, type YoutubeState } from "./youtube.js";

const USAGE = `Usage: pnpm youtube <command>

  connect --client <file.json>   Sign in to the YouTube channel once (the JSON of a "Desktop app" OAuth client)
  preview --post <part of link>  Make the Short of a listed post, upload nothing
  preview --video <file> --text <file>   Same, from local files
  run                            Upload the next post with video that did well (see pnpm likes)
  resume                         Go on after uploads were paused
  status                         What was uploaded, and whether uploads are paused
  install | uninstall            Run every 10 minutes in the background on this Mac
`;

const LABEL = "com.minglelabs.surfers-youtube";

loadDotenv({ path: inHome("config.env"), quiet: true });
const FEED_URL =
  process.env.YOUTUBE_FEED_URL ?? "https://raw.githubusercontent.com/minglelabs/surfers/threads-crosspost-state/state.json";
const REPO = process.env.SHORTS_REPO ?? "minglelabs/surfers";
const HANDLE = process.env.YOUTUBE_CHANNEL ?? "@surfersai";

const saveState = (state: YoutubeState) => writePrivate(inHome("state.json"), `${JSON.stringify(state, null, 2)}\n`);

async function mediaConfig(): Promise<MediaConfig> {
  let key = process.env.GEMINI_API_KEY;
  if (!key && process.env.GEMINI_KEY_FILE) {
    key = parseDotenv(await fs.readFile(process.env.GEMINI_KEY_FILE)).GEMINI_API_KEY;
  }
  if (!key) throw new Error(`Set GEMINI_API_KEY or GEMINI_KEY_FILE (a dotenv file with GEMINI_API_KEY) in ${inHome("config.env")}.`);
  return {
    geminiKey: key,
    ttsModel: process.env.GEMINI_TTS_MODEL ?? "gemini-3.8-flash-tts",
    ttsVoice: process.env.GEMINI_TTS_VOICE_KO ?? "ko-kr-csagent-8",
    visionModel: process.env.GEMINI_VISION_MODEL ?? "gemini-3.8-flash",
    voiceShortsUrl: process.env.VOICE_SHORTS_URL ?? "http://127.0.0.1:8000"
  };
}

async function loadCrosspost(): Promise<Partial<CrosspostState>> {
  const response = await fetch(FEED_URL, { headers: { "Cache-Control": "no-cache" } });
  if (!response.ok) throw new Error(`The list of posts answered ${response.status}.`);
  return (await response.json()) as Partial<CrosspostState>;
}

/** Posts whose edited video the Korean Instagram account is waiting for. Without one a post never goes there, so posts that did not do well are left out here. */
function wantedOnInstagram({ instagram, youtubeFeed = [], editRequests = [] }: Partial<CrosspostState>, passed: (id: string) => boolean): YoutubeFeedItem[] {
  const waiting = instagram?.ko?.waitingForEdit ?? {};
  const items = [...youtubeFeed.filter((item) => item.id in waiting && item.videos.length > 0 && passed(item.id)), ...editRequests];
  return [...new Map(items.map((item) => [item.id, item])).values()].filter((item) => instagram?.ko?.posts[item.id]?.status !== "posted");
}

async function make(item: YoutubeFeedItem, config: MediaConfig, dir: string) {
  await fs.mkdir(dir, { recursive: true });
  const files: string[] = [];
  for (const [i, url] of item.videos.entries()) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`The video download answered ${response.status}.`);
    const file = path.join(dir, `download${i}.mp4`);
    await fs.writeFile(file, Buffer.from(await response.arrayBuffer()));
    files.push(file);
  }
  return makeShort(config, item.text, files, dir);
}

/** The working folder is emptied with every run, but a cover is needed until YouTube has processed the video. */
async function keepCover(id: string, short: Short): Promise<Short> {
  if (!short.cover) return short;
  const cover = inHome(`covers/${id}.jpg`);
  await fs.mkdir(path.dirname(cover), { recursive: true });
  await fs.copyFile(short.cover, cover);
  return { ...short, cover };
}

/** Covers no video is waiting for. The young ones stay: the video they belong to may still be on its way. */
async function dropOldCovers(state: YoutubeState): Promise<void> {
  const waiting = new Set([
    ...Object.values(state.posts).map((record) => record.cover),
    ...(state.queue ?? []).map((item) => item.cover),
    ...Object.values(state.made ?? {}).map((entry) => entry.short?.cover)
  ]);
  for (const name of await fs.readdir(inHome("covers")).catch(() => [])) {
    const file = inHome(`covers/${name}`);
    if (!waiting.has(file) && Date.now() - (await fs.stat(file)).mtimeMs > 30 * 24 * 3600_000) await fs.rm(file, { force: true });
  }
}

async function client(): Promise<YoutubeClient> {
  const raw = await fs.readFile(inHome("client.json"), "utf8").catch(() => undefined);
  const token = await readJson<{ refreshToken: string }>(inHome("token.json"));
  if (!raw || !token) throw new Error("YouTube is not connected yet. Run the connect command first.");
  return new YoutubeClient(await accessTokenFrom(parseClientFile(raw), token.refreshToken));
}

const notify = (message: string) => notifyOwner("Surfers 유튜브", message);

async function connect(file: string): Promise<void> {
  const raw = await fs.readFile(file, "utf8");
  const oauth = parseClientFile(raw);
  const { accessToken, refreshToken } = await signIn(oauth, (url) =>
    console.log(`Open this in the browser where the YouTube channel is signed in:\n\n${url}\n`)
  );
  const channel = await new YoutubeClient(accessToken).channel();
  requireChannel(channel, HANDLE);
  await writePrivate(inHome("client.json"), raw);
  await writePrivate(inHome("token.json"), JSON.stringify({ refreshToken }));
  if (!(await readJson(inHome("state.json")))) await saveState(newYoutubeState(new Date()));
  console.log(`Connected to ${channel.title} (${channel.handle}).`);
}

async function run(): Promise<number> {
  const state = await readJson<YoutubeState>(inHome("state.json"));
  if (!state) throw new Error("YouTube is not connected yet. Run the connect command first.");
  const config = await mediaConfig();
  let crosspost: Partial<CrosspostState>;
  try {
    crosspost = await loadCrosspost();
    await fetch(`${config.voiceShortsUrl}/api/projects`, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    // Offline or voice-shorts is restarting: the next run tries again and no post loses an attempt.
    console.log(`Not now: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
  const work = inHome("work");
  await fs.rm(work, { recursive: true, force: true });
  await dropOldCovers(state);
  const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
  const limits = { minAgeMinutes: Number(process.env.YOUTUBE_MIN_AGE_MINUTES ?? 15), maxAttempts: 3 };
  const likes = (await readJson<LikesState>(inHome(LIKES_FILE)))?.posts ?? {};
  const urgent = new Set(await readJson<string[]>(inHome(URGENT_FILE)));
  const passed = (id: string) => Boolean(likes[id]?.passed) || urgent.has(id);
  // First, and apart from YouTube: its upload limit or a pause must not hold up Instagram.
  const editFailures = await runEdits(
    state,
    {
      wanted: wantedOnInstagram(crosspost, passed),
      make: async (item) => {
        const short = await keepCover(item.id, await make(item, config, path.join(work, `edit-${item.id}`)));
        const file = inHome(`made/${item.id}.mp4`);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.copyFile(short.file, file);
        return { ...short, file };
      },
      share: (id, file, cover) => shareShort(REPO, id, file, cover),
      remove: (file) => fs.rm(file, { force: true }),
      persist: saveState,
      log
    },
    limits
  );
  const failures = await runYoutube(
    state,
    {
      feed: crosspost.youtubeFeed ?? [],
      target: await client(),
      make: async (item) => keepCover(item.id, await make(item, config, path.join(work, item.id))),
      passed,
      persist: saveState,
      notify,
      log
    },
    {
      handle: HANDLE,
      privacy: process.env.YOUTUBE_PRIVACY ?? "public",
      ...limits,
      maxPerRun: 1
    }
  );
  return failures + editFailures > 0 ? 1 : 0;
}

async function preview(values: { post?: string | undefined; video?: string | undefined; text?: string | undefined; out?: string | undefined }) {
  const config = await mediaConfig();
  const dir = path.resolve(values.out ?? inHome("preview"));
  let short;
  if (values.video && values.text) {
    short = await makeShort(config, await fs.readFile(values.text, "utf8"), [values.video], dir);
  } else {
    const item = ((await loadCrosspost()).youtubeFeed ?? []).find((entry) => values.post && entry.permalink.includes(values.post) && entry.videos.length > 0);
    if (!item) throw new Error("No listed post with video matches. Use --video and --text for other videos.");
    short = await make(item, config, dir);
  }
  console.log(JSON.stringify(short, null, 2));
}

async function install(): Promise<void> {
  if (!(await readJson(inHome("token.json")))) throw new Error("Run the connect command first.");
  await installJob({ label: LABEL, script: "youtube-cli.ts", everySeconds: 600, log: "run.log" });
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      client: { type: "string" },
      post: { type: "string" },
      video: { type: "string" },
      text: { type: "string" },
      out: { type: "string" }
    }
  });
  switch (positionals[0]) {
    case "connect":
      if (!values.client) throw new Error("Pass the downloaded file: connect --client <file.json>");
      await connect(values.client);
      return 0;
    case "preview":
      await preview(values);
      return 0;
    case "run":
      return run();
    case "resume": {
      const state = await readJson<YoutubeState>(inHome("state.json"));
      if (state) await saveState({ ...state, paused: undefined });
      console.log("Uploads go on with the next run.");
      return 0;
    }
    case "status": {
      const state = await readJson<YoutubeState>(inHome("state.json"));
      console.log(state ? JSON.stringify(state, null, 2) : "Not connected yet.");
      return 0;
    }
    case "install":
      await install();
      return 0;
    case "uninstall":
      await removeJob(LABEL);
      return 0;
    default:
      console.log(USAGE);
      return positionals[0] ? 1 : 0;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    // A run in the background has nobody watching its log.
    if (process.argv[2] === "run") await notify(`업로드가 멈췄어요: ${message.slice(0, 120)}`);
    process.exitCode = 1;
  }
);
