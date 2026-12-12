const express = require("express");
const { db } = require("../db");
const { success, fail, ERROR_CODES } = require("../middleware/responseHandler");
const { recordStudyEndReviewEvent } = require("./study-end-review-event");
const {
  findEarliestParticipant,
  recordRecovery,
} = require("./participant-recovery");
const {
  registerParticipant,
  validateParticipantCode,
} = require("./participants-store");
const { normalizeParticipantCode } = require("./participant-code");
const { rateLimiter } = require("../middleware/rateLimiter");
const {
  requireParticipant,
  issueParticipantToken,
} = require("../middleware/requireParticipant");

const router = express.Router();

const STUDY_END_EVENTS = new Set(["modal_shown", "review_viewed"]);

// 참여코드는 "사실상의 인증 수단"이라 별도 강한 인증은 두지 않되, 온라인 대입 시도를 비현실적으로 느리게 만드는 최소 방어선을 둔다.
// 실제 참여자는 재설치당 1회만 호출하므로 15분에 5회면 정상 사용을 막지 않는다.
const recoverRateLimit = rateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
// 확인(GET /validate)과 등록(POST /)이 한도를 함께 쓰고, 틀린 코드(명단에 없거나 등록된 ID의 코드와 다름)로 끝난 요청만 센다
const codeLookupRateLimit = rateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
});

// 참여자 신규 등록. 참여 코드를 검증하고 참여자 토큰을 발급한다.
router.post("/", codeLookupRateLimit, (req, res, next) => {
  let result;
  try {
    result = registerParticipant(db, req.body);
  } catch (err) {
    req.refundRateLimit();
    return next(err);
  }
  if (result.status !== "invalid_participant_code") req.refundRateLimit();

  switch (result.status) {
    case "missing_field":
      return fail(
        res,
        400,
        ERROR_CODES.MISSING_REQUIRED_FIELD,
        `${result.field} 필드가 올바르지 않습니다.`,
        result.field,
      );
    case "invalid_install_date":
      return fail(
        res,
        400,
        ERROR_CODES.INVALID_FIELD_VALUE,
        "installDate 필드가 올바르지 않습니다.",
        "installDate",
      );
    case "missing_participant_code":
      return fail(
        res,
        400,
        ERROR_CODES.MISSING_REQUIRED_FIELD,
        "참여 코드가 필요합니다.",
        "participantCode",
      );
    case "invalid_participant_code":
      return fail(
        res,
        400,
        ERROR_CODES.INVALID_FIELD_VALUE,
        "발급되지 않은 참여 코드입니다.",
        "participantCode",
      );
    default:
      // result.anonymousId(정규화된 값)를 써야 registerParticipant가 DB에 저장한 값과
      // 정확히 같은 입력으로 토큰이 계산된다 — req.body.anonymousId(원본, 트림 전)를 쓰면
      // 공백이 섞인 입력에서 발급 토큰과 검증 시 재계산값이 어긋난다(코드리뷰로 발견된 버그).
      return success(res, {
        participantToken: issueParticipantToken(result.anonymousId),
      });
  }
});

// 참여 코드 유효성 확인. 발급 명단과 대조만 하고 등록은 하지 않는다.
// 응답 data: { valid: boolean, group_code?: string, previouslyRegistered?: boolean }
router.get("/validate", codeLookupRateLimit, (req, res) => {
  const code = normalizeParticipantCode(req.query.code);
  if (!code) {
    req.refundRateLimit();
    return fail(
      res,
      400,
      ERROR_CODES.MISSING_REQUIRED_FIELD,
      "code 파라미터가 필요합니다.",
      "code",
    );
  }
  const result = validateParticipantCode(db, code);
  if (result.valid) req.refundRateLimit();
  return success(res, result);
});

// 재설치한 참여자를 참여 코드로 복구. 기존 등록 이력을 찾아 참여자 토큰을 재발급한다.
// 응답 data: { anonymousId, installDate, group_code }
router.post("/recover", recoverRateLimit, (req, res) => {
  const participantCode = normalizeParticipantCode(req.body.participantCode);

  if (!participantCode) {
    return fail(
      res,
      400,
      ERROR_CODES.INVALID_FIELD_VALUE,
      "복구할 수 없는 코드입니다.",
      "participantCode",
    );
  }

  const row = findEarliestParticipant(db, participantCode);
  if (!row) {
    return fail(
      res,
      404,
      ERROR_CODES.NOT_FOUND,
      "등록 이력을 찾을 수 없습니다.",
      "participantCode",
    );
  }

  recordRecovery(db, row.anonymousId);
  return success(res, {
    ...row,
    participantToken: issueParticipantToken(row.anonymousId),
  });
});

// 연구 종료 리뷰 이벤트 기록. 종료 안내 모달 노출, 누적 리뷰 열람 여부를 저장한다.
router.post("/study-end-review-event", requireParticipant, (req, res, next) => {
  const { anonymousId, event } = req.body;

  if (!STUDY_END_EVENTS.has(event)) {
    return fail(
      res,
      400,
      ERROR_CODES.INVALID_FIELD_VALUE,
      "event 필드가 올바르지 않습니다.",
      "event",
    );
  }

  let result;
  try {
    result = recordStudyEndReviewEvent(db, anonymousId, event);
  } catch (err) {
    return next(err);
  }

  // requireParticipant가 미등록 참여자를 먼저 404로 막아 보통은 도달하지 않는다.
  // 미들웨어 순서가 바뀌거나 확인과 기록 사이에 참여자가 지워지는 경우를 위한 방어 코드라 남겨 둔다.
  if (result === "not_found") {
    return fail(
      res,
      404,
      ERROR_CODES.NOT_FOUND,
      "등록되지 않은 참여자입니다.",
      "anonymousId",
    );
  }
  if (result === "not_eligible") {
    return fail(
      res,
      403,
      ERROR_CODES.NOT_ELIGIBLE,
      "연구 종료 후 리뷰 열람이 아직 허용되지 않은 참여자입니다.",
      "anonymousId",
    );
  }

  return success(res);
});

module.exports = router;
