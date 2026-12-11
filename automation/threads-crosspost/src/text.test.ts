import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { containsHangul, extractLinks, normalizePostText, threadsLength } from "./text.js";

test("threadsLength counts graphemes, and emojis as their UTF-8 bytes", () => {
  assert.equal(threadsLength("hello"), 5);
  assert.equal(threadsLength("안녕하세요"), 5);
  assert.equal(threadsLength("🔥"), 4);
  assert.equal(threadsLength("👍🏽"), 8);
  assert.equal(threadsLength("🇰🇷"), 8);
  assert.equal(threadsLength("👨‍👩‍👧"), 18);
  assert.equal(threadsLength("AI 🔥 news"), 12);
});

test("extractLinks finds URLs and bare domains but not file names or emails", () => {
  assert.deepEqual(extractLinks("원문: whyileftgoogle.ai"), ["whyileftgoogle.ai"]);
  assert.deepEqual(extractLinks("see https://x.com/a?b=1."), ["https://x.com/a?b=1"]);
  assert.deepEqual(extractLinks("Node.js 20 and me@example.com"), []);
  assert.deepEqual(extractLinks("blog: openai.com/index/gpt and https://a.io"), ["https://a.io", "openai.com/index/gpt"]);
});

test("containsHangul detects leftover Korean", () => {
  assert.equal(containsHangul("Writing from Korea"), false);
  assert.equal(containsHangul("Hello 안녕"), true);
  assert.equal(containsHangul("ㄷㄷ"), true);
});

test("normalizePostText trims and collapses blank lines", () => {
  assert.equal(normalizePostText("  a  \r\n\r\n\r\n\nb \n"), "a\n\nb");
});

test("every English example in the style guide fits the default target", async () => {
  const guide = await fs.readFile(new URL("../prompts/style-guide.md", import.meta.url), "utf8");
  const examples = [...guide.matchAll(/<english>\n([\s\S]*?)\n<\/english>/g)].map((match) => match[1]!);
  assert.ok(examples.length >= 2);
  for (const example of examples) {
    assert.ok(threadsLength(example) <= 450, `example is ${threadsLength(example)} chars: ${example.slice(0, 40)}`);
    assert.equal(containsHangul(example), false);
  }
});
