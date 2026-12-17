import { describe, it, expect, beforeEach, afterAll } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import {
  insertSession,
  recordFeedbackTimestamp,
} from "../../routes/sessions-store.js";

// 저장 함수를 직접 부른다. 참여자 확인·응답 코드 같은 라우트 동작은
// 실제 라우터를 불러오는 sessions.wiring.test.js가 본다.
const db = new Database(":memory:");
db.exec(`
  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    anonymousId TEXT NOT NULL,
    sessionId TEXT NOT NULL UNIQUE,
    startTime TEXT NOT NULL,
    endTime TEXT NOT NULL,
    videoCount INTEGER,
    categoryDistribution TEXT,
    entropy REAL,
    weightedEntropy REAL,
    weightedCategoryDistribution TEXT,
    validVideoCount INTEGER,
    totalMs INTEGER,
    youtubeMs INTEGER,
    geminiMs INTEGER,
    llmStatus TEXT,
    failureReason TEXT,
    httpStatus INTEGER,
    timedOut INTEGER,
    feedbackNotifiedAt TEXT,
    feedbackViewedAt TEXT,
    feedbackConfirmedAt TEXT,
    review TEXT,
    reviewTopic TEXT,
    source TEXT,
    promptVersion TEXT,
    extensionVersion TEXT
  );
`);

afterAll(() => {
  db.close();
});

function basePayload(overrides = {}) {
  return {
    anonymousId: "exp-user",
    sessionId: "s1",
    startTime: "2026-08-13T09:00:00+09:00",
    endTime: "2026-08-13T09:10:00+09:00",
    videoCount: 3,
    videoIds: ["v1", "v2", "v3"],
    categoryDistribution: { 게임: 0.6, 뉴스: 0.4 },
    entropy: 0.97,
    ...overrides,
  };
}

function selectSession(sessionId) {
  return db
    .prepare("SELECT * FROM sessions WHERE sessionId = ?")
    .get(sessionId);
}

beforeEach(() => {
  db.exec("DELETE FROM sessions");
});

describe("insertSession", () => {
  it("받은 값을 저장하고 카테고리 분포는 JSON 문자열로 저장한다", () => {
    insertSession(db, basePayload());

    const row = selectSession("s1");
    expect(row.anonymousId).toBe("exp-user");
    expect(JSON.parse(row.categoryDistribution)).toEqual({
      게임: 0.6,
      뉴스: 0.4,
    });
  });

  it("startTime/endTime/feedbackNotifiedAt은 같은 순간의 UTC ISO로 저장한다", () => {
    insertSession(
      db,
      basePayload({ feedbackNotifiedAt: "2026-08-13T09:10:05.5+09:00" }),
    );
    expect(
      db
        .prepare(
          "SELECT startTime, endTime, feedbackNotifiedAt FROM sessions WHERE sessionId = ?",
        )
        .get("s1"),
    ).toEqual({
      startTime: "2026-08-13T00:00:00.000Z",
      endTime: "2026-08-13T00:10:00.000Z",
      feedbackNotifiedAt: "2026-08-13T00:10:05.500Z",
    });
  });

  it("확장이 보내는 toISOString 형식은 입력 그대로 저장하고, feedbackNotifiedAt 미전송은 null로 저장한다", () => {
    const startTime = "2026-08-13T00:00:00.123Z";
    const endTime = "2026-08-13T00:10:00.456Z";
    insertSession(db, basePayload({ startTime, endTime }));
    expect(
      db
        .prepare(
          "SELECT startTime, endTime, feedbackNotifiedAt FROM sessions WHERE sessionId = ?",
        )
        .get("s1"),
    ).toEqual({ startTime, endTime, feedbackNotifiedAt: null });
  });

  // 라우터는 이 예외를 409로 바꾼다(sessions.wiring.test.js)
  it("이미 있는 sessionId면 SQLITE_CONSTRAINT_UNIQUE 예외를 던지고 행을 더 만들지 않는다", () => {
    insertSession(db, basePayload());

    expect(() => insertSession(db, basePayload())).toThrow(
      expect.objectContaining({ code: "SQLITE_CONSTRAINT_UNIQUE" }),
    );
    expect(db.prepare("SELECT COUNT(*) AS c FROM sessions").get().c).toBe(1);
  });

  it("옵션 필드를 보내지 않으면 null로 저장된다", () => {
    insertSession(db, {
      anonymousId: "exp-user",
      sessionId: "s2",
      startTime: "2026-08-13T09:00:00+09:00",
      endTime: "2026-08-13T09:10:00+09:00",
      videoIds: [],
    });

    const row = selectSession("s2");
    expect(row.videoCount).toBeNull();
    expect(row.categoryDistribution).toBeNull();
    expect(row.review).toBeNull();
  });
});

describe.each(["feedbackViewedAt", "feedbackConfirmedAt"])(
  "recordFeedbackTimestamp — %s",
  (column) => {
    beforeEach(() => {
      insertSession(db, basePayload());
    });

    it("없는 sessionId면 not_found이다", () => {
      expect(
        recordFeedbackTimestamp(db, column, "no-such-session", "exp-user"),
      ).toBe("not_found");
    });

    it("다른 참여자의 anonymousId면 not_found이고 시각을 남기지 않는다(소유권 검증)", () => {
      expect(recordFeedbackTimestamp(db, column, "s1", "다른-참여자")).toBe(
        "not_found",
      );
      expect(selectSession("s1")[column]).toBeNull();
    });

    it("처음 부르면 recorded이고 해당 칸에 현재 시각을 기록한다", () => {
      expect(recordFeedbackTimestamp(db, column, "s1", "exp-user")).toBe(
        "recorded",
      );

      const value = selectSession("s1")[column];
      expect(value).not.toBeNull();
      expect(new Date(value).toString()).not.toBe("Invalid Date");
    });

    // 두 호출이 같은 밀리초여도 결과가 흔들리지 않게 앞선 시각을 직접 넣어 둔다
    it("이미 기록된 값은 다시 불러도 덮어쓰지 않는다(최초 시각만 유지)", () => {
      const earlier = "2026-08-13T00:20:00.000Z";
      db.prepare(`UPDATE sessions SET ${column} = ? WHERE sessionId = ?`).run(
        earlier,
        "s1",
      );

      expect(recordFeedbackTimestamp(db, column, "s1", "exp-user")).toBe(
        "recorded",
      );
      expect(selectSession("s1")[column]).toBe(earlier);
    });
  },
);
