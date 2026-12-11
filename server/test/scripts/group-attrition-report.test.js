import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3-multiple-ciphers";
import {
  cohortMonday,
  parseWithdrawnList,
  computePeriodStatus,
  scoreStatus,
  mergeByParticipantCode,
  summarizeGroups,
  buildCohortTable,
  collectWarnings,
  collectPeople,
  parseArgs,
  formatReport,
  main,
} from "../../scripts/group-attrition-report.js";
import { aggregateViewing } from "../../pipeline/viewing-aggregate.js";
import { fingerprint } from "../../scripts/fingerprint.js";
import {
  TOTAL_DAYS,
  DAYS_PER_PERIOD,
  BASELINE_DAYS,
  minValidVideosForPeriod,
} from "../../pipeline/study-constants.js";
import { DEFAULT_THRESHOLD_DAYS } from "../../scripts/participant-silence-report.js";
import {
  TOTAL_PERIODS,
  kstMidnight,
  periodDay,
} from "../study-schedule-fixtures.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// 월요일 09:00 KST
const NOW = new Date("2027-01-11T00:00:00.000Z");
// 화면의 "시청이 적은 구간" 기준(유효 영상 수)
const FEW = minValidVideosForPeriod(DAYS_PER_PERIOD);

// 1·2구간이 끝났고 2구간은 어제 끝남
const IN_PROGRESS = kstMidnight(NOW, -2 * DAYS_PER_PERIOD);
// 마지막 구간이 어제 끝나 연구가 끝남
const JUST_ENDED = kstMidnight(NOW, -TOTAL_DAYS);
// 마지막 구간이 두 구간보다 더 전에 끝남
const LONG_ENDED = kstMidnight(NOW, -(TOTAL_DAYS + 2 * DAYS_PER_PERIOD));

const SCORED = { recordCount: FEW, validCount: FEW, hasScore: true };
const FEW_SCORED = {
  recordCount: FEW - 1,
  validCount: FEW - 1,
  hasScore: true,
};
const NO_RECORDS = { recordCount: 0, validCount: 0, hasScore: false };
const SHORT_ONLY = { recordCount: 3, validCount: 0, hasScore: false };
const UNCONFIRMED = { recordCount: 2, validCount: 2, hasScore: false };

function period(installDate, p, status) {
  return {
    periodIndex: p,
    periodStart: periodDay(installDate, p),
    periodEnd: periodDay(installDate, p, DAYS_PER_PERIOD - 1),
    isBaseline: (p - 1) * DAYS_PER_PERIOD < BASELINE_DAYS ? 1 : 0,
    ...status,
  };
}

let personSeq = 0;
function person({
  groupCode = "EXP",
  installDate = IN_PROGRESS,
  cohort,
  ids,
  lastActivityMs = NOW.getTime() - DAY,
  periods = [],
  installDateMismatch = false,
}) {
  personSeq += 1;
  return {
    groupCode,
    installDate,
    cohort: cohort ?? cohortMonday(installDate),
    idFingerprints: ids ?? [`f${String(personSeq).padStart(9, "0")}`],
    lastActivityMs,
    periods,
    installDateMismatch,
  };
}

function counts(overrides = {}) {
  return {
    denominator: 0,
    noScore: 0,
    noRecords: 0,
    shortOnly: 0,
    unconfirmed: 0,
    fewVideos: 0,
    ...overrides,
  };
}

describe("cohortMonday — 차수는 설치일이 든 주의 월요일(KST)", () => {
  it("월요일에 설치하면 그날이다", () => {
    expect(cohortMonday("2026-12-21T09:00:00+09:00")).toBe("2026-12-21");
  });

  it("화·수에 늦게 설치해도, 일요일 밤에 설치해도 같은 주의 월요일이다", () => {
    expect(cohortMonday("2026-12-22T10:00:00+09:00")).toBe("2026-12-21");
    expect(cohortMonday("2026-12-23T22:00:00+09:00")).toBe("2026-12-21");
    expect(cohortMonday("2026-12-27T23:59:59+09:00")).toBe("2026-12-21");
  });

  it("UTC로는 일요일이어도 KST로 월요일 00:00이 지났으면 다음 주 월요일이다", () => {
    expect(cohortMonday("2026-12-27T15:00:00.000Z")).toBe("2026-12-28");
    expect(cohortMonday("2026-12-27T14:59:59.000Z")).toBe("2026-12-21");
  });

  it("날짜로 읽을 수 없으면 null", () => {
    expect(cohortMonday("not-a-date")).toBeNull();
    expect(cohortMonday(null)).toBeNull();
  });
});

describe("parseWithdrawnList — 철회 목록 파일은 한 줄에 ID 지문 하나", () => {
  it("빈 줄과 # 뒤 메모는 건너뛰고, 대문자·앞뒤 공백·CRLF를 받아 소문자로 맞춘다", () => {
    const text = [
      "# 철회 목록",
      "",
      "A1B2C3D4E5  # 20261222-01",
      "  0123456789",
      "abcdefabcd# 메모를 붙여 씀",
      "",
    ].join("\r\n");

    const result = parseWithdrawnList(text);

    expect([...result.fingerprints].sort()).toEqual([
      "0123456789",
      "a1b2c3d4e5",
      "abcdefabcd",
    ]);
    expect(result.invalidLineNumbers).toEqual([]);
  });

  it("같은 지문이 두 번 있어도 하나로 센다", () => {
    const result = parseWithdrawnList("a1b2c3d4e5\na1b2c3d4e5\n");
    expect([...result.fingerprints]).toEqual(["a1b2c3d4e5"]);
  });

  it("빈 파일이면 철회자 0명이다", () => {
    const result = parseWithdrawnList("");
    expect(result.fingerprints.size).toBe(0);
    expect(result.invalidLineNumbers).toEqual([]);
  });

  it("지문 형식이 아닌 줄은 줄 번호만 돌려주고 그 줄의 내용은 담지 않는다", () => {
    const text = [
      "VL-ABCD",
      "a1b2c3",
      "zzzzzzzzzz",
      "a1b2c3d4e5 0123456789",
      "fedcba9876",
    ].join("\n");

    const result = parseWithdrawnList(text);

    expect(result.invalidLineNumbers).toEqual([1, 2, 3, 4]);
    expect([...result.fingerprints]).toEqual(["fedcba9876"]);
    expect(JSON.stringify(result.invalidLineNumbers)).not.toContain("VL-");
  });
});

describe("computePeriodStatus·scoreStatus — 점수 없음을 원인별로 나눈다", () => {
  let eventSeq = 0;
  const watch = ({
    categoryId = 10,
    watchedSeconds = 120,
    durationSeconds = 600,
  } = {}) => {
    eventSeq += 1;
    return {
      eventId: `e${eventSeq}`,
      resumedFromEventId: null,
      videoId: `v${eventSeq}`,
      watchedAt: "2026-12-22T10:00:00+09:00",
      watchedSeconds,
      durationSeconds,
      categoryId,
      wasBackgrounded: 0,
    };
  };

  const cases = [
    { name: "기록이 없음", entries: [], status: "no_records" },
    {
      name: "짧게 본 영상만 있음",
      entries: [watch({ watchedSeconds: 5 })],
      status: "short_only",
    },
    {
      name: "유효 시청은 있지만 카테고리를 모름",
      entries: [watch({ categoryId: null })],
      status: "unconfirmed",
    },
    {
      name: "유효 시청은 있지만 시청 시간을 아직 모름",
      entries: [watch({ watchedSeconds: null })],
      status: "unconfirmed",
    },
    {
      name: "짧은 영상과 카테고리 모르는 영상만 있음",
      entries: [watch({ watchedSeconds: 5 }), watch({ categoryId: null })],
      status: "unconfirmed",
    },
    {
      name: "카테고리가 있는 유효 영상 1개(점수 0도 점수 있음)",
      entries: [watch()],
      status: "scored",
    },
  ];

  for (const c of cases) {
    it(`${c.name} → ${c.status}`, () => {
      const result = computePeriodStatus(c.entries);
      expect(scoreStatus(result)).toBe(c.status);
      expect(result.recordCount).toBe(c.entries.length);
    });

    it(`${c.name}: 점수 유무와 유효 영상 수가 주 분석 계산과 같다`, () => {
      const result = computePeriodStatus(c.entries);
      const main = aggregateViewing(c.entries);
      expect(result.hasScore).toBe(main.weightedEntropy !== null);
      expect(result.validCount).toBe(main.validCount);
    });
  }
});

describe("mergeByParticipantCode — 한 사람(참여 코드) 단위로 합친다", () => {
  const ID1 = "11111111-1111-4111-8111-111111111111";
  const ID2 = "22222222-2222-4222-8222-222222222222";
  const ID3 = "33333333-3333-4333-8333-333333333333";
  const FIRST_INSTALL = "2026-12-21T09:00:00+09:00";
  const SECOND_INSTALL = "2026-12-23T09:00:00+09:00";
  // 먼저 설치한 기기의 1·2구간이 끝난 날
  const AFTER_TWO = new Date(kstMidnight(FIRST_INSTALL, 2 * DAYS_PER_PERIOD));

  let entrySeq = 0;
  const entry = (watchedAt, { watchedSeconds = 120, categoryId = 10 } = {}) => {
    entrySeq += 1;
    return {
      eventId: `m${entrySeq}`,
      resumedFromEventId: null,
      videoId: `v${entrySeq}`,
      watchedAt,
      watchedSeconds,
      durationSeconds: 600,
      categoryId,
      wasBackgrounded: 0,
    };
  };

  const idRow = ({
    anonymousId,
    participantCode,
    groupCode = "EXP",
    installDate = FIRST_INSTALL,
    lastActivityMs = null,
    entries = [],
  }) => ({
    anonymousId,
    participantCode,
    groupCode,
    installDate,
    lastActivityMs,
    entries,
  });

  it("두 기기로 등록한 코드는 한 사람이 되고, 두 기기의 기록을 합쳐 먼저 설치한 기기의 구간 날짜로 나눈다", () => {
    const people = mergeByParticipantCode(
      [
        idRow({
          anonymousId: ID1,
          participantCode: "VL-AAAA",
          installDate: FIRST_INSTALL,
          lastActivityMs: 1000,
          entries: [
            entry(`${periodDay(FIRST_INSTALL, 1)}T10:00:00+09:00`, {
              watchedSeconds: 5,
            }),
            entry(`${periodDay(FIRST_INSTALL, 2)}T10:00:00+09:00`, {
              categoryId: null,
            }),
          ],
        }),
        idRow({
          anonymousId: ID2,
          participantCode: "VL-AAAA",
          installDate: SECOND_INSTALL,
          lastActivityMs: 2000,
          // 두 번째 기기로는 1구간이지만 먼저 설치한 기기 날짜로는 2구간
          entries: [entry(`${periodDay(FIRST_INSTALL, 2)}T11:00:00+09:00`)],
        }),
      ],
      { now: AFTER_TWO },
    );

    expect(people).toHaveLength(1);
    const [p] = people;
    expect(p.groupCode).toBe("EXP");
    expect(p.installDate).toBe(FIRST_INSTALL);
    expect(p.cohort).toBe("2026-12-21");
    expect(p.idFingerprints).toEqual(
      [fingerprint(ID1), fingerprint(ID2)].sort(),
    );
    expect(p.lastActivityMs).toBe(2000);
    expect(p.installDateMismatch).toBe(true);
    expect(p.periods).toEqual([
      period(FIRST_INSTALL, 1, {
        recordCount: 1,
        validCount: 0,
        hasScore: false,
      }),
      period(FIRST_INSTALL, 2, {
        recordCount: 2,
        validCount: 2,
        hasScore: true,
      }),
    ]);
  });

  it("활동 기록이 없는 기기는 마지막 활동에 영향을 주지 않는다", () => {
    const [p] = mergeByParticipantCode(
      [
        idRow({
          anonymousId: ID1,
          participantCode: "VL-AAAA",
          lastActivityMs: null,
        }),
        idRow({
          anonymousId: ID2,
          participantCode: "VL-AAAA",
          lastActivityMs: 5000,
        }),
      ],
      { now: AFTER_TWO },
    );
    expect(p.lastActivityMs).toBe(5000);

    const [none] = mergeByParticipantCode(
      [
        idRow({
          anonymousId: ID3,
          participantCode: "VL-BBBB",
          lastActivityMs: null,
        }),
      ],
      { now: AFTER_TWO },
    );
    expect(none.lastActivityMs).toBeNull();
  });

  it("두 기기의 설치일이 KST로 같은 날이면 어긋남으로 보지 않는다", () => {
    const [p] = mergeByParticipantCode(
      [
        idRow({
          anonymousId: ID1,
          participantCode: "VL-AAAA",
          installDate: "2026-12-21T09:00:00+09:00",
        }),
        idRow({
          anonymousId: ID2,
          participantCode: "VL-AAAA",
          installDate: "2026-12-21T21:00:00+09:00",
        }),
      ],
      { now: AFTER_TWO },
    );
    expect(p.installDateMismatch).toBe(false);
  });

  it("코드가 다르면 다른 사람이고 집단은 그대로다", () => {
    const people = mergeByParticipantCode(
      [
        idRow({
          anonymousId: ID1,
          participantCode: "VL-AAAA",
          groupCode: "EXP",
        }),
        idRow({
          anonymousId: ID2,
          participantCode: "VL-BBBB",
          groupCode: "CON",
        }),
      ],
      { now: AFTER_TWO },
    );
    expect(people.map((p) => p.groupCode).sort()).toEqual(["CON", "EXP"]);
    expect(people.every((p) => p.idFingerprints.length === 1)).toBe(true);
  });

  it("결과에 원래 ID와 참여 코드가 남지 않는다", () => {
    const people = mergeByParticipantCode(
      [
        idRow({ anonymousId: ID1, participantCode: "VL-AAAA" }),
        idRow({ anonymousId: ID2, participantCode: "VL-AAAA" }),
      ],
      { now: AFTER_TWO },
    );
    const text = JSON.stringify(people);
    expect(text).not.toContain(ID1);
    expect(text).not.toContain(ID2);
    expect(text).not.toContain("VL-AAAA");
  });
});

describe("summarizeGroups — 집단별 요약", () => {
  it("철회자는 철회 칸에만 세고 나머지 칸의 분모에서 뺀다", () => {
    const withdrawnPerson = person({
      ids: ["0000000aaa"],
      lastActivityMs: null,
      periods: [
        period(IN_PROGRESS, 1, NO_RECORDS),
        period(IN_PROGRESS, 2, NO_RECORDS),
      ],
    });
    const people = [
      person({
        periods: [
          period(IN_PROGRESS, 1, SCORED),
          period(IN_PROGRESS, 2, SCORED),
        ],
      }),
      withdrawnPerson,
      person({
        groupCode: "CON",
        periods: [
          period(IN_PROGRESS, 1, SCORED),
          period(IN_PROGRESS, 2, SCORED),
        ],
      }),
    ];

    const result = summarizeGroups(people, {
      now: NOW,
      withdrawnFingerprints: new Set(["0000000aaa"]),
    });

    expect(result.EXP).toEqual({
      registered: 2,
      withdrawn: 1,
      ended: 0,
      active: 1,
      recent: counts({ denominator: 1 }),
      silent: { denominator: 1, count: 0 },
    });
    expect(result.CON).toEqual({
      registered: 1,
      withdrawn: 0,
      ended: 0,
      active: 1,
      recent: counts({ denominator: 1 }),
      silent: { denominator: 1, count: 0 },
    });
  });

  it("한 사람의 ID 지문 중 하나만 목록에 있어도 그 사람 전체를 철회로 센다", () => {
    const people = [person({ ids: ["0000000bbb", "0000000ccc"] })];
    const result = summarizeGroups(people, {
      now: NOW,
      withdrawnFingerprints: new Set(["0000000ccc"]),
    });
    expect(result.EXP.withdrawn).toBe(1);
    expect(result.EXP.active).toBe(0);
  });

  it("무활동은 결측 알림과 같은 일수 기준이고, 연구가 끝난 사람은 빼고 센다", () => {
    const people = [
      person({
        lastActivityMs: NOW.getTime() - (DEFAULT_THRESHOLD_DAYS + 0.5) * DAY,
      }),
      person({
        lastActivityMs: NOW.getTime() - (DEFAULT_THRESHOLD_DAYS - 0.5) * DAY,
      }),
      person({ installDate: JUST_ENDED, lastActivityMs: null }),
    ];

    const result = summarizeGroups(people, {
      now: NOW,
      withdrawnFingerprints: new Set(),
    });

    expect(result.EXP.ended).toBe(1);
    expect(result.EXP.active).toBe(2);
    expect(result.EXP.silent).toEqual({ denominator: 2, count: 1 });
  });

  it("최근 기간의 점수 없음을 원인별로 나누고, 점수는 있지만 적게 본 사람은 따로 센다", () => {
    const people = [
      person({
        periods: [
          period(IN_PROGRESS, 1, NO_RECORDS),
          period(IN_PROGRESS, 2, SCORED),
        ],
      }),
      person({
        periods: [
          period(IN_PROGRESS, 1, SCORED),
          period(IN_PROGRESS, 2, NO_RECORDS),
        ],
      }),
      person({
        periods: [
          period(IN_PROGRESS, 1, SCORED),
          period(IN_PROGRESS, 2, SHORT_ONLY),
        ],
      }),
      person({
        periods: [
          period(IN_PROGRESS, 1, SCORED),
          period(IN_PROGRESS, 2, UNCONFIRMED),
        ],
      }),
      person({
        periods: [
          period(IN_PROGRESS, 1, SCORED),
          period(IN_PROGRESS, 2, FEW_SCORED),
        ],
      }),
    ];

    const result = summarizeGroups(people, {
      now: NOW,
      withdrawnFingerprints: new Set(),
    });

    expect(result.EXP.recent).toEqual(
      counts({
        denominator: 5,
        noScore: 3,
        noRecords: 1,
        shortOnly: 1,
        unconfirmed: 1,
        fewVideos: 1,
      }),
    );
  });

  it("최근 기간은 사람마다 지난 한 구간 안에 끝난 기간이다 — 막 끝난 사람은 들어가고, 오래전에 끝난 사람과 아직 끝난 기간이 없는 사람은 빠진다", () => {
    const people = [
      person({
        installDate: JUST_ENDED,
        periods: [period(JUST_ENDED, TOTAL_PERIODS, NO_RECORDS)],
      }),
      person({
        installDate: LONG_ENDED,
        periods: [period(LONG_ENDED, TOTAL_PERIODS, NO_RECORDS)],
      }),
      person({ periods: [] }),
    ];

    const result = summarizeGroups(people, {
      now: NOW,
      withdrawnFingerprints: new Set(),
    });

    expect(result.EXP.recent).toEqual(
      counts({ denominator: 1, noScore: 1, noRecords: 1 }),
    );
    expect(result.EXP.ended).toBe(2);
    expect(result.EXP.silent.denominator).toBe(1);
  });

  it("EXP·CON 밖의 집단은 세지 않는다", () => {
    const people = [
      person({
        groupCode: "TEST-EXP",
        periods: [period(IN_PROGRESS, 2, NO_RECORDS)],
      }),
    ];
    const result = summarizeGroups(people, {
      now: NOW,
      withdrawnFingerprints: new Set(),
    });
    expect(Object.keys(result).sort()).toEqual(["CON", "EXP"]);
    expect(result.EXP.registered).toBe(0);
    expect(result.EXP.recent).toEqual(counts());
  });
});

describe("buildCohortTable — 차수×구간별 점수 없음", () => {
  const MON_A = "2026-12-21T09:00:00+09:00";
  const WED_A = "2026-12-23T20:00:00+09:00";
  const MON_B = "2026-12-28T10:00:00+09:00";

  it("차수와 구간 번호로 묶고, 분모는 그 구간이 끝난 사람이며 철회자는 뺀다", () => {
    const people = [
      person({
        installDate: MON_A,
        periods: [period(MON_A, 1, SCORED), period(MON_A, 2, NO_RECORDS)],
      }),
      person({ installDate: WED_A, periods: [period(WED_A, 1, UNCONFIRMED)] }),
      person({
        groupCode: "CON",
        installDate: MON_A,
        periods: [period(MON_A, 1, SHORT_ONLY), period(MON_A, 2, SCORED)],
      }),
      person({
        groupCode: "CON",
        installDate: MON_A,
        ids: ["0000000ddd"],
        periods: [period(MON_A, 1, NO_RECORDS)],
      }),
      person({
        groupCode: "CON",
        installDate: MON_B,
        periods: [period(MON_B, 1, FEW_SCORED)],
      }),
    ];

    const table = buildCohortTable(people, {
      withdrawnFingerprints: new Set(["0000000ddd"]),
    });

    expect(table.map((c) => c.cohort)).toEqual(["2026-12-21", "2026-12-28"]);

    const [a, b] = table;
    expect(a.periods.map((p) => p.periodIndex)).toEqual([1, 2]);
    expect(a.periods[0].isBaseline).toBe(1);
    expect(a.periods[0].groups.EXP).toEqual(
      counts({ denominator: 2, noScore: 1, unconfirmed: 1 }),
    );
    expect(a.periods[0].groups.CON).toEqual(
      counts({ denominator: 1, noScore: 1, shortOnly: 1 }),
    );
    expect(a.periods[1].groups.EXP).toEqual(
      counts({ denominator: 1, noScore: 1, noRecords: 1 }),
    );
    expect(a.periods[1].groups.CON).toEqual(counts({ denominator: 1 }));

    expect(b.periods.map((p) => p.periodIndex)).toEqual([1]);
    expect(b.periods[0].groups.EXP).toEqual(counts());
    expect(b.periods[0].groups.CON).toEqual(
      counts({ denominator: 1, fewVideos: 1 }),
    );
  });

  it("끝난 구간이 없는 사람만 있는 차수는 표에 넣지 않고, 모두 그렇다면 빈 표다", () => {
    const table = buildCohortTable(
      [
        person({ installDate: MON_A, periods: [period(MON_A, 1, SCORED)] }),
        person({ groupCode: "CON", installDate: MON_B, periods: [] }),
      ],
      { withdrawnFingerprints: new Set() },
    );
    expect(table.map((c) => c.cohort)).toEqual(["2026-12-21"]);

    expect(
      buildCohortTable([person({ installDate: MON_B, periods: [] })], {
        withdrawnFingerprints: new Set(),
      }),
    ).toEqual([]);
  });
});

describe("collectWarnings — 확인할 것", () => {
  it("실험군·대조군에 없는 철회 지문, 두 기기 등록 인원, 설치일이 어긋난 인원을 센다", () => {
    const people = [
      person({ ids: ["000000000a"] }),
      person({ ids: ["000000000b", "000000000c"], installDateMismatch: true }),
      person({ ids: ["000000000d", "000000000e"] }),
    ];

    const warnings = collectWarnings(people, {
      withdrawnFingerprints: new Set(["000000000a", "9999999999"]),
    });

    expect(warnings).toEqual({
      unknownWithdrawn: ["9999999999"],
      duplicateCodes: 2,
      installDateMismatchCodes: 1,
    });
  });
});

function createTestSchema(db) {
  db.exec(`
    CREATE TABLE participants (
      anonymousId TEXT NOT NULL UNIQUE, participantCode TEXT,
      group_code TEXT NOT NULL, installDate TEXT NOT NULL
    );
    CREATE TABLE video_events (
      anonymousId TEXT NOT NULL, eventId TEXT, resumedFromEventId TEXT,
      videoId TEXT, watchedAt TEXT NOT NULL, watchedSeconds REAL,
      wasBackgrounded INTEGER, referrerType TEXT, relatedTrigger TEXT
    );
    CREATE TABLE sessions (anonymousId TEXT NOT NULL, createdAt TEXT NOT NULL);
    CREATE TABLE video_metadata (
      videoId TEXT PRIMARY KEY, categoryId TEXT, durationSeconds INTEGER
    );
    INSERT INTO video_metadata VALUES ('v10', '10', 600), ('v20', '20', 600);
  `);
}

const addParticipantTo = (
  db,
  anonymousId,
  participantCode,
  groupCode,
  installDate = IN_PROGRESS,
) =>
  db
    .prepare("INSERT INTO participants VALUES (?,?,?,?)")
    .run(anonymousId, participantCode, groupCode, installDate);

let eventSeq = 0;
const addWatchTo = (
  db,
  anonymousId,
  watchedAt,
  { videoId = "v10", watchedSeconds = 120 } = {},
) => {
  eventSeq += 1;
  db.prepare(
    `INSERT INTO video_events
       (anonymousId, eventId, videoId, watchedAt, watchedSeconds, wasBackgrounded)
     VALUES (?,?,?,?,?,0)`,
  ).run(anonymousId, `e${eventSeq}`, videoId, watchedAt, watchedSeconds);
};

// installDate 기준 p구간 offsetDays일째 10:00 KST
const inPeriod = (installDate, p, offsetDays = 0) =>
  `${periodDay(installDate, p, offsetDays)}T10:00:00+09:00`;

describe("collectPeople — DB에서 EXP·CON 참여자를 한 사람 단위로 읽는다", () => {
  let db;

  beforeEach(() => {
    db = new Database(":memory:");
    createTestSchema(db);
  });
  afterEach(() => db.close());

  const addParticipant = (...args) => addParticipantTo(db, ...args);
  const addWatch = (...args) => addWatchTo(db, ...args);
  // sessions.createdAt 기본값(datetime('now'))과 같은 형식
  const sqliteTime = (ms) =>
    new Date(ms).toISOString().replace("T", " ").slice(0, 19);
  const findById = (people, anonymousId) =>
    people.find((p) => p.idFingerprints.includes(fingerprint(anonymousId)));
  const errorOf = (fn) => {
    try {
      fn();
    } catch (err) {
      return err;
    }
    throw new Error("멈추지 않았습니다");
  };

  it("끝난 기간마다 기록 수·유효 영상 수·점수 유무를 붙이고, 아직 안 끝난 구간의 영상은 넣지 않는다", () => {
    addParticipant("anon-exp", "VL-EXP1", "EXP");
    addWatch("anon-exp", inPeriod(IN_PROGRESS, 1), { videoId: "v10" });
    addWatch("anon-exp", inPeriod(IN_PROGRESS, 1), { videoId: "v20" });
    addWatch("anon-exp", inPeriod(IN_PROGRESS, 2), { watchedSeconds: 5 });
    // 오늘 시작한 3구간
    addWatch("anon-exp", new Date(NOW.getTime() - HOUR).toISOString());

    expect(collectPeople(db, { now: NOW })).toEqual([
      {
        groupCode: "EXP",
        installDate: IN_PROGRESS,
        cohort: cohortMonday(IN_PROGRESS),
        idFingerprints: [fingerprint("anon-exp")],
        lastActivityMs: NOW.getTime() - HOUR,
        periods: [
          period(IN_PROGRESS, 1, {
            recordCount: 2,
            validCount: 2,
            hasScore: true,
          }),
          period(IN_PROGRESS, 2, {
            recordCount: 1,
            validCount: 0,
            hasScore: false,
          }),
        ],
        installDateMismatch: false,
      },
    ]);
  });

  it("TEST 집단은 빼고, 기록이 없거나 끝난 기간이 없는 사람도 넣는다", () => {
    addParticipant("anon-con", "VL-CON1", "CON");
    addParticipant("anon-new", "VL-NEW1", "EXP", kstMidnight(NOW, 0));
    addParticipant("anon-test1", "VL-TST1", "TEST-EXP");
    addParticipant("anon-test2", "VL-TST2", "TEST-CON");
    addWatch("anon-test1", inPeriod(IN_PROGRESS, 1));

    const people = collectPeople(db, { now: NOW });

    expect(people).toHaveLength(2);
    const con = findById(people, "anon-con");
    expect(con.groupCode).toBe("CON");
    expect(con.lastActivityMs).toBeNull();
    expect(con.periods).toEqual([
      period(IN_PROGRESS, 1, NO_RECORDS),
      period(IN_PROGRESS, 2, NO_RECORDS),
    ]);
    expect(findById(people, "anon-new").periods).toEqual([]);
    expect(findById(people, "anon-test1")).toBeUndefined();
    expect(findById(people, "anon-test2")).toBeUndefined();
  });

  it("마지막 활동은 영상과 세션 중 늦은 쪽이고, 세션의 SQLite 시각 형식도 읽는다", () => {
    addParticipant("anon-exp", "VL-EXP1", "EXP");
    addWatch("anon-exp", new Date(NOW.getTime() - 2 * HOUR).toISOString());
    db.prepare("INSERT INTO sessions VALUES (?, ?)").run(
      "anon-exp",
      sqliteTime(NOW.getTime() - HOUR),
    );

    const [p] = collectPeople(db, { now: NOW });
    expect(p.lastActivityMs).toBe(NOW.getTime() - HOUR);
  });

  it("두 기기로 등록한 코드는 한 사람이 되고, 같은 구간 날짜의 두 기기 기록을 함께 센다", () => {
    const SECOND_INSTALL = kstMidnight(NOW, -2 * DAYS_PER_PERIOD + 1);
    addParticipant("anon-dup-1", "VL-DUP1", "EXP", IN_PROGRESS);
    addParticipant("anon-dup-2", "VL-DUP1", "EXP", SECOND_INSTALL);
    addWatch("anon-dup-1", inPeriod(IN_PROGRESS, 1), { videoId: "v10" });
    addWatch("anon-dup-2", inPeriod(SECOND_INSTALL, 1), { videoId: "v20" });

    const people = collectPeople(db, { now: NOW });

    expect(people).toHaveLength(1);
    const [p] = people;
    expect(p.idFingerprints).toEqual(
      [fingerprint("anon-dup-1"), fingerprint("anon-dup-2")].sort(),
    );
    expect(p.installDateMismatch).toBe(true);
    // 두 기기의 기록이 모두 먼저 설치한 기기의 1구간 날짜에 있다
    expect(p.periods).toEqual([
      period(IN_PROGRESS, 1, { recordCount: 2, validCount: 2, hasScore: true }),
      period(IN_PROGRESS, 2, NO_RECORDS),
    ]);
  });

  it("두 번째 기기로는 1구간인 기록도 먼저 설치한 기기 날짜로 2구간에 넣고, 두 번째 기기의 구간이 안 끝났어도 센다", () => {
    // 먼저 설치한 기기보다 이틀 늦게 설치
    const SECOND_INSTALL = kstMidnight(NOW, -2 * DAYS_PER_PERIOD + 2);
    addParticipant("anon-dup-1", "VL-DUP1", "EXP", IN_PROGRESS);
    addParticipant("anon-dup-2", "VL-DUP1", "EXP", SECOND_INSTALL);
    addWatch("anon-dup-1", inPeriod(IN_PROGRESS, 1), { videoId: "v10" });
    // 두 번째 기기 기준 1구간(끝남)
    addWatch("anon-dup-2", inPeriod(IN_PROGRESS, 2), { videoId: "v20" });
    // 두 번째 기기 기준 2구간(아직 안 끝남)의 어제
    addWatch("anon-dup-2", inPeriod(IN_PROGRESS, 2, DAYS_PER_PERIOD - 1), {
      videoId: "v10",
    });

    const [p] = collectPeople(db, { now: NOW });

    expect(p.periods).toEqual([
      period(IN_PROGRESS, 1, { recordCount: 1, validCount: 1, hasScore: true }),
      period(IN_PROGRESS, 2, { recordCount: 2, validCount: 2, hasScore: true }),
    ]);
  });

  it("참여 코드가 없는 행끼리는 합치지 않고 한 사람씩 센다", () => {
    addParticipant("anon-old-1", null, "CON");
    addParticipant("anon-old-2", null, "CON");

    const people = collectPeople(db, { now: NOW });

    expect(people).toHaveLength(2);
    expect(people.every((p) => p.idFingerprints.length === 1)).toBe(true);
    expect(JSON.stringify(people)).not.toContain("anon-old");
  });

  it("결과에 원래 ID와 참여 코드가 남지 않는다", () => {
    addParticipant("anon-exp", "VL-EXP1", "EXP");
    addParticipant("anon-con", "VL-CON1", "CON");
    addWatch("anon-exp", inPeriod(IN_PROGRESS, 1));

    const text = JSON.stringify(collectPeople(db, { now: NOW }));

    for (const raw of ["anon-exp", "anon-con", "VL-EXP1", "VL-CON1"]) {
      expect(text).not.toContain(raw);
    }
  });

  it("EXP·CON 참여자의 설치일을 읽을 수 없으면 인원수만 알리고 멈춘다", () => {
    addParticipant("anon-test-bad", "VL-TST1", "TEST-EXP", "not-a-date");
    expect(collectPeople(db, { now: NOW })).toEqual([]);

    addParticipant("anon-bad", "VL-BAD1", "EXP", "not-a-date");
    const error = errorOf(() => collectPeople(db, { now: NOW }));

    expect(error.message).toMatch(/설치일을 읽을 수 없는.*1명/);
    expect(error.message).not.toContain("anon-bad");
    expect(error.message).not.toContain("VL-BAD1");
  });

  it("두 ID의 지문이 겹치면 철회 목록을 다른 사람에게 잇지 않도록 멈춘다", () => {
    // 지문(앞 10자)이 같은 두 ID를 미리 찾아 둔 값
    const A = "anon-collide-301869";
    const B = "anon-collide-921556";
    expect(fingerprint(A)).toBe(fingerprint(B));
    addParticipant(A, "VL-COL1", "EXP");
    addParticipant(B, "VL-COL2", "CON");

    const error = errorOf(() => collectPeople(db, { now: NOW }));

    expect(error.message).toContain("지문이 겹치는");
    expect(error.message).not.toContain("anon-collide");
  });
});

describe("parseArgs — 철회 목록 파일은 반드시 넘긴다", () => {
  it("--withdrawn 뒤의 경로를 돌려준다", () => {
    expect(parseArgs(["--withdrawn", "/home/ops/withdrawn.txt"])).toEqual({
      withdrawnPath: "/home/ops/withdrawn.txt",
    });
  });

  it("--withdrawn이 없거나 경로가 빠졌거나 모르는 인자가 있으면 멈춘다", () => {
    expect(() => parseArgs([])).toThrow("--withdrawn");
    expect(() => parseArgs(["--withdrawn"])).toThrow("--withdrawn");
    expect(() => parseArgs(["--withdrawn", "--other"])).toThrow();
    expect(() => parseArgs(["--withdrawn", "a.txt", "VL-ABCD"])).toThrow();
  });

  it("모르는 인자를 오류 문구에 그대로 내지 않는다(참여 코드를 잘못 넣었을 수 있다)", () => {
    let message = "";
    try {
      parseArgs(["--withdrawn", "a.txt", "VL-ABCD"]);
    } catch (err) {
      message = err.message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("VL-ABCD");
  });
});

describe("formatReport — 화면 출력", () => {
  const group = (overrides) => ({
    registered: 0,
    withdrawn: 0,
    ended: 0,
    active: 0,
    recent: counts(),
    silent: { denominator: 0, count: 0 },
    ...overrides,
  });

  const report = (overrides = {}) => ({
    now: NOW,
    totalDays: 42,
    daysPerPeriod: 7,
    thresholdDays: 5,
    withdrawnListSize: 1,
    summary: {
      EXP: group({
        registered: 20,
        withdrawn: 1,
        active: 19,
        recent: counts({
          denominator: 19,
          noScore: 2,
          noRecords: 1,
          shortOnly: 1,
          fewVideos: 3,
        }),
        silent: { denominator: 19, count: 2 },
      }),
      CON: group({
        registered: 20,
        active: 20,
        recent: counts({ denominator: 20, noScore: 1, unconfirmed: 1 }),
        silent: { denominator: 20, count: 1 },
      }),
    },
    cohorts: [
      {
        cohort: "2027-01-04",
        periods: [
          {
            periodIndex: 1,
            isBaseline: 1,
            groups: {
              EXP: counts({ denominator: 19, noScore: 1, noRecords: 1 }),
              CON: counts(),
            },
          },
          {
            periodIndex: 3,
            isBaseline: 0,
            groups: {
              EXP: counts({ denominator: 10 }),
              CON: counts({ denominator: 10, noScore: 1, noRecords: 1 }),
            },
          },
        ],
      },
    ],
    warnings: {
      unknownWithdrawn: ["9999999999"],
      duplicateCodes: 1,
      installDateMismatchCodes: 1,
    },
    ...overrides,
  });

  it("머리말에 실행 시점(KST)과 기준 상수, 철회 목록 크기를 낸다", () => {
    const text = formatReport(report());
    expect(text).toContain("실행 시점 기준 2027-01-11 09:00 (KST)");
    expect(text).toContain(
      "연구 42일 · 구간 7일 · 무활동 기준 5일 · 철회 목록 지문 1개",
    );
    expect(text).toContain("늦게 도착하는 기록");
  });

  it("집단별 요약은 인원·비율·EXP−CON 차이(%p)로 낸다", () => {
    const text = formatReport(report());
    expect(text).toContain("차이 = EXP − CON");
    expect(text).toContain("등록: EXP 20명 / CON 20명");
    expect(text).toContain(
      "철회: EXP 1/20명(5.0%) / CON 0/20명(0.0%) / 차이 +5.0%p",
    );
    expect(text).toContain("연구 끝남: EXP 0명 / CON 0명");
    expect(text).toContain(
      "5일 이상 무활동(연구 기간 중인 사람 중): EXP 2/19명(10.5%) / CON 1/20명(5.0%) / 차이 +5.5%p",
    );
    expect(text).toContain("최근 구간(지난 7일 안에 끝난 구간)");
    expect(text).toContain(
      "EXP 점수 없음 2/19명(10.5%) [기록 없음 1 · 짧게 본 영상만 1 · 카테고리·시간 미확인 0] · 적게 봄 3/19명(15.8%)",
    );
    expect(text).toContain(
      "CON 점수 없음 1/20명(5.0%) [기록 없음 0 · 짧게 본 영상만 0 · 카테고리·시간 미확인 1] · 적게 봄 0/20명(0.0%)",
    );
    expect(text).toContain("차이: 점수 없음 +5.5%p · 적게 봄 +15.8%p");
  });

  it("차수×구간 표는 기준선 구간을 표시하고, 분모가 0이면 비율과 차이를 -로 낸다", () => {
    const text = formatReport(report());
    expect(text).toContain("2027-01-04 차수");
    expect(text).toContain("1구간(기준선)");
    expect(text).toContain(
      "CON 점수 없음 0/0명(-) [기록 없음 0 · 짧게 본 영상만 0 · 카테고리·시간 미확인 0] · 적게 봄 0/0명(-)",
    );
    expect(text).toContain("차이: 점수 없음 - · 적게 봄 -");
    expect(text).toContain("3구간\n");
    expect(text).toContain("차이: 점수 없음 -10.0%p · 적게 봄 0.0%p");
  });

  it("확인할 것에 실험군·대조군에 없는 철회 지문(TEST 계정일 수 있음), 두 기기 등록, 설치일 어긋남을 낸다", () => {
    const text = formatReport(report());
    expect(text).toContain(
      "철회 목록에 있지만 실험군·대조군 참여자 중에 없는 지문 1개: 9999999999",
    );
    expect(text).toContain("TEST 계정일 수 있습니다");
    expect(text).not.toContain("DB에 없는");
    expect(text).toContain("두 기기로 등록한 참여 코드 1개");
    expect(text).toContain("기기별 설치일이 다른 코드 1개");
  });

  it("확인할 것이 없으면 없음, 끝난 구간이 없으면 그렇게 낸다", () => {
    const text = formatReport(
      report({
        cohorts: [],
        warnings: {
          unknownWithdrawn: [],
          duplicateCodes: 0,
          installDateMismatchCodes: 0,
        },
      }),
    );
    expect(text).toContain("끝난 구간이 아직 없습니다");
    expect(text).toMatch(/■ 확인할 것\n- 없음/);
  });

  it("조용히 지운 사람은 무활동으로 보인다는 것과, 연락은 결측 알림 절차라는 것을 덧붙인다", () => {
    const text = formatReport(report());
    expect(text).toContain("조용히 지운 사람은 무활동으로 보입니다");
    expect(text).toContain("참여자 연락은 결측 알림 절차");
  });
});

describe("main — 명령줄 실행", () => {
  const KEY = "test-key";
  let dir;
  let dbPath;
  let withdrawnPath;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "group-attrition-"));
    dbPath = path.join(dir, "test.db");
    withdrawnPath = path.join(dir, "withdrawn.txt");

    const db = new Database(dbPath);
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(KEY));
    createTestSchema(db);
    addParticipantTo(db, "anon-exp", "VL-EXP1", "EXP");
    addParticipantTo(db, "anon-wd", "VL-WD01", "EXP");
    addParticipantTo(db, "anon-con", "VL-CON1", "CON");
    addWatchTo(db, "anon-exp", inPeriod(IN_PROGRESS, 1));
    // 2구간 마지막 날(어제)
    addWatchTo(db, "anon-exp", inPeriod(IN_PROGRESS, 2, DAYS_PER_PERIOD - 1));
    db.close();
    fs.writeFileSync(
      withdrawnPath,
      `# 철회 목록\n${fingerprint("anon-wd")}  # 20270105-01\n`,
    );

    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const env = () => ({ DB_ENCRYPTION_KEY: KEY, SOURCE_DB_PATH: dbPath });
  const run = (argv = ["--withdrawn", withdrawnPath], e = env()) =>
    main({ argv, env: e, now: NOW });
  const logged = () => console.log.mock.calls.flat().join("\n");
  const errored = () => console.error.mock.calls.flat().join("\n");

  it("철회 목록을 반영해 화면에 내고, 원래 ID·참여 코드는 어디에도 내지 않는다", () => {
    const text = run();

    expect(process.exitCode).toBeUndefined();
    expect(logged()).toBe(text);
    expect(text).toContain("실행 시점 기준");
    expect(text).toContain("철회 목록 지문 1개");
    expect(text).toContain("철회: EXP 1/2명(50.0%) / CON 0/1명(0.0%)");
    expect(text).toContain("5일 이상 무활동");
    const output = logged() + errored();
    for (const raw of [
      "anon-exp",
      "anon-wd",
      "anon-con",
      "VL-EXP1",
      "VL-WD01",
      "VL-CON1",
      "20270105-01",
    ]) {
      expect(output).not.toContain(raw);
    }
  });

  it("빈 철회 목록 파일이면 철회 0명으로 실행한다", () => {
    fs.writeFileSync(withdrawnPath, "");
    const text = run();
    expect(process.exitCode).toBeUndefined();
    expect(text).toContain("철회 목록 지문 0개");
    expect(text).toContain("철회: EXP 0/2명(0.0%)");
  });

  it("--withdrawn이 없으면 DB를 열기 전에 사용법을 알리고 실패로 끝난다", () => {
    expect(run([])).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(errored()).toContain("--withdrawn");
    expect(console.log).not.toHaveBeenCalled();
  });

  it("철회 목록 파일이 없으면 빈 파일을 만들라고 알리고, 넘긴 경로는 내지 않고 실패로 끝난다", () => {
    // 경로 자리에 참여 코드를 잘못 넣은 경우
    expect(run(["--withdrawn", "VL-ABCD"])).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(errored()).toContain("빈 파일");
    expect(errored()).not.toContain("VL-ABCD");
    expect(console.log).not.toHaveBeenCalled();
  });

  it("철회 목록 파일을 읽지 못하면 오류 종류만 알리고 경로는 내지 않는다", () => {
    const listPath = path.join(dir, "VL-WXYZ.txt");
    fs.writeFileSync(listPath, "");
    // 권한 거부는 Windows에서 만들기 어려워, 그 한 번의 읽기만 Node 오류 형식으로 흉내 낸다
    vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw Object.assign(
        new Error(`EACCES: permission denied, open '${listPath}'`),
        { code: "EACCES" },
      );
    });

    expect(run(["--withdrawn", listPath])).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(errored()).toContain("읽을 수 없습니다");
    expect(errored()).toContain("EACCES");
    expect(errored()).not.toContain("VL-WXYZ");
    expect(console.log).not.toHaveBeenCalled();
  });

  it("형식이 틀린 줄이 있으면 줄 번호만 알리고 그 줄의 내용은 내지 않는다", () => {
    fs.writeFileSync(
      withdrawnPath,
      `VL-WD01\n${fingerprint("anon-wd")}\nanon-exp\n`,
    );
    expect(run()).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(errored()).toContain("1, 3");
    expect(errored()).not.toContain("VL-WD01");
    expect(errored()).not.toContain("anon-exp");
    expect(console.log).not.toHaveBeenCalled();
  });

  it("DB 암호 키나 DB 파일이 없으면 실패로 끝난다", () => {
    expect(
      run(undefined, { SOURCE_DB_PATH: dbPath, DB_ENCRYPTION_KEY: "" }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;

    expect(
      run(undefined, {
        DB_ENCRYPTION_KEY: KEY,
        SOURCE_DB_PATH: path.join(dir, "none.db"),
      }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
  });
});
