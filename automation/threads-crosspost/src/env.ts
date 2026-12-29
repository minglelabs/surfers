import path from "node:path";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";

loadDotenv({ path: path.resolve(process.cwd(), ".env"), quiet: true });

const booleanish = z
  .union([z.boolean(), z.string()])
  .transform((value) => (typeof value === "boolean" ? value : value.trim().toLowerCase() === "true"));

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value && value.trim() !== "" ? value.trim() : undefined));

const envSchema = z.object({
  THREADS_KO_TOKEN: optionalString,
  THREADS_EN_TOKEN: optionalString,
  THREADS_APP_SECRET: optionalString,
  CROSSPOST_STATE_KEY: optionalString,
  THREADS_API_BASE: z.string().url().default("https://graph.threads.com/v1.0"),
  /** Models the Claude app uses, comma-separated; the next one gets only what the one before declines. */
  CLAUDE_MODELS: z.string().min(1).default("claude-opus-5-6,claude-opus-5-5"),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  CROSSPOST_DRY_RUN: booleanish.default(true),
  CROSSPOST_START_AT: optionalString,
  CROSSPOST_MIN_AGE_MINUTES: z.coerce.number().min(0).default(1),
  CROSSPOST_MAX_AGE_HOURS: z.coerce.number().positive().default(24),
  CROSSPOST_MAX_PER_RUN: z.coerce.number().int().positive().default(3),
  CROSSPOST_MAX_ATTEMPTS: z.coerce.number().int().positive().default(2),
  CROSSPOST_TARGET_LENGTH: z.coerce.number().int().min(100).max(500).default(450),
  CROSSPOST_MAX_REVISIONS: z.coerce.number().int().min(0).default(3),
  CROSSPOST_TOPIC_TAG: optionalString,
  CROSSPOST_ONLY_POST: optionalString,
  CROSSPOST_MIN_LIKES: optionalString
    .transform((value) => (value === undefined ? undefined : Number(value)))
    .refine((value) => value === undefined || (Number.isInteger(value) && value >= 0), "must be a whole number"),
  CROSSPOST_FILL_QUEUE: optionalString
    .transform((value) => (value === undefined ? undefined : Number(value)))
    .refine((value) => value === undefined || (Number.isInteger(value) && value >= 0), "must be a whole number"),
  CROSSPOST_FILL_QUEUE_EN: optionalString
    .transform((value) => (value === undefined ? undefined : Number(value)))
    .refine((value) => value === undefined || (Number.isInteger(value) && value >= 0), "must be a whole number"),
  CROSSPOST_QUEUE_INTERVAL_HOURS: z.coerce.number().positive().default(3),
  CROSSPOST_QUEUE_START_HOUR: z.coerce.number().int().min(0).max(23).default(9),
  CROSSPOST_QUEUE_END_HOUR: z.coerce.number().int().min(1).max(24).default(20),
  CROSSPOST_QUEUE_TIME_ZONE: z.string().default("America/New_York"),
  /** Set true to hold new posts until the queue's hours (US daytime). Off: they go out as soon as the Korean post does. */
  CROSSPOST_HOLD_NEW_POSTS: booleanish.default(false),
  INSTAGRAM_KO_TOKEN: optionalString,
  INSTAGRAM_EN_TOKEN: optionalString,
  INSTAGRAM_API_BASE: z.string().url().default("https://graph.instagram.com/v27.0"),
  /** "true" keeps Instagram in preview even when Threads posts for real. Otherwise it follows CROSSPOST_DRY_RUN. */
  INSTAGRAM_DRY_RUN: booleanish.optional(),
  INSTAGRAM_MAX_PER_RUN: z.coerce.number().int().positive().default(1),
  INSTAGRAM_FILL_QUEUE: optionalString
    .transform((value) => (value === undefined ? undefined : Number(value)))
    .refine((value) => value === undefined || (Number.isInteger(value) && value >= 0), "must be a whole number"),
  /** Links or ids of older posts to put first in the Korean Instagram queue, in this order. */
  INSTAGRAM_QUEUE_FIRST: optionalString.transform((value) => value?.split(/[\s,]+/).filter(Boolean)),
  INSTAGRAM_QUEUE_INTERVAL_HOURS: z.coerce.number().positive().default(5),
  INSTAGRAM_QUEUE_START_HOUR: z.coerce.number().int().min(0).max(23).default(9),
  INSTAGRAM_QUEUE_END_HOUR: z.coerce.number().int().min(1).max(24).default(22),
  INSTAGRAM_QUEUE_TIME_ZONE_KO: z.string().default("Asia/Seoul"),
  INSTAGRAM_QUEUE_TIME_ZONE_EN: z.string().default("America/New_York"),
  LINKEDIN_TOKEN: optionalString,
  /** Numeric id of the company page to post as. Without it nothing is posted: never to the personal profile. */
  LINKEDIN_ORGANIZATION_ID: z.preprocess((value) => (value === "" ? undefined : value), z.string().regex(/^\d+$/).optional()),
  LINKEDIN_API_BASE: z.string().url().default("https://api.linkedin.com"),
  LINKEDIN_VERSION: z.string().regex(/^\d{6}$/).default("202611"),
  /** "true" keeps LinkedIn in preview even when Threads posts for real. Otherwise it follows CROSSPOST_DRY_RUN. */
  LINKEDIN_DRY_RUN: booleanish.optional(),
  LINKEDIN_MAX_PER_RUN: z.coerce.number().int().positive().default(1),
  LINKEDIN_MIN_AGE_MINUTES: z.coerce.number().min(0).default(15),
  CROSSPOST_STATE_FILE: z.string().default("./.state/state.json"),
  CROSSPOST_STYLE_GUIDE: z.string().default("./prompts/style-guide.md")
});

export type CrosspostEnv = {
  koToken?: string | undefined;
  enToken?: string | undefined;
  appSecret?: string | undefined;
  stateKey?: string | undefined;
  threadsApiBase: string;
  models: string[];
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  dryRun: boolean;
  startAt?: Date | undefined;
  minAgeMinutes: number;
  maxAgeHours: number;
  maxPerRun: number;
  maxAttempts: number;
  targetLength: number;
  maxRevisions: number;
  topicTag?: string | undefined;
  onlyPost?: string | undefined;
  minLikes?: number | undefined;
  fillQueue?: number | undefined;
  fillQueueEnglish?: number | undefined;
  queue: { intervalHours: number; startHour: number; endHour: number; timeZone: string };
  holdNewPosts: boolean;
  instagram: {
    koToken?: string | undefined;
    enToken?: string | undefined;
    apiBase: string;
    dryRun: boolean;
    maxPerRun: number;
    fillQueue?: number | undefined;
    queueFirst?: string[] | undefined;
    queue: { intervalHours: number; startHour: number; endHour: number; timeZones: { ko: string; en: string } };
  };
  linkedin: {
    token?: string | undefined;
    organizationId?: string | undefined;
    apiBase: string;
    version: string;
    dryRun: boolean;
    maxPerRun: number;
    minAgeMinutes: number;
  };
  stateFile: string;
  styleGuideFile: string;
};

export function loadEnv(rawEnv: NodeJS.ProcessEnv = process.env): CrosspostEnv {
  const parsed = envSchema.parse(rawEnv);
  let startAt: Date | undefined;
  if (parsed.CROSSPOST_START_AT) {
    startAt = new Date(parsed.CROSSPOST_START_AT);
    if (Number.isNaN(startAt.getTime())) {
      throw new Error(`CROSSPOST_START_AT is not a valid date: ${parsed.CROSSPOST_START_AT}`);
    }
  }

  return {
    koToken: parsed.THREADS_KO_TOKEN,
    enToken: parsed.THREADS_EN_TOKEN,
    appSecret: parsed.THREADS_APP_SECRET,
    stateKey: parsed.CROSSPOST_STATE_KEY,
    threadsApiBase: parsed.THREADS_API_BASE.replace(/\/$/, ""),
    models: parsed.CLAUDE_MODELS.split(",").map((model) => model.trim()),
    effort: parsed.CLAUDE_EFFORT,
    dryRun: parsed.CROSSPOST_DRY_RUN,
    startAt,
    minAgeMinutes: parsed.CROSSPOST_MIN_AGE_MINUTES,
    maxAgeHours: parsed.CROSSPOST_MAX_AGE_HOURS,
    maxPerRun: parsed.CROSSPOST_MAX_PER_RUN,
    maxAttempts: parsed.CROSSPOST_MAX_ATTEMPTS,
    targetLength: parsed.CROSSPOST_TARGET_LENGTH,
    maxRevisions: parsed.CROSSPOST_MAX_REVISIONS,
    topicTag: parsed.CROSSPOST_TOPIC_TAG,
    onlyPost: parsed.CROSSPOST_ONLY_POST,
    minLikes: parsed.CROSSPOST_MIN_LIKES,
    fillQueue: parsed.CROSSPOST_FILL_QUEUE,
    fillQueueEnglish: parsed.CROSSPOST_FILL_QUEUE_EN,
    queue: {
      intervalHours: parsed.CROSSPOST_QUEUE_INTERVAL_HOURS,
      startHour: parsed.CROSSPOST_QUEUE_START_HOUR,
      endHour: parsed.CROSSPOST_QUEUE_END_HOUR,
      timeZone: parsed.CROSSPOST_QUEUE_TIME_ZONE
    },
    holdNewPosts: parsed.CROSSPOST_HOLD_NEW_POSTS,
    instagram: {
      koToken: parsed.INSTAGRAM_KO_TOKEN,
      enToken: parsed.INSTAGRAM_EN_TOKEN,
      apiBase: parsed.INSTAGRAM_API_BASE.replace(/\/$/, ""),
      dryRun: parsed.CROSSPOST_DRY_RUN || parsed.INSTAGRAM_DRY_RUN === true,
      maxPerRun: parsed.INSTAGRAM_MAX_PER_RUN,
      fillQueue: parsed.INSTAGRAM_FILL_QUEUE,
      queueFirst: parsed.INSTAGRAM_QUEUE_FIRST,
      queue: {
        intervalHours: parsed.INSTAGRAM_QUEUE_INTERVAL_HOURS,
        startHour: parsed.INSTAGRAM_QUEUE_START_HOUR,
        endHour: parsed.INSTAGRAM_QUEUE_END_HOUR,
        timeZones: { ko: parsed.INSTAGRAM_QUEUE_TIME_ZONE_KO, en: parsed.INSTAGRAM_QUEUE_TIME_ZONE_EN }
      }
    },
    linkedin: {
      token: parsed.LINKEDIN_TOKEN,
      organizationId: parsed.LINKEDIN_ORGANIZATION_ID,
      apiBase: parsed.LINKEDIN_API_BASE.replace(/\/$/, ""),
      version: parsed.LINKEDIN_VERSION,
      dryRun: parsed.CROSSPOST_DRY_RUN || parsed.LINKEDIN_DRY_RUN === true,
      maxPerRun: parsed.LINKEDIN_MAX_PER_RUN,
      minAgeMinutes: parsed.LINKEDIN_MIN_AGE_MINUTES
    },
    stateFile: path.resolve(parsed.CROSSPOST_STATE_FILE),
    styleGuideFile: path.resolve(parsed.CROSSPOST_STYLE_GUIDE)
  };
}

export function requireValue<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new Error(`${name} is not set. See automation/threads-crosspost/README.md.`);
  }
  return value;
}
