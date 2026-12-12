// 참여코드 기반 재설치 복구 조회 로직

// 연구자 확인용 그룹. 코드는 발급 명단에 이 그룹으로 넣는다
const TEST_GROUPS = new Set(["TEST-EXP", "TEST-CON"]);

/** 발급 명단(issued_codes)에서 코드의 그룹. 없으면 null */
function issuedGroupOf(db, code) {
  return (
    db.prepare("SELECT group_code FROM issued_codes WHERE code = ?").get(code)
      ?.group_code ?? null
  );
}

/** code로 이미 등록된 참여자가 있는지. TEST 그룹 코드는 여러 번 새로 설치하므로 항상 false */
function isPreviouslyRegistered(db, code) {
  if (TEST_GROUPS.has(issuedGroupOf(db, code))) return false;
  return !!db
    .prepare("SELECT 1 FROM participants WHERE participantCode = ?")
    .get(code);
}

/** 발급 명단의 참여자 코드로 가장 먼저 등록된 행. 명단에 없거나 TEST 그룹 코드면 null */
function findEarliestParticipant(db, participantCode) {
  if (!participantCode) return null;
  const group = issuedGroupOf(db, participantCode);
  if (!group || TEST_GROUPS.has(group)) return null;
  return (
    db
      .prepare(
        `SELECT anonymousId, installDate, group_code FROM participants
         WHERE participantCode = ? ORDER BY installDate ASC LIMIT 1`,
      )
      .get(participantCode) || null
  );
}

/** 복구한 참여자 행에 마지막 복구 시각을 남긴다. 정합성 점검이 두 기기를 쓸 수 있는 ID를 알아보는 데 쓴다 */
function recordRecovery(db, anonymousId) {
  db.prepare(
    "UPDATE participants SET lastRecoveredAt = ? WHERE anonymousId = ?",
  ).run(new Date().toISOString(), anonymousId);
}

module.exports = {
  TEST_GROUPS,
  issuedGroupOf,
  isPreviouslyRegistered,
  findEarliestParticipant,
  recordRecovery,
};
