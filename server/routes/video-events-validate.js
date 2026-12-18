// POST /api/video-events 요청 본문 검증

const { ERROR_CODES } = require("../middleware/responseHandler");
const { normalizeIsoTimestamp } = require("./iso-timestamp");

// 400을 받은 기록은 확장이 다시 보내지 않으므로, 정상 확장 값은 닿지 않게 넉넉하게 둔다
const MAX_LENGTHS = {
  videoId: 64,
  title: 1000,
  entryHost: 255,
  entryPath: 2048,
};

/**
 * POST /api/video-events 요청 본문을 검증한다.
 * @param {unknown} body - 요청 본문
 * @returns {{code: string, field: string}|null} 검증 실패 시 에러 코드·필드, 통과하면 null
 */
function validateVideoEvent(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "body" };
  }

  for (const field of ["anonymousId", "videoId", "watchedAt"]) {
    const value = body[field];
    if (typeof value !== "string" || !value.trim()) {
      return { code: ERROR_CODES.MISSING_REQUIRED_FIELD, field };
    }
  }

  if (normalizeIsoTimestamp(body.watchedAt) === null) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "watchedAt" };
  }

  // sessions.sessionId와 마찬가지로 이 영상이 속한 세션을 가리키는 값 — 구버전 확장
  // 하위호환으로 미전송(null)은 허용하되, 보냈다면 빈 문자열은 거부한다.
  const { sessionId } = body;
  if (
    sessionId !== undefined &&
    sessionId !== null &&
    (typeof sessionId !== "string" || sessionId.trim() === "")
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "sessionId" };
  }

  // 재시도 큐(background.js)가 같은 영상을 다시 보낼 때 서버가 OR IGNORE로 걸러낼 수
  // 있게 하는 멱등 키 — sessionId와 마찬가지로 구버전 확장 하위호환으로 미전송(null)은
  // 허용한다. 문자열이 아닌 값(boolean·object 등)을 그대로 better-sqlite3에 바인딩하면
  // TypeError가 나 500으로 새므로 여기서 미리 걸러낸다.
  const { eventId } = body;
  if (
    eventId !== undefined &&
    eventId !== null &&
    (typeof eventId !== "string" || eventId.trim() === "")
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "eventId" };
  }

  // 유입 경로 판별용 원시 신호
  // 확장 쪽에서 이전 URL을 못 구했을 수도 있어 sessionId/eventId와 마찬가지로 미전송(null)을 허용한다.
  const { entryHost } = body;
  if (
    entryHost !== undefined &&
    entryHost !== null &&
    (typeof entryHost !== "string" || entryHost.trim() === "")
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "entryHost" };
  }

  const { entryPath } = body;
  if (
    entryPath !== undefined &&
    entryPath !== null &&
    (typeof entryPath !== "string" || entryPath.trim() === "")
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "entryPath" };
  }

  // 자동재생/사용자 조작 구분 신호 — content.js가 판단 못 하면 null(알 수 없음)로 보낸다.
  // 자유 문자열이 아니라 정해진 값만 허용해, 서버의 분류 로직이 처리 못 할 값이 들어오는 걸 막는다.
  const { navigationTrigger } = body;
  if (
    navigationTrigger !== undefined &&
    navigationTrigger !== null &&
    !["ended", "interaction"].includes(navigationTrigger)
  ) {
    return {
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "navigationTrigger",
    };
  }

  // /shorts/ URL로 시청했는지 여부
  // 구버전 확장 하위호환으로 미전송(null)을 허용한다.
  const { isShortsUrl } = body;
  if (
    isShortsUrl !== undefined &&
    isShortsUrl !== null &&
    isShortsUrl !== 0 &&
    isShortsUrl !== 1
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "isShortsUrl" };
  }

  // 다시 재생해 새로 만든 기록이 이어진 앞 기록의 eventId. 이동으로 생긴 기록과 구버전 확장은 보내지 않는다.
  const { resumedFromEventId } = body;
  if (
    resumedFromEventId !== undefined &&
    resumedFromEventId !== null &&
    (typeof resumedFromEventId !== "string" || resumedFromEventId.trim() === "")
  ) {
    return {
      code: ERROR_CODES.INVALID_FIELD_VALUE,
      field: "resumedFromEventId",
    };
  }

  // 확장은 제목을 못 읽으면 null로 보낸다
  const { title } = body;
  if (title !== undefined && title !== null && typeof title !== "string") {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "title" };
  }

  for (const [field, max] of Object.entries(MAX_LENGTHS)) {
    if (typeof body[field] === "string" && body[field].length > max) {
      return { code: ERROR_CODES.INVALID_FIELD_VALUE, field };
    }
  }

  return null;
}

/**
 * PATCH /api/video-events/:eventId 요청 본문을 검증한다.
 * anonymousId/participantToken은 requireParticipant가 이미 검증하므로 여기서는 다루지 않는다.
 * 세 필드 모두 선택이지만(계측 실패 시 일부만 보낼 수 있음), 값이 있다면 형식은 지킨다.
 * playedSeconds는 거부하지 않는다(readPlayedSeconds 참고).
 * @param {unknown} body - 요청 본문
 * @returns {{code: string, field: string}|null} 검증 실패 시 에러 코드·필드, 통과하면 null
 */
function validateWatchStats(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "body" };
  }

  const { watchedSeconds, playbackRate, wasBackgrounded } = body;

  // JSON은 Infinity 리터럴은 거부하지만 1e309처럼 유효한 숫자 토큰이 파싱 중 Infinity로
  // 오버플로되는 건 막지 못한다 — Number.isFinite로 그 값을 걸러낸다(NaN도 함께 차단).
  if (
    watchedSeconds !== undefined &&
    watchedSeconds !== null &&
    (typeof watchedSeconds !== "number" ||
      !Number.isFinite(watchedSeconds) ||
      watchedSeconds < 0)
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "watchedSeconds" };
  }

  // YouTube가 실제 허용하는 배속(0.25~2)보다 넉넉하게 잡아, 실험적 배속 확장 등으로
  // 값이 조금 벗어나도 원시 데이터 저장 자체를 막지 않는다. 이상치 판별은 분석 단계의 몫이다.
  if (
    playbackRate !== undefined &&
    playbackRate !== null &&
    (typeof playbackRate !== "number" || playbackRate <= 0 || playbackRate > 16)
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "playbackRate" };
  }

  if (
    wasBackgrounded !== undefined &&
    wasBackgrounded !== null &&
    wasBackgrounded !== 0 &&
    wasBackgrounded !== 1
  ) {
    return { code: ERROR_CODES.INVALID_FIELD_VALUE, field: "wasBackgrounded" };
  }

  return null;
}

/**
 * 저장할 playedSeconds를 돌려준다. 보조 값이라 잘못된 값으로 요청을 거부하면 확장이 그 기록의
 * 시청 통계 전체를 다시 보내지 않아 watchedSeconds까지 잃는다. 그래서 유한한 0 이상이 아니면 null로 저장한다.
 * @param {unknown} value
 * @returns {number|null}
 */
function readPlayedSeconds(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

module.exports = {
  validateVideoEvent,
  validateWatchStats,
  readPlayedSeconds,
  MAX_LENGTHS,
};
