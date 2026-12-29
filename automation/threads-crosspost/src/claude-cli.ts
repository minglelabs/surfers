// Asks Claude through the `claude` app signed in on this Mac, so answers count against the owner's Claude
// plan. No API key can be used: the app starts with a bare environment and none of the user's settings.

import { spawn } from "node:child_process";
import os from "node:os";
import { z } from "zod";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type Question<T> = {
  prompt: string;
  schema: z.ZodType<T>;
  system?: string | undefined;
  image?: { bytes: Buffer; mediaType: string } | undefined;
  effort: Effort;
};

/** Returns the answer, or null when Claude declines. Injected so tests can run without Claude. */
export type AskClaude = <T>(question: Question<T>) => Promise<T | null>;

/** Claude cannot answer for now (plan limit, sign-in, network). Nothing is wrong with the post: try later. */
export class ClaudeUnavailable extends Error {
  constructor(
    message: string,
    readonly until?: Date | undefined
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 10 * 60_000;

/** The second model gets a question only when the first declines it. */
export function claudeCli(models: string[]): AskClaude {
  return async (question) => {
    for (const model of models) {
      const reply = readReply(await runClaude(model, question));
      if (!reply.declined) return question.schema.parse(reply.answer);
    }
    return null;
  };
}

function runClaude(model: string, question: Question<unknown>): Promise<string> {
  const args = [
    ["-p", "--model", model, "--effort", question.effort],
    ["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence"],
    ["--system-prompt", question.system ?? "Answer exactly what is asked."],
    ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
    ["--json-schema", JSON.stringify(z.toJSONSchema(question.schema, { target: "draft-7" }))]
  ].flat();
  const { image } = question;
  const content = [
    ...(image ? [{ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.bytes.toString("base64") } }] : []),
    { type: "text", text: question.prompt }
  ];
  const env = Object.fromEntries(["HOME", "USER", "LOGNAME", "PATH", "TMPDIR"].map((name) => [name, process.env[name]]));
  return new Promise((resolve, reject) => {
    const child = spawn("claude", args, { env, cwd: os.tmpdir() });
    let output = "";
    let errors = "";
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (errors += chunk));
    child.stdin.on("error", () => undefined); // It quit early; the close event says why.
    child.on("error", (error) => reject(new ClaudeUnavailable(`claude did not start: ${error.message}`)));
    child.on("close", () => {
      clearTimeout(timer);
      if (late) reject(new Error(`Claude took longer than ${TIMEOUT_MS / 60_000} minutes.`));
      else if (!output.includes('"type":"result"')) reject(new ClaudeUnavailable(`claude gave no answer: ${errors.trim().slice(0, 300)}`));
      else resolve(output);
    });
    child.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
  });
}

type Event = {
  type?: string;
  rate_limit_info?: { status?: string; resetsAt?: number; isUsingOverage?: boolean };
  is_error?: boolean;
  subtype?: string;
  api_error_status?: number | null;
  stop_reason?: string | null;
  result?: string;
  structured_output?: unknown;
};

/** Reads the app's output, one JSON event per line. */
export function readReply(output: string): { answer?: unknown; declined: boolean } {
  const events = output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Event);
  // Past the plan's limit the app may go on with paid extra usage. That is not wanted either: wait for the reset.
  const limit = events.map((event) => event.rate_limit_info).find((info) => info?.status === "rejected" || info?.isUsingOverage);
  if (limit) throw new ClaudeUnavailable("The Claude plan's limit is used up.", limit.resetsAt ? new Date(limit.resetsAt * 1000) : undefined);
  const result = events.find((event) => event.type === "result");
  if (!result) throw new ClaudeUnavailable("claude gave no answer.");
  if (result.stop_reason === "refusal") return { declined: true };
  if (result.is_error) {
    const message = result.result ?? result.subtype ?? "unknown error";
    // These are about the question itself; anything else (sign-in, limit, server) passes.
    if ([400, 413].includes(result.api_error_status ?? 0) || result.subtype === "error_max_structured_output_retries") throw new Error(message);
    throw new ClaudeUnavailable(message);
  }
  return { answer: result.structured_output, declined: false };
}
