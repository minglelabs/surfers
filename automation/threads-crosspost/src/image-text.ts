// Translates Korean text inside images. A picture of a screen is rebuilt as a clean English
// screenshot (screen-recreate.ts). Anything else gets the overlay: Claude finds each piece of
// text, where it sits and the English for it, and the English is painted over the original
// pixels here. Neither is an AI-generated image. The copy goes up as a release asset.
// Any failure keeps the original image, so a post is never held up by this step.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import sharp, { type OverlayOptions } from "sharp";
import { z } from "zod";

export type LoadedImage = { bytes: Buffer; mediaType: string };

/** Where a piece of text sits, in thousandths of the image's width and height. */
export type TextBox = { x0: number; y0: number; x1: number; y1: number };

export type TextReplacement = {
  korean: string;
  english: string;
  box: TextBox;
  /** The lettering's color, as #rrggbb. */
  textColor: string;
  bold: boolean;
  /** How the text lines up in its space: chat bubbles from the user are often right-aligned. */
  align?: "left" | "center" | "right";
  /** The free area the text may grow into, inside its bubble or panel; the image when absent. */
  space?: TextBox;
  /** Height of the letters themselves, in thousandths of the image height (less than the box when the text is tilted). */
  letterHeight?: number;
};

export type ImageTextDeps = {
  /** Korean text a reader needs, with English replacements; empty when there is none. */
  findKoreanText(image: LoadedImage, englishPost: string): Promise<TextReplacement[]>;
  /** The same image with the text replaced. */
  redraw(image: LoadedImage, replacements: TextReplacement[]): Promise<LoadedImage>;
  /** A clean English screenshot rebuilt from a picture of a screen; undefined when it is not one. */
  recreateScreen?(image: LoadedImage, englishPost: string): Promise<LoadedImage | undefined>;
  /** A public URL Threads can fetch. */
  upload(image: LoadedImage): Promise<string>;
  log?: (message: string) => void;
};

/** Claude's vision input accepts these types, up to about 5 MB. */
const READABLE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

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
      // A screen is rebuilt as a fresh screenshot; anything else, or a failed rebuild, gets the overlay.
      const screen = deps.recreateScreen
        ? await deps.recreateScreen(image, englishPost).catch((error: unknown) => {
            log(`Screen rebuild failed, painting over instead: ${error instanceof Error ? error.message : error}`);
            return undefined;
          })
        : undefined;
      const redrawn = screen ?? (await deps.redraw(image, replacements));
      const copy = await deps.upload(redrawn);
      log(
        screen
          ? `Rebuilt a screen image as an English screenshot.`
          : `Translated ${replacements.length} piece(s) of Korean text in an image.`
      );
      return copy;
    } catch (error) {
      log(`Kept the original image: ${error instanceof Error ? error.message : error}`);
      return undefined;
    }
  };
}

const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

const KoreanTextSchema = z.object({
  replacements: z.array(
    z.object({
      korean: z.string(),
      english: z.string(),
      box: z.object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() }),
      textColor: HexColor,
      bold: z.boolean(),
      align: z.enum(["left", "center", "right"]),
      space: z.object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() }),
      letterHeight: z.number()
    })
  )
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
                "List the Korean text in the image that a reader needs to get the image: captions, headlines, labels, speech or chat bubbles, chart text, and interface text that is part of the joke or the point.",
                "Leave out small incidental text: watermarks, usernames, logos, brand names, signs in the background.",
                "For each piece give:",
                "- korean: the exact Korean text.",
                "- english: a natural English replacement in the post's tone, short enough to fit the same space.",
                "- box: the tight rectangle around just that text's letters, as x0, y0, x1, y1 in thousandths of the image width and height (0 to 1000, origin top left). One box per line of text.",
                "- textColor: the color of the letters, as #rrggbb.",
                "- bold: whether the letters are bold.",
                "- align: whether the text lines up on the left, center or right of its space (a right-side chat bubble is right).",
                "- space: the rectangle the text could grow into without crossing into anything else: the inside of its bubble, panel or button, or the empty area around a caption. Same units as box, and it contains box.",
                "- letterHeight: the height of the letters themselves in thousandths of the image height; smaller than the box when the text is tilted or curved.",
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

type Rect = { left: number; top: number; width: number; height: number };

/** The box in pixels, as given (corners in any order), kept inside the image. */
export function boxToPixels(box: TextBox, width: number, height: number): Rect {
  const clamp = (value: number, max: number) => Math.min(Math.max(Math.round(value), 0), max);
  const left = clamp((Math.min(box.x0, box.x1) / 1000) * width, width - 1);
  const top = clamp((Math.min(box.y0, box.y1) / 1000) * height, height - 1);
  const right = clamp((Math.max(box.x0, box.x1) / 1000) * width, width);
  const bottom = clamp((Math.max(box.y0, box.y1) / 1000) * height, height);
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/** Average glyph width of the fallback sans fonts, as a share of the font size. */
const CHAR_WIDTH = { regular: 0.55, bold: 0.6 };
/** Korean letters fill about this share of the font size, so the English matches their height. */
const HEIGHT_TO_FONT = 0.85;

export type TextLayout = { lines: string[]; fontSize: number; width: number; height: number };

/**
 * Sizes the English to the Korean letters' height, on one line when it fits in the room the
 * image leaves beside the text, else shrunk or split in two, whichever stays bigger.
 */
export function layoutText(text: string, textHeight: number, room: number, bold: boolean, maxHeight = Infinity): TextLayout {
  const perChar = bold ? CHAR_WIDTH.bold : CHAR_WIDTH.regular;
  const widthOf = (lines: string[], size: number) => Math.max(...lines.map((line) => line.length), 1) * perChar * size;
  const natural = Math.max(8, textHeight * HEIGHT_TO_FONT);
  const make = (lines: string[], size: number): TextLayout => {
    const fontSize = Math.max(8, Math.floor(Math.min(size, (room / widthOf(lines, 1)) * 0.98)));
    return { lines, fontSize, width: Math.ceil(widthOf(lines, fontSize)), height: Math.ceil(fontSize * 1.2 * lines.length) };
  };
  const single = make([text], natural);
  if (single.fontSize >= natural * 0.8) return single;
  const words = text.split(/\s+/);
  if (words.length < 2) return single;
  let split = [text];
  let bestGap = Infinity;
  for (let i = 1; i < words.length; i++) {
    const pair = [words.slice(0, i).join(" "), words.slice(i).join(" ")];
    const gap = Math.abs(pair[0]!.length - pair[1]!.length);
    if (gap < bestGap) [split, bestGap] = [pair, gap];
  }
  // Two lines at a smaller size, so the block stays near the original's height, if they fit.
  const twoLine = make(split, Math.min(natural * 0.75, maxHeight / 2.4));
  return twoLine.fontSize > single.fontSize && twoLine.height <= maxHeight ? twoLine : single;
}

/**
 * Fills the rect from the pixels just outside it, blending each row between its left and right
 * neighbors and each column between its top and bottom ones, so gradients and shading carry on
 * through the patch instead of showing a flat box.
 */
function fillFromSurroundings(pixels: Buffer, imageWidth: number, imageHeight: number, channels: number, rect: Rect): Buffer {
  const patch = Buffer.alloc(rect.width * rect.height * 3);
  const at = (x: number, y: number, c: number) => {
    const cx = Math.min(Math.max(x, 0), imageWidth - 1);
    const cy = Math.min(Math.max(y, 0), imageHeight - 1);
    return pixels[(cy * imageWidth + cx) * channels + c]!;
  };
  // Average a few pixels beyond each edge so JPEG noise and stray strokes even out.
  const edge = (x: number, y: number, dx: number, dy: number, c: number) => {
    let sum = 0;
    for (let k = 1; k <= 3; k++) sum += at(x + dx * k, y + dy * k, c);
    return sum / 3;
  };
  const right = rect.left + rect.width - 1;
  const bottom = rect.top + rect.height - 1;
  for (let y = 0; y < rect.height; y++) {
    const ty = rect.height > 1 ? y / (rect.height - 1) : 0.5;
    for (let x = 0; x < rect.width; x++) {
      const tx = rect.width > 1 ? x / (rect.width - 1) : 0.5;
      for (let c = 0; c < 3; c++) {
        const across = edge(rect.left, rect.top + y, -1, 0, c) * (1 - tx) + edge(right, rect.top + y, 1, 0, c) * tx;
        const down = edge(rect.left + x, rect.top, 0, -1, c) * (1 - ty) + edge(rect.left + x, bottom, 0, 1, c) * ty;
        // Rows matter more in wide boxes, columns in tall ones.
        const wRow = rect.height / (rect.width + rect.height);
        patch[(y * rect.width + x) * 3 + c] = Math.round(across * (1 - wRow) + down * wRow);
      }
    }
  }
  return patch;
}

const escapeXml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Paints each English replacement over its Korean original, keeping every other pixel. */
export async function overlayRedraw(image: LoadedImage, replacements: TextReplacement[]): Promise<LoadedImage> {
  // Decoded without the source's metadata: the copy carries only the new pixels.
  const base = sharp(image.bytes).rotate();
  const { data, info } = await base.clone().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const margin = Math.round(width * 0.02);
  const patches: OverlayOptions[] = [];
  const texts: string[] = [];
  for (const item of replacements) {
    const box = boxToPixels(item.box, width, height);
    const align = item.align ?? "left";
    const space = item.space ? boxToPixels(item.space, width, height) : { left: margin, top: 0, width: width - 2 * margin, height };
    const spaceRight = Math.max(space.left + space.width, box.left + box.width);
    const spaceLeft = Math.min(space.left, box.left);
    const centre = box.left + box.width / 2;
    const room =
      align === "left"
        ? spaceRight - box.left
        : align === "right"
          ? box.left + box.width - spaceLeft
          : 2 * Math.min(centre - spaceLeft, spaceRight - centre);
    const letters = item.letterHeight ? Math.min(box.height, (item.letterHeight / 1000) * height) : box.height;
    const spaceTop = Math.min(space.top, box.top);
    const spaceBottom = Math.max(space.top + space.height, box.top + box.height);
    const layout = layoutText(item.english, letters, Math.max(room, box.width), item.bold, spaceBottom - spaceTop);
    const textLeft =
      align === "left" ? box.left : align === "right" ? box.left + box.width - layout.width : box.left + (box.width - layout.width) / 2;
    const textTop = Math.min(Math.max(box.top + (box.height - layout.height) / 2, spaceTop), spaceBottom - layout.height);
    // Cover the Korean and the room the English takes, with a little air around both.
    const padX = Math.max(3, box.height * 0.15);
    const padY = Math.max(2, box.height * 0.18);
    // The patch stays inside the free space, so bubble and panel edges are never painted over.
    const clampX = (value: number) => Math.min(Math.max(Math.round(value), spaceLeft), spaceRight);
    const clampY = (value: number) => Math.min(Math.max(Math.round(value), spaceTop), spaceBottom);
    const x0 = clampX(Math.min(box.left, textLeft) - padX);
    const y0 = clampY(Math.min(box.top, textTop) - padY);
    const x1 = clampX(Math.max(box.left + box.width, textLeft + layout.width) + padX);
    const y1 = clampY(Math.max(box.top + box.height, textTop + layout.height) + padY);
    const patchRect = { left: x0, top: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
    patches.push({
      input: fillFromSurroundings(data, width, height, channels, patchRect),
      raw: { width: patchRect.width, height: patchRect.height, channels: 3 },
      left: patchRect.left,
      top: patchRect.top
    });
    const anchor = align === "left" ? "start" : align === "right" ? "end" : "middle";
    const anchorX = align === "left" ? textLeft : align === "right" ? textLeft + layout.width : textLeft + layout.width / 2;
    const lineHeight = layout.fontSize * 1.2;
    const lines = layout.lines
      .map(
        (line, i) =>
          `<text x="${anchorX.toFixed(1)}" y="${(textTop + i * lineHeight + layout.fontSize * 0.95).toFixed(1)}" text-anchor="${anchor}">${escapeXml(line)}</text>`
      )
      .join("");
    texts.push(
      `<g fill="${item.textColor}" font-family="DejaVu Sans, Helvetica Neue, Helvetica, Arial, sans-serif" font-size="${layout.fontSize}" font-weight="${item.bold ? 700 : 400}">${lines}</g>`
    );
  }
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${texts.join("")}</svg>`);
  const bytes = await base
    .composite([...patches, { input: svg, top: 0, left: 0 }])
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer();
  return { bytes, mediaType: "image/jpeg" };
}
