// participants 등록/온보딩 코드 검증 로직

const {
  issuedGroupOf,
  isPreviouslyRegistered,
} = require("./participant-recovery");
const { normalizeAnonymousId } = require("./anonymous-id");
const { normalizeParticipantCode } = require("./participant-code");
const { normalizeIsoTimestamp } = require("./iso-timestamp");

// 새 등록의 설치일은 서버 수신 시각 기준 이 범위만 받는다. 미래 쪽은 PC 시계가 조금 빠른 경우를 위한 여유다
const INSTALL_DATE_MAX_FUTURE_MS = 60 * 60 * 1000;
const INSTALL_DATE_MAX_PAST_MS = 24 * 60 * 60 * 1000;

function isInstallDateInRange(installDate, nowMs = Date.now()) {
  const ms = Date.parse(installDate);
  return (
    ms - nowMs <= INSTALL_DATE_MAX_FUTURE_MS &&
    nowMs - ms <= INSTALL_DATE_MAX_PAST_MS
  );
}

/**
 * 참여자 등록.
 *
 * @returns {{status: "missing_field", field: string}
 *         | {status: "invalid_install_date"}
 *         | {status: "missing_participant_code"}
 *         | {status: "invalid_participant_code"}
 *         | {status: "registered", anonymousId: string}}
 *   "registered"는 신규 등록·이미 등록된 참여자(멱등 재동기화)·INSERT 시점 경쟁 조건(UNIQUE
 *   충돌) 세 경우 모두를 포함한다. 뒤의 두 경우는 등록 때와 같은 참여 코드여야 한다.
 *   anonymousId는 normalizeAnonymousId를 거친 값 — 호출부(participants.js)가 토큰을
 *   발급할 때 이 값을 그대로 써야 DB에 저장된 값과 어긋나지 않는다.
 */
function registerParticipant(db, body) {
  // GET /validate·POST /recover와 동일하게 정규화
  const participantCode =
    normalizeParticipantCode(body.participantCode) || undefined;

  for (const field of ["anonymousId", "group_code", "installDate"]) {
    const value = body[field];
    if (typeof value !== "string" || !value.trim()) {
      return { status: "missing_field", field };
    }
  }

  // requireParticipant(checkParticipant)가 조회·토큰 계산에 쓰는 것과 동일한 정규화를
  // 저장 시점에도 적용해야, 등록 직후 issueParticipantToken(participants.js)이 발급한
  // 토큰이 나중에 checkParticipant로 검증될 때 어긋나지 않는다.
  const anonymousId = normalizeAnonymousId(body.anonymousId);

  const installDate = normalizeIsoTimestamp(body.installDate);
  if (!installDate) {
    return { status: "invalid_install_date" };
  }

  // 이미 등록된 참여자면 재동기화로 간주한다(멱등성 보장)
  const alreadyRegistered = db
    .prepare("SELECT 1 AS x FROM participants WHERE anonymousId = ?")
    .get(anonymousId);
  if (alreadyRegistered) {
    return resyncParticipant(db, anonymousId, participantCode);
  }

  // 발급 코드 검증: 신규 등록은 참여 코드가 필수이며, 명단(issued_codes)에 있는 코드만 허용하고
  // 그룹은 명단을 권위로 사용한다. 연구자 확인용 코드도 명단에 TEST 그룹으로 넣는다
  if (!participantCode) {
    return { status: "missing_participant_code" };
  }
  const group_code = issuedGroupOf(db, participantCode);
  if (!group_code) {
    return { status: "invalid_participant_code" };
  }

  // 확장을 고쳐 설치일을 옮겨 베이스라인을 건너뛰거나 종료를 앞당기지 못하게 한다.
  // 재동기화는 처음 행을 그대로 두므로 보지 않는다(오래 지난 원래 설치일로 다시 보내는 정상 경우를 막지 않게)
  if (!isInstallDateInRange(installDate)) {
    return { status: "invalid_install_date" };
  }

  try {
    db.prepare(
      `
      INSERT INTO participants (anonymousId, participantCode, group_code, installDate)
      VALUES (@anonymousId, @participantCode, @group_code, @installDate)
    `,
    ).run({
      anonymousId,
      participantCode: participantCode ?? null,
      group_code,
      installDate,
    });
  } catch (err) {
    if (err.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return resyncParticipant(db, anonymousId, participantCode);
    }
    throw err;
  }

  return { status: "registered", anonymousId };
}

// ID만 알면 토큰을 다시 받지 못하게, 재동기화는 등록 때와 같은 참여 코드일 때만 성공한다.
// 코드 없이 등록된 옛 행은 확인할 방법이 없어 거부한다.
// 다르면 발급되지 않은 코드와 같은 응답을 줘, 그 ID가 등록돼 있는지 드러내지 않는다
function resyncParticipant(db, anonymousId, participantCode) {
  if (!participantCode) {
    return { status: "missing_participant_code" };
  }
  const row = db
    .prepare("SELECT participantCode FROM participants WHERE anonymousId = ?")
    .get(anonymousId);
  if (normalizeParticipantCode(row?.participantCode) !== participantCode) {
    return { status: "invalid_participant_code" };
  }
  return { status: "registered", anonymousId };
}

/**
 * 온보딩 코드 검증 — 발급 명단(issued_codes)과 대조(등록 없이 확인만).
 *
 * @returns {{valid: true, group_code: string, previouslyRegistered: boolean}
 *         | {valid: false}}
 */
function validateParticipantCode(db, code) {
  const group_code = issuedGroupOf(db, code);
  if (!group_code) return { valid: false };
  return {
    valid: true,
    group_code,
    previouslyRegistered: isPreviouslyRegistered(db, code),
  };
}

module.exports = { registerParticipant, validateParticipantCode };
