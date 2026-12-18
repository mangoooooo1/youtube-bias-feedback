// POST /api/popup-events 요청 본문 검증

const { ERROR_CODES } = require("../middleware/responseHandler");
const { normalizeIsoTimestamp } = require("./iso-timestamp");

// 값이 있으면 음수 아닌 정수여야 하는 필드 (미전송 시 null)
const COUNT_FIELDS = [
  "dwellMs",
  "tabTodayClicks",
  "tabWeekClicks",
  "pastDayReviewViews",
];

// 값이 있으면 0 또는 1이어야 하는 필드 (미전송 시 null)
const BOOLEAN_FIELDS = ["todayFeedbackViewed", "periodFeedbackViewed"];

function validatePopupEvent(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "body" };
  }

  const { anonymousId, openedAt, eventId } = body;

  if (typeof anonymousId !== "string" || !anonymousId.trim()) {
    return { code: ERROR_CODES.MISSING_REQUIRED_FIELD, field: "anonymousId" };
  }
  // 멱등 키. 구버전 확장은 보내지 않는다. 문자열이 아닌 값은 DB 바인딩에서 500이 난다
  if (
    eventId !== undefined &&
    eventId !== null &&
    (typeof eventId !== "string" || !eventId.trim())
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "eventId" };
  }
  for (const field of COUNT_FIELDS) {
    const value = body[field];
    if (
      value !== undefined &&
      value !== null &&
      (!Number.isInteger(value) || value < 0)
    ) {
      return { code: ERROR_CODES.INVALID_FIELD_VALUE, field };
    }
  }
  for (const field of BOOLEAN_FIELDS) {
    const value = body[field];
    if (value !== undefined && value !== null && value !== 0 && value !== 1) {
      return { code: ERROR_CODES.INVALID_FIELD_VALUE, field };
    }
  }
  if (
    openedAt !== undefined &&
    openedAt !== null &&
    normalizeIsoTimestamp(openedAt) === null
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "openedAt" };
  }

  return null;
}

module.exports = { validatePopupEvent, COUNT_FIELDS, BOOLEAN_FIELDS };
