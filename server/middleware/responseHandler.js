const { traceRef } = require("../tracing");
const { oneLine, formatStack } = require("../log-line");

// API 응답의 success:false 케이스에서 공통으로 쓰는 에러 식별 코드 모음.
const ERROR_CODES = {
  MISSING_REQUIRED_FIELD: "MISSING_REQUIRED_FIELD",
  INVALID_FIELD_VALUE: "INVALID_FIELD_VALUE",
  TOO_MANY_VIDEO_IDS: "TOO_MANY_VIDEO_IDS",
  DUPLICATE_SESSION: "DUPLICATE_SESSION",
  SESSION_ID_CONFLICT: "SESSION_ID_CONFLICT",
  NOT_FOUND: "NOT_FOUND",
  NOT_ELIGIBLE: "NOT_ELIGIBLE",
  INVALID_PARTICIPANT_TOKEN: "INVALID_PARTICIPANT_TOKEN",
  TOO_MANY_REQUESTS: "TOO_MANY_REQUESTS",
  INTERNAL_SERVER_ERROR: "INTERNAL_SERVER_ERROR",
};

/**
 * 성공 응답을 표준 포맷으로 전송한다.
 * @param {import("express").Response} res - Express 응답 객체
 * @param {*} [data=null] - 클라이언트에 반환할 데이터
 * @param {string} [message="ok"] - 성공 메시지
 * @returns {import("express").Response} JSON 본문이 담긴 res 객체
 */
function success(res, data = null, message = "ok") {
  return res.status(200).json({ success: true, message, data });
}

/**
 * 실패 응답을 표준 포맷으로 전송한다.
 * production 환경에서는 detail을 응답에서 제외해 내부 정보 노출을 막는다.
 * @param {import("express").Response} res - Express 응답 객체
 * @param {number} [status=500] - HTTP 상태 코드
 * @param {string} [code=ERROR_CODES.INTERNAL_SERVER_ERROR] - 에러 식별 코드
 * @param {string} [message="서버 오류가 발생했습니다."] - 에러 메시지
 * @param {*} [detail=null] - 에러 상세 정보 (production 이외 환경에서는 응답에 포함 — NODE_ENV가
 *   'development'가 아니어도, test·미설정 등 'production'만 아니면 그대로 노출됨에 유의)
 * @returns {import("express").Response} JSON 본문이 담긴 res 객체
 */
function fail(
  res,
  status = 500,
  code = ERROR_CODES.INTERNAL_SERVER_ERROR,
  message = "서버 오류가 발생했습니다.",
  detail = null,
) {
  const isProduction = process.env.NODE_ENV === "production";
  return res.status(status).json({
    success: false,
    message,
    code,
    detail: isProduction ? null : detail,
  });
}

/**
 * Express 에러 핸들링 미들웨어. err에 담긴 status/code/message/detail을 fail() 응답으로 변환한다.
 * production의 5xx는 code·message도 기본값으로 바꿔 보내고, 원문은 서버 로그에만 남긴다.
 * next는 사용하지 않지만 Express가 인자 개수(4개)로 에러 핸들러 미들웨어를 판별하므로 시그니처에서 제거할 수 없다.
 * @param {Error & { status?: number, code?: string, detail?: * }} err - 발생한 에러 객체
 * @param {import("express").Request} req - Express 요청 객체
 * @param {import("express").Response} res - Express 응답 객체
 * @param {import("express").NextFunction} _next - 사용하지 않음 (Express arity 요건상 필요)
 * @returns {import("express").Response} fail()이 반환한 응답 객체
 */
function errorHandler(err, req, res, _next) {
  const who = req.body?.anonymousId
    ? ` anonymousId=${JSON.stringify(req.body.anonymousId)}`
    : "";
  const status = err.status || 500;
  const detail = `${req.method} ${req.path} : ${oneLine(err.message)}${who}${traceRef()}`;
  if (status >= 500) {
    console.error(`[Error] ${detail}${formatStack(err)}`);
  } else {
    // 4xx(본문 파싱 실패 등)는 예상된 입력 오류라 스택 없이, 에러 감시가 즉시 알리지 않는 접두사로 남긴다.
    // 응답 코드는 접근 로그가 따로 남겨 우리 API로 온 요청이면 [access]로 알린다
    console.warn(`[bad-request] ${detail}`);
  }

  // express.json의 파싱 실패는 code가 없어 INTERNAL_SERVER_ERROR로 나가므로 입력 오류로 바꾼다
  if (err.type === "entity.parse.failed") {
    return fail(
      res,
      400,
      ERROR_CODES.INVALID_FIELD_VALUE,
      "요청 본문이 올바른 JSON이 아닙니다.",
      "body",
    );
  }

  // 5xx는 예상하지 못한 오류(SQLite 등)라 원문에 테이블·칸 이름이 들어갈 수 있다
  if (status >= 500 && process.env.NODE_ENV === "production") {
    return fail(res, status);
  }

  const code = err.code || ERROR_CODES.INTERNAL_SERVER_ERROR;
  const message = err.message || "서버 오류가 발생했습니다.";

  return fail(res, status, code, message, err.detail || null);
}

/**
 * 어느 라우트에도 맞지 않은 요청을 Express 기본 HTML 대신 공통 JSON 형식의 404로 응답한다.
 * @param {import("express").Request} _req - 사용하지 않음
 * @param {import("express").Response} res - Express 응답 객체
 * @returns {import("express").Response} fail()이 반환한 응답 객체
 */
function notFoundHandler(_req, res) {
  return fail(
    res,
    404,
    ERROR_CODES.NOT_FOUND,
    "요청한 경로를 찾을 수 없습니다.",
  );
}

module.exports = { success, fail, errorHandler, notFoundHandler, ERROR_CODES };
