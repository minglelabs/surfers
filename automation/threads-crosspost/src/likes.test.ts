import assert from "node:assert/strict";
import { test } from "node:test";
import { readLikes, type LikesState } from "./likes.js";

const START = Date.parse("2026-12-30T12:00:00Z");
const post = (id: string, minutes = 0, videos = ["v"]) => ({ id, permalink: `p/${id}`, text: "", timestamp: new Date(START + minutes * 60_000).toISOString(), videos, fetchedAt: "" });

function setup(feed: ReturnType<typeof post>[], likes: (id: string, minute: number) => number) {
  const state: LikesState = { posts: {} };
  const reads: string[] = [];
  const notes: string[] = [];
  const at = (minute: number) =>
    readLikes(
      state,
      {
        feed,
        read: async (permalink) => {
          const id = permalink.slice(2);
          reads.push(`${id}@${minute}`);
          return likes(id, minute);
        },
        record: async () => undefined,
        notify: async (message) => void notes.push(message),
        log: () => undefined,
        now: () => new Date(START + minute * 60_000)
      },
      { enough: 10, fast: 5 }
    );
  return { state, reads, notes, at };
}

test("five likes within ten minutes pass at once, five later do not", async () => {
  const { state, at } = setup([post("fast"), post("slow")], (id, minute) => (id === "fast" || minute > 12 ? 5 : 4));
  for (const minute of [9, 11, 20, 60]) await at(minute);
  assert.deepEqual([state.posts.fast?.passed, state.posts.slow?.passed], ["fast", undefined]);
});

test("ten likes pass on the first day, and are not read again", async () => {
  const { state, reads, at } = setup([post("a")], (_, minute) => (minute >= 300 ? 10 : 3));
  for (const minute of [30, 35, 41, 90, 102, 300, 400]) await at(minute);
  assert.equal(state.posts.a?.passed, "likes");
  assert.deepEqual(reads, ["a@30", "a@41", "a@102", "a@300"]);
});

test("one last look after a day decides; pictures are not read", async () => {
  const { state, reads, at } = setup([post("late"), post("pictures", 0, [])], (_, minute) => (minute > 1500 ? 50 : 9));
  for (const minute of [1430, 1445, 1600]) await at(minute);
  assert.deepEqual([reads, state.posts.late?.passed], [["late@1430", "late@1445"], undefined]);
});

test("a refusal pauses the reading and is reported once after a day", async () => {
  const { reads, notes, state, at } = setup([post("a"), post("b")], () => {
    throw new Error("The embed page answered 429.");
  });
  for (const minute of [1, 3, 7, 800, 1450, 1520]) await at(minute);
  assert.deepEqual([reads.length, notes.length, state.posts], [10, 1, {}]);
});

test("one unreadable post does not hold up the others", async () => {
  const { reads, state, at } = setup([post("gone"), post("new", 100)], (id) => {
    if (id === "gone") throw new Error("The embed page shows no counts.");
    return 5;
  });
  for (const minute of [90, 91, 95, 108, 151]) await at(minute);
  assert.deepEqual(reads, ["gone@90", "new@108", "new@151", "gone@151"]);
  assert.equal(state.posts.new?.passed, "fast");
});
