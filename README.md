![header](https://capsule-render.vercel.app/api?type=venom&color=4f46e590&height=300&section=header&text=ViewLens&fontColor=#000000&fontSize=90)

<p align="center">YouTube 시청 기록 기반 콘텐츠 소비 편향 피드백 Chrome 확장 프로그램</p>
<p align="center">Shannon Entropy로 시청 카테고리 다양성을 수치화하고, Gemini API로 자연어 피드백을 제공합니다.</p>

> 학술 연구 목적으로 개발된 시스템으로, 참여자는 연구자에게 받은 코드로 온보딩합니다.

---

## 기술 스택

| 영역          | 기술                                            |
| ------------- | ----------------------------------------------- |
| 확장 프로그램 | Chrome Extension Manifest V3                    |
| 분석          | Shannon Entropy, YouTube Data API v3            |
| 피드백        | Gemini 3.8 Flash API                            |
| 백엔드        | Node.js · Express 5 · better-sqlite3            |
| UI            | Vanilla JS · Pretendard · CSS Custom Properties |

---

## 시작하기

### 1. 저장소 클론

```bash
git clone https://github.com/your-org/youtube-bias-feedback.git
cd youtube-bias-feedback
```

### 2. 확장 프로그램 설정

```bash
cp extension/config.example.js extension/config.js
```

`extension/config.js`를 열어 서버 주소를 입력합니다. YouTube Data API 조회와 Gemini
피드백 생성은 모두 서버가 직접 처리하므로, 확장 프로그램에는 API 키가 필요 없습니다.

```js
export const SERVER_URL = "YOUR_SERVER_URL_HERE"; // 백엔드 서버 주소
```

### 3. Chrome에 확장 로드

1. `chrome://extensions` 접속
2. 우측 상단 **개발자 모드** 활성화
3. **압축 해제된 확장 프로그램을 로드합니다** → `extension/` 폴더 선택

### 4. 서버 실행

```bash
cd server
cp .env.example .env
npm install
```

`server/.env`를 열어 최소 다음 두 값을 채웁니다(둘 다 `extension/config.js`가 아니라
**서버** 쪽 파일입니다.

- `DB_ENCRYPTION_KEY` — 비어 있으면 서버가 기동 즉시 에러를 내고 멈춥니다(임의의 문자열로 충분).
- `YOUTUBE_API_KEY` — 비어 있어도 서버는 정상적으로 뜨지만, `video_metadata` 캐시 조회를
  조용히 건너뛰어 새로 보는 영상마다 `categoryDistribution`이 `{}`, `entropy`가 `0`으로
  저장됩니다(에러가 나지 않아 눈치채기 어렵습니다). 카테고리 다양성 기능을 로컬에서
  확인하려면 실제 YouTube Data API v3 키를 채워야 합니다.

```bash
npm run dev
```

서버는 기본적으로 `http://localhost:3000`에서 실행됩니다.

---

## 참여 그룹

확장 프로그램 설치 후 연구자에게 받은 코드를 입력해 온보딩합니다.

| 코드  | 설명                                       |
| ----- | ------------------------------------------ |
| `EXP` | 실험군 — 시청 분석과 Gemini 피드백 제공    |
| `CON` | 대조군 — 피드백 없이 단순 시청 현황만 표시 |

---

## UI 미리보기 (Studio)

`extension/studio/ViewLens.html`을 브라우저에서 직접 열면 Chrome 없이도 팝업 UI를 확인할 수 있습니다.  
우측 하단 **Tweaks** 패널에서 그룹·다크모드·실험 시점을 실시간으로 바꿔볼 수 있습니다.

<p align="center">
  <img src="docs/assets/preview.png" alt="ViewLens 팝업 미리보기" width="680" />
</p>

---

## 폴더 구조

자세한 내용은 [docs/04-폴더구조.md](docs/04-폴더구조.md)를 참고하세요.

```
youtube-bias-feedback/
├── extension/   # Chrome 확장 프로그램
│   ├── pipeline/    # 분석 파이프라인 (YouTube API · Gemini)
│   ├── popup/       # 팝업 UI
│   ├── studio/      # 브라우저 UI 미리보기 도구
│   └── assets/      # 폰트·아이콘
├── server/      # Node.js 백엔드 (Express + SQLite)
└── docs/        # 프로젝트 문서
```

---

## 데이터 수집 및 개인정보 보호

모든 서버 전송 데이터는 설치 시 생성된 **UUID(anonymousId)** 로만 연결되며, YouTube 계정 정보나 개인 식별 정보는 수집하지 않습니다.

| 데이터                        | 저장 위치         | 서버 전송        |
| ----------------------------- | ----------------- | ---------------- |
| YouTube 계정 정보             | 수집 안 함        | ✕                |
| 영상 ID · 제목 · 시청 날짜    | 로컬 + 서버       | ✅ UUID로 익명화 |
| 일별 시청 수                  | 로컬 + 서버       | ✅ UUID로 익명화 |
| 카테고리 분포 비율            | 로컬 + 서버       | ✅ UUID로 익명화 |
| Shannon Entropy (일별·주차별) | 로컬 + 서버       | ✅ UUID로 익명화 |
| 자연어 리뷰                   | 로컬 + 서버       | ✅ UUID로 익명화 |
| 설문 응답                     | 외부(Google Form) | ✕ (서버 미저장)  |

설문은 연구자가 참가자에게 Google Form 링크를 개별 전달하는 방식으로 진행되며, 응답 내용은 서버에 저장되지 않습니다. 서버는 참가자의 완료 코드와 참여자 자격을 검증해 후속 리뷰 접근을 제어합니다.

---

## API 키 발급

- **YouTube Data API v3**: [Google Cloud Console](https://console.cloud.google.com/) → API 및 서비스 → 사용 설정
- **Gemini API**: [Google AI Studio](https://aistudio.google.com/) → API 키 발급

---

## 서버 배포

`main`에 push되어 CI가 통과하면 `.github/workflows/deploy-server.yml`이 서버에 배포합니다.
수동 실행(Actions → Deploy Server → Run workflow)도 `main`을 골라야 하고, 그 커밋의 `main` push CI가 성공해 있어야 배포합니다.
배포는 서버의 `server/.env`를 GitHub Secret 값으로 매번 새로 씁니다.
Secret은 저장소 **Settings → Secrets and variables → Actions**에 등록합니다.

| Secret                                           | 비었을 때                                                                                    |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `SERVER_URL`, `EXTENSION_ID`                     | 서버 파일을 바꾸기 전에 배포가 멈춥니다(형식도 확인)                                         |
| `DB_ENCRYPTION_KEY`, `PARTICIPANT_TOKEN_SECRET`  | 서버 파일을 바꾸기 전에 배포가 멈춥니다. 서버도 이 값 없이 운영 설정으로는 기동하지 않습니다 |
| `SSH_PRIVATE_KEY`, `SERVER_HOST`                 | 서버 접속 단계가 실패해 멈춥니다                                                             |
| `SSH_KNOWN_HOSTS`                                | 서버 파일을 바꾸기 전에 배포가 멈춥니다. 실제 서버의 키와 다르면 접속이 실패해 멈춥니다      |
| 그 밖의 Secret(API 키, Healthchecks ping URL 등) | 배포는 진행되지만 그 기능이 동작하지 않습니다. 전체 목록은 워크플로 파일에 있습니다          |

`PARTICIPANT_TOKEN_SECRET`을 다른 값으로 바꾸면 이미 발급한 참여자 토큰이 모두 무효가 됩니다.

`SSH_KNOWN_HOSTS`에는 서버의 SSH 호스트 키를 `known_hosts` 형식으로 넣습니다.
서버를 새로 만들거나 서버 주소가 바뀌면 이 값도 다시 등록해야 배포됩니다.

<p align="center">
  <img src="extension/assets/viewlens-logo.png" width="96" alt="ViewLens Logo" />
</p>
