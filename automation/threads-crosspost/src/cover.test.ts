import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { COVER_HEIGHT, COVER_WIDTH, coverFontSize, cropAround, drawCover, GRID_BOTTOM, GRID_TOP, textWidth } from "./cover.js";

test("the words are as big as the widest row allows, within limits", () => {
  assert.ok(coverFontSize(["로봇도", "떡을 친다"]) > coverFontSize(["중국에서는", "드론이 배달한다"]));
  assert.ok(textWidth("드론이 배달한다") * coverFontSize(["중국에서는", "드론이 배달한다"]) <= 960);
  assert.equal(coverFontSize(["AI"]), 205);
  assert.equal(coverFontSize(["AI", "가", "나"]), 170);
});

test("the crop keeps the subject, stays inside the frame and has the wanted shape", () => {
  const frame = { width: 1280, height: 720 };
  const shape = { width: 1080, height: 900 };
  const right = cropAround(frame, shape, { left: 1100, right: 1270, top: 300, bottom: 420 });
  assert.ok(right.left + right.width <= 1280 && right.top + right.height <= 720 && right.left > 500);
  assert.ok(right.left <= 1100);
  assert.ok(Math.abs(right.width / right.height - 1.2) < 0.01);
  // A small subject is brought closer, but not into a blur.
  assert.ok(right.height >= 720 * 0.71);
  const wide = cropAround(frame, shape, { left: 0, right: 1280, top: 0, bottom: 720 });
  assert.deepEqual([wide.top, wide.height], [0, 720]);
  assert.deepEqual(cropAround({ width: 720, height: 1280 }, shape, undefined).width <= 720, true);
});

test("the words stay in the part of the cover the profile grid shows, above the view count", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cover-test-"));
  try {
    const frame = path.join(dir, "frame.png");
    const out = path.join(dir, "cover.jpg");
    await sharp({ create: { width: 1280, height: 720, channels: 3, background: "#224466" } }).png().toFile(frame);
    await drawCover(frame, ["약사 대신", "약 찾는 로봇"], 1, { left: 400, right: 900, top: 100, bottom: 600 }, out);
    const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [COVER_WIDTH, COVER_HEIGHT]);
    const rows: number[] = [];
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        const at = (y * info.width + x) * info.channels;
        // Yellow or white: only the words are that bright.
        if (data[at]! > 200 && data[at + 1]! > 180) {
          rows.push(y);
          break;
        }
      }
    }
    assert.ok(rows.length > 100);
    assert.ok(Math.min(...rows) > GRID_TOP && Math.max(...rows) < GRID_BOTTOM - 150, `${Math.min(...rows)}-${Math.max(...rows)}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
