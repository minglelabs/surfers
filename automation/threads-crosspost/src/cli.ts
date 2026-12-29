import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { fillQueue, releaseFromQueue, runCrosspost, type CrosspostOptions, type RunReport } from "./crosspost.js";
import { loadEnv, requireValue, type CrosspostEnv } from "./env.js";
import { createClaudeCall, localizePost, type LocalizeInput, type MediaKind } from "./localize.js";
import { claudeKoreanTextFinder, createImageTranslator, overlayRedraw } from "./image-text.js";
import { claudeScreenRecreator, renderScreen } from "./screen-recreate.js";
import { githubReleaseHost, type MediaHost } from "./media-host.js";
import { InstagramClient, instagramApiBaseFor, isFacebookToken, refreshInstagramToken } from "./instagram-api.js";
import {
  fillInstagramQueue,
  mirrorNewPosts,
  queueInstagramFirst,
  releaseInstagramQueue,
  type InstagramDeps,
  type InstagramOptions,
  type InstagramProcessed
} from "./instagram.js";
import { download, fitForInstagram } from "./instagram-media.js";
import { LinkedInClient } from "./linkedin-api.js";
import { mirrorToLinkedIn, type LinkedInDeps, type LinkedInProcessed } from "./linkedin.js";
import { updateYoutubeFeed } from "./youtube-feed.js";
import sharp from "sharp";
import { dropSharedShort, sharedShorts, type SharedShort } from "./shorts-share.js";
import { loadState, newState, pruneState, saveState, type CrosspostState, type InstagramAccount, type TokenAccount } from "./state.js";
import { threadsLength } from "./text.js";
import { exchangeForLongLivedToken, refreshLongLivedToken, ThreadsClient } from "./threads-api.js";
import { parseStateKey, resolveToken } from "./tokens.js";

const USAGE = `Usage: tsx src/cli.ts <command>

  run                      Cross-post new Korean posts to the English account (dry run unless CROSSPOST_DRY_RUN=false)
  preview --text "..."     Show the English version of a Korean text (no Threads tokens needed)
  preview --file post.txt  Same, reading the text from a file
  preview --recent 5       Show English versions of the 5 latest Korean posts (needs THREADS_KO_TOKEN; posts nothing)
  token-check              Show which accounts THREADS_KO_TOKEN / THREADS_EN_TOKEN / INSTAGRAM_*_TOKEN / LINKEDIN_TOKEN belong to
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
  const token = async (account: TokenAccount, secretToken: string): Promise<string> => {
    const value = await resolveToken({
      account,
      secretToken,
      state,
      key,
      now,
      refresh: (current) =>
        account.startsWith("ig_")
          ? isFacebookToken(current)
            ? Promise.resolve({ access_token: current }) // A Page token from a long-lived user token never expires.
            : refreshInstagramToken(current, env.instagram.apiBase)
          : refreshLongLivedToken(current, env.threadsApiBase),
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
  const instagramTokens: Partial<Record<InstagramAccount, string>> = {};
  if (env.instagram.koToken) instagramTokens.ko = await token("ig_ko", env.instagram.koToken);
  if (env.instagram.enToken) instagramTokens.en = await token("ig_en", env.instagram.enToken);
  await saveState(env.stateFile, state);

  const englishReader = enToken ? new ThreadsClient(enToken, env.threadsApiBase) : undefined;
  const threadsFor = { ko: source, en: englishReader };
  if (env.fillQueue !== undefined || env.fillQueueEnglish !== undefined || env.instagram.fillQueue !== undefined || env.instagram.queueFirst) {
    const lines = ["## Threads cross-post queue", ""];
    if (env.fillQueue !== undefined) {
      const filled = await fillQueue(state, source, env.fillQueue, "ko");
      lines.push(`Korean account: scanned ${filled.scanned} posts, queued ${filled.added} with at least ${env.fillQueue} likes.`);
    }
    if (env.fillQueueEnglish !== undefined) {
      const filled = await fillQueue(state, requireValue(englishReader, "THREADS_EN_TOKEN"), env.fillQueueEnglish, "en");
      lines.push(`English account: scanned ${filled.scanned} posts, queued ${filled.added} past posts with at least ${env.fillQueueEnglish} likes to post again.`);
    }
    if (env.fillQueue !== undefined || env.fillQueueEnglish !== undefined) {
      lines.push(
        `${state.queue?.length ?? 0} now waiting. One goes out every ${env.queue.intervalHours}h between ${env.queue.startHour}:00 and ${env.queue.endHour}:00 (${env.queue.timeZone}), Korean and English taking turns, most liked first.`
      );
    }
    if (env.instagram.fillQueue !== undefined) {
      const minLikes = env.instagram.fillQueue;
      for (const account of ["ko", "en"] as const) {
        const name = account === "ko" ? "Korean" : "English";
        const reader = threadsFor[account];
        if (!instagramTokens[account] || !reader) {
          lines.push(`${name} Instagram: skipped (INSTAGRAM_${account.toUpperCase()}_TOKEN${reader ? "" : " or THREADS_EN_TOKEN"} is not set).`);
          continue;
        }
        const filled = await fillInstagramQueue(state, account, reader, minLikes, now);
        const q = env.instagram.queue;
        lines.push(
          `${name} Instagram: scanned ${filled.scanned} Threads posts, queued ${filled.added} with media and at least ${minLikes} likes; ${filled.total} waiting. One goes out every ${q.intervalHours}h between ${q.startHour}:00 and ${q.endHour}:00 (${q.timeZones[account]}), most liked first.`
        );
      }
    }
    if (env.instagram.queueFirst) {
      const { first, already, missing } = await queueInstagramFirst(state, "ko", source, env.instagram.queueFirst, now);
      lines.push(`Korean Instagram: ${first.length} put first, ${state.instagram?.ko?.queue?.length ?? 0} waiting.`, ...first.map((link, i) => `${i + 1}. ${link}`));
      if (already.length) lines.push(`Already on Instagram: ${already.join(", ")}`);
      if (missing.length) lines.push(`Not found, or without media: ${missing.join(", ")}`);
    }
    await saveState(env.stateFile, state);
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
  const regularRun = !env.onlyPost && env.minLikes === undefined;
  const instagram = await runInstagram(env, state, threadsFor, instagramTokens, mediaHost, now, regularRun);
  report.newFailures += instagram.failures;
  await saveState(env.stateFile, state);
  const linkedin = await runLinkedIn(env, state, source, now);
  report.newFailures += linkedin.failures;
  try {
    console.log(`YouTube feed: ${await updateYoutubeFeed(state, source, now)} recent posts with video.`);
  } catch (error) {
    // Only the list for the Mac: the next run fills it in.
    console.log(`YouTube feed not updated: ${error instanceof Error ? error.message : String(error)}`);
  }
  await saveState(env.stateFile, state);
  await mediaHost?.cleanup();
  if (state.queue?.length) {
    report.queued = state.queue.length;
  }

  const summary = `${formatReport(report, env.dryRun)}\n${instagram.summary}\n${linkedin.summary}`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
  return report.newFailures > 0 ? 1 : 0;
}

/** Mirrors Threads posts with media to Instagram, per account, when its token is set. */
async function runInstagram(
  env: CrosspostEnv,
  state: CrosspostState,
  threadsFor: Record<InstagramAccount, ThreadsClient | undefined>,
  tokens: Partial<Record<InstagramAccount, string>>,
  mediaHost: MediaHost | undefined,
  now: Date,
  regularRun: boolean
): Promise<{ summary: string; failures: number }> {
  const dryRun = env.instagram.dryRun;
  const lines = [`## Instagram${dryRun ? " (dry run: nothing was posted)" : ""}`, ""];
  let failures = 0;
  const options: InstagramOptions = {
    dryRun,
    minAgeMinutes: env.minAgeMinutes,
    maxAgeHours: env.maxAgeHours,
    maxPerRun: env.instagram.maxPerRun,
    maxAttempts: env.maxAttempts
  };
  const fitImage = mediaHost
    ? async (url: string) => {
        const fitted = await fitForInstagram((await download(url)).bytes);
        return fitted.changed ? mediaHost.upload(fitted.bytes, "image/jpeg") : undefined;
      }
    : undefined;
  const rehostMedia = mediaHost
    ? async (url: string, type: "IMAGE" | "VIDEO") => {
        if (type === "VIDEO") return mediaHost.rehost(url);
        return mediaHost.upload((await fitForInstagram((await download(url)).bytes)).bytes, "image/jpeg");
      }
    : undefined;

  // The Shorts are in Korean, so only the Korean account takes them. Listed once, when first needed.
  const repo = process.env.GITHUB_REPOSITORY;
  let shorts: Promise<Map<string, SharedShort>> | undefined;
  const edited =
    repo && process.env.GH_TOKEN
      ? {
          find: async (id: string) => (await (shorts ??= sharedShorts(repo))).get(id),
          done: async (id: string) => {
            const short = (await shorts)?.get(id);
            if (short) await dropSharedShort(repo, id, short);
          }
        }
      : undefined;

  for (const account of ["ko", "en"] as const) {
    const name = account === "ko" ? "Korean" : "English";
    const secret = `INSTAGRAM_${account.toUpperCase()}_TOKEN`;
    const token = tokens[account];
    const source = threadsFor[account];
    if (!token) {
      console.log(`${name} Instagram: ${secret} is not set, skipping.`);
      continue;
    }
    if (!source) {
      console.log(`${name} Instagram: THREADS_EN_TOKEN is not set, so there is nothing to mirror. Skipping.`);
      continue;
    }
    try {
      const client = new InstagramClient(token, instagramApiBaseFor(token, env.instagram.apiBase));
      const me = await client.me();
      const deps: InstagramDeps = {
        source,
        target: dryRun ? undefined : client,
        fitImage,
        rehostMedia,
        edited: account === "ko" ? edited : undefined,
        now: () => now,
        persist: (next) => saveState(env.stateFile, next)
      };
      const processed: InstagramProcessed[] = await mirrorNewPosts(state, account, deps, options);
      // Queued older posts go out only on regular live runs, so a preview never uses them up.
      if (!dryRun && regularRun) {
        const schedule = { ...env.instagram.queue, timeZone: env.instagram.queue.timeZones[account] };
        processed.push(...(await releaseInstagramQueue(state, account, deps, options, schedule)));
      }
      const waiting = state.instagram?.[account]?.queue?.length ?? 0;
      lines.push(`### ${name} (@${me.username ?? me.user_id})`);
      if (processed.length === 0) lines.push("No new Threads posts with media.");
      for (const item of processed) {
        if (item.outcome === "failed" || item.outcome === "gave_up") failures++;
        const kind = item.kind ? ` ${item.kind}` : "";
        lines.push(`- ${item.outcome}${kind}${item.fromQueue ? " (from the queue)" : ""}: ${item.sourcePermalink ?? item.sourceId}`);
        if (item.permalink) lines.push(`  Instagram: ${item.permalink}`);
        if (item.reason) lines.push(`  Reason: ${item.reason}`);
      }
      const editing = Object.keys(state.instagram?.[account]?.waitingForEdit ?? {}).length;
      if (editing) lines.push(`${editing} video post(s) waiting for the edited version from the Mac.`);
      if (waiting) lines.push(`${waiting} older post(s) queued for Instagram.`);
      lines.push("");
    } catch (error) {
      // A bad or expired Instagram token must not stop the Threads cross-post.
      const message = error instanceof Error ? error.message : String(error);
      console.log(`::warning::${name} Instagram step failed: ${message}`);
      lines.push(`### ${name}`, `Instagram step failed: ${message}`, "");
    }
  }
  if (lines.length === 2) lines.push("Skipped: no INSTAGRAM_KO_TOKEN / INSTAGRAM_EN_TOKEN secret.");
  return { summary: lines.join("\n"), failures };
}

/** LinkedIn takes JPEG, PNG and GIF; anything else becomes JPEG. */
async function toLinkedInImage(bytes: Buffer, type: string): Promise<Buffer> {
  if (type === "image/jpeg" || type === "image/png" || type === "image/gif") return bytes;
  return sharp(bytes).rotate().flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
}

/** Mirrors new Korean Threads posts to the LinkedIn company page. Never posts to the personal profile. */
async function runLinkedIn(
  env: CrosspostEnv,
  state: CrosspostState,
  source: ThreadsClient,
  now: Date
): Promise<{ summary: string; failures: number }> {
  const dryRun = env.linkedin.dryRun;
  const lines = [`## LinkedIn${dryRun ? " (dry run: nothing was posted)" : ""}`, ""];
  if (!env.linkedin.token) {
    lines.push("Skipped: no LINKEDIN_TOKEN secret.");
    return { summary: lines.join("\n"), failures: 0 };
  }
  const organizationId = env.linkedin.organizationId;
  if (!organizationId) {
    lines.push("Skipped: LINKEDIN_ORGANIZATION_ID is not set, and posts never go to the personal profile.");
    return { summary: lines.join("\n"), failures: 0 };
  }
  let failures = 0;
  try {
    const client = new LinkedInClient(
      env.linkedin.token,
      env.linkedin.apiBase,
      env.linkedin.version,
      undefined,
      undefined,
      organizationId
    );
    const deps: LinkedInDeps = {
      source,
      target: dryRun ? undefined : client,
      download,
      toLinkedInImage,
      now: () => now,
      persist: (next) => saveState(env.stateFile, next)
    };
    const processed: LinkedInProcessed[] = await mirrorToLinkedIn(state, deps, {
      dryRun,
      minAgeMinutes: env.linkedin.minAgeMinutes,
      maxAgeHours: env.maxAgeHours,
      maxPerRun: env.linkedin.maxPerRun,
      maxAttempts: env.maxAttempts
    });
    lines.push(`### Company page ${organizationId}`);
    if (processed.length === 0) lines.push("No new Threads posts.");
    for (const item of processed) {
      if (item.outcome === "failed" || item.outcome === "gave_up") failures++;
      lines.push(`- ${item.outcome}${item.kind ? ` ${item.kind}` : ""}: ${item.sourcePermalink ?? item.sourceId}`);
      if (item.permalink) lines.push(`  LinkedIn: ${item.permalink}`);
      if (item.reason) lines.push(`  Reason: ${item.reason}`);
    }
  } catch (error) {
    // An expired LinkedIn token (they last 60 days) must not stop the Threads cross-post.
    const message = error instanceof Error ? error.message : String(error);
    console.log(`::warning::LinkedIn step failed: ${message}`);
    lines.push(`LinkedIn step failed: ${message}`);
  }
  return { summary: lines.join("\n"), failures };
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
    ["INSTAGRAM_KO_TOKEN", env.instagram.koToken],
    ["INSTAGRAM_EN_TOKEN", env.instagram.enToken]
  ] as const) {
    if (!token) {
      console.log(`${name}: not set (Instagram for this account is skipped)`);
      continue;
    }
    try {
      const client = new InstagramClient(token, instagramApiBaseFor(token, env.instagram.apiBase));
      const me = await client.me();
      const limit = await client.publishingLimit().catch(() => undefined);
      const quota = limit ? `, can publish (${limit.quota_usage ?? 0}/${limit.config?.quota_total ?? "?"} posts used in 24h)` : "";
      console.log(`${name}: @${me.username ?? me.user_id}${quota}`);
    } catch (error) {
      ok = false;
      console.log(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (env.linkedin.token && env.linkedin.organizationId) {
    // A page token has no permission to read who it belongs to, so there is nothing to look up.
    console.log(`LINKEDIN_TOKEN: set, posts as company page ${env.linkedin.organizationId} (not verified)`);
  } else if (env.linkedin.token) {
    try {
      const me = await new LinkedInClient(env.linkedin.token, env.linkedin.apiBase, env.linkedin.version).me();
      console.log(`LINKEDIN_TOKEN: ${me.name ?? me.urn} (LINKEDIN_ORGANIZATION_ID is not set, so nothing is posted)`);
    } catch (error) {
      ok = false;
      console.log(`LINKEDIN_TOKEN: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    console.log("LINKEDIN_TOKEN: not set (LinkedIn is skipped)");
  }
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
