// 서버 기동 전 환경 값 검사.
// 운영 여부는 NODE_ENV 하나로 판정하므로, 이 값이나 운영 필수 값이 비면 보호가 소리 없이 꺼진다.
// DB 키는 db.js가 모든 환경에서 따로 막는다.

/**
 * 기동을 멈춰야 하는 이유를 모은다. 비어 있으면 기동해도 된다.
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
function findStartupProblems(env) {
  const problems = [];
  if (!env.NODE_ENV) {
    problems.push(
      "NODE_ENV가 비어 있습니다. 운영은 production, 로컬은 development로 지정하세요.",
    );
  }
  // 로컬·테스트는 비밀값 없이 토큰 검사를 건너뛰는 동작을 그대로 쓴다
  if (env.NODE_ENV === "production" && !env.PARTICIPANT_TOKEN_SECRET) {
    problems.push(
      "NODE_ENV=production인데 PARTICIPANT_TOKEN_SECRET이 비어 있어 참여자 토큰을 검사할 수 없습니다.",
    );
  }
  return problems;
}

module.exports = { findStartupProblems };
