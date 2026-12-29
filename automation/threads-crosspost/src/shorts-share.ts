// Hands finished Shorts from the Mac, where they are made, to the crosspost run on GitHub, which posts
// them on Instagram: a video and its cover per Threads post, named after the post and deleted once posted.

import { assetLinks, ReleaseShelf, type Asset } from "./release-shelf.js";

export type SharedShort = { video: string; cover?: string | undefined };

const videoName = (postId: string) => `${postId}.mp4`;
const coverName = (postId: string) => `${postId}.jpg`;

const shelf = (repo: string) =>
  new ReleaseShelf(repo, "surfers-shorts", "Shorts for Instagram (temporary)", "Edited videos on their way to Instagram. Each is deleted once it is posted.");

/** Uploads a finished Short and its cover, replacing an earlier copy. */
export async function shareShort(repo: string, postId: string, file: string, cover?: string | undefined): Promise<void> {
  // The video last: once it is there, the pair counts as ready.
  await shelf(repo).put([...(cover ? [{ file: cover, name: coverName(postId) }] : []), { file, name: videoName(postId) }]);
}

/** Links of the Shorts that are ready, by Threads post id. */
export async function sharedShorts(repo: string): Promise<Map<string, SharedShort>> {
  return pairShorts(await shelf(repo).list());
}

export function pairShorts(assets: Asset[]): Map<string, SharedShort> {
  const links = assetLinks(assets);
  return new Map(
    [...links]
      .filter(([name]) => name.endsWith(".mp4"))
      .map(([name, video]) => [name.slice(0, -4), { video, cover: links.get(coverName(name.slice(0, -4))) }])
  );
}

export async function dropSharedShort(repo: string, postId: string, short: SharedShort): Promise<void> {
  await shelf(repo).remove([videoName(postId), ...(short.cover ? [coverName(postId)] : [])]);
}
