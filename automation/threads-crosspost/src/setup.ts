// One-time setup: asks for the tokens (input is hidden), checks each one, stores them as
// GitHub repository secrets with the gh CLI, and turns the crosspost on in preview mode.
// Values go to `gh secret set` over stdin, so they never appear in arguments or logs.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import readline from "node:readline";
import { Writable } from "node:stream";
import Anthropic from "@anthropic-ai/sdk";
import { exchangeForLongLivedToken, ThreadsClient } from "./threads-api.js";

const muted = new Writable({
  write(_chunk, _encoding, callback) {
    callback();
  }
});

async function ask(question: string, options: { hidden?: boolean } = {}): Promise<string> {
  // A visible prompt goes through rl.question: in terminal mode readline redraws the line and
  // would wipe text written before it. A hidden prompt is written first, since its output is muted.
  if (options.hidden) process.stdout.write(question);
  const rl = readline.createInterface({
    input: process.stdin,
    output: options.hidden ? muted : process.stdout,
    terminal: true
  });
  const answer = await new Promise<string>((resolve) => rl.question(options.hidden ? "" : question, resolve));
  rl.close();
  if (options.hidden) process.stdout.write("\n");
  return answer.trim();
}

function gh(args: string[], input?: string): string {
  const result = spawnSync("gh", args, { input, encoding: "utf8" });
  if (result.error) throw new Error("gh CLI를 찾을 수 없습니다. `brew install gh` 후 `gh auth login` 하세요.");
  if (result.status !== 0) throw new Error(`gh ${args[0]} ${args[1] ?? ""} 실패: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

async function askThreadsToken(label: string, appSecret: string | undefined): Promise<{ token: string; username: string }> {
  for (;;) {
    let token = await ask(`${label} Threads 토큰 붙여넣기: `, { hidden: true });
    if (!token) continue;
    if (appSecret) {
      // A 1-hour token becomes a 60-day one; a token that is already long-lived fails here and is kept.
      token = await exchangeForLongLivedToken(token, appSecret).then(
        (result) => result.access_token,
        () => token
      );
    }
    try {
      const me = await new ThreadsClient(token).me();
      return { token, username: me.username ?? me.id };
    } catch (error) {
      console.log(`  ✗ 토큰이 안 먹힙니다: ${error instanceof Error ? error.message : error}. 다시 붙여넣어 주세요.`);
    }
  }
}

async function main(): Promise<void> {
  const repo = process.env.CROSSPOST_REPO ?? gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  console.log(`저장소: ${repo}\n입력한 값은 화면에 안 보입니다. 붙여넣고 Enter 치면 됩니다.\n`);

  let anthropicKey: string;
  for (;;) {
    anthropicKey = await ask("1) Claude API 키 (sk-ant-...): ", { hidden: true });
    try {
      await new Anthropic({ apiKey: anthropicKey, maxRetries: 1 }).models.list({ limit: 1 });
      console.log("  ✓ Claude 키 확인");
      break;
    } catch (error) {
      console.log(`  ✗ 키가 안 먹힙니다 (${error instanceof Anthropic.APIError ? error.status : "연결 실패"}). 다시 붙여넣어 주세요.`);
    }
  }

  // The dashboard's token generator already gives 60-day tokens. A 1-hour token is exchanged
  // only when THREADS_APP_SECRET is set in the environment.
  const appSecret = process.env.THREADS_APP_SECRET || undefined;

  const ko = await askThreadsToken("2) 한국어 계정(@surfers.ai)", appSecret);
  console.log(`  ✓ @${ko.username}`);
  const en = await askThreadsToken("3) 영어 계정(@surfers.ai.global)", appSecret);
  console.log(`  ✓ @${en.username}`);
  if (ko.username === en.username) {
    throw new Error("두 토큰이 같은 계정입니다. 한국어·영어 계정 토큰을 각각 넣어주세요.");
  }
  const confirm = await ask(`  @${ko.username} 글을 영어로 바꿔 @${en.username}에 올립니다. 맞나요? (y/N) `);
  if (confirm.toLowerCase() !== "y") throw new Error("취소했습니다. 순서를 바꿔 다시 실행하세요.");

  const secrets: Array<[string, string]> = [
    ["THREADS_KO_TOKEN", ko.token],
    ["THREADS_EN_TOKEN", en.token],
    ["ANTHROPIC_API_KEY", anthropicKey],
    // Encrypts the refreshed Threads tokens kept in the state branch (see tokens.ts).
    ["CROSSPOST_STATE_KEY", crypto.randomBytes(32).toString("base64")]
  ];
  for (const [name, value] of secrets) {
    gh(["secret", "set", name, "--repo", repo], value);
  }
  gh(["variable", "set", "THREADS_CROSSPOST_DRY_RUN", "--body", "true", "--repo", repo]);
  gh(["variable", "set", "THREADS_CROSSPOST_ENABLED", "--body", "true", "--repo", repo]);
  gh(["workflow", "run", "threads-crosspost.yml", "--repo", repo]);

  console.log(`
✓ 저장 완료. 미리보기 모드로 켰습니다(아직 아무것도 안 올립니다).
  지금부터 쓰는 한국어 글의 영어 초안이 여기 쌓입니다:
  https://github.com/${repo}/actions/workflows/threads-crosspost.yml
  괜찮으면 실제 게시로 전환:
  gh variable set THREADS_CROSSPOST_DRY_RUN --body false --repo ${repo}`);
}

main().catch((error: unknown) => {
  console.error(`\n✗ ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
