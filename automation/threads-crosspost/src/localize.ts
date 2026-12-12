import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { containsHangul, extractLinks, normalizePostText, THREADS_TEXT_LIMIT, threadsLength } from "./text.js";

export const LocalizedPostSchema = z.object({
  decision: z.enum(["post", "skip"]),
  english_post: z.string(),
  skip_reason: z.string()
});
export type LocalizedPost = z.infer<typeof LocalizedPostSchema>;

export type MediaKind = "text" | "image" | "video" | "carousel";

export type LocalizeInput = {
  text: string;
  media: MediaKind;
  linkAttachment?: string | undefined;
  isQuote?: boolean | undefined;
  /** The author asked for this post by hand, so it is always posted, never skipped. */
  requested?: boolean | undefined;
  /** For an older post from the queue: when it was first published. */
  publishedAt?: string | undefined;
  /** A past post of the English account itself, posted again: keep its text. */
  alreadyEnglish?: boolean | undefined;
};

export type LocalizeResult =
  | { decision: "post"; text: string; length: number; revisions: number }
  | { decision: "skip"; reason: string }
  | { decision: "failed"; reason: string; lastDraft?: string; length?: number };

/** One call to the model. Injected so tests can run without the API. */
export type ModelCall = (request: {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
}) => Promise<{
  parsed: LocalizedPost | null;
  content: Anthropic.Beta.BetaContentBlock[];
  stopReason: string | null;
}>;

export type LocalizeOptions = {
  styleGuide: string;
  targetLength: number;
  hardLimit?: number;
  maxRevisions: number;
};

export function createClaudeCall(
  client: Anthropic,
  options: { model: string; effort: "low" | "medium" | "high" | "xhigh" | "max" }
): ModelCall {
  return async ({ system, messages }) => {
    const response = await client.beta.messages.parse({
      model: options.model,
      max_tokens: 16000,
      // On a policy refusal, the API retries on its default fallback model inside the same call.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages,
      output_config: {
        effort: options.effort,
        format: betaZodOutputFormat(LocalizedPostSchema)
      }
    });
    return {
      parsed: response.parsed_output,
      content: response.content,
      stopReason: response.stop_reason
    };
  };
}

export async function localizePost(
  input: LocalizeInput,
  call: ModelCall,
  options: LocalizeOptions
): Promise<LocalizeResult> {
  const hardLimit = options.hardLimit ?? THREADS_TEXT_LIMIT;
  const sourceText = normalizePostText(input.text);
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: "user", content: buildRequest({ ...input, text: sourceText }, options.targetLength, hardLimit) }
  ];

  let lastDraft: string | undefined;
  for (let revision = 0; revision <= options.maxRevisions; revision++) {
    const result = await call({ system: options.styleGuide, messages });
    if (result.stopReason === "refusal") {
      return { decision: "failed", reason: "The model declined this post." };
    }
    if (!result.parsed) {
      return { decision: "failed", reason: `The model returned no usable answer (stop reason: ${result.stopReason}).` };
    }
    if (result.parsed.decision === "skip") {
      return { decision: "skip", reason: result.parsed.skip_reason.trim() || "Skipped by the model." };
    }

    const draft = normalizePostText(result.parsed.english_post);
    lastDraft = draft;
    const problems = checkDraft(draft, sourceText, options.targetLength, hardLimit);
    if (problems.length === 0) {
      return { decision: "post", text: draft, length: threadsLength(draft), revisions: revision };
    }

    messages.push({ role: "assistant", content: result.content });
    messages.push({ role: "user", content: revisionRequest(problems) });
  }

  return {
    decision: "failed",
    reason: `Could not fit the rules after ${options.maxRevisions} revisions.`,
    ...(lastDraft !== undefined ? { lastDraft, length: threadsLength(lastDraft) } : {})
  };
}

/** Problems that block posting. An empty list means the draft can go out as-is. */
export function checkDraft(draft: string, source: string, targetLength: number, hardLimit: number): string[] {
  const problems: string[] = [];
  const length = threadsLength(draft);
  if (draft === "") {
    problems.push("english_post is empty. Write the English post, or choose decision \"skip\".");
  }
  if (length > hardLimit) {
    problems.push(
      `The post is ${length} characters as Threads counts them (each emoji counts as its UTF-8 bytes). ` +
        `The hard limit is ${hardLimit}. Rewrite it to at most ${targetLength}, about ${length - targetLength} fewer. ` +
        "Keep the hook and the core fact; cut supporting detail. Do not split it into several posts."
    );
  }
  if (containsHangul(draft)) {
    problems.push("The post still contains Korean text. Write everything in English and romanize Korean names.");
  }
  const missingLinks = extractLinks(source).filter((link) => !draft.includes(link));
  if (missingLinks.length > 0) {
    problems.push(`Keep these links exactly as written: ${missingLinks.join(", ")}`);
  }
  return problems;
}

function buildRequest(input: LocalizeInput, targetLength: number, hardLimit: number): string {
  const lines = [
    "Rewrite this post from the Korean account for the English account, following the style guide.",
    "",
    "<source_post>",
    input.text,
    "</source_post>",
    "",
    `Source length: ${threadsLength(input.text)} characters.`,
    `Target: at most ${targetLength} characters. Hard limit: ${hardLimit} (emojis count as their UTF-8 bytes, usually 4).`
  ];
  if (input.media !== "text") {
    lines.push(
      `The original ${input.media} is attached to the English post unchanged, so any on-screen text in it stays as it is.`
    );
  }
  if (input.linkAttachment) {
    lines.push(`A link preview for ${input.linkAttachment} is attached separately; the post does not need to repeat it.`);
  }
  if (input.isQuote) {
    lines.push("The post quotes another Threads post, which stays attached.");
  }
  if (input.alreadyEnglish) {
    lines.push(
      "This post is already in English: it is a past post of the English account, posted again. " +
        'If you post it, return its text unchanged in english_post (fix only an obvious typo).'
    );
  }
  if (input.publishedAt) {
    lines.push(
      `This post was published on ${input.publishedAt.slice(0, 10)}, so it goes out late. ` +
        'Decide "skip" if it is time-sensitive (news, a rumor, a launch, a reaction to something of the moment) and no longer current; ' +
        "post it if it still reads well today. Do not add dates or say it is old."
    );
  }
  if (input.requested) {
    lines.push('The author asked for this post to be cross-posted by hand: decide "post", whatever the skip rules say.');
  }
  lines.push(
    "",
    'Answer with decision "post" and the finished English text in english_post (skip_reason empty), ' +
      'or decision "skip" with a one-line skip_reason (english_post empty).'
  );
  return lines.join("\n");
}

function revisionRequest(problems: string[]): string {
  return ["The draft can't be posted yet:", ...problems.map((problem) => `- ${problem}`), "", "Send the revised post."].join(
    "\n"
  );
}
