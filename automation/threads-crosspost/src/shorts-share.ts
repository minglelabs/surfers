// Hands finished Shorts from the Mac, where they are made, to the crosspost run on GitHub, which posts
// them on Instagram: a video and its cover per Threads post, named after the post and deleted once posted.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const RELEASE_TAG = "surfers-shorts";

export type SharedShort = { video: string; cover?: string | undefined };

const videoName = (postId: string) => `${postId}.mp4`;
const coverName = (postId: string) => `${postId}.jpg`;

const gh = async (args: string[]) => (await exec("gh", args, { encoding: "utf8" })).stdout;

/** Uploads a finished Short and its cover, replacing an earlier copy. */
export async function shareShort(repo: string, postId: string, file: string, cover?: string | undefined): Promise<void> {
  await gh(["release", "view", RELEASE_TAG, "--repo", repo]).catch(() =>
    gh(["release", "create", RELEASE_TAG, "--repo", repo, "--prerelease", "--title", "Shorts for Instagram (temporary)", "--notes", "Edited videos on their way to Instagram. Each is deleted once it is posted."])
  );
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "short-"));
  try {
    // The video last: once it is there, the pair counts as ready.
    for (const [from, name] of [...(cover ? [[cover, coverName(postId)] as const] : []), [file, videoName(postId)] as const]) {
      const named = path.join(dir, name);
      await fs.copyFile(from, named);
      await gh(["release", "upload", RELEASE_TAG, named, "--repo", repo, "--clobber"]);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Links of the Shorts that are ready, by Threads post id. */
export async function sharedShorts(repo: string): Promise<Map<string, SharedShort>> {
  let raw: string;
  try {
    raw = await gh(["release", "view", RELEASE_TAG, "--repo", repo, "--json", "assets"]);
  } catch (error) {
    // Before the Mac has shared anything there is no release.
    if (/release not found/i.test(String((error as { stderr?: string }).stderr))) return new Map();
    throw error;
  }
  return pairShorts((JSON.parse(raw) as { assets: Asset[] }).assets);
}

type Asset = { name: string; state?: string; url: string };

export function pairShorts(assets: Asset[]): Map<string, SharedShort> {
  const links = new Map(assets.filter((asset) => (asset.state ?? "uploaded") === "uploaded").map((asset) => [asset.name, asset.url]));
  return new Map(
    [...links]
      .filter(([name]) => name.endsWith(".mp4"))
      .map(([name, video]) => [name.slice(0, -4), { video, cover: links.get(coverName(name.slice(0, -4))) }])
  );
}

export async function dropSharedShort(repo: string, postId: string, short: SharedShort): Promise<void> {
  for (const name of [videoName(postId), ...(short.cover ? [coverName(postId)] : [])]) {
    await gh(["release", "delete-asset", RELEASE_TAG, name, "--repo", repo, "--yes"]);
  }
}
