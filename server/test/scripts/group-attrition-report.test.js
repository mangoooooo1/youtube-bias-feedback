import { describe, it, expect, beforeEach, afterEach } from "vitest";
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

  const idRow = ({
    anonymousId,
    participantCode,
    groupCode = "EXP",
    installDate = FIRST_INSTALL,
    lastActivityMs = null,
    periods = [],
  }) => ({
    anonymousId,
    participantCode,
    groupCode,
    installDate,
    lastActivityMs,
    periods,
  });

  it("두 기기로 등록한 코드는 한 사람이 되고, 기간은 번호로 맞춰 합친다", () => {
    const people = mergeByParticipantCode([
      idRow({
        anonymousId: ID1,
        participantCode: "VL-AAAA",
        installDate: FIRST_INSTALL,
        lastActivityMs: 1000,
        periods: [
          period(FIRST_INSTALL, 1, SHORT_ONLY),
          period(FIRST_INSTALL, 2, NO_RECORDS),
        ],
      }),
      idRow({
        anonymousId: ID2,
        participantCode: "VL-AAAA",
        installDate: SECOND_INSTALL,
        lastActivityMs: 2000,
        periods: [period(SECOND_INSTALL, 1, SCORED)],
      }),
    ]);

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
      {
        ...period(FIRST_INSTALL, 1, {}),
        recordCount: SHORT_ONLY.recordCount + SCORED.recordCount,
        validCount: SCORED.validCount,
        hasScore: true,
      },
      period(FIRST_INSTALL, 2, NO_RECORDS),
    ]);
  });

  it("활동 기록이 없는 기기는 마지막 활동에 영향을 주지 않는다", () => {
    const [p] = mergeByParticipantCode([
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
    ]);
    expect(p.lastActivityMs).toBe(5000);

    const [none] = mergeByParticipantCode([
      idRow({
        anonymousId: ID3,
        participantCode: "VL-BBBB",
        lastActivityMs: null,
      }),
    ]);
    expect(none.lastActivityMs).toBeNull();
  });

  it("두 기기의 설치일이 KST로 같은 날이면 어긋남으로 보지 않는다", () => {
    const [p] = mergeByParticipantCode([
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
    ]);
    expect(p.installDateMismatch).toBe(false);
  });

  it("코드가 다르면 다른 사람이고 집단은 그대로다", () => {
    const people = mergeByParticipantCode([
      idRow({ anonymousId: ID1, participantCode: "VL-AAAA", groupCode: "EXP" }),
      idRow({ anonymousId: ID2, participantCode: "VL-BBBB", groupCode: "CON" }),
    ]);
    expect(people.map((p) => p.groupCode).sort()).toEqual(["CON", "EXP"]);
    expect(people.every((p) => p.idFingerprints.length === 1)).toBe(true);
  });

  it("결과에 원래 ID와 참여 코드가 남지 않는다", () => {
    const people = mergeByParticipantCode([
      idRow({ anonymousId: ID1, participantCode: "VL-AAAA" }),
      idRow({ anonymousId: ID2, participantCode: "VL-AAAA" }),
    ]);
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
});

describe("collectWarnings — 확인할 것", () => {
  it("DB에 없는 철회 지문, 두 기기 등록 인원, 설치일이 어긋난 인원을 센다", () => {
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

describe("collectPeople — DB에서 EXP·CON 참여자를 한 사람 단위로 읽는다", () => {
  let db;
  let eventSeq = 0;

  beforeEach(() => {
    db = new Database(":memory:");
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
  });
  afterEach(() => db.close());

  const addParticipant = (
    anonymousId,
    participantCode,
    groupCode,
    installDate = IN_PROGRESS,
  ) =>
    db
      .prepare("INSERT INTO participants VALUES (?,?,?,?)")
      .run(anonymousId, participantCode, groupCode, installDate);

  const addWatch = (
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

  // installDate 기준 p구간 첫날 10:00 KST
  const inPeriod = (installDate, p) =>
    `${periodDay(installDate, p)}T10:00:00+09:00`;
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

  it("두 기기로 등록한 코드는 한 사람이 되고, 기간은 먼저 설치한 기기의 날짜로 번호를 맞춰 더한다", () => {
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
    // 두 번째 기기는 2구간이 오늘 끝나 아직 1구간만 끝났다
    expect(p.periods).toEqual([
      period(IN_PROGRESS, 1, { recordCount: 2, validCount: 2, hasScore: true }),
      period(IN_PROGRESS, 2, NO_RECORDS),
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

  it("두 ID의 지문이 겹치면 기간을 다른 사람에게 잇지 않도록 멈춘다", () => {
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
