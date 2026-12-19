import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import {
  countPastDayViews,
  pearson,
  run,
  main,
} from "../../scripts/compute-feedback-engagement-correlation.js";
import { fingerprint } from "../../scripts/fingerprint.js";

const SCHEMA = `
  CREATE TABLE participants (anonymousId TEXT, group_code TEXT);
  CREATE TABLE sessions (anonymousId TEXT, feedbackViewedAt TEXT);
  CREATE TABLE popup_events (anonymousId TEXT, openedAt TEXT, pastDayReviewViews INTEGER);
  CREATE TABLE period_reviews (
    anonymousId TEXT, periodIndex INTEGER, periodEnd TEXT, isBaseline INTEGER,
    entropy REAL, weightedEntropy REAL, validVideoCount INTEGER
  );
`;
const INSERT_PERIOD = `INSERT INTO period_reviews
  (anonymousId, periodIndex, periodEnd, isBaseline, entropy, weightedEntropy)
  VALUES (?, ?, ?, ?, ?, ?)`;

// 기준선·개입 기간 리뷰가 하나씩 끝났고, 개입 기간에 알림을 한 번 눌러 본 참여자
function addParticipant(db, anonymousId, groupCode) {
  db.prepare("INSERT INTO participants VALUES (?, ?)").run(
    anonymousId,
    groupCode,
  );
  const addPeriod = db.prepare(INSERT_PERIOD);
  addPeriod.run(anonymousId, 1, "2026-09-04", 1, 1.0, 1.2);
  addPeriod.run(anonymousId, 2, "2026-09-08", 0, 1.5, 1.4);
  db.prepare("INSERT INTO sessions VALUES (?, ?)").run(
    anonymousId,
    "2026-09-06T03:00:00.000Z",
  );
}

describe("countPastDayViews — 지난 날 리뷰 열람 날짜 수", () => {
  it("결과 측정 구간이 끝난 날(KST, 그날 포함)까지 연 팝업의 값만 더한다", () => {
    const events = [
      { openedAt: "2026-11-10T03:00:00.000Z", pastDayReviewViews: 2 },
      // KST 11/15 23:30 — 구간 마지막 날이라 센다
      { openedAt: "2026-11-15T14:30:00.000Z", pastDayReviewViews: 1 },
      // KST 11/16 00:30 — 구간이 끝난 뒤라 세지 않는다
      { openedAt: "2026-11-15T15:30:00.000Z", pastDayReviewViews: 5 },
    ];
    expect(countPastDayViews(events, "2026-11-15")).toBe(3);
  });

  it("값이 없는 행(구버전 확장)과 openedAt이 없는 행은 세지 않는다", () => {
    const events = [
      { openedAt: "2026-11-10T03:00:00.000Z", pastDayReviewViews: null },
      { openedAt: null, pastDayReviewViews: 4 },
      { openedAt: "2026-11-10T03:00:00.000Z", pastDayReviewViews: 0 },
    ];
    expect(countPastDayViews(events, "2026-11-15")).toBe(0);
  });
});

describe("pearson", () => {
  it("표본이 2개 미만이거나 한쪽 분산이 0이면 null", () => {
    expect(pearson([1], [2])).toBeNull();
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull();
  });

  it("완전한 양의 상관은 1", () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBe(1);
  });
});

describe("run — 대상 집단과 참여자 표시", () => {
  let db;
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(SCHEMA);
    addParticipant(db, "anon-exp", "EXP");
    addParticipant(db, "anon-con", "CON");
    addParticipant(db, "anon-test-exp", "TEST-EXP");
    addParticipant(db, "anon-test-con", "TEST-CON");
  });
  afterEach(() => db.close());

  it("실험군(EXP)만 대상으로 하고 TEST-EXP·대조군은 넣지 않는다", () => {
    const report = run(db);
    expect(report.eligibleParticipantCount).toBe(1);
    expect(report.analyzedParticipantCount).toBe(1);
    expect(report.rows).toHaveLength(1);
  });

  it("참여자는 지문으로만 나오고 원본 anonymousId는 보고서 어디에도 없다", () => {
    const report = run(db);
    expect(report.rows).toEqual([
      {
        participant: fingerprint("anon-exp"),
        viewCount: 1,
        pastDayViewCount: 0,
        lastInterventionPeriodIndex: 2,
        entropyChange: 0.5,
        weightedEntropyChange: 0.2,
      },
    ]);
    expect(JSON.stringify(report)).not.toContain("anon-");
  });

  it("기준선 여러 기간과 끝난 개입 기간들의 평균으로 변화량을 내고, 열람은 마지막 개입 기간 끝날까지 센다", () => {
    db.prepare("INSERT INTO participants VALUES (?, ?)").run(
      "anon-multi",
      "EXP",
    );
    const addPeriod = db.prepare(INSERT_PERIOD);
    addPeriod.run("anon-multi", 1, "2026-09-07", 1, 1.0, 1.0);
    addPeriod.run("anon-multi", 2, "2026-09-14", 1, 2.0, 2.0);
    addPeriod.run("anon-multi", 3, "2026-09-21", 0, 2.0, 3.0);
    addPeriod.run("anon-multi", 4, "2026-09-28", 0, 3.0, 4.0);
    const addView = db.prepare("INSERT INTO sessions VALUES (?, ?)");
    addView.run("anon-multi", "2026-09-17T03:00:00.000Z");
    // KST 9/28 23:30 — 마지막 개입 기간 마지막 날이라 센다
    addView.run("anon-multi", "2026-09-28T14:30:00.000Z");
    // KST 9/29 00:30 — 끝난 뒤라 세지 않는다
    addView.run("anon-multi", "2026-09-28T15:30:00.000Z");

    const row = run(db).rows.find(
      (r) => r.participant === fingerprint("anon-multi"),
    );
    expect(row).toEqual({
      participant: fingerprint("anon-multi"),
      viewCount: 2,
      pastDayViewCount: 0,
      lastInterventionPeriodIndex: 4,
      entropyChange: 1,
      weightedEntropyChange: 2,
    });
  });

  it("유효 시청 영상이 없는 기간은 DB에 entropy 0으로 있어도 평균에서 뺀다", () => {
    db.prepare("INSERT INTO participants VALUES (?, ?)").run(
      "anon-empty",
      "EXP",
    );
    const addPeriod = db.prepare(
      `INSERT INTO period_reviews
        (anonymousId, periodIndex, periodEnd, isBaseline, entropy, weightedEntropy, validVideoCount)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    addPeriod.run("anon-empty", 1, "2026-09-07", 1, 1.0, 1.0, 5);
    addPeriod.run("anon-empty", 2, "2026-09-14", 0, 0, null, 0);
    addPeriod.run("anon-empty", 3, "2026-09-21", 0, 2.0, 2.0, 4);

    const row = run(db).rows.find(
      (r) => r.participant === fingerprint("anon-empty"),
    );
    expect(row).toEqual({
      participant: fingerprint("anon-empty"),
      viewCount: 0,
      pastDayViewCount: 0,
      lastInterventionPeriodIndex: 3,
      entropyChange: 1,
      weightedEntropyChange: 1,
    });
  });
});

describe("run — 상관계수와 반올림", () => {
  let db;
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(SCHEMA);
  });
  afterEach(() => db.close());

  it("상관계수는 반올림 전 변화량으로 계산하고, 참여자별 출력만 반올림한다", () => {
    // 변화량 차이가 0.0005보다 작아 반올림하면 모두 0.1이 되는 세 참여자. 열람 수는 1, 2, 3
    const addPeriod = db.prepare(INSERT_PERIOD);
    const addView = db.prepare("INSERT INTO sessions VALUES (?, ?)");
    [1.1001, 1.1002, 1.1003].forEach((after, i) => {
      const id = `anon-${i + 1}`;
      db.prepare("INSERT INTO participants VALUES (?, ?)").run(id, "EXP");
      addPeriod.run(id, 1, "2026-09-07", 1, 1.0, 1.0);
      addPeriod.run(id, 2, "2026-09-14", 0, after, after);
      for (let v = 0; v <= i; v++) addView.run(id, "2026-09-10T03:00:00.000Z");
    });

    const report = run(db);
    expect(report.pearson.viewCount_vs_entropyChange).toEqual({ n: 3, r: 1 });
    expect(report.pearson.viewCount_vs_weightedEntropyChange).toEqual({
      n: 3,
      r: 1,
    });
    expect(report.rows.map((r) => [r.viewCount, r.entropyChange])).toEqual([
      [1, 0.1],
      [2, 0.1],
      [3, 0.1],
    ]);
    expect(report.rows.every((r) => r.weightedEntropyChange === 0.1)).toBe(
      true,
    );
  });
});

describe("main — 암호화 DB 파일로 실행", () => {
  const KEY = "test-key";
  let dir;
  let dbPath;
  let outDir;

  const openEncrypted = (p, options) => {
    const db = new Database(p, options);
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(KEY));
    return db;
  };
  // 저널 모드와 테이블 목록. 옛 방식(쓰기 연결 + 스키마 생성)이면 둘 다 바뀐다
  const dbState = () => {
    const db = openEncrypted(dbPath, { readonly: true, fileMustExist: true });
    try {
      return {
        journalMode: db.pragma("journal_mode", { simple: true }),
        tables: db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
          )
          .all()
          .map((r) => r.name),
      };
    } finally {
      db.close();
    }
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "feedback-engagement-"));
    dbPath = path.join(dir, "test.db");
    outDir = path.join(dir, "out");
    const db = openEncrypted(dbPath);
    db.exec(SCHEMA);
    addParticipant(db, "anon-1", "EXP");
    db.close();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("읽기 전용으로 열어 결과만 저장하고, DB의 저널 모드와 테이블은 그대로 둔다", () => {
    const before = dbState();
    expect(before).toEqual({
      journalMode: "delete",
      tables: ["participants", "period_reviews", "popup_events", "sessions"],
    });

    const outPath = main({
      argv: [dbPath],
      env: { DB_ENCRYPTION_KEY: KEY },
      outDir,
    });

    const report = JSON.parse(fs.readFileSync(outPath, "utf8"));
    expect(report.rows).toHaveLength(1);
    expect(dbState()).toEqual(before);
  });

  it("DB 파일이 없으면 새로 만들지 않고 실패로 끝난다", () => {
    const missing = path.join(dir, "none.db");
    expect(
      main({ argv: [missing], env: { DB_ENCRYPTION_KEY: KEY }, outDir }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.existsSync(outDir)).toBe(false);

    process.exitCode = undefined;
    expect(
      main({ argv: [], env: { DB_ENCRYPTION_KEY: KEY }, outDir }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);
  });

  it("키가 없으면 열지 않고 실패로 끝난다(SOURCE_DB_PATH로 고른 경우)", () => {
    expect(
      main({ argv: [], env: { SOURCE_DB_PATH: dbPath }, outDir }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(outDir)).toBe(false);
  });
});
