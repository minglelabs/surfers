# Threads 한→영 자동 크로스포스트

@surfers.ai에 한국어 글을 올리면 영어 계정에 **영어 글 1개**로 자동으로 올려줍니다.

- **무조건 1개 글.** 500자를 넘거나 2개로 쪼개지는 일은 없습니다. 목표 길이는 450자입니다. 넘치면 Claude에게 글자 수를 알려주고 다시 줄이게 하며, 최대 3번까지 고칩니다. 그래도 안 되면 올리지 않고 실패로 남깁니다. 이때 GitHub Actions 실패 메일이 옵니다.
- **번역이 아니라 현지화.** 영어권 AI 계정이 처음부터 쓴 것처럼 훅을 다시 짭니다. ㄷㄷ, ;; 같은 한국식 말투는 빼고, 배경 설명은 줄여서 길이를 맞춥니다. 숫자·이름·링크는 그대로 둡니다.
- **안 올리는 글.** Surfers 모집, 팔로워 기념처럼 계정 자체 이야기와 한국인만 이해하는 글은 건너뜁니다.
- **미디어.** 사진, 영상, 캐러셀은 그대로 붙입니다. 인용한 글이 내가 이미 크로스포스트한 글이면 그 영어판을 인용합니다.
- **타이밍.** 오타를 고칠 시간으로 15분을 기다린 뒤 올립니다. GitHub 스케줄이 10분 간격이라, 보통 15~30분 뒤에 영어 글이 올라갑니다.

말투나 기준은 [`prompts/style-guide.md`](prompts/style-guide.md)에서 바꿉니다. 예시를 바꾸거나 추가하는 게 가장 효과가 큽니다. 영어 예시는 450자 이하로 써야 하며, 테스트가 이를 검사합니다.

## 처음 설정 (한 번만)

### 1. Meta 앱과 토큰

1. [developers.facebook.com](https://developers.facebook.com/apps)에서 앱 만들기 → 사용 사례 **"Threads API 액세스"** 선택.
2. 권한에 `threads_basic`, `threads_content_publish`를 추가합니다.
3. **앱 역할 → 역할 → Threads 테스터**에 두 계정(@surfers.ai, 영어 계정)을 추가합니다. 그다음 각 계정의 Threads 앱 **설정 → 계정 → 웹사이트 권한**에서 초대를 수락합니다. 앱 검수 없이 테스터 계정으로 바로 쓸 수 있습니다.
4. 대시보드의 토큰 생성기나 Graph API 탐색기에서 계정별 사용자 토큰을 만듭니다. 1시간짜리 토큰이면 60일 토큰으로 바꿉니다. `.env`에 `THREADS_APP_SECRET`을 넣은 뒤 실행하세요:

```bash
cd automation/threads-crosspost && pnpm install
```

```bash
pnpm token:exchange --token <1시간짜리 토큰>
```

5. `.env`에 `THREADS_KO_TOKEN`, `THREADS_EN_TOKEN`을 넣고 확인합니다. 두 계정 아이디가 맞게 나오면 됩니다:

```bash
pnpm token:check
```

### 2. GitHub에 비밀값 넣기

저장소가 **공개**라서 토큰은 절대 파일에 넣지 말고 Secrets에만 넣습니다. 각 명령은 값을 물어봅니다.

```bash
gh secret set THREADS_KO_TOKEN --repo minglelabs/surfers
```

```bash
gh secret set THREADS_EN_TOKEN --repo minglelabs/surfers
```

```bash
gh secret set ANTHROPIC_API_KEY --repo minglelabs/surfers
```

```bash
gh secret set THREADS_SECRETS_ADMIN_TOKEN --repo minglelabs/surfers
```

- `ANTHROPIC_API_KEY`: [platform.claude.com/settings/keys](https://platform.claude.com/settings/keys)에서 만듭니다.
- `THREADS_SECRETS_ADMIN_TOKEN`: 매주 토큰을 연장해서 Secrets에 다시 저장하는 데 씁니다. GitHub **fine-grained token**을 만들고, 이 저장소만 고른 뒤 권한은 **Secrets: Read and write**만 줍니다. 없으면 60일 뒤 토큰이 만료됩니다.

### 3. 켜기 (처음엔 미리보기 모드)

```bash
gh variable set THREADS_CROSSPOST_ENABLED --body true --repo minglelabs/surfers
```

```bash
gh variable set THREADS_CROSSPOST_DRY_RUN --body true --repo minglelabs/surfers
```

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
- 실패한 글은 다음 실행에서 한 번 더 시도하고, 그래도 안 되면 포기합니다(`gave_up`). 직접 올리면 됩니다.
- 저장소에 60일간 활동이 없으면 GitHub가 스케줄 실행을 끌 수 있습니다. 그러면 Actions 탭에서 다시 켜세요.
- 기본 모델은 `claude-opus-5-5`입니다. 정책상 거절되는 글이면 API가 같은 호출 안에서 기본 대체 모델로 다시 시도합니다(`fallbacks: "default"`).
