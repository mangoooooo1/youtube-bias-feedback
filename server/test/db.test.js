import { describe, it, expect, afterAll } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

//  실제 server/db.js를 그대로 로드해 addColumn의 멱등성·에러 전파를 검증한다.
// DB_PATH를 임시 파일로 오버라이드해 운영 DB를 열 위험 없이 실제 파일을 require한다.
const require = createRequire(import.meta.url);
const TEST_DB_PATH = path.join(os.tmpdir(), `viewlens-db-${process.pid}.db`);
fs.rmSync(TEST_DB_PATH, { force: true });
process.env.DB_ENCRYPTION_KEY = "vitest-in-memory-only";
process.env.DB_PATH = TEST_DB_PATH;

const { db, initializeDB, addColumn } = require("../db.js");

afterAll(() => {
  db.close();
  fs.rmSync(TEST_DB_PATH, { force: true });
});

describe("initializeDB — 반복 실행 안전성(서버 재기동 시나리오)", () => {
  it("여러 번 호출해도 예외 없이 통과한다", () => {
    expect(() => initializeDB()).not.toThrow();
    expect(() => initializeDB()).not.toThrow();
    expect(() => initializeDB()).not.toThrow();
  });
});

describe("addColumn", () => {
  it("컬럼이 없는 테이블에 새 컬럼을 추가한다", () => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS add_column_new_test (id INTEGER PRIMARY KEY)",
    );

    addColumn("add_column_new_test", "newCol", "TEXT");

    const columns = db.prepare("PRAGMA table_info(add_column_new_test)").all();
    expect(columns.some((c) => c.name === "newCol")).toBe(true);
  });

  it("이미 컬럼이 있는 테이블에 같은 컬럼을 다시 추가해도 예외 없이 조용히 통과한다(멱등성)", () => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS add_column_idempotent_test (id INTEGER PRIMARY KEY)",
    );
    addColumn("add_column_idempotent_test", "col", "TEXT");

    expect(() =>
      addColumn("add_column_idempotent_test", "col", "TEXT"),
    ).not.toThrow();
    // 반복 실행돼도 컬럼이 중복 생성되지 않는지 확인
    const columns = db
      .prepare("PRAGMA table_info(add_column_idempotent_test)")
      .all();
    expect(columns.filter((c) => c.name === "col")).toHaveLength(1);
  });

  it("컬럼 추가가 아닌 다른 이유(테이블 없음)로 실패하면 에러를 삼키지 않고 그대로 전파한다", () => {
    expect(() => addColumn("no_such_table_at_all", "col", "TEXT")).toThrow(
      /no such table/i,
    );
  });
});

describe("period_review_versions — 기간 리뷰 생성 이력(append-only)", () => {
  function upsertLatest(anonymousId, { review, llmStatus, generatedAt }) {
    db.prepare(
      `INSERT OR REPLACE INTO period_reviews
         (anonymousId, periodIndex, periodStart, periodEnd, isBaseline, review, llmStatus, generatedAt)
       VALUES (?, 1, '2026-06-01', '2026-06-04', 1, ?, ?, ?)`,
    ).run(anonymousId, review, llmStatus, generatedAt);
  }

  function versions(anonymousId) {
    return db
      .prepare(
        "SELECT review, llmStatus, generatedAt FROM period_review_versions WHERE anonymousId = ? ORDER BY generatedAt",
      )
      .all(anonymousId);
  }

  it("이력에 없는 최신본을 옮기고, 여러 번 기동해도 중복으로 넣지 않는다", () => {
    upsertLatest("backfill-user", {
      review: "기존 리뷰",
      llmStatus: "success",
      generatedAt: "2026-06-05T04:00:00.000Z",
    });

    initializeDB();
    initializeDB();

    expect(versions("backfill-user")).toEqual([
      {
        review: "기존 리뷰",
        llmStatus: "success",
        generatedAt: "2026-06-05T04:00:00.000Z",
      },
    ]);
  });

  it("최신본이 덮어써져도 이전 버전은 이력에 남는다", () => {
    upsertLatest("replaced-user", {
      review: "fallback 문장",
      llmStatus: "fallback",
      generatedAt: "2026-06-05T04:00:00.000Z",
    });
    initializeDB();
    upsertLatest("replaced-user", {
      review: "복구된 리뷰",
      llmStatus: "success",
      generatedAt: "2026-06-06T04:00:00.000Z",
    });
    initializeDB();

    const latest = db
      .prepare("SELECT COUNT(*) AS c FROM period_reviews WHERE anonymousId = ?")
      .get("replaced-user").c;
    expect(latest).toBe(1);
    expect(versions("replaced-user").map((v) => v.review)).toEqual([
      "fallback 문장",
      "복구된 리뷰",
    ]);
  });
});

describe("today_review_versions — 오늘 리뷰 생성 이력(append-only)", () => {
  function upsertLatest(anonymousId, { review, genCount, generatedAt }) {
    db.prepare(
      `INSERT INTO today_reviews (anonymousId, reviewDate, review, genCount, generatedAt)
       VALUES (?, '2026-12-01', ?, ?, ?)
       ON CONFLICT(anonymousId, reviewDate) DO UPDATE SET
         review = excluded.review, genCount = excluded.genCount, generatedAt = excluded.generatedAt`,
    ).run(anonymousId, review, genCount, generatedAt);
  }

  function versions(anonymousId) {
    return db
      .prepare(
        "SELECT reviewDate, sessionId, review, genCount, generatedAt FROM today_review_versions WHERE anonymousId = ? ORDER BY generatedAt",
      )
      .all(anonymousId);
  }

  it("이력 테이블이 없던 기존 DB에 테이블을 붙이고, 최신본은 지우지 않은 채 sessionId 없이 이력으로 옮긴다", () => {
    db.exec("DROP TABLE IF EXISTS today_review_versions");
    upsertLatest("backfill-today", {
      review: "기존 리뷰",
      genCount: 3,
      generatedAt: "2026-12-01T12:00:00.000Z",
    });

    initializeDB();

    expect(
      db
        .prepare(
          "SELECT review, genCount FROM today_reviews WHERE anonymousId = ?",
        )
        .get("backfill-today"),
    ).toEqual({ review: "기존 리뷰", genCount: 3 });
    expect(versions("backfill-today")).toEqual([
      {
        reviewDate: "2026-12-01",
        sessionId: null,
        review: "기존 리뷰",
        genCount: 3,
        generatedAt: "2026-12-01T12:00:00.000Z",
      },
    ]);
  });

  it("여러 번 기동해도 같은 최신본을 두 번 넣지 않고, 덮어쓴 최신본의 이전 버전은 이력에 남는다", () => {
    upsertLatest("replaced-today", {
      review: "첫 리뷰",
      genCount: 1,
      generatedAt: "2026-12-01T03:00:00.000Z",
    });
    initializeDB();
    initializeDB();
    upsertLatest("replaced-today", {
      review: "두 번째 리뷰",
      genCount: 2,
      generatedAt: "2026-12-01T05:00:00.000Z",
    });
    initializeDB();

    expect(versions("replaced-today").map((v) => v.review)).toEqual([
      "첫 리뷰",
      "두 번째 리뷰",
    ]);
  });
});

describe("video_events 인덱스", () => {
  it("참여자별 영상 기록 조회가 (anonymousId, watchedAt) 인덱스를 쓴다", () => {
    initializeDB();
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT videoId, watchedAt FROM video_events WHERE anonymousId = ? ORDER BY watchedAt",
      )
      .all("p1")
      .map((row) => row.detail)
      .join("\n");

    expect(plan).toContain("idx_video_events_participant_watched");
    // 인덱스 순서를 그대로 쓰면 별도 정렬 단계가 없다
    expect(plan).not.toContain("USE TEMP B-TREE");
  });

  it("기간 범위 조회도 같은 인덱스를 쓴다", () => {
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT videoId FROM video_events WHERE anonymousId = ? AND watchedAt >= ? AND watchedAt < ?",
      )
      .all("p1", "2026-10-01", "2026-10-05")
      .map((row) => row.detail)
      .join("\n");

    expect(plan).toContain("idx_video_events_participant_watched");
  });
});

// 2차 테스트·본 연구 중에는 DB를 다시 만들 수 없어, 새 열은 기존 행을 지킨 채 추가돼야 한다
describe("initializeDB — today_reviews.timeSharePercents 소급 추가", () => {
  it("열이 없는 기존 today_reviews에 열을 추가하고, 기존 행은 값 없이 그대로 남긴다", () => {
    // 지금 스키마에서 이 열만 뺀 표(실제 옛 DB와 같은 모양)
    const keep = db
      .prepare("PRAGMA table_info(today_reviews)")
      .all()
      .map((c) => c.name)
      .filter((name) => name !== "timeSharePercents")
      .join(", ");
    db.exec(
      `CREATE TABLE old_today_reviews AS SELECT ${keep} FROM today_reviews WHERE 0`,
    );
    db.exec("DROP TABLE today_reviews");
    db.exec("ALTER TABLE old_today_reviews RENAME TO today_reviews");
    db.prepare(
      `INSERT INTO today_reviews (anonymousId, reviewDate, validVideoCount, review, generatedAt)
       VALUES ('a1', '2026-10-25', 1, '기존 리뷰', '2026-10-25T21:07:00Z')`,
    ).run();
    try {
      initializeDB();

      const columns = db
        .prepare("PRAGMA table_info(today_reviews)")
        .all()
        .map((c) => c.name);
      expect(columns).toContain("timeSharePercents");
      expect(db.prepare("SELECT * FROM today_reviews").all()).toEqual([
        expect.objectContaining({
          anonymousId: "a1",
          reviewDate: "2026-10-25",
          validVideoCount: 1,
          review: "기존 리뷰",
          timeSharePercents: null,
        }),
      ]);
    } finally {
      db.exec("DROP TABLE today_reviews");
      initializeDB();
    }
  });

  it("새로 만든 DB의 today_reviews에도 열이 있다", () => {
    const columns = db
      .prepare("PRAGMA table_info(today_reviews)")
      .all()
      .map((c) => c.name);
    expect(columns).toContain("timeSharePercents");
  });
});

describe("initializeDB — popup_events.pastDayReviewViews 소급 추가", () => {
  it("열이 없는 기존 popup_events에 열을 추가하고, 기존 행은 값 없이 그대로 남긴다", () => {
    db.exec("DROP TABLE popup_events");
    db.exec(`CREATE TABLE popup_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      eventId TEXT,
      anonymousId TEXT NOT NULL,
      todayFeedbackViewed INTEGER DEFAULT 0,
      openedAt TEXT
    )`);
    db.prepare(
      `INSERT INTO popup_events (eventId, anonymousId, todayFeedbackViewed, openedAt)
       VALUES ('e1', 'a1', 1, '2026-10-25T12:00:00.000Z')`,
    ).run();
    try {
      initializeDB();

      expect(db.prepare("SELECT * FROM popup_events").all()).toEqual([
        expect.objectContaining({
          eventId: "e1",
          anonymousId: "a1",
          todayFeedbackViewed: 1,
          pastDayReviewViews: null,
        }),
      ]);
    } finally {
      db.exec("DROP TABLE popup_events");
      initializeDB();
    }
  });

  it("새로 만든 DB의 popup_events에도 열이 있다", () => {
    const columns = db
      .prepare("PRAGMA table_info(popup_events)")
      .all()
      .map((c) => c.name);
    expect(columns).toContain("pastDayReviewViews");
  });
});

describe("initializeDB — video_events.resumedFromEventId 소급 추가", () => {
  it("열이 없는 기존 video_events에 열을 추가하고, 기존 행은 값 없이 그대로 남긴다", () => {
    db.exec("DROP TABLE video_events");
    db.exec(`CREATE TABLE video_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      eventId TEXT,
      anonymousId TEXT NOT NULL,
      videoId TEXT NOT NULL,
      watchedAt TEXT NOT NULL,
      sessionId TEXT,
      watchedSeconds REAL
    )`);
    db.prepare(
      `INSERT INTO video_events (eventId, anonymousId, videoId, watchedAt, sessionId, watchedSeconds)
       VALUES ('e1', 'a1', 'v1', '2026-10-25T12:00:00.000Z', 's1', 42)`,
    ).run();
    try {
      initializeDB();

      expect(db.prepare("SELECT * FROM video_events").all()).toEqual([
        expect.objectContaining({
          eventId: "e1",
          anonymousId: "a1",
          videoId: "v1",
          watchedSeconds: 42,
          resumedFromEventId: null,
        }),
      ]);
    } finally {
      db.exec("DROP TABLE video_events");
      initializeDB();
    }
  });

  it("새로 만든 DB의 video_events에도 열이 있다", () => {
    const columns = db
      .prepare("PRAGMA table_info(video_events)")
      .all()
      .map((c) => c.name);
    expect(columns).toContain("resumedFromEventId");
  });
});

describe("initializeDB — extensionVersion 소급 추가", () => {
  it.each([["video_events"], ["sessions"]])(
    "열이 없는 기존 %s에 열을 추가하고, 기존 행은 값 없이 그대로 남긴다",
    (table) => {
      // 지금 스키마에서 이 열만 뺀 표 — 인덱스가 쓰는 열은 남겨야 initializeDB가 돈다
      const keep = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name)
        .filter((name) => name !== "extensionVersion")
        .join(", ");
      db.exec(
        `CREATE TABLE old_${table} AS SELECT ${keep} FROM ${table} WHERE 0`,
      );
      db.exec(`DROP TABLE ${table}`);
      db.exec(`ALTER TABLE old_${table} RENAME TO ${table}`);
      db.prepare(`INSERT INTO ${table} (anonymousId) VALUES ('a1')`).run();
      try {
        initializeDB();

        expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([
          expect.objectContaining({
            anonymousId: "a1",
            extensionVersion: null,
          }),
        ]);
      } finally {
        db.exec(`DROP TABLE ${table}`);
        initializeDB();
      }
    },
  );

  it.each([["video_events"], ["sessions"]])(
    "새로 만든 DB의 %s에도 열이 있다",
    (table) => {
      const columns = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name);
      expect(columns).toContain("extensionVersion");
    },
  );
});

describe("initializeDB — video_events.playedSeconds 소급 추가", () => {
  it("열이 없는 기존 video_events에 열을 추가하고, 기존 행은 값 없이 그대로 남긴다", () => {
    // 지금 스키마에서 이 열만 뺀 표 — 인덱스가 쓰는 열은 남겨야 initializeDB가 돈다
    const keep = db
      .prepare("PRAGMA table_info(video_events)")
      .all()
      .map((c) => c.name)
      .filter((name) => name !== "playedSeconds")
      .join(", ");
    db.exec(
      `CREATE TABLE old_video_events AS SELECT ${keep} FROM video_events WHERE 0`,
    );
    db.exec("DROP TABLE video_events");
    db.exec("ALTER TABLE old_video_events RENAME TO video_events");
    db.prepare(
      `INSERT INTO video_events (eventId, anonymousId, videoId, watchedAt, watchedSeconds)
       VALUES ('e1', 'a1', 'v1', '2026-11-25T12:00:00.000Z', 42)`,
    ).run();
    try {
      initializeDB();

      expect(db.prepare("SELECT * FROM video_events").all()).toEqual([
        expect.objectContaining({
          eventId: "e1",
          watchedSeconds: 42,
          playedSeconds: null,
        }),
      ]);
    } finally {
      db.exec("DROP TABLE video_events");
      initializeDB();
    }
  });

  it("새로 만든 DB의 video_events에도 열이 있다", () => {
    const columns = db
      .prepare("PRAGMA table_info(video_events)")
      .all()
      .map((c) => c.name);
    expect(columns).toContain("playedSeconds");
  });
});

describe("initializeDB — video_events.watchStatsReceivedAt 소급 추가", () => {
  it("열이 없는 기존 video_events에 열을 추가하고, 기존 행은 값 없이 그대로 남긴다", () => {
    const keep = db
      .prepare("PRAGMA table_info(video_events)")
      .all()
      .map((c) => c.name)
      .filter((name) => name !== "watchStatsReceivedAt")
      .join(", ");
    db.exec(
      `CREATE TABLE old_video_events AS SELECT ${keep} FROM video_events WHERE 0`,
    );
    db.exec("DROP TABLE video_events");
    db.exec("ALTER TABLE old_video_events RENAME TO video_events");
    db.prepare(
      `INSERT INTO video_events (eventId, anonymousId, videoId, watchedAt, watchedSeconds)
       VALUES ('e1', 'a1', 'v1', '2026-12-01T12:00:00.000Z', 42)`,
    ).run();
    try {
      initializeDB();

      expect(db.prepare("SELECT * FROM video_events").all()).toEqual([
        expect.objectContaining({
          eventId: "e1",
          watchedSeconds: 42,
          watchStatsReceivedAt: null,
        }),
      ]);
    } finally {
      db.exec("DROP TABLE video_events");
      initializeDB();
    }
  });

  it("새로 만든 DB의 video_events에도 열이 있다", () => {
    const columns = db
      .prepare("PRAGMA table_info(video_events)")
      .all()
      .map((c) => c.name);
    expect(columns).toContain("watchStatsReceivedAt");
  });
});

describe("initializeDB — 리뷰 이력의 inputSnapshot 소급 추가", () => {
  it.each([
    [
      "period_review_versions",
      `INSERT INTO period_review_versions (anonymousId, periodIndex, periodStart, periodEnd, isBaseline, review, generatedAt)
       VALUES ('snap-old', 1, '2026-06-01', '2026-06-04', 0, '옛 리뷰', '2026-06-05T04:00:00.000Z')`,
    ],
    [
      "today_review_versions",
      `INSERT INTO today_review_versions (anonymousId, reviewDate, review, generatedAt)
       VALUES ('snap-old', '2026-12-01', '옛 리뷰', '2026-12-01T12:00:00.000Z')`,
    ],
  ])(
    "열이 없는 기존 %s에 열을 추가하고, 기존 행은 값 없이 그대로 남긴다",
    (table, insertSql) => {
      const keep = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name)
        .filter((name) => name !== "inputSnapshot")
        .join(", ");
      db.exec(
        `CREATE TABLE old_versions AS SELECT ${keep} FROM ${table} WHERE 0`,
      );
      db.exec(`DROP TABLE ${table}`);
      db.exec(`ALTER TABLE old_versions RENAME TO ${table}`);
      db.prepare(insertSql).run();
      try {
        initializeDB();

        expect(
          db
            .prepare(
              `SELECT review, inputSnapshot FROM ${table} WHERE anonymousId = 'snap-old'`,
            )
            .all(),
        ).toEqual([{ review: "옛 리뷰", inputSnapshot: null }]);
      } finally {
        db.exec(`DROP TABLE ${table}`);
        initializeDB();
      }
    },
  );

  it.each(["period_review_versions", "today_review_versions"])(
    "새로 만든 DB의 %s에도 열이 있다",
    (table) => {
      const columns = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name);
      expect(columns).toContain("inputSnapshot");
    },
  );
});

describe("initializeDB — participants.lastRecoveredAt 소급 추가", () => {
  it("열이 없는 기존 participants에 열을 추가하고, 기존 행은 값 없이 그대로 남긴다", () => {
    const keep = db
      .prepare("PRAGMA table_info(participants)")
      .all()
      .map((c) => c.name)
      .filter((name) => name !== "lastRecoveredAt")
      .join(", ");
    db.exec(
      `CREATE TABLE old_participants AS SELECT ${keep} FROM participants WHERE 0`,
    );
    db.exec("DROP TABLE participants");
    db.exec("ALTER TABLE old_participants RENAME TO participants");
    db.prepare(
      `INSERT INTO participants (anonymousId, participantCode, group_code, installDate)
       VALUES ('recover-old', 'OLD-CODE', 'EXP', '2026-12-01T12:00:00.000Z')`,
    ).run();
    try {
      initializeDB();

      expect(
        db
          .prepare(
            "SELECT installDate, lastRecoveredAt FROM participants WHERE anonymousId = 'recover-old'",
          )
          .all(),
      ).toEqual([
        { installDate: "2026-12-01T12:00:00.000Z", lastRecoveredAt: null },
      ]);
    } finally {
      db.exec("DROP TABLE participants");
      initializeDB();
    }
  });

  it("새로 만든 DB의 participants에도 열이 있다", () => {
    const columns = db
      .prepare("PRAGMA table_info(participants)")
      .all()
      .map((c) => c.name);
    expect(columns).toContain("lastRecoveredAt");
  });
});

describe("initializeDB — 예전 스키마 DB 감지", () => {
  // 인덱스가 없는 새 열은 CREATE TABLE IF NOT EXISTS로 추가되지 않고 오류도 나지 않는다.
  // 재생성을 잊고 배포하면 서버는 뜨고 오늘 리뷰만 조용히 실패하므로, 시작 단계에서 막는다.
  it("today_reviews에 validVideoCount가 없으면 DB 재생성 안내와 함께 실패한다", () => {
    db.exec("DROP TABLE today_reviews");
    db.exec(`CREATE TABLE today_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId TEXT NOT NULL,
      reviewDate TEXT NOT NULL,
      generatedAt TEXT NOT NULL
    )`);
    try {
      expect(() => initializeDB()).toThrow(
        /validVideoCount[\s\S]*백업한 뒤 삭제/,
      );
    } finally {
      db.exec("DROP TABLE today_reviews");
      initializeDB();
    }
  });
});
