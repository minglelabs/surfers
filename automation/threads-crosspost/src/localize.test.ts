import test from "node:test";
import assert from "node:assert/strict";
import type { AskClaude } from "./claude-cli.js";
import { localizePost, type LocalizedPost } from "./localize.js";

function fakeModel(replies: Array<LocalizedPost | "refusal">): { ask: AskClaude; prompts: string[] } {
  const prompts: string[] = [];
  const ask: AskClaude = async ({ prompt, schema }) => {
    prompts.push(prompt);
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected extra model call");
    return reply === "refusal" ? null : schema.parse(reply);
  };
  return { ask, prompts };
}

const options = { styleGuide: "guide", effort: "medium" as const, targetLength: 450, maxRevisions: 2 };
const post = (english_post: string): LocalizedPost => ({ decision: "post", english_post, skip_reason: "" });

test("a draft within the limit is returned without revisions", async () => {
  const { ask, prompts } = fakeModel([post("Singapore is sending cyborg cockroaches into rubble.")]);
  const result = await localizePost({ text: "싱가포르의 바퀴벌레 수색대", media: "video" }, ask, options);
  assert.deepEqual(result, {
    decision: "post",
    text: "Singapore is sending cyborg cockroaches into rubble.",
    length: 52,
    revisions: 0
  });
  const firstMessage = prompts[0]!;
  assert.match(firstMessage, /싱가포르의 바퀴벌레 수색대/);
  assert.match(firstMessage, /video is attached/);
});

test("an over-limit draft is sent back with its length until it fits", async () => {
  const tooLong = "x".repeat(620);
  const { ask, prompts } = fakeModel([post(tooLong), post("Short and punchy.")]);
  const result = await localizePost({ text: "긴 한국어 글", media: "text" }, ask, options);
  assert.equal(result.decision, "post");
  assert.equal(result.decision === "post" && result.revisions, 1);
  const second = prompts[1]!;
  assert.match(second, /긴 한국어 글/);
  assert.ok(second.includes(tooLong));
  assert.match(second, /620 characters/);
  assert.match(second, /at most 450, about 170 fewer/);
});

test("a draft that never fits fails with the last draft instead of splitting", async () => {
  const tooLong = "y".repeat(510);
  const { ask } = fakeModel([post(tooLong), post(tooLong), post(tooLong)]);
  const result = await localizePost({ text: "글", media: "text" }, ask, options);
  assert.equal(result.decision, "failed");
  assert.equal(result.decision === "failed" && result.length, 510);
});

test("leftover Korean and dropped links are sent back for revision", async () => {
  const { ask, prompts } = fakeModel([
    post("Google engineer quits 안녕"),
    post("A Google engineer quit. Source: whyileftgoogle.ai")
  ]);
  const result = await localizePost({ text: "구글 엔지니어 사표\n\n원문: whyileftgoogle.ai", media: "text" }, ask, options);
  assert.equal(result.decision, "post");
  const feedback = prompts[1]!;
  assert.match(feedback, /Korean text/);
  assert.match(feedback, /whyileftgoogle\.ai/);
});

test("skip decisions and refusals are reported, not posted", async () => {
  const skip = fakeModel([{ decision: "skip", english_post: "", skip_reason: "About the Korean account itself." }]);
  assert.deepEqual(await localizePost({ text: "팔로워 천명", media: "text" }, skip.ask, options), {
    decision: "skip",
    reason: "About the Korean account itself."
  });
  const refused = fakeModel(["refusal"]);
  const result = await localizePost({ text: "글", media: "text" }, refused.ask, options);
  assert.equal(result.decision, "failed");
});
