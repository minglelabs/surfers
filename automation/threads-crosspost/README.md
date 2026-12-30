# Threads 한→영 자동 크로스포스트

@surfers.ai에 한국어 글을 올리면 영어 계정에 **영어 글 1개**로 자동으로 올려줍니다.

- **무조건 1개 글.** 500자를 넘거나 2개로 쪼개지는 일은 없습니다. 목표 길이는 450자입니다. 넘치면 Claude에게 글자 수를 알려주고 다시 줄이게 하며, 최대 3번까지 고칩니다. 그래도 안 되면 올리지 않고 실패로 남깁니다. 이때 GitHub Actions 실패 메일이 옵니다.
- **영어는 맥의 Claude 앱이 씁니다.** API 키를 쓰지 않고, 맥에 로그인된 `claude` 앱(Claude 구독)으로 씁니다. GitHub 실행이 영어판이 필요한 글을 `state.json`에 적어 두면, 맥이 2분마다 확인해 영어판을 만들어 GitHub 릴리스 `surfers-english`에 올리고, 바로 다음 실행이 그걸 게시하고 지웁니다. 맥이 꺼져 있거나 구독 한도가 차면 글은 기다렸다가 풀린 뒤 올라갑니다. 한도를 넘겨 추가 요금이 붙는 사용으로 넘어가면 그 답은 버리고 초기화될 때까지 멈춥니다. 하루 넘게 밀린 글은 지난 소식이면 건너뜁니다.
- **번역이 아니라 현지화.** 영어권 AI 계정이 처음부터 쓴 것처럼 훅을 다시 짭니다. ㄷㄷ, ;; 같은 한국식 말투는 빼고, 배경 설명은 줄여서 길이를 맞춥니다. 숫자·이름·링크는 그대로 둡니다.
- **새 글은 바로 게시.** 한국어 글이 올라오면 다음 실행(10분 이내)이 맥에 영어판을 맡기고, 몇 분 안에 영어로 올라갑니다. `CROSSPOST_HOLD_NEW_POSTS=true`로 두면 새 글도 대기열처럼 미국 동부 오전 9시~오후 8시에만 올라갑니다.
- **안 올리는 글.** Surfers 모집, 팔로워 기념처럼 계정 자체 이야기와 한국인만 이해하는 글은 건너뜁니다.
- **미디어.** 사진, 영상, 캐러셀은 그대로 붙입니다. 인용한 글이 내가 이미 크로스포스트한 글이면 그 영어판을 인용합니다.
- **골라서 올리기.** Actions → Threads crosspost → Run workflow에서
  - `post`: 글 링크·본문 일부(쉼표로 여러 개)를 넣으면 그 글들만 올립니다(최근 7일, 설정 전 글도 가능).
  - `min_likes`: 숫자를 넣으면 최근 24시간(`hours`로 변경 가능) 글 중 좋아요가 그 이상인 글을 전부 올립니다.
  - 이렇게 고른 글은 규칙상 건너뛰지 않고, 이미 올린 글은 다시 올리지 않습니다.
- **과거 인기 글 예약 게시.** Run workflow의 `queue_min_likes`에 숫자를 넣으면 지금까지 쓴 글 중 좋아요가 그 이상이고 아직 안 올린 글을 대기열에 넣습니다(좋아요 많은 순). 대기열은 3시간마다 하나씩, 미국 동부 오전 9시~오후 8시에만(하루 4개) 올라갑니다. 이미 지난 소식(루머·속보 등)은 AI가 건너뛰고 다음 글을 올립니다. 미리보기 모드에서는 대기열을 쓰지 않습니다.
- **글로벌 계정 인기 글 재게시.** `queue_global_min_likes`에 숫자를 넣으면 글로벌 계정이 예전에 직접 올린 글(이 시스템이 올린 번역 글 제외) 중 좋아요가 그 이상인 글을 대기열에 넣어, 새 글로 다시 올립니다. 대기열에서는 한국어 번역 글과 번갈아 나갑니다.
- **짤 속 한글.** 사진(캐러셀 포함)에 읽어야 하는 한글(자막·제목·말풍선 등)이 있으면 채팅·앱·터미널 같은 화면 캡처(모니터를 폰으로 찍은 것 포함)는 Claude가 화면을 영어 HTML로 다시 짜고 맥의 Chrome으로 깨끗한 스크린샷을 찍어 올립니다. 그 밖의 사진은 Claude가 글자 위치·색과 영어 문구를 정하고, 원본 위 그 자리만 주변 배경으로 덮어 영어를 써서 올립니다. AI로 이미지를 다시 그리지 않으므로 'AI 콘텐츠' 라벨이 붙지 않습니다. 실패하면 원본 이미지로 올립니다. 영상 속 한글은 그대로입니다.
- **사진·영상.** Threads가 원본 미디어 주소를 거부하면, 이 저장소의 임시 릴리스(`threads-crosspost-media`)에 복사해 다시 올리고 실행이 끝나면 지웁니다.
- **타이밍.** 올린 지 1분 지난 글부터 가져갑니다. 10분마다 실행되고 맥이 영어로 쓰는 시간이 더해져 보통 10~15분 뒤에 영어 글이 올라갑니다. GitHub 자체 스케줄(cron)이 이 저장소에서 한 번도 돌지 않아서, `Threads crosspost ticker` 워크플로가 계속 켜진 채 10분마다 실행을 걸고 6시간마다 다음 ticker에게 넘깁니다. 멈추려면 Actions에서 ticker 워크플로를 Disable 하고 실행 중인 것을 취소하세요. 다시 켜려면 Enable 후 Run workflow.

## 인스타그램 자동 게시

한국어 인스타그램에는 **썸네일을 만든 영상만** 같은 캡션으로 올립니다. 사진 글, 사진이 섞인 캐러셀, 글만 있는 글은 올리지 않습니다.

- **한국어**: @surfers.ai Threads → @surfers.ai 인스타그램(한국어 캡션 그대로). 시크릿 `INSTAGRAM_KO_TOKEN`이 있을 때만 돕니다.
- **영어**: 영어 Threads 계정 → 영어 인스타그램(영어 캡션, 한글을 영어로 바꾼 사진 그대로). 시크릿 `INSTAGRAM_EN_TOKEN`이 있을 때만 돕니다. 계정 정지가 풀리면 시크릿만 추가하면 됩니다.
- 영어 계정은 사진도 올립니다. 영상 → 릴스, 사진 1장 → 사진 게시물, 여러 장 → 캐러셀. 인스타가 받지 않는 비율(세로로 긴 캡처 등)은 잘라내지 않고 위아래·양옆을 채워 4:5~1.91:1로 맞춥니다.
- **영상은 유튜브 편집본으로**(한국어 계정): 제목·자막·음성을 넣은 쇼츠를 맥이 만들어 GitHub 릴리스 `surfers-shorts`에 올려두면, 다음 실행이 그걸 릴스로 올리고 지웁니다. 글을 올린 지 15분 뒤부터 만들고, 대기열의 과거 영상도 같습니다. 맥이 꺼져 있거나 못 만들어 22시간이 지나면 그 글은 인스타에 올리지 않습니다. 영어 계정은 원본 그대로입니다.
- **새 글**: 토큰을 넣은 뒤 올라온 글부터, 실행마다 계정당 최대 1개씩 올립니다. 그 전 글은 아래 대기열로만 올라갑니다.
- **과거 인기 글**: Run workflow의 `instagram_queue_min_likes`에 숫자(예: `10`)를 넣으면 좋아요가 그 이상이고 사진·영상이 있는 과거 글을 대기열에 넣습니다(한국어 계정에서는 차례가 왔을 때 사진 글을 건너뜁니다). 몰아서 올리면 봇으로 막힐 수 있어서 **5시간에 하나씩, 오전 9시~오후 10시에만**(한국어는 한국 시간, 영어는 미국 동부; 하루 3개) 올립니다. 새 글은 이 간격에 넣지 않고, 새 글이 올라간 뒤 30분만 비워 둡니다. 스레드가 주는 좋아요 수는 며칠씩 늦을 때가 있어서, 먼저 올릴 글은 `instagram_queue_first`에 링크를 순서대로 넣어 맨 앞에 세울 수 있습니다.
- **미리보기**: Threads가 미리보기 모드면 인스타도 미리보기입니다. Threads는 실제 게시하면서 인스타만 미리보려면 저장소 변수 `INSTAGRAM_DRY_RUN`을 `true`로 두세요. 미리보기 때 확인한 글은 나중에 실제 모드로 바꿔도 올라가지 않습니다.
- 올린 기록은 같은 `state.json`에 남아 두 번 올라가지 않습니다. 인스타 토큰이 잘못돼도 Threads 크로스포스트는 그대로 돌고, 실행 요약에 경고만 남습니다.

### 인스타그램 토큰 만들기 (계정마다 한 번)

인스타그램 계정은 **프로페셔널 계정**(비즈니스 또는 크리에이터)이어야 하고, 공개 계정이어야 합니다.

1. [developers.facebook.com/apps](https://developers.facebook.com/apps) → **앱 만들기**. 사용 사례는 **기타(Other)**, 앱 유형은 **비즈니스(Business)**를 고릅니다. 기존 Threads 앱(Surfers Crosspost)은 유형이 달라 인스타 제품을 못 붙일 수 있으니 새 앱을 만드는 편이 확실합니다.
2. 앱 대시보드의 제품 목록에서 **Instagram → 설정(Set up)**. **API setup with Instagram login**(인스타그램 로그인을 통한 API 설정)이 추가됩니다.
3. 권한(App Review → 권한 및 기능)에 `instagram_business_basic`, `instagram_business_content_publish`가 있는지 확인합니다. 우리 계정에만 올리므로 앱 검수는 필요 없습니다(개발 모드 그대로).
4. **Instagram → API setup with Instagram login → 2. Generate access tokens → Add account**로 @surfers.ai에 로그인합니다. 테스터 초대가 뜨면 인스타그램 앱/웹의 **설정 → 앱 및 웹사이트 → 테스터 초대**에서 수락합니다.
5. 추가된 계정 옆 **Generate token**을 눌러 인스타그램에 로그인·허용하면 토큰이 나옵니다(60일짜리). 복사만 하고 어디에도 붙여 두지 마세요.
6. 저장소 시크릿으로 넣습니다. 명령을 실행하면 값을 붙여넣으라고 나오고, 입력한 값은 화면에 안 보입니다.

   ```bash
   gh secret set INSTAGRAM_KO_TOKEN --repo minglelabs/surfers
   ```

   영어 계정은 정지가 풀린 뒤 같은 방법으로 `INSTAGRAM_EN_TOKEN`에 넣습니다(GitHub 웹: Settings → Secrets and variables → Actions → New repository secret도 같습니다).
7. 다음 실행(10분 이내)부터 새 글이 인스타에도 올라갑니다. 과거 인기 글을 올리려면 Actions → Threads crosspost → Run workflow에서 `instagram_queue_min_likes`에 `10`을 넣고 실행합니다.

**광고 제한 등으로 위 방법(인스타그램 로그인)이 막히면, 페이스북 페이지 경로를 씁니다.** 인스타 앱 → 프로필 편집 → 페이지에서 인스타 계정을 페이스북 페이지에 연결한 뒤, [Graph API 탐색기](https://developers.facebook.com/tools/explorer/)에서 그 앱으로 `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`, `business_management` 권한의 사용자 토큰을 만들고 → [액세스 토큰 디버거](https://developers.facebook.com/tools/debug/accesstoken/)에서 **액세스 토큰 연장**(60일) → 탐색기에 연장된 토큰을 넣고 `me/accounts`를 조회해 나온 **페이지의 `access_token`**을 `INSTAGRAM_KO_TOKEN`에 넣습니다. 이렇게 받은 페이지 토큰은 만료되지 않습니다. `EAA`로 시작하는 토큰이면 코드가 알아서 graph.facebook.com으로 올립니다.

토큰은 Threads 토큰처럼 일주일마다 자동으로 60일씩 연장되어 `state.json`에 암호화돼 보관됩니다(`CROSSPOST_STATE_KEY` 필요). 토큰이 맞는 계정인지는 로컬 `.env`에 `INSTAGRAM_KO_TOKEN`을 넣고 `pnpm token:check`로 확인할 수 있습니다.

## 링크드인 자동 게시

@surfers.ai(한국어) Threads에 새로 올린 글을 [Surfers 링크드인 회사 페이지](https://www.linkedin.com/company/surfers-ai/)에도 그대로 올립니다. 시크릿 `LINKEDIN_TOKEN`과 저장소 변수 `LINKEDIN_ORGANIZATION_ID`(페이지 번호)가 **둘 다** 있을 때만 돕니다. 페이지 번호가 없으면 아무것도 올리지 않으며, 개인 프로필에는 절대 올리지 않습니다.

- **내용**: 글 본문에 우리 계정이 그 아래 이어 단 답글(링크 등 스레드 나머지)을 붙여 한 게시물로 올립니다. "팔로우하고 매일 AI…" 줄이나 👇만 있는 줄은 뺍니다. 링크드인 한도인 3,000자까지만 씁니다. 답글을 읽으려면 Threads 토큰에 `threads_read_replies` 권한이 필요하고, 없으면 본문만 올라갑니다.
- **미디어**: 글만 있는 글도 올립니다. 사진 1장 → 사진, 여러 장 → 여러 장 게시물(최대 20장), 영상 → 영상. 링크드인은 사진과 영상을 한 게시물에 못 섞어서, 섞인 캐러셀은 사진만 올립니다.
- **새 글만**: 토큰을 넣은 뒤 올라온 글부터, 올린 지 15분 지난 뒤(스레드 답글까지 달리도록) 실행마다 최대 1개씩 올립니다. 그 전 글은 올리지 않습니다(과거 인기 글은 이미 손으로 2027년 1월 초까지 예약해 둠).
- **미리보기**: Threads가 미리보기 모드면 링크드인도 미리보기입니다. 링크드인만 미리보려면 저장소 변수 `LINKEDIN_DRY_RUN`을 `true`로 두세요.
- 올린 기록은 `state.json`에 남아 두 번 올라가지 않습니다. 게시 도중 실행이 끊긴 글은 중복을 막으려고 다시 올리지 않고, 실행 요약에 "손으로 확인하라"고 남깁니다. 토큰이 잘못되거나 만료돼도 Threads 크로스포스트는 그대로 돕니다.

### 링크드인 회사 페이지 토큰 만들기

회사 페이지에 올리려면 `w_organization_social` 권한이 필요하고, 이 권한은 링크드인 심사를 통과해야 받는 **Community Management API** 제품에만 있습니다. 개인용 `w_member_social` 토큰으로는 페이지에 올릴 수 없습니다.

1. [개발자 앱](https://www.linkedin.com/developers/apps)의 **Products** 탭에서 **Community Management API** 접근을 신청합니다. 지금 앱에서 신청이 막혀 있으면 이 제품만 쓰는 새 앱을 만듭니다. [심사 조건](https://learn.microsoft.com/en-us/linkedin/marketing/community-management-app-review): 등록된 법인, 회사 이메일(개인 이메일 불가), 법인명·주소·웹사이트·개인정보처리방침, 페이지 최고 관리자의 앱 인증.
2. 승인되면 [토큰 생성기](https://www.linkedin.com/developers/tools/oauth/token-generator)에서 `w_organization_social`에 체크하고 토큰을 받습니다. 로그인하는 사람이 페이지 관리자여야 합니다.
3. 토큰을 시크릿에 넣습니다(입력한 값은 화면에 안 보입니다).

   ```bash
   gh secret set LINKEDIN_TOKEN --repo minglelabs/surfers
   ```

4. 그다음 페이지 번호를 넣으면 다음 실행부터 올라갑니다. 승인된 토큰을 넣기 전에 먼저 켜면 게시가 실패합니다.

   ```bash
   gh variable set LINKEDIN_ORGANIZATION_ID --body 75589790 --repo minglelabs/surfers
   ```

토큰은 60일짜리입니다. 만료되면 2~3번을 다시 합니다.

말투나 기준은 [`prompts/style-guide.md`](prompts/style-guide.md)에서 바꿉니다. 예시를 바꾸거나 추가하는 게 가장 효과가 큽니다. 영어 예시는 450자 이하로 써야 하며, 테스트가 이를 검사합니다.

## 유튜브 자동 업로드

@surfers.ai(한국어) Threads에 새로 올린 글 중 **영상이 있는 글**을 세로 쇼츠로 만들어 유튜브 [@surfersai](https://www.youtube.com/@surfersai) 채널에 올립니다. 음성 만들기와 영상 편집 때문에 GitHub가 아니라 **맥에서** 돕니다. 맥이 꺼져 있으면 켜진 뒤 이어서 올립니다(최근 7일 글까지).

- **구성**: 맨 위에 노란 제목(AI가 글마다 작성), 글 본문은 TTS가 읽습니다. 가로 영상은 글자를 영상 바로 위 빈 곳에 넣고, 세로 영상은 영상 위에 겹칩니다.
- **말이 나오는 영상**: 본문을 먼저 읽고, 이어서 원본을 소리와 함께 틉니다. 한국어 자막은 로컬 voice-shorts로 만들고 AI가 고칩니다. 이미 한국어 자막이 있으면 새로 넣지 않습니다.
- **말이 없는 영상**: 영상이 나오는 동안 본문을 읽습니다.
- **길이**: 3분을 넘지 않게 앞부분만 씁니다. 캐러셀은 영상만 이어 붙입니다.
- **썸네일**: 원본 영상에서 선명한 장면을 뽑아 AI가 후보 3개를 만들고 제일 나은 것을 고릅니다. 큰 글씨 2~3줄을 얹고, 인스타 프로필 화면에서 잘리는 위아래에는 글씨를 두지 않습니다. 유튜브에는 영상 처리가 끝난 뒤 붙이고, 한국어 인스타 릴스에도 같은 그림을 씁니다. 만들지 못하면 그 영상은 올리지 않고 다음 실행 때 다시 만듭니다(3번까지).
- **반응이 좋은 글만**: 스레드에서 24시간 안에 좋아요 10개를 받았거나, 올린 지 10분 안에 5개를 받은 영상 글만 인스타(한국어)와 유튜브에 올립니다. 맥에서 `pnpm likes install`로 켜 두면 1분마다 새 글의 좋아요를 공개 임베드 페이지에서 읽습니다(처음 12분은 1분마다, 한 시간까지 10분마다, 그 뒤 한 시간마다). 새 글이 목록에 들어오는 데 최대 11분쯤 걸려서 12분까지를 10분으로 칩니다. 급한 글은 `pnpm likes urgent <링크 일부>`로 좋아요와 상관없이 올립니다. 읽은 값은 `~/.surfers-youtube/likes-history.jsonl`에 쌓입니다. Threads API의 좋아요 수는 실제보다 훨씬 적게 나와서 쓰지 않습니다(469개인 글이 27개). 유튜브는 설명란의 원문 링크로 이미 올렸는지 확인합니다.
- **예약 대기열**: `~/.surfers-youtube/state.json`의 `queue`에 미리 만든 쇼츠를 넣어두면, 공개 48시간 전부터 유튜브에 예약으로 올립니다. 맨 앞 항목에 `publishAt`이 없으면 가장 먼저 바로 공개합니다. 새 글이 먼저이고, `first: true`인 항목만 새 글보다 앞섭니다(좋아요 100개를 넘긴 과거 영상). 맥이 꺼져 시간이 지나면 대기열 전체가 하루 단위로 밀립니다. 유튜브의 하루 업로드 제한에 걸리면 3시간 쉬었다가 다시 시도합니다.
- **멈춤**: 올린 영상이 거부되거나 내려가면 업로드를 전부 멈추고 맥 알림을 띄웁니다. 확인한 뒤 `pnpm youtube resume`으로 다시 켭니다. 저작권 경고가 3번 쌓이면 채널이 없어질 수 있어서입니다.

### 유튜브 연결 (한 번만)

1. [Google Cloud](https://console.cloud.google.com/)에서 프로젝트를 만들고 **YouTube Data API v3**를 켭니다.
2. OAuth 동의 화면을 **외부**로 만들고 **프로덕션으로 게시**합니다. "테스트"로 두면 로그인이 7일마다 풀립니다.
3. OAuth 클라이언트를 **데스크톱 앱**으로 만들고 JSON을 받습니다.
4. `~/.surfers-youtube/config.env`에 `GEMINI_KEY_FILE=`(`GEMINI_API_KEY`가 든 dotenv 파일 경로)을 적습니다.
5. 연결합니다. 채널에 로그인된 브라우저에서 주소를 열고 권한 두 개를 모두 허용합니다.

```bash
pnpm youtube connect --client <받은 JSON 경로>
```

6. 백그라운드 실행을 켭니다. 코드를 바꾼 뒤에도 다시 실행해야 반영됩니다.

```bash
pnpm youtube install
```

올리지 않고 만들어만 보려면 아래처럼 합니다. 올린 기록은 `pnpm youtube status`, 로그는 `~/.surfers-youtube/run.log`에 있습니다.

```bash
pnpm youtube preview --post <글 링크 일부>
```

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

값을 하나씩 확인한 뒤 GitHub Secrets에 저장합니다. 저장소가 공개라서 파일에는 남기지 않습니다. 그다음 **미리보기 모드로 켜고** 첫 실행을 시작합니다.

### 3. 맥에서 영어 번역 켜기

[Claude Code](https://code.claude.com/docs/en/setup)를 설치하고 `claude`를 한 번 실행해 구독 계정으로 로그인한 맥에서 켭니다. `gh auth login`과 Chrome도 필요합니다. 코드나 말투 가이드를 바꾼 뒤에도 다시 실행해야 반영됩니다. 로그는 `~/.surfers-youtube/translate.log`에 있습니다.

```bash
pnpm translate install
```

### 4. 실제 게시로 전환

미리보기 모드에서는 아무것도 올리지 않습니다. 한국어 글을 올리고 30분쯤 뒤 **Actions → Threads crosspost → 실행 요약**에서 영어 초안을 확인하세요. 마음에 들면 실제 게시로 바꿉니다:

```bash
gh variable set THREADS_CROSSPOST_DRY_RUN --body false --repo minglelabs/surfers
```

미리보기 때 초안을 만든 글은 나중에 실제 모드로 바꿔도 올라가지 않습니다. 켠 뒤에 새로 쓴 글부터 올라갑니다.

주제 태그를 붙이려면 `THREADS_CROSSPOST_TOPIC_TAG` 변수를 설정합니다(예: `AI`).

## 로컬에서 미리보기

맥에 로그인된 `claude` 앱을 씁니다.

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
- 기본 모델은 `claude-opus-5-6`입니다. 정책상 거절되는 글이면 `claude-opus-5-5`로 한 번 더 시도합니다(`CLAUDE_MODELS`).
