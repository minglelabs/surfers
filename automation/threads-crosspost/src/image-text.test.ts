import test from "node:test";
import assert from "node:assert/strict";
import { chatgptPoolRedraw, createImageTranslator, redrawPrompt, type ImageTextDeps } from "./image-text.js";

function withFetch(handler: (url: string, init?: RequestInit) => Response, body: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
  return body().finally(() => {
    globalThis.fetch = original;
  });
}

const jpeg = () => new Response(Buffer.from("jpeg-bytes"), { headers: { "content-type": "image/jpeg" } });

test("an image with Korean text is redrawn by the pool and uploaded", async () => {
  const uploads: string[] = [];
  const deps: ImageTextDeps = {
    findKoreanText: async () => [{ korean: "속보", english: "Breaking" }],
    redraw: async (_image, prompt) => {
      assert.match(prompt, /"속보" -> "Breaking"/);
      return { bytes: Buffer.from("png"), mediaType: "image/png" };
    },
    upload: async (image) => {
      uploads.push(image.mediaType);
      return "https://github.com/copy.png";
    }
  };
  await withFetch(jpeg, async () => {
    assert.equal(await createImageTranslator(deps)("https://cdn/x.jpg", "Post"), "https://github.com/copy.png");
  });
  assert.deepEqual(uploads, ["image/png"]);
});

test("no Korean text, or any failure, keeps the original image", async () => {
  const calls: string[] = [];
  const base: ImageTextDeps = {
    findKoreanText: async () => [],
    redraw: async () => {
      calls.push("redraw");
      throw new Error("pool down");
    },
    upload: async () => "never"
  };
  await withFetch(jpeg, async () => {
    assert.equal(await createImageTranslator(base)("https://cdn/x.jpg", "Post"), undefined);
    assert.deepEqual(calls, [], "nothing to redraw");
    const failing = { ...base, findKoreanText: async () => [{ korean: "가", english: "A" }] };
    assert.equal(await createImageTranslator(failing)("https://cdn/x.jpg", "Post"), undefined);
  });
});

test("the pool is called as an async job and polled until the image is done", async () => {
  const seen: string[] = [];
  await withFetch(
    (url, init) => {
      seen.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/v1/images/generations")) {
        const body = JSON.parse(String(init?.body)) as { async: boolean; reference: string };
        assert.equal(body.async, true);
        assert.match(body.reference, /^data:image\/jpeg;base64,/);
        return Response.json({ id: "job_1" }, { status: 202 });
      }
      return Response.json({ status: "done", result: { data: [{ b64_json: Buffer.from("png").toString("base64") }] } });
    },
    async () => {
      const redraw = chatgptPoolRedraw({ baseUrl: "https://pool", key: "k" });
      const image = await redraw({ bytes: Buffer.from("jpeg"), mediaType: "image/jpeg" }, redrawPrompt([]));
      assert.equal(image.bytes.toString(), "png");
    }
  );
  assert.deepEqual(seen, ["POST https://pool/v1/images/generations", "GET https://pool/v1/jobs/job_1"]);
});
