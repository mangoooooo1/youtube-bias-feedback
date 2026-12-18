import { describe, it, expect } from "vitest";
import {
  validateVideoEvent,
  validateWatchStats,
  readPlayedSeconds,
  MAX_LENGTHS,
} from "../../routes/video-events-validate.js";
import { ERROR_CODES } from "../../middleware/responseHandler.js";

function basePayload(overrides = {}) {
  return {
    anonymousId: "exp-user",
    videoId: "dQw4w9WgXcQ",
    watchedAt: "2026-08-13T10:00:00+09:00",
    title: "영상 제목",
    sessionId: "s1",
    ...overrides,
  };
}

describe("validateVideoEvent — 잘못된 형태의 body", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["배열", []],
    ["문자열", "not-an-object"],
    ["숫자", 42],
  ])(
    "body가 %s이면 예외 없이 INVALID_FIELD_VALUE(field: body)를 반환한다",
    (_label, body) => {
      expect(() => validateVideoEvent(body)).not.toThrow();
      expect(validateVideoEvent(body)).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field: "body",
      });
    },
  );
});

describe("validateVideoEvent — 필수 필드 (anonymousId/videoId/watchedAt)", () => {
  it("모든 필수 필드가 채워진 정상 payload는 통과한다", () => {
    expect(validateVideoEvent(basePayload())).toBeNull();
  });

  it.each(["anonymousId", "videoId", "watchedAt"])(
    "%s가 없으면 MISSING_REQUIRED_FIELD를 반환한다",
    (field) => {
      const payload = basePayload();
      delete payload[field];
      expect(validateVideoEvent(payload)).toEqual({
        code: ERROR_CODES.MISSING_REQUIRED_FIELD,
        field,
      });
    },
  );

  it.each(["anonymousId", "videoId", "watchedAt"])(
    "%s가 빈 문자열이면 MISSING_REQUIRED_FIELD를 반환한다",
    (field) => {
      expect(validateVideoEvent(basePayload({ [field]: "" }))).toEqual({
        code: ERROR_CODES.MISSING_REQUIRED_FIELD,
        field,
      });
    },
  );

  it.each(["anonymousId", "videoId", "watchedAt"])(
    "%s가 공백만 있으면 MISSING_REQUIRED_FIELD를 반환한다",
    (field) => {
      expect(validateVideoEvent(basePayload({ [field]: "   " }))).toEqual({
        code: ERROR_CODES.MISSING_REQUIRED_FIELD,
        field,
      });
    },
  );

  it.each(["anonymousId", "videoId", "watchedAt"])(
    "%s가 문자열이 아니면(숫자) MISSING_REQUIRED_FIELD를 반환한다",
    (field) => {
      expect(validateVideoEvent(basePayload({ [field]: 123 }))).toEqual({
        code: ERROR_CODES.MISSING_REQUIRED_FIELD,
        field,
      });
    },
  );
});

describe("validateVideoEvent — watchedAt 형식", () => {
  it("파싱 불가능한 문자열이면 INVALID_FIELD_VALUE(watchedAt)를 반환한다", () => {
    expect(
      validateVideoEvent(basePayload({ watchedAt: "not-a-date" })),
    ).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "watchedAt",
    });
  });

  it.each([
    ["시간대 없음", "2026-09-01T00:00:00"],
    ["날짜만", "2026-09-01"],
    ["없는 날짜", "2026-02-30T00:00:00Z"],
  ])(
    "%s(%s)이면 INVALID_FIELD_VALUE(watchedAt)를 반환한다",
    (_label, watchedAt) => {
      expect(validateVideoEvent(basePayload({ watchedAt }))).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field: "watchedAt",
      });
    },
  );
});

describe("validateVideoEvent — sessionId (옵션 필드, 하위호환)", () => {
  it.each([undefined, null])(
    "%s이면 통과한다(구버전 확장 하위호환)",
    (value) => {
      expect(validateVideoEvent(basePayload({ sessionId: value }))).toBeNull();
    },
  );

  it("빈 문자열이면 거부한다", () => {
    expect(validateVideoEvent(basePayload({ sessionId: "" }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "sessionId",
    });
  });

  it("공백만 있으면 거부한다", () => {
    expect(validateVideoEvent(basePayload({ sessionId: "   " }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "sessionId",
    });
  });

  it("문자열이 아니면(숫자) 거부한다", () => {
    expect(validateVideoEvent(basePayload({ sessionId: 123 }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "sessionId",
    });
  });

  it("유효한 문자열이면 통과한다", () => {
    expect(validateVideoEvent(basePayload({ sessionId: "s-abc" }))).toBeNull();
  });
});

describe("validateVideoEvent — eventId (옵션 필드, 멱등 키·하위호환)", () => {
  it.each([undefined, null])(
    "%s이면 통과한다(구버전 확장 하위호환)",
    (value) => {
      expect(validateVideoEvent(basePayload({ eventId: value }))).toBeNull();
    },
  );

  it("빈 문자열이면 거부한다", () => {
    expect(validateVideoEvent(basePayload({ eventId: "" }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "eventId",
    });
  });

  it("문자열이 아니면(boolean) 거부한다 — better-sqlite3에 그대로 바인딩하면 TypeError로 500이 난다", () => {
    expect(validateVideoEvent(basePayload({ eventId: true }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "eventId",
    });
  });

  it("문자열이 아니면(object) 거부한다", () => {
    expect(validateVideoEvent(basePayload({ eventId: { x: 1 } }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "eventId",
    });
  });

  it("유효한 문자열이면 통과한다", () => {
    expect(validateVideoEvent(basePayload({ eventId: "evt-abc" }))).toBeNull();
  });
});

describe("validateVideoEvent — entryHost (옵션 필드, 유입 경로 판별용)", () => {
  it.each([undefined, null])("%s이면 통과한다(referrer 없음 등)", (value) => {
    expect(validateVideoEvent(basePayload({ entryHost: value }))).toBeNull();
  });

  it("빈 문자열이면 거부한다", () => {
    expect(validateVideoEvent(basePayload({ entryHost: "" }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "entryHost",
    });
  });

  it("문자열이 아니면(숫자) 거부한다", () => {
    expect(validateVideoEvent(basePayload({ entryHost: 123 }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "entryHost",
    });
  });

  it("유효한 문자열이면 통과한다", () => {
    expect(
      validateVideoEvent(basePayload({ entryHost: "www.youtube.com" })),
    ).toBeNull();
  });
});

describe("validateVideoEvent — entryPath (옵션 필드, 유입 경로 판별용)", () => {
  it.each([undefined, null])("%s이면 통과한다(referrer 없음 등)", (value) => {
    expect(validateVideoEvent(basePayload({ entryPath: value }))).toBeNull();
  });

  it("빈 문자열이면 거부한다", () => {
    expect(validateVideoEvent(basePayload({ entryPath: "" }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "entryPath",
    });
  });

  it("문자열이 아니면(숫자) 거부한다", () => {
    expect(validateVideoEvent(basePayload({ entryPath: 123 }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "entryPath",
    });
  });

  it("유효한 문자열이면 통과한다", () => {
    expect(validateVideoEvent(basePayload({ entryPath: "/watch" }))).toBeNull();
  });
});

describe("validateVideoEvent — entryHasList·watchHasList (옵션 필드, 재생목록 여부)", () => {
  // 400이면 확장이 그 영상 기록 전체를 버린다. 0·1이 아닌 값은 저장할 때 비워 둔다
  it.each([undefined, null, 0, 1, 2, true, "1"])(
    "%s여도 거부하지 않는다",
    (value) => {
      expect(
        validateVideoEvent(
          basePayload({ entryHasList: value, watchHasList: value }),
        ),
      ).toBeNull();
    },
  );
});

describe("validateVideoEvent — navigationTrigger (옵션 필드, 정해진 값만 허용)", () => {
  it.each([undefined, null])("%s이면 통과한다(알 수 없음)", (value) => {
    expect(
      validateVideoEvent(basePayload({ navigationTrigger: value })),
    ).toBeNull();
  });

  it.each(["ended", "interaction"])("%s이면 통과한다", (value) => {
    expect(
      validateVideoEvent(basePayload({ navigationTrigger: value })),
    ).toBeNull();
  });

  it("정해지지 않은 문자열이면 거부한다", () => {
    expect(
      validateVideoEvent(basePayload({ navigationTrigger: "autoplay" })),
    ).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "navigationTrigger",
    });
  });

  it("문자열이 아니면(숫자) 거부한다", () => {
    expect(validateVideoEvent(basePayload({ navigationTrigger: 1 }))).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "navigationTrigger",
    });
  });
});

describe("validateVideoEvent — resumedFromEventId (옵션 필드, 다시 재생해 이어진 앞 기록)", () => {
  it.each([undefined, null])(
    "%s이면 통과한다(이동으로 생긴 기록·구버전 확장)",
    (value) => {
      expect(
        validateVideoEvent(basePayload({ resumedFromEventId: value })),
      ).toBeNull();
    },
  );

  it.each(["", "  "])("빈 문자열(%j)이면 거부한다", (value) => {
    expect(
      validateVideoEvent(basePayload({ resumedFromEventId: value })),
    ).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "resumedFromEventId",
    });
  });

  it.each([true, 1, { x: 1 }])("문자열이 아니면(%j) 거부한다", (value) => {
    expect(
      validateVideoEvent(basePayload({ resumedFromEventId: value })),
    ).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "resumedFromEventId",
    });
  });

  it("유효한 문자열이면 통과한다", () => {
    expect(
      validateVideoEvent(basePayload({ resumedFromEventId: "evt-prev" })),
    ).toBeNull();
  });
});

describe("validateVideoEvent — title (옵션, 문자열만 허용)", () => {
  it("title이 없어도 통과한다", () => {
    const payload = basePayload();
    delete payload.title;
    expect(validateVideoEvent(payload)).toBeNull();
  });

  it("null이면 통과한다(확장이 제목을 못 읽은 경우)", () => {
    expect(validateVideoEvent(basePayload({ title: null }))).toBeNull();
  });

  it.each([true, 123, { x: 1 }])(
    "문자열이 아니면(%j) 거부한다 — better-sqlite3에 그대로 바인딩하면 500이 나거나 숫자가 글자로 저장된다",
    (value) => {
      expect(validateVideoEvent(basePayload({ title: value }))).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field: "title",
      });
    },
  );
});

describe("validateVideoEvent — 길이 상한 (videoId/title/entryHost/entryPath)", () => {
  it("상한은 정상 확장 값이 닿지 않게 넉넉하게 둔다", () => {
    expect(MAX_LENGTHS).toEqual({
      videoId: 64,
      title: 1000,
      entryHost: 255,
      entryPath: 2048,
    });
  });

  it.each(Object.entries(MAX_LENGTHS))(
    "%s가 상한(%i자)과 같으면 통과한다(경계값)",
    (field, max) => {
      expect(
        validateVideoEvent(basePayload({ [field]: "a".repeat(max) })),
      ).toBeNull();
    },
  );

  it.each(Object.entries(MAX_LENGTHS))(
    "%s가 상한(%i자)보다 1자 길면 거부한다",
    (field, max) => {
      expect(
        validateVideoEvent(basePayload({ [field]: "a".repeat(max + 1) })),
      ).toEqual({ code: ERROR_CODES.INVALID_FIELD_VALUE, field });
    },
  );
});

// PATCH /api/video-events/:eventId 본문 검증 (시청시간 원시 데이터)
describe("validateWatchStats — 잘못된 형태의 body", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["배열", []],
    ["문자열", "not-an-object"],
  ])(
    "body가 %s이면 INVALID_FIELD_VALUE(field: body)를 반환한다",
    (_label, body) => {
      expect(validateWatchStats(body)).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field: "body",
      });
    },
  );
});

describe("validateWatchStats — 세 필드 모두 선택 항목", () => {
  it("빈 객체는 통과한다(계측 실패 등으로 값을 못 구한 경우)", () => {
    expect(validateWatchStats({})).toBeNull();
  });

  it("watchedSeconds/playbackRate/wasBackgrounded가 모두 정상 값이면 통과한다", () => {
    expect(
      validateWatchStats({
        watchedSeconds: 42.5,
        playbackRate: 1.5,
        wasBackgrounded: 1,
      }),
    ).toBeNull();
  });
});

describe("validateWatchStats — watchedSeconds", () => {
  it.each([undefined, null])("%s이면 통과한다", (value) => {
    expect(validateWatchStats({ watchedSeconds: value })).toBeNull();
  });

  it("음수면 거부한다", () => {
    expect(validateWatchStats({ watchedSeconds: -1 })).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "watchedSeconds",
    });
  });

  it("숫자가 아니면(문자열) 거부한다", () => {
    expect(validateWatchStats({ watchedSeconds: "30" })).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "watchedSeconds",
    });
  });

  it("0은 통과한다(경계값)", () => {
    expect(validateWatchStats({ watchedSeconds: 0 })).toBeNull();
  });

  // 코드리뷰 회귀: express.json()은 Infinity 리터럴은 거부하지만, 1e309처럼 유효한
  // JSON 숫자 토큰은 JSON.parse가 파싱 중 그대로 Infinity로 오버플로시킨다(값 자체는
  // 여기서 쓰는 Infinity와 동일). typeof/음수 검사만으로는 이 값을 걸러내지 못한다.
  it.each([Infinity, -Infinity, NaN])(
    "유한하지 않은 값(%s)이면 거부한다",
    (value) => {
      expect(validateWatchStats({ watchedSeconds: value })).toEqual({
        code: ERROR_CODES.INVALID_FIELD_VALUE,
        field: "watchedSeconds",
      });
    },
  );
});

describe("validateWatchStats — playbackRate", () => {
  it.each([undefined, null])("%s이면 통과한다", (value) => {
    expect(validateWatchStats({ playbackRate: value })).toBeNull();
  });

  it("0 이하면 거부한다", () => {
    expect(validateWatchStats({ playbackRate: 0 })).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "playbackRate",
    });
  });

  it("비현실적으로 크면(16 초과) 거부한다", () => {
    expect(validateWatchStats({ playbackRate: 17 })).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "playbackRate",
    });
  });
});

describe("validateWatchStats — wasBackgrounded", () => {
  it.each([undefined, null])("%s이면 통과한다", (value) => {
    expect(validateWatchStats({ wasBackgrounded: value })).toBeNull();
  });

  it.each([0, 1])("%s이면 통과한다", (value) => {
    expect(validateWatchStats({ wasBackgrounded: value })).toBeNull();
  });

  it("0/1이 아니면 거부한다", () => {
    expect(validateWatchStats({ wasBackgrounded: 2 })).toEqual({
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "wasBackgrounded",
    });
  });
});

// 보조 값이 잘못돼 요청이 거부되면 확장은 그 기록의 시청 통계를 다시 보내지 않는다
describe("playedSeconds — 거부하지 않고 저장할 값만 고른다", () => {
  it.each([-1, "30", Infinity, NaN, true, {}])(
    "잘못된 값(%s)이 있어도 요청은 통과한다",
    (value) => {
      expect(
        validateWatchStats({ watchedSeconds: 30, playedSeconds: value }),
      ).toBeNull();
    },
  );

  it.each([
    [0, 0],
    [12.5, 12.5],
  ])("유한한 0 이상(%s)이면 그 값을 저장한다", (value, expected) => {
    expect(readPlayedSeconds(value)).toBe(expected);
  });

  it.each([undefined, null, -1, "30", Infinity, NaN, true, {}])(
    "없거나 잘못된 값(%s)이면 null로 저장한다",
    (value) => {
      expect(readPlayedSeconds(value)).toBeNull();
    },
  );
});
