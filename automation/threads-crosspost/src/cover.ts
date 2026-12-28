// The picture a finished Short shows before it plays: the strongest frame of the original video with a
// few big words. Instagram cuts it to the middle 3:4, YouTube to about 2:3, so what matters stays inside.

import sharp from "sharp";

export const COVER_WIDTH = 1080;
export const COVER_HEIGHT = 1920;
/** Instagram's profile grid shows only this part of the height (the middle 3:4). */
export const GRID_TOP = 240;
export const GRID_BOTTOM = 1680;

/** Above this the picture fades out: both apps cut that part off. */
const PICTURE_TOP = 190;
/** The words end here, clear of the view counts both apps put in the bottom corner. */
const WORDS_BOTTOM = 1490;
const WORDS_WIDTH = 960;
const MAX_FONT = 205;
const MIN_FONT = 96;
const LINE = 1.16;
const FONT = "Pretendard, 'Apple SD Gothic Neo', sans-serif";

export type Box = { left: number; top: number; right: number; bottom: number };
export type Area = { left: number; top: number; width: number; height: number };

/** Rough width of a text in units of its font size. */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    if (char === " ") width += 0.24;
    else if (/[ᄀ-ᇿ⺀-鿿가-힯豈-﫿]/u.test(char)) width += 0.89;
    else if (/[A-Z0-9%&@]/.test(char)) width += 0.68;
    else if (/[.,:;!'"“”‘’·|]/.test(char)) width += 0.32;
    else width += 0.58;
  }
  return width;
}

/** One size for all rows, as large as the widest row allows. */
export function coverFontSize(rows: string[]): number {
  const widest = Math.max(...rows.map(textWidth), 1);
  const tallest = rows.length >= 3 ? 170 : MAX_FONT;
  return Math.max(MIN_FONT, Math.min(tallest, Math.floor(WORDS_WIDTH / widest)));
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

/**
 * The part of the frame to show, in the shape `width`:`height`: as much of it as fits, centred on the
 * subject. A small subject in a wide picture is brought closer, down to `closest` of the frame.
 */
export function cropAround(frame: { width: number; height: number }, shape: { width: number; height: number }, subject: Box | undefined, closest = 0.72): Area {
  const ratio = shape.width / shape.height;
  let width = Math.min(frame.width, frame.height * ratio);
  const box = subject ?? { left: frame.width * 0.25, right: frame.width * 0.75, top: frame.height * 0.25, bottom: frame.height * 0.75 };
  const wanted = Math.max((box.right - box.left) * 1.25, (box.bottom - box.top) * 1.25 * ratio);
  width = clamp(wanted, width * closest, width);
  const height = width / ratio;
  const left = clamp((box.left + box.right) / 2 - width / 2, 0, frame.width - width);
  const top = clamp((box.top + box.bottom) / 2 - height / 2, 0, frame.height - height);
  return { left: Math.round(left), top: Math.round(top), width: Math.floor(width), height: Math.floor(height) };
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/** Where the picture ends and the words begin: more words, less picture. */
export function pictureBottom(rows: string[]): number {
  const words = rows.length * coverFontSize(rows) * LINE;
  return Math.round(clamp(WORDS_BOTTOM - words + 70, 940, 1240));
}

export async function drawCover(frame: string, rows: string[], accent: number, subject: Box | undefined, out: string): Promise<void> {
  const size = coverFontSize(rows);
  const bottom = pictureBottom(rows);
  const height = bottom - PICTURE_TOP;
  const { width = 0, height: frameHeight = 0 } = await sharp(frame).metadata();
  const area = cropAround({ width, height: frameHeight }, { width: COVER_WIDTH, height }, subject);
  const cut = await sharp(frame).extract(area).toBuffer();
  // The same picture, far out of focus and dark, fills what is left above and below it.
  const haze = await sharp(cut).resize(54, 96, { fit: "fill" }).blur(9).modulate({ brightness: 0.3 }).toBuffer();
  const backdrop = await sharp(haze).resize(COVER_WIDTH, COVER_HEIGHT, { fit: "fill", kernel: "cubic" }).toBuffer();
  const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${COVER_WIDTH}" height="${height}"><defs><linearGradient id="m" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="${(70 / height).toFixed(3)}" stop-color="#fff"/><stop offset="${(1 - 330 / height).toFixed(3)}" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/>
</linearGradient></defs><rect width="100%" height="100%" fill="url(#m)"/></svg>`);
  const picture = await sharp(
    await sharp(cut).resize(COVER_WIDTH, height, { fit: "fill", kernel: "lanczos3" }).modulate({ saturation: 1.12 }).sharpen({ sigma: 0.8 }).ensureAlpha().toBuffer()
  )
    .composite([{ input: mask, blend: "dest-in" }])
    .png()
    .toBuffer();
  const first = WORDS_BOTTOM - (rows.length - 1) * size * LINE - size * 0.14;
  const words = rows
    .map((row, i) => `<text x="540" y="${Math.round(first + i * size * LINE)}" fill="${i === accent ? "#ffe14d" : "#ffffff"}">${xml(row)}</text>`)
    .join("");
  const text = `<svg xmlns="http://www.w3.org/2000/svg" width="${COVER_WIDTH}" height="${COVER_HEIGHT}">
<g font-family="${xml(FONT)}" font-weight="900" font-size="${size}" text-anchor="middle" letter-spacing="${(-size * 0.02).toFixed(1)}" stroke="#06070a" stroke-width="${Math.round(size * 0.14)}" stroke-linejoin="round" paint-order="stroke">${words}</g>
</svg>`;
  await sharp(backdrop)
    .composite([
      { input: picture, left: 0, top: PICTURE_TOP },
      { input: Buffer.from(text), left: 0, top: 0 }
    ])
    .jpeg({ quality: 90, chromaSubsampling: "4:4:4" })
    .toFile(out);
}
