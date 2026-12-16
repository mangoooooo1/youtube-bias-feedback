// Healthchecks.io ping 공유 헬퍼
// 모니터링 스크립트들의 실패 유무를 알리는 유일한 통로.

const net = require("net");

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_BODY_LENGTH = 10000; // Healthchecks.io ping 본문(로그) 상한
// 실패 알림의 오류 한 줄 상한. 원문은 각 스크립트의 크론 로그에 남는다
const MAX_SUMMARY_LENGTH = 200;
// Node 기본값 250ms는 연결에 0.26초 걸리는 hc-ping.com보다 짧아 모든 주소가 끊긴다
const MIN_CONNECT_ATTEMPT_MS = 2000;

// 더 길게 잡힌 값(실행 옵션 등)은 줄이지 않는다
function ensureConnectAttemptTimeout() {
  if (net.getDefaultAutoSelectFamilyAttemptTimeout() < MIN_CONNECT_ATTEMPT_MS) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(MIN_CONNECT_ATTEMPT_MS);
  }
}

function formatCauseItem(e) {
  const label = e.code ?? e.message;
  if (!e.address) return label;
  return e.port ? `${label} ${e.address}:${e.port}` : `${label} ${e.address}`;
}

// fetch는 "fetch failed"만 남기고 실제 이유(연결 시간 초과 등)는 cause에 둔다
function describeCause(err) {
  const cause = err?.cause;
  if (!cause) return "";
  const items = cause.errors?.length ? cause.errors : [cause];
  return items.map(formatCauseItem).join(", ");
}

// 네트워크 지연으로 무한 대기하면 뒤이은 크론 작업까지 막힐 수 있어 타임아웃을 건다
// (server/scripts/backup-db.js의 SSH 타임아웃과 동일한 이유).
async function ping(
  envVarName,
  {
    method = "GET",
    suffix = "",
    body,
    fetchImpl = fetch,
    env = process.env,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {},
) {
  const url = env[envVarName];
  if (!url) {
    console.warn(
      `[healthchecks] ${envVarName} 환경변수가 없어 ping을 건너뜁니다.`,
    );
    return { skipped: true, ok: false };
  }

  const target = `${url.replace(/\/$/, "")}${suffix}`;
  ensureConnectAttemptTimeout();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(target, {
      method,
      body,
      signal: controller.signal,
    });
    // fetch는 네트워크 수준 실패(끊김·타임아웃)에서만 reject한다
    //  4xx/5xx 응답은 예외 없이 정상적으로 resolve되므로, response.ok를 직접 확인해야 진짜 전송 성공을 알 수 있다.
    if (!response.ok) {
      return { skipped: false, ok: false, error: `HTTP ${response.status}` };
    }
    return { skipped: false, ok: true };
  } catch (err) {
    // ping 실패가 모니터링 스크립트 자체를 죽이면 안 된다 — 경고만 남기고 계속 진행.
    const cause = describeCause(err);
    const error = cause ? `${err.message} (${cause})` : err.message;
    console.warn(`[healthchecks] ping 실패(${envVarName}):`, error);
    return { skipped: false, ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

/** 정상 완료 신호. */
function pingSuccess(envVarName, opts = {}) {
  return ping(envVarName, { method: "GET", ...opts });
}

/** 첫 줄만 남기고 MAX_SUMMARY_LENGTH자에서 자른다. */
function oneLine(text) {
  const first = String(text ?? "")
    .split(/\r?\n/, 1)[0]
    .trim();
  return first.length > MAX_SUMMARY_LENGTH
    ? `${first.slice(0, MAX_SUMMARY_LENGTH)}…`
    : first;
}

/**
 * 실패 알림에 보낼 "오류 종류: 첫 줄" 한 줄.
 * 고지(실행 결과 요약, 식별자 미포함)에 맞춰 원문 전체는 보내지 않는다.
 */
function summarizeError(err) {
  const kind = String(err?.code ?? err?.name ?? "Error");
  const message = oneLine(err?.message ?? err);
  if (!message) return kind;
  // fs 오류처럼 메시지가 이미 코드로 시작하면 겹쳐 쓰지 않는다
  return message.startsWith(kind) ? message : `${kind}: ${message}`;
}

/** 실패 신호. detail은 Healthchecks.io에 로그로 남는 본문(최대 10KB로 절단). */
function pingFail(envVarName, detail = "", opts = {}) {
  return ping(envVarName, {
    method: "POST",
    suffix: "/fail",
    body: String(detail).slice(0, MAX_BODY_LENGTH),
    ...opts,
  });
}

/**
 * ping 결과를 보고 그 ping에 의존하는 로컬 상태를 저장해도 되는지 판정한다.
 * 실제로 전송에 성공했거나(ok) URL이 아예 없어 애초에 보낼 방법이 없을 때(skipped)만 저장한다.
 */
function shouldPersistState(pingResult) {
  return pingResult.ok || pingResult.skipped;
}

module.exports = {
  ping,
  pingSuccess,
  pingFail,
  shouldPersistState,
  oneLine,
  summarizeError,
};
