import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "../study-schedule.js";

// E2E: 시청 감지 이후 단계 — 세션 분석 → 서버 전송(videoId 목록만 보내면 서버가
// categoryId 조회·다양성 계산·세션 저장·오늘 리뷰 생성을 한 번에 처리) → 응답 반영
// (로컬 저장·캐시) → 알림
// background.js는 manifest.json에서 type:module로 선언된 서비스워커라 export를 붙여도
// 실제 확장 동작에 영향이 없다. 모듈 최상단이 chrome.alarms.create 등 부작용을 즉시 실행하므로,
// 매 테스트마다 chrome 목을 새로 세팅한 뒤 vi.resetModules()로 모듈을 새로 import한다

// config.js는 gitignore 대상이라 로컬엔 개발자가 미리 채워둔 실제 값이 있을 수 있지만,
// CI처럼 새로 체크아웃한 환경에선 scripts/ensure-config.js가 config.example.js를 그대로
// 복사해 SERVER_URL이 "YOUR_SERVER_URL_HERE" placeholder로 남는다. background.js는 이
// placeholder를 보면 postSessionToServer를 조용히 건너뛰므로, 로컬에서만 우연히 통과하고
// CI에서는 항상 실패하는 결과가 났었다. 테스트가 로컬 파일 상태에 좌우되지 않도록 고정값으로 목킹한다.
// GEMINI_API_KEY·YOUTUBE_API_KEY 둘 다 더 이상 확장 프로그램에 없다 — "오늘 리뷰" 생성과
// categoryId 조회를 전부 서버가 직접 한다(연구 무결성 점검 항목 1 후속 조치: 확장 프로그램
// 파일을 열어보면 키가 그대로 노출되는 문제가 있었다).
vi.mock("../config.js", () => ({
  SERVER_URL: "http://localhost:3000",
}));

function createChromeMock() {
  let store = {};
  return {
    storage: {
      local: {
        get: (keys) => {
          if (keys == null) return Promise.resolve({ ...store });
          if (typeof keys === "string")
            return Promise.resolve({ [keys]: store[keys] });
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) out[k] = store[k];
            return Promise.resolve(out);
          }
          return Promise.resolve({ ...store });
        },
        set: (obj) => {
          store = { ...store, ...obj };
          return Promise.resolve();
        },
        remove: (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
          return Promise.resolve();
        },
      },
    },
    alarms: {
      create: vi.fn(),
      onAlarm: { addListener: vi.fn() },
    },
    tabs: {
      onRemoved: { addListener: vi.fn() },
      query: vi.fn(async () => []),
    },
    scripting: {
      executeScript: vi.fn(async () => []),
    },
    runtime: {
      onMessage: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
      getContexts: vi.fn(async () => []),
      getURL: (p) => `chrome-extension://fake/${p}`,
      getManifest: () => ({
        version: "2.4.1",
        content_scripts: [
          {
            matches: ["*://*.youtube.com/*"],
            js: ["study-schedule.js", "content.js"],
          },
        ],
      }),
    },
    notifications: {
      create: vi.fn(),
      clear: vi.fn(),
      onButtonClicked: { addListener: vi.fn() },
      onClicked: { addListener: vi.fn() },
    },
    action: {
      setIcon: vi.fn(),
      openPopup: vi.fn(async () => {}),
    },
    windows: {
      getLastFocused: vi.fn(async () => ({ id: 1, state: "normal" })),
      update: vi.fn(async () => ({})),
      create: vi.fn(async () => ({ id: 2 })),
    },
  };
}

// 서버 전송(sessions)만 나간다 — categoryId 조회는 서버 안에서 일어나므로 확장은
// googleapis를 직접 호출하지 않는다. sessions 응답의 data.categoryDistribution/entropy가
// 곧 "서버가 videoId 목록으로 계산해 돌려준 다양성 결과"이고, data.todayReview가 "서버가
// 생성해 돌려준 오늘 리뷰"다.
function createFetchMock({
  todayReview,
  categoryDistribution = { 음악: 1 },
  entropy = 0,
}) {
  const calls = { sessions: [] };

  const fetchMock = vi.fn(async (url, options = {}) => {
    const href = String(url);

    if (href.endsWith("/api/sessions")) {
      calls.sessions.push(JSON.parse(options.body));
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: { todayReview, categoryDistribution, entropy },
        }),
      };
    }

    throw new Error(`예상치 못한 fetch 호출: ${href}`);
  });

  return { fetchMock, calls };
}

const FIXED_NOW = new Date(2026, 0, 10, 12, 0, 0);
const { TOTAL_DAYS, BASELINE_DAYS, END_GRACE_DAYS } = globalThis.ViewLensStudy;
// 기준선이 끝난 다음 날 — 실험군 알림 대상이고 아직 수집 중
const ACTIVE_INSTALL_DATE = new Date(
  2026,
  0,
  10 - (BASELINE_DAYS + 1),
).toISOString();
// 전송 기간까지 끝난 설치일
const ENDED_INSTALL_DATE = new Date(
  FIXED_NOW - (TOTAL_DAYS + END_GRACE_DAYS + 2) * 86400000,
).toISOString();

async function loadAnalyzeSession() {
  vi.resetModules();
  const mod = await import("../background.js");
  return mod.analyzeSession;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
});

afterEach(() => {
  vi.useRealTimers();
  delete global.chrome;
  delete global.fetch;
});

describe("analyzeSession — 시청 감지 이후 전체 파이프라인 E2E", () => {
  it("성공 경로: 서버 전송 → 응답의 카테고리 분포·오늘 리뷰를 로컬에 반영 → 알림까지 전부 맞물려 동작한다", async () => {
    global.chrome = createChromeMock();
    const { fetchMock, calls } = createFetchMock({
      todayReview: {
        reviewDate: "2026-01-10",
        review: "오늘은 음악 영상 위주로 보셨네요.",
        reviewTopic: "음악",
        source: "llm",
        promptVersion: "viewlens-today-mirror-v1.0",
      },
    });
    global.fetch = fetchMock;

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE, // 베이스라인 훨씬 지남 → 알림 대상
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
        },
      ],
    });

    const analyzeSession = await loadAnalyzeSession();
    await analyzeSession({
      sessionId: "s1",
      videos: [{ videoId: "v1", title: "노래 모음" }],
    });

    // 1) 로컬 세션에 분석 결과 + 서버가 돌려준 오늘 리뷰가 반영됐는지
    const { sessions } = await global.chrome.storage.local.get("sessions");
    const saved = sessions.find((s) => s.sessionId === "s1");
    expect(saved.categoryDistribution).toEqual({ 음악: 1 });
    expect(saved.entropy).toBe(0);
    expect(saved.review).toBe("오늘은 음악 영상 위주로 보셨네요.");
    expect(saved.reviewTopic).toBe("음악");

    // 2) 오늘 리뷰 이력 캐시(팝업이 읽는 곳)에도 병합됐는지
    const { todayReviewsCache } =
      await global.chrome.storage.local.get("todayReviewsCache");
    expect(todayReviewsCache.anonymousId).toBe("a1");
    expect(todayReviewsCache.reviews).toEqual([
      expect.objectContaining({
        reviewDate: "2026-01-10",
        review: "오늘은 음악 영상 위주로 보셨네요.",
      }),
    ]);

    // 3) 알림 대상(EXP, 베이스라인 아님)이라 실제로 알림이 떴는지
    expect(global.chrome.notifications.create).toHaveBeenCalledTimes(1);

    // 4) 서버로 전송된 세션 데이터는 categoryId 조회·다양성 계산에 필요한 videoId
    // 목록과 타이밍 지표만 담는다 — categoryDistribution/entropy는 이제 서버가 계산해
    // 응답으로 돌려주는 값이므로, 클라이언트가 직접 계산해 요청 본문에 실어 보내지 않는다.
    expect(calls.sessions).toHaveLength(1);
    expect(calls.sessions[0]).toMatchObject({
      anonymousId: "a1",
      sessionId: "s1",
      videoIds: ["v1"],
      feedbackNotifiedAt: expect.any(String),
    });
    expect(calls.sessions[0]).not.toHaveProperty("categoryDistribution");
    expect(calls.sessions[0]).not.toHaveProperty("entropy");
    expect(calls.sessions[0]).not.toHaveProperty("review");
    expect(calls.sessions[0]).not.toHaveProperty("llmStatus");
  });

  // 팝업은 세션의 응답 여부(syncedToServer)로 "생성 중"을 판단하고 리뷰를 받은 세션(review)에 잠금을 묶는다.
  // 응답 여부만 먼저 저장되면 그 사이에 옛 리뷰가 잠깐 풀린 채 보일 수 있다
  it("리뷰 캐시를 먼저 갱신하고, 세션에는 응답 여부와 리뷰를 한 번에 저장한다", async () => {
    global.chrome = createChromeMock();
    const { fetchMock } = createFetchMock({
      todayReview: {
        reviewDate: "2026-01-10",
        review: "새 리뷰",
        reviewTopic: "음악",
      },
    });
    global.fetch = fetchMock;
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
        },
      ],
    });
    const writes = [];
    const originalSet = global.chrome.storage.local.set;
    global.chrome.storage.local.set = vi.fn(async (obj) => {
      writes.push(structuredClone(obj));
      return originalSet(obj);
    });

    const analyzeSession = await loadAnalyzeSession();
    await analyzeSession({
      sessionId: "s1",
      videos: [{ videoId: "v1", title: "노래 모음" }],
    });

    const syncedWrite = writes.findIndex((w) =>
      w.sessions?.some(
        (x) => x.sessionId === "s1" && x.syncedToServer === true,
      ),
    );
    const cacheWrite = writes.findIndex((w) => w.todayReviewsCache);
    expect(syncedWrite).toBeGreaterThan(-1);
    expect(cacheWrite).toBeGreaterThan(-1);
    expect(cacheWrite).toBeLessThan(syncedWrite);
    expect(
      writes[syncedWrite].sessions.find((x) => x.sessionId === "s1").review,
    ).toBe("새 리뷰");
  });

  it("서버 응답에 오늘 리뷰가 없으면(자격 없음 등) 로컬에도 리뷰 텍스트를 저장하지 않는다", async () => {
    global.chrome = createChromeMock();
    const { fetchMock, calls } = createFetchMock({ todayReview: null });
    global.fetch = fetchMock;

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "CON",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
        },
      ],
    });

    const analyzeSession = await loadAnalyzeSession();
    await analyzeSession({
      sessionId: "s1",
      videos: [{ videoId: "v1", title: "노래 모음" }],
    });

    const { sessions } = await global.chrome.storage.local.get("sessions");
    const saved = sessions.find((s) => s.sessionId === "s1");
    // 리뷰(피드백)는 자격이 없어 비어 있지만, 시청 데이터 자체(연구 데이터의 핵심)는
    // 대조군도 실험군과 동일하게 수집된다 — "피드백 미노출"과 "데이터 미수집"은 별개다
    expect(saved.categoryDistribution).toEqual({ 음악: 1 });
    expect(saved.entropy).toBe(0);
    expect(saved.review).toBeUndefined();

    expect(calls.sessions).toHaveLength(1);
    expect(calls.sessions[0]).toMatchObject({
      anonymousId: "a1",
      sessionId: "s1",
      videoIds: ["v1"],
    });
    expect(calls.sessions[0]).not.toHaveProperty("categoryDistribution");
    expect(calls.sessions[0]).not.toHaveProperty("entropy");

    const { todayReviewsCache } =
      await global.chrome.storage.local.get("todayReviewsCache");
    expect(todayReviewsCache).toBeUndefined();

    // CON은 애초에 알림 대상이 아니다(그룹과 무관하게 항상 꺼져 있음)
    expect(global.chrome.notifications.create).not.toHaveBeenCalled();
    expect(calls.sessions[0].feedbackNotifiedAt).toBeNull();
  });

  it("서버 전송 자체가 실패해도(오프라인 등) 세션 분석 결과는 로컬에 남아 있다", async () => {
    global.chrome = createChromeMock();
    global.fetch = vi.fn().mockRejectedValue(new TypeError("network down"));

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
        },
      ],
    });

    const analyzeSession = await loadAnalyzeSession();
    // fetch 자체가 실패해도 analyzeSession은 예외를 던지지 않는다(postSessionToServer가
    // 네트워크 오류를 흡수해 null을 반환).
    await expect(
      analyzeSession({
        sessionId: "s1",
        videos: [{ videoId: "v1", title: "노래 모음" }],
      }),
    ).resolves.toBeUndefined();

    const { sessions } = await global.chrome.storage.local.get("sessions");
    const saved = sessions.find((s) => s.sessionId === "s1");
    // categoryDistribution/entropy는 서버 응답에서만 채워진다(전면 이관 이후 동작) —
    // 이번 요청 자체가 실패했으므로 아직 값이 없다. 이전(클라이언트가 직접 계산하던
    // 시절)에는 오프라인이어도 로컬 계산 결과가 즉시 채워졌지만, 이제는 서버 응답을
    // 받기 전까지 팝업의 카테고리 그래프가 이 세션에 대해 비어 있다 — 재시도가 성공하면
    // 채워진다(아래 retryUnsyncedSessions 스위트 참고).
    expect(saved.categoryDistribution).toBeUndefined();
    expect(saved.review).toBeUndefined();
    // 재시도 큐(retryUnsyncedSessions)가 이 세션을 찾아낼 수 있어야 하므로 false로
    // 명시돼 있어야 한다(필드 자체가 없는 것과는 구분).
    expect(saved.syncedToServer).toBe(false);

    // 알림 대상(EXP, 베이스라인 아님)이라도 서버 전송이 실패해 오늘 리뷰를 받지 못했다면
    // 알림을 띄우지 않는다 — 그렇지 않으면 "피드백이 업데이트됐어요" 알림만 뜨고
    // 팝업엔 실제 리뷰 없이 "생성 중" 상태만 보이는 불일치가 생긴다.
    expect(global.chrome.notifications.create).not.toHaveBeenCalled();
  });

  // 서버가 200을 반환해도 YouTube API 실패 등으로 categoryDistribution을
  // 아직 확정 못 했으면(null) syncedToServer를 true로 확정하지 않는다. {}·0처럼 확정값으로
  // 저장해버리면 원인이 나중에 풀려도 다시 채울 방법이 없기 때문이다.
  it("서버가 200을 반환해도 categoryDistribution이 null(분석 미완료)이면 동기화 완료로 확정하지 않는다", async () => {
    global.chrome = createChromeMock();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: { categoryDistribution: null, entropy: null, todayReview: null },
      }),
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
        },
      ],
    });

    const analyzeSession = await loadAnalyzeSession();
    await analyzeSession({
      sessionId: "s1",
      videos: [{ videoId: "v1", title: "노래 모음" }],
    });

    const { sessions } = await global.chrome.storage.local.get("sessions");
    const saved = sessions.find((s) => s.sessionId === "s1");
    expect(saved.categoryDistribution).toBeNull();
    // 요청 자체는 성공했지만(200) 분석이 미완료라 재시도 큐가 계속 집어가야 한다.
    expect(saved.syncedToServer).toBe(false);
  });
});

// 서버 장애 대비 로컬 큐잉/재시도 로직 (데이터 유실 방지).
// analyzeSession의 최초 전송이 실패해도 세션은 syncedToServer:false로 로컬에 남고,
// retryUnsyncedSessions(1분 알람에서 checkSessionTimeout과 함께 호출됨)가 이를 찾아 재전송
describe("retryUnsyncedSessions — 서버 장애 대비 로컬 재시도 큐", () => {
  it("최초 서버 전송이 실패해도, 재시도에서 성공하면 리뷰 반영과 알림까지 완료된다", async () => {
    global.chrome = createChromeMock();
    const calls = { sessions: [] };
    let sessionAttempt = 0;
    global.fetch = vi.fn(async (url, options = {}) => {
      const href = String(url);
      if (href.endsWith("/api/sessions")) {
        calls.sessions.push(JSON.parse(options.body));
        sessionAttempt++;
        if (sessionAttempt === 1) {
          throw new TypeError("network down"); // 최초 시도: 오프라인
        }
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              categoryDistribution: { 음악: 1 },
              entropy: 0,
              todayReview: {
                reviewDate: "2026-01-10",
                review: "오늘은 음악 영상 위주로 보셨네요.",
                reviewTopic: "음악",
                source: "llm",
                promptVersion: "viewlens-today-mirror-v1.0",
              },
            },
          }),
        };
      }
      throw new Error(`예상치 못한 fetch 호출: ${href}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
        },
      ],
    });

    vi.resetModules();
    const mod = await import("../background.js");

    await mod.analyzeSession({
      sessionId: "s1",
      videos: [{ videoId: "v1", title: "노래 모음" }],
    });

    // 최초 시도는 오프라인으로 실패 — 아직 미동기화 상태, 알림도 없다.
    let { sessions } = await global.chrome.storage.local.get("sessions");
    let saved = sessions.find((s) => s.sessionId === "s1");
    expect(saved.syncedToServer).toBe(false);
    expect(saved.review).toBeUndefined();
    expect(global.chrome.notifications.create).not.toHaveBeenCalled();

    // 1분 알람 틱마다 도는 재시도 — 이번엔 서버가 정상 응답한다.
    await mod.retryUnsyncedSessions();

    ({ sessions } = await global.chrome.storage.local.get("sessions"));
    saved = sessions.find((s) => s.sessionId === "s1");
    expect(saved.syncedToServer).toBe(true);
    expect(saved.review).toBe("오늘은 음악 영상 위주로 보셨네요.");

    const { todayReviewsCache } =
      await global.chrome.storage.local.get("todayReviewsCache");
    expect(todayReviewsCache.reviews).toEqual([
      expect.objectContaining({ reviewDate: "2026-01-10" }),
    ]);

    expect(global.chrome.notifications.create).toHaveBeenCalledTimes(1);
    // 최초 시도(오프라인 실패) + 재시도(성공) — /api/sessions만 두 번 호출된다.
    expect(calls.sessions).toHaveLength(2);
  });

  it("재시도 중 서버가 409(중복 세션)를 반환하면 재전송 없이 동기화 완료로 처리하고, 서버가 돌려준 categoryDistribution/entropy로 로컬 그래프를 채운다", async () => {
    global.chrome = createChromeMock();
    const calls = { sessions: [] };
    global.fetch = vi.fn(async (url, options = {}) => {
      const href = String(url);
      if (href.endsWith("/api/sessions")) {
        calls.sessions.push(JSON.parse(options.body));
        return {
          ok: false,
          status: 409,
          json: async () => ({
            success: false,
            data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
          }),
        };
      }
      throw new Error(`예상치 못한 fetch 호출: ${href}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
          // 최초 시도가 이미 서버에 저장까지는 됐지만 응답을 못 받아 실패로 남았던
          // 상황을 재현한다 — categoryDistribution/entropy는 서버 응답에서만 채워지므로
          // (전면 이관 이후), 이 시점엔 아직 로컬에 없는 게 정상이다.
          videoCount: 1,
          syncedToServer: false,
        },
      ],
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsyncedSessions();

    const { sessions } = await global.chrome.storage.local.get("sessions");
    const saved = sessions.find((s) => s.sessionId === "s1");
    // 서버엔 이미 반영돼 있던 것(중복 오류)이므로, 다시 보내지 않고 동기화 완료로 처리한다.
    expect(saved.syncedToServer).toBe(true);
    expect(saved.review).toBeUndefined();
    // 409 응답에 실려온 categoryDistribution/entropy로 로컬 카테고리 그래프가 채워진다
    // (코드리뷰 반영 전에는 이 값이 비어있는 게 알려진 트레이드오프였다).
    expect(saved.categoryDistribution).toEqual({ 음악: 1 });
    expect(saved.entropy).toBe(0);
    expect(calls.sessions).toHaveLength(1);
  });

  it("이미 동기화됐거나(true) 이 기능 이전에 만들어져 필드 자체가 없는 세션은 건드리지 않는다", async () => {
    global.chrome = createChromeMock();
    const calls = { sessions: [] };
    global.fetch = vi.fn(async (url) => {
      calls.sessions.push(String(url));
      return {
        ok: true,
        json: async () => ({ success: true, data: { todayReview: null } }),
      };
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s-already-synced",
          categoryDistribution: { 음악: 1 },
          entropy: 0,
          videoCount: 1,
          syncedToServer: true,
        },
        {
          // syncedToServer 필드 자체가 없음 — 이 재시도 기능이 생기기 전에 이미
          // 분석·전송됐던(혹은 실패했던) 레거시 세션. 일괄 재전송 대상이 아니다.
          sessionId: "s-legacy",
          categoryDistribution: { 음악: 1 },
          entropy: 0,
          videoCount: 1,
        },
        {
          // 아직 분석 자체가 끝나지 않은 세션(categoryDistribution 없음).
          sessionId: "s-not-analyzed-yet",
        },
      ],
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsyncedSessions();

    expect(calls.sessions).toHaveLength(0);
  });

  // 알람 리스너는 retryUnsyncedSessions/retryUnsentVideoEvents/checkSessionTimeout을
  // await 없이 나란히 호출한다 — 즉 같은 세션을 두 경로가 "동시에" 다시 시도할 수 있다
  // (예: checkSessionTimeout이 막 끝낸 세션을, 같은 틱의 retryUnsyncedSessions가 곧바로
  // 집는 경우). 이 테스트는 그 경합을 재현해, 서버의 409(중복 세션) 응답 덕분에 알림이
  // 두 번 뜨거나 오늘 리뷰 캐시가 잘못 반영되지 않음을 확인한다.
  it("같은 세션을 두 경로가 동시에 재시도해도(경합) 알림은 한 번만 뜬다", async () => {
    global.chrome = createChromeMock();
    const calls = { sessions: [] };
    let sessionAttempt = 0;
    global.fetch = vi.fn(async (url, options = {}) => {
      const href = String(url);
      if (href.endsWith("/api/sessions")) {
        calls.sessions.push(JSON.parse(options.body));
        sessionAttempt++;
        // 첫 요청이 서버에 실제로 먼저 도착해 저장을 마쳤다고 가정 — 두 번째는 UNIQUE
        // 제약(sessionId)에 걸려 409를 받는다(실제 동시 요청에서 서버가 보이는 동작).
        if (sessionAttempt === 1) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                categoryDistribution: { 음악: 1 },
                entropy: 0,
                todayReview: {
                  reviewDate: "2026-01-10",
                  review: "오늘은 음악 영상 위주로 보셨네요.",
                  reviewTopic: "음악",
                  source: "llm",
                  promptVersion: "viewlens-today-mirror-v1.0",
                },
              },
            }),
          };
        }
        // 실제 서버는 409에도 이미 저장된 categoryDistribution/entropy를 본문에 함께
        // 돌려준다(승자 요청이 방금 계산해 저장한 값과 같다) — 빈 문자열이 아니다.
        return {
          ok: false,
          status: 409,
          json: async () => ({
            success: false,
            data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
          }),
        };
      }
      throw new Error(`예상치 못한 fetch 호출: ${href}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
          categoryDistribution: { 음악: 1 },
          entropy: 0,
          videoCount: 1,
          syncedToServer: false,
        },
      ],
    });

    vi.resetModules();
    const mod = await import("../background.js");
    // checkSessionTimeout의 최초 전송(analyzeSession)과 재시도 큐를 나란히 호출해 실제 경합을 재현한다.
    // 같은 큐의 중복 실행은 재진입 가드가 막으므로, 409가 필요한 건 서로 다른 두 경로의 경합이다.
    const [session] = (await global.chrome.storage.local.get("sessions"))
      .sessions;
    await Promise.all([
      mod.analyzeSession(session),
      mod.retryUnsyncedSessions(),
    ]);

    expect(calls.sessions).toHaveLength(2);
    // 승자(200)든 패자(409)든 최종적으로 동기화 완료 상태로 수렴한다.
    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions.find((s) => s.sessionId === "s1").syncedToServer).toBe(
      true,
    );
    // 알림은 승자 쪽 한 번만 뜬다 — 패자는 "DUPLICATE"를 보고 즉시 반환하므로
    // showFeedbackNotification을 다시 호출하지 않는다.
    expect(global.chrome.notifications.create).toHaveBeenCalledTimes(1);
  });
});

// 연구 무결성 점검: content.js의 /api/video-events 즉시 전송은 fire-and-forget이라
// 실패해도 그 자리에서 조용히 버려졌다. retryUnsentVideoEvents(1분 알람에서
// checkSessionTimeout·retryUnsyncedSessions와 함께 호출됨)가 sent:true가 안 된 영상
// 이벤트를 세션 종료 전(video__ 키)·후(sessions[].videos) 가리지 않고 찾아 재전송한다.
describe("retryUnsentVideoEvents — 영상 이벤트 서버 장애 대비 재시도 큐", () => {
  it("세션 종료 전(video__ 키)에 남은 미전송 영상을 재전송하고 sent:true로 표시한다", async () => {
    global.chrome = createChromeMock();
    const calls = { videoEvents: [] };
    global.fetch = vi.fn(async (url, options = {}) => {
      const href = String(url);
      if (href.endsWith("/api/video-events")) {
        calls.videoEvents.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${href}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      currentSession: { sessionId: "s1", startTime: "2026-01-10T11:00:00Z" },
      video__s1__uuid1: {
        videoId: "v1",
        title: "노래 모음",
        watchedAt: "2026-01-10T11:00:00Z",
        sent: false, // 최초 즉시 전송(content.js)이 실패해 남은 상태
        eventId: "uuid1", // content.js가 최초 시도 때 발급해둔 멱등 키
        isShortsUrl: 1,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentVideoEvents();

    expect(calls.videoEvents).toHaveLength(1);
    expect(calls.videoEvents[0]).toMatchObject({
      anonymousId: "a1",
      videoId: "v1",
      sessionId: "s1",
      // 최초 시도와 같은 eventId를 재전송해야 서버가 OR IGNORE로 중복을 걸러낸다.
      eventId: "uuid1",
      // coderabbitai 리뷰: 재시도 경로가 이 값을 빠뜨리면 서버에 NULL로 저장된다.
      isShortsUrl: 1,
    });

    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__uuid1"].sent).toBe(true);
  });

  it("다시 재생해 새로 만든 기록을 재전송하면 앞 기록의 eventId(resumedFromEventId)도 함께 보낸다", async () => {
    global.chrome = createChromeMock();
    const calls = { videoEvents: [] };
    global.fetch = vi.fn(async (url, options = {}) => {
      const href = String(url);
      if (href.endsWith("/api/video-events")) {
        calls.videoEvents.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${href}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      currentSession: { sessionId: "s2", startTime: "2026-01-10T11:20:00Z" },
      video__s2__uuid2: {
        videoId: "v1",
        watchedAt: "2026-01-10T11:20:00Z",
        sent: false,
        eventId: "uuid2",
        resumedFromEventId: "uuid1",
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentVideoEvents();

    expect(calls.videoEvents).toHaveLength(1);
    expect(calls.videoEvents[0]).toMatchObject({
      eventId: "uuid2",
      resumedFromEventId: "uuid1",
    });
  });

  it("재전송 본문에 직전·현재 URL의 재생목록 여부도 함께 보낸다", async () => {
    global.chrome = createChromeMock();
    const calls = { videoEvents: [] };
    global.fetch = vi.fn(async (url, options = {}) => {
      const href = String(url);
      if (href.endsWith("/api/video-events")) {
        calls.videoEvents.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${href}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      currentSession: { sessionId: "s3", startTime: "2026-01-10T11:30:00Z" },
      video__s3__uuid3: {
        videoId: "v3",
        watchedAt: "2026-01-10T11:30:00Z",
        sent: false,
        eventId: "uuid3",
        entryHost: "www.youtube.com",
        entryPath: "/watch",
        entryHasList: 1,
        watchHasList: 1,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentVideoEvents();

    expect(calls.videoEvents).toHaveLength(1);
    expect(calls.videoEvents[0]).toMatchObject({
      eventId: "uuid3",
      entryHasList: 1,
      watchHasList: 1,
    });
  });

  it("세션 종료 후(sessions[].videos)에 남은 미전송 영상도 재전송하고 sent:true로 표시한다", async () => {
    global.chrome = createChromeMock();
    const calls = { videoEvents: [] };
    global.fetch = vi.fn(async (url, options = {}) => {
      const href = String(url);
      if (href.endsWith("/api/video-events")) {
        calls.videoEvents.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${href}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: "2026-01-10T11:00:00Z",
          endTime: "2026-01-10T11:20:00Z",
          videos: [
            {
              videoId: "v1",
              title: "노래 모음",
              watchedAt: "2026-01-10T11:00:00Z",
              sent: true, // 이미 성공 — 건드리면 안 됨
            },
            {
              videoId: "v2",
              title: "게임 하이라이트",
              watchedAt: "2026-01-10T11:10:00Z",
              sent: false, // 세션이 끝날 때까지 전송이 안 됐던 영상
            },
          ],
        },
      ],
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentVideoEvents();

    // 이미 sent:true인 v1은 다시 보내지 않는다.
    expect(calls.videoEvents).toHaveLength(1);
    expect(calls.videoEvents[0]).toMatchObject({
      anonymousId: "a1",
      videoId: "v2",
      sessionId: "s1",
    });

    const { sessions } = await global.chrome.storage.local.get("sessions");
    const videos = sessions[0].videos;
    expect(videos.find((v) => v.videoId === "v1").sent).toBe(true);
    expect(videos.find((v) => v.videoId === "v2").sent).toBe(true);
  });

  it("재전송도 실패하면 sent:false로 남겨 다음 알람 틱에서 다시 시도할 수 있게 한다", async () => {
    global.chrome = createChromeMock();
    global.fetch = vi.fn().mockRejectedValue(new TypeError("network down"));

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      video__s1__uuid1: {
        videoId: "v1",
        title: "노래 모음",
        watchedAt: "2026-01-10T11:00:00Z",
        sent: false,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentVideoEvents();

    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__uuid1"].sent).toBe(false);
  });

  it("anonymousId가 없으면(온보딩 전) 아무것도 시도하지 않는다", async () => {
    global.chrome = createChromeMock();
    const calls = [];
    global.fetch = vi.fn(async (url) => {
      calls.push(String(url));
      return { ok: true, json: async () => ({ success: true }) };
    });

    await global.chrome.storage.local.set({
      video__s1__uuid1: {
        videoId: "v1",
        title: "노래 모음",
        watchedAt: "2026-01-10T11:00:00Z",
        sent: false,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentVideoEvents();

    expect(calls).toHaveLength(0);
  });

  it("sent 필드 자체가 없는 레거시 영상은 재전송하지 않는다(확장 업데이트 직후 대량 중복 방지)", async () => {
    global.chrome = createChromeMock();
    const calls = [];
    global.fetch = vi.fn(async (url) => {
      calls.push(String(url));
      return { ok: true, json: async () => ({ success: true }) };
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      // 이 재시도 큐가 생기기 전(구버전 content.js)에 기록된 영상 — sent 필드가 없다.
      // 대부분 이미 서버 전송에 성공한 상태라, 이걸 재전송하면 eventId도 없어
      // video_events에 영구 중복 행이 쌓인다.
      video__s1__legacy: {
        videoId: "v1",
        title: "노래 모음",
        watchedAt: "2026-01-10T11:00:00Z",
      },
      sessions: [
        {
          sessionId: "s2",
          videos: [
            { videoId: "v2", title: "게임", watchedAt: "2026-01-10T12:00:00Z" },
          ],
        },
      ],
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentVideoEvents();

    expect(calls).toHaveLength(0);
  });
});

// 시청시간 원시 데이터 재시도 큐 — content.js의 finalizePreviousWatchStats나
// pagehide 핸들러가 남겨둔, 아직 서버에 확정 반영 못한 watchedSeconds를 찾아 PATCH로
// 재전송한다. video-events(POST, "봤다")와는 독립된 별도 큐다.
describe("retryUnsentWatchStats — 시청시간 서버 장애 대비 재시도 큐", () => {
  it("세션 종료 전(video__ 키)에 남은 미반영 시청시간을 PATCH로 재전송하고 watchStatsSent:true로 표시한다", async () => {
    global.chrome = createChromeMock();
    const calls = { patches: [] };
    global.fetch = vi.fn(async (url, options = {}) => {
      const href = String(url);
      if (href.includes("/api/video-events/") && options.method === "PATCH") {
        calls.patches.push({ url: href, body: JSON.parse(options.body) });
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${href}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      video__s1__uuid1: {
        videoId: "v1",
        eventId: "uuid1",
        watchedSeconds: 42,
        playbackRate: 1,
        wasBackgrounded: 0,
        watchStatsSent: false,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentWatchStats();

    expect(calls.patches).toHaveLength(1);
    expect(calls.patches[0].url).toBe(
      "http://localhost:3000/api/video-events/uuid1",
    );
    expect(calls.patches[0].body).toMatchObject({
      anonymousId: "a1",
      watchedSeconds: 42,
      playbackRate: 1,
      wasBackgrounded: 0,
    });

    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__uuid1"].watchStatsSent).toBe(true);
  });

  it("탭을 닫아 최종값이 없는 영상은 오래된 체크포인트 값을 PATCH하고, 기록에 남긴 뒤 체크포인트를 지운다", async () => {
    global.chrome = createChromeMock();
    const patches = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === "PATCH") {
        patches.push({ url: String(url), body: JSON.parse(options.body) });
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${url}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      video__s1__uuid1: { videoId: "v1", eventId: "uuid1", sent: true },
      watchcp__uuid1: {
        sessionId: "s1",
        eventId: "uuid1",
        watchedSeconds: 37,
        playbackRate: 1,
        wasBackgrounded: 0,
        at: Date.now() - 3 * 60 * 1000,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentWatchStats();

    expect(patches).toHaveLength(1);
    expect(patches[0].url).toBe("http://localhost:3000/api/video-events/uuid1");
    expect(patches[0].body).toMatchObject({ watchedSeconds: 37 });

    let all = await global.chrome.storage.local.get(null);
    expect(all.video__s1__uuid1).toMatchObject({
      watchedSeconds: 37,
      watchStatsSent: true,
    });

    // 다음 알람 틱: 더 보낼 것이 없고 체크포인트는 정리된다
    await mod.retryUnsentWatchStats();
    expect(patches).toHaveLength(1);
    all = await global.chrome.storage.local.get(null);
    expect(all.watchcp__uuid1).toBeUndefined();
  });

  it("체크포인트로 보낸 뒤 탭이 깨어나 더 큰 체크포인트를 쓰면 다음 재시도에서 그 값을 다시 보낸다", async () => {
    global.chrome = createChromeMock();
    const patches = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === "PATCH") {
        patches.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${url}`);
    });
    const checkpoint = (watchedSeconds, minutesAgo) => ({
      watchcp__uuid1: {
        sessionId: "s1",
        eventId: "uuid1",
        watchedSeconds,
        playbackRate: 1,
        wasBackgrounded: 0,
        at: Date.now() - minutesAgo * 60 * 1000,
      },
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      video__s1__uuid1: { videoId: "v1", eventId: "uuid1", sent: true },
      ...checkpoint(30, 5), // 탭이 얼어 오래된 체크포인트
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentWatchStats();

    // 탭이 깨어나 같은 영상의 더 큰 값을 쓰고, 다시 멈춘 뒤 닫혔다
    await global.chrome.storage.local.set(checkpoint(90, 3));
    await mod.retryUnsentWatchStats();

    expect(patches.map((p) => p.watchedSeconds)).toEqual([30, 90]);
    const all = await global.chrome.storage.local.get(null);
    expect(all.video__s1__uuid1).toMatchObject({
      watchedSeconds: 90,
      watchStatsSource: "checkpoint",
    });
  });

  it("세션 종료 후(sessions[].videos)에 남은 미반영 시청시간도 재전송한다", async () => {
    global.chrome = createChromeMock();
    const calls = { patches: [] };
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === "PATCH") {
        calls.patches.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${url}`);
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          videos: [
            {
              videoId: "v1",
              eventId: "e1",
              watchedSeconds: 10,
              watchStatsSent: true, // 이미 반영 — 건드리면 안 됨
            },
            {
              videoId: "v2",
              eventId: "e2",
              watchedSeconds: 55,
              watchStatsSent: false,
            },
          ],
        },
      ],
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentWatchStats();

    expect(calls.patches).toHaveLength(1);
    expect(calls.patches[0]).toMatchObject({ watchedSeconds: 55 });

    const { sessions } = await global.chrome.storage.local.get("sessions");
    const videos = sessions[0].videos;
    expect(videos.find((v) => v.videoId === "v1").watchStatsSent).toBe(true);
    expect(videos.find((v) => v.videoId === "v2").watchStatsSent).toBe(true);
  });

  it("재전송도 실패하면 watchStatsSent:false로 남겨 다음 알람 틱에서 다시 시도할 수 있게 한다", async () => {
    global.chrome = createChromeMock();
    global.fetch = vi.fn().mockRejectedValue(new TypeError("network down"));

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      video__s1__uuid1: {
        videoId: "v1",
        eventId: "uuid1",
        watchedSeconds: 42,
        watchStatsSent: false,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentWatchStats();

    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__uuid1"].watchStatsSent).toBe(false);
  });

  it("anonymousId가 없으면(온보딩 전) 아무것도 시도하지 않는다", async () => {
    global.chrome = createChromeMock();
    const calls = [];
    global.fetch = vi.fn(async (url) => {
      calls.push(String(url));
      return { ok: true, json: async () => ({ success: true }) };
    });

    await global.chrome.storage.local.set({
      video__s1__uuid1: {
        videoId: "v1",
        eventId: "uuid1",
        watchedSeconds: 42,
        watchStatsSent: false,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentWatchStats();

    expect(calls).toHaveLength(0);
  });
});

describe("retryUnsentWatchStats — 실제 재생 시간(playedSeconds)도 함께 다시 보낸다", () => {
  function captureWatchStatsPatches() {
    const patches = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === "PATCH") {
        patches.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ success: true }) };
      }
      throw new Error(`예상치 못한 fetch 호출: ${url}`);
    });
    return patches;
  }

  it("확정값을 다시 보낼 때 PATCH 본문에 싣는다", async () => {
    global.chrome = createChromeMock();
    const patches = captureWatchStatsPatches();
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      video__s1__uuid1: {
        videoId: "v1",
        eventId: "uuid1",
        watchedSeconds: 42,
        playbackRate: 1,
        wasBackgrounded: 0,
        playedSeconds: 35,
        watchStatsSent: false,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentWatchStats();

    expect(patches).toEqual([
      expect.objectContaining({ watchedSeconds: 42, playedSeconds: 35 }),
    ]);
  });

  it("탭을 닫아 체크포인트를 대신 보낼 때 PATCH 본문에 싣고 영상 기록에 남긴다", async () => {
    global.chrome = createChromeMock();
    const patches = captureWatchStatsPatches();
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      video__s1__uuid1: { videoId: "v1", eventId: "uuid1", sent: true },
      watchcp__uuid1: {
        sessionId: "s1",
        eventId: "uuid1",
        watchedSeconds: 37,
        playbackRate: 1,
        wasBackgrounded: 0,
        playedSeconds: 30,
        at: Date.now() - 3 * 60 * 1000,
      },
    });

    vi.resetModules();
    const mod = await import("../background.js");
    await mod.retryUnsentWatchStats();

    expect(patches).toEqual([
      expect.objectContaining({ watchedSeconds: 37, playedSeconds: 30 }),
    ]);
    const all = await global.chrome.storage.local.get(null);
    expect(all.video__s1__uuid1).toMatchObject({
      watchedSeconds: 37,
      playedSeconds: 30,
      watchStatsSent: true,
    });
  });
});

// 세션 POST 페이로드에 시청시간 원시 데이터(watchedSecondsList)가 실려 가는지
// 서버가 이 값으로 클릭성 이탈을 걸러내고 시간 가중 entropy를 계산한다.
describe("analyzeSession — watchedSecondsList를 세션 페이로드에 함께 보낸다", () => {
  it("videos 배열의 watchedSeconds를 videoIds와 같은 순서의 병렬 배열로 변환해 보낸다", async () => {
    global.chrome = createChromeMock();
    const { fetchMock, calls } = createFetchMock({ todayReview: null });
    global.fetch = fetchMock;

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [
            { videoId: "v1", title: "노래 모음", watchedSeconds: 42 },
            { videoId: "v2", title: "게임", watchedSeconds: null },
          ],
        },
      ],
    });

    const analyzeSession = await loadAnalyzeSession();
    await analyzeSession({
      sessionId: "s1",
      videos: [
        { videoId: "v1", title: "노래 모음", watchedSeconds: 42 },
        { videoId: "v2", title: "게임", watchedSeconds: null },
      ],
    });

    expect(calls.sessions[0]).toMatchObject({
      videoIds: ["v1", "v2"],
      watchedSecondsList: [42, null],
    });
  });

  it("watchedSeconds 필드 자체가 없는 영상은(구기능·계측 실패) null로 보낸다", async () => {
    global.chrome = createChromeMock();
    const { fetchMock, calls } = createFetchMock({ todayReview: null });
    global.fetch = fetchMock;

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos: [{ videoId: "v1", title: "노래 모음" }],
        },
      ],
    });

    const analyzeSession = await loadAnalyzeSession();
    await analyzeSession({
      sessionId: "s1",
      videos: [{ videoId: "v1", title: "노래 모음" }],
    });

    expect(calls.sessions[0].watchedSecondsList).toEqual([null]);
  });

  it("멈췄다 이어 본 기록은 같은 세션 안 앞 기록의 위치를 보내고, videoCount는 그 기록을 하나로 센다", async () => {
    global.chrome = createChromeMock();
    const { fetchMock, calls } = createFetchMock({ todayReview: null });
    global.fetch = fetchMock;
    const videos = [
      { videoId: "v1", eventId: "e1", watchedSeconds: 20 },
      { videoId: "v2", eventId: "e2", watchedSeconds: 40 },
      // 같은 세션 안에서 e1을 이어 봄
      {
        videoId: "v1",
        eventId: "e3",
        resumedFromEventId: "e1",
        watchedSeconds: 20,
      },
      // 앞 기록이 다른 세션에 있음
      {
        videoId: "v3",
        eventId: "e4",
        resumedFromEventId: "e0",
        watchedSeconds: 60,
      },
    ];
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          videos,
        },
      ],
    });

    const analyzeSession = await loadAnalyzeSession();
    await analyzeSession({ sessionId: "s1", videos });

    expect(calls.sessions[0]).toMatchObject({
      videoIds: ["v1", "v2", "v1", "v3"],
      resumedFromIndexes: [null, null, 0, null],
      videoCount: 3,
    });
  });
});

describe("sendToServer — 재시도 큐가 판단할 수 있도록 전송 결과를 분류한다", () => {
  async function loadSendToServer() {
    global.chrome = createChromeMock();
    vi.resetModules();
    const mod = await import("../background.js");
    return mod.sendToServer;
  }

  function respond(status, body) {
    return vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }));
  }

  // 실제 fetch처럼 signal이 abort되면 AbortError로 reject하고, 그 전엔 응답하지 않는다
  function hangUntilAborted() {
    return vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
  }

  it("2xx는 success로 분류하고 본문의 data를 돌려준다", async () => {
    const sendToServer = await loadSendToServer();
    global.fetch = respond(200, { success: true, data: { id: 1 } });

    await expect(sendToServer("/api/x", "POST", {})).resolves.toEqual({
      ok: true,
      kind: "success",
      status: 200,
      code: null,
      data: { id: 1 },
    });
  });

  it("400은 항목 레벨(item)로 분류하고 서버가 보낸 code를 담는다", async () => {
    const sendToServer = await loadSendToServer();
    global.fetch = respond(400, {
      success: false,
      code: "INVALID_FIELD_VALUE",
    });

    await expect(sendToServer("/api/x", "POST", {})).resolves.toMatchObject({
      ok: false,
      kind: "item",
      status: 400,
      code: "INVALID_FIELD_VALUE",
    });
  });

  it("413은 본문이 JSON이 아니어도(nginx 오류 페이지) 항목 레벨(item)로 분류한다", async () => {
    const sendToServer = await loadSendToServer();
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 413,
      json: async () => {
        throw new SyntaxError("Unexpected token <");
      },
    }));

    await expect(sendToServer("/api/x", "POST", {})).resolves.toMatchObject({
      ok: false,
      kind: "item",
      status: 413,
      code: null,
    });
  });

  it("404·403·429·5xx는 큐 레벨(queue)로 분류한다", async () => {
    const sendToServer = await loadSendToServer();
    for (const [status, code] of [
      [404, "NOT_FOUND"],
      [403, "INVALID_PARTICIPANT_TOKEN"],
      [429, "TOO_MANY_REQUESTS"],
      [500, "INTERNAL_SERVER_ERROR"],
    ]) {
      global.fetch = respond(status, { success: false, code });
      await expect(sendToServer("/api/x", "POST", {})).resolves.toMatchObject({
        ok: false,
        kind: "queue",
        status,
        code,
      });
    }
  });

  it("본문이 JSON이 아니어도 status만으로 분류한다", async () => {
    const sendToServer = await loadSendToServer();
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError("Unexpected token <");
      },
    }));

    await expect(sendToServer("/api/x", "POST", {})).resolves.toMatchObject({
      ok: false,
      kind: "queue",
      status: 502,
      code: null,
    });
  });

  it("네트워크 오류는 큐 레벨, code는 network로 분류한다", async () => {
    const sendToServer = await loadSendToServer();
    global.fetch = vi.fn().mockRejectedValue(new TypeError("network down"));

    await expect(sendToServer("/api/x", "POST", {})).resolves.toMatchObject({
      ok: false,
      kind: "queue",
      status: null,
      code: "network",
    });
  });

  it("기본 5초가 지나면 요청을 abort하고 code를 timeout으로 분류한다", async () => {
    const sendToServer = await loadSendToServer();
    global.fetch = hangUntilAborted();

    const pending = sendToServer("/api/x", "POST", {});
    await vi.advanceTimersByTimeAsync(5000);

    await expect(pending).resolves.toMatchObject({
      ok: false,
      kind: "queue",
      status: null,
      code: "timeout",
    });
  });

  it("세션 전송은 서버의 YouTube·Gemini 호출을 기다리도록 5초에 끊지 않고 60초에 끊는다", async () => {
    global.chrome = createChromeMock();
    global.fetch = hangUntilAborted();
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      sessions: [
        {
          sessionId: "s1",
          videos: [{ videoId: "v1" }],
          syncedToServer: false,
        },
      ],
    });

    vi.resetModules();
    const mod = await import("../background.js");
    let settled = false;
    const pending = mod.retryUnsyncedSessions().then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(55000);
    await pending;
    expect(settled).toBe(true);

    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions[0].syncedToServer).toBe(false);
  });
});

describe("sendToServer — 확장 버전 헤더", () => {
  it("요청마다 manifest의 확장 버전을 X-Extension-Version 헤더로 보낸다", async () => {
    global.chrome = createChromeMock();
    vi.resetModules();
    const { sendToServer } = await import("../background.js");
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    }));

    await sendToServer("/api/x", "POST", {});

    expect(global.fetch.mock.calls[0][1].headers).toEqual({
      "Content-Type": "application/json",
      "X-Extension-Version": "2.4.1",
    });
  });

  it("버전을 읽지 못해도 헤더 없이 요청은 보낸다", async () => {
    global.chrome = createChromeMock();
    global.chrome.runtime.getManifest = () => {
      throw new Error("Extension context invalidated.");
    };
    vi.resetModules();
    const { sendToServer } = await import("../background.js");
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    }));

    await expect(sendToServer("/api/x", "POST", {})).resolves.toMatchObject({
      ok: true,
    });
    expect(global.fetch.mock.calls[0][1].headers).toEqual({
      "Content-Type": "application/json",
    });
  });
});

describe("알람 핸들러 — 시청시간 PATCH는 영상 POST 재시도가 끝난 뒤 보낸다", () => {
  it("같은 틱에서 POST가 확정된 영상의 시청시간을 곧바로 PATCH하고, POST보다 먼저 보내지 않는다", async () => {
    global.chrome = createChromeMock();
    const order = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      order.push(`${options.method} ${new URL(String(url)).pathname}`);
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    });

    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      // 이 테스트의 관심사는 POST→PATCH 순서뿐이므로 등록 게이트는 열어 둔다
      // (게이트가 닫힌 채 알람이 도는 흐름은 "등록 게이트" describe에서 검증한다).
      participantSynced: true,
      participantToken: "tok",
      video__s1__e1: {
        videoId: "v1",
        watchedAt: "2026-01-10T11:00:00Z",
        eventId: "e1",
        sent: false,
        watchedSeconds: 42,
        watchStatsSent: false,
      },
    });

    vi.resetModules();
    await import("../background.js");
    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
    await vi.advanceTimersByTimeAsync(0);

    expect(order).toEqual([
      "POST /api/video-events",
      "PATCH /api/video-events/e1",
    ]);
  });
});

// 세션을 닫는 사이 탭이 새 세션을 시작하면 현재 세션 표시가 지워질 수 있다.
// 표시가 없어도 남은 기록은 10분 뒤 닫아 보내야 한다
describe("알람 핸들러 — 현재 세션 표시가 없어도 남은 기록을 닫는다", () => {
  async function runAlarm(storage) {
    global.chrome = createChromeMock();
    const sessionPosts = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      if (new URL(String(url)).pathname === "/api/sessions") {
        sessionPosts.push(JSON.parse(options.body));
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
        }),
      };
    });
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      participantSynced: true,
      participantToken: "tok",
      ...storage,
    });
    vi.resetModules();
    await import("../background.js");
    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
    await vi.advanceTimersByTimeAsync(0);
    return sessionPosts;
  }
  const minutesAgo = (m) =>
    new Date(FIXED_NOW.getTime() - m * 60000).toISOString();

  it("마지막 시청 후 10분이 지났으면 현재 세션 표시가 없어도 남은 기록을 세션으로 닫아 보낸다", async () => {
    const watchedAt = minutesAgo(11);
    const sessionPosts = await runAlarm({
      lastWatchedAt: watchedAt,
      video__orphan__e1: {
        videoId: "v1",
        watchedAt,
        eventId: "e1",
        sent: true,
      },
    });

    expect(sessionPosts.map((b) => b.sessionId)).toEqual(["orphan"]);
    const all = await global.chrome.storage.local.get(null);
    expect(all.video__orphan__e1).toBeUndefined();
    expect(all.sessions.map((s) => s.sessionId)).toEqual(["orphan"]);
  });

  it("마지막 시청 후 10분이 지나지 않았으면 남은 기록을 닫지 않는다", async () => {
    const watchedAt = minutesAgo(3);
    const sessionPosts = await runAlarm({
      lastWatchedAt: watchedAt,
      video__orphan__e1: {
        videoId: "v1",
        watchedAt,
        eventId: "e1",
        sent: true,
      },
    });

    expect(sessionPosts).toEqual([]);
    const all = await global.chrome.storage.local.get(null);
    expect(all.video__orphan__e1).toBeDefined();
  });

  it("10분이 지났다고 읽은 직후 탭이 새 세션을 시작하면 그 세션은 닫지 않는다", async () => {
    global.chrome = createChromeMock();
    const sessionPosts = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      if (new URL(String(url)).pathname === "/api/sessions") {
        sessionPosts.push(JSON.parse(options.body));
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    });
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      participantSynced: true,
      participantToken: "tok",
      lastWatchedAt: minutesAgo(11),
    });
    // 알람이 마지막 시청 시각을 읽은 직후, 탭이 새 기록·현재 세션·마지막 시청 시각을 한 번에 쓴다
    const local = global.chrome.storage.local;
    const get = local.get;
    let armed = false;
    local.get = async (keys) => {
      const result = await get(keys);
      if (armed && keys === "lastWatchedAt") {
        armed = false;
        const now = FIXED_NOW.toISOString();
        await local.set({
          lastWatchedAt: now,
          currentSession: { sessionId: "fresh", startTime: now, videoCount: 1 },
          lastRecordedVideo: {
            videoId: "v9",
            sessionId: "fresh",
            eventId: "e9",
          },
          video__fresh__e9: {
            videoId: "v9",
            watchedAt: now,
            eventId: "e9",
            sent: true,
          },
        });
      }
      return result;
    };

    vi.resetModules();
    await import("../background.js");
    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    armed = true;
    onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
    await vi.advanceTimersByTimeAsync(0);

    expect(armed).toBe(false);
    expect(sessionPosts).toEqual([]);
    const all = await get(null);
    expect(all.video__fresh__e9).toBeDefined();
    expect(all.currentSession).toMatchObject({ sessionId: "fresh" });
  });
});

// 브라우저를 다시 켠 직후 옛 세션과 새 세션이 함께 닫히면, 둘 다 서버로 보내야 한다.
// 현재 세션만 보내면 옛 세션은 syncedToServer가 비어 재시도 큐에서도 빠진다.
describe("알람 핸들러 — 한 번에 닫힌 세션은 모두 서버로 보낸다", () => {
  it("옛 세션과 현재 세션이 함께 닫히면 먼저 끝난 옛 세션부터 둘 다 보내고, 각자 종료 시각을 쓴다", async () => {
    global.chrome = createChromeMock();
    const sessionPosts = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      if (new URL(String(url)).pathname === "/api/sessions") {
        sessionPosts.push(JSON.parse(options.body));
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
        }),
      };
    });

    const minutesAgo = (m) =>
      new Date(FIXED_NOW.getTime() - m * 60000).toISOString();
    const oldWatchedAt = "2026-01-08T10:00:00.000Z";
    const newWatchedAt = minutesAgo(11);
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      participantSynced: true,
      participantToken: "tok",
      currentSession: { sessionId: "new", startTime: newWatchedAt },
      lastWatchedAt: newWatchedAt,
      video__old__e1: {
        videoId: "v1",
        watchedAt: oldWatchedAt,
        eventId: "e1",
        sent: true,
      },
      video__new__e2: {
        videoId: "v2",
        watchedAt: newWatchedAt,
        eventId: "e2",
        sent: true,
      },
    });

    vi.resetModules();
    await import("../background.js");
    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(2));

    expect(sessionPosts.map((b) => b.sessionId)).toEqual(["old", "new"]);
    expect(sessionPosts[0].endTime).toBe("2026-01-08T10:10:00.000Z");
    expect(sessionPosts[1].endTime).toBe(minutesAgo(1));

    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions.map((s) => s.syncedToServer)).toEqual([true, true]);
  });
});

// 영상에 머문 채 세션이 닫히면(멈춰 둠, 숨은 탭 3시간 초과) 그 영상의 시청 시간은 떠날 때만 보내 서버에 없다. 그대로면 오늘 리뷰에서 빠진다.
describe("알람 핸들러 — 세션을 닫을 때 체크포인트를 세션보다 먼저 보낸다", () => {
  const watchedAt = () =>
    new Date(FIXED_NOW.getTime() - 11 * 60000).toISOString();

  function checkpoint(eventId, watchedSeconds = 600) {
    return {
      [`watchcp__${eventId}`]: {
        sessionId: "s1",
        eventId,
        watchedSeconds,
        playbackRate: 1,
        wasBackgrounded: 0,
        at: FIXED_NOW.getTime() - 5000,
      },
    };
  }

  // patch가 Error면 PATCH 요청에서 던지고, 함수면 그 결과를 기다려 돌려주고, 아니면 그 응답을 돌려준다
  function mockServer({ patch = { ok: true, status: 200 } } = {}) {
    const order = [];
    const sessionPosts = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      const { pathname } = new URL(String(url));
      order.push(`${options.method} ${pathname}`);
      if (pathname === "/api/sessions") {
        sessionPosts.push(JSON.parse(options.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
          }),
        };
      }
      if (options.method === "PATCH") {
        if (patch instanceof Error) throw patch;
        const response = typeof patch === "function" ? await patch() : patch;
        return { ...response, json: async () => ({}) };
      }
      // 영상 POST 재시도는 실패시켜 sent:false인 영상이 그대로 남게 한다
      return { ok: false, status: 500, json: async () => ({}) };
    });
    return { order, sessionPosts };
  }

  async function closeSession(videos) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      participantSynced: true,
      participantToken: "tok",
      currentSession: { sessionId: "s1", startTime: watchedAt() },
      lastWatchedAt: watchedAt(),
      ...videos,
    });
    vi.resetModules();
    const background = await import("../background.js");
    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
    return background;
  }

  const playing = (eventId) => ({
    [`video__s1__${eventId}`]: {
      videoId: `v-${eventId}`,
      watchedAt: watchedAt(),
      eventId,
      sent: true,
    },
  });

  it("최종값이 없는 영상의 체크포인트를 PATCH한 뒤 세션을 보내고, 그 값을 watchedSecondsList에 넣는다", async () => {
    const { order, sessionPosts } = mockServer();
    await closeSession({ ...playing("e1"), ...checkpoint("e1") });
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));

    expect(order.indexOf("PATCH /api/video-events/e1")).toBeGreaterThanOrEqual(
      0,
    );
    expect(order.indexOf("PATCH /api/video-events/e1")).toBeLessThan(
      order.indexOf("POST /api/sessions"),
    );
    expect(sessionPosts[0].watchedSecondsList).toEqual([600]);
    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions[0].videos[0]).toMatchObject({
      watchedSeconds: 600,
      watchStatsSent: true,
      watchStatsSource: "checkpoint",
    });
  });

  it.each([
    ["500 응답", { ok: false, status: 500 }],
    ["네트워크 오류", new TypeError("network down")],
  ])(
    "PATCH가 실패해도(%s) 세션은 그대로 보내고 시청 시간은 null로 둔다",
    async (_, patch) => {
      const { order, sessionPosts } = mockServer({ patch });
      await closeSession({ ...playing("e1"), ...checkpoint("e1") });
      await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));

      expect(order).toContain("PATCH /api/video-events/e1");
      expect(sessionPosts[0].watchedSecondsList).toEqual([null]);
      const { sessions } = await global.chrome.storage.local.get("sessions");
      expect(sessions[0].videos[0].watchStatsSent).toBeUndefined();
    },
  );

  it("체크포인트를 하나도 못 보내도, 세션을 닫은 뒤 들어온 최종값을 저장소에서 다시 읽어 세션에 싣는다", async () => {
    const { sessionPosts } = mockServer({
      // PATCH가 나가는 사이 탭이 영상을 떠나며 최종값을 남기고, PATCH는 실패한다.
      // background가 이미 불러온 storage.js라 같은 저장 큐를 쓴다
      patch: async () => {
        const { patchVideoRecord } = await import("../storage.js");
        await patchVideoRecord(
          { sessionId: "s1", eventId: "e1" },
          { watchedSeconds: 640, playbackRate: 1, wasBackgrounded: 0 },
        );
        return { ok: false, status: 500 };
      },
    });
    await closeSession({ ...playing("e1"), ...checkpoint("e1") });
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));

    expect(sessionPosts[0].watchedSecondsList).toEqual([640]);
  });

  it("최종값이 있는 영상과 영상 POST가 확정되지 않은 영상에는 체크포인트를 보내지 않는다", async () => {
    const { order, sessionPosts } = mockServer();
    await closeSession({
      video__s1__final: {
        videoId: "v-final",
        watchedAt: watchedAt(),
        eventId: "final",
        sent: true,
        watchedSeconds: 30,
        watchStatsSent: true,
        watchStatsSource: "final",
      },
      video__s1__unposted: {
        videoId: "v-unposted",
        watchedAt: watchedAt(),
        eventId: "unposted",
        sent: false,
      },
      ...checkpoint("final"),
      ...checkpoint("unposted"),
    });
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));

    expect(order.filter((c) => c.startsWith("PATCH"))).toEqual([]);
    expect([...sessionPosts[0].watchedSecondsList].sort()).toEqual([30, null]);
  });

  it("세션을 닫으며 보내는 체크포인트 PATCH에 실제 재생 시간도 싣고, 닫힌 세션의 영상 기록에 남긴다", async () => {
    const { sessionPosts } = mockServer();
    const serve = global.fetch;
    const patches = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === "PATCH") patches.push(JSON.parse(options.body));
      return serve(url, options);
    });
    await closeSession({
      ...playing("e1"),
      watchcp__e1: { ...checkpoint("e1").watchcp__e1, playedSeconds: 500 },
    });
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));

    expect(patches).toEqual([
      expect.objectContaining({ watchedSeconds: 600, playedSeconds: 500 }),
    ]);
    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions[0].videos[0]).toMatchObject({
      watchedSeconds: 600,
      playedSeconds: 500,
      watchStatsSource: "checkpoint",
    });
  });

  it("체크포인트를 보낸 뒤 그 표시를 저장하지 못해도 서버에 반영한 값을 담아 세션을 보내고 전송 완료를 기록한다", async () => {
    const { order, sessionPosts } = mockServer();
    await closeSession({ ...playing("e1"), ...checkpoint("e1") });
    // 체크포인트 값을 세션 영상에 쓰는 저장만 한 번 실패시킨다
    const { set } = global.chrome.storage.local;
    global.chrome.storage.local.set = (obj) => {
      const marking = obj.sessions?.some((s) =>
        s.videos?.some((v) => v.watchStatsSource === "checkpoint"),
      );
      if (!marking) return set(obj);
      global.chrome.storage.local.set = set;
      return Promise.reject(new Error("QUOTA_BYTES quota exceeded"));
    };
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));

    expect(order).toContain("PATCH /api/video-events/e1");
    expect(sessionPosts[0].watchedSecondsList).toEqual([600]);
    await vi.waitFor(async () => {
      const { sessions } = await global.chrome.storage.local.get("sessions");
      expect(sessions[0].syncedToServer).toBe(true);
      // 표시가 없어 재시도 큐가 같은 값을 다시 보낸다
      expect(sessions[0].videos[0].watchStatsSent).toBeUndefined();
    });
  });

  // 닫힌 세션이 전송 대기로 보이는 순간 재시도 큐가 먼저 보내면, 체크포인트가 반영되기 전 기준으로 리뷰가 만들어진다
  const unsyncedOld = {
    sessionId: "old",
    startTime: "2026-01-09T10:00:00.000Z",
    endTime: "2026-01-09T10:10:00.000Z",
    videos: [
      {
        videoId: "v-old",
        watchedAt: "2026-01-09T10:00:00.000Z",
        eventId: "e-old",
        sent: true,
      },
    ],
    syncedToServer: false,
  };

  async function markClosedSessionsUnsynced() {
    const { sessions } = await global.chrome.storage.local.get("sessions");
    await global.chrome.storage.local.set({
      sessions: [
        ...sessions.map((s) => ({ ...s, syncedToServer: false })),
        unsyncedOld,
      ],
    });
  }

  it("세션을 닫아 보내는 동안에는 재시도 큐가 세션을 보내지 않고, 끝난 뒤 남은 세션을 보낸다", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      let releasePatch;
      const patchGate = new Promise((resolve) => {
        releasePatch = resolve;
      });
      const { order, sessionPosts } = mockServer({
        patch: () => patchGate.then(() => ({ ok: true, status: 200 })),
      });
      const background = await closeSession({
        ...playing("e1"),
        ...checkpoint("e1"),
      });
      await vi.waitFor(() =>
        expect(order).toContain("PATCH /api/video-events/e1"),
      );

      await markClosedSessionsUnsynced();
      await background.retryUnsyncedSessions();

      expect(sessionPosts).toEqual([]);
      expect(log).toHaveBeenCalledWith(
        "[background] queue=sessions result=deferred_session_close",
      );

      releasePatch();
      await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));
      expect(sessionPosts[0]).toMatchObject({
        sessionId: "s1",
        watchedSecondsList: [600],
      });

      await background.retryUnsyncedSessions();
      expect(sessionPosts.map((b) => b.sessionId)).toEqual(["s1", "old"]);
    } finally {
      log.mockRestore();
    }
  });

  it("세션 종료가 예외로 끝나도 재시도 큐는 다시 세션을 보낸다", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { sessionPosts } = mockServer();
      global.chrome = createChromeMock();
      // 세션을 옮기는 저장만 실패시킨다
      const { set } = global.chrome.storage.local;
      global.chrome.storage.local.set = (obj) =>
        "currentSession" in obj && obj.currentSession === null
          ? Promise.reject(new Error("QUOTA_BYTES quota exceeded"))
          : set(obj);
      await global.chrome.storage.local.set({
        anonymousId: "a1",
        group: "EXP",
        installDate: ACTIVE_INSTALL_DATE,
        participantSynced: true,
        participantToken: "tok",
        currentSession: { sessionId: "s1", startTime: watchedAt() },
        lastWatchedAt: watchedAt(),
        ...playing("e1"),
      });
      vi.resetModules();
      const background = await import("../background.js");
      const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
      onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
      await vi.waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          expect.stringContaining("task=session_timeout result=crashed"),
        ),
      );

      await global.chrome.storage.local.set({ sessions: [unsyncedOld] });
      await background.retryUnsyncedSessions();

      expect(sessionPosts.map((b) => b.sessionId)).toEqual(["old"]);
    } finally {
      error.mockRestore();
    }
  });

  // 재시도 큐는 미전송 목록을 읽은 뒤 하나씩 보낸다. 그 사이 종료가 시작되면 남은 세션은 종료가 끝난 뒤 보낸다
  it("재시도 큐가 세션을 보내는 도중 세션 종료가 시작되면 남은 세션은 보내지 않고, 종료가 끝난 뒤 보낸다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const gate = () => {
        let release;
        const promise = new Promise((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      const firstPost = gate();
      const patch = gate();
      const order = [];
      const sessionPosts = [];
      global.fetch = vi.fn(async (url, options = {}) => {
        const { pathname } = new URL(String(url));
        order.push(`${options.method} ${pathname}`);
        if (pathname === "/api/sessions") {
          const body = JSON.parse(options.body);
          sessionPosts.push(body.sessionId);
          if (body.sessionId === "u1") await firstPost.promise;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
            }),
          };
        }
        if (options.method === "PATCH") {
          await patch.promise;
          return { ok: true, status: 200, json: async () => ({}) };
        }
        return { ok: false, status: 500, json: async () => ({}) };
      });
      const unsynced = (sessionId) => ({
        ...unsyncedOld,
        sessionId,
        videos: [{ ...unsyncedOld.videos[0], eventId: `e-${sessionId}` }],
      });
      global.chrome = createChromeMock();
      await global.chrome.storage.local.set({
        anonymousId: "a1",
        group: "EXP",
        installDate: ACTIVE_INSTALL_DATE,
        participantSynced: true,
        participantToken: "tok",
        currentSession: { sessionId: "s1", startTime: watchedAt() },
        lastWatchedAt: watchedAt(),
        ...playing("e1"),
        ...checkpoint("e1"),
        sessions: [unsynced("u1"), unsynced("u2")],
      });
      vi.resetModules();
      const background = await import("../background.js");

      const retrying = background.retryUnsyncedSessions();
      await vi.waitFor(() => expect(sessionPosts).toEqual(["u1"]));
      // u1을 보내는 동안 세션 종료가 시작돼 체크포인트 PATCH에서 기다린다
      const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
      onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
      await vi.waitFor(() =>
        expect(order).toContain("PATCH /api/video-events/e1"),
      );

      firstPost.release();
      await retrying;

      expect(sessionPosts).toEqual(["u1"]);
      const stored = async () =>
        (await global.chrome.storage.local.get("sessions")).sessions;
      expect(
        (await stored()).find((s) => s.sessionId === "u2").syncedToServer,
      ).toBe(false);
      // 일부러 미룬 것이라 전송 정체로 세지 않는다
      expect(
        (await global.chrome.storage.local.get("syncStalls")).syncStalls,
      ).toBeUndefined();

      patch.release();
      await vi.waitFor(() => expect(sessionPosts).toEqual(["u1", "s1"]));
      await vi.waitFor(async () =>
        expect(
          (await stored()).find((s) => s.sessionId === "s1").syncedToServer,
        ).toBe(true),
      );
      await background.retryUnsyncedSessions();
      expect(sessionPosts).toEqual(["u1", "s1", "u2"]);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("체크포인트를 고르다 저장값을 읽지 못해도 세션은 보낸다", async () => {
    const { order, sessionPosts } = mockServer();
    // 영상 목록이 배열이 아닌 망가진 옛 세션 — 체크포인트 조회가 예외를 던진다
    await closeSession({
      sessions: [{ sessionId: "broken", videos: 5 }],
      ...playing("e1"),
      ...checkpoint("e1"),
    });
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));

    expect(order).not.toContain("PATCH /api/video-events/e1");
    expect(sessionPosts[0].sessionId).toBe("s1");
    expect(sessionPosts[0].watchedSecondsList).toEqual([null]);
  });
});

// 재생 중인 탭은 체크포인트마다 같은 쓰기에 마지막 시청 시각을 남긴다(content.js). 알람은 그 시각 10분 뒤에 세션을 닫는다
describe("알람 핸들러 — 재생 중인 영상은 끝까지 본 뒤 10분에 닫는다", () => {
  const T0 = FIXED_NOW.getTime();
  const at = (minutes) => T0 + minutes * 60000;
  const iso = (ms) => new Date(ms).toISOString();

  async function start() {
    global.chrome = createChromeMock();
    const order = [];
    const sessionPosts = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      const { pathname } = new URL(String(url));
      order.push(`${options.method} ${pathname}`);
      if (pathname === "/api/sessions") {
        sessionPosts.push(JSON.parse(options.body));
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
        }),
      };
    });
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      participantSynced: true,
      participantToken: "tok",
      currentSession: { sessionId: "s1", startTime: iso(T0), videoCount: 1 },
      lastWatchedAt: iso(T0),
      video__s1__e1: {
        videoId: "v1",
        watchedAt: iso(T0),
        eventId: "e1",
        sent: true,
      },
    });
    vi.resetModules();
    await import("../background.js");
    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    return {
      order,
      sessionPosts,
      // content.js의 재생 중 체크포인트 쓰기를 흉내 낸다
      playedUntil: (ms) =>
        global.chrome.storage.local.set({
          watchcp__e1: {
            sessionId: "s1",
            eventId: "e1",
            watchedSeconds: (ms - T0) / 1000,
            playbackRate: 1,
            wasBackgrounded: 0,
            at: ms,
          },
          lastWatchedAt: iso(ms),
        }),
      async alarmAt(ms) {
        vi.setSystemTime(ms);
        onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
        await vi.advanceTimersByTimeAsync(0);
      },
    };
  }

  it("15분 영상을 끝까지 보면 영상 시작 10분 뒤가 아니라 재생이 끝나고 10분 뒤에 닫고, 끝까지 본 시청 시간으로 세션을 보낸다", async () => {
    const { order, sessionPosts, playedUntil, alarmAt } = await start();

    await playedUntil(at(11));
    await alarmAt(at(11));
    expect(sessionPosts).toEqual([]);
    expect(
      (await global.chrome.storage.local.get("currentSession")).currentSession,
    ).toMatchObject({ sessionId: "s1" });

    await playedUntil(at(15)); // 영상이 끝났다
    await alarmAt(at(25) - 1);
    expect(sessionPosts).toEqual([]);

    await alarmAt(at(25));
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));
    expect(sessionPosts[0].endTime).toBe(iso(at(25)));
    expect(sessionPosts[0].watchedSecondsList).toEqual([900]);
    expect(order.indexOf("PATCH /api/video-events/e1")).toBeGreaterThanOrEqual(
      0,
    );
    expect(order.indexOf("PATCH /api/video-events/e1")).toBeLessThan(
      order.indexOf("POST /api/sessions"),
    );
  });

  it("마지막 시청 뒤 10분에서 1ms라도 모자라면 닫지 않고, 정확히 10분이면 닫는다", async () => {
    const { sessionPosts, alarmAt } = await start();

    await alarmAt(at(10) - 1);
    expect(sessionPosts).toEqual([]);

    await alarmAt(at(10));
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));
    expect(sessionPosts[0].endTime).toBe(iso(at(10)));
  });

  it("content가 세션 종료 검사를 맡기면 알람을 기다리지 않고 같은 기준(마지막 시청 뒤 10분)으로 닫는다", async () => {
    const { sessionPosts, playedUntil } = await start();
    const onMessage =
      global.chrome.runtime.onMessage.addListener.mock.calls[0][0];
    const askAt = async (ms) => {
      vi.setSystemTime(ms);
      onMessage({ type: "check-session-timeout" }, { tab: { id: 7 } }, vi.fn());
      await vi.advanceTimersByTimeAsync(0);
    };

    await playedUntil(at(2));
    await askAt(at(12) - 1);
    expect(sessionPosts).toEqual([]);

    await askAt(at(12));
    await vi.waitFor(() => expect(sessionPosts).toHaveLength(1));
    expect(sessionPosts[0].endTime).toBe(iso(at(12)));
  });
});

describe("재시도 큐 fail-fast — 큐 전체에 공통된 실패면 한 틱에 1건만 보낸다", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    installDate: ACTIVE_INSTALL_DATE,
  };

  function unsentVideos(count) {
    return Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `video__s1__e${i}`,
        {
          videoId: `v${i}`,
          watchedAt: "2026-01-10T11:00:00Z",
          eventId: `e${i}`,
          sent: false,
        },
      ]),
    );
  }

  async function loadBackground(storage) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  function sentFlags(all) {
    return Object.entries(all)
      .filter(([key]) => key.startsWith("video__"))
      .map(([, v]) => v.sent);
  }

  it.each([
    ["404 참여자 미등록", { ok: false, status: 404, code: "NOT_FOUND" }],
    [
      "500 서버 장애",
      { ok: false, status: 500, code: "INTERNAL_SERVER_ERROR" },
    ],
    [
      "403 토큰 불일치",
      { ok: false, status: 403, code: "INVALID_PARTICIPANT_TOKEN" },
    ],
  ])(
    "%s면 백로그 5건 중 1건만 보내고 전부 큐에 남긴다",
    async (_label, res) => {
      const mod = await loadBackground({ ...BASE, ...unsentVideos(5) });
      global.fetch = vi.fn(async () => ({
        ok: res.ok,
        status: res.status,
        json: async () => ({ success: false, code: res.code }),
      }));

      await mod.retryUnsentVideoEvents();

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const all = await global.chrome.storage.local.get(null);
      expect(sentFlags(all)).toEqual([false, false, false, false, false]);
    },
  );

  it("네트워크 오류도 1건만 보내고 중단한다", async () => {
    const mod = await loadBackground({ ...BASE, ...unsentVideos(5) });
    global.fetch = vi.fn().mockRejectedValue(new TypeError("network down"));

    await mod.retryUnsentVideoEvents();

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("타임아웃도 1건만 보내고 중단한다", async () => {
    const mod = await loadBackground({ ...BASE, ...unsentVideos(5) });
    global.fetch = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );

    const pending = mod.retryUnsentVideoEvents();
    await vi.advanceTimersByTimeAsync(5000);
    await pending;

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("400은 그 항목만 영구 실패로 표시하고 같은 틱에서 뒤 항목을 계속 보낸다", async () => {
    const mod = await loadBackground({ ...BASE, ...unsentVideos(3) });
    global.fetch = vi.fn(async (_url, options) => {
      const { eventId } = JSON.parse(options.body);
      const bad = eventId === "e0";
      return {
        ok: !bad,
        status: bad ? 400 : 200,
        json: async () =>
          bad
            ? { success: false, code: "INVALID_FIELD_VALUE" }
            : { success: true },
      };
    });

    await mod.retryUnsentVideoEvents();

    expect(global.fetch).toHaveBeenCalledTimes(3);
    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__e0"].sent).toBe("invalid");
    expect(all["video__s1__e1"].sent).toBe(true);
    expect(all["video__s1__e2"].sent).toBe(true);
  });

  it("백로그가 50건을 넘으면 한 틱에 50건만 보내고 나머지는 다음 틱으로 넘긴다", async () => {
    const mod = await loadBackground({ ...BASE, ...unsentVideos(60) });
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    }));

    await mod.retryUnsentVideoEvents();
    expect(global.fetch).toHaveBeenCalledTimes(50);

    await mod.retryUnsentVideoEvents();
    expect(global.fetch).toHaveBeenCalledTimes(60);
    const all = await global.chrome.storage.local.get(null);
    expect(sentFlags(all).every((sent) => sent === true)).toBe(true);
  });

  it("이전 틱이 아직 진행 중이면 같은 큐의 다음 틱은 요청을 보내지 않는다", async () => {
    const mod = await loadBackground({ ...BASE, ...unsentVideos(2) });
    let release;
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ ok: true, status: 200, json: async () => ({}) });
        }),
    );

    const first = mod.retryUnsentVideoEvents();
    await vi.advanceTimersByTimeAsync(0);
    await mod.retryUnsentVideoEvents();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    release();
    await first;
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("시청시간 큐도 404면 1건만 보내고 중단한다", async () => {
    const mod = await loadBackground({
      ...BASE,
      ...Object.fromEntries(
        [0, 1, 2].map((i) => [
          `video__s1__e${i}`,
          {
            eventId: `e${i}`,
            sent: true,
            watchedSeconds: 10,
            watchStatsSent: false,
          },
        ]),
      ),
    });
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ success: false, code: "NOT_FOUND" }),
    }));

    await mod.retryUnsentWatchStats();

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("세션 큐는 404면 1건만 보내고 중단하고, 409는 성공으로 보고 다음 세션으로 넘어간다", async () => {
    const sessions = ["s1", "s2", "s3"].map((sessionId) => ({
      sessionId,
      videos: [{ videoId: "v1" }],
      syncedToServer: false,
    }));

    let mod = await loadBackground({ ...BASE, sessions });
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ success: false, code: "NOT_FOUND" }),
    }));
    await mod.retryUnsyncedSessions();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    mod = await loadBackground({ ...BASE, sessions });
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        success: false,
        data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
      }),
    }));
    await mod.retryUnsyncedSessions();
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  it("대기 항목이 있으면 틱당 로그를 1줄만 남기고, 없으면 남기지 않는다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const mod = await loadBackground({ ...BASE, ...unsentVideos(5) });
      global.fetch = vi.fn(async () => ({
        ok: false,
        status: 404,
        json: async () => ({ success: false, code: "NOT_FOUND" }),
      }));

      await mod.retryUnsentVideoEvents();
      const queueLines = () =>
        [...warn.mock.calls, ...log.mock.calls]
          .map(([line]) => line)
          .filter((line) => String(line).includes("queue="));
      expect(queueLines()).toEqual([
        "[background] queue=video_events result=abort status=404 code=NOT_FOUND pending=5 sentThisTick=0 invalidThisTick=0",
      ]);

      await mod.retryUnsentWatchStats();
      expect(queueLines()).toHaveLength(1);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

describe("400 영구 실패 — 서버가 영원히 거부할 항목은 표시하고 다시 보내지 않는다", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    installDate: ACTIVE_INSTALL_DATE,
  };

  function reject400() {
    return vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ success: false, code: "INVALID_FIELD_VALUE" }),
    }));
  }

  async function loadBackground(storage) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  it("영상 이벤트: live·종료된 세션 양쪽 모두 sent:invalid가 되고 다음 틱엔 보내지 않는다", async () => {
    const mod = await loadBackground({
      ...BASE,
      video__s1__e1: {
        videoId: "v1",
        watchedAt: "2026-01-10T11:00:00Z",
        eventId: "e1",
        sent: false,
      },
      sessions: [
        {
          sessionId: "s0",
          videos: [
            {
              videoId: "v0",
              watchedAt: "2026-01-10T10:00:00Z",
              eventId: "e0",
              sent: false,
            },
          ],
        },
      ],
    });
    global.fetch = reject400();

    await mod.retryUnsentVideoEvents();
    await mod.retryUnsentVideoEvents();

    expect(global.fetch).toHaveBeenCalledTimes(2);
    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__e1"].sent).toBe("invalid");
    expect(all.sessions[0].videos[0].sent).toBe("invalid");
  });

  it("시청시간: watchStatsSent:invalid가 되고 다음 틱엔 보내지 않는다", async () => {
    const mod = await loadBackground({
      ...BASE,
      video__s1__e1: {
        eventId: "e1",
        sent: true,
        watchedSeconds: -5,
        watchStatsSent: false,
      },
    });
    global.fetch = reject400();

    await mod.retryUnsentWatchStats();
    await mod.retryUnsentWatchStats();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__e1"].watchStatsSent).toBe("invalid");
  });

  it("시청시간: eventId가 없는 항목은 요청 없이 invalid로 표시한다", async () => {
    const mod = await loadBackground({
      ...BASE,
      video__s1__noid: {
        sent: true,
        watchedSeconds: 10,
        watchStatsSent: false,
      },
    });
    global.fetch = vi.fn();

    await mod.retryUnsentWatchStats();

    expect(global.fetch).not.toHaveBeenCalled();
    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__noid"].watchStatsSent).toBe("invalid");
  });

  it("세션: syncedToServer:invalid가 되고 다음 틱엔 보내지 않는다", async () => {
    const mod = await loadBackground({
      ...BASE,
      sessions: [
        { sessionId: "s1", videos: [{ videoId: "v1" }], syncedToServer: false },
      ],
    });
    global.fetch = reject400();

    await mod.retryUnsyncedSessions();
    await mod.retryUnsyncedSessions();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions[0].syncedToServer).toBe("invalid");
  });

  it("세션: 413을 받은 세션만 invalid가 되고 뒤 세션은 같은 틱에 전송된다", async () => {
    const mod = await loadBackground({
      ...BASE,
      sessions: [
        {
          sessionId: "big",
          videos: [{ videoId: "v1" }],
          syncedToServer: false,
        },
        { sessionId: "s2", videos: [{ videoId: "v2" }], syncedToServer: false },
      ],
    });
    global.fetch = vi.fn(async (_url, { body }) =>
      JSON.parse(body).sessionId === "big"
        ? { ok: false, status: 413, json: async () => null }
        : {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: { categoryDistribution: { 10: 1 }, entropy: 0 },
            }),
          },
    );

    await mod.retryUnsyncedSessions();

    expect(global.fetch).toHaveBeenCalledTimes(2);
    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions.map((s) => s.syncedToServer)).toEqual(["invalid", true]);
    expect(sessions[0].invalidReason).toEqual({ status: 413, code: null });
    expect(sessions[1].invalidReason).toBeUndefined();
  });

  it("세션: 영상 수 초과로 거부되면 code를 사유로 남겨 다른 400과 구분할 수 있다", async () => {
    const mod = await loadBackground({
      ...BASE,
      sessions: [
        { sessionId: "s1", videos: [{ videoId: "v1" }], syncedToServer: false },
      ],
    });
    // 운영 응답 형식: production에선 detail이 null이다
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        success: false,
        message: "videoIds 필드가 올바르지 않습니다.",
        code: "TOO_MANY_VIDEO_IDS",
        detail: null,
      }),
    }));

    await mod.retryUnsyncedSessions();

    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions[0]).toMatchObject({
      syncedToServer: "invalid",
      invalidReason: { status: 400, code: "TOO_MANY_VIDEO_IDS" },
    });
  });

  it("영상 POST가 invalid인 항목의 시청시간은 대상에서 뺀다", async () => {
    const mod = await loadBackground({
      ...BASE,
      video__s1__e1: {
        eventId: "e1",
        sent: "invalid",
        watchedSeconds: 10,
        watchStatsSent: false,
      },
    });
    global.fetch = vi.fn();

    await mod.retryUnsentWatchStats();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("400 항목이 50건 넘게 앞에 있어도 다음 틱에 뒤 항목이 전송된다", async () => {
    const storage = { ...BASE };
    for (let i = 0; i < 55; i++) {
      storage[`video__s1__e${String(i).padStart(2, "0")}`] = {
        videoId: `v${i}`,
        watchedAt: "2026-01-10T11:00:00Z",
        eventId: `bad${i}`,
        sent: false,
      };
    }
    storage.video__s1__zz = {
      videoId: "good",
      watchedAt: "2026-01-10T11:00:00Z",
      eventId: "good",
      sent: false,
    };
    const mod = await loadBackground(storage);
    global.fetch = vi.fn(async (_url, options) => {
      const good = JSON.parse(options.body).eventId === "good";
      return {
        ok: good,
        status: good ? 200 : 400,
        json: async () => ({ success: good }),
      };
    });

    await mod.retryUnsentVideoEvents();
    await mod.retryUnsentVideoEvents();

    const all = await global.chrome.storage.local.get(null);
    expect(all.video__s1__zz.sent).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(56);
  });

  it("영구 실패로 표시한 항목은 식별자와 함께 1줄씩 로그를 남긴다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const mod = await loadBackground({
        ...BASE,
        video__s1__e1: {
          videoId: "v1",
          watchedAt: "2026-01-10T11:00:00Z",
          eventId: "e1",
          sent: false,
        },
      });
      global.fetch = reject400();

      await mod.retryUnsentVideoEvents();

      expect(warn.mock.calls.map(([line]) => line)).toContain(
        "[background] queue=video_events result=skip_item status=400 code=INVALID_FIELD_VALUE id=e1",
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("참여자 등록 게이트 — 팝업을 열지 않아도 알람이 재등록한다", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    participantCode: "QWE-AB23",
    installDate: ACTIVE_INSTALL_DATE,
  };

  async function loadBackground(storage) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  function respond(status, body = {}) {
    return vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }));
  }

  it("등록이 확인되지 않은 상태면 참여코드·설치일을 담아 재등록을 시도한다", async () => {
    const mod = await loadBackground(BASE);
    global.fetch = respond(200, {
      success: true,
      data: { participantToken: "tok" },
    });

    await mod.ensureParticipantSynced();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = global.fetch.mock.calls[0];
    expect(String(url)).toContain("/api/participants");
    expect(JSON.parse(options.body)).toEqual({
      anonymousId: "a1",
      participantCode: "QWE-AB23",
      group_code: "EXP",
      installDate: BASE.installDate,
    });

    const all = await global.chrome.storage.local.get(null);
    expect(all.participantSynced).toBe(true);
    expect(all.participantToken).toBe("tok");
    expect(all.participantSyncFailure).toBeUndefined();
  });

  it("이미 등록된 상태면 요청을 보내지 않는다", async () => {
    const mod = await loadBackground({
      ...BASE,
      participantSynced: true,
      participantToken: "tok",
    });
    global.fetch = respond(200);

    await mod.ensureParticipantSynced();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("토큰 기능 이전(2.2.0)에 등록돼 토큰 키가 없으면 재등록해 토큰을 받고, 다음 틱엔 보내지 않는다", async () => {
    const mod = await loadBackground({ ...BASE, participantSynced: true });
    global.fetch = respond(200, {
      success: true,
      data: { participantToken: "tok" },
    });

    await mod.ensureParticipantSynced();
    await mod.ensureParticipantSynced();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const all = await global.chrome.storage.local.get(null);
    expect(all.participantSynced).toBe(true);
    expect(all.participantToken).toBe("tok");
  });

  it("서버에 secret이 없어 토큰이 null로 저장된 경우는 매 틱 재등록하지 않는다", async () => {
    const mod = await loadBackground({
      ...BASE,
      participantSynced: true,
      participantToken: null,
    });
    global.fetch = respond(200);

    await mod.ensureParticipantSynced();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("참여가 종료됐으면 토큰 키가 없어도 재등록하지 않는다", async () => {
    const mod = await loadBackground({
      ...BASE,
      installDate: ENDED_INSTALL_DATE,
      participantSynced: true,
    });
    global.fetch = respond(200);

    await mod.runServerTasks();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("온보딩 전이면(group 없음) 요청을 보내지 않는다", async () => {
    const mod = await loadBackground({ anonymousId: "a1" });
    global.fetch = respond(200);

    await mod.ensureParticipantSynced();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  // G1 — 이 작업의 본체. 참여자가 팝업을 한 번도 열지 않아도 다음 틱에 풀려야 한다.
  it("503으로 실패해도 retryable로 남기고, 다음 틱에 성공하면 실패 기록을 지운다", async () => {
    const mod = await loadBackground(BASE);

    global.fetch = respond(503, { success: false });
    await mod.ensureParticipantSynced();

    let all = await global.chrome.storage.local.get(null);
    expect(all.participantSynced).toBeFalsy();
    expect(all.participantSyncFailure).toMatchObject({
      kind: "retryable",
      httpStatus: 503,
      attempts: 1,
    });

    global.fetch = respond(200, {
      success: true,
      data: { participantToken: null },
    });
    await mod.ensureParticipantSynced();

    all = await global.chrome.storage.local.get(null);
    expect(all.participantSynced).toBe(true);
    expect(all.participantToken).toBeNull();
    expect(all.participantSyncFailure).toBeUndefined();
  });

  it("네트워크 오류·타임아웃도 retryable로 남기고 attempts를 누적한다", async () => {
    const mod = await loadBackground(BASE);
    global.fetch = vi.fn(async () => {
      throw new Error("offline");
    });

    await mod.ensureParticipantSynced();
    const first = (await global.chrome.storage.local.get(null))
      .participantSyncFailure;

    // 두 번째 실패의 lastFailedAt이 확실히 달라지도록 시계를 앞으로 돌린다
    vi.setSystemTime(new Date(Date.now() + 60000));
    await mod.ensureParticipantSynced();

    const all = await global.chrome.storage.local.get(null);
    expect(all.participantSyncFailure).toMatchObject({
      kind: "retryable",
      httpStatus: null,
      code: "network",
      attempts: 2,
    });
    // 첫 실패 시각은 그대로 유지되고 마지막 시각만 갱신돼야, 연구자가 참여자 PC에서
    // "이 상태가 얼마나 오래됐는지"를 두 값의 차이로 알 수 있다.
    expect(all.participantSyncFailure.firstFailedAt).toBe(first.firstFailedAt);
    expect(all.participantSyncFailure.lastFailedAt).not.toBe(
      first.lastFailedAt,
    );
  });

  // G2 — 400은 같은 요청을 다시 보내도 영원히 같은 답이 온다.
  it("400이면 permanent로 표시하고 다음 틱에는 요청을 보내지 않는다", async () => {
    const mod = await loadBackground(BASE);
    global.fetch = respond(400, {
      success: false,
      code: "INVALID_FIELD_VALUE",
    });

    await mod.ensureParticipantSynced();

    let all = await global.chrome.storage.local.get(null);
    expect(all.participantSyncFailure).toMatchObject({
      kind: "permanent",
      httpStatus: 400,
      code: "INVALID_FIELD_VALUE",
    });

    global.fetch = respond(400, {
      success: false,
      code: "INVALID_FIELD_VALUE",
    });
    await mod.ensureParticipantSynced();

    expect(global.fetch).not.toHaveBeenCalled();
    all = await global.chrome.storage.local.get(null);
    expect(all.participantSyncFailure.attempts).toBe(1);
  });

  it("SERVER_URL 미설정 환경에서는 실패를 기록하지 않는다", async () => {
    vi.resetModules();
    // CI의 placeholder config.js는 이 목과 값이 같아 목이 빠져도 통과하므로, 목이 쓰였는지 따로 본다
    let mockUsed = false;
    vi.doMock("../config.js", () => {
      mockUsed = true;
      return { SERVER_URL: "YOUR_SERVER_URL_HERE" };
    });
    try {
      global.chrome = createChromeMock();
      await global.chrome.storage.local.set(BASE);
      global.fetch = respond(200);
      const mod = await import("../background.js");
      expect(mockUsed).toBe(true);

      await mod.ensureParticipantSynced();

      expect(global.fetch).not.toHaveBeenCalled();
      const all = await global.chrome.storage.local.get(null);
      expect(all.participantSyncFailure).toBeUndefined();
    } finally {
      // doUnmock을 쓰면 파일 상단 vi.mock("../config.js")까지 해제돼, 이후 모든 테스트가
      // 실제 config.js를 보게 된다. CI는 ensure-config.js가 복사한 placeholder를 쓰므로
      // sendToServer가 요청 없이 no_server_url로 끝나 여기서부터 전부 깨진다(로컬 config.js가
      // 우연히 목과 같은 값이면 안 드러난다 — 파일 상단 주석이 경고하는 바로 그 함정).
      // 해제하지 말고 원래 고정값으로 다시 덮어씌운다.
      vi.doMock("../config.js", () => ({
        SERVER_URL: "http://localhost:3000",
      }));
      vi.resetModules();
    }
  });

  // G4 — 게이트가 큐보다 먼저 끝나야 같은 틱에 밀린 데이터가 나간다.
  it("알람 한 틱에서 등록을 먼저 끝내고 그다음 큐를 보낸다", async () => {
    const order = [];
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set({
      ...BASE,
      video__s1__e1: {
        videoId: "v1",
        watchedAt: "2026-01-10T11:00:00Z",
        eventId: "e1",
        sent: false,
      },
    });
    global.fetch = vi.fn(async (url, options = {}) => {
      order.push(`${options.method} ${new URL(String(url)).pathname}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: {} }),
      };
    });

    vi.resetModules();
    await import("../background.js");
    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
    await vi.advanceTimersByTimeAsync(0);

    expect(order[0]).toBe("POST /api/participants");
    expect(order).toContain("POST /api/video-events");
  });
});

describe("토큰 거부 시 등록 무효화 — 큐가 403을 받으면 다음 틱에 재등록한다", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    participantCode: "QWE-AB23",
    installDate: ACTIVE_INSTALL_DATE,
    participantSynced: true,
    participantToken: "stale",
    video__s1__e1: {
      videoId: "v1",
      watchedAt: "2026-01-10T11:00:00Z",
      eventId: "e1",
      sent: false,
    },
  };

  async function loadBackground(storage = BASE) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  function respond(status, body) {
    return vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }));
  }

  // G3 — PARTICIPANT_TOKEN_SECRET을 연구 중간에 켜면 기존 참여자는 토큰이 null인 채
  // 모든 요청이 403이 된다. 이 경로가 없으면 재설치 말고는 복구 수단이 없다.
  it("403 INVALID_PARTICIPANT_TOKEN이면 participantSynced를 내린다", async () => {
    const mod = await loadBackground();
    global.fetch = respond(403, {
      success: false,
      code: "INVALID_PARTICIPANT_TOKEN",
    });

    await mod.retryUnsentVideoEvents();

    const all = await global.chrome.storage.local.get(null);
    expect(all.participantSynced).toBe(false);
    // 토큰은 지우지 않는다 — 재등록 성공 시 새 값으로 덮어쓴다
    expect(all.participantToken).toBe("stale");
    // 영상은 큐에 그대로 남아야 한다
    expect(all.video__s1__e1.sent).toBe(false);
  });

  it("무효화 다음 틱에 게이트가 재등록해 토큰을 갱신하고 큐가 풀린다", async () => {
    const mod = await loadBackground();
    global.fetch = respond(403, {
      success: false,
      code: "INVALID_PARTICIPANT_TOKEN",
    });
    await mod.retryUnsentVideoEvents();

    const paths = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      paths.push(`${options.method} ${new URL(String(url)).pathname}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { participantToken: "fresh" },
        }),
      };
    });

    await mod.ensureParticipantSynced();
    await mod.retryUnsentVideoEvents();

    expect(paths).toEqual(["POST /api/participants", "POST /api/video-events"]);
    const all = await global.chrome.storage.local.get(null);
    expect(all.participantSynced).toBe(true);
    expect(all.participantToken).toBe("fresh");
    expect(all.video__s1__e1.sent).toBe(true);
  });

  it("404 참여자 미등록으로는 participantSynced를 내리지 않는다", async () => {
    const mod = await loadBackground();
    global.fetch = respond(404, { success: false, code: "NOT_FOUND" });

    await mod.retryUnsentVideoEvents();

    const all = await global.chrome.storage.local.get(null);
    // 404에 재등록을 붙이면 삭제 요청으로 지운 행이 되살아난다(PRIVACY.md 5절).
    expect(all.participantSynced).toBe(true);
  });

  it("code 없는 403(프록시 오류 등)으로는 내리지 않는다", async () => {
    const mod = await loadBackground();
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => {
        throw new Error("not json");
      },
    }));

    await mod.retryUnsentVideoEvents();

    const all = await global.chrome.storage.local.get(null);
    expect(all.participantSynced).toBe(true);
  });

  it("403이 연속돼도 무효화 로그는 상태가 바뀐 첫 틱에만 남긴다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mod = await loadBackground();
      global.fetch = respond(403, {
        success: false,
        code: "INVALID_PARTICIPANT_TOKEN",
      });

      await mod.retryUnsentVideoEvents();
      await mod.retryUnsentVideoEvents();

      const invalidated = warn.mock.calls
        .map(([line]) => line)
        .filter((line) =>
          String(line).includes("result=participant_invalidated"),
        );
      expect(invalidated).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("storage 실패 — 알람 콜백 밖으로 새어나가지 않는다", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    participantCode: "QWE-AB23",
    installDate: ACTIVE_INSTALL_DATE,
  };

  function okResponse() {
    return vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { participantToken: "t" } }),
    }));
  }

  // 모듈 최상단의 serverUrl 저장이 아니라 게이트 실행 중의 storage 실패를 보려는 것이므로,
  // import가 끝난 뒤에 set을 바꿔 끼운다(용량 초과도 실제로는 나중에 발생한다).
  async function loadThenBreakSet(message) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set(BASE);
    global.fetch = okResponse();
    vi.resetModules();
    const mod = await import("../background.js");
    const realSet = global.chrome.storage.local.set;
    global.chrome.storage.local.set = () => Promise.reject(new Error(message));
    return { mod, realSet };
  }

  // sendToServer는 네트워크 오류를 결과 객체로 바꿔 주지만 chrome.storage 실패는 그 바깥이라
  // 그대로 튀어 오른다. 알람 콜백이 Promise를 받지 않으므로 흡수하지 않으면 unhandled
  // rejection이 되고, 어느 큐가 깨졌는지도 알 수 없다.
  it("등록 게이트의 storage 실패를 흡수하고 큐 이름과 함께 기록한다", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { mod } = await loadThenBreakSet("QUOTA_BYTES quota exceeded");

      // reject하지 않고 정상 종료해야 한다
      await expect(mod.ensureParticipantSynced()).resolves.toBeUndefined();

      expect(errorSpy.mock.calls.map(([line]) => line)).toContain(
        "[background] queue=participants result=crashed error=QUOTA_BYTES quota exceeded",
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("한 큐가 깨져도 락이 풀려 다음 틱이 정상 진입한다", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { mod, realSet } = await loadThenBreakSet("boom");

      await mod.ensureParticipantSynced();
      // 락이 풀리지 않았다면 여기서 reentry_blocked로 빠져 fetch가 늘지 않는다
      global.chrome.storage.local.set = realSet;
      await mod.ensureParticipantSynced();

      expect(global.fetch).toHaveBeenCalledTimes(2);
      const all = await global.chrome.storage.local.get(null);
      expect(all.participantSynced).toBe(true);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("영구 실패는 그 요청 내용에만 적용된다 — 재온보딩을 막지 않는다", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    participantCode: "QWE-BAD1",
    installDate: ACTIVE_INSTALL_DATE,
  };

  async function loadBackground(storage) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  function respond(status, body) {
    return vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }));
  }

  const BAD_CODE = { success: false, code: "INVALID_FIELD_VALUE" };

  it("잘못된 참여코드로 400을 받은 뒤 올바른 코드로 재온보딩하면 다시 시도한다", async () => {
    const mod = await loadBackground(BASE);
    global.fetch = respond(400, BAD_CODE);
    await mod.ensureParticipantSynced();

    // 같은 내용으로는 다시 보내지 않는다
    global.fetch = respond(400, BAD_CODE);
    await mod.ensureParticipantSynced();
    expect(global.fetch).not.toHaveBeenCalled();

    // 팝업 재온보딩 경로는 participantSynced만 되돌리고 participantSyncFailure는 남긴다
    // (viewlens-popup.js의 온보딩·재설치 복구 두 경로가 그렇다. 연구자 리셋은 실패 기록까지 지운다).
    await global.chrome.storage.local.set({
      participantCode: "QWE-GOOD",
      installDate: new Date(2025, 0, 2).toISOString(),
      participantSynced: false,
    });

    global.fetch = respond(200, {
      success: true,
      data: { participantToken: "tok" },
    });
    await mod.ensureParticipantSynced();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).participantCode).toBe(
      "QWE-GOOD",
    );
    const all = await global.chrome.storage.local.get(null);
    expect(all.participantSynced).toBe(true);
    expect(all.participantSyncFailure).toBeUndefined();
  });

  it("requestKey가 없는 옛 기록은 막지 않고 재시도하는 쪽으로 떨어진다", async () => {
    const mod = await loadBackground({
      ...BASE,
      // 이 필드 도입 전 버전이 남긴 기록
      participantSyncFailure: {
        kind: "permanent",
        httpStatus: 400,
        code: "INVALID_FIELD_VALUE",
        attempts: 1,
      },
    });
    global.fetch = respond(200, { success: true, data: {} });

    await mod.ensureParticipantSynced();

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("실패 기록에 requestKey를 남긴다", async () => {
    const mod = await loadBackground(BASE);
    global.fetch = respond(400, BAD_CODE);

    await mod.ensureParticipantSynced();

    const { participantSyncFailure } =
      await global.chrome.storage.local.get(null);
    expect(participantSyncFailure.requestKey).toBe(
      `a1|EXP|${BASE.installDate}|QWE-BAD1`,
    );
  });
});

describe("참여 기간 종료 — 전송 기간이 끝나면 서버 요청을 보내지 않는다", () => {
  const DAY = 86400000;
  // 수집 종료(설치+TOTAL_DAYS일이 속한 KST 날짜의 00:00)로부터 FIXED_NOW까지 1~2일 → grace
  const GRACE_INSTALL_DATE = new Date(
    FIXED_NOW - (TOTAL_DAYS + 1) * DAY,
  ).toISOString();

  function backlog(installDate) {
    return {
      anonymousId: "a1",
      group: "EXP",
      installDate,
      participantCode: "QWE-1234",
      participantSynced: false,
      video__s1__e1: {
        videoId: "v1",
        watchedAt: "2026-01-01T11:00:00Z",
        eventId: "e1",
        sent: false,
      },
      video__s1__e2: {
        videoId: "v2",
        eventId: "e2",
        sent: true,
        watchedSeconds: 10,
        watchStatsSent: false,
      },
      sessions: [
        { sessionId: "s0", videos: [{ videoId: "v0" }], syncedToServer: false },
      ],
    };
  }

  async function loadBackground(storage) {
    global.chrome = createChromeMock();
    global.chrome.tabs.create = vi.fn();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  function okFetch() {
    return vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { participantToken: "t" } }),
    }));
  }

  it("ended면 등록·세션·영상·시청시간 요청을 하나도 보내지 않는다", async () => {
    const mod = await loadBackground(backlog(ENDED_INSTALL_DATE));
    global.fetch = okFetch();

    await mod.runServerTasks();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("grace면 기존처럼 등록 게이트와 재시도 큐가 동작한다", async () => {
    const mod = await loadBackground(backlog(GRACE_INSTALL_DATE));
    global.fetch = okFetch();

    await mod.runServerTasks();

    const paths = global.fetch.mock.calls.map(
      ([url, options]) => `${options.method} ${new URL(url).pathname}`,
    );
    expect(paths).toEqual(
      expect.arrayContaining([
        "POST /api/participants",
        "POST /api/sessions",
        "POST /api/video-events",
        "PATCH /api/video-events/e2",
      ]),
    );
  });

  it("ended 안내 알림은 여러 틱과 서비스워커 재시작을 거쳐도 한 번만 뜬다", async () => {
    let mod = await loadBackground(backlog(ENDED_INSTALL_DATE));
    global.fetch = okFetch();
    await mod.runServerTasks();
    await mod.runServerTasks();

    // 같은 storage로 모듈만 다시 불러와 서비스워커 재시작을 흉내 낸다
    const chromeBeforeRestart = global.chrome;
    vi.resetModules();
    mod = await import("../background.js");
    await mod.runServerTasks();

    expect(chromeBeforeRestart.notifications.create).toHaveBeenCalledTimes(1);
    expect(chromeBeforeRestart.notifications.create).toHaveBeenCalledWith(
      "viewlens-participation-ended",
      expect.objectContaining({
        message: expect.stringContaining("다음 단계를 확인해 주세요"),
      }),
    );
    const [[, { message }]] =
      chromeBeforeRestart.notifications.create.mock.calls;
    // 설문 중 리뷰를 다시 봐야 하므로 삭제·제거를 안내하면 안 된다
    expect(message).not.toMatch(/삭제|제거/);
  });

  it("알림 생성이 실패하면 기록하지 않고 다음 틱에 다시 시도한다", async () => {
    const mod = await loadBackground(backlog(ENDED_INSTALL_DATE));
    global.fetch = okFetch();
    global.chrome.notifications.create
      .mockRejectedValueOnce(new Error("notification failed"))
      .mockResolvedValue("viewlens-participation-ended");

    await expect(mod.runServerTasks()).rejects.toThrow("notification failed");
    expect(
      (await global.chrome.storage.local.get("participationEndedNotifiedAt"))
        .participationEndedNotifiedAt,
    ).toBeUndefined();

    await mod.runServerTasks();
    await mod.runServerTasks();

    expect(global.chrome.notifications.create).toHaveBeenCalledTimes(2);
    expect(
      (await global.chrome.storage.local.get("participationEndedNotifiedAt"))
        .participationEndedNotifiedAt,
    ).toEqual(expect.any(String));
  });

  describe("전송 유예 중 리뷰 공개 시각(09:00 KST)의 종료 알림", () => {
    // 수집은 설치+TOTAL_DAYS일 00:00 KST에 멈추고, 리뷰는 같은 날 09:00 KST에 공개된다
    const INSTALL = "2026-01-01T10:00:00+09:00";
    const releaseDay = new Date(
      Date.parse(INSTALL) + TOTAL_DAYS * DAY,
    ).toLocaleDateString("sv", { timeZone: "Asia/Seoul" });
    const RELEASE_AT = Date.parse(`${releaseDay}T09:00:00+09:00`);

    it("09:00 전에는 알림을 띄우지 않고 서버 작업은 그대로 돈다", async () => {
      vi.setSystemTime(RELEASE_AT - 1);
      const mod = await loadBackground(backlog(INSTALL));
      global.fetch = okFetch();

      await mod.runServerTasks();

      expect(global.chrome.notifications.create).not.toHaveBeenCalled();
      expect(global.fetch).toHaveBeenCalled();
    });

    it("09:00부터 알림을 한 번만 띄우고 서버 작업도 그대로 돈다", async () => {
      vi.setSystemTime(RELEASE_AT);
      const mod = await loadBackground(backlog(INSTALL));
      global.fetch = okFetch();

      await mod.runServerTasks();
      await mod.runServerTasks();

      expect(global.chrome.notifications.create).toHaveBeenCalledTimes(1);
      expect(global.chrome.notifications.create).toHaveBeenCalledWith(
        "viewlens-participation-ended",
        expect.objectContaining({
          message: expect.stringContaining("참여 기간이 끝났어요"),
        }),
      );
      const paths = global.fetch.mock.calls.map(
        ([url]) => new URL(url).pathname,
      );
      expect(paths).toContain("/api/participants");
    });

    it("알림이 실패해도 서버 작업은 돌고, 다음 틱에 알림을 다시 시도한다", async () => {
      vi.setSystemTime(RELEASE_AT);
      const mod = await loadBackground(backlog(INSTALL));
      global.fetch = okFetch();
      global.chrome.notifications.create
        .mockRejectedValueOnce(new Error("notification failed"))
        .mockResolvedValue("viewlens-participation-ended");

      await expect(mod.runServerTasks()).resolves.toBeUndefined();
      expect(global.fetch).toHaveBeenCalled();
      expect(
        (await global.chrome.storage.local.get("participationEndedNotifiedAt"))
          .participationEndedNotifiedAt,
      ).toBeUndefined();

      await mod.runServerTasks();
      expect(global.chrome.notifications.create).toHaveBeenCalledTimes(2);
      expect(
        (await global.chrome.storage.local.get("participationEndedNotifiedAt"))
          .participationEndedNotifiedAt,
      ).toEqual(expect.any(String));
    });
  });

  it("종료 알림을 클릭하면 팝업만 열고 세션 열람 기록 요청은 보내지 않는다", async () => {
    const mod = await loadBackground(backlog(ENDED_INSTALL_DATE));
    global.fetch = okFetch();

    await mod.handleNotificationOpen("viewlens-participation-ended");

    expect(global.chrome.action.openPopup).toHaveBeenCalledTimes(1);
    expect(global.chrome.tabs.create).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // 마지막 날 수집 종료 1시간 전에 보던 세션을 열어 둔 채 크롬을 끈 상태
  function openLastDaySession(installDate) {
    const lastDay = new Date(
      Date.parse(installDate) + TOTAL_DAYS * DAY,
    ).toLocaleDateString("sv", { timeZone: "Asia/Seoul" });
    const lastWatchedAt = new Date(
      Date.parse(`${lastDay}T00:00:00+09:00`) - 60 * 60000,
    ).toISOString();
    return {
      ...backlog(installDate),
      participantSynced: true,
      participantToken: "tok",
      currentSession: { sessionId: "last", startTime: lastWatchedAt },
      lastWatchedAt,
      video__last__e9: {
        videoId: "v9",
        watchedAt: lastWatchedAt,
        eventId: "e9",
        sent: true,
        watchedSeconds: 30,
        watchStatsSent: true,
      },
    };
  }

  function startChrome() {
    const onStartup =
      global.chrome.runtime.onStartup.addListener.mock.calls[0][0];
    onStartup();
  }

  it("grace에 크롬을 켜면 알람 없이도 열려 있던 마지막 날 세션이 닫혀 서버로 간다", async () => {
    await loadBackground(openLastDaySession(GRACE_INSTALL_DATE));
    global.fetch = okFetch();

    startChrome();
    await vi.advanceTimersByTimeAsync(0);

    const postedSessionIds = global.fetch.mock.calls
      .filter(([url]) => new URL(url).pathname === "/api/sessions")
      .map(([, options]) => JSON.parse(options.body).sessionId);
    expect(postedSessionIds).toContain("last");
    const { currentSession } =
      await global.chrome.storage.local.get("currentSession");
    expect(currentSession).toBeNull();
  });

  it("수집 종료 4~5일 뒤에 크롬을 켜도 남은 세션과 시청 시간을 보낸다", async () => {
    const installDate = new Date(
      FIXED_NOW - (TOTAL_DAYS + 4) * DAY,
    ).toISOString();
    await loadBackground(openLastDaySession(installDate));
    global.fetch = okFetch();

    startChrome();
    await vi.advanceTimersByTimeAsync(0);

    const requests = global.fetch.mock.calls.map(([url, options]) => ({
      path: `${options.method} ${new URL(url).pathname}`,
      body: JSON.parse(options.body),
    }));
    expect(
      requests
        .filter((r) => r.path === "POST /api/sessions")
        .map((r) => r.body.sessionId),
    ).toContain("last");
    expect(requests.map((r) => r.path)).toContain("PATCH /api/video-events/e2");
  });

  it("ended에 크롬을 켜면 세션은 닫되 서버로 보내지 않는다", async () => {
    await loadBackground(openLastDaySession(ENDED_INSTALL_DATE));
    global.fetch = okFetch();

    startChrome();
    await vi.advanceTimersByTimeAsync(0);

    expect(global.fetch).not.toHaveBeenCalled();
    const { currentSession, sessions } =
      await global.chrome.storage.local.get(null);
    expect(currentSession).toBeNull();
    expect(sessions.find((s) => s.sessionId === "last").syncedToServer).toBe(
      false,
    );
  });

  it("ended에 세션이 닫혀도 서버로 보내지 않고 로컬에 미전송으로 남긴다", async () => {
    const mod = await loadBackground(backlog(ENDED_INSTALL_DATE));
    global.fetch = okFetch();

    await mod.analyzeSession({ sessionId: "s0", videos: [{ videoId: "v0" }] });

    expect(global.fetch).not.toHaveBeenCalled();
    const { sessions } = await global.chrome.storage.local.get("sessions");
    expect(sessions[0].syncedToServer).toBe(false);
  });
});

describe("오류 원격 보고 — 서버에서 안 보이는 확장 오류를 모아 보낸다", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    participantCode: "QWE-AB23",
    installDate: ACTIVE_INSTALL_DATE,
  };

  async function loadBackground(storage = BASE) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  async function pendingErrors() {
    return (await global.chrome.storage.local.get("pendingClientErrors"))
      .pendingClientErrors;
  }

  it("큐가 storage 실패로 깨지면 QUEUE_CRASHED를 큐 위치와 함께 모은다", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const mod = await loadBackground();
      global.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { participantToken: "t" } }),
      }));
      // 큐의 쓰기만 깨뜨리고 오류 버퍼 쓰기는 살려 둔다
      const realSet = global.chrome.storage.local.set;
      global.chrome.storage.local.set = (obj) =>
        "pendingClientErrors" in obj
          ? realSet(obj)
          : Promise.reject(new Error("QUOTA_BYTES quota exceeded"));

      await mod.ensureParticipantSynced();

      const pending = await pendingErrors();
      expect(Object.values(pending)).toEqual([
        expect.objectContaining({
          code: "QUEUE_CRASHED",
          where: "background.queue.participants",
          count: 1,
        }),
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("content·팝업이 보낸 client-error 메시지를 받아 모은다", async () => {
    await loadBackground();
    const [listener] =
      global.chrome.runtime.onMessage.addListener.mock.calls[0];

    listener({ type: "other" });
    listener({
      type: "client-error",
      code: "RECORD_FAILED",
      where: "content.recordVideo",
    });

    await vi.waitFor(async () =>
      expect(await pendingErrors()).toEqual({
        "RECORD_FAILED|content.recordVideo": expect.objectContaining({
          count: 1,
        }),
      }),
    );
  });

  it("등록이 실패하는 중에도 모인 오류를 허용 목록 필드로만 보낸다", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mod = await loadBackground({
        ...BASE,
        pendingClientErrors: {
          "RECORD_FAILED|content.recordVideo": {
            code: "RECORD_FAILED",
            where: "content.recordVideo",
            count: 2,
            firstAt: "2026-01-10T02:00:00.000Z",
            lastAt: "2026-01-10T02:30:00.000Z",
          },
        },
      });
      const bodies = {};
      global.fetch = vi.fn(async (url, options) => {
        const path = new URL(url).pathname;
        bodies[path] = JSON.parse(options.body);
        const ok = path === "/api/client-errors";
        return {
          ok,
          status: ok ? 200 : 500,
          json: async () => ({ success: ok, data: null }),
        };
      });

      await mod.runServerTasks();

      expect(bodies["/api/participants"]).toBeDefined();
      expect(bodies["/api/client-errors"]).toEqual({
        anonymousId: "a1",
        version: "2.4.1",
        errors: [
          {
            code: "RECORD_FAILED",
            where: "content.recordVideo",
            count: 2,
            firstAt: "2026-01-10T02:00:00.000Z",
            lastAt: "2026-01-10T02:30:00.000Z",
          },
        ],
      });
      expect(await pendingErrors()).toEqual({});
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("참여 기간이 끝났으면 모인 오류도 보내지 않는다", async () => {
    global.chrome = createChromeMock();
    global.chrome.tabs.create = vi.fn();
    await global.chrome.storage.local.set({
      ...BASE,
      installDate: ENDED_INSTALL_DATE,
      pendingClientErrors: {
        "TASK_CRASHED|background.serverTasks": {
          code: "TASK_CRASHED",
          where: "background.serverTasks",
          count: 1,
          firstAt: "2026-01-10T02:00:00.000Z",
          lastAt: "2026-01-10T02:00:00.000Z",
        },
      },
    });
    vi.resetModules();
    const mod = await import("../background.js");
    global.fetch = vi.fn();

    await mod.runServerTasks();

    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("전송 정체 보고 — 재시도 큐가 오래 막히면 SYNC_STALLED를 모은다", () => {
  const SEVEN_HOURS_AGO = FIXED_NOW.getTime() - 7 * 60 * 60 * 1000;

  async function loadWithBacklog(extra = {}) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set({
      anonymousId: "a1",
      group: "EXP",
      installDate: ACTIVE_INSTALL_DATE,
      participantToken: "t",
      sessions: [
        { sessionId: "s0", videos: [{ videoId: "v0" }], syncedToServer: false },
      ],
      ...extra,
    });
    vi.resetModules();
    return import("../background.js");
  }

  function statusFetch(status) {
    return vi.fn(async () => ({
      ok: status < 400,
      status,
      json: async () => ({ success: status < 400, data: {} }),
    }));
  }

  it("오래 막혀 있던 세션 큐가 또 실패하면 SYNC_STALLED를 큐 위치와 함께 모은다", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mod = await loadWithBacklog({
        syncStalls: {
          sessions: { since: SEVEN_HOURS_AGO, failures: 29, reported: false },
        },
      });
      global.fetch = statusFetch(502);

      await mod.retryUnsyncedSessions();

      const { pendingClientErrors } = await global.chrome.storage.local.get(
        "pendingClientErrors",
      );
      expect(pendingClientErrors).toEqual({
        "SYNC_STALLED|background.queue.sessions": expect.objectContaining({
          count: 1,
        }),
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("큐가 다시 성공하면 실패 구간을 지운다", async () => {
    const mod = await loadWithBacklog({
      syncStalls: {
        sessions: { since: SEVEN_HOURS_AGO, failures: 10, reported: false },
      },
    });
    global.fetch = statusFetch(200);

    await mod.retryUnsyncedSessions();

    const { syncStalls } = await global.chrome.storage.local.get("syncStalls");
    expect(syncStalls).toEqual({});
  });
});

// 같은 탭에서 같은 영상을 다시 열 때 이어 쓰려고 content가 탭마다 남기는 tabwatch__<탭 번호>
describe("탭별 마지막 기록 — 탭 번호 응답과 정리", () => {
  const TEN_MINUTES = 10 * 60 * 1000;

  async function loadBackground(storage = {}) {
    global.chrome = createChromeMock();
    global.fetch = vi.fn();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  function messageListener() {
    return global.chrome.runtime.onMessage.addListener.mock.calls[0][0];
  }

  it("content가 물으면 보낸 탭의 번호를 돌려준다", async () => {
    await loadBackground();
    const sendResponse = vi.fn();

    messageListener()(
      { type: "get-tab-id" },
      { tab: { id: 42 } },
      sendResponse,
    );

    expect(sendResponse).toHaveBeenCalledWith(42);
  });

  it("탭이 아닌 곳(팝업 등)에서 물으면 null을 돌려준다", async () => {
    await loadBackground();
    const sendResponse = vi.fn();

    messageListener()({ type: "get-tab-id" }, {}, sendResponse);

    expect(sendResponse).toHaveBeenCalledWith(null);
  });

  it("content가 영상 기록 고치기를 맡기면 저장 큐에서 병합하고 찾았는지 돌려준다", async () => {
    await loadBackground({
      "video__s1__evt-A": { videoId: "vA", eventId: "evt-A", sent: true },
    });
    const sendResponse = vi.fn();

    const keepsChannelOpen = messageListener()(
      {
        type: "patch-video-record",
        target: { sessionId: "s1", eventId: "evt-A" },
        patch: { watchedSeconds: 30, watchStatsSent: false },
      },
      { tab: { id: 7 } },
      sendResponse,
    );
    await vi.advanceTimersByTimeAsync(0);

    // 비동기로 답하므로 응답 채널을 열어 둔다
    expect(keepsChannelOpen).toBe(true);
    expect(sendResponse).toHaveBeenCalledWith({ applied: true });
    const all = await global.chrome.storage.local.get(null);
    expect(all["video__s1__evt-A"]).toEqual({
      videoId: "vA",
      eventId: "evt-A",
      sent: true,
      watchedSeconds: 30,
      watchStatsSent: false,
    });
  });

  it("고칠 영상 기록이 없으면 applied:false를 돌려준다", async () => {
    await loadBackground();
    const sendResponse = vi.fn();

    messageListener()(
      {
        type: "patch-video-record",
        target: { sessionId: "s1", eventId: "evt-missing" },
        patch: { watchedSeconds: 30 },
      },
      { tab: { id: 7 } },
      sendResponse,
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(sendResponse).toHaveBeenCalledWith({ applied: false });
  });

  it("저장에 실패하면 null을 돌려 content가 직접 쓰게 한다", async () => {
    await loadBackground();
    global.chrome.storage.local.get = () =>
      Promise.reject(new Error("QUOTA_BYTES quota exceeded"));
    const sendResponse = vi.fn();

    messageListener()(
      {
        type: "patch-video-record",
        target: { sessionId: "s1", eventId: "evt-A" },
        patch: { watchedSeconds: 30 },
      },
      { tab: { id: 7 } },
      sendResponse,
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(sendResponse).toHaveBeenCalledWith(null);
  });

  it("탭이 닫히면 그 탭의 기록만 지운다", async () => {
    await loadBackground({
      tabwatch__1: { videoId: "v1", endedAt: Date.now() },
      tabwatch__2: { videoId: "v2", endedAt: Date.now() },
    });
    const onRemoved = global.chrome.tabs.onRemoved.addListener.mock.calls[0][0];

    onRemoved(1);
    await vi.advanceTimersByTimeAsync(0);

    const all = await global.chrome.storage.local.get(null);
    expect(all.tabwatch__1).toBeUndefined();
    expect(all.tabwatch__2).toEqual(expect.objectContaining({ videoId: "v2" }));
  });

  it("1분 알람에서 마지막 재생 후 10분이 지난 기록을 지운다", async () => {
    await loadBackground({
      tabwatch__1: { videoId: "old", endedAt: Date.now() - TEN_MINUTES },
      tabwatch__2: { videoId: "recent", endedAt: Date.now() - TEN_MINUTES + 1 },
    });
    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];

    onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
    await vi.advanceTimersByTimeAsync(0);

    const all = await global.chrome.storage.local.get(null);
    expect(all.tabwatch__1).toBeUndefined();
    expect(all.tabwatch__2).toEqual(
      expect.objectContaining({ videoId: "recent" }),
    );
  });
});

// 업데이트 순간 열려 있던 유튜브 탭은 content script가 확장과 끊겨 기록을 멈춘다
describe("확장 업데이트 — 열린 탭에 content script 재주입", () => {
  async function loadBackground() {
    global.chrome = createChromeMock();
    global.fetch = vi.fn();
    vi.resetModules();
    return import("../background.js");
  }

  function installed(reason) {
    const onInstalled =
      global.chrome.runtime.onInstalled.addListener.mock.calls[0][0];
    onInstalled({ reason });
  }

  it("업데이트되면 manifest의 주소에 맞는 탭마다 manifest 순서대로 스크립트를 넣는다", async () => {
    await loadBackground();
    global.chrome.tabs.query.mockResolvedValue([{ id: 1 }, { id: 2 }]);

    installed("update");
    await vi.advanceTimersByTimeAsync(0);

    expect(global.chrome.tabs.query).toHaveBeenCalledWith({
      url: ["*://*.youtube.com/*"],
    });
    expect(global.chrome.scripting.executeScript.mock.calls).toEqual([
      [{ target: { tabId: 1 }, files: ["study-schedule.js", "content.js"] }],
      [{ target: { tabId: 2 }, files: ["study-schedule.js", "content.js"] }],
    ]);
  });

  it.each(["install", "chrome_update"])(
    "%s일 때는 넣지 않는다",
    async (reason) => {
      await loadBackground();
      global.chrome.tabs.query.mockResolvedValue([{ id: 1 }]);

      installed(reason);
      await vi.advanceTimersByTimeAsync(0);

      expect(global.chrome.tabs.query).not.toHaveBeenCalled();
      expect(global.chrome.scripting.executeScript).not.toHaveBeenCalled();
    },
  );

  it("한 탭에 넣지 못해도 나머지 탭에는 넣는다", async () => {
    await loadBackground();
    global.chrome.tabs.query.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    global.chrome.scripting.executeScript.mockImplementation(
      async ({ target }) => {
        if (target.tabId === 1) throw new Error("Cannot access contents");
        return [];
      },
    );

    installed("update");
    await vi.advanceTimersByTimeAsync(0);

    expect(global.chrome.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ target: { tabId: 2 } }),
    );
  });

  it("탭 조회가 실패해도 예외를 밖으로 던지지 않는다", async () => {
    await loadBackground();
    global.chrome.tabs.query.mockRejectedValue(new Error("query failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    installed("update");
    await vi.advanceTimersByTimeAsync(0);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("재주입 실패: query failed"),
    );
    warn.mockRestore();
  });
});

// 알림 클릭 열람(feedback-viewed)은 처치 노출 기록이다. 한 번 실패해도 다음 알람 틱에 다시 보내야 한다
describe("처치 노출 기록 재시도 — 알림 클릭 열람", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    participantCode: "QWE-AB23",
    installDate: ACTIVE_INSTALL_DATE,
    participantSynced: true,
    participantToken: "tok",
  };

  async function loadBackground(storage = BASE) {
    global.chrome = createChromeMock();
    global.chrome.tabs.create = vi.fn();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  const viewedPaths = (fetchMock) =>
    fetchMock.mock.calls
      .map(([url]) => new URL(url).pathname)
      .filter((p) => p.endsWith("/feedback-viewed"));

  // 한 번 실패해도 처치 노출 기록이 빠지지 않게 다음 틱에 다시 보낸다
  it("클릭할 때 네트워크가 실패해도 다음 틱에 열람 기록을 다시 보낸다", async () => {
    const mod = await loadBackground();
    global.fetch = vi.fn(async () => {
      throw new TypeError("network down");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await mod.handleNotificationOpen("s1");
    expect(viewedPaths(global.fetch)).toEqual([
      "/api/sessions/s1/feedback-viewed",
    ]);

    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: null }),
    }));
    await mod.runServerTasks();

    expect(viewedPaths(global.fetch)).toEqual([
      "/api/sessions/s1/feedback-viewed",
    ]);
    warn.mockRestore();
  });
});

// 알림을 누르면 탭이 아니라 툴바 팝업으로 연다. 탭은 다른 곳을 눌러도 닫히지 않아 화면이 늘어나 보이고 사용 기록도 흐트러진다
describe("알림 클릭 — 툴바 팝업으로 열기", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    participantCode: "QWE-AB23",
    installDate: ACTIVE_INSTALL_DATE,
    participantSynced: true,
    participantToken: "tok",
  };
  const POPUP_URL = "chrome-extension://fake/popup/popup.html";

  async function loadBackground() {
    global.chrome = createChromeMock();
    global.chrome.tabs.create = vi.fn();
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: null }),
    }));
    await global.chrome.storage.local.set(BASE);
    vi.resetModules();
    return import("../background.js");
  }

  it("마지막으로 쓰던 크롬 창을 앞으로 가져와 그 창에서 툴바 팝업을 열고, 탭은 열지 않는다", async () => {
    const mod = await loadBackground();
    global.chrome.windows.getLastFocused.mockResolvedValue({
      id: 7,
      state: "normal",
    });

    await mod.handleNotificationOpen("s1");

    expect(global.chrome.windows.update).toHaveBeenCalledWith(7, {
      focused: true,
    });
    expect(global.chrome.action.openPopup).toHaveBeenCalledWith({
      windowId: 7,
    });
    expect(global.chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("최소화된 창이면 되살려 앞으로 가져온 뒤 팝업을 연다", async () => {
    const mod = await loadBackground();
    global.chrome.windows.getLastFocused.mockResolvedValue({
      id: 7,
      state: "minimized",
    });

    await mod.handleNotificationOpen("s1");

    expect(global.chrome.windows.update).toHaveBeenCalledWith(7, {
      focused: true,
      state: "normal",
    });
    expect(global.chrome.action.openPopup).toHaveBeenCalledWith({
      windowId: 7,
    });
  });

  it("크롬 창이 하나도 없으면 새 창을 연 뒤 그 창에서 팝업을 연다", async () => {
    const mod = await loadBackground();
    global.chrome.windows.getLastFocused.mockRejectedValue(
      new Error("No last-focused window"),
    );
    global.chrome.windows.create.mockResolvedValue({ id: 9 });

    await mod.handleNotificationOpen("s1");

    expect(global.chrome.windows.create).toHaveBeenCalledWith({
      focused: true,
    });
    expect(global.chrome.action.openPopup).toHaveBeenCalledWith({
      windowId: 9,
    });
    expect(global.chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("팝업을 열 수 없으면 지금처럼 탭으로 연다", async () => {
    const mod = await loadBackground();
    global.chrome.action.openPopup.mockRejectedValue(
      new Error("Could not find an active browser window."),
    );

    await mod.handleNotificationOpen("s1");

    expect(global.chrome.tabs.create).toHaveBeenCalledWith({ url: POPUP_URL });
  });

  // 팝업이 열려 있으면 크롬이 새로 열기를 거절한다("Failed to open popup.")
  const popupOpen = [{ contextType: "POPUP" }];
  const refused = () => new Error("Failed to open popup.");
  async function clickAndWait(mod, ms) {
    const done = mod.handleNotificationOpen("s1");
    await vi.advanceTimersByTimeAsync(ms);
    await done;
  }

  it("팝업이 열린 채 누르면, 팝업이 닫힌 뒤 다시 열고 탭은 열지 않는다", async () => {
    const mod = await loadBackground();
    global.chrome.action.openPopup
      .mockRejectedValueOnce(refused())
      .mockResolvedValue(undefined);
    global.chrome.runtime.getContexts
      .mockResolvedValueOnce(popupOpen)
      .mockResolvedValue([]);

    await clickAndWait(mod, 1000);

    expect(global.chrome.action.openPopup).toHaveBeenCalledTimes(2);
    expect(global.chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("팝업이 1초 넘게 열려 있으면 이미 보이는 것이라 다시 열지도, 탭을 열지도 않는다", async () => {
    const mod = await loadBackground();
    global.chrome.action.openPopup.mockRejectedValue(refused());
    global.chrome.runtime.getContexts.mockResolvedValue(popupOpen);

    await clickAndWait(mod, 1500);

    expect(global.chrome.action.openPopup).toHaveBeenCalledTimes(1);
    expect(global.chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("열린 팝업이 없는데 다시 열기도 실패하면 탭으로 연다", async () => {
    const mod = await loadBackground();
    global.chrome.action.openPopup.mockRejectedValue(refused());

    await clickAndWait(mod, 1000);

    expect(global.chrome.action.openPopup).toHaveBeenCalledTimes(2);
    expect(global.chrome.tabs.create).toHaveBeenCalledWith({ url: POPUP_URL });
  });

  it("팝업으로 열어도 알림 클릭 열람 기록은 그대로 보낸다", async () => {
    const mod = await loadBackground();

    await mod.handleNotificationOpen("s1");

    const viewed = global.fetch.mock.calls
      .map(([url]) => new URL(url).pathname)
      .filter((p) => p.endsWith("/feedback-viewed"));
    expect(viewed).toEqual(["/api/sessions/s1/feedback-viewed"]);
  });
});

// 실험군은 베이스라인 동안 알림을 받지 않아, 등록할 때 알림이 실제로 오는지 시험한다. 대조군은 연구자가 따로 연락한다
describe("등록 확인 알림 — 실험군만 받는다", () => {
  const SETUP_ID = "viewlens-setup-check";
  const BASE = {
    anonymousId: "a1",
    participantCode: "QWE-AB23",
    installDate: new Date(FIXED_NOW).toISOString(),
    participantSynced: true,
    participantToken: "tok",
  };

  async function loadBackground(group) {
    global.chrome = createChromeMock();
    global.chrome.tabs.create = vi.fn();
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: null }),
    }));
    await global.chrome.storage.local.set({ ...BASE, group });
    vi.resetModules();
    return import("../background.js");
  }

  const flush = async () => {
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
  };
  const askSetup = async () => {
    const sendResponse = vi.fn();
    const listener =
      global.chrome.runtime.onMessage.addListener.mock.calls[0][0];
    const keepsChannelOpen = listener(
      { type: "send-setup-notification" },
      {},
      sendResponse,
    );
    await flush();
    return { keepsChannelOpen, sendResponse };
  };

  it.each(["EXP", "TEST-EXP"])(
    "%s가 맡기면 확인 알림을 띄우고 띄웠다고 답한다",
    async (group) => {
      await loadBackground(group);

      const { keepsChannelOpen, sendResponse } = await askSetup();

      expect(keepsChannelOpen).toBe(true);
      expect(global.chrome.notifications.create).toHaveBeenCalledWith(
        SETUP_ID,
        expect.objectContaining({
          title: "ViewLens",
          message: expect.stringContaining("알림이 잘 도착했어요"),
        }),
      );
      expect(sendResponse).toHaveBeenCalledWith({ sent: true });
    },
  );

  it.each(["CON", "TEST-CON"])(
    "%s가 맡기면 알림을 띄우지 않고 띄우지 않았다고 답한다",
    async (group) => {
      await loadBackground(group);

      const { sendResponse } = await askSetup();

      expect(global.chrome.notifications.create).not.toHaveBeenCalled();
      expect(sendResponse).toHaveBeenCalledWith({ sent: false });
    },
  );

  // 같은 id의 알림이 남아 있으면 운영체제가 다시 띄우지 않고 조용히 바꿀 수 있다
  it("다시 맡기면 남은 확인 알림을 지운 뒤 새로 띄운다", async () => {
    await loadBackground("EXP");

    await askSetup();
    await askSetup();

    const { clear, create } = global.chrome.notifications;
    expect(create).toHaveBeenCalledTimes(2);
    const clearOrders = clear.mock.calls
      .map(([id], i) =>
        id === SETUP_ID ? clear.mock.invocationCallOrder[i] : null,
      )
      .filter((n) => n != null);
    expect(clearOrders).toHaveLength(2);
    create.mock.invocationCallOrder.forEach((createdAt, i) => {
      expect(clearOrders[i]).toBeLessThan(createdAt);
    });
  });

  it("알림을 띄우지 못하면 띄우지 않았다고 답한다", async () => {
    await loadBackground("EXP");
    global.chrome.notifications.create.mockRejectedValue(
      new Error("notification failed"),
    );

    const { sendResponse } = await askSetup();

    expect(sendResponse).toHaveBeenCalledWith({ sent: false });
  });

  it("확인 알림을 누르면 팝업만 열고 피드백 열람 기록·아이콘 점은 건드리지 않는다", async () => {
    const mod = await loadBackground("EXP");

    await mod.handleNotificationOpen(SETUP_ID);
    await flush();

    expect(global.chrome.action.openPopup).toHaveBeenCalledTimes(1);
    expect(global.chrome.action.setIcon).not.toHaveBeenCalled();
    const paths = global.fetch.mock.calls.map(([url]) => new URL(url).pathname);
    expect(paths.filter((p) => p.endsWith("/feedback-viewed"))).toEqual([]);
    const { pendingExposureEvents } = await global.chrome.storage.local.get(
      "pendingExposureEvents",
    );
    expect(pendingExposureEvents ?? []).toEqual([]);
  });
});

// 팝업이 맡긴 확인·종료 이벤트와 알림 클릭 열람을 같은 큐로 보낸다. 서버는 같은 기록을 처음 한 번만 남긴다
describe("처치 노출 기록 재시도 큐 — 규칙", () => {
  const BASE = {
    anonymousId: "a1",
    group: "EXP",
    participantCode: "QWE-AB23",
    installDate: ACTIVE_INSTALL_DATE,
    participantSynced: true,
    participantToken: "tok",
  };
  const confirmItem = {
    id: "x1",
    anonymousId: "a1",
    kind: "feedback_confirmed",
    sessionId: "s1",
    createdAt: "2026-01-10T11:00:00.000Z",
  };

  async function loadBackground(storage = BASE) {
    global.chrome = createChromeMock();
    global.chrome.tabs.create = vi.fn();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    const mod = await import("../background.js");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    return mod;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function messageListener() {
    return global.chrome.runtime.onMessage.addListener.mock.calls[0][0];
  }

  // 경로별 상태 코드를 정하고, 보낸 요청을 순서대로 모은다
  function serverFetch(statusOf = () => 200) {
    const calls = [];
    const fn = vi.fn(async (url, options = {}) => {
      const path = new URL(url).pathname;
      calls.push({
        path,
        method: options.method,
        body: JSON.parse(options.body),
      });
      const status = statusOf(path);
      if (status === "network") throw new TypeError("network down");
      const code = { 403: "NOT_ELIGIBLE", 404: "NOT_FOUND" }[status] ?? null;
      return {
        ok: status < 300,
        status,
        json: async () => ({ success: status < 300, code, data: null }),
      };
    });
    return { fn, calls, paths: () => calls.map((c) => c.path) };
  }

  const flush = async () => {
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
  };
  const pending = async () =>
    (await global.chrome.storage.local.get("pendingExposureEvents"))
      .pendingExposureEvents ?? [];
  const handOff = (event, sendResponse = vi.fn()) => {
    const keepsChannelOpen = messageListener()(
      { type: "queue-exposure-event", event },
      {},
      sendResponse,
    );
    return { keepsChannelOpen, sendResponse };
  };

  it("팝업이 맡긴 확인 기록을 큐에 넣었다고 답하고 바로 보내며, 성공하면 큐에서 뺀다", async () => {
    await loadBackground();
    const server = serverFetch();
    global.fetch = server.fn;

    const { keepsChannelOpen, sendResponse } = handOff({
      kind: "feedback_confirmed",
      sessionId: "s1",
    });
    await flush();

    expect(keepsChannelOpen).toBe(true);
    expect(sendResponse).toHaveBeenCalledWith({ queued: true });
    expect(server.calls).toEqual([
      {
        path: "/api/sessions/s1/feedback-confirmed",
        method: "PATCH",
        body: { anonymousId: "a1", participantToken: "tok" },
      },
    ]);
    expect(await pending()).toEqual([]);
  });

  it("전송이 실패하면 큐에 남기고 다음 틱에 다시 보낸다", async () => {
    const mod = await loadBackground();
    global.fetch = serverFetch(() => "network").fn;

    handOff({ kind: "feedback_confirmed", sessionId: "s1" });
    await flush();
    expect(await pending()).toHaveLength(1);

    const server = serverFetch();
    global.fetch = server.fn;
    await mod.runServerTasks();

    expect(server.paths()).toContain("/api/sessions/s1/feedback-confirmed");
    expect(await pending()).toEqual([]);
  });

  it("같은 기록을 두 번 맡겨도 큐에는 하나만 남는다", async () => {
    await loadBackground();
    global.fetch = serverFetch(() => "network").fn;

    handOff({ kind: "feedback_confirmed", sessionId: "s1" });
    await flush();
    handOff({ kind: "feedback_confirmed", sessionId: "s1" });
    await flush();

    expect(await pending()).toHaveLength(1);
  });

  // 404는 세션이 아직 서버에 없다는 뜻이다. 올라가길 기다릴 세션이 아니면 다시 보내도 같은 404다
  it.each([
    ["업로드를 기다리는 세션이면 큐에 남긴다", false, 1],
    ["이미 보낸 세션이면 그 기록만 뺀다", true, 0],
    ["영구 실패한 세션이면 그 기록만 뺀다", "invalid", 0],
  ])("확인 기록이 404를 받으면 %s", async (_label, syncedToServer, left) => {
    const mod = await loadBackground({
      ...BASE,
      sessions: [{ sessionId: "s1", syncedToServer, videos: [] }],
      pendingExposureEvents: [confirmItem],
    });
    global.fetch = serverFetch(() => 404).fn;

    await mod.retryExposureEvents();

    expect(await pending()).toHaveLength(left);
  });

  it("기기에 없는 세션의 확인 기록이 404를 받으면 그 기록만 빼고 뒤 기록을 보낸다", async () => {
    const mod = await loadBackground({
      ...BASE,
      sessions: [],
      pendingExposureEvents: [
        confirmItem,
        { ...confirmItem, id: "x2", sessionId: "s2" },
      ],
    });
    const server = serverFetch((path) => (path.includes("/s1/") ? 404 : 200));
    global.fetch = server.fn;

    await mod.retryExposureEvents();

    expect(server.paths()).toEqual([
      "/api/sessions/s1/feedback-confirmed",
      "/api/sessions/s2/feedback-confirmed",
    ]);
    expect(await pending()).toEqual([]);
  });

  // 요청이 서버에 닿을 때는 세션이 없어 404지만, 답을 받기 전에 세션 업로드가 끝나 보냄 상태가 된다.
  it("확인 기록 요청 중에 세션 업로드가 끝나 404를 받으면 큐에 남기고 다음 틱에 보낸다", async () => {
    const mod = await loadBackground({
      ...BASE,
      sessions: [{ sessionId: "s1", syncedToServer: false, videos: [] }],
      pendingExposureEvents: [confirmItem],
    });
    global.fetch = vi.fn(async () => {
      await global.chrome.storage.local.set({
        sessions: [{ sessionId: "s1", syncedToServer: true, videos: [] }],
      });
      return {
        ok: false,
        status: 404,
        json: async () => ({ success: false, code: "NOT_FOUND" }),
      };
    });

    await mod.retryExposureEvents();
    expect(await pending()).toHaveLength(1);

    const server = serverFetch();
    global.fetch = server.fn;
    await mod.retryExposureEvents();

    expect(server.paths()).toEqual(["/api/sessions/s1/feedback-confirmed"]);
    expect(await pending()).toEqual([]);
  });

  // 연구자가 TEST 계정에서 "↩ 온보딩"으로 초기화한 뒤 다른 참여자로 복구하면 anonymousId가 바뀐다.
  it("신원이 바뀌면 옛 신원이 맡긴 종료 이벤트는 새 신원으로 보내지 않고 큐에서 뺀다", async () => {
    const mod = await loadBackground({ ...BASE, group: "CON" });
    global.fetch = serverFetch(() => "network").fn;
    handOff({ kind: "study_end", event: "modal_shown" });
    await flush();
    expect(await pending()).toHaveLength(1);

    await global.chrome.storage.local.set({
      anonymousId: "a2",
      participantToken: "tok2",
    });
    const server = serverFetch();
    global.fetch = server.fn;
    await mod.retryExposureEvents();

    expect(server.calls).toEqual([]);
    expect(await pending()).toEqual([]);
  });

  // 재전송이 신원과 큐를 따로 읽는 사이에 신원이 바뀌고 새 신원의 기록이 들어오는 경우다.
  it("신원과 큐를 읽는 사이에 신원이 바뀌어도 새 신원의 기록은 지우지 않고 새 신원으로 보낸다", async () => {
    const mod = await loadBackground();
    const get = global.chrome.storage.local.get;
    let switched = false;
    global.chrome.storage.local.get = async (keys) => {
      if (keys === "pendingExposureEvents" && !switched) {
        switched = true;
        await global.chrome.storage.local.set({
          anonymousId: "a2",
          participantToken: "tok2",
          pendingExposureEvents: [{ ...confirmItem, anonymousId: "a2" }],
        });
      }
      return get(keys);
    };
    const server = serverFetch();
    global.fetch = server.fn;

    await mod.retryExposureEvents();

    expect(server.calls).toEqual([
      {
        path: "/api/sessions/s1/feedback-confirmed",
        method: "PATCH",
        body: { anonymousId: "a2", participantToken: "tok2" },
      },
    ]);
    expect(await pending()).toEqual([]);
  });

  // 옛 신원의 같은 기록과 하나로 합치면, 옛 기록을 뺄 때 새 신원의 기록까지 사라진다
  it("옛 신원의 같은 종료 이벤트가 큐에 있어도 새 신원이 맡긴 기록은 따로 들어가 새 신원으로 나간다", async () => {
    const mod = await loadBackground({
      ...BASE,
      group: "CON",
      pendingExposureEvents: [
        {
          id: "old",
          anonymousId: "a-old",
          kind: "study_end",
          event: "modal_shown",
          createdAt: "2026-01-10T11:00:00.000Z",
        },
      ],
    });
    global.fetch = serverFetch(() => "network").fn;
    handOff({ kind: "study_end", event: "modal_shown" });
    await flush();
    // 맡기자마자 한 번 보내며 옛 신원의 기록은 빠지고, 새 신원의 기록만 남는다
    expect((await pending()).map((item) => item.anonymousId)).toEqual(["a1"]);

    const server = serverFetch();
    global.fetch = server.fn;
    await mod.retryExposureEvents();

    expect(server.calls).toEqual([
      {
        path: "/api/participants/study-end-review-event",
        method: "POST",
        body: {
          anonymousId: "a1",
          participantToken: "tok",
          event: "modal_shown",
        },
      },
    ]);
    expect(await pending()).toEqual([]);
  });

  // 기간 리뷰가 아직 다 만들어지지 않으면 403 NOT_ELIGIBLE이 오고, 다음 배치 뒤에는 받는다
  it("대조군 종료 이벤트가 403 NOT_ELIGIBLE을 받으면 큐에 남기고, 다음 틱에 받으면 뺀다", async () => {
    const mod = await loadBackground({
      ...BASE,
      group: "CON",
      pendingExposureEvents: [
        {
          id: "y1",
          anonymousId: "a1",
          kind: "study_end",
          event: "modal_shown",
          createdAt: "2026-01-10T11:00:00.000Z",
        },
      ],
    });
    global.fetch = serverFetch(() => 403).fn;
    await mod.retryExposureEvents();
    expect(await pending()).toHaveLength(1);
    expect(
      (await global.chrome.storage.local.get("participantSynced"))
        .participantSynced,
    ).toBe(true);

    const server = serverFetch();
    global.fetch = server.fn;
    await mod.retryExposureEvents();

    expect(server.calls).toEqual([
      {
        path: "/api/participants/study-end-review-event",
        method: "POST",
        body: {
          anonymousId: "a1",
          participantToken: "tok",
          event: "modal_shown",
        },
      },
    ]);
    expect(await pending()).toEqual([]);
  });

  it("같은 틱에서는 세션을 먼저 보내고 그 세션의 확인 기록을 보낸다", async () => {
    const mod = await loadBackground({
      ...BASE,
      sessions: [
        {
          sessionId: "s1",
          startTime: new Date(2026, 0, 10, 11, 50).toISOString(),
          endTime: FIXED_NOW.toISOString(),
          syncedToServer: false,
          videos: [{ videoId: "v1", title: "노래 모음" }],
        },
      ],
      pendingExposureEvents: [confirmItem],
    });
    // 세션 저장이 끝나기 전에 온 확인 기록은 실제 서버처럼 404로 답한다
    let sessionStored = false;
    const paths = [];
    global.fetch = vi.fn(async (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === "/api/sessions") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        sessionStored = true;
      }
      const status =
        path.endsWith("/feedback-confirmed") && !sessionStored ? 404 : 200;
      return {
        ok: status < 300,
        status,
        json: async () => ({ success: status < 300, data: null }),
      };
    });

    const tick = mod.runServerTasks();
    await vi.advanceTimersByTimeAsync(200);
    await tick;

    expect(paths.indexOf("/api/sessions")).toBeGreaterThanOrEqual(0);
    expect(paths.indexOf("/api/sessions")).toBeLessThan(
      paths.indexOf("/api/sessions/s1/feedback-confirmed"),
    );
    expect(paths.filter((p) => p.endsWith("/feedback-confirmed"))).toHaveLength(
      1,
    );
    expect(await pending()).toEqual([]);
  });

  it("실험군의 종료 이벤트는 큐에 넣지 않고 null을 돌려 팝업이 지금처럼 처리하게 한다", async () => {
    await loadBackground();
    const server = serverFetch();
    global.fetch = server.fn;

    const { sendResponse } = handOff({
      kind: "study_end",
      event: "modal_shown",
    });
    await flush();

    expect(sendResponse).toHaveBeenCalledWith(null);
    expect(server.calls).toEqual([]);
    expect(await pending()).toEqual([]);
  });

  it.each([
    ["알 수 없는 종류", { kind: "other", sessionId: "s1" }],
    ["세션 id가 없는 확인 기록", { kind: "feedback_confirmed" }],
    ["허용되지 않은 종료 이벤트", { kind: "study_end", event: "other" }],
  ])("%s는 큐에 넣지 않는다", async (_label, event) => {
    await loadBackground({ ...BASE, group: "CON" });
    global.fetch = serverFetch().fn;

    const { sendResponse } = handOff(event);
    await flush();

    expect(sendResponse).toHaveBeenCalledWith(null);
    expect(await pending()).toEqual([]);
  });

  it("큐에 저장하지 못하면 null을 돌려 팝업이 직접 보내게 한다", async () => {
    await loadBackground();
    const set = global.chrome.storage.local.set;
    global.chrome.storage.local.set = async (obj) => {
      if ("pendingExposureEvents" in obj) throw new Error("QUOTA_BYTES");
      return set(obj);
    };
    global.fetch = serverFetch().fn;

    const { sendResponse } = handOff({
      kind: "feedback_confirmed",
      sessionId: "s1",
    });
    await flush();

    expect(sendResponse).toHaveBeenCalledWith(null);
  });
});

// 연구자가 TEST 계정에서 "↩ 온보딩"으로 초기화한 뒤 다른 참여자로 들어가면 anonymousId가 바뀐다.
describe("다른 참여자가 기록한 기록 — 영상·시청 시간·세션 큐는 보내지 않고 뺀다", () => {
  const BASE = {
    anonymousId: "a1",
    participantToken: "tok",
    participantSynced: true,
    group: "EXP",
    installDate: ACTIVE_INSTALL_DATE,
  };

  async function loadBackground(storage) {
    global.chrome = createChromeMock();
    await global.chrome.storage.local.set(storage);
    vi.resetModules();
    return import("../background.js");
  }

  function serverFetch() {
    const calls = [];
    const fn = vi.fn(async (url, options = {}) => {
      calls.push({
        path: new URL(String(url)).pathname,
        method: options.method,
        body: JSON.parse(options.body),
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { categoryDistribution: { 음악: 1 }, entropy: 0 },
        }),
      };
    });
    return { fn, calls };
  }

  it("영상 기록: 다른 참여자의 미전송 기록은 다음 틱에도 보내지 않고, 지금 참여자 기록은 보낸다", async () => {
    const mod = await loadBackground({
      ...BASE,
      video__s1__e1: {
        videoId: "v1",
        watchedAt: "2026-01-10T11:00:00Z",
        eventId: "e1",
        sent: false,
        anonymousId: "a-old",
      },
      video__s2__e2: {
        videoId: "v2",
        watchedAt: "2026-01-10T11:05:00Z",
        eventId: "e2",
        sent: false,
        anonymousId: "a1",
      },
      sessions: [
        {
          sessionId: "s0",
          videos: [
            {
              videoId: "v0",
              watchedAt: "2026-01-10T10:00:00Z",
              eventId: "e0",
              sent: false,
              anonymousId: "a-old",
            },
          ],
        },
      ],
    });
    const server = serverFetch();
    global.fetch = server.fn;

    await mod.retryUnsentVideoEvents();
    await mod.retryUnsentVideoEvents();

    expect(
      server.calls.map((c) => [c.body.eventId, c.body.anonymousId]),
    ).toEqual([["e2", "a1"]]);
  });

  it("시청 시간: 다른 참여자의 시청 시간과 체크포인트는 다음 틱에도 보내지 않고, 지금 참여자 것은 보낸다", async () => {
    const mod = await loadBackground({
      ...BASE,
      video__s1__e1: {
        videoId: "v1",
        eventId: "e1",
        sent: true,
        watchedSeconds: 42,
        playbackRate: 1,
        wasBackgrounded: 0,
        watchStatsSent: false,
        anonymousId: "a-old",
      },
      // 최종값 없이 오래된 체크포인트만 남은 기록
      video__s1__e3: {
        videoId: "v3",
        eventId: "e3",
        sent: true,
        anonymousId: "a-old",
      },
      watchcp__e3: {
        sessionId: "s1",
        eventId: "e3",
        watchedSeconds: 30,
        playbackRate: 1,
        wasBackgrounded: 0,
        at: FIXED_NOW.getTime() - 5 * 60 * 1000,
      },
      video__s2__e2: {
        videoId: "v2",
        eventId: "e2",
        sent: true,
        watchedSeconds: 10,
        playbackRate: 1,
        wasBackgrounded: 0,
        watchStatsSent: false,
        anonymousId: "a1",
      },
    });
    const server = serverFetch();
    global.fetch = server.fn;

    await mod.retryUnsentWatchStats();
    await mod.retryUnsentWatchStats();

    expect(server.calls.map((c) => [c.path, c.body.anonymousId])).toEqual([
      ["/api/video-events/e2", "a1"],
    ]);
  });

  it("세션: 재시도 큐는 다른 참여자의 세션을 다음 틱에도 보내지 않고, 지금 참여자 세션은 보낸다", async () => {
    const mod = await loadBackground({
      ...BASE,
      sessions: [
        {
          sessionId: "s-old",
          anonymousId: "a-old",
          videos: [{ videoId: "v1" }],
          syncedToServer: false,
        },
        {
          sessionId: "s-new",
          anonymousId: "a1",
          videos: [{ videoId: "v2" }],
          syncedToServer: false,
        },
      ],
    });
    const server = serverFetch();
    global.fetch = server.fn;

    await mod.retryUnsyncedSessions();
    await mod.retryUnsyncedSessions();

    expect(
      server.calls.map((c) => [c.body.sessionId, c.body.anonymousId]),
    ).toEqual([["s-new", "a1"]]);
  });

  it("세션: 닫으면서 바로 보낼 때도 다른 참여자가 남긴 세션은 보내지 않는다", async () => {
    const minutesAgo = (m) =>
      new Date(FIXED_NOW.getTime() - m * 60000).toISOString();
    const newWatchedAt = minutesAgo(11);
    await loadBackground({
      ...BASE,
      currentSession: {
        sessionId: "new",
        startTime: newWatchedAt,
        anonymousId: "a1",
      },
      lastWatchedAt: newWatchedAt,
      // 신원이 바뀌기 전 참여자가 남긴, 아직 닫히지 않은 기록
      video__old__e1: {
        videoId: "v1",
        watchedAt: "2026-01-08T10:00:00.000Z",
        eventId: "e1",
        sent: true,
        anonymousId: "a-old",
      },
      video__new__e2: {
        videoId: "v2",
        watchedAt: newWatchedAt,
        eventId: "e2",
        sent: true,
        anonymousId: "a1",
      },
    });
    const server = serverFetch();
    global.fetch = server.fn;

    const onAlarm = global.chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    onAlarm({ name: "SESSION_TIMEOUT_CHECK" });
    await vi.waitFor(async () => {
      const { sessions } = await global.chrome.storage.local.get("sessions");
      expect(sessions?.find((s) => s.sessionId === "new")?.syncedToServer).toBe(
        true,
      );
    });

    expect(
      server.calls
        .filter((c) => c.path === "/api/sessions")
        .map((c) => c.body.sessionId),
    ).toEqual(["new"]);
  });
});
