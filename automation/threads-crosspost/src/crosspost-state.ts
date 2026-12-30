// The crosspost run's state file, read by the jobs on the owner's Mac.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CrosspostState } from "./state.js";

const exec = promisify(execFile);
export const REPO = process.env.CROSSPOST_REPO ?? "minglelabs/surfers";

/** Through the API: the public copy of the file can be five minutes old. */
export async function loadCrosspostState(): Promise<Partial<CrosspostState>> {
  const { stdout } = await exec(
    "gh",
    ["api", `repos/${REPO}/contents/state.json?ref=threads-crosspost-state`, "-H", "Accept: application/vnd.github.raw"],
    { encoding: "utf8", maxBuffer: 100 * 1024 * 1024 }
  );
  return JSON.parse(stdout) as Partial<CrosspostState>;
}
