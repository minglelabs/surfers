// Text and placement of a vertical Short: what is read aloud, how lines break, and where they go.
// Vertical positions are fractions of the screen height (0 = top).

export type VideoShape = { width: number; height: number; duration: number };

/** YouTube treats vertical videos up to 3 minutes as Shorts; stay a little under. */
export const MAX_SECONDS = 175;
/** Pause between two narration lines. */
export const LINE_GAP = 0.35;

export const TITLE_SIZE = 0.95;
export const CAPTION_SIZE = 0.62;
const TITLE_CHARS = 12;
const CAPTION_CHARS = 18;
/** Height of one text line as a fraction of a 9:16 screen, per unit of size. */
const LINE_HEIGHT = 0.056;

/** The post as it is read aloud, one line per item. Links, emoji and Threads-only lines are left out. */
export function narrationLines(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => !/팔로우하고 매일 AI|^\s*👇\s*$/.test(line))
    .map((line) =>
      line
        .replace(/https?:\/\/\S+/g, "")
        .replace(/\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u{FE0F}\u{200D}\u{20E3}]/gu, "")
        .replace(/ㄷ{2,}|ㅋ{2,}|ㅎ{2,}|ㅠ+|ㅜ+|;{2,}/g, "")
        .replace(/^\s*[-•·*]\s+/, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter((line) => /[\p{L}\p{N}]/u.test(line));
}

/** Breaks a line at spaces so no row is longer than `max` characters. */
export function wrap(text: string, max: number): string[] {
  const rows: string[] = [];
  for (const word of text.split(" ")) {
    const last = rows.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= max) rows[rows.length - 1] = `${last} ${word}`;
    else rows.push(word);
  }
  return rows.flatMap((row) => (row.length > max * 1.3 ? (row.match(new RegExp(`.{1,${max}}`, "gu")) ?? [row]) : [row]));
}

export type Caption = { start: number; duration: number; text: string; rows: number };

/** The suggested line breaks, as long as they change nothing but the spaces and every row fits. */
export function phraseRows(line: string, suggested: string[] | undefined): string[] {
  const rows = (suggested ?? []).map((row) => row.replace(/\s+/g, " ").trim()).filter(Boolean);
  const same = rows.join("").replace(/\s/g, "") === line.replace(/\s/g, "");
  return same && rows.every((row) => row.length <= CAPTION_CHARS + 2) ? rows : wrap(line, CAPTION_CHARS);
}

/** One narration line on screen while it is read: at most `maxRows` rows at a time, timed by their length. */
export function captionsFor(line: string, start: number, duration: number, suggested?: string[], maxRows = 2): Caption[] {
  const rows = phraseRows(line, suggested);
  // Four rows read better as 2 + 2 than as 3 + 1.
  const count = Math.ceil(rows.length / maxRows);
  const pages = Array.from({ length: count }, (_, i) =>
    rows.slice(Math.ceil((i * rows.length) / count), Math.ceil(((i + 1) * rows.length) / count))
  );
  const total = rows.join("").length;
  let at = start;
  return pages.map((page) => {
    const length = (duration * page.join("").length) / total;
    const caption = { start: at, duration: length, text: page.join("\n"), rows: page.length };
    at += length;
    return caption;
  });
}

export function titleRows(title: string): string[] {
  return wrap(title.replace(/\s+/g, " ").trim(), TITLE_CHARS).slice(0, 3);
}

export type Layout = {
  titleY: number;
  subtitleY: number;
  captionY(rows: number): number;
  /** The text lies on the picture (no empty space above it) and needs a background. */
  overlay: boolean;
};

/** Three caption rows where they fit under the title, otherwise two. */
export function captionRoom(shape: { width: number; height: number }, titleRowCount: number): number {
  const top = (1 - Math.min(1, (9 / 16) * (shape.height / shape.width))) / 2;
  return top - 0.05 >= LINE_HEIGHT * (titleRowCount * TITLE_SIZE + 3 * CAPTION_SIZE) ? 3 : 2;
}

/** Text goes in the empty space right above the video; a tall video fills the screen, so there it goes on top. */
export function layoutFor(shape: { width: number; height: number }, titleRowCount: number, captionRows = 2): Layout {
  const videoHeight = Math.min(1, (9 / 16) * (shape.height / shape.width));
  const top = (1 - videoHeight) / 2;
  if (top < 0.2) {
    return { titleY: 0.14, subtitleY: 0.7, captionY: () => 0.7, overlay: true };
  }
  const captionTop = top - 0.012 - Math.max(2, captionRows) * LINE_HEIGHT * CAPTION_SIZE;
  const titleHalf = (titleRowCount * LINE_HEIGHT * TITLE_SIZE) / 2;
  return {
    titleY: Math.max(titleHalf + 0.02, captionTop - 0.02 - titleHalf),
    subtitleY: top - 0.044,
    captionY: (rows) => top - 0.012 - (rows * LINE_HEIGHT * CAPTION_SIZE) / 2,
    overlay: false
  };
}

export type Cue = { s: number; e: number; t: Record<string, string>; [key: string]: unknown };

/** How much of a talking video fits after the narration, ending where a sentence ends if it has to be cut. */
export function bodyLength(duration: number, introLength: number, cues: Cue[]): number {
  const room = MAX_SECONDS - introLength;
  if (duration <= room) return duration;
  const end = cues.map((cue) => cue.e).filter((e) => e <= room && e > room * 0.5).at(-1);
  return end !== undefined ? Math.min(room, end + 0.2) : room;
}

/** Keeps only narration that fits, whole lines at a time. */
export function fitNarration<T extends { duration: number }>(lines: T[], limit: number): T[] {
  let total = 0;
  return lines.filter((line) => {
    total += line.duration + LINE_GAP;
    return total <= limit;
  });
}

/** YouTube takes neither angle brackets nor more than 100 characters in a title. */
export function uploadTitle(title: string): string {
  const clean = title.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  return [...clean].slice(0, 100).join("");
}

export function uploadDescription(text: string, permalink: string): string {
  const body = [...text.replace(/[<>]/g, "").trim()].slice(0, 4500).join("");
  return `${body}\n\n원문: ${permalink}`;
}
