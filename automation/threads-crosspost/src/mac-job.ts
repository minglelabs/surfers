// What the jobs on the owner's Mac share: their folder, notifications, and running in the background.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const HOME = process.env.SURFERS_YOUTUBE_HOME ?? path.join(os.homedir(), ".surfers-youtube");
export const inHome = (name: string) => path.join(HOME, name);

export async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Written whole and readable by the owner only: one of these files holds the YouTube sign-in. */
export async function writePrivate(file: string, value: string): Promise<void> {
  await fs.mkdir(HOME, { recursive: true, mode: 0o700 });
  await fs.writeFile(`${file}.tmp`, value, { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

export async function notify(title: string, message: string): Promise<void> {
  // The text is passed as an argument, so nothing in it can run as a script.
  const script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
  await exec("osascript", ["-e", script, title, message]).catch(() => undefined);
}

const plistOf = (label: string) => path.join(os.homedir(), "Library/LaunchAgents", `${label}.plist`);
const domain = `gui/${process.getuid?.()}`;
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** Copies this package to the home folder, so switching branches or deleting a worktree does not stop the job. */
export async function installJob(job: { label: string; script: string; everySeconds: number; log: string }): Promise<void> {
  const app = inHome("app");
  await fs.mkdir(app, { recursive: true });
  for (const name of ["src", "prompts", "package.json", "pnpm-lock.yaml", "tsconfig.json"]) {
    await fs.cp(name, path.join(app, name), { recursive: true, force: true });
  }
  await exec("pnpm", ["install", "--frozen-lockfile", "--ignore-workspace"], { cwd: app });
  // caffeinate: the Mac does not doze off halfway through.
  const args = ["/usr/bin/caffeinate", "-i", process.execPath, path.join(app, "node_modules/tsx/dist/cli.mjs"), path.join(app, "src", job.script), "run"];
  const log = inHome(job.log);
  await fs.writeFile(
    plistOf(job.label),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${job.label}</string>
  <key>ProgramArguments</key>
  <array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${xml(app)}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(os.homedir())}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${job.everySeconds}</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`
  );
  await exec("launchctl", ["bootout", `${domain}/${job.label}`]).catch(() => undefined);
  await exec("launchctl", ["bootstrap", domain, plistOf(job.label)]);
  console.log(`Runs every ${job.everySeconds / 60} minutes. Log: ${log}`);
}

export async function removeJob(label: string): Promise<void> {
  await exec("launchctl", ["bootout", `${domain}/${label}`]).catch(() => undefined);
  await fs.rm(plistOf(label), { force: true });
  console.log("No longer runs in the background.");
}
