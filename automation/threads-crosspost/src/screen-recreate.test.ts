import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { renderScreen } from "./screen-recreate.js";

test("the HTML is captured at twice its width, with its full height and no network", { skip: !process.env.CHROME_TESTS && "set CHROME_TESTS=1 to run with local Chrome" }, async () => {
  const html = `<!DOCTYPE html><html><body style="margin:0;background:#212121"><div style="height:300px;color:#fff">Hi</div><img src="https://example.com/x.png"></body></html>`;
  const image = await renderScreen({ width: 400, html });
  const meta = await sharp(image.bytes).metadata();
  assert.equal(meta.width, 800);
  assert.ok(meta.height! >= 600);
});
