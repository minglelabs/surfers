// Threads counts text posts against a 500-character limit, and "emojis are counted
// as the number of UTF-8 bytes" (Threads API docs, Posts > Limitations). We count
// one per grapheme, except emoji graphemes, which count as their UTF-8 byte length.

export const THREADS_TEXT_LIMIT = 500;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;

export function threadsLength(text: string): number {
  let total = 0;
  for (const { segment } of graphemes.segment(text)) {
    total += EMOJI.test(segment) ? Buffer.byteLength(segment, "utf8") : 1;
  }
  return total;
}

export function containsHangul(text: string): boolean {
  return HANGUL.test(text);
}

const URL_WITH_SCHEME = /https?:\/\/[^\s<>"')\]]+/gi;
// Bare domains such as "whyileftgoogle.ai" or "openai.com/blog", limited to common TLDs
// so that words like "Node.js" are not mistaken for links.
const BARE_DOMAIN =
  /(?<![@\w.\/-])(?:[a-z0-9-]+\.)+(?:ai|com|net|org|io|dev|co|kr|app|me|so|xyz|gg|tv|ly|page|site|news|blog)(?:\/[^\s<>"')\]]*)?/gi;

/** Links that must survive localization verbatim. Trailing punctuation is trimmed. */
export function extractLinks(text: string): string[] {
  const found = new Set<string>();
  const withScheme = text.match(URL_WITH_SCHEME) ?? [];
  for (const url of withScheme) {
    found.add(trimTrailingPunctuation(url));
  }
  const withoutSchemes = text.replace(URL_WITH_SCHEME, " ");
  for (const domain of withoutSchemes.match(BARE_DOMAIN) ?? []) {
    found.add(trimTrailingPunctuation(domain));
  }
  return [...found];
}

function trimTrailingPunctuation(value: string): string {
  return value.replace(/[.,!?;:]+$/, "");
}

/** Trims and collapses runs of blank lines the way Threads would display them anyway. */
export function normalizePostText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
