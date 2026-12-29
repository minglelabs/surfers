import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { ClaudeUnavailable } from "./claude-cli.js";
import { boxToPixels, createImageTranslator, layoutText, overlayRedraw, type ImageTextDeps, type TextReplacement } from "./image-text.js";

function withFetch(handler: (url: string, init?: RequestInit) => Response, body: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
  return body().finally(() => {
    globalThis.fetch = original;
  });
}

const jpeg = () => new Response(Buffer.from("jpeg-bytes"), { headers: { "content-type": "image/jpeg" } });

const breaking: TextReplacement = {
  korean: "속보",
  english: "Breaking",
  box: { x0: 250, y0: 400, x1: 750, y1: 600 },
  textColor: "#000000",
  bold: true
};

test("an image with Korean text is redrawn with its replacements and uploaded", async () => {
  const uploads: string[] = [];
  const deps: ImageTextDeps = {
    findKoreanText: async () => [breaking],
    redraw: async (_image, replacements) => {
      assert.deepEqual(replacements, [breaking]);
      return { bytes: Buffer.from("jpg"), mediaType: "image/jpeg" };
    },
    upload: async (image) => {
      uploads.push(image.mediaType);
      return "https://github.com/copy.jpg";
    }
  };
  await withFetch(jpeg, async () => {
    assert.equal(await createImageTranslator(deps)("https://cdn/x.jpg", "Post"), "https://github.com/copy.jpg");
  });
  assert.deepEqual(uploads, ["image/jpeg"]);
});

test("no Korean text, or any failure, keeps the original image", async () => {
  const calls: string[] = [];
  const base: ImageTextDeps = {
    findKoreanText: async () => [],
    redraw: async () => {
      calls.push("redraw");
      throw new Error("bad image");
    },
    upload: async () => "never"
  };
  await withFetch(jpeg, async () => {
    assert.equal(await createImageTranslator(base)("https://cdn/x.jpg", "Post"), undefined);
    assert.deepEqual(calls, [], "nothing to redraw");
    const failing = { ...base, findKoreanText: async () => [breaking] };
    assert.equal(await createImageTranslator(failing)("https://cdn/x.jpg", "Post"), undefined);
  });
});

test("when Claude is unavailable the post waits instead of going out with Korean pictures", async () => {
  const wait = async () => {
    throw new ClaudeUnavailable("limit");
  };
  const deps: ImageTextDeps = { findKoreanText: wait, redraw: async (image) => image, upload: async () => "never" };
  await withFetch(jpeg, async () => {
    await assert.rejects(createImageTranslator(deps)("https://cdn/x.jpg", "Post"), ClaudeUnavailable);
    const rebuild = { ...deps, findKoreanText: async () => [breaking], recreateScreen: wait };
    await assert.rejects(createImageTranslator(rebuild)("https://cdn/x.jpg", "Post"), ClaudeUnavailable);
  });
});

test("a screen is rebuilt instead of painted over, and a failed rebuild falls back to the overlay", async () => {
  const used: string[] = [];
  const deps: ImageTextDeps = {
    findKoreanText: async () => [breaking],
    recreateScreen: async () => ({ bytes: Buffer.from("shot"), mediaType: "image/png" }),
    redraw: async () => {
      used.push("overlay");
      return { bytes: Buffer.from("jpg"), mediaType: "image/jpeg" };
    },
    upload: async (image) => {
      used.push(image.mediaType);
      return "https://github.com/copy";
    }
  };
  await withFetch(jpeg, async () => {
    await createImageTranslator(deps)("https://cdn/x.jpg", "Post");
    await createImageTranslator({ ...deps, recreateScreen: async () => undefined })("https://cdn/x.jpg", "Post");
    await createImageTranslator({
      ...deps,
      recreateScreen: async () => {
        throw new Error("no chrome");
      }
    })("https://cdn/x.jpg", "Post");
  });
  assert.deepEqual(used, ["image/png", "overlay", "image/jpeg", "overlay", "image/jpeg"]);
});

test("boxes in thousandths become pixel rectangles inside the image, corners in any order", () => {
  assert.deepEqual(boxToPixels({ x0: 0, y0: 0, x1: 1000, y1: 1000 }, 200, 100), { left: 0, top: 0, width: 200, height: 100 });
  assert.deepEqual(boxToPixels({ x0: 600, y0: 500, x1: 400, y1: 400 }, 1000, 1000), { left: 400, top: 400, width: 200, height: 100 });
});

test("English matches the Korean letters' height and only shrinks or wraps when there is no room", () => {
  const roomy = layoutText("Build succeeded", 40, 1000, true);
  assert.deepEqual(roomy.lines, ["Build succeeded"]);
  assert.equal(roomy.fontSize, 34);
  const tight = layoutText("Can you code without bugs?", 40, 300, true);
  assert.equal(tight.lines.length, 2);
  assert.ok(tight.width <= 300);
  const word = layoutText("Supercalifragilistic", 40, 200, false);
  assert.deepEqual(word.lines, ["Supercalifragilistic"]);
  assert.ok(word.width <= 200);
});

test("the overlay keeps the size and the pixels outside the boxes, and paints over the text", async () => {
  const width = 200;
  const height = 100;
  // A blue picture with a white label in the middle where the Korean was.
  const source = await sharp({ create: { width, height, channels: 3, background: "#2050c0" } })
    .composite([{ input: { create: { width: 100, height: 20, channels: 3, background: "#ffffff" } }, left: 50, top: 40 }])
    .jpeg()
    .withMetadata({ exif: { IFD0: { Software: "source app" } } })
    .toBuffer();
  const out = await overlayRedraw({ bytes: source, mediaType: "image/jpeg" }, [
    { korean: "속보", english: "Hi", box: { x0: 300, y0: 430, x1: 700, y1: 570 }, textColor: "#000000", bold: false }
  ]);
  assert.equal(out.mediaType, "image/jpeg");
  const meta = await sharp(out.bytes).metadata();
  assert.equal(meta.width, width);
  assert.equal(meta.height, height);
  assert.equal(meta.exif, undefined, "the copy carries no metadata from the source");
  const { data } = await sharp(out.bytes).raw().toBuffer({ resolveWithObject: true });
  const pixel = (x: number, y: number) => [...data.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)];
  const corner = pixel(5, 5);
  assert.ok(corner[2]! > 150 && corner[0]! < 80, "outside the box is untouched");
});
