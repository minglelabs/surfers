// A GitHub prerelease used as a shelf: the Mac leaves files on it for the crosspost run on GitHub, which
// takes them off once they are posted. Threads and Instagram can fetch pictures and videos straight from it.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const gh = async (args: string[]) => (await exec("gh", args, { encoding: "utf8" })).stdout;

export type Asset = { name: string; state?: string; url: string };

export class ReleaseShelf {
  constructor(
    private readonly repo: string,
    private readonly tag: string,
    private readonly title: string,
    private readonly notes: string
  ) {}

  /** Puts files on the shelf in the given order, replacing earlier copies. */
  async put(files: Array<{ file: string; name: string }>): Promise<void> {
    await gh(["release", "view", this.tag, "--repo", this.repo]).catch(() =>
      gh(["release", "create", this.tag, "--repo", this.repo, "--prerelease", "--title", this.title, "--notes", this.notes])
    );
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "shelf-"));
    try {
      for (const { file, name } of files) {
        const named = path.join(dir, name);
        await fs.copyFile(file, named);
        await gh(["release", "upload", this.tag, named, "--repo", this.repo, "--clobber"]);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  async list(): Promise<Asset[]> {
    try {
      return (JSON.parse(await gh(["release", "view", this.tag, "--repo", this.repo, "--json", "assets"])) as { assets: Asset[] }).assets;
    } catch (error) {
      // Before the Mac has left anything there is no release.
      if (/release not found/i.test(String((error as { stderr?: string }).stderr))) return [];
      throw error;
    }
  }

  async remove(names: string[]): Promise<void> {
    for (const name of names) await gh(["release", "delete-asset", this.tag, name, "--repo", this.repo, "--yes"]);
  }
}

/** Links of the files that finished uploading, by name. */
export function assetLinks(assets: Asset[]): Map<string, string> {
  return new Map(assets.filter((asset) => (asset.state ?? "uploaded") === "uploaded").map((asset) => [asset.name, asset.url]));
}
