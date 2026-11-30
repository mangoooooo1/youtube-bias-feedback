// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { loadPopup } from "./load-popup.js";
import {
  SERVER,
  bootPopup,
  cleanupPopup,
  daysAgo,
  hasFeedbackTabs,
  hasHome,
  participant,
  stubReload,
} from "./boot-popup.js";

// 실험군은 베이스라인 동안 알림을 받지 않는다. 등록할 때와 베이스라인 동안 알림이 실제로 오는지 시험할 수 있게 한다.
// 누구에게 띄울지는 background가 집단을 보고 정한다
let BASELINE_DAYS;

beforeAll(async () => {
  const g = await loadPopup();
  ({ BASELINE_DAYS } = g.VL);
  vi.unstubAllGlobals();
});

afterEach(cleanupPopup);

const SETUP_TYPE = "send-setup-notification";
const BUTTON = "#vl-setup-notification-btn";
const MESSAGE = "#vl-setup-notification-msg";

function spySetup(chrome, response) {
  const original = chrome.runtime.sendMessage;
  return vi
    .spyOn(chrome.runtime, "sendMessage")
    .mockImplementation(async (message) =>
      message?.type === SETUP_TYPE ? response : original(message),
    );
}
const setupCalls = (spy) =>
  spy.mock.calls.filter(([message]) => message?.type === SETUP_TYPE);

async function submitCode(root, code) {
  root.querySelector("#vl-onboard-input").value = code;
  root.querySelector("#vl-onboard-btn").click();
}

describe("등록 확인 알림 — 참여 코드 등록이 끝나면 background에 맡긴다", () => {
  it("처음 등록하면 확인 알림을 맡긴다", async () => {
    const { root, chrome } = await bootPopup(
      { serverUrl: SERVER },
      {
        responses: {
          "/api/participants/validate": {
            data: { valid: true, group_code: "EXP" },
          },
        },
      },
    );
    const spy = spySetup(chrome, { sent: true });

    await submitCode(root, "ab-cdef");

    await vi.waitFor(() => expect(setupCalls(spy)).toHaveLength(1));
  });

  it("재설치 복구면 다시 열기 전에 확인 알림을 맡긴다", async () => {
    const { root, chrome } = await bootPopup(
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
              installDate: daysAgo(2),
              group_code: "EXP",
            },
          },
        },
      },
    );
    const spy = spySetup(chrome, { sent: true });
    const reload = stubReload();

    await submitCode(root, "AB-CDEF");
    await vi.waitFor(() =>
      expect(root.querySelector("#vl-recover-yes")).not.toBeNull(),
    );
    root.querySelector("#vl-recover-yes").click();
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());

    const setupIndex = spy.mock.calls.findIndex(
      ([message]) => message?.type === SETUP_TYPE,
    );
    expect(setupIndex).toBeGreaterThanOrEqual(0);
    expect(spy.mock.invocationCallOrder[setupIndex]).toBeLessThan(
      reload.mock.invocationCallOrder[0],
    );
  });
});

describe("알림 테스트 버튼 — 베이스라인 중인 실험군 홈에만 있다", () => {
  async function bootHome(group, installDate) {
    const p = await bootPopup(participant({ group, installDate }));
    await vi.waitFor(() =>
      expect(hasHome(p.root) || hasFeedbackTabs(p.root)).toBe(true),
    );
    return p;
  }

  it("베이스라인 중인 실험군은 버튼을 누르면 확인 알림을 맡기고 보냈다고 안내한다", async () => {
    const { root, chrome } = await bootHome("EXP", daysAgo(1));
    const spy = spySetup(chrome, { sent: true });

    root.querySelector(BUTTON).click();

    await vi.waitFor(() =>
      expect(root.querySelector(MESSAGE)?.textContent).toContain(
        "알림을 보냈어요",
      ),
    );
    expect(setupCalls(spy)).toHaveLength(1);
  });

  it("알림을 띄우지 못했으면 연구자에게 알려 달라고 안내한다", async () => {
    const { root, chrome } = await bootHome("EXP", daysAgo(1));
    spySetup(chrome, { sent: false });

    root.querySelector(BUTTON).click();

    await vi.waitFor(() =>
      expect(root.querySelector(MESSAGE)?.textContent).toContain(
        "연구자에게 알려 주세요",
      ),
    );
  });

  it("대조군 홈에는 버튼이 없다", async () => {
    const { root } = await bootHome("CON", daysAgo(1));

    expect(root.querySelector(BUTTON)).toBeNull();
  });

  it("베이스라인이 끝난 실험군은 피드백 화면으로 바뀌어 버튼이 없다", async () => {
    const { root } = await bootHome("EXP", daysAgo(BASELINE_DAYS + 1));

    expect(hasFeedbackTabs(root)).toBe(true);
    expect(root.querySelector(BUTTON)).toBeNull();
  });
});
