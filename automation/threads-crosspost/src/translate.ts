// The English versions of Korean posts are written on the owner's Mac, by the Claude app signed in there.
// The crosspost run on GitHub lists the posts that need one (state.translationRequests), the Mac leaves each
// finished version on a release shelf, and the next run posts it.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ClaudeUnavailable, type AskClaude } from "./claude-cli.js";
import type { CrosspostEnv } from "./env.js";
import { localizePost, type LocalizeInput, type LocalizeResult } from "./localize.js";
import { assetLinks, ReleaseShelf } from "./release-shelf.js";
import type { TranslationRequest } from "./state.js";

export type Translation = {
  /** The Korean text it was written from: a post edited since needs a new one. */
  source: string;
  result: LocalizeResult;
  /** English versions of the post's pictures, by the picture's position. */
  images: Record<string, string>;
};

/** Where the crosspost run finds what the Mac wrote. */
export type TranslationDesk = {
  /** Undefined while the Mac has not written it. */
  find(request: TranslationRequest): Promise<Translation | undefined>;
  drop(id: string): Promise<void>;
};

const shelf = (repo: string) =>
  new ReleaseShelf(repo, "surfers-english", "English versions (temporary)", "English versions of Korean posts on their way to Threads. Each is deleted once it is posted.");

export function translationDesk(repo: string): TranslationDesk {
  let listed: Promise<Map<string, string>> | undefined;
  const links = () => (listed ??= shelf(repo).list().then(assetLinks));
  return {
    async find({ id }) {
      const files = await links();
      const link = files.get(`${id}.json`);
      if (!link) return undefined;
      const response = await fetch(link);
      if (!response.ok) throw new Error(`The English version answered ${response.status}.`);
      const translation = (await response.json()) as Translation;
      const images = Object.entries(translation.images).flatMap(([position, name]) => {
        const image = files.get(name);
        return image ? [[position, image]] : [];
      });
      return { ...translation, images: Object.fromEntries(images) };
    },
    async drop(id) {
      const files = await links();
      const names = [...files.keys()].filter((name) => name === `${id}.json` || name.startsWith(`${id}-`));
      await shelf(repo).remove(names);
      for (const name of names) files.delete(name);
    }
  };
}

export function makeLocalizer(env: CrosspostEnv, styleGuide: string, ask: AskClaude): (input: LocalizeInput) => Promise<LocalizeResult> {
  return (input) =>
    localizePost(input, ask, { styleGuide, effort: env.effort, targetLength: env.targetLength, maxRevisions: env.maxRevisions });
}

export type WriterDeps = {
  localize(input: LocalizeInput): Promise<LocalizeResult>;
  /** Saves an English version of the picture in the folder and returns the file, or undefined to keep the original. */
  translateImage(url: string, englishPost: string, dir: string): Promise<string | undefined>;
  put(files: Array<{ file: string; name: string }>): Promise<void>;
};

/** Writes and hands over the English version of one post. Throws ClaudeUnavailable when it has to wait. */
export async function writeTranslation(request: TranslationRequest, deps: WriterDeps): Promise<LocalizeResult> {
  const { id, input } = request;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "english-"));
  try {
    let result: LocalizeResult = { decision: "post", text: "", length: 0, revisions: 0 };
    if (input.text) {
      result = await deps.localize(input).catch((error: unknown): LocalizeResult => {
        if (error instanceof ClaudeUnavailable) throw error;
        return { decision: "failed", reason: error instanceof Error ? error.message : String(error) };
      });
    }
    const files: Array<{ file: string; name: string }> = [];
    const images: Record<string, string> = {};
    if (result.decision === "post") {
      for (const [position, url] of request.images.entries()) {
        const file = url ? await deps.translateImage(url, result.text, dir) : undefined;
        if (!file) continue;
        images[position] = `${id}-${position}${path.extname(file)}`;
        files.push({ file, name: images[position] });
      }
    }
    const file = path.join(dir, "translation.json");
    await fs.writeFile(file, JSON.stringify({ source: input.text, result, images } satisfies Translation));
    // The text last: once it is there, the pictures are too.
    await deps.put([...files, { file, name: `${id}.json` }]);
    return result;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export const putOnShelf = (repo: string): WriterDeps["put"] => (files) => shelf(repo).put(files);
