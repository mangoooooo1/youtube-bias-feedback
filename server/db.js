const Database = require("better-sqlite3-multiple-ciphers");
const path = require("path");

// 테스트에서 실제 운영 DB 파일을 열지 않고 라우트 파일 자체(server/routes/*.js)를 그대로
// import해 배선을 검증할 수 있도록, DB_PATH를 환경변수로 오버라이드할 수 있게 한다
// (예: DB_PATH=":memory:"). 운영에서는 process.env.DB_PATH가 없으므로 기존 경로 그대로다.
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "youtube_bias.db");

const DB_ENCRYPTION_KEY = process.env.DB_ENCRYPTION_KEY;
if (!DB_ENCRYPTION_KEY) {
  throw new Error("DB_ENCRYPTION_KEY 환경변수가 필요합니다.");
}

const db = new Database(DB_PATH);
// cipher를 명시하지 않으면 기본값(sqleet, ChaCha20 계열)이 적용된다 — IRB 문서에 서약한
// "AES-256"과 다른 알고리즘이므로 SQLCipher 호환 cipher(AES-256-CBC)를 명시적으로 지정한다.
db.pragma("cipher = 'sqlcipher'");
// SQL 문자열 보간이 아니라 바인딩 API로 전달 — 키에 작은따옴표가 섞여도 안전하다.
// cipher 다음, 다른 pragma·쿼리보다 먼저 적용해야 함.
db.key(Buffer.from(DB_ENCRYPTION_KEY));

// 동시성·내구성 하드닝 (80명 확대 실험 대비)
// - WAL: 쓰기 중에도 읽기 허용, 크래시 내구성 향상
// - busy_timeout: 순간적 쓰기 락 경합을 에러 대신 최대 5초 대기로 흡수
// - synchronous=NORMAL: WAL과 함께 무결성 유지 + fsync 부담 완화
// - foreign_keys: 외래키 제약 강제
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("synchronous = NORMAL");
db.pragma("foreign_keys = ON");

function initializeDB() {
  try {
    execSchema();
    // 테스트·본 연구 중 추가한 열은 기존 행을 지킬 수 있도록 기존 DB에 소급 추가한다
    addColumn("today_reviews", "timeSharePercents", "TEXT");
    addColumn("popup_events", "pastDayReviewViews", "INTEGER");
    addColumn("video_events", "resumedFromEventId", "TEXT");
    addColumn("video_events", "extensionVersion", "TEXT");
    addColumn("sessions", "extensionVersion", "TEXT");
    addColumn("video_events", "playedSeconds", "REAL");
    addColumn("video_events", "entryHasList", "INTEGER");
    addColumn("video_events", "watchHasList", "INTEGER");
    addColumn("video_events", "watchStatsReceivedAt", "TEXT");
    addColumn("period_review_versions", "inputSnapshot", "TEXT");
    addColumn("today_review_versions", "inputSnapshot", "TEXT");
    addColumn("participants", "lastRecoveredAt", "TEXT");
    assertLatestColumns();
    backfillPeriodReviewVersions();
    backfillTodayReviewVersions();
  } catch (err) {
    // 데이터 수집 전에는 addColumn()으로 기존 DB를 소급 마이그레이션하는 대신, 스키마 변경마다
    // DB 파일을 백업 후 삭제하고 재기동해 새로 만드는 것을 전제로 했다. 그 사전 절차를 잊고 예전
    // 스키마 그대로인 DB 위에 새 코드를 올리면 "no such column" 같은 낯선 에러로 여기서
    // 죽는다 — 원인과 해야 할 일을 바로 알 수 있도록 메시지를 덧붙여 다시 던진다.
    if (/no such column|no such table/i.test(err.message)) {
      throw new Error(
        `DB 스키마 초기화 실패(${err.message}). 기존 DB 파일이 최신 스키마와 맞지 않을 ` +
          `수 있다 — 배포 전 서버의 server/youtube_bias.db(+.db-wal/.db-shm)를 ` +
          `node server/scripts/backup-db.js로 백업한 뒤 삭제하고 재기동할 것.`,
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * 예전 스키마 DB를 시작 단계에서 걸러낸다. CREATE TABLE IF NOT EXISTS는 기존 테이블에 새 열을
 * 추가하지 않고, 인덱스가 없는 새 열은 execSchema에서 오류가 나지 않아 서버가 정상으로 뜬 뒤
 * 요청마다 실패한다. addColumn으로 소급 추가하지 않는 새 열은 여기에도 적는다.
 */
function assertLatestColumns() {
  db.prepare("SELECT validVideoCount FROM today_reviews LIMIT 0");
}

function execSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId          TEXT    NOT NULL,
      sessionId            TEXT    NOT NULL UNIQUE,
      startTime            TEXT    NOT NULL,
      endTime              TEXT    NOT NULL,
      videoCount           INTEGER,
      categoryDistribution TEXT,
      entropy              REAL,
      -- 지연시간, ms 단위. 확장 v2.2.0(2026-09-08) 이후 행은 youtubeMs(메타데이터 조회·분석 계산)·geminiMs(오늘 리뷰 생성)를 서버가 재고,
      -- totalMs는 서버로 보내기 전 기기 저장 시간만 잰다(왕복 시간 아님). 그 전 버전 행은 셋 다 확장이 쟀고 totalMs는 조회·계산·리뷰 생성 전체다.
      totalMs              INTEGER,
      youtubeMs            INTEGER,
      geminiMs             INTEGER,
      -- LLM 성공/폴백 로깅 — geminiMs~promptVersion은 서버가 오늘 리뷰 생성 직후 recordSessionReview로 기록한다.
      -- 2026-09-01(서버 생성 전환)부터 이 기록이 추가되기 전까지의 행은 이 칸들이 NULL이다(복구 불가).
      llmStatus            TEXT,     -- 'success' | 'fallback'
      failureReason        TEXT,     -- timeout | http_error | empty_response | parse_error | network_error | policy_filtered | number_mismatch (성공 시 NULL)
      httpStatus           INTEGER,  -- failureReason='http_error'일 때만 (429 쿼터 vs 5xx 장애 구분)
      timedOut             INTEGER,  -- 타임아웃으로 실패한 경우 1
      -- 시간 가중(Time-weighted) 다양성 지표 — 클릭만 하고 이탈한 영상(노이즈)을 걸러낸 뒤
      -- 실제 시청 시간으로 가중한다. 화면·리뷰용 저장값이고, 분석은 영상 기록·메타데이터로 다시 계산한다.
      weightedEntropy              REAL,     -- 시간 가중 entropy. 가중 데이터가 전혀 없으면 NULL
      weightedCategoryDistribution TEXT,     -- 시간 가중 카테고리 분포 JSON. 위와 동일 조건에서 NULL
      -- isValidWatch() 필터를 통과한(클릭성 이탈로 판정되지 않은) 영상 수 — entropy/weightedEntropy
      -- 계산에 실제로 쓰인 영상 개수를 투명하게 남겨, 소표본 왜곡 여부를 사후에 판별할 수 있게 한다.
      validVideoCount              INTEGER,
      -- 실제 생성된 피드백 텍스트 — 면담·로그·설문 삼각검증 및 처치 충실도 판정에 필요.
      -- 자격(그룹·베이스라인)과 무관하게 항상 기록되므로, 실제 노출 여부는 그룹·기간과 함께 판정한다.
      -- "오늘" 탭 리뷰 카드 통합 이후로는 이 세션 하나만의 격리된 관찰치가 아니라,
      -- 그 세션 종료 시점까지의 "오늘 누적" 스냅샷이다(세션 경계마다 찍힌 시계열) — 생성 당시
      -- today_reviews에 기록된 그 날짜 최신 스냅샷과 같은 계산 결과를 공유한다(한 번의 생성으로
      -- 두 테이블에 나눠 저장). 이후 같은 날 세션이 추가로 끝나면 today_reviews는 그 다음
      -- 스냅샷으로 갱신되므로, 과거 sessions.review는 today_reviews의 "현재" 최신본과 값이
      -- 갈라진다 — 두 테이블을 조인해 비교할 때는 이 시점 차이를 반드시 감안할 것.
      review               TEXT,     -- 생성된 피드백 문장 (llm 성공 또는 fallback 결과)
      reviewTopic          TEXT,     -- 같은 응답의 topic
      source               TEXT,     -- 'llm' | 'fallback' — 어느 경로로 생성됐는지
      promptVersion        TEXT,     -- server/pipeline/today-review-llm.js TODAY_PROMPT_VERSION — 파일럿/본조사 처치 동일성 추적용
      -- 피드백 알림·열람·확인 시점 — 측정 퍼널: 생성 → 알림(feedbackNotifiedAt)
      -- → 클릭(feedbackViewedAt, 알림 클릭 기준) → 확인(feedbackConfirmedAt, 블러 해제 버튼 클릭 기준 — 가장 엄격한 신호)
      feedbackNotifiedAt   TEXT,     -- 분석 완료 알림을 표시한 시각 (미대상/미전달이면 NULL)
      feedbackViewedAt     TEXT,     -- 알림 클릭 등으로 피드백을 실제로 연 시각 (NULL이면 아직 미열람)
      feedbackConfirmedAt  TEXT,     -- "피드백 확인하기" 버튼으로 블러를 해제한 시각 (NULL이면 아직 미확인)
      extensionVersion     TEXT,     -- 처음 도착한 요청의 확장 버전 (헤더가 없던 옛 확장이면 NULL)
      createdAt            TEXT    DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS participants (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId     TEXT    NOT NULL UNIQUE,
      participantCode TEXT,
      group_code      TEXT    NOT NULL,
      installDate     TEXT    NOT NULL,
      -- 대조군 연구 종료 후 리뷰 열람 이벤트 — 최초 1회만 기록(recordStudyEndReviewEvent)
      studyEndModalShownAt   TEXT,  -- 종료 안내 모달을 처음 노출한 시각
      studyEndReviewViewedAt TEXT,  -- 전체 기간 누적 리뷰 화면에 처음 진입한 시각
      -- 설문 연동 코드 검증 통과 시각 (최초 1회만, verifyAndRecordStudyEndCode) —
      -- getPeriodReviews가 대조군 데이터 반환 여부를 판단할 때 이 값도 함께 확인한다.
      studyEndCodeVerifiedAt TEXT,
      -- 같은 코드로 다른 PC에 설치하거나 다시 설치해 복구한 마지막 시각. 일정에는 쓰지 않는다
      lastRecoveredAt TEXT,
      createdAt       TEXT    DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS video_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      eventId     TEXT,     -- 영상 기록 1건당 1회 발급하는 멱등 키 (재전송 중복 방지). UNIQUE는 별도 인덱스로 아래에서 건다
      anonymousId TEXT    NOT NULL,
      videoId     TEXT    NOT NULL,
      title       TEXT,
      watchedAt   TEXT    NOT NULL,
      -- 이 영상이 속한 세션의 sessions.sessionId
      sessionId   TEXT,
      -- 유입 경로 판별용 원시 신호(확장이 캡처한 직전 페이지 도메인·경로, 쿼리스트링 제외).
      -- 분류 규칙(video-events-classify.js)이 나중에 바뀌어도 재분류할 수 있도록 원본을 남겨둔다.
      entryHost      TEXT,
      entryPath      TEXT,
      -- entryHost/entryPath/navigationTrigger로부터 서버가 분류한 결과
      referrerType   TEXT,  -- 'direct_search' | 'home_feed' | 'related' | 'playlist' | 'external' | 'unknown'
      -- referrerType이 'related'·'playlist'일 때만 의미 있음(그 외엔 NULL) — 자동재생(ended)/사용자 조작(click·keydown) 구분,
      -- 판단 근거가 부족하면 'unknown'
      relatedTrigger TEXT,  -- 'autoplay' | 'click' | 'unknown' | NULL
      -- 직전·현재 URL에 재생목록(list 파라미터)이 있었는지(1/0). 목록 ID와 쿼리 원문은 저장하지 않는다.
      -- 옛 확장·잘못된 값이면 NULL
      entryHasList   INTEGER,
      watchHasList   INTEGER,
      -- 시청시간 원시 데이터 — 클릭만 하고 이탈한 영상을 다양성 계산에서 걸러내기
      -- 위한 근거 데이터. 확장이 <video> 엘리먼트를 계측해 산출하며, 계측 실패·구버전 확장 등으로
      -- 값을 못 구했으면 NULL(= "모름", "0초 시청"과 구분해야 하므로 0으로 채우지 않는다).
      watchedSeconds REAL, -- 재생 상태였던 실제 경과 시간(초, 벽시계 기준). 일시정지·탐색 중은 빼고,
                           -- 배속과 무관하다(2배속으로 30초 보면 30초).
      playbackRate   REAL, -- 이 영상을 떠날 때 마지막으로 관측된 재생 배속(기본 1). 배속 변경 이력
                           -- 전체가 아니라 최종값 1개만 남긴다(원시 로그 비대화 방지, 통제변수 용도로 충분).
      wasBackgrounded INTEGER, -- 이 영상 시청 중 탭이 한 번이라도 백그라운드로 전환된 적 있으면 1
      playedSeconds  REAL, -- 실제로 재생이 진행된 시간(초). watchedSeconds에서 광고·버퍼링·절전처럼 재생 위치가 움직이지
                           -- 않은 시간을 뺀 값이고, 되감아 다시 본 부분도 센다. 측정 타당화·민감도 분석용이고
                           -- 화면·리뷰에는 쓰지 않는다. 옛 확장·잘못된 값이면 NULL
      -- 위 PATCH 값 4개를 지금 값으로 처음 받은 시각(ISO). 같은 값을 다시 받으면 그대로, 칸 도입 전에 받은 값이면 NULL
      watchStatsReceivedAt TEXT,
      -- durationSeconds를 통한 쇼츠 여부 판별이 신뢰성이 부족하다고 판단하여, URL 경로로 직접 판별한다.
      isShortsUrl INTEGER,
      -- 같은 탭에서 10분 넘게 멈췄다가 다시 재생해 새로 만든 기록이면 앞 기록의 eventId, 아니면 NULL
      resumedFromEventId TEXT,
      -- 처음 도착한 요청의 확장 버전 (헤더가 없던 옛 확장이면 NULL)
      extensionVersion TEXT,
      createdAt   TEXT    DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_video_events_eventId ON video_events(eventId);
    -- 참여자별·기간별 집계(viewing-aggregate)가 영상 기록을 읽을 때 전체 표를 훑지 않게 한다
    CREATE INDEX IF NOT EXISTS idx_video_events_participant_watched
      ON video_events(anonymousId, watchedAt);

    -- YouTube 영상·채널 메타데이터 캐시
    --
    -- video_events.videoId -> video_metadata.videoId 는 DB 레벨 FK가 없다. video_events는
    -- 최초 CREATE TABLE(위)에서 이미 FK 없이 만들어진 기존 컬럼이라, addColumn() 패턴으로는
    -- 여기에 FK를 소급 적용할 수 없다(SQLite는 테이블 재생성 없이 기존 컬럼에 제약을 추가하는
    -- 방법을 제공하지 않는다). video_events.sessionId에 FK를 걸지 않기로 한 선례와 같은 이유로,
    -- 이 참조는 느슨한 참조로 둔다. 영상 기록이 먼저 들어오고 메타데이터 행은 세션 저장 때와
    -- 매일 다시 채우기 배치가 만들므로, 행이 없는 영상 기록이 있을 수 있다.
    --
    -- 반면 channel_metadata/video_metadata는 이번에 함께 신설되는 테이블이라 소급 적용 제약이
    -- 없으므로, video_metadata.channelId -> channel_metadata.channelId는 실제 FK로 강제한다.
    -- FK 참조 대상은 참조하는 쪽보다 먼저 생성돼야 하므로 channel_metadata를 먼저 정의한다.
    CREATE TABLE IF NOT EXISTS channel_metadata (
      channelId       TEXT PRIMARY KEY,
      channelTitle    TEXT,
      subscriberCount INTEGER,
      videoCount      INTEGER,
      -- 정렬 정규화 적용한 JSON 배열 문자열
      topicCategories TEXT,
      -- 원문 보관 전용 — tags와 동일 계열 위험(결측·SEO 나열)으로 실시간 기능(LLM 프롬프트 등)에는 미반영
      keywords        TEXT,
      createdAt       TEXT    DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS video_metadata (
      videoId         TEXT PRIMARY KEY,
      categoryId      TEXT,
      title           TEXT,
      -- 영상 총 길이(초). 유효 시청 판정(30초 미만이면 길이의 25%)과 시청 시간 상한에 쓴다.
      -- 0초(라이브·예정 영상)와 모르는 값은 NULL
      durationSeconds INTEGER,
      -- 처음 받은 값을 고정한다(시청 당시 맥락). 값이 모두 빈 행을 나중에 채우면 채운 날의 값이다.
      viewCount       INTEGER,
      channelId       TEXT,
      -- 원문 보관 전용 — 장르별 가치 편차가 커 실시간 기능(LLM 프롬프트 등)에는 미반영
      description     TEXT,
      createdAt       TEXT    DEFAULT (datetime('now')),
      FOREIGN KEY (channelId) REFERENCES channel_metadata(channelId)
    );

    CREATE TABLE IF NOT EXISTS issued_codes (
      code       TEXT PRIMARY KEY,
      group_code TEXT NOT NULL,
      createdAt  TEXT DEFAULT (datetime('now'))
    );

    -- 팝업 상호작용 마이크로 로그 — 세션과 무관해 별도 테이블
    CREATE TABLE IF NOT EXISTS popup_events (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      eventId        TEXT,     -- 오픈당 1회 발급하는 멱등 키 (재전송 중복 방지). UNIQUE는 별도 인덱스로 아래에서 건다
      anonymousId    TEXT    NOT NULL,
      dwellMs        INTEGER,  -- 팝업 체류 시간(ms)
      tabTodayClicks INTEGER DEFAULT 0,  -- '오늘' 탭 클릭 횟수
      tabWeekClicks  INTEGER DEFAULT 0,  -- '주차별' 탭 클릭 횟수
      todayFeedbackViewed  INTEGER DEFAULT 0,  -- '오늘' 피드백을 실제로 열람(블러 해제)했으면 1
      periodFeedbackViewed INTEGER DEFAULT 0,  -- '주차별' 피드백을 실제로 열람(체류시간 임계값 충족)했으면 1
      pastDayReviewViews   INTEGER,  -- 날짜 이동으로 지난 날의 실제 리뷰를 2초 이상 본 서로 다른 날짜 수(구버전 확장은 NULL)
      openedAt       TEXT,     -- 팝업 오픈 시각 (engagement 최근성 분석용)
      createdAt      TEXT    DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_popup_events_eventId ON popup_events(eventId);

    -- 기간(일차·주차) 단위 리뷰 — 완료된 기간 전체를 요약하는 서버 배치(cron)
    -- 생성 리뷰. sessions/video_events를 그때그때 집계해 만들며, 세션 리뷰(sessions.review)와는
    -- 별도 파이프라인(서버 cron vs 클라이언트 세션-종료 트리거)에서 독립적으로 생성·저장된다.
    CREATE TABLE IF NOT EXISTS period_reviews (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId          TEXT    NOT NULL,
      periodIndex          INTEGER NOT NULL,  -- 설치일 기준 몇 번째 기간인지 (1부터)
      periodStart          TEXT    NOT NULL,  -- 기간 시작 날짜 (YYYY-MM-DD)
      periodEnd            TEXT    NOT NULL,  -- 기간 종료 날짜 (YYYY-MM-DD)
      isBaseline           INTEGER NOT NULL,  -- 생성 시점 기준 베이스라인 여부 스냅샷 (0|1)
      sessionCount         INTEGER,
      videoCount           INTEGER,
      categoryDistribution TEXT,              -- JSON 문자열 (sessions와 동일 포맷)
      entropy              REAL,
      -- 기간(주차) 단위 시간 가중 지표 — sessions.weightedEntropy와 동일한 계산(오클릭 필터 + 시청시간 가중)을 기간 전체 video_events에 대해 수행한다.
      -- 리뷰 생성 때 저장한 값이고, 분석은 영상 기록·메타데이터로 다시 계산한다.
      weightedEntropy              REAL,      -- 가중 데이터가 전혀 없으면 NULL(sessions와 동일 규칙)
      weightedCategoryDistribution TEXT,      -- 위와 동일 조건에서 NULL
      validVideoCount              INTEGER,   -- isValidWatch 통과 영상 수(기간 전체) — 소표본 왜곡 판별용
      review               TEXT,              -- 참여자에게 노출된 리뷰 문장
      reviewTopic          TEXT,
      source               TEXT,              -- 'llm' | 'fallback'
      promptVersion        TEXT,              -- 기간 리뷰 전용 버전 (세션 PROMPT_VERSION과 별개)
      llmStatus            TEXT,              -- 'success' | 'fallback'
      failureReason        TEXT,              -- timeout | http_error | empty_response
                                               -- | parse_error | network_error | policy_filtered
                                               -- | number_mismatch(입력에 없는 숫자를 씀)
      geminiMs             INTEGER,
      generatedAt          TEXT    NOT NULL,  -- cron이 이 행을 생성(확정)한 시각
      createdAt            TEXT    DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_period_reviews_participant_period
      ON period_reviews(anonymousId, periodIndex);

    -- 기간 리뷰 생성 이력 (append-only — UPDATE·DELETE 금지)
    -- period_reviews는 fallback 재시도 때 REPLACE로 덮어써서 참여자가 이미 본 문장이 사라진다.
    -- 생성할 때마다 여기에 한 행씩 쌓아 "그 시점에 무엇이 보였나"를 재구성할 수 있게 한다.
    -- 시각 t에 보이던 버전 = generatedAt <= t 인 가장 최근 행. 같은 기간에 여러 행이 있으므로 UNIQUE를 걸지 않는다.
    CREATE TABLE IF NOT EXISTS period_review_versions (
      id                           INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId                  TEXT    NOT NULL,
      periodIndex                  INTEGER NOT NULL,
      periodStart                  TEXT    NOT NULL,
      periodEnd                    TEXT    NOT NULL,
      isBaseline                   INTEGER NOT NULL,
      sessionCount                 INTEGER,
      videoCount                   INTEGER,
      categoryDistribution         TEXT,
      entropy                      REAL,
      weightedEntropy              REAL,
      weightedCategoryDistribution TEXT,
      validVideoCount              INTEGER,
      review                       TEXT,
      reviewTopic                  TEXT,
      source                       TEXT,
      promptVersion                TEXT,
      llmStatus                    TEXT,
      failureReason                TEXT,
      geminiMs                     INTEGER,
      generatedAt                  TEXT    NOT NULL,
      createdAt                    TEXT    DEFAULT (datetime('now')),  -- 이관된 행은 이관 시각이라 generatedAt보다 늦다
      -- 계산에 들어간 그 구간 기록의 그때 값 JSON 배열(reviewInputSnapshot). 칸 도입 전 행·이관한 행은 NULL
      inputSnapshot                TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_period_review_versions_participant_period
      ON period_review_versions(anonymousId, periodIndex, generatedAt);

    -- "오늘" 탭 누적 리뷰 — 서버가 오늘 본 영상 기록에서 직접 집계해 생성한 리뷰(날짜별 최신본)
    CREATE TABLE IF NOT EXISTS today_reviews (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId          TEXT    NOT NULL,
      reviewDate           TEXT    NOT NULL,  -- 영상을 본 시각(watchedAt)의 KST 날짜 (YYYY-MM-DD)
      sessionCount         INTEGER,
      videoCount           INTEGER,
      validVideoCount      INTEGER,           -- 이 최신본 생성 시점의 유효 시청 영상 수(재생성 판단용)
      timeSharePercents    TEXT,              -- 프롬프트에 들어간 분야별 시청 시간 정수 % JSON(재생성 판단용)
      categoryDistribution TEXT,              -- JSON 문자열 (sessions와 동일 포맷)
      entropy              REAL,
      review               TEXT,              -- 참여자에게 노출된 누적 리뷰 문장(최신본)
      reviewTopic          TEXT,
      source               TEXT,              -- 'llm' | 'fallback'
      promptVersion        TEXT,              -- 오늘 누적 리뷰 전용 버전 (세션 PROMPT_VERSION과 별개)
      llmStatus            TEXT,              -- 'success' | 'fallback'
      failureReason        TEXT,              -- timeout | http_error | empty_response
                                               -- | parse_error | network_error | policy_filtered
                                               -- | number_mismatch(입력에 없는 숫자를 씀)
      geminiMs             INTEGER,
      genCount             INTEGER,           -- 그날 몇 번째 재생성으로 만들어진 최신본인지(관측용)
      generatedAt          TEXT    NOT NULL,  -- 이 최신본을 생성한 시각
      createdAt            TEXT    DEFAULT (datetime('now')),
      updatedAt            TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_today_reviews_participant_date
      ON today_reviews(anonymousId, reviewDate);

    -- 오늘 리뷰 생성 이력 (append-only — UPDATE·DELETE 금지)
    -- today_reviews는 같은 날 다시 만들 때 덮어써 참여자가 이미 본 문장이 사라진다. 생성할 때마다 한 행씩 쌓는다.
    -- 시각 t에 보이던 그 날짜 버전 = generatedAt <= t 인 가장 최근 행. 자격과 무관하게 남으므로 실제 노출은 집단·기간으로 판정한다.
    CREATE TABLE IF NOT EXISTS today_review_versions (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId          TEXT    NOT NULL,
      reviewDate           TEXT    NOT NULL,
      sessionId            TEXT,              -- 이 생성을 일으킨 세션(세션 저장 때). 자정 배치·이관한 행은 NULL
      sessionCount         INTEGER,
      videoCount           INTEGER,
      validVideoCount      INTEGER,
      timeSharePercents    TEXT,
      categoryDistribution TEXT,
      entropy              REAL,
      review               TEXT,
      reviewTopic          TEXT,
      source               TEXT,
      promptVersion        TEXT,
      llmStatus            TEXT,
      failureReason        TEXT,
      geminiMs             INTEGER,
      genCount             INTEGER,
      generatedAt          TEXT    NOT NULL,
      createdAt            TEXT    DEFAULT (datetime('now')),  -- 이관된 행은 이관 시각이라 generatedAt보다 늦다
      -- 계산에 들어간 그날 기록의 그때 값 JSON 배열(reviewInputSnapshot). 칸 도입 전 행·이관한 행은 NULL
      inputSnapshot        TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_today_review_versions_participant_date
      ON today_review_versions(anonymousId, reviewDate, generatedAt);
  `);
}

const PERIOD_REVIEW_VERSION_COLUMNS = `anonymousId, periodIndex, periodStart, periodEnd, isBaseline,
  sessionCount, videoCount, categoryDistribution, entropy, weightedEntropy,
  weightedCategoryDistribution, validVideoCount, review, reviewTopic, source,
  promptVersion, llmStatus, failureReason, geminiMs, generatedAt`;

/**
 * 이력에 없는 period_reviews 최신본을 복사한다. 매 기동마다 돌아도 같은 행을 두 번 넣지 않는다.
 * 이력 테이블 도입 전 행을 옮기고, 이후에는 "최신본은 항상 이력에도 있다"를 지키는 안전장치로 남는다.
 * 도입 전에 이미 덮어쓴 버전은 되살릴 수 없다.
 */
function backfillPeriodReviewVersions() {
  db.exec(`
    INSERT INTO period_review_versions (${PERIOD_REVIEW_VERSION_COLUMNS})
    SELECT ${PERIOD_REVIEW_VERSION_COLUMNS} FROM period_reviews p
     WHERE NOT EXISTS (
       SELECT 1 FROM period_review_versions v
        WHERE v.anonymousId = p.anonymousId
          AND v.periodIndex = p.periodIndex
          AND v.generatedAt = p.generatedAt
     )
  `);
}

const TODAY_REVIEW_VERSION_COLUMNS = `anonymousId, reviewDate, sessionCount, videoCount,
  validVideoCount, timeSharePercents, categoryDistribution, entropy, review, reviewTopic,
  source, promptVersion, llmStatus, failureReason, geminiMs, genCount, generatedAt`;

/** 이력에 없는 today_reviews 최신본을 복사한다(backfillPeriodReviewVersions와 같은 규칙). 어느 세션이 만들었는지는 모른다. */
function backfillTodayReviewVersions() {
  db.exec(`
    INSERT INTO today_review_versions (${TODAY_REVIEW_VERSION_COLUMNS})
    SELECT ${TODAY_REVIEW_VERSION_COLUMNS} FROM today_reviews t
     WHERE NOT EXISTS (
       SELECT 1 FROM today_review_versions v
        WHERE v.anonymousId = t.anonymousId
          AND v.reviewDate = t.reviewDate
          AND v.generatedAt = t.generatedAt
     )
  `);
}

// 이미 컬럼이 있으면(신규 DB) 조용히 넘어가고, 없으면(기존 DB) 추가한다.
function addColumn(table, name, type) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  } catch (err) {
    if (!/duplicate column name/i.test(err.message)) throw err;
  }
}

module.exports = { db, initializeDB, addColumn };
