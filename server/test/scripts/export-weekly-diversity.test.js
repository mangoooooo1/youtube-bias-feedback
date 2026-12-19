import { describe, it, expect, afterEach } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import {
  computePeriodExport,
  run,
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
 */
function makeDb(participants, events) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE participants (anonymousId TEXT, group_code TEXT, installDate TEXT, participantCode TEXT);
    CREATE TABLE video_events (
      anonymousId TEXT, videoId TEXT, watchedAt TEXT, watchedSeconds REAL,
      wasBackgrounded INTEGER, referrerType TEXT, relatedTrigger TEXT,
      eventId TEXT, resumedFromEventId TEXT
    );
    CREATE TABLE video_metadata (videoId TEXT PRIMARY KEY, categoryId TEXT, durationSeconds INTEGER);
  `);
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
        // 먼저 설치한 기기로는 2구간 첫날, 나중 기기로는 설치 전
        ["anon-a2", "v20", atDay(DAYS_PER_PERIOD)],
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
