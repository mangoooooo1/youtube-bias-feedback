// @vitest-environment jsdom
/* global Element */
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { loadPopup } from "./load-popup.js";
import {
  DAY,
  bootPopup,
  cleanupPopup,
  daysAgo,
  hasFeedbackTabs,
  participant,
  session,
} from "./boot-popup.js";

// 팝업 안에서 화면을 옮겨 다니는 조작(날짜·기간·범례·영상 목록 넘기기·홈으로)을 실제 팝업(boot)으로 확인한다.
let BASELINE_DAYS, TOTAL_DAYS, DAYS_PER_PERIOD;

beforeAll(async () => {
  const g = await loadPopup();
  ({ BASELINE_DAYS, TOTAL_DAYS, DAYS_PER_PERIOD } = g.VL);
  vi.unstubAllGlobals();
});

afterEach(cleanupPopup);

const kst = (iso) =>
  new Date(iso).toLocaleDateString("sv", { timeZone: "Asia/Seoul" });
const click = (root, selector) => root.querySelector(selector).click();

async function bootReady(stored, opts) {
  const p = await bootPopup(stored, opts);
  await vi.waitFor(() => expect(p.data.livePopupEvent).toBeTruthy());
  return p;
}

describe("날짜 이동", () => {
  it("어제로 갔다가 오늘로 돌아올 수 있고, 오늘에서는 다음 날짜로 갈 수 없다", async () => {
    const { root } = await bootReady(
      participant({ group: "EXP", installDate: daysAgo(BASELINE_DAYS + 1) }),
    );
    const { koreanDateLabel } = globalThis;
    const nextBtn = () => root.querySelector("#vl-date-next");
    expect(nextBtn().disabled).toBe(true);
    expect(root.textContent).toContain("오늘");

    click(root, "#vl-date-prev");
    expect(root.textContent).toContain(koreanDateLabel(new Date(daysAgo(1))));
    expect(nextBtn().disabled).toBe(false);

    click(root, "#vl-date-next");
    expect(nextBtn().disabled).toBe(true);
    expect(root.textContent).not.toContain(
      koreanDateLabel(new Date(daysAgo(1))),
    );
  });

  it("설치일보다 앞으로는 가지 않는다", async () => {
    const { root } = await bootReady(
      participant({
        group: "TEST-EXP",
        participantCode: "TEST-EXP",
        installDate: new Date().toISOString(),
      }),
    );
    const { koreanDateLabel } = globalThis;
    click(root, "#vl-date-prev");
    expect(root.textContent).not.toContain(
      koreanDateLabel(new Date(daysAgo(1))),
    );
    expect(root.querySelector("#vl-date-next").disabled).toBe(true);
  });
});

// 베이스라인 동안 만든 리뷰와 자정 크론이 마무리한 전날 리뷰는 세션 응답으로 오지 않아
// 로컬 세션에 없다. 팝업은 열 때마다 서버 이력을 받아 지난 날짜에 보여 줘야 한다.
describe("지난 날짜 리뷰 — 서버 이력", () => {
  const YESTERDAY = () => kst(daysAgo(1));
  const yesterdayReview = (review) => ({
    reviewDate: YESTERDAY(),
    review,
    sessionCount: 1,
  });
  // 어제 로컬 세션은 있지만 리뷰가 없다(베이스라인 날짜)
  const stored = (over) =>
    participant({
      group: "EXP",
      installDate: daysAgo(BASELINE_DAYS + 1),
      sessions: [session("s0", { endTime: daysAgo(1) })],
      ...over,
    });

  it("오늘 끝난 세션이 없어도 어제로 가면 서버에 저장된 리뷰가 보인다", async () => {
    const { root } = await bootReady(stored(), {
      responses: {
        "/api/today-reviews": { data: [yesterdayReview("어제 리뷰 문장")] },
      },
    });
    click(root, "#vl-date-prev");
    expect(root.textContent).toContain("어제 리뷰 문장");
  });

  it("같은 날 받은 캐시가 있어도 다시 받아 서버의 새 리뷰를 보이고 캐시를 바꾼다", async () => {
    const { root, data } = await bootReady(
      stored({
        sessions: [
          session("s0", { endTime: daysAgo(1) }),
          session("s1", { review: "오늘 리뷰 문장" }),
        ],
        todayReviewsCache: {
          anonymousId: "anon-1",
          reviews: [
            yesterdayReview("세션 때 본 리뷰"),
            {
              reviewDate: kst(new Date().toISOString()),
              review: "오늘 리뷰 문장",
              sessionCount: 1,
            },
          ],
        },
      }),
      {
        responses: {
          "/api/today-reviews": {
            data: [yesterdayReview("자정에 마무리한 리뷰")],
          },
        },
      },
    );
    click(root, "#vl-date-prev");
    expect(root.textContent).toContain("자정에 마무리한 리뷰");
    expect(root.textContent).not.toContain("세션 때 본 리뷰");
    expect(data.todayReviewsCache.reviews).toEqual([
      yesterdayReview("자정에 마무리한 리뷰"),
    ]);
  });

  it("서버 조회가 실패하면 같은 참여자의 캐시로 보인다", async () => {
    const { root } = await bootReady(
      stored({
        todayReviewsCache: {
          anonymousId: "anon-1",
          reviews: [yesterdayReview("캐시에 남은 리뷰")],
        },
      }),
      { responses: { "/api/today-reviews": () => ({ status: 500 }) } },
    );
    click(root, "#vl-date-prev");
    expect(root.textContent).toContain("캐시에 남은 리뷰");
  });

  it("서버 조회가 실패해도 다른 참여자의 캐시는 쓰지 않는다", async () => {
    const { root } = await bootReady(
      stored({
        todayReviewsCache: {
          anonymousId: "someone-else",
          reviews: [yesterdayReview("다른 사람 리뷰")],
        },
      }),
      { responses: { "/api/today-reviews": () => ({ status: 500 }) } },
    );
    click(root, "#vl-date-prev");
    expect(root.textContent).not.toContain("다른 사람 리뷰");
  });

  it("캐시 저장이 실패해도(저장 용량 초과) 팝업이 열리고 서버에서 받은 리뷰가 보인다", async () => {
    const { root } = await bootReady(stored(), {
      responses: {
        "/api/today-reviews": { data: [yesterdayReview("저장 못 한 리뷰")] },
      },
      failSet: (obj) => "todayReviewsCache" in obj,
    });
    click(root, "#vl-date-prev");
    expect(root.textContent).toContain("저장 못 한 리뷰");
  });

  // 저장소 초기화·재설치로 그날 로컬 세션이 없는 경우
  const viewingDay = (date) => ({
    date,
    confirmedCount: 1,
    chartCount: 1,
    chartSeconds: 120,
    timeDistribution: { 음악: 1 },
    countDistribution: { 음악: 1 },
  });

  it("그날 로컬 세션이 없어도 서버에 시청 기록과 리뷰가 있으면 리뷰가 보인다", async () => {
    const { root } = await bootReady(stored({ sessions: [] }), {
      responses: {
        "/api/today-reviews": { data: [yesterdayReview("복구된 리뷰")] },
        "/api/viewing-summary": {
          data: { days: [viewingDay(YESTERDAY())], periods: [] },
        },
      },
    });
    click(root, "#vl-date-prev");
    await vi.waitFor(() => expect(root.textContent).toContain("복구된 리뷰"));
    expect(root.textContent).not.toContain("이 날은 유효한 시청 기록이 없어요");
  });

  it("서버에 그날 시청 기록이 없으면 리뷰가 있어도 '시청 기록이 없어요' 화면이다", async () => {
    const { root } = await bootReady(stored({ sessions: [] }), {
      responses: {
        "/api/today-reviews": { data: [yesterdayReview("기록 없는 날 리뷰")] },
      },
    });
    click(root, "#vl-date-prev");
    expect(root.textContent).toContain("이 날은 유효한 시청 기록이 없어요");
    expect(root.textContent).not.toContain("기록 없는 날 리뷰");
  });
});

// 재설치·저장소 초기화로 기기에 오늘 세션이 없어도 서버의 오늘 리뷰를 보여 주고,
// 블러는 그 리뷰를 받은 세션의 서버 확인 기록으로 정한다.
describe("오늘 리뷰 — 기기에 리뷰를 받은 세션이 없을 때", () => {
  const TODAY = () => kst(new Date().toISOString());
  const serverToday = (over) => ({
    reviewDate: TODAY(),
    review: "오늘 서버 리뷰",
    sessionCount: 1,
    reviewSessionId: "s-before",
    reviewConfirmed: false,
    ...over,
  });
  const viewingToday = () => ({
    date: TODAY(),
    confirmedCount: 1,
    chartCount: 1,
    chartSeconds: 120,
    timeDistribution: { 음악: 1 },
    countDistribution: { 음악: 1 },
  });
  const boot = (sessions, row, over = {}) =>
    bootReady(
      participant({
        group: "EXP",
        installDate: daysAgo(BASELINE_DAYS + 1),
        sessions,
        ...over,
      }),
      {
        responses: {
          "/api/today-reviews": { data: [row] },
          "/api/viewing-summary": {
            data: { days: [viewingToday()], periods: [] },
          },
        },
      },
    );
  const confirmBtn = (root) => root.querySelector("#vl-feedback-confirm-btn");

  it("확인 기록이 없으면 가려서 보이고, 확인하면 리뷰를 받은 세션으로 기록한다", async () => {
    const { root, data, server } = await boot([], serverToday());
    await vi.waitFor(() => expect(confirmBtn(root)).not.toBeNull());
    expect(data.livePopupEvent.todayFeedbackViewed).toBe(0);

    click(root, "#vl-feedback-confirm-btn");
    await vi.waitFor(() =>
      expect(server.paths()).toContain(
        "/api/sessions/s-before/feedback-confirmed",
      ),
    );
    expect(confirmBtn(root)).toBeNull();
    expect(data.livePopupEvent.todayFeedbackViewed).toBe(1);
  });

  it("서버에 확인 기록이 있으면 가리지 않고 본 것으로 센다", async () => {
    const { root, data } = await boot(
      [],
      serverToday({ reviewConfirmed: true }),
    );
    await vi.waitFor(() =>
      expect(root.textContent).toContain("오늘 서버 리뷰"),
    );
    expect(confirmBtn(root)).toBeNull();
    expect(data.livePopupEvent.todayFeedbackViewed).toBe(1);
  });

  it("재설치 뒤 리뷰가 바뀌지 않은 새 세션만 있으면 확인은 리뷰를 받은 세션으로 기록한다", async () => {
    const { root, server } = await boot([session("s-after")], serverToday());
    await vi.waitFor(() => expect(confirmBtn(root)).not.toBeNull());

    click(root, "#vl-feedback-confirm-btn");
    await vi.waitFor(() =>
      expect(server.paths()).toContain(
        "/api/sessions/s-before/feedback-confirmed",
      ),
    );
    expect(server.paths()).not.toContain(
      "/api/sessions/s-after/feedback-confirmed",
    );
  });

  it("기기의 이전 리뷰 세션을 확인했어도 서버가 다른 세션에서 리뷰를 다시 만들었으면 가리고, 확인은 그 세션으로 기록한다", async () => {
    // s-new는 서버엔 저장됐지만 응답을 못 받아(409 재시도) 기기에 리뷰가 없다
    const { root, server } = await boot(
      [session("s-old", { review: "이전 리뷰" }), session("s-new")],
      serverToday({ reviewSessionId: "s-new" }),
      { confirmedFeedbackSessionIds: ["s-old"] },
    );
    await vi.waitFor(() => expect(confirmBtn(root)).not.toBeNull());

    click(root, "#vl-feedback-confirm-btn");
    await vi.waitFor(() =>
      expect(server.paths()).toContain(
        "/api/sessions/s-new/feedback-confirmed",
      ),
    );
    expect(server.paths()).not.toContain(
      "/api/sessions/s-old/feedback-confirmed",
    );
  });

  it("서버가 리뷰를 받은 세션을 모르면 확인을 기록할 곳이 없어 카드를 띄우지 않는다", async () => {
    const { root } = await boot([], serverToday({ reviewSessionId: null }));
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-date-prev")).not.toBeNull(),
    );
    expect(root.textContent).not.toContain("오늘 서버 리뷰");
  });
});

describe("기간 탭", () => {
  // 기준선 바로 다음 구간(지금 진행 중인 구간) 번호
  const currentWeek = () => BASELINE_DAYS / DAYS_PER_PERIOD + 1;

  // 기준선 다음 구간 진행 중, 그 구간에 분야 4개 → 상위 3개 + "그 밖" 범례
  async function bootFeedbackTab() {
    const installDate = daysAgo(BASELINE_DAYS + 1);
    const firstDay = Date.parse(installDate) + BASELINE_DAYS * DAY;
    const period = {
      periodIndex: currentWeek(),
      start: kst(firstDay),
      end: kst(firstDay + (DAYS_PER_PERIOD - 1) * DAY),
      timeDistribution: { 뉴스: 0.4, 게임: 0.3, 음악: 0.2, 교육: 0.1 },
    };
    const p = await bootReady(participant({ group: "EXP", installDate }), {
      responses: {
        "/api/viewing-summary": { data: { days: [], periods: [period] } },
      },
    });
    click(p.root, '[data-tab="feedback"]');
    await vi.waitFor(() =>
      expect(p.root.querySelector("#vl-period-legend")).not.toBeNull(),
    );
    return p;
  }

  const pressed = (root) =>
    [...root.querySelectorAll("[data-legend-key]")]
      .filter((b) => b.getAttribute("aria-pressed") === "true")
      .map((b) => b.dataset.legendKey);

  it("범례를 누르면 그 분야만 강조하고, 다시 누르면 강조를 푼다", async () => {
    const { root } = await bootFeedbackTab();
    expect(pressed(root)).toEqual([]);
    click(root, '[data-legend-key="뉴스"]');
    expect(pressed(root)).toEqual(["뉴스"]);
    click(root, '[data-legend-key="게임"]');
    expect(pressed(root)).toEqual(["게임"]);
    click(root, '[data-legend-key="게임"]');
    expect(pressed(root)).toEqual([]);
  });

  const selectedWeek = (root) =>
    root.querySelector("#vl-period-indicator").closest("[data-week]").dataset
      .week;

  async function openFeedbackTab(stored) {
    const { root } = await bootReady(stored);
    click(root, '[data-tab="feedback"]');
    return root;
  }

  it("진행 중인 구간으로 열리고, 직전 구간 버튼을 누르면 직전 구간을 보여 준다", async () => {
    const { root } = await bootFeedbackTab();
    const { VL } = globalThis;
    const prev = currentWeek() - 1;
    expect(selectedWeek(root)).toBe(String(currentWeek()));

    click(root, `#vl-week-btns [data-week="${prev}"]`);
    expect(selectedWeek(root)).toBe(String(prev));
    expect(root.textContent).toContain(VL.weeks[prev - 1].range);
  });

  it("1구간 진행 중이면 1구간으로 열린다", async () => {
    const root = await openFeedbackTab(
      participant({
        group: "TEST-EXP",
        participantCode: "TEST-EXP",
        installDate: new Date().toISOString(),
      }),
    );
    expect(selectedWeek(root)).toBe("1");
  });

  it("마지막 구간이 지난 뒤에는 마지막 구간으로 열린다", async () => {
    const { VL } = globalThis;
    const root = await openFeedbackTab(
      participant({ group: "EXP", installDate: daysAgo(TOTAL_DAYS + 1) }),
    );
    expect(selectedWeek(root)).toBe(String(VL.TOTAL_WEEKS));
  });

  it("지난 기간 버튼을 누르면 그 기간을 보여 주고 강조를 푼다. 아직 안 온 기간은 누를 수 없다", async () => {
    const { root } = await bootFeedbackTab();
    const { VL } = globalThis;
    const prev = currentWeek() - 1;
    click(root, '[data-legend-key="뉴스"]');

    click(root, `#vl-week-btns [data-week="${prev}"]`);
    expect(root.textContent).toContain(VL.weeks[prev - 1].range);
    expect(root.querySelector("#vl-period-legend")).toBeNull();

    click(root, `#vl-week-btns [data-week="${currentWeek()}"]`);
    expect(pressed(root)).toEqual([]);

    // 마지막 구간은 아직 오지 않았으면 잠기고, 지금 진행 중인 구간이면 누를 수 있다
    const last = root.querySelector(
      `#vl-week-btns [data-week="${VL.TOTAL_WEEKS}"]`,
    );
    expect(last.disabled).toBe(currentWeek() < VL.TOTAL_WEEKS);
  });

  it("기간 버튼을 누르면 밑줄이 이전 기간 위치에서 새 기간으로 미끄러진다", async () => {
    const { root, runFrames } = await bootFeedbackTab();
    // jsdom은 위치를 재지 않아, 밑줄의 위치를 그 버튼 번호 × 60px로 돌려준다
    const rect = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function () {
        const week = Number(this.closest("[data-week]")?.dataset.week ?? 0);
        return { left: week * 60 };
      });
    try {
      const prev = currentWeek() - 1;
      click(root, `#vl-week-btns [data-week="${prev}"]`);
      const indicator = root.querySelector("#vl-period-indicator");
      expect(indicator.closest("[data-week]").dataset.week).toBe(String(prev));
      // 직전 구간 밑줄을 진행 중인 구간 자리(+60px)에 두었다가
      expect(indicator.style.transform).toContain("translateX(60px)");
      // 다음 프레임에 제자리로 옮긴다
      runFrames();
      expect(indicator.style.transform).not.toContain("translateX");
      expect(indicator.style.transition).toContain("transform");
    } finally {
      rect.mockRestore();
    }
  });
});

// 설치 시각을 자정 1ms 전으로 잡으면 24시간 기준은 n+1일째, 달력 기준은 n+2일째로 갈린다
describe("설치 일차 — KST 달력 기준", () => {
  // 오늘 = 정오 KST로 고정
  const NOW = Date.parse("2026-03-05T12:00:00+09:00");
  const TODAY_START = Date.parse("2026-03-05T00:00:00+09:00");
  const installBeforeMidnight = (n) =>
    new Date(TODAY_START - n * DAY - 1).toISOString();
  const boot = (stored) => bootReady(stored, { now: NOW });

  it("어제 자정 직전에 설치했으면 머리말이 2일째다", async () => {
    const { root } = await boot(
      participant({ group: "CON", installDate: installBeforeMidnight(0) }),
    );
    expect(root.textContent).toContain("설치 2일째");
  });

  it("베이스라인 마지막 날이면 실험군 홈에 하루 뒤부터 분석을 받는다고 안내한다", async () => {
    const { root } = await boot(
      participant({
        group: "EXP",
        installDate: installBeforeMidnight(BASELINE_DAYS - 2),
      }),
    );
    expect(root.textContent).toContain(`설치 ${BASELINE_DAYS}일째`);
    expect(root.textContent).toContain("1일 뒤부터 나만의 시청 분석");
  });

  it("기준선 다음 구간 첫날이면 기간 탭이 그 구간으로 열린다", async () => {
    const { root } = await boot(
      participant({
        group: "EXP",
        installDate: installBeforeMidnight(BASELINE_DAYS - 1),
      }),
    );
    click(root, '[data-tab="feedback"]');
    const indicator = root.querySelector("#vl-period-indicator");
    expect(indicator.closest("[data-week]").dataset.week).toBe(
      String(BASELINE_DAYS / DAYS_PER_PERIOD + 1),
    );
  });
});

describe("영상 목록 넘기기", () => {
  it("10개가 넘으면 페이지로 나누고, 화살표로 한 페이지씩 앞뒤로 넘긴다", async () => {
    const now = new Date().toISOString();
    const videos = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [
        `video__v${i}`,
        {
          eventId: `e${i}`,
          videoId: `vid${i}`,
          title: `영상 ${i}`,
          watchedAt: now,
          watchedSeconds: 60,
        },
      ]),
    );
    const scrollBy = vi.fn();
    Object.defineProperty(Element.prototype, "scrollBy", {
      value: scrollBy,
      configurable: true,
    });
    try {
      const { root } = await bootReady({
        ...participant({
          group: "EXP",
          installDate: daysAgo(BASELINE_DAYS + 1),
          sessions: [session("s1", { review: "리뷰" })],
        }),
        ...videos,
      });
      const pager = root.querySelector(".vl-vid-pager");
      expect(pager.querySelector(".vl-vid-page-label").textContent).toBe("1/2");
      const scroller = pager.querySelector(".vl-vid-scroll");
      Object.defineProperty(scroller, "clientWidth", { value: 300 });

      pager.querySelector(".vl-vid-next").click();
      pager.querySelector(".vl-vid-prev").click();
      expect(scrollBy.mock.calls).toEqual([
        [{ left: 300, behavior: "smooth" }],
        [{ left: -300, behavior: "smooth" }],
      ]);
    } finally {
      delete Element.prototype.scrollBy;
    }
  });
});

describe("대조군 종료 후 리뷰 화면", () => {
  it("홈으로 돌아가면 리뷰 탭을 닫고 다시 열람 버튼을 보여 준다", async () => {
    const { root } = await bootReady(
      participant({
        group: "CON",
        installDate: daysAgo(TOTAL_DAYS + 1),
        studyEndCodeVerified: true,
      }),
    );
    click(root, "#vl-study-end-cta");
    expect(hasFeedbackTabs(root)).toBe(true);

    click(root, "#vl-study-end-back");
    expect(hasFeedbackTabs(root)).toBe(false);
    expect(root.querySelector("#vl-study-end-cta")).not.toBeNull();
  });
});

// 수집은 마지막 날 다음 날 00:00 KST에 멈춘다. 리뷰 공개(09:00)를 기다리지 않고 그때부터 머리말과 하루 탭이 바뀐다
describe("참여 기간이 끝난 뒤 — 머리말과 하루 탭", () => {
  const INSTALL = "2026-03-01T10:00:00+09:00";
  const lastDayAt = () =>
    new Date(Date.parse(INSTALL) + (TOTAL_DAYS - 1) * DAY);
  const COLLECTION_ENDS_AT = () =>
    Date.parse(`${kst(Date.parse(INSTALL) + TOTAL_DAYS * DAY)}T00:00:00+09:00`);
  // 팝업 바깥 틀의 첫 요소가 머리말이다(대조군 홈 본문의 숫자 칸과 섞지 않는다)
  const header = (root) => root.firstElementChild.firstElementChild.textContent;

  it.each(["EXP", "CON"])(
    "%s: 수집이 멈추기 직전까지는 연구 중 머리말이다",
    async (group) => {
      const { root } = await bootReady(
        participant({ group, installDate: INSTALL }),
        { now: COLLECTION_ENDS_AT() - 1 },
      );
      expect(header(root)).toContain(
        `설치 ${TOTAL_DAYS}일째 · 오늘이 마지막 날`,
      );
      expect(header(root)).not.toContain("D-0");
      expect(header(root)).toContain("참여 중 · P-001");
    },
  );

  it.each(["EXP", "CON"])(
    "%s: 마지막 전날 머리말은 남은 날을 종료 D-1로 적는다",
    async (group) => {
      const { root } = await bootReady(
        participant({ group, installDate: INSTALL }),
        { now: COLLECTION_ENDS_AT() - DAY - 1 },
      );
      expect(header(root)).toContain(`설치 ${TOTAL_DAYS - 1}일째 · 종료 D-1`);
      expect(header(root)).not.toContain("마지막 날");
    },
  );

  // 대조군 홈 숫자 칸: 설명 줄 바로 위가 큰 글씨 값이다
  const cellValue = (root, label) =>
    [...root.querySelectorAll("div")]
      .find((el) => el.textContent.trim() === label)
      ?.previousElementSibling?.textContent.trim() ?? null;

  it("대조군 홈의 남은 날 칸은 마지막 날에 D-0 대신 '오늘'과 '참여 기간 마지막 날'을 보인다", async () => {
    const { root } = await bootReady(
      participant({ group: "CON", installDate: INSTALL }),
      { now: COLLECTION_ENDS_AT() - 1 },
    );
    expect(cellValue(root, "참여 기간 마지막 날")).toBe("오늘");
    expect(cellValue(root, "참여 기간 종료까지")).toBeNull();
    expect(root.textContent).not.toContain("D-0");
  });

  it("대조군 홈의 남은 날 칸은 마지막 전날까지 D-N과 '참여 기간 종료까지'를 보인다", async () => {
    const { root } = await bootReady(
      participant({ group: "CON", installDate: INSTALL }),
      { now: COLLECTION_ENDS_AT() - DAY - 1 },
    );
    expect(cellValue(root, "참여 기간 종료까지")).toBe("D-1");
    expect(cellValue(root, "참여 기간 마지막 날")).toBeNull();
  });

  it.each(["EXP", "CON"])(
    "%s: 수집이 멈춘 뒤에는 머리말·화면 어디에도 '마지막 날'이 없다",
    async (group) => {
      const { root } = await bootReady(
        participant({ group, installDate: INSTALL }),
        { now: COLLECTION_ENDS_AT() },
      );
      expect(root.textContent).not.toContain("마지막 날");
    },
  );

  it.each([
    ["EXP", "수집이 멈춘 순간", 0],
    ["CON", "수집이 멈춘 순간", 0],
    ["EXP", "전송 유예까지 끝난 뒤", 10 * DAY],
    ["CON", "전송 유예까지 끝난 뒤", 10 * DAY],
  ])(
    "%s: %s부터 머리말이 참여 기간 종료로 바뀌고 일수는 참여 기간 길이에서 멈춘다",
    async (group, _label, after) => {
      const { root } = await bootReady(
        participant({ group, installDate: INSTALL }),
        { now: COLLECTION_ENDS_AT() + after },
      );
      expect(header(root)).toContain(`${TOTAL_DAYS}일 참여 완료`);
      expect(header(root)).toContain("참여 기간 종료 · P-001");
      expect(header(root)).not.toContain("설치");
      expect(header(root)).not.toContain("D-");
    },
  );

  it("하루 탭은 참여 마지막 날로 열리고, 그 다음 날짜로는 갈 수 없다", async () => {
    const { root } = await bootReady(
      participant({ group: "EXP", installDate: INSTALL }),
      { now: COLLECTION_ENDS_AT() + 2 * 3600000 },
    );
    const { koreanDateLabel } = globalThis;
    const lastLabel = koreanDateLabel(lastDayAt());
    const nextBtn = () => root.querySelector("#vl-date-next");
    expect(root.textContent).toContain(lastLabel);
    expect(nextBtn().disabled).toBe(true);
    expect(root.textContent).not.toContain("자동으로 수집이 시작돼요");
    expect(root.textContent).not.toContain("아직 오늘 시청 기록이 없어요");

    click(root, "#vl-date-next");
    expect(root.textContent).toContain(lastLabel);

    click(root, "#vl-date-prev");
    expect(root.textContent).toContain(
      koreanDateLabel(new Date(lastDayAt().getTime() - DAY)),
    );
    expect(nextBtn().disabled).toBe(false);
    click(root, "#vl-date-next");
    expect(root.textContent).toContain(lastLabel);
    expect(nextBtn().disabled).toBe(true);
  });

  const COLLECTING_TEXTS = [
    "시청 기록을 수집하고 있어요",
    "평소처럼 유튜브를 시청해 주세요",
    "오늘 시청한 영상",
    "ViewLens와 함께한 지",
    "참여 기간 중 피드백 제공 시점",
  ];

  it("대조군 홈은 연구 중에는 수집 안내와 숫자 칸을 그대로 보여 준다", async () => {
    const { root } = await bootReady(
      participant({ group: "CON", installDate: INSTALL }),
      { now: COLLECTION_ENDS_AT() - 1 },
    );
    for (const text of COLLECTING_TEXTS) {
      expect(root.textContent).toContain(text);
    }
    expect(root.textContent).not.toContain("참여해 주셔서 감사해요");
  });

  it("대조군 홈은 수집이 멈추면 리뷰 공개 전이라도 수집 안내·숫자 칸 대신 감사 인사만 보여 준다", async () => {
    const { root } = await bootReady(
      participant({ group: "CON", installDate: INSTALL }),
      { now: COLLECTION_ENDS_AT() + 2 * 3600000 },
    );
    expect(root.textContent).toContain("참여해 주셔서 감사해요");
    expect(root.textContent).toContain(
      "시청 기록은 연구 목적으로 안전하게 보관돼요.",
    );
    for (const text of COLLECTING_TEXTS) {
      expect(root.textContent).not.toContain(text);
    }
    expect(root.querySelector("#vl-study-end-cta")).toBeNull();
  });

  it("대조군 홈은 리뷰가 공개되면 리뷰 열람 주 버튼을 두고, 누르면 코드 입력 화면을 연다", async () => {
    const { root } = await bootReady(
      participant({ group: "CON", installDate: INSTALL }),
      { now: COLLECTION_ENDS_AT() + 10 * 3600000 },
    );
    const cta = root.querySelector("#vl-study-end-cta");
    expect(cta.textContent).toContain("시청 리뷰가 준비됐어요");
    expect(cta.style.background).toBe("var(--vl-accent)");
    expect(root.textContent).toContain("참여해 주셔서 감사해요");
    for (const text of COLLECTING_TEXTS) {
      expect(root.textContent).not.toContain(text);
    }

    click(root, "#vl-study-end-cta");
    expect(root.querySelector("#vl-study-end-code-input")).not.toBeNull();
  });

  // 종료 안내는 헤더 배지의 툴팁 문구로 보인다
  const banner = (root) =>
    root
      .querySelector("#vl-participation-ended-banner")
      ?.getAttribute("data-tip") ?? null;

  it.each(["EXP", "CON"])(
    "%s: 연구 중에는 종료 안내 배너가 없다",
    async (group) => {
      const { root } = await bootReady(
        participant({ group, installDate: INSTALL }),
        { now: COLLECTION_ENDS_AT() - 1 },
      );
      expect(banner(root)).toBeNull();
    },
  );

  // 전송 유예(3일)를 기다리지 않고 수집이 멈춘 순간부터 집단별 다음 단계를 안내한다
  it.each([
    [
      "실험군",
      { group: "EXP" },
      2,
      "연구자가 보내 드릴 설문 안내를 기다려 주세요",
    ],
    [
      "코드 입력 전 대조군",
      { group: "CON" },
      2,
      "1차 설문을 마치면 받는 코드로",
    ],
    [
      "코드 확인 후 대조군",
      { group: "CON", studyEndCodeVerified: true },
      10,
      "2차 설문으로 돌아가 이어서 응답해 주세요",
    ],
  ])(
    "%s: 수집이 멈춘 뒤 배너가 다음 단계를 안내한다",
    async (_label, over, hoursAfter, nextStep) => {
      const { root } = await bootReady(
        participant({ installDate: INSTALL, ...over }),
        { now: COLLECTION_ENDS_AT() + hoursAfter * 3600000 },
      );
      expect(banner(root)).toContain(nextStep);
    },
  );

  // 머리말 바로 아래(탭보다 위) 자리에 홈으로 줄이 있는지
  const backRowUnderHeader = (root) =>
    root.firstElementChild.children[1].querySelector("#vl-study-end-back");

  it.each([
    ["코드 입력 전", false, "가 준비됐어요", "#vl-study-end-code-input"],
    ["코드 확인 후", true, " 다시 보기", "[data-tab]"],
  ])(
    "대조군(%s): 리뷰 화면에서는 머리말 아래에 홈으로 줄을 두고, 종료 안내 배지는 그대로 남는다",
    async (_label, verified, ctaSuffix, screenSelector) => {
      const { root } = await bootReady(
        participant({
          group: "CON",
          installDate: INSTALL,
          studyEndCodeVerified: verified,
        }),
        { now: COLLECTION_ENDS_AT() + 10 * 3600000 },
      );
      expect(root.querySelector("#vl-study-end-cta").textContent).toContain(
        `시청 리뷰${ctaSuffix}`,
      );

      click(root, "#vl-study-end-cta");
      expect(root.querySelector(screenSelector)).not.toBeNull();
      expect(banner(root)).not.toBeNull();
      expect(backRowUnderHeader(root)).not.toBeNull();

      click(root, "#vl-study-end-back");
      expect(banner(root)).not.toBeNull();
      expect(root.querySelector("#vl-study-end-back")).toBeNull();
    },
  );
});
