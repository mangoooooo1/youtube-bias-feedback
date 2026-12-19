import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import {
  compositionByPeriod,
  run,
  main,
} from "../../scripts/compute-referrer-composition-trend.js";
import { fingerprint } from "../../scripts/fingerprint.js";

const INSTALL = "2026-09-01T00:00:00+09:00";

const SCHEMA = `
  CREATE TABLE participants (anonymousId TEXT, group_code TEXT, installDate TEXT);
  CREATE TABLE video_events (
    anonymousId TEXT, eventId TEXT, resumedFromEventId TEXT, referrerType TEXT, watchedAt TEXT
  );
`;

function addParticipant(db, anonymousId, groupCode) {
  db.prepare("INSERT INTO participants VALUES (?, ?, ?)").run(
    anonymousId,
    groupCode,
    INSTALL,
  );
  db.prepare(
    "INSERT INTO video_events (anonymousId, eventId, referrerType, watchedAt) VALUES (?, ?, ?, ?)",
  ).run(
    anonymousId,
    `${anonymousId}-e1`,
    "home_feed",
    "2026-09-01T10:00:00+09:00",
  );
}

describe("compositionByPeriod — 기간별 유입 경로 구성", () => {
  it("멈췄다 이어 본 기록은 맨 앞 기록의 유입 경로로 한 번만 센다", () => {
    const events = [
      {
        eventId: "e1",
        referrerType: "home_feed",
        watchedAt: "2026-09-01T10:00:00+09:00",
      },
      {
        eventId: "e2",
        resumedFromEventId: "e1",
        referrerType: "unknown",
        watchedAt: "2026-09-01T10:30:00+09:00",
      },
      {
        eventId: "e3",
        referrerType: "related",
        watchedAt: "2026-09-01T11:00:00+09:00",
      },
    ];

    expect(compositionByPeriod(events, INSTALL)[1]).toMatchObject({
      total: 2,
      home_feed: 0.5,
      related: 0.5,
      unknown: 0,
    });
  });

  it("연결 없는 기록은 지금처럼 하나씩 세고, 기록이 없는 기간은 null이다", () => {
    const events = [
      {
        eventId: "e1",
        referrerType: "home_feed",
        watchedAt: "2026-09-01T10:00:00+09:00",
      },
      {
        eventId: "e2",
        referrerType: null,
        watchedAt: "2026-09-01T10:30:00+09:00",
      },
    ];
    const byPeriod = compositionByPeriod(events, INSTALL);

    expect(byPeriod[1]).toMatchObject({
      total: 2,
      home_feed: 0.5,
      unknown: 0.5,
    });
    expect(byPeriod[2]).toBeNull();
  });

  it("재생목록 유입은 unknown과 따로 센다", () => {
    const events = [
      {
        eventId: "e1",
        referrerType: "playlist",
        watchedAt: "2026-09-01T10:00:00+09:00",
      },
      {
        eventId: "e2",
        referrerType: "unknown",
        watchedAt: "2026-09-01T10:30:00+09:00",
      },
    ];

    expect(compositionByPeriod(events, INSTALL)[1]).toMatchObject({
      total: 2,
      playlist: 0.5,
      unknown: 0.5,
    });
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

  it("TEST 집단은 참여자별 행과 집단 평균에 넣지 않는다", () => {
    const report = run(db);
    expect(report.byParticipant.map((r) => r.groupCode).sort()).toEqual([
      "CON",
      "EXP",
    ]);
    expect(report.groupAverage.EXP[1].participantCount).toBe(1);
    expect(report.groupAverage.CON[1].participantCount).toBe(1);
  });

  it("참여자는 지문으로만 나오고 원본 anonymousId는 보고서 어디에도 없다", () => {
    const report = run(db);
    expect(report.byParticipant.map((r) => r.participant).sort()).toEqual(
      [fingerprint("anon-exp"), fingerprint("anon-con")].sort(),
    );
    expect(JSON.stringify(report)).not.toContain("anon-");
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
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "referrer-trend-"));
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
      tables: ["participants", "video_events"],
    });

    const outPath = main({
      argv: [dbPath],
      env: { DB_ENCRYPTION_KEY: KEY },
      outDir,
    });

    const report = JSON.parse(fs.readFileSync(outPath, "utf8"));
    expect(report.byParticipant).toHaveLength(1);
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
