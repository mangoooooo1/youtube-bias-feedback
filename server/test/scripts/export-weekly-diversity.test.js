import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3-multiple-ciphers";
import {
  computePeriodExport,
  run,
  encryptExport,
  decryptExport,
  main,
  EXPORT_FORMAT,
} from "../../scripts/export-weekly-diversity.js";
import {
  VARIANTS,
  computePeriodMeasurementSensitivity,
} from "../../scripts/compute-h2-measurement-sensitivity.js";
import {
  DEFAULT_GROUPS,
  computePeriodSensitivity,
} from "../../scripts/compute-h2-referrer-sensitivity.js";
import { fingerprint } from "../../scripts/fingerprint.js";
import { aggregateViewing } from "../../pipeline/viewing-aggregate.js";
import {
  TOTAL_DAYS,
  DAYS_PER_PERIOD,
  BASELINE_DAYS,
} from "../../pipeline/study-constants.js";
import { TOTAL_PERIODS, kstDay } from "../study-schedule-fixtures.js";

// KST 09-01 설치
const INSTALL = "2026-08-31T15:00:00.000Z";
// 설치일부터 offset일째 KST 시각
const atDay = (offset, time = "10:00:00") =>
  `${kstDay(INSTALL, offset)}T${time}+09:00`;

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

describe("computePeriodExport — 기간 하나의 값", () => {
  const records = [
    entry("10"),
    entry("20", { watchedSeconds: 300 }),
    entry("20", { referrerType: "direct_search" }),
    entry("24", { watchedSeconds: 3 * 3600, durationSeconds: 4 * 3600 }),
    entry("24", {
      wasBackgrounded: 1,
      watchedSeconds: 2 * 3600,
      durationSeconds: 3 * 3600,
    }),
    entry("10", { watchedSeconds: 5 }),
  ];

  it("주 분석 값은 같은 기록으로 aggregateViewing을 돌린 값과 같다", () => {
    const r = computePeriodExport(records);
    const main = aggregateViewing(records);
    expect(r.validCount).toBe(main.validCount);
    expect(r.entropy).toBe(main.entropy);
    expect(r.weightedEntropy).toBe(main.weightedEntropy);
    expect(r.entropy).toBeGreaterThan(0);
  });

  it("측정 정의 조건은 측정 민감도 값과, directSearch는 유입 경로 민감도 값과 같다", () => {
    const r = computePeriodExport(records);
    const measurement = computePeriodMeasurementSensitivity(records);
    for (const name of Object.keys(VARIANTS)) {
      expect(r[name]).toEqual(measurement[name]);
    }
    expect(r.directSearch).toEqual(
      computePeriodSensitivity(records).directSearch,
    );
  });

  it("칸은 주 분석 3개와 민감도 조건 8개다", () => {
    expect(Object.keys(computePeriodExport(records))).toEqual([
      "validCount",
      "entropy",
      "weightedEntropy",
      ...Object.keys(VARIANTS),
      "directSearch",
    ]);
    expect(Object.keys(VARIANTS)).toHaveLength(7);
  });

  it("영상이 없으면 entropy도 weightedEntropy처럼 null이다", () => {
    // 집계는 빈 분포의 entropy를 0으로 낸다
    expect(aggregateViewing([]).entropy).toBe(0);
    const r = computePeriodExport([]);
    expect(r.validCount).toBe(0);
    expect(r.entropy).toBeNull();
    expect(r.weightedEntropy).toBeNull();
  });

  it("잠깐 본 영상만 있으면 유효 영상이 0개라 entropy는 null이다", () => {
    const r = computePeriodExport([entry("10", { watchedSeconds: 5 })]);
    expect(r.validCount).toBe(0);
    expect(r.entropy).toBeNull();
  });

  it("유효 영상이 있어도 분야를 모두 모르면 entropy는 null이다", () => {
    const unknown = [entry(null), entry(null)];
    expect(aggregateViewing(unknown).entropy).toBe(0);
    const r = computePeriodExport(unknown);
    expect(r.validCount).toBe(2);
    expect(r.entropy).toBeNull();
    expect(r.weightedEntropy).toBeNull();
  });

  it("한 분야만 봤으면 entropy는 null이 아니라 0이다", () => {
    const r = computePeriodExport([entry("10"), entry("10")]);
    expect(r.entropy).toBe(0);
    expect(r.weightedEntropy).toBe(0);
  });
});

/**
 * 참여자·영상 기록으로 메모리 DB를 만든다.
 * 참여자 [ID, 집단, 설치일, 참여 코드(없으면 null)], 기록 [ID, 영상, 시각, 시청 초(기본 100)]
 * 오늘 리뷰 이력 [ID, 리뷰 날짜, 영상 수]는 넣은 순서가 생성 순서다.
 * file·key를 주면 암호화 DB 파일로 만든다.
 */
function makeDb(
  participants,
  events,
  { file = ":memory:", key, reviews = [] } = {},
) {
  const db = new Database(file);
  if (key) {
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(key));
  }
  db.exec(`
    CREATE TABLE participants (anonymousId TEXT, group_code TEXT, installDate TEXT, participantCode TEXT);
    CREATE TABLE video_events (
      anonymousId TEXT, videoId TEXT, watchedAt TEXT, watchedSeconds REAL,
      wasBackgrounded INTEGER, referrerType TEXT, relatedTrigger TEXT,
      eventId TEXT, resumedFromEventId TEXT
    );
    CREATE TABLE video_metadata (videoId TEXT PRIMARY KEY, categoryId TEXT, durationSeconds INTEGER);
    CREATE TABLE today_review_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, anonymousId TEXT NOT NULL,
      reviewDate TEXT NOT NULL, validVideoCount INTEGER
    );
  `);
  const addR = db.prepare(
    "INSERT INTO today_review_versions (anonymousId, reviewDate, validVideoCount) VALUES (?,?,?)",
  );
  for (const r of reviews) addR.run(...r);
  const addP = db.prepare("INSERT INTO participants VALUES (?,?,?,?)");
  for (const [id, group, installDate, code = null] of participants) {
    addP.run(id, group, installDate, code);
  }
  const addM = db.prepare("INSERT INTO video_metadata VALUES (?,?,?)");
  addM.run("v10", "10", 600);
  addM.run("v20", "20", 600);
  addM.run("vNone", null, 600);
  const addE = db.prepare(
    "INSERT INTO video_events (anonymousId, videoId, watchedAt, watchedSeconds, wasBackgrounded, referrerType) VALUES (?,?,?,?,0,'home_feed')",
  );
  for (const [id, videoId, watchedAt, seconds = 100] of events) {
    addE.run(id, videoId, watchedAt, seconds);
  }
  return db;
}

const rowsOf = (report, groupCode) =>
  report.rows.filter((r) => r.groupCode === groupCode);

describe("run — 지금 일정", () => {
  let db;
  afterEach(() => db.close());

  // 모든 기간이 끝난 뒤
  const now = new Date(atDay(TOTAL_DAYS + 10, "12:00:00"));
  const report = () => run(db, { groups: DEFAULT_GROUPS, now });

  const setup = () => {
    db = makeDb(
      [
        ["anon-exp", "EXP", INSTALL],
        ["anon-con", "CON", INSTALL],
        ["anon-test", "TEST-EXP", INSTALL],
      ],
      [
        ["anon-exp", "v10", atDay(-1)], // 설치 전날
        ["anon-exp", "v10", atDay(0, "00:10:00")], // 첫 기간 첫날
        ["anon-exp", "v20", atDay(TOTAL_DAYS - 1, "23:50:00")], // 마지막 기간 마지막 날
        ["anon-exp", "v20", atDay(TOTAL_DAYS)], // 종료 다음 날
        ["anon-con", "v10", atDay(0)],
        ["anon-test", "v10", atDay(0)],
      ],
    );
  };

  it("EXP·CON 참여자마다 끝난 기간 수만큼 행을 낸다 — TEST는 빠진다", () => {
    setup();
    const r = report();
    expect(rowsOf(r, "EXP")).toHaveLength(TOTAL_PERIODS);
    expect(rowsOf(r, "CON")).toHaveLength(TOTAL_PERIODS);
    expect(r.rows).toHaveLength(2 * TOTAL_PERIODS);
  });

  it("설치 전날·종료 다음 날 기록은 어느 기간에도 들어가지 않는다", () => {
    setup();
    const exp = rowsOf(report(), "EXP");
    expect(exp.map((r) => r.validCount)).toEqual(
      exp.map((_, i) => (i === 0 || i === TOTAL_PERIODS - 1 ? 1 : 0)),
    );
  });

  it("기록이 없는 기간은 validCount 0, entropy·weightedEntropy null이다", () => {
    setup();
    const empty = rowsOf(report(), "CON").slice(1);
    expect(empty.length).toBeGreaterThan(0);
    for (const row of empty) {
      expect(row.validCount).toBe(0);
      expect(row.entropy).toBeNull();
      expect(row.weightedEntropy).toBeNull();
    }
  });

  it("참여자는 지문으로만 나온다", () => {
    setup();
    const r = report();
    for (const row of r.rows) expect(row.participant).toMatch(/^[0-9a-f]{10}$/);
    expect(JSON.stringify(r)).not.toContain("anon-");
  });

  it("리포트 머리에 지금 일정 상수가 적힌다", () => {
    setup();
    const r = report();
    expect(r.totalDays).toBe(TOTAL_DAYS);
    expect(r.daysPerPeriod).toBe(DAYS_PER_PERIOD);
    expect(r.baselineDays).toBe(BASELINE_DAYS);
    expect(r.groups).toEqual(["EXP", "CON"]);
  });
});

describe("run — 본 연구 일정(42일, 기간 7일, 기준선 14일)", () => {
  const MAIN_SCHEDULE = { totalDays: 42, daysPerPeriod: 7, baselineDays: 14 };
  let db;
  afterEach(() => db.close());

  const report = () => {
    db = makeDb(
      [["anon-exp", "EXP", INSTALL]],
      [
        ["anon-exp", "v10", atDay(13, "23:50:00")], // 기준선 마지막 날
        ["anon-exp", "v20", atDay(14, "00:10:00")], // 개입 첫날
        ["anon-exp", "v10", atDay(41)], // 마지막 날
        ["anon-exp", "v20", atDay(42)], // 종료 다음 날
      ],
    );
    return run(db, {
      groups: ["EXP"],
      now: new Date(atDay(50)),
      schedule: MAIN_SCHEDULE,
    });
  };

  it("7일짜리 기간 6개를 내고 앞의 2개가 기준선이다", () => {
    const { rows } = report();
    expect(rows.map((r) => r.periodIndex)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(rows.map((r) => r.isBaseline)).toEqual([1, 1, 0, 0, 0, 0]);
    expect(rows.map((r) => [r.periodStart, r.periodEnd])).toEqual(
      [0, 1, 2, 3, 4, 5].map((i) => [
        kstDay(INSTALL, i * 7),
        kstDay(INSTALL, i * 7 + 6),
      ]),
    );
  });

  it("기준선 마지막 날과 개입 첫날 기록이 각자 그 주에 들어가고, 종료 다음 날 기록은 빠진다", () => {
    const { rows } = report();
    expect(rows.map((r) => r.validCount)).toEqual([0, 1, 1, 0, 0, 1]);
  });

  it("리포트 머리에 넘긴 일정이 적힌다", () => {
    const r = report();
    expect(r.totalDays).toBe(42);
    expect(r.daysPerPeriod).toBe(7);
    expect(r.baselineDays).toBe(14);
  });

  it("아직 안 끝난 주는 행이 없다", () => {
    db = makeDb([["anon-exp", "EXP", INSTALL]], []);
    // 3주째 둘째 날이면 1·2주만 끝났다
    const { rows } = run(db, {
      groups: ["EXP"],
      now: new Date(atDay(15)),
      schedule: MAIN_SCHEDULE,
    });
    expect(rows.map((r) => r.periodIndex)).toEqual([1, 2]);
  });

  it("사람마다 기준선·개입기에서 weightedEntropy가 있는 주 수를 낸다", () => {
    db = makeDb(
      [["anon-exp", "EXP", INSTALL]],
      [
        ["anon-exp", "v10", atDay(0)], // 1주: 점수 있음
        ["anon-exp", "v10", atDay(7), 5], // 2주: 잠깐 본 영상만 → 점수 없음
        ["anon-exp", "v20", atDay(14)], // 3주: 점수 있음
        ["anon-exp", "vNone", atDay(21)], // 4주: 분야 모름 → 점수 없음
        ["anon-exp", "v10", atDay(35)], // 6주: 점수 있음
      ],
    );
    const r = run(db, {
      groups: ["EXP"],
      now: new Date(atDay(50)),
      schedule: MAIN_SCHEDULE,
    });
    expect(r.rows.map((row) => row.weightedEntropy !== null)).toEqual([
      true,
      false,
      true,
      false,
      false,
      true,
    ]);
    expect(r.participants).toEqual([
      expect.objectContaining({
        baselineScoredPeriods: 1,
        interventionScoredPeriods: 2,
      }),
    ]);
  });
});

describe("run — 한 사람 단위(두 기기·차수)", () => {
  let db;
  afterEach(() => db?.close());

  const now = new Date(atDay(TOTAL_DAYS + 10, "12:00:00"));
  // 두 번째 기기는 다음 주(09-08)에 설치했다. DB에는 먼저 들어 있다
  const LATER_INSTALL = `${kstDay(INSTALL, 7)}T00:00:00+09:00`;
  const setup = () => {
    db = makeDb(
      [
        ["anon-a2", "EXP", LATER_INSTALL, "VL-AAAA"],
        ["anon-a1", "EXP", INSTALL, "VL-AAAA"],
        ["anon-b1", "CON", INSTALL, null],
        ["anon-b2", "CON", INSTALL, null],
      ],
      [
        ["anon-a1", "v10", atDay(0)],
        // 나중 기기 설치 당일(설치 뒤), 먼저 설치한 기기로는 2구간
        ["anon-a2", "v20", atDay(7)],
      ],
    );
    return run(db, { groups: DEFAULT_GROUPS, now });
  };
  const personOf = (r, id) =>
    r.participants.find((p) => p.participant === fingerprint(id));

  it("같은 참여 코드의 두 ID는 한 사람이 되고, 먼저 설치한 기기 ID의 지문으로 나온다", () => {
    const r = setup();
    const a = personOf(r, "anon-a1");
    expect(a.deviceCount).toBe(2);
    expect(personOf(r, "anon-a2")).toBeUndefined();
    expect(
      r.rows.filter((row) => row.participant === a.participant),
    ).toHaveLength(TOTAL_PERIODS);
  });

  it("두 기기 기록을 합쳐 먼저 설치한 기기의 기간으로 나눈다", () => {
    const r = setup();
    const rows = r.rows.filter(
      (row) => row.participant === fingerprint("anon-a1"),
    );
    expect(rows[0].periodStart).toBe(kstDay(INSTALL, 0));
    expect(rows.map((row) => row.validCount)).toEqual(
      rows.map((_, i) => (i < 2 ? 1 : 0)),
    );
  });

  it("차수는 먼저 설치한 날이 든 주의 월요일이고 행마다 붙는다", () => {
    const r = setup();
    // 09-01(화) 설치 → 08-31(월)
    expect(personOf(r, "anon-a1").cohort).toBe("2026-08-31");
    expect(r.rows.every((row) => row.cohort === "2026-08-31")).toBe(true);
  });

  it("참여 코드가 없는 ID는 서로 묶지 않고 각자 한 사람이다", () => {
    const r = setup();
    expect(r.participants).toHaveLength(3);
    expect(personOf(r, "anon-b1").deviceCount).toBe(1);
    expect(personOf(r, "anon-b2").deviceCount).toBe(1);
  });

  it("출력에 원본 ID와 참여 코드가 없다", () => {
    const text = JSON.stringify(setup());
    expect(text).not.toContain("anon-");
    expect(text).not.toContain("VL-AAAA");
  });

  it("설치일을 읽을 수 없는 참여자가 있으면 인원수만 알리고 멈춘다", () => {
    db = makeDb([["anon-bad", "EXP", "not-a-date", "VL-BAD1"]], []);
    let error;
    try {
      run(db, { now });
    } catch (err) {
      error = err;
    }
    expect(error.message).toMatch(/설치일을 읽을 수 없는.*1명/);
    expect(error.message).not.toContain("anon-bad");
    expect(error.message).not.toContain("VL-BAD1");
  });

  it("두 ID의 지문이 겹치면 다른 사람을 한 사람으로 세지 않도록 멈춘다", () => {
    // 지문(앞 10자)이 같은 두 ID를 미리 찾아 둔 값
    const A = "anon-collide-301869";
    const B = "anon-collide-921556";
    expect(fingerprint(A)).toBe(fingerprint(B));
    db = makeDb(
      [
        [A, "EXP", INSTALL, "VL-COL1"],
        [B, "CON", INSTALL, "VL-COL2"],
      ],
      [],
    );
    expect(() => run(db, { now })).toThrow("지문이 겹치는");
  });
});

describe("run — 설치 시각보다 이른 기록", () => {
  let db;
  afterEach(() => db?.close());
  const now = new Date(atDay(TOTAL_DAYS + 10, "12:00:00"));

  it("설치 시각보다 이른 기록은 설치 당일 것도 빼고, 설치 시각과 같거나 늦은 기록은 1주에 넣는다", () => {
    const installedPm = `${kstDay(INSTALL, 0)}T15:00:00+09:00`;
    db = makeDb(
      [["anon-pm", "EXP", installedPm]],
      [
        ["anon-pm", "v10", atDay(-1)], // 설치 전날
        ["anon-pm", "v10", atDay(0, "09:00:00")], // 설치 당일, 설치 전
        ["anon-pm", "v10", installedPm], // 설치 시각과 같음
        ["anon-pm", "v20", atDay(0, "16:00:00")],
      ],
    );
    const r = run(db, { groups: ["EXP"], now });
    expect(r.rows[0].periodStart).toBe(kstDay(INSTALL, 0));
    expect(r.rows[0].validCount).toBe(2);
    expect(r.preInstallExcludedRecords).toBe(2);
  });

  it("두 기기 참여자는 기기마다 그 기기의 설치 시각으로 자른다", () => {
    // 나중 기기는 2구간 둘째 날에 설치했다
    const later = `${kstDay(INSTALL, DAYS_PER_PERIOD + 1)}T00:00:00+09:00`;
    db = makeDb(
      [
        ["anon-a1", "EXP", INSTALL, "VL-AAAA"],
        ["anon-a2", "EXP", later, "VL-AAAA"],
      ],
      [
        // 둘 다 2구간 첫날이다. 나중 기기로는 설치 전이다
        ["anon-a1", "v10", atDay(DAYS_PER_PERIOD)],
        ["anon-a2", "v20", atDay(DAYS_PER_PERIOD)],
      ],
    );
    const r = run(db, { groups: ["EXP"], now });
    expect(r.rows.map((row) => row.validCount)).toEqual(
      r.rows.map((_, i) => (i === 1 ? 1 : 0)),
    );
    expect(r.preInstallExcludedRecords).toBe(1);
  });

  it("뺀 기록이 없으면 리포트 머리의 수는 0이다", () => {
    db = makeDb([["anon-1", "EXP", INSTALL]], [["anon-1", "v10", atDay(0)]]);
    expect(run(db, { groups: ["EXP"], now }).preInstallExcludedRecords).toBe(0);
  });

  it("시각을 읽을 수 없는 기록은 설치 전으로 세지 않고, 어느 주에도 들어가지 않는다", () => {
    db = makeDb(
      [["anon-1", "EXP", INSTALL]],
      [
        ["anon-1", "v10", "not-a-time"],
        ["anon-1", "v10", atDay(0)],
      ],
    );
    const r = run(db, { groups: ["EXP"], now });
    expect(r.preInstallExcludedRecords).toBe(0);
    expect(r.rows.map((row) => row.validCount)).toEqual(
      r.rows.map((_, i) => (i === 0 ? 1 : 0)),
    );
  });
});

describe("run — 지연 오염 판정(본 연구 일정, 개입은 14일째부터)", () => {
  const SCHEDULE = { totalDays: 42, daysPerPeriod: 7, baselineDays: 14 };
  const day = (offset) => kstDay(INSTALL, offset);
  let db;
  afterEach(() => db?.close());

  /** 사람별 요약을 지문으로 찾는 함수 */
  const judge = (participants, events, reviews, now = new Date(atDay(50))) => {
    db = makeDb(participants, events, { reviews });
    const { participants: people } = run(db, {
      groups: ["EXP", "CON", "TEST-EXP"],
      now,
      schedule: SCHEDULE,
    });
    return (id) => people.find((p) => p.participant === fingerprint(id));
  };
  const EXP = [["anon-e", "EXP", INSTALL, "VL-E"]];

  it("그날 리뷰 마지막 판의 영상 수가 다시 센 수보다 적으면 지연 오염이다", () => {
    const of = judge(
      EXP,
      [
        ["anon-e", "v10", atDay(14)],
        ["anon-e", "v20", atDay(14, "11:00:00")],
      ],
      [["anon-e", day(14), 1]],
    );
    expect(of("anon-e")).toMatchObject({
      delayContaminated: true,
      delayContaminatedDays: 1,
    });
  });

  it("리뷰가 없던 날에 유효 기록이 있으면 0개로 보고 오염이다", () => {
    const of = judge(EXP, [["anon-e", "v10", atDay(20)]], []);
    expect(of("anon-e").delayContaminated).toBe(true);
  });

  it("마지막 판의 영상 수가 비어 있으면 앞 판 값을 쓰지 않고 0개로 본다", () => {
    const of = judge(
      EXP,
      [["anon-e", "v10", atDay(20)]],
      [
        ["anon-e", day(20), 1],
        ["anon-e", day(20), null],
      ],
    );
    expect(of("anon-e").delayContaminated).toBe(true);
  });

  it("리뷰 수가 다시 센 수와 같거나 많으면 오염이 아니다", () => {
    const of = judge(
      EXP,
      [
        ["anon-e", "v10", atDay(14)],
        ["anon-e", "v20", atDay(14, "11:00:00")],
        ["anon-e", "v10", atDay(15)],
      ],
      [
        ["anon-e", day(14), 2],
        ["anon-e", day(15), 3],
      ],
    );
    expect(of("anon-e")).toMatchObject({
      delayContaminated: false,
      delayContaminatedDays: 0,
    });
  });

  it("그날 리뷰는 마지막 판만 본다", () => {
    const twoVideos = (id) => [
      [id, "v10", atDay(14)],
      [id, "v20", atDay(14, "11:00:00")],
    ];
    const of = judge(
      [
        ["anon-up", "EXP", INSTALL, "VL-UP"],
        ["anon-down", "EXP", INSTALL, "VL-DOWN"],
      ],
      [...twoVideos("anon-up"), ...twoVideos("anon-down")],
      [
        ["anon-up", day(14), 1],
        ["anon-up", day(14), 2],
        ["anon-down", day(14), 2],
        ["anon-down", day(14), 1],
      ],
    );
    expect(of("anon-up").delayContaminated).toBe(false);
    expect(of("anon-down").delayContaminated).toBe(true);
  });

  it("시청 시간이 안 온 영상과 잠깐 본 영상은 다시 셀 때도 세지 않는다", () => {
    const of = judge(
      EXP,
      [
        ["anon-e", "v10", atDay(14), null],
        ["anon-e", "v20", atDay(14, "11:00:00"), 5],
      ],
      [],
    );
    expect(of("anon-e").delayContaminated).toBe(false);
  });

  it("기준선 날과 아직 안 끝난 주의 날은 보지 않는다", () => {
    // 22일째(4주째 둘째 날)면 3주까지 끝났다
    const of = judge(
      EXP,
      [
        ["anon-e", "v10", atDay(13)],
        ["anon-e", "v10", atDay(20)],
        ["anon-e", "v10", atDay(21)],
      ],
      [],
      new Date(atDay(22)),
    );
    expect(of("anon-e").delayContaminatedDays).toBe(1);
  });

  it("날짜는 KST 시청 날짜로 맞춘다 — UTC로는 전날인 개입 첫날 00:30 기록도 그날 기록이다", () => {
    const of = judge(
      EXP,
      [["anon-e", "v10", new Date(atDay(14, "00:30:00")).toISOString()]],
      [["anon-e", day(13), 1]],
    );
    expect(of("anon-e").delayContaminatedDays).toBe(1);
  });

  it("대조군은 판정하지 않고, 사전 테스트 실험군은 판정한다", () => {
    const of = judge(
      [
        ["anon-c", "CON", INSTALL, "VL-C"],
        ["anon-t", "TEST-EXP", INSTALL, "VL-T"],
      ],
      [
        ["anon-c", "v10", atDay(14)],
        ["anon-t", "v10", atDay(14)],
      ],
      [],
    );
    expect(of("anon-c")).toMatchObject({
      delayContaminated: null,
      delayContaminatedDays: null,
    });
    expect(of("anon-t").delayContaminated).toBe(true);
  });

  it("두 기기 참여자는 기기마다 그 기기의 리뷰와 기록으로 비교하고, 같은 날은 한 번만 센다", () => {
    const LATER = `${day(1)}T00:00:00+09:00`;
    const of = judge(
      [
        ["anon-a1", "EXP", INSTALL, "VL-A"],
        ["anon-a2", "EXP", LATER, "VL-A"],
        ["anon-b1", "EXP", INSTALL, "VL-B"],
        ["anon-b2", "EXP", LATER, "VL-B"],
        ["anon-c1", "EXP", INSTALL, "VL-C"],
        ["anon-c2", "EXP", LATER, "VL-C"],
      ],
      ["anon-a1", "anon-a2", "anon-b1", "anon-b2", "anon-c1", "anon-c2"].map(
        (id) => [id, "v10", atDay(14)],
      ),
      [
        // A: 기기마다 자기 기록을 다 담았다
        ["anon-a1", day(14), 1],
        ["anon-a2", day(14), 1],
        // B: 두 번째 기기 리뷰가 없다
        ["anon-b1", day(14), 1],
        // C: 두 기기 모두 리뷰가 없다
      ],
    );
    expect(of("anon-a1").delayContaminated).toBe(false);
    expect(of("anon-b1").delayContaminatedDays).toBe(1);
    expect(of("anon-c1").delayContaminatedDays).toBe(1);
  });

  it("다시 셀 때도 그 기기의 설치 시각보다 이른 기록은 세지 않는다", () => {
    const of = judge(
      [
        ["anon-a1", "EXP", INSTALL, "VL-A"],
        ["anon-a2", "EXP", `${day(20)}T12:00:00+09:00`, "VL-A"],
      ],
      // 나중 기기 설치 2시간 전
      [["anon-a2", "v10", atDay(20)]],
      [],
    );
    expect(of("anon-a1")).toMatchObject({
      delayContaminated: false,
      delayContaminatedDays: 0,
    });
  });
});

describe("encryptExport / decryptExport — 반출 파일 암호화", () => {
  const KEY = "test-key";
  const report = {
    note: "한글 메모",
    rows: [{ participant: "abcdef0123", weightedEntropy: 1.5 }],
  };

  it("풀면 원래 리포트와 같다 — 한글도 그대로다", () => {
    expect(decryptExport(encryptExport(report, KEY), KEY)).toEqual(report);
  });

  it("봉투에는 형식·키 설정·암호문만 있고 평문 내용은 없다", () => {
    const text = encryptExport(report, KEY);
    const box = JSON.parse(text);
    expect(Object.keys(box)).toEqual([
      "format",
      "kdf",
      "cipher",
      "iv",
      "tag",
      "ciphertext",
    ]);
    expect(box.format).toBe(EXPORT_FORMAT);
    expect(box.kdf).toEqual({
      name: "scrypt",
      N: 16384,
      r: 8,
      p: 1,
      salt: expect.any(String),
    });
    expect(box.cipher).toBe("aes-256-gcm");
    expect(Buffer.from(box.iv, "base64")).toHaveLength(12);
    expect(Buffer.from(box.tag, "base64")).toHaveLength(16);
    expect(text).not.toContain("abcdef0123");
    expect(text).not.toContain("weightedEntropy");
    expect(text).not.toContain("한글");
  });

  it("같은 리포트도 암호화할 때마다 솔트·IV·암호문이 다르다", () => {
    const a = JSON.parse(encryptExport(report, KEY));
    const b = JSON.parse(encryptExport(report, KEY));
    expect(a.kdf.salt).not.toBe(b.kdf.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it("키가 틀리면 풀리지 않는다", () => {
    const text = encryptExport(report, KEY);
    expect(() => decryptExport(text, "wrong-key")).toThrow();
  });

  it("암호문이 바뀌거나 인증 태그가 잘리면 풀리지 않는다", () => {
    const box = JSON.parse(encryptExport(report, KEY));
    const ciphertext = Buffer.from(box.ciphertext, "base64");
    ciphertext[0] ^= 1;
    expect(() =>
      decryptExport(
        JSON.stringify({ ...box, ciphertext: ciphertext.toString("base64") }),
        KEY,
      ),
    ).toThrow();
    const shortTag = Buffer.from(box.tag, "base64").subarray(0, 8);
    expect(() =>
      decryptExport(
        JSON.stringify({ ...box, tag: shortTag.toString("base64") }),
        KEY,
      ),
    ).toThrow();
  });

  it("형식이 다른 파일은 풀지 않는다", () => {
    const box = JSON.parse(encryptExport(report, KEY));
    expect(() =>
      decryptExport(JSON.stringify({ ...box, format: "other" }), KEY),
    ).toThrow("주 단위 반출 파일 형식이 아닙니다");
    expect(() =>
      decryptExport(JSON.stringify({ ...box, cipher: "aes-128-gcm" }), KEY),
    ).toThrow("주 단위 반출 파일 형식이 아닙니다");
  });
});

describe("main — 암호화 DB로 실행해 암호화 파일로 저장", () => {
  const KEY = "test-key";
  let dir;
  let dbPath;
  let outDir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "weekly-export-"));
    dbPath = path.join(dir, "test.db");
    outDir = path.join(dir, "out");
    makeDb(
      [["anon-1", "CON", INSTALL, "VL-ONE1"]],
      [["anon-1", "v10", atDay(0)]],
      { file: dbPath, key: KEY },
    ).close();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const save = (argv = [dbPath], env = { DB_ENCRYPTION_KEY: KEY }) =>
    main({ argv, env, outDir });

  it("암호화한 파일 하나만 저장하고, 풀면 같은 시각으로 run을 돌린 결과와 같다", () => {
    const outPath = save();
    expect(outPath).toMatch(/weekly-diversity-\d+\.json\.enc$/);
    expect(fs.readdirSync(outDir)).toEqual([path.basename(outPath)]);

    const report = decryptExport(fs.readFileSync(outPath, "utf8"), KEY);
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(KEY));
    const expected = run(db, {
      groups: DEFAULT_GROUPS,
      now: new Date(report.generatedAt),
    });
    db.close();
    expect(report).toEqual(expected);
    // 설치일이 오래전이라 모든 기간이 끝났다
    expect(report.rows).toHaveLength(TOTAL_PERIODS);
    expect(report.rows[0].validCount).toBe(1);
  });

  it("저장한 파일에 지문·원본 ID·참여 코드·칸 이름 같은 평문이 없다", () => {
    const text = fs.readFileSync(save(), "utf8");
    expect(text).not.toContain(fingerprint("anon-1"));
    expect(text).not.toContain("anon-1");
    expect(text).not.toContain("VL-ONE1");
    expect(text).not.toContain("weightedEntropy");
  });

  it("콘솔에는 참여자 수·기간 행 수와 저장 경로만 낸다", () => {
    save();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining(`참여자 1명, 기간 ${TOTAL_PERIODS}행`),
    );
    expect(console.log.mock.calls.flat().join("\n")).not.toContain("anon-1");
  });

  it("그룹을 넘기면 그 그룹만 낸다", () => {
    const report = decryptExport(
      fs.readFileSync(save([dbPath, "EXP"]), "utf8"),
      KEY,
    );
    expect(report.groups).toEqual(["EXP"]);
    expect(report.participants).toEqual([]);
  });

  it("DB 파일이 없거나 키가 없으면 아무것도 저장하지 않고 실패로 끝난다", () => {
    expect(save([path.join(dir, "none.db")])).toBeNull();
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    expect(save([], { SOURCE_DB_PATH: dbPath })).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("DB 키가 틀리면 멈추고 출력 폴더를 만들지 않는다", () => {
    expect(() => save([dbPath], { DB_ENCRYPTION_KEY: "wrong-key" })).toThrow();
    expect(fs.existsSync(outDir)).toBe(false);
  });
});
