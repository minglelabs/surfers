// Hands finished Shorts from the Mac, where they are made, to the crosspost run on GitHub, which posts
// them on Instagram: one release asset per Threads post, named after the post and deleted once posted.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const RELEASE_TAG = "surfers-shorts";

export const shortAssetName = (postId: string) => `${postId}.mp4`;

const gh = async (args: string[]) => (await exec("gh", args, { encoding: "utf8" })).stdout;

/** Uploads a finished Short, replacing an earlier copy. */
export async function shareShort(repo: string, postId: string, file: string): Promise<void> {
  await gh(["release", "view", RELEASE_TAG, "--repo", repo]).catch(() =>
    gh(["release", "create", RELEASE_TAG, "--repo", repo, "--prerelease", "--title", "Shorts for Instagram (temporary)", "--notes", "Edited videos on their way to Instagram. Each is deleted once it is posted."])
  );
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "short-"));
  try {
    const named = path.join(dir, shortAssetName(postId));
    await fs.copyFile(file, named);
    await gh(["release", "upload", RELEASE_TAG, named, "--repo", repo, "--clobber"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Links of the Shorts that are ready, by Threads post id. */
export async function sharedShorts(repo: string): Promise<Map<string, string>> {
  let raw: string;
  try {
    raw = await gh(["release", "view", RELEASE_TAG, "--repo", repo, "--json", "assets"]);
  } catch (error) {
    // Before the Mac has shared anything there is no release.
    if (/release not found/i.test(String((error as { stderr?: string }).stderr))) return new Map();
    throw error;
  }
  const { assets } = JSON.parse(raw) as { assets: Array<{ name: string; state?: string; url: string }> };
  return new Map(
    assets
      .filter((asset) => asset.name.endsWith(".mp4") && (asset.state ?? "uploaded") === "uploaded")
      .map((asset) => [asset.name.slice(0, -4), asset.url])
  );
}

export async function dropSharedShort(repo: string, postId: string): Promise<void> {
  await gh(["release", "delete-asset", RELEASE_TAG, shortAssetName(postId), "--repo", repo, "--yes"]);
}
