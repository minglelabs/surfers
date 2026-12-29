import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { ClaudeUnavailable, readReply } from "./claude-cli.js";
import type { TranslationRequest } from "./state.js";
import { writeTranslation, type Translation, type WriterDeps } from "./translate.js";

const lines = (...events: object[]) => events.map((event) => JSON.stringify(event)).join("\n");
const allowed = { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1798528800, isUsingOverage: false } };

test("an answer is read from the app's output, and a refusal is told apart", () => {
  const ok = lines({ type: "system" }, allowed, { type: "result", is_error: false, stop_reason: "tool_use", structured_output: { a: 1 } });
  assert.deepEqual(readReply(ok), { answer: { a: 1 }, declined: false });
  assert.deepEqual(readReply(lines({ type: "result", is_error: true, stop_reason: "refusal", result: "no" })), { declined: true });
});

test("the plan's limit and paid extra usage both wait for the reset", () => {
  const result = { type: "result", is_error: false, structured_output: {} };
  for (const info of [{ status: "rejected" }, { status: "allowed", isUsingOverage: true }]) {
    assert.throws(
      () => readReply(lines({ type: "rate_limit_event", rate_limit_info: { ...info, resetsAt: 1798528800 } }, result)),
      (error) => error instanceof ClaudeUnavailable && error.until?.toISOString() === "2026-12-29T07:20:00.000Z"
    );
  }
});

test("a sign-in problem waits, a bad question fails only that post", () => {
  const failed = (api_error_status: number, result: string) => () => readReply(lines({ type: "result", is_error: true, api_error_status, result }));
  assert.throws(failed(401, "Please run /login"), ClaudeUnavailable);
  assert.throws(failed(400, "image too large"), (error) => !(error instanceof ClaudeUnavailable));
});

const request: TranslationRequest = {
  id: "7",
  askedAt: "2026-12-29T00:00:00.000Z",
  input: { text: "한국어 글", media: "carousel" },
  images: ["https://cdn/0.jpg", null, "https://cdn/2.jpg"]
};

function fakeWriter(overrides: Partial<WriterDeps> = {}) {
  const shelf: Array<[string, string]> = [];
  const deps: WriterDeps = {
    localize: async () => ({ decision: "post", text: "English", length: 7, revisions: 0 }),
    translateImage: async (url, _post, dir) => {
      if (!url.endsWith("2.jpg")) return undefined;
      const file = path.join(dir, "x.png");
      await fs.writeFile(file, "png");
      return file;
    },
    put: async (files) => {
      for (const { file, name } of files) shelf.push([name, await fs.readFile(file, "utf8")]);
    },
    ...overrides
  };
  return { deps, shelf };
}

test("the pictures are handed over before the text, named by their position", async () => {
  const { deps, shelf } = fakeWriter();
  await writeTranslation(request, deps);
  assert.deepEqual(shelf.map(([name]) => name), ["7-2.png", "7.json"]);
  const translation = JSON.parse(shelf[1]![1]) as Translation;
  assert.deepEqual([translation.source, translation.images], ["한국어 글", { 2: "7-2.png" }]);
});

test("a skipped post needs no pictures, a broken answer is handed over as a failure, an unavailable Claude hands over nothing", async () => {
  const skip = fakeWriter({ localize: async () => ({ decision: "skip", reason: "x" }) });
  await writeTranslation(request, skip.deps);
  assert.deepEqual(skip.shelf.map(([name]) => name), ["7.json"]);
  const broken = fakeWriter({ localize: () => Promise.reject(new Error("bad answer")) });
  assert.equal((await writeTranslation(request, broken.deps)).decision, "failed");
  const away = fakeWriter({ localize: () => Promise.reject(new ClaudeUnavailable("limit")) });
  await assert.rejects(writeTranslation(request, away.deps), ClaudeUnavailable);
  assert.equal(away.shelf.length, 0);
});
