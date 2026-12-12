// @vitest-environment jsdom
/* global document, FileReader, KeyboardEvent */
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { loadPopup } from "./load-popup.js";
import {
  SERVER,
  bootPopup,
  cleanupPopup,
  daysAgo,
  hasHome,
  participant,
  stubReload,
} from "./boot-popup.js";

// 온보딩을 마친 뒤의 등록·복구·초기화, 팝업을 닫을 때의 마지막 기록 전송,
// 열려 있는 동안 1초마다 바뀌는 "수집 중" 표시를 실제 팝업(boot)으로 확인한다.
let BASELINE_DAYS;

beforeAll(async () => {
  const g = await loadPopup();
  ({ BASELINE_DAYS } = g.VL);
  vi.unstubAllGlobals();
});

afterEach(cleanupPopup);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const click = (root, selector) => root.querySelector(selector).click();

async function submitCode(root, code) {
  root.querySelector("#vl-onboard-input").value = code;
  click(root, "#vl-onboard-btn");
}

const pressEnter = (el) =>
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
// 일어나지 않아야 하는 비동기 처리(두 번째 확인 요청 등)가 끝날 시간을 준다
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("온보딩 완료 후", () => {
  it("처음 등록하는 코드면 새 익명 ID·설치일을 저장하고 서버에 등록한 뒤 홈 화면을 보여 준다", async () => {
    const { root, data, server } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: { valid: true, group_code: "EXP" },
          },
        },
      },
    );
    const before = Date.now();
    await submitCode(root, "ab-cdef");
    await vi.waitFor(() => expect(data.participantSynced).toBe(true));

    expect(data).toMatchObject({
      group: "EXP",
      participantCode: "AB-CDEF",
      participantToken: "new-tok",
    });
    expect(data.anonymousId).toMatch(UUID);
    expect(Date.parse(data.installDate)).toBeGreaterThanOrEqual(before);
    const reg = server.calls.find((c) => c.path === "/api/participants");
    expect(reg.body).toEqual({
      anonymousId: data.anonymousId,
      participantCode: "AB-CDEF",
      group_code: "EXP",
      installDate: data.installDate,
    });
    expect(hasHome(root)).toBe(true);
  });

  it("코드를 입력한 직후 첫 화면부터 머리말에 참여 코드가 보인다", async () => {
    const { root } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: { valid: true, group_code: "CON" },
          },
        },
      },
    );
    await submitCode(root, "ab-cdef");
    await vi.waitFor(() => expect(hasHome(root)).toBe(true));
    expect(root.textContent).toContain("참여 중 · AB-CDEF");
  });

  it("재설치 복구를 고르면 서버가 돌려준 기존 값을 저장하고 새로 등록하지 않고 다시 연다", async () => {
    const oldInstall = daysAgo(3);
    const { root, data, server } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: {
              valid: true,
              group_code: "CON",
              previouslyRegistered: true,
            },
          },
          "/api/participants/recover": {
            data: {
              anonymousId: "old-anon",
              participantToken: "old-tok",
              installDate: oldInstall,
              group_code: "CON",
            },
          },
        },
      },
    );
    const reload = stubReload();
    await submitCode(root, "AB-CDEF");
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-yes")).not.toBeNull(),
    );
    click(root, "#vl-recover-yes");
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());

    expect(data).toMatchObject({
      anonymousId: "old-anon",
      participantToken: "old-tok",
      participantCode: "AB-CDEF",
      group: "CON",
      installDate: oldInstall,
      participantSynced: true,
    });
    const recover = server.calls.find(
      (c) => c.path === "/api/participants/recover",
    );
    expect(recover.body).toEqual({ participantCode: "AB-CDEF" });
    expect(server.paths()).not.toContain("/api/participants");
  });

  // 이미 등록된 코드로 새로 등록하면 같은 사람이 기기마다 다른 일정·리뷰를 받는다
  it("이미 등록된 코드에서 '아니오'를 누르면 등록하지 않고 안내를 보이며, 돌아가기를 누르면 입력한 코드 그대로 입력 화면으로 돌아간다", async () => {
    const { root, data, server } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: {
              valid: true,
              group_code: "EXP",
              previouslyRegistered: true,
            },
          },
        },
      },
    );
    await submitCode(root, "AB-CDEF");
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-no")).not.toBeNull(),
    );
    click(root, "#vl-recover-no");

    const guide = root.querySelector("#vl-recover-guide");
    expect(guide.style.display).toBe("");
    expect(guide.textContent).toContain("이미 등록된 코드예요");
    expect(root.querySelector("#vl-recover-ask").style.display).toBe("none");

    click(root, "#vl-recover-back");
    expect(root.querySelector("#vl-recover-modal")).toBeNull();
    expect(root.querySelector("#vl-onboard-input").value).toBe("AB-CDEF");
    expect(server.paths()).not.toContain("/api/participants");
    expect(server.paths()).not.toContain("/api/participants/recover");
    expect(data.group).toBeUndefined();
    expect(data.participantCode).toBeUndefined();
    expect(data.installDate).toBeUndefined();
  });

  it("복구 요청이 실패하면 새로 등록하지 않고 다시 누르라고 안내하며, 다시 눌러 성공하면 복구한다", async () => {
    const oldInstall = daysAgo(3);
    let recoverCalls = 0;
    const { root, data, server } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: {
              valid: true,
              group_code: "EXP",
              previouslyRegistered: true,
            },
          },
          "/api/participants/recover": () =>
            ++recoverCalls === 1
              ? { status: 500, body: {} }
              : {
                  body: {
                    data: {
                      anonymousId: "old-anon",
                      participantToken: "old-tok",
                      installDate: oldInstall,
                      group_code: "EXP",
                    },
                  },
                },
        },
      },
    );
    const reload = stubReload();
    await submitCode(root, "AB-CDEF");
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-yes")).not.toBeNull(),
    );
    click(root, "#vl-recover-yes");
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-err").style.display).toBe(""),
    );

    const yes = root.querySelector("#vl-recover-yes");
    expect(yes.disabled).toBe(false);
    expect(yes.textContent).toBe("예, 맞아요");
    expect(server.paths()).not.toContain("/api/participants");
    expect(data.group).toBeUndefined();

    click(root, "#vl-recover-yes");
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(recoverCalls).toBe(2);
    expect(data).toMatchObject({
      anonymousId: "old-anon",
      participantCode: "AB-CDEF",
      group: "EXP",
      installDate: oldInstall,
    });
    expect(server.paths()).not.toContain("/api/participants");
  });

  // 기다리는 중에 "아니오" → "돌아가기"로 코드를 고치는 사이 늦은 성공이 오면 앞 코드로 온보딩된다
  it("복구 응답을 기다리는 동안에는 '아니오'를 누를 수 없고, 응답이 오면 '예'로 고른 대로 복구한다", async () => {
    const oldInstall = daysAgo(3);
    let answer;
    const held = new Promise((resolve) => {
      answer = resolve;
    });
    const { root, data } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: {
              valid: true,
              group_code: "EXP",
              previouslyRegistered: true,
            },
          },
          "/api/participants/recover": () => held,
        },
      },
    );
    const reload = stubReload();
    await submitCode(root, "AB-CDEF");
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-yes")).not.toBeNull(),
    );
    click(root, "#vl-recover-yes");

    expect(root.querySelector("#vl-recover-no").disabled).toBe(true);
    click(root, "#vl-recover-no");
    expect(root.querySelector("#vl-recover-guide").style.display).toBe("none");
    expect(root.querySelector("#vl-recover-ask").style.display).toBe("");

    answer({
      body: {
        data: {
          anonymousId: "old-anon",
          participantToken: "old-tok",
          installDate: oldInstall,
          group_code: "EXP",
        },
      },
    });
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(data).toMatchObject({
      anonymousId: "old-anon",
      participantCode: "AB-CDEF",
      group: "EXP",
      installDate: oldInstall,
    });
  });

  it("복구 요청이 실패하면 '아니오'도 다시 눌러 안내로 넘어갈 수 있다", async () => {
    const { root, server } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: {
              valid: true,
              group_code: "EXP",
              previouslyRegistered: true,
            },
          },
          "/api/participants/recover": () => ({ status: 500, body: {} }),
        },
      },
    );
    await submitCode(root, "AB-CDEF");
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-yes")).not.toBeNull(),
    );
    click(root, "#vl-recover-yes");
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-err").style.display).toBe(""),
    );

    expect(root.querySelector("#vl-recover-no").disabled).toBe(false);
    click(root, "#vl-recover-no");
    expect(root.querySelector("#vl-recover-guide").style.display).toBe("");
    expect(server.paths()).not.toContain("/api/participants");
  });

  // Enter는 꺼진 확인 버튼과 달리 막히지 않아, 두 번 제출되면 확인 창이 겹치고 위 창의 버튼이 듣지 않는다
  it("코드를 확인하는 중에 Enter를 한 번 더 눌러도 한 번만 확인한다", async () => {
    let answer;
    const held = new Promise((resolve) => {
      answer = resolve;
    });
    const { root, server } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": () => held,
        },
      },
    );
    const input = root.querySelector("#vl-onboard-input");
    input.value = "AB-CDEF";
    pressEnter(input);
    await vi.waitFor(() =>
      expect(server.count("/api/participants/validate")).toBe(1),
    );
    pressEnter(input);
    await settle();

    expect(server.count("/api/participants/validate")).toBe(1);
    answer({
      body: {
        data: { valid: true, group_code: "EXP", previouslyRegistered: true },
      },
    });
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-modal")).not.toBeNull(),
    );
    await settle();
    expect(root.querySelectorAll("#vl-recover-modal")).toHaveLength(1);
  });

  it("확인 창이 떠 있을 때 입력란에서 Enter를 눌러도 창이 하나만 뜨고, 그 창의 '예'로 한 번 복구한다", async () => {
    const oldInstall = daysAgo(3);
    const { root, data, server } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: {
              valid: true,
              group_code: "EXP",
              previouslyRegistered: true,
            },
          },
          "/api/participants/recover": {
            data: {
              anonymousId: "old-anon",
              participantToken: "old-tok",
              installDate: oldInstall,
              group_code: "EXP",
            },
          },
        },
      },
    );
    const reload = stubReload();
    const input = root.querySelector("#vl-onboard-input");
    input.value = "AB-CDEF";
    pressEnter(input);
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-modal")).not.toBeNull(),
    );
    pressEnter(input);
    await settle();

    expect(server.count("/api/participants/validate")).toBe(1);
    expect(root.querySelectorAll("#vl-recover-modal")).toHaveLength(1);
    click(root, "#vl-recover-yes");
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(server.count("/api/participants/recover")).toBe(1);
    expect(data).toMatchObject({ anonymousId: "old-anon", group: "EXP" });
  });

  it("연구자 모드에서 온보딩으로 돌아가면 참여 정보만 지우고 시청 기록은 남긴 채 다시 연다", async () => {
    const { root, data } = await bootPopup(
      participant({
        group: "TEST-EXP",
        participantCode: "TEST-EXP",
        installDate: daysAgo(1),
        sessions: [],
      }),
    );
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-researcher-reset")).not.toBeNull(),
    );
    const reload = stubReload();
    click(root, "#vl-researcher-reset");
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());

    for (const key of [
      "group",
      "participantCode",
      "installDate",
      "participantSynced",
    ]) {
      expect(data).not.toHaveProperty(key);
    }
    expect(data).toMatchObject({ sessions: [] });
  });

  async function resetResearcherOnboarding(stored) {
    const { root, data } = await bootPopup(stored);
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-researcher-reset")).not.toBeNull(),
    );
    const reload = stubReload();
    click(root, "#vl-researcher-reset");
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    return data;
  }

  it("연구자 모드에서 온보딩으로 돌아가면 참여자 ID·토큰·등록 실패 기록도 지운다", async () => {
    const data = await resetResearcherOnboarding(
      participant({
        group: "TEST-EXP",
        participantCode: "TEST-EXP",
        installDate: daysAgo(1),
        participantSyncFailure: { kind: "permanent", httpStatus: 400 },
      }),
    );

    for (const key of [
      "anonymousId",
      "participantToken",
      "participantSyncFailure",
    ]) {
      expect(data).not.toHaveProperty(key);
    }
  });

  it("연구자 모드 리셋 뒤 다른 TEST 코드로 다시 온보딩하면 새 ID로 등록하고, 로컬 값이 등록 요청과 같다", async () => {
    const afterReset = await resetResearcherOnboarding(
      participant({
        group: "TEST-EXP",
        participantCode: "TEST-EXP",
        installDate: daysAgo(1),
      }),
    );
    cleanupPopup();

    const { root, data, server } = await bootPopup(
      structuredClone(afterReset),
      {
        responses: {
          "/api/participants/validate": {
            data: { valid: true, group_code: "TEST-CON" },
          },
        },
      },
    );
    await submitCode(root, "TEST-CON");
    await vi.waitFor(() => expect(data.participantSynced).toBe(true));

    const reg = server.calls.find((c) => c.path === "/api/participants");
    expect(reg.body.anonymousId).toMatch(UUID);
    expect(reg.body.anonymousId).not.toBe("anon-1");
    expect(reg.body).toEqual({
      anonymousId: data.anonymousId,
      participantCode: "TEST-CON",
      group_code: "TEST-CON",
      installDate: data.installDate,
    });
  });
});

describe("팝업을 닫을 때", () => {
  async function bootWithBeacon() {
    const p = await bootPopup(
      participant({ group: "EXP", installDate: daysAgo(BASELINE_DAYS + 1) }),
    );
    await vi.waitFor(() => expect(p.data.livePopupEvent).toBeTruthy());
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { sendBeacon });
    return { ...p, sendBeacon };
  }

  async function beaconPayload(sendBeacon) {
    const [url, blob] = sendBeacon.mock.calls[0];
    // jsdom의 Blob에는 text()가 없다
    const text = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(blob);
    });
    expect(blob.type).toBe("application/json");
    return { url, body: JSON.parse(text) };
  }

  it("pagehide면 마지막 기록을 남기고 sendBeacon으로도 보낸다", async () => {
    const { data, sendBeacon } = await bootWithBeacon();
    const eventId = data.livePopupEvent.eventId;
    globalThis.dispatchEvent(new Event("pagehide"));

    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const { url, body } = await beaconPayload(sendBeacon);
    expect(url).toBe(`${SERVER}/api/popup-events`);
    expect(body).toMatchObject({
      eventId,
      anonymousId: "anon-1",
      participantToken: "tok-1",
    });
    expect(data.livePopupEvent.eventId).toBe(eventId);
  });

  it("화면이 숨겨질 때만 보내고 다시 보일 때는 보내지 않는다", async () => {
    const { sendBeacon } = await bootWithBeacon();
    const setHidden = (hidden) => {
      Object.defineProperty(document, "hidden", {
        value: hidden,
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    try {
      setHidden(false);
      expect(sendBeacon).not.toHaveBeenCalled();
      setHidden(true);
      expect(sendBeacon).toHaveBeenCalledTimes(1);
    } finally {
      delete document.hidden;
    }
  });
});

describe("수집 중 표시", () => {
  const WATCHING_TEXT = "시청 종료 10분 뒤 피드백이 생성돼요.";
  const countdownText = (mins, secs) =>
    `${mins}분 ${String(secs).padStart(2, "0")}초 뒤 피드백이 생성돼요.`;
  const shown = (root) => ({
    title: root.querySelector("#vl-collecting-count").textContent,
    detail: root.querySelector("#vl-collecting-timer").textContent,
  });

  it("시청 중이면 1초마다 영상 수와 시청 중 안내를 갱신하고, 수집이 끝나면 표시를 내린다", async () => {
    const { root, emitChange } = await bootPopup(
      participant({
        group: "EXP",
        installDate: daysAgo(BASELINE_DAYS + 1),
        currentSession: { videoCount: 2 },
        lastWatchedAt: new Date().toISOString(),
      }),
    );
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-collecting-count")).not.toBeNull(),
    );

    await emitChange({ currentSession: { newValue: { videoCount: 3 } } });
    vi.advanceTimersByTime(1000);
    expect(shown(root)).toEqual({
      title: "영상 3개 수집 중",
      detail: WATCHING_TEXT,
    });

    await emitChange({
      currentSession: { newValue: null },
      lastWatchedAt: { newValue: null },
    });
    vi.advanceTimersByTime(1000);
    expect(root.querySelector("#vl-collecting-count")).toBeNull();
  });

  // 지난 날짜를 그리면 VL.today가 그날 데이터(수집 중 0개)로 바뀐다. 오늘로 돌아와 다시 그릴 때
  // 그 값을 쓰면 1초 갱신 전까지 "분석 중..."이 잠깐 보였다.
  it("전날로 갔다가 오늘로 돌아오면 1초 갱신을 기다리지 않고 바로 최신 수집 상태를 보인다", async () => {
    const { root, emitChange } = await bootPopup(
      participant({
        group: "EXP",
        installDate: daysAgo(BASELINE_DAYS + 1),
        currentSession: { videoCount: 2 },
        lastWatchedAt: new Date().toISOString(),
      }),
    );
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-collecting-count")).not.toBeNull(),
    );
    // 팝업을 연 뒤에 영상이 하나 더 기록됐다
    await emitChange({ currentSession: { newValue: { videoCount: 3 } } });

    root.querySelector("#vl-date-prev").click();
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-collecting-count")).toBeNull(),
    );
    root.querySelector("#vl-date-next").click();
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-collecting-count")).not.toBeNull(),
    );

    expect(shown(root)).toEqual({
      title: "영상 3개 수집 중",
      detail: WATCHING_TEXT,
    });
  });

  // 재생 중인 탭은 10초마다 마지막 시청 시각을 갱신한다. 30초 넘게 갱신이 없으면 멈춘 것으로 본다
  it("마지막 시청 뒤 30초가 지나면 시청 종료로 바꿔 피드백까지 남은 시간을 세고, 10분이 지나면 생성 중으로 바꾼다", async () => {
    const now = Date.now();
    const { root } = await bootPopup(
      participant({
        group: "EXP",
        installDate: daysAgo(BASELINE_DAYS + 1),
        currentSession: { videoCount: 2 },
        lastWatchedAt: new Date(now).toISOString(),
      }),
      { now },
    );
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-collecting-count")).not.toBeNull(),
    );

    vi.advanceTimersByTime(29 * 1000);
    expect(shown(root)).toEqual({
      title: "영상 2개 수집 중",
      detail: WATCHING_TEXT,
    });

    vi.advanceTimersByTime(1000);
    expect(shown(root)).toEqual({
      title: "시청 종료 감지",
      detail: countdownText(9, 30),
    });

    vi.advanceTimersByTime((9 * 60 + 30) * 1000);
    expect(shown(root)).toEqual({
      title: "시청 종료 감지",
      detail: "피드백 생성 중...",
    });
  });

  it("팝업을 열 때 이미 멈춘 뒤면 처음 그린 화면부터 시청 종료와 남은 시간을 보인다", async () => {
    const now = Date.now();
    const { root } = await bootPopup(
      participant({
        group: "EXP",
        installDate: daysAgo(BASELINE_DAYS + 1),
        currentSession: { videoCount: 2 },
        lastWatchedAt: new Date(now - 2 * 60 * 1000).toISOString(),
      }),
      { now },
    );
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-collecting-count")).not.toBeNull(),
    );

    expect(shown(root)).toEqual({
      title: "시청 종료 감지",
      detail: countdownText(8, 0),
    });
  });
});
