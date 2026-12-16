// Instagram takes only JPEG images, with an aspect ratio between 4:5 (portrait) and 1.91:1
// (landscape). Taller or wider images (phone screenshots, for one) are padded to fit, not cropped.

import sharp from "sharp";

const MIN_RATIO = 4 / 5;
const MAX_RATIO = 1.91;
const MAX_WIDTH = 1440;
const MAX_BYTES = 8 * 1024 * 1024;

export async function download(url: string): Promise<{ bytes: Buffer; type: string }> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download the media (${response.status}).`);
  const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
  return { bytes: Buffer.from(await response.arrayBuffer()), type };
}

/** A JPEG Instagram accepts. `changed` is false when the original can be used as it is. */
export async function fitForInstagram(bytes: Buffer): Promise<{ bytes: Buffer; changed: boolean; width: number; height: number }> {
  const meta = await sharp(bytes).metadata();
  // EXIF orientations 5-8 swap width and height.
  const swap = (meta.orientation ?? 1) >= 5;
  const width = (swap ? meta.height : meta.width) ?? 0;
  const height = (swap ? meta.width : meta.height) ?? 0;
  if (!width || !height) throw new Error("Could not read the image size.");
  const ratio = width / height;
  const inRange = ratio >= MIN_RATIO - 0.005 && ratio <= MAX_RATIO + 0.005;
  if (meta.format === "jpeg" && inRange && width <= MAX_WIDTH && bytes.length <= MAX_BYTES) {
    return { bytes, changed: false, width, height };
  }

  let image = sharp(bytes).rotate();
  let outWidth = width;
  let outHeight = height;
  if (!inRange) {
    const { dominant } = await sharp(bytes).stats();
    const background = { r: dominant.r, g: dominant.g, b: dominant.b, alpha: 1 };
    if (ratio < MIN_RATIO) {
      outWidth = Math.ceil(height * MIN_RATIO);
      const left = Math.floor((outWidth - width) / 2);
      image = image.extend({ left, right: outWidth - width - left, top: 0, bottom: 0, background });
    } else {
      outHeight = Math.ceil(width / MAX_RATIO);
      const top = Math.floor((outHeight - height) / 2);
      image = image.extend({ top, bottom: outHeight - height - top, left: 0, right: 0, background });
    }
    // extend() runs after resize() in a sharp pipeline, so pad first and resize in a second pass.
    image = sharp(await image.toBuffer());
  }
  if (outWidth > MAX_WIDTH) {
    outHeight = Math.round((outHeight * MAX_WIDTH) / outWidth);
    outWidth = MAX_WIDTH;
    image = image.resize({ width: MAX_WIDTH });
  }
  const out = await image.flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
  return { bytes: out, changed: true, width: outWidth, height: outHeight };
}
