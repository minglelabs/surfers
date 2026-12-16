import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { fillQueue, releaseFromQueue, runCrosspost, type CrosspostOptions, type RunReport } from "./crosspost.js";
import { loadEnv, requireValue, type CrosspostEnv } from "./env.js";
import { createClaudeCall, localizePost, type LocalizeInput, type MediaKind } from "./localize.js";
import { claudeKoreanTextFinder, createImageTranslator, overlayRedraw } from "./image-text.js";
import { claudeScreenRecreator, renderScreen } from "./screen-recreate.js";
import { githubReleaseHost } from "./media-host.js";
import { loadState, newState, pruneState, saveState } from "./state.js";
import { threadsLength } from "./text.js";
import { exchangeForLongLivedToken, refreshLongLivedToken, ThreadsClient } from "./threads-api.js";
import { parseStateKey, resolveToken } from "./tokens.js";

const USAGE = `Usage: tsx src/cli.ts <command>

  run                      Cross-post new Korean posts to the English account (dry run unless CROSSPOST_DRY_RUN=false)
  preview --text "..."     Show the English version of a Korean text (no Threads tokens needed)
  preview --file post.txt  Same, reading the text from a file
  preview --recent 5       Show English versions of the 5 latest Korean posts (needs THREADS_KO_TOKEN; posts nothing)
  token-check              Show which accounts THREADS_KO_TOKEN / THREADS_EN_TOKEN belong to
  token-exchange --token <short-lived token>
                           Exchange a 1-hour token for a 60-day token (needs THREADS_APP_SECRET)`;

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const env = loadEnv();
  switch (command) {
    case "run":
      return run(env);
    case "preview":
      return preview(env, rest);
    case "token-check":
      return tokenCheck(env);
    case "token-exchange":
      return tokenExchange(env, rest);
    default:
      console.log(USAGE);
      return command ? 1 : 0;
  }
}

function makeLocalizer(env: CrosspostEnv, styleGuide: string): (input: LocalizeInput) => ReturnType<typeof localizePost> {
  const call = createClaudeCall(new Anthropic(), { model: env.model, effort: env.effort });
  return (input) =>
    localizePost(input, call, {
      styleGuide,
      targetLength: env.targetLength,
      maxRevisions: env.maxRevisions
    });
}

async function run(env: CrosspostEnv): Promise<number> {
  const styleGuide = await fs.readFile(env.styleGuideFile, "utf8");
  const now = new Date();
  const loaded = await loadState(env.stateFile);
  const state = pruneState(loaded ?? newState(env.startAt ?? now), now);
  if (!loaded) {
    console.log(`No state yet. Only Korean posts published after ${state.startedAt} will be cross-posted.`);
  }

  const key = env.stateKey ? parseStateKey(env.stateKey) : undefined;
  if (!key) {
    console.log("CROSSPOST_STATE_KEY is not set, so tokens are not refreshed and expire after 60 days.");
  }
  const token = async (account: "ko" | "en", secretToken: string): Promise<string> => {
    const value = await resolveToken({
      account,
      secretToken,
      state,
      key,
      now,
      refresh: (current) => refreshLongLivedToken(current, env.threadsApiBase),
      log: console.log
    });
    if (process.env.GITHUB_ACTIONS && value !== secretToken) {
      console.log(`::add-mask::${value}`);
    }
    return value;
  };
  const source = new ThreadsClient(await token("ko", requireValue(env.koToken, "THREADS_KO_TOKEN")), env.threadsApiBase);
  // Resolve the English token even in a dry run, so it keeps being refreshed.
  const enToken = env.enToken ? await token("en", env.enToken) : undefined;
  const target = env.dryRun ? undefined : new ThreadsClient(requireValue(enToken, "THREADS_EN_TOKEN"), env.threadsApiBase);
  await saveState(env.stateFile, state);

  const englishReader = enToken ? new ThreadsClient(enToken, env.threadsApiBase) : undefined;
  if (env.fillQueue !== undefined || env.fillQueueEnglish !== undefined) {
    const lines = ["## Threads cross-post queue", ""];
    if (env.fillQueue !== undefined) {
      const filled = await fillQueue(state, source, env.fillQueue, "ko");
      lines.push(`Korean account: scanned ${filled.scanned} posts, queued ${filled.added} with at least ${env.fillQueue} likes.`);
    }
    if (env.fillQueueEnglish !== undefined) {
      const filled = await fillQueue(state, requireValue(englishReader, "THREADS_EN_TOKEN"), env.fillQueueEnglish, "en");
      lines.push(`English account: scanned ${filled.scanned} posts, queued ${filled.added} past posts with at least ${env.fillQueueEnglish} likes to post again.`);
    }
    await saveState(env.stateFile, state);
    lines.push(
      `${state.queue?.length ?? 0} now waiting. One goes out every ${env.queue.intervalHours}h between ${env.queue.startHour}:00 and ${env.queue.endHour}:00 (${env.queue.timeZone}), Korean and English taking turns, most liked first.`
    );
    const summary = lines.join("\n");
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    return 0;
  }

  const mediaHost = githubReleaseHost(process.env.GITHUB_REPOSITORY);
  // Korean text in images: screens are rebuilt as English screenshots, the rest painted over (no AI redraw).
  const anthropic = new Anthropic();
  const rebuildScreen = claudeScreenRecreator(anthropic, env.model);
  const translateImage =
    mediaHost
      ? createImageTranslator({
          findKoreanText: claudeKoreanTextFinder(anthropic, env.model),
          recreateScreen: async (image, englishPost) => {
            const screen = await rebuildScreen(image, englishPost);
            return screen ? renderScreen(screen) : undefined;
          },
          redraw: overlayRedraw,
          upload: (image) => mediaHost.upload(image.bytes, image.mediaType),
          log: console.log
        })
      : undefined;
  const deps = {
    source,
    target,
    rehostMedia: mediaHost?.rehost,
    translateImage,
    englishSource: englishReader,
    localize: makeLocalizer(env, styleGuide),
    now: () => now,
    persist: (next: typeof state) => saveState(env.stateFile, next)
  };
  const options: CrosspostOptions = {
    dryRun: env.dryRun,
    minAgeMinutes: env.minAgeMinutes,
    maxAgeHours: env.maxAgeHours,
    maxPerRun: env.maxPerRun,
    maxAttempts: env.maxAttempts,
    topicTag: env.topicTag,
    onlyPost: env.onlyPost,
    minLikes: env.minLikes,
    postHours: env.holdNewPosts ? env.queue : undefined
  };
  const report = await runCrosspost(state, deps, options);
  // Queued older posts go out only on regular live runs, so a preview never uses them up.
  if (!env.dryRun && !env.onlyPost && env.minLikes === undefined) {
    for (const item of await releaseFromQueue(state, deps, options, env.queue)) {
      report.processed.push({ ...item, reason: item.reason ? `from the queue: ${item.reason}` : "from the queue" });
      if (item.outcome === "failed" || item.outcome === "gave_up") report.newFailures++;
    }
  }
  await saveState(env.stateFile, state);
  await mediaHost?.cleanup();
  if (state.queue?.length) {
    report.queued = state.queue.length;
  }

  const summary = formatReport(report, env.dryRun);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
  return report.newFailures > 0 ? 1 : 0;
}

function formatReport(report: RunReport, dryRun: boolean): string {
  const lines = [`## Threads cross-post${dryRun ? " (dry run: nothing was posted)" : ""}`, ""];
  if (report.processed.length === 0) {
    lines.push(report.held ? "No posts went out: outside the posting hours." : "No new Korean posts to cross-post.");
  }
  for (const item of report.processed) {
    lines.push(`### ${item.outcome}: ${item.sourcePermalink ?? item.sourceId}`);
    if (item.targetPermalink) lines.push(`English post: ${item.targetPermalink}`);
    if (item.englishLength !== undefined) lines.push(`Length: ${item.englishLength}/500`);
    if (item.imagesTranslated) lines.push(`Images with Korean text replaced in English: ${item.imagesTranslated}`);
    if (item.reason) lines.push(`Reason: ${item.reason}`);
    if (item.englishText) lines.push("", "```text", item.englishText, "```");
    lines.push("");
  }
  if (report.waiting > 0) {
    lines.push(`${report.waiting} newer post(s) are waiting for the minimum age before cross-posting.`);
  }
  if (report.held) {
    lines.push(`${report.held} new post(s) are held until the posting hours open.`);
  }
  if (report.queued) {
    lines.push(`${report.queued} older post(s) are queued to go out on schedule.`);
  }
  return lines.join("\n");
}

async function preview(env: CrosspostEnv, args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      text: { type: "string" },
      file: { type: "string" },
      recent: { type: "string" },
      media: { type: "string", default: "text" }
    }
  });
  const styleGuide = await fs.readFile(env.styleGuideFile, "utf8");
  const localize = makeLocalizer(env, styleGuide);

  const inputs: Array<{ label: string; input: LocalizeInput }> = [];
  if (values.text || values.file) {
    const text = values.text ?? (await fs.readFile(path.resolve(values.file!), "utf8"));
    inputs.push({ label: "input", input: { text, media: values.media as MediaKind } });
  } else if (values.recent) {
    const source = new ThreadsClient(requireValue(env.koToken, "THREADS_KO_TOKEN"), env.threadsApiBase);
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const posts = (await source.listOwnPosts({ since, maxPages: 1 }))
      .filter((post) => post.text?.trim() && post.media_type !== "REPOST_FACADE")
      .slice(0, Number(values.recent));
    for (const post of posts) {
      const media: MediaKind =
        post.media_type === "IMAGE" ? "image" : post.media_type === "VIDEO" ? "video" : post.media_type === "CAROUSEL_ALBUM" ? "carousel" : "text";
      inputs.push({ label: post.permalink ?? post.id, input: { text: post.text!, media, linkAttachment: post.link_attachment_url } });
    }
  } else {
    console.log(USAGE);
    return 1;
  }

  for (const { label, input } of inputs) {
    console.log(`\n=== ${label} (Korean: ${threadsLength(input.text)} chars) ===`);
    const result = await localize(input);
    if (result.decision === "post") {
      console.log(`[post] ${result.length}/500 chars, ${result.revisions} revision(s)\n\n${result.text}`);
    } else if (result.decision === "skip") {
      console.log(`[skip] ${result.reason}`);
    } else {
      console.log(`[failed] ${result.reason}${result.lastDraft ? `\n\n(${result.length} chars)\n${result.lastDraft}` : ""}`);
    }
  }
  return 0;
}

async function tokenCheck(env: CrosspostEnv): Promise<number> {
  let ok = true;
  for (const [name, token] of [
    ["THREADS_KO_TOKEN", env.koToken],
    ["THREADS_EN_TOKEN", env.enToken]
  ] as const) {
    if (!token) {
      console.log(`${name}: not set`);
      ok = false;
      continue;
    }
    try {
      const client = new ThreadsClient(token, env.threadsApiBase);
      const me = await client.me();
      let publishing = "";
      if (name === "THREADS_EN_TOKEN") {
        const limit = await client.publishingLimit();
        publishing = `, can publish (${limit.quota_usage ?? 0}/${limit.config?.quota_total ?? 250} posts used in 24h)`;
      }
      console.log(`${name}: @${me.username ?? me.id}${publishing}`);
    } catch (error) {
      ok = false;
      console.log(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return ok ? 0 : 1;
}

async function tokenExchange(env: CrosspostEnv, args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { token: { type: "string" } } });
  const shortLived = requireValue(values.token, "--token");
  const result = await exchangeForLongLivedToken(
    shortLived,
    requireValue(env.appSecret, "THREADS_APP_SECRET"),
    env.threadsApiBase
  );
  const days = result.expires_in ? Math.round(result.expires_in / 86400) : 60;
  console.log(`60-day token (valid about ${days} days). Store it as a GitHub secret, not in the repo:\n${result.access_token}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
);
