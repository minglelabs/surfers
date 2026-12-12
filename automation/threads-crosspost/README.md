# Threads 한→영 자동 크로스포스트

@surfers.ai에 한국어 글을 올리면 영어 계정에 **영어 글 1개**로 자동으로 올려줍니다.

- **무조건 1개 글.** 500자를 넘거나 2개로 쪼개지는 일은 없습니다. 목표 길이는 450자입니다. 넘치면 Claude에게 글자 수를 알려주고 다시 줄이게 하며, 최대 3번까지 고칩니다. 그래도 안 되면 올리지 않고 실패로 남깁니다. 이때 GitHub Actions 실패 메일이 옵니다.
- **번역이 아니라 현지화.** 영어권 AI 계정이 처음부터 쓴 것처럼 훅을 다시 짭니다. ㄷㄷ, ;; 같은 한국식 말투는 빼고, 배경 설명은 줄여서 길이를 맞춥니다. 숫자·이름·링크는 그대로 둡니다.
- **미국 낮 시간에만 게시.** 새 글도 미국 동부 오전 9시~오후 8시에만 영어로 올라갑니다. 그 밖의 시간에 올린 한국어 글(예: 한국 시간 저녁 6시 = 미국 동부 새벽 4~5시)은 기다렸다가 오전 9시 이후 첫 실행에서 오래된 글부터 올라갑니다. 시간대는 대기열과 같은 `CROSSPOST_QUEUE_*` 설정을 쓰고, `CROSSPOST_HOLD_NEW_POSTS=false`면 예전처럼 바로 올립니다.
- **안 올리는 글.** Surfers 모집, 팔로워 기념처럼 계정 자체 이야기와 한국인만 이해하는 글은 건너뜁니다.
- **미디어.** 사진, 영상, 캐러셀은 그대로 붙입니다. 인용한 글이 내가 이미 크로스포스트한 글이면 그 영어판을 인용합니다.
- **골라서 올리기.** Actions → Threads crosspost → Run workflow에서
  - `post`: 글 링크·본문 일부(쉼표로 여러 개)를 넣으면 그 글들만 올립니다(최근 7일, 설정 전 글도 가능).
  - `min_likes`: 숫자를 넣으면 최근 24시간(`hours`로 변경 가능) 글 중 좋아요가 그 이상인 글을 전부 올립니다.
  - 이렇게 고른 글은 규칙상 건너뛰지 않고, 이미 올린 글은 다시 올리지 않습니다.
- **과거 인기 글 예약 게시.** Run workflow의 `queue_min_likes`에 숫자를 넣으면 지금까지 쓴 글 중 좋아요가 그 이상이고 아직 안 올린 글을 대기열에 넣습니다(좋아요 많은 순). 대기열은 3시간마다 하나씩, 미국 동부 오전 9시~오후 8시에만(하루 4개) 올라갑니다. 이미 지난 소식(루머·속보 등)은 AI가 건너뛰고 다음 글을 올립니다. 미리보기 모드에서는 대기열을 쓰지 않습니다.
- **글로벌 계정 인기 글 재게시.** `queue_global_min_likes`에 숫자를 넣으면 글로벌 계정이 예전에 직접 올린 글(이 시스템이 올린 번역 글 제외) 중 좋아요가 그 이상인 글을 대기열에 넣어, 새 글로 다시 올립니다. 대기열에서는 한국어 번역 글과 번갈아 나갑니다.
- **짤 속 한글.** 사진(캐러셀 포함)에 읽어야 하는 한글(자막·제목·말풍선 등)이 있으면 Claude가 영어 문구를 정하고, 집 윈도우 PC의 ChatGPT 풀(`chatgpt-pool.minglelabs.app`, Secret `CHATGPT_POOL_KEY`)이 영어로 다시 그려 올립니다. 풀이 꺼져 있거나 실패하면 원본 이미지로 올립니다. 영상 속 한글은 그대로입니다.
- **사진·영상.** Threads가 원본 미디어 주소를 거부하면, 이 저장소의 임시 릴리스(`threads-crosspost-media`)에 복사해 다시 올리고 실행이 끝나면 지웁니다.
- **타이밍.** 올린 지 1분 지난 글부터 가져갑니다. 10분마다 실행되니 보통 10분 안팎 뒤에 영어 글이 올라갑니다. GitHub 자체 스케줄(cron)이 이 저장소에서 한 번도 돌지 않아서, `Threads crosspost ticker` 워크플로가 계속 켜진 채 10분마다 실행을 걸고 6시간마다 다음 ticker에게 넘깁니다. 멈추려면 Actions에서 ticker 워크플로를 Disable 하고 실행 중인 것을 취소하세요. 다시 켜려면 Enable 후 Run workflow.

말투나 기준은 [`prompts/style-guide.md`](prompts/style-guide.md)에서 바꿉니다. 예시를 바꾸거나 추가하는 게 가장 효과가 큽니다. 영어 예시는 450자 이하로 써야 하며, 테스트가 이를 검사합니다.

## 처음 설정 (한 번만)

### 1. Meta 앱 (한 번만)

1. [developers.facebook.com](https://developers.facebook.com/apps)에서 앱을 만들고, 사용 사례는 **"Threads API 액세스"**를 고릅니다. 권한은 `threads_basic`, `threads_content_publish`입니다.
2. **앱 역할 → Threads 테스터**에 두 계정(@surfers.ai, 영어 계정)을 추가합니다. 각 계정의 Threads **설정 → 계정 → 웹사이트 권한**에서 초대를 수락합니다. 앱 검수는 필요 없습니다.
3. 사용 사례 설정의 토큰 생성기에서 계정별 토큰을 만듭니다.

### 2. 명령 하나로 연결

```bash
cd ~/surfers && git pull && cd automation/threads-crosspost && pnpm install && pnpm run connect
```

순서대로 물어보는 값을 붙여넣으면 됩니다. 입력한 값은 화면에 안 보입니다.

- 한국어 계정 토큰, 영어 계정 토큰: Meta 앱(Surfers Crosspost) → 이용 사례 → Threads API → 설정 → **사용자 토큰 생성기**에서 계정별로 만듭니다(60일짜리). 계정 이름을 보여주고 방향이 맞는지 한 번 더 묻습니다.
- Claude API 키: [platform.claude.com/settings/keys](https://platform.claude.com/settings/keys)

값을 하나씩 확인한 뒤 GitHub Secrets에 저장합니다. 저장소가 공개라서 파일에는 남기지 않습니다. 그다음 **미리보기 모드로 켜고** 첫 실행을 시작합니다.

### 3. 실제 게시로 전환

미리보기 모드에서는 아무것도 올리지 않습니다. 한국어 글을 올리고 30분쯤 뒤 **Actions → Threads crosspost → 실행 요약**에서 영어 초안을 확인하세요. 마음에 들면 실제 게시로 바꿉니다:

```bash
gh variable set THREADS_CROSSPOST_DRY_RUN --body false --repo minglelabs/surfers
```

미리보기 때 초안을 만든 글은 나중에 실제 모드로 바꿔도 올라가지 않습니다. 켠 뒤에 새로 쓴 글부터 올라갑니다.

주제 태그를 붙이려면 `THREADS_CROSSPOST_TOPIC_TAG` 변수를 설정합니다(예: `AI`).

## 로컬에서 미리보기

Claude 로그인이 필요합니다(`brew install anthropics/tap/ant` 후 `ant auth login`, 또는 `.env`에 `ANTHROPIC_API_KEY`).

```bash
pnpm preview --text "한국어 글 내용"
```

```bash
pnpm preview --recent 5
```

`--recent`는 `THREADS_KO_TOKEN`으로 최근 글을 읽어 영어판만 보여주고, 아무것도 올리지 않습니다.

## 알아둘 것

- **Actions 로그는 공개입니다.** 영어 초안과 건너뛴 이유가 실행 요약에 보입니다. 토큰은 가려집니다.
- 처리 기록은 `threads-crosspost-state` 브랜치의 `state.json`에 남습니다. 같은 글이 두 번 올라가지 않게 막는 기록이니 지우지 마세요.
- Threads 토큰은 일주일마다 자동으로 60일씩 연장됩니다. 연장된 토큰은 `CROSSPOST_STATE_KEY`(연결 명령이 만든 무작위 키)로 암호화해서 같은 파일에 둡니다. 한 달 넘게 실행이 멈췄다가 토큰이 만료되면 `pnpm run connect`를 다시 실행하세요.
- 실패한 글은 다음 실행에서 한 번 더 시도하고, 그래도 안 되면 포기합니다(`gave_up`). 직접 올리면 됩니다.
- 저장소에 60일간 활동이 없으면 GitHub가 스케줄 실행을 끌 수 있습니다. 그러면 Actions 탭에서 다시 켜세요.
- 기본 모델은 `claude-opus-5-5`입니다. 정책상 거절되는 글이면 API가 같은 호출 안에서 기본 대체 모델로 다시 시도합니다(`fallbacks: "default"`).
