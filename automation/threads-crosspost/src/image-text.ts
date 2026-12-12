// Translates Korean text inside images: Claude finds the text and writes the English, the
// ChatGPT pool on the home Windows PC redraws the image, and the copy goes up as a release asset.
// Any failure keeps the original image, so a post is never held up by this step.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

export type LoadedImage = { bytes: Buffer; mediaType: string };

export type ImageTextDeps = {
  /** Korean text a reader needs, with English replacements; empty when there is none. */
  findKoreanText(image: LoadedImage, englishPost: string): Promise<Array<{ korean: string; english: string }>>;
  /** The same image with the text replaced. */
  redraw(image: LoadedImage, prompt: string): Promise<LoadedImage>;
  /** A public URL Threads can fetch. */
  upload(image: LoadedImage): Promise<string>;
  log?: (message: string) => void;
};

/** Claude's vision input accepts these types, up to about 5 MB. */
const READABLE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function redrawPrompt(replacements: Array<{ korean: string; english: string }>): string {
  return [
    "Edit this image: replace the Korean text with English, exactly as listed below.",
    "Keep everything else identical: layout, photos, faces, colors, backgrounds, icons, and the look of the lettering (font style, size, weight, color, position).",
    "Change only the listed text. Do not add, remove or restyle anything else, and keep the original aspect ratio.",
    "",
    ...replacements.map((item) => `"${item.korean}" -> "${item.english}"`)
  ].join("\n");
}

/** Returns a URL for an English version of the image, or undefined to keep the original. */
export function createImageTranslator(deps: ImageTextDeps) {
  const log = deps.log ?? (() => {});
  return async (url: string, englishPost: string): Promise<string | undefined> => {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!READABLE_TYPES.has(mediaType) || bytes.length > MAX_IMAGE_BYTES) return undefined;
      const image = { bytes, mediaType };
      const replacements = await deps.findKoreanText(image, englishPost);
      if (replacements.length === 0) return undefined;
      const redrawn = await deps.redraw(image, redrawPrompt(replacements));
      const copy = await deps.upload(redrawn);
      log(`Translated ${replacements.length} piece(s) of Korean text in an image.`);
      return copy;
    } catch (error) {
      log(`Kept the original image: ${error instanceof Error ? error.message : error}`);
      return undefined;
    }
  };
}

const KoreanTextSchema = z.object({
  replacements: z.array(z.object({ korean: z.string(), english: z.string() }))
});

export function claudeKoreanTextFinder(client: Anthropic, model: string): ImageTextDeps["findKoreanText"] {
  return async (image, englishPost) => {
    const response = await client.beta.messages.parse({
      model,
      max_tokens: 4000,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: image.mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
                data: image.bytes.toString("base64")
              }
            },
            {
              type: "text",
              text: [
                "This image goes with a Threads post for English readers:",
                "<post>",
                englishPost,
                "</post>",
                "",
                "List the Korean text in the image that a reader needs to get the image: captions, headlines, labels, speech or chat bubbles, chart text.",
                "Leave out small incidental text: watermarks, usernames, app interface, logos, brand names, signs in the background.",
                "For each piece give the exact Korean and a natural English replacement short enough to fit the same space, in the post's tone.",
                "If there is no such text, return an empty list."
              ].join("\n")
            }
          ]
        }
      ],
      output_config: { effort: "low", format: betaZodOutputFormat(KoreanTextSchema) }
    });
    return response.parsed_output?.replacements.filter((item) => item.korean.trim() && item.english.trim()) ?? [];
  };
}

/** The pool's OpenAI-shaped image endpoint, as an async job (its tunnel cuts long requests). */
export function chatgptPoolRedraw(options: { baseUrl: string; key: string; timeoutMs?: number }): ImageTextDeps["redraw"] {
  const headers = { "content-type": "application/json", authorization: `Bearer ${options.key}` };
  return async (image, prompt) => {
    const reference = `data:${image.mediaType};base64,${image.bytes.toString("base64")}`;
    const start = await fetch(`${options.baseUrl}/v1/images/generations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt, reference, async: true })
    });
    const job = (await start.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!start.ok || !job.id) throw new Error(`ChatGPT pool refused the job (${start.status}): ${job.error?.message ?? ""}`);
    const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const poll = await fetch(`${options.baseUrl}/v1/jobs/${encodeURIComponent(job.id)}`, { headers })
        .then((res) => res.json() as Promise<{ status?: string; result?: { data?: Array<{ b64_json?: string }> }; error?: { message?: string } }>)
        .catch(() => undefined);
      if (poll?.status === "done") {
        const b64 = poll.result?.data?.[0]?.b64_json;
        if (!b64) throw new Error("ChatGPT pool returned no image.");
        return { bytes: Buffer.from(b64, "base64"), mediaType: "image/png" };
      }
      if (poll?.status === "error") throw new Error(`ChatGPT pool: ${poll.error?.message ?? "job failed"}`);
    }
    throw new Error("ChatGPT pool timed out.");
  };
}
