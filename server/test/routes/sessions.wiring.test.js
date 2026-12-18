process.env.TZ = "Asia/Seoul";

import {
  describe,
  it,
  expect,
  beforeEach,
  afterAll,
  afterEach,
  vi,
} from "vitest";
import request from "supertest";
import express from "express";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 세션 라우트의 응답 코드·참여자 확인·소유권은 이 파일에서 실제 server/routes/sessions.js를
// 그대로 불러와 검증한다. 저장 함수(insertSession·recordFeedbackTimestamp)의 값 변환과
// 분기는 sessions-store.test.js가 함수를 직접 불러 본다.
// server/db.js는 모듈 최상단에서 실제 암호화 DB를 열기 때문에 DB_PATH를 임시 파일로
// 바꿔 둔다. 운영 DB 파일을 열 위험 없이 실제 sessions.js를 그대로 require할 수 있다.
const require = createRequire(import.meta.url);
const TEST_DB_PATH = path.join(
  os.tmpdir(),
  `viewlens-sessions-wiring-${process.pid}.db`,
);
fs.rmSync(TEST_DB_PATH, { force: true });
process.env.DB_ENCRYPTION_KEY = "vitest-in-memory-only";
process.env.DB_PATH = TEST_DB_PATH;

const { db, initializeDB } = require("../../db.js");
initializeDB();

const { errorHandler } = require("../../middleware/responseHandler.js");
const sessionsRouter = require("../../routes/sessions.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", sessionsRouter);
  app.use(errorHandler);
  return app;
}

const app = buildApp();

afterAll(() => {
  db.close();
  fs.rmSync(TEST_DB_PATH, { force: true });
});

beforeEach(() => {
  db.exec("DELETE FROM sessions");
  // basePayload()의 anonymousId("wiring-user")가 등록된 참여자여야 이 파일의 대부분의
  // 테스트가 통과한다(참여자 존재 확인이 추가됨). "오늘 누적 리뷰" describe의 afterEach가
  // participants를 통째로 지우므로, 매 테스트 전에 멱등하게 다시 넣어준다.
  db.prepare(
    `INSERT OR IGNORE INTO participants (anonymousId, group_code, installDate)
     VALUES ('wiring-user', 'EXP', '2020-01-01T00:00:00+09:00')`,
  ).run();
});

// "오늘" 리뷰는 세션이 아니라 영상 기록(video_events)에서 집계한다. 운영에서는 확장이 영상을
// 볼 때마다 /api/video-events로 먼저 보내므로, 오늘 리뷰를 검증하는 테스트는 세션 저장 전에
// 그 세션에서 본 영상 기록을 넣는다.
function insertTodayVideos(anonymousId, sessionId, videoIds = ["v1", "v2"]) {
  const watchedAt = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO video_events (eventId, anonymousId, videoId, title, watchedAt, sessionId, watchedSeconds)
     VALUES (?, ?, ?, ?, ?, ?, 300)`,
  );
  videoIds.forEach((videoId, i) =>
    insert.run(
      `${sessionId}-e${i}`,
      anonymousId,
      videoId,
      videoId,
      watchedAt,
      sessionId,
    ),
  );
}

function basePayload(overrides = {}) {
  return {
    anonymousId: "wiring-user",
    sessionId: "wiring-s1",
    startTime: "2026-08-13T09:00:00+09:00",
    endTime: "2026-08-13T09:10:00+09:00",
    videoCount: 2,
    videoIds: ["v1", "v2"],
    ...overrides,
  };
}

// when에 맞는 쓰기만 실패시키고 run을 실행한다. 서버 파일은 Node require로 불러와 vi.mock이 닿지 않아 DB에서 오류를 낸다
async function withFailingWrite(when, run) {
  db.exec(
    `CREATE TEMP TRIGGER vitest_fail_write ${when} BEGIN SELECT RAISE(ABORT, 'injected'); END`,
  );
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await run();
    return { res, logs: errorSpy.mock.calls.map((args) => args.join(" ")) };
  } finally {
    db.exec("DROP TRIGGER IF EXISTS temp.vitest_fail_write");
    errorSpy.mockRestore();
  }
}

describe("실제 server/routes/sessions.js 라우터 배선", () => {
  it("POST /api/sessions — 파일을 그대로 로드해도 정상 저장된다", async () => {
    const res = await request(app).post("/api/sessions").send(basePayload());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("wiring-s1");
    expect(row.anonymousId).toBe("wiring-user");
  });

  it("POST /api/sessions — startTime/endTime은 UTC ISO로 정규화해 저장한다", async () => {
    const res = await request(app).post("/api/sessions").send(basePayload());
    expect(res.status).toBe(200);

    const row = db
      .prepare("SELECT startTime, endTime FROM sessions WHERE sessionId = ?")
      .get("wiring-s1");
    expect(row).toEqual({
      startTime: "2026-08-13T00:00:00.000Z",
      endTime: "2026-08-13T00:10:00.000Z",
    });
  });

  it("POST /api/sessions — 시간대 없는 startTime은 400이고 저장하지 않는다", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .send(basePayload({ startTime: "2026-08-13T09:00:00" }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: "INVALID_FIELD_VALUE",
      detail: "startTime",
    });
    expect(db.prepare("SELECT COUNT(*) AS c FROM sessions").get().c).toBe(0);
  });

  it("POST /api/sessions — 필수 필드 누락 시 400 (validateSession이 실제로 연결돼 있는지)", async () => {
    const payload = basePayload();
    delete payload.anonymousId;

    const res = await request(app).post("/api/sessions").send(payload);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("MISSING_REQUIRED_FIELD");
    expect(db.prepare("SELECT COUNT(*) AS c FROM sessions").get().c).toBe(0);
  });

  it("POST /api/sessions — 중복 sessionId는 409이지만, 최초 요청 때 이미 저장된 categoryDistribution/entropy를 응답에 함께 돌려준다", async () => {
    const first = await request(app).post("/api/sessions").send(basePayload());
    const res = await request(app).post("/api/sessions").send(basePayload());

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("DUPLICATE_SESSION");
    expect(res.body.data.categoryDistribution).toEqual(
      first.body.data.categoryDistribution,
    );
    expect(res.body.data.entropy).toBe(first.body.data.entropy);
  });

  describe("다른 참여자가 같은 sessionId로 보내면", () => {
    beforeEach(() => {
      db.prepare(
        `INSERT OR IGNORE INTO participants (anonymousId, group_code, installDate)
         VALUES ('other-user', 'EXP', '2020-01-01T00:00:00+09:00')`,
      ).run();
    });

    it("409가 아니라 400(SESSION_ID_CONFLICT)이고 앞 참여자의 분포를 돌려주지 않으며 뒤 참여자의 행은 생기지 않는다", async () => {
      await request(app).post("/api/sessions").send(basePayload());
      const res = await request(app)
        .post("/api/sessions")
        .send(basePayload({ anonymousId: "other-user" }));

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("SESSION_ID_CONFLICT");
      expect(res.body).not.toHaveProperty("data");
      expect(
        db
          .prepare("SELECT anonymousId FROM sessions WHERE sessionId = ?")
          .all("wiring-s1"),
      ).toEqual([{ anonymousId: "wiring-user" }]);
    });

    it("앞 참여자의 분포가 비어 있어도 뒤 참여자의 계산값으로 덮어쓰지 않는다", async () => {
      const videoIds = ["conflict-v1", "conflict-v2"];
      await request(app).post("/api/sessions").send(basePayload({ videoIds }));
      db.prepare(
        `UPDATE sessions SET categoryDistribution = NULL, entropy = NULL,
           weightedCategoryDistribution = NULL, weightedEntropy = NULL, validVideoCount = NULL
         WHERE sessionId = ?`,
      ).run("wiring-s1");
      // 뒤 참여자 요청에서는 분포가 계산되게 해, 고치기 전의 보정 UPDATE 경로를 탄다
      db.prepare(
        `INSERT INTO video_metadata (videoId, categoryId, title)
         VALUES ('conflict-v1', '20', 'v1'), ('conflict-v2', '20', 'v2')`,
      ).run();

      let res;
      try {
        res = await request(app)
          .post("/api/sessions")
          .send(basePayload({ anonymousId: "other-user", videoIds }));
      } finally {
        db.prepare(
          "DELETE FROM video_metadata WHERE videoId IN ('conflict-v1', 'conflict-v2')",
        ).run();
      }

      expect(
        db
          .prepare(
            `SELECT categoryDistribution, entropy, weightedCategoryDistribution, weightedEntropy, validVideoCount
             FROM sessions WHERE sessionId = ?`,
          )
          .get("wiring-s1"),
      ).toEqual({
        categoryDistribution: null,
        entropy: null,
        weightedCategoryDistribution: null,
        weightedEntropy: null,
        validVideoCount: null,
      });
      expect(res.status).toBe(400);
    });
  });

  it("POST /api/sessions — 영상 3000개(상한) 세션은 저장되고 3001개는 400이다", async () => {
    const ids = (n) => Array.from({ length: n }, (_, i) => `v${i}`);
    const ok = await request(app)
      .post("/api/sessions")
      .send(basePayload({ videoCount: 3000, videoIds: ids(3000) }));
    expect(ok.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS c FROM sessions").get().c).toBe(1);

    const over = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "wiring-over",
          videoCount: 3001,
          videoIds: ids(3001),
        }),
      );
    expect(over.status).toBe(400);
    expect(over.body).toMatchObject({
      code: "TOO_MANY_VIDEO_IDS",
      detail: "videoIds",
    });
    expect(db.prepare("SELECT COUNT(*) AS c FROM sessions").get().c).toBe(1);
  });

  // 확장은 409면 저장된 것으로 확정해 다시 보내지 않는다
  it("POST /api/sessions — 중복이 아닌 DB 오류는 409가 아니라 500이라 확장이 다음에 다시 보낸다", async () => {
    const { res, logs } = await withFailingWrite(
      "BEFORE INSERT ON sessions",
      () => request(app).post("/api/sessions").send(basePayload()),
    );

    expect(res.status).toBe(500);
    expect(res.body.code).not.toBe("DUPLICATE_SESSION");
    expect(logs).toContainEqual(
      expect.stringMatching(/^\[Error\] .*: injected/),
    );
    expect(db.prepare("SELECT COUNT(*) AS c FROM sessions").get().c).toBe(0);
  });

  it("POST /api/sessions — 프로덕션에서 DB 오류로 500이면 응답에 SQLite 원문이 없고 로그에만 남는다", async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const { res, logs } = await withFailingWrite(
        "BEFORE INSERT ON sessions",
        () => request(app).post("/api/sessions").send(basePayload()),
      );

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        success: false,
        message: "서버 오류가 발생했습니다.",
        code: "INTERNAL_SERVER_ERROR",
        detail: null,
      });
      expect(logs).toContainEqual(
        expect.stringMatching(/^\[Error\] .*: injected/),
      );
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("PATCH /api/sessions/:sessionId/feedback-viewed — 실제 파일에 라우트가 등록돼 응답한다", async () => {
    await request(app).post("/api/sessions").send(basePayload());
    const res = await request(app)
      .patch("/api/sessions/wiring-s1/feedback-viewed")
      .send({ anonymousId: "wiring-user" });

    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("wiring-s1");
    expect(row.feedbackViewedAt).not.toBeNull();
  });

  it("PATCH /api/sessions/:sessionId/feedback-confirmed — 실제 파일에 라우트가 등록돼 응답한다", async () => {
    await request(app).post("/api/sessions").send(basePayload());
    const res = await request(app)
      .patch("/api/sessions/wiring-s1/feedback-confirmed")
      .send({ anonymousId: "wiring-user" });

    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("wiring-s1");
    expect(row.feedbackConfirmedAt).not.toBeNull();
  });

  it.each([
    ["feedback-viewed", "feedbackViewedAt"],
    ["feedback-confirmed", "feedbackConfirmedAt"],
  ])(
    "PATCH /api/sessions/:sessionId/%s — 등록된 다른 참여자가 보내면 404이고 시각을 남기지 않는다",
    async (route, column) => {
      db.prepare(
        `INSERT OR IGNORE INTO participants (anonymousId, group_code, installDate)
         VALUES ('other-user', 'EXP', '2020-01-01T00:00:00+09:00')`,
      ).run();
      await request(app).post("/api/sessions").send(basePayload());
      const res = await request(app)
        .patch(`/api/sessions/wiring-s1/${route}`)
        .send({ anonymousId: "other-user" });

      expect(res.status).toBe(404);
      // 미들웨어의 404(등록되지 않은 참여자)가 아니라 핸들러의 404다
      expect(res.body.message).toBe("세션을 찾을 수 없습니다.");
      expect(
        db
          .prepare(`SELECT ${column} AS at FROM sessions WHERE sessionId = ?`)
          .get("wiring-s1").at,
      ).toBeNull();
    },
  );

  // 참여자 확인 미들웨어가 이 라우트에 걸려 있어야 나는 응답이다
  it.each(["feedback-viewed", "feedback-confirmed"])(
    "PATCH /api/sessions/:sessionId/%s — anonymousId가 없으면 400이다",
    async (route) => {
      await request(app).post("/api/sessions").send(basePayload());
      const res = await request(app)
        .patch(`/api/sessions/wiring-s1/${route}`)
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("MISSING_REQUIRED_FIELD");
    },
  );

  it.each(["feedback-viewed", "feedback-confirmed"])(
    "PATCH /api/sessions/:sessionId/%s — 등록된 참여자라도 세션이 없으면 404다",
    async (route) => {
      const res = await request(app)
        .patch(`/api/sessions/no-such-session/${route}`)
        .send({ anonymousId: "wiring-user" });

      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
      expect(res.body.message).toBe("세션을 찾을 수 없습니다.");
    },
  );

  it.each([
    ["feedback-viewed", "feedbackViewedAt"],
    ["feedback-confirmed", "feedbackConfirmedAt"],
  ])(
    "PATCH /api/sessions/:sessionId/%s — 이미 기록된 시각은 다시 보내도 덮어쓰지 않는다",
    async (route, column) => {
      await request(app).post("/api/sessions").send(basePayload());
      const earlier = "2026-08-13T00:20:00.000Z";
      db.prepare(`UPDATE sessions SET ${column} = ? WHERE sessionId = ?`).run(
        earlier,
        "wiring-s1",
      );

      const res = await request(app)
        .patch(`/api/sessions/wiring-s1/${route}`)
        .send({ anonymousId: "wiring-user" });

      expect(res.status).toBe(200);
      expect(
        db
          .prepare(`SELECT ${column} AS at FROM sessions WHERE sessionId = ?`)
          .get("wiring-s1").at,
      ).toBe(earlier);
    },
  );

  it("등록되지 않은 경로는 404 — 예기치 않은 라우트가 실수로 노출되지 않았는지 확인", async () => {
    const res = await request(app).get("/api/sessions/wiring-s1/no-such-route");
    expect(res.status).toBe(404);
  });
});

// YouTube API 실패로 categoryId를 확인 못 했을 때 {}·0(확정된 빈 값)
// 대신 null(미확정)을 저장하고, 원인이 해소된 뒤 재시도(409 경로)에서 실제로 갱신되는지 검증
describe("POST /api/sessions — 확장 버전 기록", () => {
  function storedVersion() {
    return db
      .prepare("SELECT extensionVersion FROM sessions WHERE sessionId = ?")
      .get("wiring-s1").extensionVersion;
  }

  it("X-Extension-Version 헤더의 버전을 저장한다", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .set("X-Extension-Version", "3.4.0")
      .send(basePayload());
    expect(res.status).toBe(200);
    expect(storedVersion()).toBe("3.4.0");
  });

  it("헤더가 없거나 형식이 틀리면 세션은 저장하고 버전은 null로 둔다", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .set("X-Extension-Version", "3.4.0-beta")
      .send(basePayload({ extensionVersion: "9.9.9" }));
    expect(res.status).toBe(200);
    expect(storedVersion()).toBeNull();
  });

  it("업데이트된 확장이 같은 세션을 다시 보내도(409) 처음 도착한 버전을 유지한다", async () => {
    await request(app)
      .post("/api/sessions")
      .set("X-Extension-Version", "3.3.1")
      .send(basePayload());
    const res = await request(app)
      .post("/api/sessions")
      .set("X-Extension-Version", "3.4.0")
      .send(basePayload());
    expect(res.status).toBe(409);
    expect(storedVersion()).toBe("3.3.1");
  });
});

describe("POST /api/sessions — categoryDistribution 미확정(null) 처리 및 재시도 갱신", () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.YOUTUBE_API_KEY;

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.YOUTUBE_API_KEY = originalApiKey;
  });

  it("YOUTUBE_API_KEY가 없으면 categoryDistribution/entropy를 {}·0이 아니라 null로 저장한다", async () => {
    delete process.env.YOUTUBE_API_KEY;
    global.fetch = vi.fn(); // ensureVideoMetadata가 apiKey 없어 no-op

    const res = await request(app)
      .post("/api/sessions")
      .send(basePayload({ sessionId: "null-analysis-s1" }));

    expect(res.status).toBe(200);
    expect(res.body.data.categoryDistribution).toBeNull();
    expect(res.body.data.entropy).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();

    const row = db
      .prepare(
        "SELECT categoryDistribution, entropy FROM sessions WHERE sessionId = ?",
      )
      .get("null-analysis-s1");
    expect(row.categoryDistribution).toBeNull();
    expect(row.entropy).toBeNull();
  });

  it("최초 시도가 미확정(null)으로 저장된 뒤, 재시도 시 API가 정상 응답하면 저장된 값을 갱신한다", async () => {
    delete process.env.YOUTUBE_API_KEY;
    const payload = basePayload({ sessionId: "heals-on-retry-s1" });

    const first = await request(app).post("/api/sessions").send(payload);
    expect(first.body.data.categoryDistribution).toBeNull();

    // 원인(API 키 미설정)이 해소됐다고 가정. 정상 응답한다.
    process.env.YOUTUBE_API_KEY = "now-configured";
    global.fetch = vi.fn((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/videos")) {
        const ids = parsed.searchParams.get("id").split(",");
        return Promise.resolve({
          ok: true,
          json: async () => ({
            items: ids.map((id) => ({
              id,
              snippet: { categoryId: "20", title: id },
            })),
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
    });

    const retry = await request(app).post("/api/sessions").send(payload);
    expect(retry.status).toBe(409);
    expect(retry.body.data.categoryDistribution).toEqual({ 게임: 1 });
    expect(retry.body.data.entropy).toBe(0);

    const row = db
      .prepare(
        "SELECT categoryDistribution, entropy FROM sessions WHERE sessionId = ?",
      )
      .get("heals-on-retry-s1");
    expect(JSON.parse(row.categoryDistribution)).toEqual({ 게임: 1 });
    expect(row.entropy).toBe(0);
  });
});

// 시청시간 원시 데이터 기반 노이즈 제거 + 시간 가중 보조 지표
describe("POST /api/sessions — 클릭성 이탈 필터링 및 시간 가중 entropy", () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.YOUTUBE_API_KEY;

  // 이 파일의 다른 describe들이 이미 "v1"/"v2"를 categoryId=20(게임)으로 캐싱해 뒀을 수
  // 있다(video_metadata는 sessions와 달리 테스트 사이에 초기화되지 않고, 한 번 캐싱되면
  // ensureVideoMetadata가 재조회하지 않는다 — 운영과 동일한 동작). 다른 describe와 절대
  // 겹치지 않는 전용 videoId(wt- 접두사)를 써서 캐시 오염을 원천 차단한다.
  beforeEach(() => {
    process.env.YOUTUBE_API_KEY = "wiring-test-key";
    // wt-game은 게임(20), wt-music은 음악(10) 카테고리로 응답한다.
    // wt-cap-*은 영상 길이(contentDetails.duration)도 함께, wt-nocat은 카테고리 없이 응답한다.
    global.fetch = vi.fn((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/videos")) {
        const ids = parsed.searchParams.get("id").split(",");
        const categoryById = {
          "wt-game": "20",
          "wt-music": "10",
          "wt-cap-game": "20",
          "wt-cap-music": "10",
        };
        const durationById = {
          "wt-cap-game": "PT10M",
          "wt-cap-music": "PT1M40S",
        };
        return Promise.resolve({
          ok: true,
          json: async () => ({
            items: ids.map((id) => ({
              id,
              snippet:
                id === "wt-nocat"
                  ? { title: id }
                  : { categoryId: categoryById[id] ?? "20", title: id },
              contentDetails: { duration: durationById[id] },
            })),
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.YOUTUBE_API_KEY = originalApiKey;
  });

  it("watchedSecondsList를 보내지 않으면(구버전 확장) 기존과 동일하게 모든 영상을 개수 기준으로 집계하고, weighted 계열은 null이다", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "legacy-no-watchtime",
          videoIds: ["wt-game"],
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.categoryDistribution).toEqual({ 게임: 1 });
    expect(res.body.data.entropy).toBe(0);

    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("legacy-no-watchtime");
    expect(row.validVideoCount).toBe(1);
    expect(row.weightedEntropy).toBeNull();
    expect(row.weightedCategoryDistribution).toBeNull();
  });

  it("30초 미만이고 재생 비율도 25% 미만인 영상(오클릭)은 카테고리 분포 계산에서 제외된다", async () => {
    // wt-game(게임)은 2초만 시청(오클릭), wt-music(음악)은 40초 시청(정상
    // wt-game이 걸러져 결과 분포는 음악 100%여야 한다.
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "misclick-filtered",
          videoIds: ["wt-game", "wt-music"],
          watchedSecondsList: [2, 40],
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.categoryDistribution).toEqual({ 음악: 1 });
    expect(res.body.data.entropy).toBe(0);

    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("misclick-filtered");
    expect(row.validVideoCount).toBe(1);
  });

  it("resumedFromIndexes로 이어진 기록은 한 시청으로 합쳐, 조각마다 20초여도 유효 영상 1건으로 센다", async () => {
    // wt-game을 20초 보고 멈췄다가 같은 세션에서 다시 20초 — 합치면 40초라 유효하다
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "resumed-in-session",
          videoIds: ["wt-game", "wt-music", "wt-game"],
          watchedSecondsList: [20, 40, 20],
          resumedFromIndexes: [null, null, 0],
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.categoryDistribution).toEqual({
      게임: 0.5,
      음악: 0.5,
    });
    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("resumed-in-session");
    expect(row.validVideoCount).toBe(2);
  });

  it("resumedFromIndexes가 앞 위치가 아닌 곳을 가리키면 400이고 저장하지 않는다", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "resumed-forward",
          videoIds: ["wt-game", "wt-game"],
          watchedSecondsList: [20, 20],
          resumedFromIndexes: [1, null],
        }),
      );

    expect(res.status).toBe(400);
    expect(
      db
        .prepare("SELECT COUNT(*) AS c FROM sessions WHERE sessionId = ?")
        .get("resumed-forward").c,
    ).toBe(0);
  });

  it("유효한 영상들에 한해 시청시간으로 가중한 weightedEntropy/weightedCategoryDistribution을 함께 저장한다", async () => {
    // 둘 다 유효(wt-game=40초, wt-music=120초)하지만 개수는 1:1, 시청시간은 40:120(1:3)
    // 개수 기준 entropy(균등, 1.0)와 시간 가중 entropy(비균등, 더 낮음)가 갈려야 한다.
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "weighted-entropy-s1",
          videoIds: ["wt-game", "wt-music"],
          watchedSecondsList: [40, 120],
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.entropy).toBe(1); // 개수 기준: 게임 50% / 음악 50%

    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("weighted-entropy-s1");
    expect(row.validVideoCount).toBe(2);
    expect(JSON.parse(row.weightedCategoryDistribution)).toEqual({
      게임: 0.25,
      음악: 0.75,
    });
    expect(row.weightedEntropy).toBeLessThan(1);
    expect(row.weightedEntropy).toBeGreaterThan(0);
  });

  // 코드리뷰 회귀: 검증기를 통과한(각각 유한한) watchedSeconds라도 개수가 많으면 그
  // 합계 자체가 부동소수점 오버플로로 Infinity가 될 수 있다 — 그 경우 예전 구현은
  // weightedCategoryDistribution/weightedEntropy가 NaN이 됐고, JSON.stringify가 그
  // NaN을 null로 저장해 데이터가 조용히 손상됐다.
  it("각 watchedSeconds는 유한해도 총합이 오버플로되는 규모(500개)에서도 weighted 계열이 NaN/null 없이 유한하게 계산된다", async () => {
    const videoIds = Array.from({ length: 500 }, (_, i) =>
      i % 2 === 0 ? "wt-game" : "wt-music",
    );
    // 500개를 그대로 더하면(4e310) 확실히 Infinity로 오버플로된다.
    const watchedSecondsList = videoIds.map(() => 8e307);

    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "overflow-guard-s1",
          videoIds,
          watchedSecondsList,
        }),
      );

    expect(res.status).toBe(200);

    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("overflow-guard-s1");
    expect(row.validVideoCount).toBe(500);
    expect(JSON.parse(row.weightedCategoryDistribution)).toEqual({
      게임: 0.5,
      음악: 0.5,
    });
    expect(row.weightedEntropy).toBe(1);
  });

  it("모든 영상이 오클릭으로 걸러지면 categoryDistribution은 빈 객체·entropy는 0, weighted 계열은 null이다", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "all-misclicks",
          videoIds: ["wt-game"],
          watchedSecondsList: [1],
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.categoryDistribution).toEqual({});
    expect(res.body.data.entropy).toBe(0);

    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("all-misclicks");
    expect(row.validVideoCount).toBe(0);
    expect(row.weightedEntropy).toBeNull();
  });

  // 잠자기·버퍼링 등으로 영상 길이보다 오래 본 것으로 기록된 값이 시간 가중 분포를 부풀리지 않게 한다
  it("영상 길이보다 오래 본 것으로 기록된 영상은 영상 길이만큼만 시청 시간으로 센다", async () => {
    // wt-cap-music(길이 100초)을 250초, wt-cap-game(길이 600초)을 100초 본 것으로 기록
    // 상한 없이 세면 음악 250 : 게임 100, 상한을 두면 100 : 100
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "watch-time-capped",
          videoIds: ["wt-cap-music", "wt-cap-game"],
          watchedSecondsList: [250, 100],
        }),
      );

    expect(res.status).toBe(200);

    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("watch-time-capped");
    expect(JSON.parse(row.weightedCategoryDistribution)).toEqual({
      게임: 0.5,
      음악: 0.5,
    });
    expect(row.weightedEntropy).toBe(1);
  });

  // 분포가 비어 있는데 다양성 0으로 저장하면 "한 분야만 봤다"와 구분되지 않는다
  it("시청 시간은 있지만 카테고리가 없는 영상뿐이면 weighted 계열은 0이 아니라 null이다", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "no-category-weighted",
          videoIds: ["wt-nocat"],
          watchedSecondsList: [120],
        }),
      );

    expect(res.status).toBe(200);

    const row = db
      .prepare("SELECT * FROM sessions WHERE sessionId = ?")
      .get("no-category-weighted");
    expect(row.validVideoCount).toBe(1);
    expect(JSON.parse(row.categoryDistribution)).toEqual({});
    expect(row.weightedCategoryDistribution).toBeNull();
    expect(row.weightedEntropy).toBeNull();
  });
});

// 세션 저장 직후 "오늘" 누적 리뷰를 서버가 직접 생성해 응답에 실어 보내는지(연구 무결성
// 점검 항목 1 후속 조치) — 자격 없는 그룹/시기에는 리뷰 텍스트 자체가 응답에 없어야 한다.
// TODAY_REVIEW_GEMINI_API_KEY를 설정하지 않았으므로 실제 Gemini 호출 없이 폴백만 사용된다.
// basePayload()의 endTime은 고정 과거 날짜라 "오늘" 집계 대상이 되지 않으므로, 이 describe의
// 테스트들은 endTime을 실행 시점의 실제 "지금"으로 덮어써야 한다.
//
// "오늘" 집계(aggregateTodayCumulative)는 categoryDistribution이 비어 있는 세션을 걸러낸다.
// categoryDistribution은 이제 서버가 video_metadata를 통해 계산하므로(전면 이관), 이 describe
// 안에서만 YOUTUBE_API_KEY와 global.fetch를 스텁해 v1/v2가 실제로 카테고리를 갖도록 만든다.
describe("POST /api/sessions — 오늘 누적 리뷰 생성·자격 게이팅", () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.YOUTUBE_API_KEY;

  beforeEach(() => {
    process.env.YOUTUBE_API_KEY = "wiring-test-key";
    global.fetch = vi.fn((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/videos")) {
        const ids = parsed.searchParams.get("id").split(",");
        return Promise.resolve({
          ok: true,
          json: async () => ({
            items: ids.map((id) => ({
              id,
              snippet: { categoryId: "20", title: id },
            })),
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
    });
  });

  afterEach(() => {
    db.exec("DELETE FROM participants");
    db.exec("DELETE FROM video_events");
    global.fetch = originalFetch;
    process.env.YOUTUBE_API_KEY = originalApiKey;
  });

  it("자격 있는 EXP(베이스라인 이후)는 응답에 오늘 리뷰가 실린다", async () => {
    db.prepare(
      "INSERT INTO participants (anonymousId, group_code, installDate) VALUES (?, ?, ?)",
    ).run("exp-eligible", "EXP", "2020-01-01T00:00:00+09:00");
    insertTodayVideos("exp-eligible", "exp-eligible-s1");

    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          anonymousId: "exp-eligible",
          sessionId: "exp-eligible-s1",
          endTime: new Date().toISOString(),
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.todayReview).not.toBeNull();
    expect(typeof res.body.data.todayReview.review).toBe("string");
    expect(res.body.data.todayReview.review.length).toBeGreaterThan(0);
  });

  it("응답의 오늘 리뷰에는 화면이 쓰는 다섯 칸만 실리고 LLM 상태·프롬프트 버전 같은 운영 값은 빠진다", async () => {
    db.prepare(
      "INSERT INTO participants (anonymousId, group_code, installDate) VALUES (?, ?, ?)",
    ).run("exp-fields", "EXP", "2020-01-01T00:00:00+09:00");
    insertTodayVideos("exp-fields", "exp-fields-s1");

    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          anonymousId: "exp-fields",
          sessionId: "exp-fields-s1",
          endTime: new Date().toISOString(),
        }),
      );

    expect(res.status).toBe(200);
    const stored = db
      .prepare(
        "SELECT reviewDate, review, reviewTopic, source, generatedAt FROM today_reviews WHERE anonymousId = ?",
      )
      .get("exp-fields");
    expect(res.body.data.todayReview).toEqual(stored);
    // 응답에서 빠진 운영 값은 세션 행에는 그대로 남는다
    expect(
      db
        .prepare(
          "SELECT llmStatus, promptVersion FROM sessions WHERE sessionId = ?",
        )
        .get("exp-fields-s1"),
    ).toEqual({
      llmStatus: expect.any(String),
      promptVersion: expect.any(String),
    });
  });

  it("EXP라도 베이스라인 기간 중이면 응답에 오늘 리뷰가 없다(텍스트 자체가 안 실림)", async () => {
    db.prepare(
      "INSERT INTO participants (anonymousId, group_code, installDate) VALUES (?, ?, ?)",
    ).run("exp-baseline", "EXP", new Date().toISOString());
    insertTodayVideos("exp-baseline", "exp-baseline-s1");

    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          anonymousId: "exp-baseline",
          sessionId: "exp-baseline-s1",
          endTime: new Date().toISOString(),
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.todayReview).toBeNull();

    // 자격이 없을 뿐, 서버 DB에는 여전히 생성·저장은 되어 있어야 한다(항상 생성, 응답만 게이팅).
    const row = db
      .prepare("SELECT * FROM today_reviews WHERE anonymousId = ?")
      .get("exp-baseline");
    expect(row).not.toBeUndefined();
    expect(row.review).not.toBeNull();
  });

  it("연구종료 코드 검증 전인 CON은 응답에 오늘 리뷰가 없다", async () => {
    db.prepare(
      "INSERT INTO participants (anonymousId, group_code, installDate) VALUES (?, ?, ?)",
    ).run("con-unverified", "CON", "2020-01-01T00:00:00+09:00");
    insertTodayVideos("con-unverified", "con-unverified-s1");

    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          anonymousId: "con-unverified",
          sessionId: "con-unverified-s1",
          endTime: new Date().toISOString(),
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.todayReview).toBeNull();
  });

  it("참여자 등록이 없는 anonymousId(온보딩 전 등)는 세션 저장을 거부한다(날조된 참여자 방지)", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          anonymousId: "unregistered-user",
          sessionId: "unregistered-s1",
        }),
      );

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("NOT_FOUND");
    expect(
      db
        .prepare("SELECT COUNT(*) AS c FROM sessions WHERE sessionId = ?")
        .get("unregistered-s1").c,
    ).toBe(0);
  });
});

describe("POST /api/sessions — 오늘 리뷰 생성 결과를 세션 행에 기록", () => {
  const originalFetch = global.fetch;
  const originalYoutubeKey = process.env.YOUTUBE_API_KEY;
  const originalGeminiKey = process.env.TODAY_REVIEW_GEMINI_API_KEY;
  let geminiResponses;

  function geminiOk(topic, feedback) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: { parts: [{ text: JSON.stringify({ topic, feedback }) }] },
          },
        ],
      }),
    };
  }

  beforeEach(() => {
    process.env.YOUTUBE_API_KEY = "wiring-test-key";
    process.env.TODAY_REVIEW_GEMINI_API_KEY = "wiring-gemini-key";
    geminiResponses = [];
    global.fetch = vi.fn((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/videos")) {
        const ids = parsed.searchParams.get("id").split(",");
        return Promise.resolve({
          ok: true,
          json: async () => ({
            items: ids.map((id) => ({
              id,
              snippet: { categoryId: "20", title: id },
            })),
          }),
        });
      }
      if (parsed.hostname === "generativelanguage.googleapis.com") {
        return Promise.resolve(geminiResponses.shift());
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
    });
  });

  afterEach(() => {
    db.exec("DELETE FROM today_reviews");
    db.exec("DELETE FROM video_events");
    global.fetch = originalFetch;
    process.env.YOUTUBE_API_KEY = originalYoutubeKey;
    process.env.TODAY_REVIEW_GEMINI_API_KEY = originalGeminiKey;
  });

  function sessionRow(sessionId) {
    return db
      .prepare(
        `SELECT llmStatus, failureReason, httpStatus, timedOut, geminiMs,
                review, reviewTopic, source, promptVersion
         FROM sessions WHERE sessionId = ?`,
      )
      .get(sessionId);
  }

  it("같은 날 두 세션의 성공·폴백이 각자의 행에 남는다(today_reviews는 최신본만)", async () => {
    geminiResponses.push(
      { ok: false, status: 429, text: async () => "quota" },
      geminiOk("게임", "오늘은 게임 영상을 주로 보셨네요."),
    );
    const endTime = new Date().toISOString();
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      insertTodayVideos("wiring-user", "rec-s1");
      await request(app)
        .post("/api/sessions")
        .send(basePayload({ sessionId: "rec-s1", endTime }));
      insertTodayVideos("wiring-user", "rec-s2");
      await request(app)
        .post("/api/sessions")
        .send(basePayload({ sessionId: "rec-s2", endTime }));
    } finally {
      vi.restoreAllMocks();
    }

    expect(sessionRow("rec-s1")).toMatchObject({
      llmStatus: "fallback",
      failureReason: "http_error",
      httpStatus: 429,
      source: "fallback",
    });
    expect(sessionRow("rec-s1").review).toEqual(expect.any(String));
    expect(sessionRow("rec-s2")).toMatchObject({
      llmStatus: "success",
      failureReason: null,
      httpStatus: null,
      source: "llm",
      review: "오늘은 게임 영상을 주로 보셨네요.",
      reviewTopic: "게임",
    });
    expect(sessionRow("rec-s2").geminiMs).toEqual(expect.any(Number));
    expect(sessionRow("rec-s2").promptVersion).toEqual(expect.any(String));

    const latest = db
      .prepare("SELECT llmStatus FROM today_reviews WHERE anonymousId = ?")
      .get("wiring-user");
    expect(latest.llmStatus).toBe("success");
  });

  // 늦게 온 세션 행이 실제로 그 리뷰를 전달한 세션이다(팝업 잠금 판정이 이 행을 쓴다)
  it("세션 날짜가 도착한 날보다 이른 늦게 온 세션도 세션 행의 리뷰는 그대로 두고, 이력에 그 sessionId로 오늘 리뷰를 남긴다", async () => {
    geminiResponses.push(geminiOk("게임", "오늘은 게임 영상을 보셨네요."));
    insertTodayVideos("wiring-user", "late-s1");

    // basePayload의 시작·종료 시각(2026-08-13)은 도착한 날보다 이르다
    const res = await request(app)
      .post("/api/sessions")
      .send(basePayload({ sessionId: "late-s1" }));

    expect(res.status).toBe(200);
    const latest = db
      .prepare("SELECT reviewDate FROM today_reviews WHERE anonymousId = ?")
      .get("wiring-user");
    expect(
      db
        .prepare(
          "SELECT reviewDate, review FROM today_review_versions WHERE sessionId = ?",
        )
        .all("late-s1"),
    ).toEqual([
      {
        reviewDate: latest.reviewDate,
        review: "오늘은 게임 영상을 보셨네요.",
      },
    ]);
    expect(sessionRow("late-s1").review).toBe("오늘은 게임 영상을 보셨네요.");
  });

  function notifiedAt(sessionId) {
    return db
      .prepare("SELECT feedbackNotifiedAt FROM sessions WHERE sessionId = ?")
      .get(sessionId).feedbackNotifiedAt;
  }

  function geminiCallCount() {
    return global.fetch.mock.calls.filter(
      ([url]) => new URL(url).hostname === "generativelanguage.googleapis.com",
    ).length;
  }

  it("유효 시청 영상이 늘지 않은 세션은 리뷰를 다시 만들지 않고, 응답에 리뷰가 없으며 알림 시각을 비운다", async () => {
    geminiResponses.push(geminiOk("게임", "오늘은 게임 영상을 보셨네요."));
    const endTime = new Date().toISOString();
    const sentNotifiedAt = new Date().toISOString();

    insertTodayVideos("wiring-user", "skip-s1");
    const first = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "skip-s1",
          endTime,
          feedbackNotifiedAt: sentNotifiedAt,
        }),
      );
    // 새 영상 기록 없이 끝난 세션
    const second = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "skip-s2",
          endTime,
          feedbackNotifiedAt: sentNotifiedAt,
        }),
      );

    expect(first.body.data.todayReview).not.toBeNull();
    expect(second.status).toBe(200);
    expect(second.body.data.todayReview).toBeNull();
    expect(geminiCallCount()).toBe(1);
    // 리뷰가 나간 세션은 알림 시각을 그대로 남기고, 건너뛴 세션만 비운다
    expect(notifiedAt("skip-s1")).toBe(sentNotifiedAt);
    expect(notifiedAt("skip-s2")).toBeNull();
    expect(sessionRow("skip-s2").review).toBeNull();
    expect(
      db
        .prepare("SELECT genCount FROM today_reviews WHERE anonymousId = ?")
        .get("wiring-user").genCount,
    ).toBe(1);
  });

  // 대조군은 자정 크론이 전날 리뷰를 한 번 만든다
  it("대조군 세션 저장 시에는 오늘 리뷰를 만들지 않는다(Gemini 호출·저장 없음)", async () => {
    db.prepare(
      "INSERT OR IGNORE INTO participants (anonymousId, group_code, installDate) VALUES (?, 'CON', '2020-01-01T00:00:00+09:00')",
    ).run("con-no-gen");
    insertTodayVideos("con-no-gen", "con-no-gen-s1");

    const res = await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          anonymousId: "con-no-gen",
          sessionId: "con-no-gen-s1",
          endTime: new Date().toISOString(),
        }),
      );

    expect(res.status).toBe(200);
    expect(res.body.data.todayReview).toBeNull();
    expect(geminiCallCount()).toBe(0);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM today_reviews WHERE anonymousId = ?",
        )
        .get("con-no-gen").c,
    ).toBe(0);
    expect(sessionRow("con-no-gen-s1").llmStatus).toBeNull();
  });

  it("클라이언트가 보낸 LLM 값은 저장하지 않는다", async () => {
    // 오늘 본 영상 기록이 없어 리뷰가 생성되지 않는 경우라 서버가 덮어쓰지도 않는다
    process.env.YOUTUBE_API_KEY = "";

    await request(app)
      .post("/api/sessions")
      .send(
        basePayload({
          sessionId: "forged-s1",
          llmStatus: "success",
          failureReason: "timeout",
          geminiMs: 1,
          review: "위조된 리뷰",
          source: "llm",
          promptVersion: "forged",
        }),
      );

    expect(sessionRow("forged-s1")).toEqual({
      llmStatus: null,
      failureReason: null,
      httpStatus: null,
      timedOut: null,
      geminiMs: null,
      review: null,
      reviewTopic: null,
      source: null,
      promptVersion: null,
    });
  });

  it("오늘 리뷰 저장 중 DB 오류가 나도 세션은 저장되고, 응답에 리뷰가 없으며 알림 시각을 비운다", async () => {
    geminiResponses.push(geminiOk("게임", "오늘은 게임 영상을 보셨네요."));
    insertTodayVideos("wiring-user", "gen-fail-s1");

    const { res, logs } = await withFailingWrite(
      "BEFORE INSERT ON today_review_versions",
      () =>
        request(app)
          .post("/api/sessions")
          .send(
            basePayload({
              sessionId: "gen-fail-s1",
              endTime: new Date().toISOString(),
              feedbackNotifiedAt: new Date().toISOString(),
            }),
          ),
    );

    expect(res.status).toBe(200);
    expect(res.body.data.todayReview).toBeNull();
    expect(logs).toContain("[sessions] 오늘 리뷰 생성 오류: injected");
    expect(sessionRow("gen-fail-s1")).toMatchObject({
      llmStatus: null,
      review: null,
    });
    expect(notifiedAt("gen-fail-s1")).toBeNull();
  });

  it("세션 행에 리뷰 기록이 실패해도 200이고, 리뷰는 응답에 실리며 이력에는 그 sessionId로 남는다", async () => {
    geminiResponses.push(geminiOk("게임", "오늘은 게임 영상을 보셨네요."));
    insertTodayVideos("wiring-user", "rec-fail-s1");

    const { res, logs } = await withFailingWrite(
      "BEFORE UPDATE OF llmStatus ON sessions",
      () =>
        request(app)
          .post("/api/sessions")
          .send(
            basePayload({
              sessionId: "rec-fail-s1",
              endTime: new Date().toISOString(),
            }),
          ),
    );

    expect(res.status).toBe(200);
    expect(res.body.data.todayReview.review).toBe(
      "오늘은 게임 영상을 보셨네요.",
    );
    expect(logs).toContain(
      "[sessions] 오늘 리뷰 생성 오류: 세션 행 기록 실패 injected",
    );
    expect(sessionRow("rec-fail-s1")).toMatchObject({
      llmStatus: null,
      review: null,
    });
    expect(
      db
        .prepare("SELECT review FROM today_review_versions WHERE sessionId = ?")
        .all("rec-fail-s1"),
    ).toEqual([{ review: "오늘은 게임 영상을 보셨네요." }]);
  });

  it("알림 시각 비우기가 실패해도 세션은 저장되고 200으로 응답한다", async () => {
    // 오늘 본 영상 기록이 없어 리뷰가 생기지 않으므로 알림 시각을 비우는 경로를 탄다
    const sentNotifiedAt = new Date().toISOString();

    const { res, logs } = await withFailingWrite(
      "BEFORE UPDATE OF feedbackNotifiedAt ON sessions",
      () =>
        request(app)
          .post("/api/sessions")
          .send(
            basePayload({
              sessionId: "clear-fail-s1",
              endTime: new Date().toISOString(),
              feedbackNotifiedAt: sentNotifiedAt,
            }),
          ),
    );

    expect(res.status).toBe(200);
    expect(res.body.data.todayReview).toBeNull();
    expect(logs).toContain("[sessions] 알림 시각 정리 실패: injected");
    // 비우지 못한 알림 시각은 그대로 남는다
    expect(notifiedAt("clear-fail-s1")).toBe(sentNotifiedAt);
  });
});
