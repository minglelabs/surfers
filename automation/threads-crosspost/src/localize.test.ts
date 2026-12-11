import test from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { createClaudeCall, localizePost, type LocalizedPost, type ModelCall } from "./localize.js";

test("createClaudeCall sends a structured-output request with the refusal fallback and parses the answer", async () => {
  let sent: { headers: Headers; body: Record<string, unknown> } | undefined;
  const answer: LocalizedPost = { decision: "post", english_post: "Hello from Korea.", skip_reason: "" };
  const client = new Anthropic({
    apiKey: "test-key",
    maxRetries: 0,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      sent = { headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
      return new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: JSON.stringify(answer) }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch
  });
  const call = createClaudeCall(client, { model: "claude-opus-5-5", effort: "medium" });
  const result = await call({ system: "guide", messages: [{ role: "user", content: "글" }] });

  assert.deepEqual(result.parsed, answer);
  assert.equal(sent!.body.model, "claude-opus-5-5");
  assert.equal(sent!.body.fallbacks, "default");
  assert.match(sent!.headers.get("anthropic-beta") ?? "", /server-side-fallback-2026-07-01/);
  const outputConfig = sent!.body.output_config as { effort: string; format: { type: string; schema: { required: string[] } } };
  assert.equal(outputConfig.effort, "medium");
  assert.equal(outputConfig.format.type, "json_schema");
  assert.deepEqual([...outputConfig.format.schema.required].sort(), ["decision", "english_post", "skip_reason"]);
});

type Reply = LocalizedPost | "refusal";

function fakeModel(replies: Reply[]): { call: ModelCall; requests: Anthropic.Beta.BetaMessageParam[][] } {
  const requests: Anthropic.Beta.BetaMessageParam[][] = [];
  const call: ModelCall = async ({ messages }) => {
    requests.push(structuredClone(messages));
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected extra model call");
    if (reply === "refusal") {
      return { parsed: null, content: [], stopReason: "refusal" };
    }
    const content = [{ type: "text", text: JSON.stringify(reply), citations: null }] as unknown as Anthropic.Beta.BetaContentBlock[];
    return { parsed: reply, content, stopReason: "end_turn" };
  };
  return { call, requests };
}

const options = { styleGuide: "guide", targetLength: 450, maxRevisions: 2 };
const post = (english_post: string): LocalizedPost => ({ decision: "post", english_post, skip_reason: "" });

test("a draft within the limit is returned without revisions", async () => {
  const { call, requests } = fakeModel([post("Singapore is sending cyborg cockroaches into rubble.")]);
  const result = await localizePost({ text: "싱가포르의 바퀴벌레 수색대", media: "video" }, call, options);
  assert.deepEqual(result, {
    decision: "post",
    text: "Singapore is sending cyborg cockroaches into rubble.",
    length: 52,
    revisions: 0
  });
  const firstMessage = requests[0]![0]!.content as string;
  assert.match(firstMessage, /싱가포르의 바퀴벌레 수색대/);
  assert.match(firstMessage, /video is attached/);
});

test("an over-limit draft is sent back with its length until it fits", async () => {
  const tooLong = "x".repeat(620);
  const { call, requests } = fakeModel([post(tooLong), post("Short and punchy.")]);
  const result = await localizePost({ text: "긴 한국어 글", media: "text" }, call, options);
  assert.equal(result.decision, "post");
  assert.equal(result.decision === "post" && result.revisions, 1);
  const second = requests[1]!;
  assert.equal(second.length, 3);
  assert.equal(second[1]!.role, "assistant");
  assert.match(second[2]!.content as string, /620 characters/);
  assert.match(second[2]!.content as string, /at most 450, about 170 fewer/);
});

test("a draft that never fits fails with the last draft instead of splitting", async () => {
  const tooLong = "y".repeat(510);
  const { call } = fakeModel([post(tooLong), post(tooLong), post(tooLong)]);
  const result = await localizePost({ text: "글", media: "text" }, call, options);
  assert.equal(result.decision, "failed");
  assert.equal(result.decision === "failed" && result.length, 510);
});

test("leftover Korean and dropped links are sent back for revision", async () => {
  const { call, requests } = fakeModel([
    post("Google engineer quits 안녕"),
    post("A Google engineer quit. Source: whyileftgoogle.ai")
  ]);
  const result = await localizePost({ text: "구글 엔지니어 사표\n\n원문: whyileftgoogle.ai", media: "text" }, call, options);
  assert.equal(result.decision, "post");
  const feedback = requests[1]![2]!.content as string;
  assert.match(feedback, /Korean text/);
  assert.match(feedback, /whyileftgoogle\.ai/);
});

test("skip decisions and refusals are reported, not posted", async () => {
  const skip = fakeModel([{ decision: "skip", english_post: "", skip_reason: "About the Korean account itself." }]);
  assert.deepEqual(await localizePost({ text: "팔로워 천명", media: "text" }, skip.call, options), {
    decision: "skip",
    reason: "About the Korean account itself."
  });
  const refused = fakeModel(["refusal"]);
  const result = await localizePost({ text: "글", media: "text" }, refused.call, options);
  assert.equal(result.decision, "failed");
});
