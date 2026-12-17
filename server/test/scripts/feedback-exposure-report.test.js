import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import {
  run,
  collectRecords,
  isEligibleAt,
  classify,
  CHECK_LABELS,
  RUN_INTERVAL_MS,
  formatExposureSummary,
  reportToHealthchecks,
  sendExposureGauges,
  CHECK_TAGS,
  ALLOWED_TAGS,
  GAUGES,
} from "../../scripts/feedback-exposure-report.js";
import { formatMetric } from "../../monitoring/dogstatsd.js";
import { BASELINE_DAYS } from "../../pipeline/study-constants.js";
import { kstDay } from "../study-schedule-fixtures.js";

// 11-23 KST 설치 → 기준선은 설치일부터 BASELINE_DAYS일, 그다음 날 00:00 KST부터 피드백 기간
const INSTALL = "2026-11-23T10:00:00+09:00";
const IN_BASELINE = `${kstDay(INSTALL, BASELINE_DAYS - 1)}T23:00:00+09:00`;
const AFTER_BASELINE = `${kstDay(INSTALL, BASELINE_DAYS)}T00:30:00+09:00`;
const VERIFIED = "2027-01-05T10:00:00+09:00";
// 실행 시각(기준선이 끝난 다음 날 09:30). 신규 창은 그 전 하루다
const NOW = Date.parse(`${kstDay(INSTALL, BASELINE_DAYS + 1)}T09:30:00+09:00`);
// 실행 30분 전, datetime('now') 형식(UTC)
const IN_WINDOW = new Date(NOW - 30 * 60 * 1000)
  .toISOString()
  .slice(0, 19)
  .replace("T", " ");
const BEFORE_WINDOW = "2026-11-20 00:00:00";

function createTestDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId TEXT NOT NULL UNIQUE,
      group_code TEXT NOT NULL,
      installDate TEXT NOT NULL,
      studyEndCodeVerifiedAt TEXT
    );
    CREATE TABLE sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      review TEXT,
      feedbackNotifiedAt TEXT,
      feedbackViewedAt TEXT,
      feedbackConfirmedAt TEXT,
      createdAt TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE popup_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      eventId TEXT,
      anonymousId TEXT NOT NULL,
      dwellMs INTEGER,
      tabTodayClicks INTEGER DEFAULT 0,
      tabWeekClicks INTEGER DEFAULT 0,
      todayFeedbackViewed INTEGER DEFAULT 0,
      periodFeedbackViewed INTEGER DEFAULT 0,
      pastDayReviewViews INTEGER,
      openedAt TEXT,
      createdAt TEXT DEFAULT (datetime('now'))
    );
  `);
  return db;
}

function insertParticipant(db, anonymousId, groupCode, verifiedAt = null) {
  db.prepare(
    `INSERT INTO participants (anonymousId, group_code, installDate, studyEndCodeVerifiedAt)
     VALUES (?, ?, ?, ?)`,
  ).run(anonymousId, groupCode, INSTALL, verifiedAt);
}

function insertSession(db, row) {
  db.prepare(
    `INSERT INTO sessions (anonymousId, sessionId, review, feedbackNotifiedAt, feedbackViewedAt, feedbackConfirmedAt, createdAt)
     VALUES (@anonymousId, @sessionId, @review, @feedbackNotifiedAt, @feedbackViewedAt, @feedbackConfirmedAt, @createdAt)`,
  ).run({
    sessionId: "s1",
    review: null,
    feedbackNotifiedAt: null,
    feedbackViewedAt: null,
    feedbackConfirmedAt: null,
    createdAt: IN_WINDOW,
    ...row,
  });
}

function insertPopup(db, row) {
  db.prepare(
    `INSERT INTO popup_events (eventId, anonymousId, dwellMs, tabTodayClicks, tabWeekClicks, todayFeedbackViewed, periodFeedbackViewed, pastDayReviewViews, openedAt, createdAt)
     VALUES (@eventId, @anonymousId, @dwellMs, @tabTodayClicks, @tabWeekClicks, @todayFeedbackViewed, @periodFeedbackViewed, @pastDayReviewViews, @openedAt, @createdAt)`,
  ).run({
    eventId: "p1",
    dwellMs: null,
    tabTodayClicks: 0,
    tabWeekClicks: 0,
    todayFeedbackViewed: 0,
    periodFeedbackViewed: 0,
    pastDayReviewViews: null,
    createdAt: IN_WINDOW,
    ...row,
  });
}

function runQuietly(db, now = NOW) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  return run(db, { now });
}

let db;
afterEach(() => {
  db?.close();
  db = undefined;
  vi.restoreAllMocks();
});

describe("isEligibleAt — 그 시각의 리뷰 열람 자격", () => {
  const exp = { group_code: "EXP", installDate: INSTALL };

  it("실험군은 기준선 마지막 날까지 자격이 없고, 다음 날 00:00 KST부터 있다", () => {
    expect(isEligibleAt(exp, Date.parse(IN_BASELINE))).toBe(false);
    expect(isEligibleAt(exp, Date.parse(AFTER_BASELINE))).toBe(true);
  });

  it("대조군은 연구 종료 코드 검증 시각부터 자격이 있다", () => {
    const con = { group_code: "CON", verifiedMs: Date.parse(VERIFIED) };
    expect(isEligibleAt(con, Date.parse(VERIFIED) - 1)).toBe(false);
    expect(isEligibleAt(con, Date.parse(VERIFIED))).toBe(true);
  });

  it("코드 검증 전인 대조군은 언제든 자격이 없다", () => {
    const con = { group_code: "CON", verifiedMs: null };
    expect(isEligibleAt(con, Date.parse("2027-12-31T00:00:00Z"))).toBe(false);
  });
});

describe("대조군 세션 피드백 알림·열람", () => {
  it("대조군 세션의 알림·열람·확인 시각은 각각 한 건으로 잡고, 칸마다 도착 시각으로 신규를 센다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON");
    // 알림은 세션 저장(신규 창 안)과 함께, 열람은 그보다 앞서 서버에 도착했다
    insertSession(db, {
      anonymousId: "con",
      feedbackNotifiedAt: AFTER_BASELINE,
      // 설치 당일 — 기준선 길이와 관계없이 신규 창(실행 전 하루)보다 앞선다
      feedbackViewedAt: "2026-11-23T12:00:00+09:00",
    });
    const result = runQuietly(db);
    expect(result.controlSessionFeedback.total).toBe(2);
    expect(result.controlSessionFeedback.newRows.map((r) => r.item)).toEqual([
      "feedbackNotifiedAt",
    ]);
  });

  it("실험군 세션의 피드백 기록은 여기서 잡지 않는다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    insertSession(db, { anonymousId: "exp", feedbackViewedAt: AFTER_BASELINE });
    expect(runQuietly(db).controlSessionFeedback.total).toBe(0);
  });
});

describe("실험군 기준선 중 세션 피드백", () => {
  it("기준선 마지막 날 밤의 알림은 위반, 다음 날 00:30의 열람은 위반이 아니다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    insertSession(db, {
      anonymousId: "exp",
      feedbackNotifiedAt: IN_BASELINE,
      feedbackViewedAt: AFTER_BASELINE,
    });
    const result = runQuietly(db);
    expect(result.baselineSessionFeedback.total).toBe(1);
    expect(result.baselineSessionFeedback.newRows[0]).toMatchObject({
      item: "feedbackNotifiedAt",
      atMs: Date.parse(IN_BASELINE),
    });
  });
});

describe("자격 밖 팝업 리뷰 열람", () => {
  it("실험군이 기준선 중에 연 팝업에서 오늘 리뷰를 봤으면 위반이다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    insertPopup(db, {
      anonymousId: "exp",
      todayFeedbackViewed: 1,
      openedAt: IN_BASELINE,
    });
    const { ineligiblePopupViews } = runQuietly(db);
    expect(ineligiblePopupViews.total).toBe(1);
    expect(ineligiblePopupViews.newRows[0].item).toBe("todayFeedbackViewed");
  });

  it("기준선이 끝난 뒤 지난 날(기준선 날짜) 리뷰를 본 것은 위반이 아니다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    insertPopup(db, {
      anonymousId: "exp",
      pastDayReviewViews: 2,
      openedAt: AFTER_BASELINE,
    });
    expect(runQuietly(db).ineligiblePopupViews.total).toBe(0);
  });

  it("대조군은 코드 검증 전에 본 지난 날 리뷰가 위반이고, 검증 뒤에 본 것은 아니다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON", VERIFIED);
    insertPopup(db, {
      eventId: "before",
      anonymousId: "con",
      periodFeedbackViewed: 1,
      pastDayReviewViews: 1,
      openedAt: AFTER_BASELINE,
    });
    insertPopup(db, {
      eventId: "after",
      anonymousId: "con",
      todayFeedbackViewed: 1,
      openedAt: "2027-01-05T11:00:00+09:00",
    });
    const { ineligiblePopupViews } = runQuietly(db);
    expect(ineligiblePopupViews.total).toBe(1);
    expect(ineligiblePopupViews.newRows[0]).toMatchObject({
      popupEventId: "before",
      item: "pastDayReviewViews",
    });
  });

  it("리뷰도 탭도 보지 않은 팝업은 읽지 않는다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON");
    insertPopup(db, { anonymousId: "con", openedAt: IN_BASELINE });
    expect(collectRecords(db).popups).toEqual([]);
  });

  it("연 시각이 없는 기록은 위반이 아니라 판정 불가로 센다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON");
    insertPopup(db, {
      anonymousId: "con",
      todayFeedbackViewed: 1,
      openedAt: null,
    });
    const result = runQuietly(db);
    expect(result.ineligiblePopupViews.total).toBe(0);
    expect(result.unjudgedPopupViews.total).toBe(1);
  });
});

describe("자격 밖 피드백 탭 노출", () => {
  it("코드 검증 전 대조군의 팝업에 주차별 탭 클릭·체류가 있으면 탭 노출로 잡고, 리뷰 열람으로는 세지 않는다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON", VERIFIED);
    // 설치 당일 탭 줄이 그려져 주차별 탭을 눌러 머문 기록
    insertPopup(db, {
      anonymousId: "con",
      tabWeekClicks: 1,
      periodFeedbackViewed: 1,
      openedAt: "2026-11-23T11:13:00+09:00",
    });
    const result = runQuietly(db);
    expect(result.ineligiblePopupViews.total).toBe(0);
    expect(result.ineligibleTabViews.total).toBe(1);
    expect(result.ineligibleTabViews.newRows[0].item).toBe(
      "tabWeekClicks,periodFeedbackViewed",
    );
  });

  it("기준선 중 실험군이 오늘 탭만 눌러도 탭 줄이 그려진 것이라 잡는다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    insertPopup(db, {
      anonymousId: "exp",
      tabTodayClicks: 2,
      openedAt: IN_BASELINE,
    });
    expect(runQuietly(db).ineligibleTabViews.newRows[0].item).toBe(
      "tabTodayClicks",
    );
  });

  it("자격이 생긴 뒤의 탭 클릭은 잡지 않는다(기준선 뒤 실험군, 코드 검증 뒤 대조군)", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    insertParticipant(db, "con", "CON", VERIFIED);
    insertPopup(db, {
      eventId: "e",
      anonymousId: "exp",
      tabWeekClicks: 1,
      periodFeedbackViewed: 1,
      openedAt: AFTER_BASELINE,
    });
    insertPopup(db, {
      eventId: "c",
      anonymousId: "con",
      tabTodayClicks: 1,
      tabWeekClicks: 1,
      openedAt: "2027-01-05T10:30:00+09:00",
    });
    expect(runQuietly(db).ineligibleTabViews.total).toBe(0);
  });

  it("리뷰와 탭 흔적이 함께 있는 자격 밖 팝업은 두 항목에 각각 한 건씩 든다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    insertPopup(db, {
      anonymousId: "exp",
      tabTodayClicks: 1,
      todayFeedbackViewed: 1,
      openedAt: IN_BASELINE,
    });
    const result = runQuietly(db);
    expect(result.ineligiblePopupViews.total).toBe(1);
    expect(result.ineligibleTabViews.total).toBe(1);
  });

  it("연 시각이 없는 탭 흔적은 판정 불가로 센다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON");
    insertPopup(db, { anonymousId: "con", tabWeekClicks: 1, openedAt: null });
    const result = runQuietly(db);
    expect(result.ineligibleTabViews.total).toBe(0);
    expect(result.unjudgedPopupViews.newRows[0].item).toBe("tabWeekClicks");
  });
});

describe("팝업 판정 시각 — 닫은 시각(연 시각 + 체류 시간)의 자격", () => {
  // 종료 코드 검증(VERIFIED 10:00:00) 39초 전에 연 팝업
  const OPENED_BEFORE_VERIFIED = "2027-01-05T09:59:21+09:00";

  it("대조군이 연 팝업 안에서 종료 코드를 통과하고 리뷰·탭을 봤으면 위반이 아니다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON", VERIFIED);
    // 108초 머물러 10:01:09에 닫았다
    insertPopup(db, {
      anonymousId: "con",
      dwellMs: 108000,
      todayFeedbackViewed: 1,
      pastDayReviewViews: 1,
      tabTodayClicks: 1,
      tabWeekClicks: 1,
      periodFeedbackViewed: 1,
      openedAt: OPENED_BEFORE_VERIFIED,
    });
    const result = runQuietly(db);
    expect(result.ineligiblePopupViews.total).toBe(0);
    expect(result.ineligibleTabViews.total).toBe(0);
  });

  it("대조군이 종료 코드 검증 전에 닫은 팝업의 리뷰·탭은 위반이고, 시각은 연 시각으로 적는다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON", VERIFIED);
    // 09:58:00에 열어 60초 머물고 09:59:00에 닫았다
    const openedAt = "2027-01-05T09:58:00+09:00";
    insertPopup(db, {
      anonymousId: "con",
      dwellMs: 60000,
      pastDayReviewViews: 1,
      tabWeekClicks: 1,
      openedAt,
    });
    const result = runQuietly(db);
    expect(result.ineligiblePopupViews.newRows).toEqual([
      expect.objectContaining({
        item: "pastDayReviewViews",
        atMs: Date.parse(openedAt),
      }),
    ]);
    expect(result.ineligibleTabViews.newRows).toEqual([
      expect.objectContaining({
        item: "tabWeekClicks",
        atMs: Date.parse(openedAt),
      }),
    ]);
  });

  it("닫은 시각이 코드 검증 시각과 같으면 자격이 있고, 1ms 이르면 없다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON", VERIFIED);
    for (const [eventId, dwellMs] of [
      ["at", 60000],
      ["before", 59999],
    ]) {
      insertPopup(db, {
        eventId,
        anonymousId: "con",
        dwellMs,
        tabTodayClicks: 1,
        openedAt: "2027-01-05T09:59:00+09:00",
      });
    }
    const { ineligibleTabViews } = runQuietly(db);
    expect(ineligibleTabViews.newRows.map((r) => r.popupEventId)).toEqual([
      "before",
    ]);
  });

  it("체류 시간이 없는 팝업은 연 시각으로 판정해, 연 뒤에 코드를 통과했어도 위반으로 남긴다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON", VERIFIED);
    insertPopup(db, {
      anonymousId: "con",
      dwellMs: null,
      tabWeekClicks: 1,
      openedAt: OPENED_BEFORE_VERIFIED,
    });
    expect(runQuietly(db).ineligibleTabViews.total).toBe(1);
  });

  it("기준선 마지막 날 밤에 연 실험군 팝업이 자정을 넘겨 닫혔으면 그 안의 리뷰·탭은 위반이 아니다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    // 23:59:00에 열어 2분 머물고, 피드백 기간 첫날 00:01:00에 닫았다
    insertPopup(db, {
      anonymousId: "exp",
      dwellMs: 120000,
      todayFeedbackViewed: 1,
      tabTodayClicks: 1,
      openedAt: `${kstDay(INSTALL, BASELINE_DAYS - 1)}T23:59:00+09:00`,
    });
    const result = runQuietly(db);
    expect(result.ineligiblePopupViews.total).toBe(0);
    expect(result.ineligibleTabViews.total).toBe(0);
  });

  it("기준선 안에서 열고 닫은 실험군 팝업의 리뷰·탭은 체류 시간이 있어도 위반이다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    // 23:00:00에 열어 2분 머물고 23:02:00에 닫았다
    insertPopup(db, {
      anonymousId: "exp",
      dwellMs: 120000,
      todayFeedbackViewed: 1,
      tabTodayClicks: 1,
      openedAt: IN_BASELINE,
    });
    const result = runQuietly(db);
    expect(result.ineligiblePopupViews.total).toBe(1);
    expect(result.ineligibleTabViews.total).toBe(1);
  });
});

describe("대조군 세션 리뷰 생성", () => {
  it("대조군 세션에 리뷰 문장이 있으면 잡고, 실험군 세션의 리뷰는 잡지 않는다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON");
    insertParticipant(db, "exp", "EXP");
    insertSession(db, { anonymousId: "con", sessionId: "c1", review: "…" });
    insertSession(db, { anonymousId: "exp", sessionId: "e1", review: "…" });
    const { controlSessionReviews } = runQuietly(db);
    expect(controlSessionReviews.total).toBe(1);
    expect(controlSessionReviews.newRows[0].sessionId).toBe("c1");
  });
});

describe("classify — 서버 도착 시각으로 신규를 센다", () => {
  const now = NOW;

  it("직전 실행 이후 하루 안에 도착한 것만 신규다", () => {
    const rows = [
      { arrivalMs: now - RUN_INTERVAL_MS },
      { arrivalMs: now - RUN_INTERVAL_MS - 1 },
      { arrivalMs: now },
    ];
    expect(classify(rows, now)).toMatchObject({ total: 3, newCount: 1 });
  });

  it("도착 시각을 읽을 수 없으면 전체에만 든다", () => {
    expect(classify([{ arrivalMs: null }], now)).toMatchObject({
      total: 1,
      newCount: 0,
    });
  });

  it("며칠 전에 본 팝업 기록이 늦게 도착해도, 도착한 다음 실행에서 신규로 잡힌다", () => {
    db = createTestDb();
    insertParticipant(db, "exp", "EXP");
    insertPopup(db, {
      anonymousId: "exp",
      todayFeedbackViewed: 1,
      openedAt: "2026-11-24T20:00:00+09:00",
      createdAt: IN_WINDOW,
    });
    expect(runQuietly(db).ineligiblePopupViews.newCount).toBe(1);
  });

  it("예전에 도착한 위반은 전체에만 든다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON");
    insertSession(db, {
      anonymousId: "con",
      review: "…",
      createdAt: BEFORE_WINDOW,
    });
    expect(runQuietly(db).controlSessionReviews).toMatchObject({
      total: 1,
      newCount: 0,
    });
  });
});

describe("collectRecords — DB 조회", () => {
  it("TEST 그룹 참여자의 기록은 빼고 읽는다", () => {
    db = createTestDb();
    insertParticipant(db, "tester", "TEST-CON");
    insertSession(db, { anonymousId: "tester", review: "…" });
    insertPopup(db, {
      anonymousId: "tester",
      todayFeedbackViewed: 1,
      openedAt: IN_BASELINE,
    });
    const { participants, sessions, popups } = collectRecords(db);
    expect(participants.size).toBe(0);
    expect(sessions).toEqual([]);
    expect(popups).toEqual([]);
  });

  it("저장 형식이 달라도 같은 시각은 같은 ms로 읽는다", () => {
    db = createTestDb();
    insertParticipant(db, "con", "CON", "2026-11-27T00:00:00.000Z");
    insertSession(db, {
      anonymousId: "con",
      feedbackViewedAt: "2026-11-27T09:00:00+09:00",
      createdAt: "2026-11-27 00:00:00",
    });
    const { participants, sessions } = collectRecords(db);
    const expected = Date.parse("2026-11-27T00:00:00.000Z");
    expect(Math.round(participants.get("con").verifiedMs)).toBe(expected);
    expect(Math.round(sessions[0].viewedMs)).toBe(expected);
    expect(Math.round(sessions[0].createdMs)).toBe(expected);
  });
});

describe("run — 감사 전체", () => {
  it("항목마다 전체·신규 건수를 내고, 출력에 anonymousId 원본을 남기지 않는다", () => {
    db = createTestDb();
    const secretId = "11111111-2222-3333-4444-555555555555";
    insertParticipant(db, secretId, "CON");
    insertSession(db, {
      anonymousId: secretId,
      sessionId: "1793084950187",
      review: "…",
      feedbackNotifiedAt: AFTER_BASELINE,
    });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = run(db, { now: NOW });

    expect(Object.keys(result)).toEqual(Object.keys(CHECK_LABELS));
    expect(result.controlSessionFeedback).toMatchObject({
      total: 1,
      newCount: 1,
    });
    expect(result.controlSessionReviews).toMatchObject({
      total: 1,
      newCount: 1,
    });
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("대조군 세션 리뷰 생성: 전체 1건, 신규 1건");
    expect(output).toContain("그룹=CON sessionId=1793084950187 항목=review");
    expect(output).not.toContain(secretId);
  });

  it("기록이 하나도 없으면 모든 항목이 0건이다", () => {
    db = createTestDb();
    const result = runQuietly(db);
    for (const name of Object.keys(CHECK_LABELS)) {
      expect(result[name]).toMatchObject({ total: 0, newCount: 0 });
    }
  });
});

// 항목마다 다른 건수와, 식별자가 담긴 신규 행을 둔다
function sampleResult() {
  const secret = "11111111-2222-3333-4444-555555555555";
  return Object.fromEntries(
    Object.keys(CHECK_LABELS).map((name, i) => [
      name,
      {
        total: i + 10,
        newCount: i,
        newRows: [{ anonymousId: secret, sessionId: "1793084950187" }],
      },
    ]),
  );
}

describe("formatExposureSummary — Healthchecks 본문", () => {
  it("항목마다 전체·신규 건수를 담고, 식별자는 담지 않는다", () => {
    const body = formatExposureSummary(sampleResult());
    for (const label of Object.values(CHECK_LABELS)) {
      expect(body).toContain(label);
    }
    expect(body).toContain("대조군 세션 피드백 알림·열람 10(신규 0)");
    expect(body).not.toContain("11111111");
    expect(body).not.toContain("1793084950187");
  });
});

describe("reportToHealthchecks — 실행 완료 알림", () => {
  it("위반이 있어도 success를 POST로 보내고 본문에 건수를 싣는다", async () => {
    const ping = { pingSuccess: vi.fn().mockResolvedValue({ ok: true }) };
    const result = sampleResult();
    await reportToHealthchecks(result, { ping });
    expect(ping.pingSuccess).toHaveBeenCalledWith(
      "FEEDBACK_EXPOSURE_PING_URL",
      { method: "POST", body: formatExposureSummary(result) },
    );
  });
});

describe("sendExposureGauges — Datadog gauge", () => {
  it("항목마다 전체·신규 gauge를 check 태그로 하나씩 보낸다", () => {
    const client = { send: vi.fn() };
    sendExposureGauges(sampleResult(), client);
    expect(client.send).toHaveBeenCalledTimes(
      Object.keys(CHECK_TAGS).length * Object.keys(GAUGES).length,
    );
    expect(client.send).toHaveBeenCalledWith(GAUGES.total, 10, "g", {
      check: "control_session_feedback",
    });
    expect(client.send).toHaveBeenCalledWith(GAUGES.newCount, 1, "g", {
      check: "baseline_session_feedback",
    });
  });

  it("모든 항목에 태그가 있고, 보내는 줄은 형식 검증과 태그 허용 목록을 통과한다", () => {
    expect(Object.keys(CHECK_TAGS)).toEqual(Object.keys(CHECK_LABELS));
    const client = {
      send: (name, value, type, tags) =>
        expect(formatMetric(name, value, type, tags, ALLOWED_TAGS)).toBe(
          `${name}:${value}|g|#check:${tags.check}`,
        ),
    };
    sendExposureGauges(sampleResult(), client);
  });
});
