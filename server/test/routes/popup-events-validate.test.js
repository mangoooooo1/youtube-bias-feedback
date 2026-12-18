import { describe, it, expect } from "vitest";
import { validatePopupEvent } from "../../routes/popup-events-validate.js";
import { ERROR_CODES } from "../../middleware/responseHandler.js";

function basePayload(overrides = {}) {
  return {
    eventId: "evt-1",
    anonymousId: "exp-user",
    dwellMs: 4200,
    tabTodayClicks: 2,
    tabWeekClicks: 1,
    todayFeedbackViewed: 1,
    periodFeedbackViewed: 1,
    pastDayReviewViews: 2,
    openedAt: "2026-08-13T10:00:00+09:00",
    ...overrides,
  };
}

describe("validatePopupEvent — 잘못된 형태의 body", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["배열", []],
    ["문자열", "not-an-object"],
    ["숫자", 42],
  ])(
    "body가 %s이면 예외 없이 INVALID_FIELD_VALUE(field: body)를 반환한다",
    (_label, body) => {
      expect(() => validatePopupEvent(body)).not.toThrow();
      expect(validatePopupEvent(body)).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field: "body",
      });
    },
  );
});

describe("validatePopupEvent — anonymousId", () => {
  it("anonymousId만 있는 최소 payload는 통과한다", () => {
    expect(validatePopupEvent({ anonymousId: "exp-user" })).toBeNull();
  });

  it.each([
    ["없음", undefined],
    ["null", null],
    ["빈 문자열", ""],
    ["공백만", "   "],
    ["숫자", 123],
  ])(
    "anonymousId가 %s이면 MISSING_REQUIRED_FIELD를 반환한다",
    (_label, value) => {
      expect(validatePopupEvent(basePayload({ anonymousId: value }))).toEqual({
        code: ERROR_CODES.MISSING_REQUIRED_FIELD,
        field: "anonymousId",
      });
    },
  );
});

describe("validatePopupEvent — eventId (옵션 필드, 멱등 키·하위호환)", () => {
  it.each([undefined, null])("%s이면 통과한다(구버전 확장)", (value) => {
    expect(validatePopupEvent(basePayload({ eventId: value }))).toBeNull();
  });

  it.each(["", "  "])("빈 문자열(%j)이면 거부한다", (value) => {
    expect(validatePopupEvent(basePayload({ eventId: value }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "eventId",
    });
  });

  it.each([true, 1, { x: 1 }])(
    "문자열이 아니면(%j) 거부한다 — better-sqlite3에 그대로 바인딩하면 500이 나거나 숫자가 글자로 저장된다",
    (value) => {
      expect(validatePopupEvent(basePayload({ eventId: value }))).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field: "eventId",
      });
    },
  );

  it("유효한 문자열이면 통과한다", () => {
    expect(
      validatePopupEvent(
        basePayload({ eventId: "9b2f1c3e-4d5a-4b6c-8d7e-0f1a2b3c4d5e" }),
      ),
    ).toBeNull();
  });
});

describe("validatePopupEvent — 카운트 필드 (dwellMs/tabTodayClicks/tabWeekClicks/pastDayReviewViews)", () => {
  it.each(["dwellMs", "tabTodayClicks", "tabWeekClicks", "pastDayReviewViews"])(
    "%s는 미전송(undefined)이면 통과한다(하위호환)",
    (field) => {
      const payload = basePayload({ [field]: undefined });
      expect(validatePopupEvent(payload)).toBeNull();
    },
  );

  it.each(["dwellMs", "tabTodayClicks", "tabWeekClicks", "pastDayReviewViews"])(
    "%s는 null이면 통과한다(하위호환)",
    (field) => {
      expect(validatePopupEvent(basePayload({ [field]: null }))).toBeNull();
    },
  );

  it.each(["dwellMs", "tabTodayClicks", "tabWeekClicks", "pastDayReviewViews"])(
    "%s는 0이면 허용한다(경계값)",
    (field) => {
      expect(validatePopupEvent(basePayload({ [field]: 0 }))).toBeNull();
    },
  );

  it.each(["dwellMs", "tabTodayClicks", "tabWeekClicks", "pastDayReviewViews"])(
    "%s가 음수면 거부한다",
    (field) => {
      expect(validatePopupEvent(basePayload({ [field]: -1 }))).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field,
      });
    },
  );

  it.each(["dwellMs", "tabTodayClicks", "tabWeekClicks", "pastDayReviewViews"])(
    "%s가 정수가 아니면(실수) 거부한다",
    (field) => {
      expect(validatePopupEvent(basePayload({ [field]: 1.5 }))).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field,
      });
    },
  );

  it.each(["dwellMs", "tabTodayClicks", "tabWeekClicks", "pastDayReviewViews"])(
    "%s가 숫자 문자열이면 거부한다(타입 강제 변환 없음)",
    (field) => {
      expect(validatePopupEvent(basePayload({ [field]: "10" }))).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field,
      });
    },
  );
});

describe("validatePopupEvent — todayFeedbackViewed/periodFeedbackViewed", () => {
  it.each(["todayFeedbackViewed", "periodFeedbackViewed"])(
    "%s는 undefined/null이면 통과한다(하위호환)",
    (field) => {
      expect(
        validatePopupEvent(basePayload({ [field]: undefined })),
      ).toBeNull();
      expect(validatePopupEvent(basePayload({ [field]: null }))).toBeNull();
    },
  );

  it.each(["todayFeedbackViewed", "periodFeedbackViewed"])(
    "%s는 0/1을 허용한다",
    (field) => {
      expect(validatePopupEvent(basePayload({ [field]: 0 }))).toBeNull();
      expect(validatePopupEvent(basePayload({ [field]: 1 }))).toBeNull();
    },
  );

  it.each(["todayFeedbackViewed", "periodFeedbackViewed"])(
    "%s는 0/1 외 값을 거부한다",
    (field) => {
      for (const value of [2, -1, true, "1"]) {
        expect(validatePopupEvent(basePayload({ [field]: value }))).toEqual({
          code: ERROR_CODES.INVALID_FIELD_VALUE,
          field,
        });
      }
    },
  );
});

describe("validatePopupEvent — openedAt", () => {
  it.each([undefined, null])("%s이면 통과한다(하위호환)", (value) => {
    expect(validatePopupEvent(basePayload({ openedAt: value }))).toBeNull();
  });

  it("시간대가 명시된 ISO 문자열이면 통과한다", () => {
    expect(
      validatePopupEvent(
        basePayload({ openedAt: "2026-08-13T10:00:00+09:00" }),
      ),
    ).toBeNull();
  });

  it("파싱 불가능한 문자열이면 거부한다", () => {
    expect(validatePopupEvent(basePayload({ openedAt: "not-a-date" }))).toEqual(
      {
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field: "openedAt",
      },
    );
  });

  it.each([
    ["시간대 없음", "2026-09-01T00:00:00"],
    ["날짜만", "2026-09-01"],
    ["없는 날짜", "2026-02-30T00:00:00Z"],
    ["toString이 null인 객체", { toString: null }],
  ])("%s이면 예외 없이 거부한다", (_label, openedAt) => {
    expect(validatePopupEvent(basePayload({ openedAt }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "openedAt",
    });
  });
});
