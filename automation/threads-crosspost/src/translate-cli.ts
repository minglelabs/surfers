import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { claudeCli, ClaudeUnavailable } from "./claude-cli.js";
import { loadEnv } from "./env.js";
import { claudeKoreanTextFinder, createImageTranslator, overlayRedraw } from "./image-text.js";
import { inHome, installJob, notify, readJson, removeJob, writePrivate } from "./mac-job.js";
import { claudeScreenRecreator, renderScreen } from "./screen-recreate.js";
import type { CrosspostState } from "./state.js";
import { makeLocalizer, putOnShelf, writeTranslation, type WriterDeps } from "./translate.js";

const USAGE = `Usage: pnpm translate <command>

  run                  Write the English versions the crosspost run on GitHub is waiting for
  install | uninstall  Do that every 2 minutes in the background on this Mac
`;

const exec = promisify(execFile);
const LABEL = "com.minglelabs.surfers-translate";
const TITLE = "Surfers 영어 번역";
const REPO = process.env.CROSSPOST_REPO ?? "minglelabs/surfers";
const STATE_FILE = inHome("translate-state.json");
/** How long to wait when Claude does not say when it is back. */
const PAUSE_MINUTES = 10;
/** Answers kept so that no request is written twice before GitHub has taken it off the list. */
const KEEP_DONE = 200;

type WriterState = {
  /** When each request handled so far was made, by post id. */
  done: Record<string, string>;
  pausedUntil?: string | undefined;
  /** The reason the owner was last told about, until something works again. */
  toldAbout?: string | undefined;
};

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

async function loadRequests(): Promise<NonNullable<CrosspostState["translationRequests"]>> {
  const { stdout } = await exec(
    "gh",
    ["api", `repos/${REPO}/contents/state.json?ref=threads-crosspost-state`, "-H", "Accept: application/vnd.github.raw"],
    { encoding: "utf8", maxBuffer: 100 * 1024 * 1024 }
  );
  return (JSON.parse(stdout) as CrosspostState).translationRequests ?? [];
}

async function writer(): Promise<WriterDeps> {
  const env = loadEnv();
  const ask = claudeCli(env.models);
  const rebuildScreen = claudeScreenRecreator(ask);
  return {
    localize: makeLocalizer(env, await fs.readFile(env.styleGuideFile, "utf8"), ask),
    translateImage: (url, englishPost, dir) =>
      createImageTranslator({
        findKoreanText: claudeKoreanTextFinder(ask),
        recreateScreen: async (image, post) => {
          const screen = await rebuildScreen(image, post);
          return screen ? renderScreen(screen) : undefined;
        },
        redraw: overlayRedraw,
        upload: async (image) => {
          const file = path.join(dir, `${crypto.randomUUID()}${image.mediaType === "image/png" ? ".png" : ".jpg"}`);
          await fs.writeFile(file, image.bytes);
          return file;
        },
        log
      })(url, englishPost),
    put: putOnShelf(REPO)
  };
}

async function run(): Promise<number> {
  const state = (await readJson<WriterState>(STATE_FILE)) ?? { done: {} };
  if (state.pausedUntil && Date.now() < Date.parse(state.pausedUntil)) return 0;
  let requests;
  try {
    requests = await loadRequests();
  } catch (error) {
    // Offline or GitHub is down: the next run tries again.
    log(`Not now: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    return 0;
  }
  const open = requests.filter((request) => state.done[request.id] !== request.askedAt);
  if (open.length === 0) return 0;

  const save = () => writePrivate(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
  const deps = await writer();
  let written = 0;
  try {
    for (const request of open) {
      const result = await writeTranslation(request, deps);
      log(`${result.decision}: ${request.permalink ?? request.id}`);
      delete state.done[request.id];
      state.done = Object.fromEntries([...Object.entries(state.done), [request.id, request.askedAt]].slice(-KEEP_DONE));
      delete state.pausedUntil;
      delete state.toldAbout;
      await save();
      written++;
    }
  } catch (error) {
    if (!(error instanceof ClaudeUnavailable)) throw error;
    const until = error.until ?? new Date(Date.now() + PAUSE_MINUTES * 60_000);
    log(`Waiting until ${until.toISOString()}: ${error.message}`);
    if (state.toldAbout !== error.message) await notify(TITLE, `영어 번역이 기다리고 있어요: ${error.message.slice(0, 120)}`);
    state.pausedUntil = until.toISOString();
    state.toldAbout = error.message;
    await save();
  }
  // Post them now instead of at the next scheduled run.
  if (written > 0) await exec("gh", ["workflow", "run", "threads-crosspost.yml", "--repo", REPO, "--ref", process.env.CROSSPOST_REF ?? "main"]);
  return 0;
}

async function main(): Promise<number> {
  switch (process.argv[2]) {
    case "run":
      return run();
    case "install":
      await installJob({ label: LABEL, script: "translate-cli.ts", everySeconds: 120, log: "translate.log" });
      return 0;
    case "uninstall":
      await removeJob(LABEL);
      return 0;
    default:
      console.log(USAGE);
      return process.argv[2] ? 1 : 0;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    log(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
);
