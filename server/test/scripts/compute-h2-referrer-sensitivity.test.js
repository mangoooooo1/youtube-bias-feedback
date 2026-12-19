import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3-multiple-ciphers";
import {
  EXCLUSIONS,
  computePeriodSensitivity,
  completedPeriods,
  run,
  main,
  DEFAULT_GROUPS,
} from "../../scripts/compute-h2-referrer-sensitivity.js";
import { aggregateViewing } from "../../pipeline/viewing-aggregate.js";
import {
  BASELINE_DAYS,
  DAYS_PER_PERIOD,
} from "../../pipeline/study-constants.js";
import { TOTAL_PERIODS, periodDay } from "../study-schedule-fixtures.js";

// KST 09-01 설치. p구간 offsetDays일째 KST 시각
const INSTALL = "2026-08-31T15:00:00.000Z";
const at = (p, offsetDays, time) =>
  `${periodDay(INSTALL, p, offsetDays)}T${time}+09:00`;

// 유효 시청(30초 이상), 카테고리·길이 있음
const entry = (categoryId, extra = {}) => ({
  categoryId,
  durationSeconds: 600,
  watchedSeconds: 100,
  wasBackgrounded: 0,
  referrerType: "home_feed",
  relatedTrigger: null,
  ...extra,
});
const bgAutoplay = {
  wasBackgrounded: 1,
  referrerType: "related",
  relatedTrigger: "autoplay",
};

describe("EXCLUSIONS — 제외 조건", () => {
  it("유입 경로 제외 조건은 directSearch 하나다 — 백그라운드 전환 기록은 측정 민감도의 backgroundZero가 맡는다", () => {
    expect(Object.keys(EXCLUSIONS)).toEqual(["directSearch"]);
  });

  it("directSearch는 검색 유입만 뺀다", () => {
    expect(
      EXCLUSIONS.directSearch(entry("10", { referrerType: "direct_search" })),
    ).toBe(true);
    expect(
      EXCLUSIONS.directSearch(entry("10", { referrerType: "related" })),
    ).toBe(false);
    expect(EXCLUSIONS.directSearch(entry("10", { referrerType: null }))).toBe(
      false,
    );
  });
});

describe("computePeriodSensitivity — 기간 하나의 계산", () => {
  it("주 분석 값은 같은 영상으로 aggregateViewing을 돌린 값과 같다", () => {
    const entries = [entry("10"), entry("20"), entry("20", bgAutoplay)];
    const r = computePeriodSensitivity(entries);
    expect(r.weightedEntropy).toBe(aggregateViewing(entries).weightedEntropy);
    expect(r.validCount).toBe(3);
  });

  it("제외 조건에 걸린 영상만 빼고 다시 계산한다", () => {
    // 두 분야 같은 시간 → 제외하면 한 분야만 남아 entropy 0
    const entries = [
      entry("10"),
      entry("20", bgAutoplay),
      entry("20", { referrerType: "direct_search" }),
    ];
    const r = computePeriodSensitivity(entries);
    expect(r.weightedEntropy).toBeGreaterThan(0);
    expect(r.directSearch.excludedCount).toBe(1);
    expect(r.directSearch.weightedEntropy).toBe(
      aggregateViewing([entries[0], entries[1]]).weightedEntropy,
    );
  });

  it("excludedCount는 잠깐 본 영상도 센다", () => {
    const r = computePeriodSensitivity([
      entry("10"),
      entry("20", { referrerType: "direct_search", watchedSeconds: 5 }),
    ]);
    expect(r.validCount).toBe(1);
    expect(r.directSearch.excludedCount).toBe(1);
  });

  it("영상이 없으면 weightedEntropy는 null이다", () => {
    expect(computePeriodSensitivity([])).toEqual({
      validCount: 0,
      weightedEntropy: null,
      directSearch: { excludedCount: 0, validCount: 0, weightedEntropy: null },
    });
  });

  it("조건별 validCount는 빼고 남은 영상의 유효 시청 수다 — 잠깐 본 영상은 세지 않는다", () => {
    const entries = [
      entry("10"),
      entry("20", { watchedSeconds: 5 }),
      entry("20", { referrerType: "direct_search" }),
    ];
    const r = computePeriodSensitivity(entries);
    expect(r.validCount).toBe(2);
    expect(r.directSearch.validCount).toBe(1);
    expect(r.directSearch.validCount).toBe(
      aggregateViewing([entries[0], entries[1]]).validCount,
    );
  });

  it("잠깐 본 영상이 빠지면 excludedCount만 늘고 조건별 validCount는 주 분석과 같다", () => {
    const r = computePeriodSensitivity([
      entry("10"),
      entry("20", { referrerType: "direct_search", watchedSeconds: 5 }),
    ]);
    expect(r.directSearch.excludedCount).toBe(1);
    expect(r.directSearch.validCount).toBe(r.validCount);
    expect(r.directSearch.validCount).toBe(1);
  });
});

describe("completedPeriods", () => {
  it("오늘(KST) 이전에 끝난 기간만 돌려준다", () => {
    // 3구간 둘째 날 00:00이면 1·2구간만 끝났다
    const periods = completedPeriods(INSTALL, new Date(at(3, 1, "00:00:00")));
    expect(periods).toEqual(
      [1, 2].map((p) => ({
        periodIndex: p,
        periodStart: periodDay(INSTALL, p),
        periodEnd: periodDay(INSTALL, p, DAYS_PER_PERIOD - 1),
        isBaseline: (p - 1) * DAYS_PER_PERIOD < BASELINE_DAYS ? 1 : 0,
      })),
    );
  });
});

describe("run — DB 조회", () => {
  let db;
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`
      CREATE TABLE participants (anonymousId TEXT, group_code TEXT, installDate TEXT);
      CREATE TABLE video_events (
        anonymousId TEXT, videoId TEXT, watchedAt TEXT, watchedSeconds REAL,
        wasBackgrounded INTEGER, referrerType TEXT, relatedTrigger TEXT,
        eventId TEXT, resumedFromEventId TEXT
      );
      CREATE TABLE video_metadata (videoId TEXT PRIMARY KEY, categoryId TEXT, durationSeconds INTEGER);
    `);
    const addP = db.prepare("INSERT INTO participants VALUES (?,?,?)");
    addP.run("anon-exp", "EXP", INSTALL);
    addP.run("anon-test", "TEST-EXP", INSTALL);
    const addM = db.prepare("INSERT INTO video_metadata VALUES (?,?,?)");
    addM.run("v10", "10", 600);
    addM.run("v20", "20", 600);
    const addE = db.prepare(
      "INSERT INTO video_events (anonymousId, videoId, watchedAt, watchedSeconds, wasBackgrounded, referrerType, relatedTrigger) VALUES (?,?,?,?,?,?,?)",
    );
    // 1구간: 두 분야 + 백그라운드 자동재생 1건
    addE.run(
      "anon-exp",
      "v10",
      at(1, 0, "10:00:00"),
      100,
      0,
      "home_feed",
      null,
    );
    addE.run(
      "anon-exp",
      "v20",
      at(1, 1, "10:00:00"),
      100,
      1,
      "related",
      "autoplay",
    );
    // KST로는 2구간 첫날 01:00. UTC 날짜만 보면 전날(1구간)로 잘못 들어간다
    addE.run(
      "anon-exp",
      "v10",
      new Date(at(2, 0, "01:00:00")).toISOString(),
      100,
      0,
      "direct_search",
      null,
    );
    // 아직 안 끝난 3구간
    addE.run(
      "anon-exp",
      "v20",
      at(3, 1, "10:00:00"),
      100,
      0,
      "home_feed",
      null,
    );
    addE.run(
      "anon-test",
      "v10",
      at(1, 0, "10:00:00"),
      100,
      0,
      "home_feed",
      null,
    );
  });
  afterEach(() => db.close());

  const report = () =>
    run(db, {
      groups: DEFAULT_GROUPS,
      now: new Date(at(3, 1, "12:00:00")),
    });

  it("대상 그룹 참여자의 완료된 기간만 행으로 만든다", () => {
    const { rows, groups } = report();
    expect(groups).toEqual(["EXP", "CON"]);
    expect(rows.map((r) => r.periodIndex)).toEqual([1, 2]);
    expect(rows.every((r) => r.groupCode === "EXP")).toBe(true);
  });

  it("영상을 KST 날짜 기준으로 기간에 넣고 카테고리를 붙여 계산한다", () => {
    const [p1, p2] = report().rows;
    expect(p1.validCount).toBe(2);
    expect(p1.weightedEntropy).toBeGreaterThan(0);
    expect(p2.validCount).toBe(1);
    expect(p2.directSearch).toEqual({
      excludedCount: 1,
      validCount: 0,
      weightedEntropy: null,
    });
  });

  it("참여자는 지문으로만 나온다", () => {
    const r = report();
    expect(r.rows[0].participant).toMatch(/^[0-9a-f]{10}$/);
    expect(JSON.stringify(r)).not.toContain("anon-exp");
  });
});

describe("main — 암호화 DB 파일로 실행", () => {
  const KEY = "test-key";
  let dir;
  let dbPath;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "h2-sensitivity-"));
    dbPath = path.join(dir, "test.db");
    const db = new Database(dbPath);
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(KEY));
    db.exec(`
      CREATE TABLE participants (anonymousId TEXT, group_code TEXT, installDate TEXT);
      CREATE TABLE video_events (
        anonymousId TEXT, videoId TEXT, watchedAt TEXT, watchedSeconds REAL,
        wasBackgrounded INTEGER, referrerType TEXT, relatedTrigger TEXT,
        eventId TEXT, resumedFromEventId TEXT
      );
      CREATE TABLE video_metadata (videoId TEXT PRIMARY KEY, categoryId TEXT, durationSeconds INTEGER);
      INSERT INTO participants VALUES ('anon-1', 'CON', '2026-01-01T00:00:00.000Z');
    `);
    db.close();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("기본 그룹(EXP·CON)으로 계산해 JSON으로 저장한다", () => {
    const outPath = main({
      argv: [dbPath],
      env: { DB_ENCRYPTION_KEY: KEY },
      outDir: path.join(dir, "out"),
    });
    const report = JSON.parse(fs.readFileSync(outPath, "utf8"));
    expect(report.groups).toEqual(["EXP", "CON"]);
    // 설치일이 오래전이라 모든 구간이 완료됨
    expect(report.rows).toHaveLength(TOTAL_PERIODS);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining(`참여자 1명, 기간 ${TOTAL_PERIODS}행`),
    );
  });

  it("DB 파일이 없거나 키가 없으면 저장하지 않고 실패로 끝난다", () => {
    expect(
      main({
        argv: [path.join(dir, "none.db")],
        env: { DB_ENCRYPTION_KEY: KEY },
      }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    expect(main({ argv: [], env: { SOURCE_DB_PATH: dbPath } })).toBeNull();
    expect(process.exitCode).toBe(1);
  });
});

describe("computePeriodSensitivity — 멈췄다 이어 본 기록", () => {
  // 같은 영상을 멈췄다 다시 재생해 나뉜 두 기록. 뒤 기록은 이동으로 생긴 게 아니라 유입 경로가 unknown이다
  const split = (first, second = {}) => [
    entry("20", {
      eventId: "e1",
      watchedAt: "2026-09-02T10:00:00+09:00",
      ...first,
    }),
    entry("20", {
      eventId: "e2",
      resumedFromEventId: "e1",
      watchedAt: "2026-09-02T10:30:00+09:00",
      referrerType: "unknown",
      ...second,
    }),
  ];

  it("한 시청으로 합친 뒤 맨 앞 기록이 검색 유입이면 이어 본 부분까지 함께 빼고, 제외 수는 시청 1건이다", () => {
    const entries = [entry("10"), ...split({ referrerType: "direct_search" })];
    const r = computePeriodSensitivity(entries);

    expect(r.validCount).toBe(2);
    expect(r.directSearch.excludedCount).toBe(1);
    // 남는 건 음악 하나뿐이라 entropy 0
    expect(r.directSearch.weightedEntropy).toBe(0);
  });

  it("이어 본 기록을 함께 빼도 조건별 validCount는 시청 1건만 줄어든다", () => {
    const entries = [entry("10"), ...split({ referrerType: "direct_search" })];
    const r = computePeriodSensitivity(entries);

    expect(r.validCount).toBe(2);
    expect(r.directSearch.validCount).toBe(1);
  });
});
