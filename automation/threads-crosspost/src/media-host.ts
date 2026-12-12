// Copies media to a GitHub release asset so Threads can fetch it. Threads rejects its own CDN
// URLs for video, but accepts the same file from github.com. The copies are deleted after the run.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const RELEASE_TAG = "threads-crosspost-media";

export type MediaHost = {
  rehost(url: string): Promise<string>;
  cleanup(): Promise<void>;
};

function gh(args: string[]): { ok: boolean; stderr: string } {
  const result = spawnSync("gh", args, { encoding: "utf8" });
  return { ok: result.status === 0, stderr: result.stderr ?? "" };
}

const EXTENSIONS: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/heic": ".heic"
};

/** A host backed by a prerelease of `repo`; undefined outside GitHub Actions. */
export function githubReleaseHost(repo: string | undefined): MediaHost | undefined {
  if (!repo || !process.env.GH_TOKEN) return undefined;
  const uploaded: string[] = [];
  let releaseReady = false;

  return {
    async rehost(url) {
      if (!releaseReady) {
        if (!gh(["release", "view", RELEASE_TAG, "--repo", repo]).ok) {
          const created = gh(["release", "create", RELEASE_TAG, "--repo", repo, "--prerelease", "--title", "Threads crosspost media (temporary)", "--notes", "Temporary copies of media for the Threads cross-post. Deleted after each run."]);
          if (!created.ok) throw new Error(`Could not create the media release: ${created.stderr.trim()}`);
        }
        releaseReady = true;
      }
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Could not download the media (${response.status}).`);
      const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
      const name = `${crypto.randomUUID()}${EXTENSIONS[type] ?? ""}`;
      const file = path.join(os.tmpdir(), name);
      await fs.writeFile(file, Buffer.from(await response.arrayBuffer()));
      const upload = gh(["release", "upload", RELEASE_TAG, file, "--repo", repo, "--clobber"]);
      await fs.rm(file, { force: true });
      if (!upload.ok) throw new Error(`Could not upload the media copy: ${upload.stderr.trim()}`);
      uploaded.push(name);
      return `https://github.com/${repo}/releases/download/${RELEASE_TAG}/${name}`;
    },
    async cleanup() {
      for (const name of uploaded.splice(0)) {
        gh(["release", "delete-asset", RELEASE_TAG, name, "--repo", repo, "--yes"]);
      }
    }
  };
}
