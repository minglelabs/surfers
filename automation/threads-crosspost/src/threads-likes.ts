// The like count on a post's public embed page, the card other websites show.
// Not from the Threads API: its like counts have been far too low since mid-December 2026 (27 for 469 likes).

const UNITS: Record<string, number> = { K: 1_000, M: 1_000_000 };

export async function embedLikes(permalink: string, fetchImpl: typeof fetch = fetch): Promise<number> {
  const response = await fetchImpl(`${permalink.replace(/\/+$/, "")}/embed/`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`The embed page answered ${response.status}.`);
  return likesIn(await response.text());
}

/** Likes are the first count under the post. Without any like the number is left out. A quoted post comes with its own counts, above ours. */
export function likesIn(html: string): number {
  const likes = html.split('class="ActionBarContainer"').slice(1).at(-1)?.split('class="ActionBarIcon"')[1];
  if (likes === undefined) throw new Error("The embed page shows no counts.");
  const shown = /class="ActionBarCount">([^<]*)</.exec(likes)?.[1]?.trim();
  if (!shown) return 0;
  const [, digits, unit] = /^([\d.,]+)\s*([KM])?$/.exec(shown) ?? [];
  if (!digits) throw new Error(`The embed page shows an unknown count: ${shown.slice(0, 20)}`);
  return Math.round(Number(digits.replace(/,/g, "")) * (UNITS[unit ?? ""] ?? 1));
}
