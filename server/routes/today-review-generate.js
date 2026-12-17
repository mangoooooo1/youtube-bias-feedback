// 세션이 끝날 때마다(POST /api/sessions) "오늘" 누적 리뷰를 서버에서 다시 계산해 저장한다.
const { aggregateTodayCumulative } = require("../pipeline/today-boundaries");
const {
  buildTodayCumulativePrompt,
  generateTodayReview,
  generateTodayFallbackReview,
} = require("../pipeline/today-review-llm");
const {
  upsertTodayReview,
  insertTodayReviewVersion,
} = require("./today-reviews-upsert");
const { recordLlmCall } = require("../monitoring/llm-metrics");
const { PREFERRED_TITLE_SQL } = require("./video-metadata-store");
const { sharePercents } = require("../pipeline/review-prompt-format");

/**
 * 저장된 최신본을 다시 만들 필요가 있는지 판단한다.
 * 유효 시청 영상이 늘었거나, 리뷰가 말하는 정수 %가 바뀌었으면(분야가 생기거나 사라진 경우 포함) 다시 만든다.
 * 지난 결과가 폴백(Gemini 실패·카테고리 없음)이면 정상 리뷰로 바꿀 기회를 주기 위해 다시 만든다.
 * %를 저장하기 전에 만든 리뷰는 % 비교를 건너뛴다(배포 직후 지난 날짜를 한꺼번에 다시 만들지 않도록).
 */
function needsRegeneration(
  db,
  anonymousId,
  reviewDate,
  { validVideoCount, timeSharePercents },
) {
  const existing = db
    .prepare(
      "SELECT validVideoCount, timeSharePercents, llmStatus FROM today_reviews WHERE anonymousId = ? AND reviewDate = ?",
    )
    .get(anonymousId, reviewDate);
  if (!existing || existing.validVideoCount == null) return true;
  if (existing.llmStatus === "fallback") return true;
  if (validVideoCount > existing.validVideoCount) return true;
  if (existing.timeSharePercents == null) return false;
  return !samePercents(
    JSON.parse(existing.timeSharePercents),
    timeSharePercents,
  );
}

function samePercents(a, b) {
  const names = Object.keys(a);
  return (
    names.length === Object.keys(b).length &&
    names.every((name) => a[name] === b[name])
  );
}

/** 같은 (anonymousId, reviewDate)의 기존 genCount보다 1 큰 값을 계산한다(없으면 1). */
function nextGenCount(db, anonymousId, reviewDate) {
  const existing = db
    .prepare(
      "SELECT genCount FROM today_reviews WHERE anonymousId = ? AND reviewDate = ?",
    )
    .get(anonymousId, reviewDate);
  return (existing?.genCount ?? 0) + 1;
}

// 참여자별로 진행 중인 생성(마지막 차례의 Promise). 같은 참여자의 세션이 거의 동시에 끝나도
// 생성을 한 줄로 세워, 뒤 요청은 앞 요청이 저장한 결과를 보고 재생성 여부를 판단한다.
// 한 프로세스 안에서만 유효하다(PM2 단일 프로세스 전제).
const queues = new Map();

/**
 * anonymousId의 "오늘" 누적 리뷰를 다시 계산해 today_reviews에 저장하고 그 결과를 반환한다.
 * 만들 때마다 today_review_versions에도 한 행 남기고, sessionId(세션 저장 때만 줌)를 함께 적는다.
 * 오늘 유효 시청 영상이 하나도 없거나, 다시 만들 필요가 없으면(needsRegeneration) 아무것도
 * 저장하지 않고 null을 반환한다. apiKey가 없으면(.env 미설정) Gemini 호출 없이
 * 결정론적 폴백 문구만 사용한다. 같은 참여자의 호출은 순서대로 실행된다.
 */
async function generateAndStoreTodayReview(db, options) {
  const { anonymousId } = options;
  const previous = queues.get(anonymousId) ?? Promise.resolve();
  const run = previous.then(() => generateOnce(db, options));
  // 앞 차례가 실패해도 뒤 차례는 실행되도록 실패를 삼킨 Promise를 줄 끝으로 둔다
  const tail = run.catch(() => {});
  queues.set(anonymousId, tail);
  try {
    return await run;
  } finally {
    if (queues.get(anonymousId) === tail) queues.delete(anonymousId);
  }
}

async function generateOnce(
  db,
  {
    anonymousId,
    sessionId = null,
    apiKey,
    now = new Date(),
    recordMetric = recordLlmCall,
  },
) {
  // 세션이 아니라 영상 기록에서 직접 집계한다. 카테고리를 아직 못
  // 가져온 영상도 포함해 넘긴다. 분포에서만 빠지고 영상 수·제목에는 들어간다.
  const events = db
    .prepare(
      `SELECT e.eventId, e.resumedFromEventId, e.sessionId, ${PREFERRED_TITLE_SQL} AS title, e.watchedAt, e.watchedSeconds,
              e.wasBackgrounded, m.categoryId, m.durationSeconds
       FROM video_events e
       LEFT JOIN video_metadata m ON m.videoId = e.videoId
       WHERE e.anonymousId = ?
       ORDER BY e.watchedAt ASC`,
    )
    .all(anonymousId);

  const aggregate = aggregateTodayCumulative({ events, now });
  if (!aggregate) return null;
  const timeSharePercents = sharePercents(aggregate);
  if (
    !needsRegeneration(db, anonymousId, aggregate.reviewDate, {
      validVideoCount: aggregate.validVideoCount,
      timeSharePercents,
    })
  ) {
    return null;
  }

  const prompt = buildTodayCumulativePrompt(aggregate);

  let result;
  let llmStatus = "success";
  let failureReason = null;
  let httpStatus = null;
  let timedOut = null;
  // 오늘 유효 영상이 모두 카테고리를 못 가져온 경우(유튜브 API 장애 등) — 프롬프트가 근거로 삼을
  // 분포가 없으므로 Gemini를 부르지 않고 "분석하지 못했다"는 폴백을 저장한다. 카테고리를 다시
  // 가져오면 다음 생성에서 정상 리뷰로 바뀐다. 일부만 없는 날은 그대로 Gemini를 부른다.
  const hasCategories = Object.keys(aggregate.timeDistribution).length > 0;
  const callGemini = Boolean(apiKey) && hasCategories;
  const startedAt = Date.now();
  if (!callGemini) {
    // 키 미설정(예: 로컬 개발 환경)이거나 근거 분포가 없음 — Gemini를 부르지 않고 바로 폴백.
    result = generateTodayFallbackReview(aggregate);
    llmStatus = "fallback";
  } else {
    try {
      result = await generateTodayReview(prompt, apiKey);
    } catch (err) {
      result = generateTodayFallbackReview(aggregate);
      llmStatus = "fallback";
      failureReason = err.failureReason ?? "network_error";
      httpStatus = err.httpStatus ?? null;
      timedOut = err.timedOut ? 1 : null;
    }
  }
  const geminiMs = Date.now() - startedAt;
  // 분석할 분포가 없어 부르지 않은 폴백은 기간 리뷰처럼 세지 않는다. 분포가 있는데 키가 없을 때만 no_api_key로 센다
  if (hasCategories) {
    recordMetric({
      kind: "today",
      llmStatus,
      failureReason,
      geminiMs,
      calledGemini: callGemini,
    });
  }

  const genCount = nextGenCount(db, anonymousId, aggregate.reviewDate);
  const generatedAt = new Date().toISOString();

  const saved = {
    anonymousId,
    reviewDate: aggregate.reviewDate,
    sessionId,
    sessionCount: aggregate.sessionCount,
    videoCount: aggregate.videoCount,
    validVideoCount: aggregate.validVideoCount,
    timeSharePercents,
    categoryDistribution: aggregate.categoryDistribution,
    entropy: aggregate.entropy,
    review: result.feedback,
    reviewTopic: result.topic,
    source: result.source,
    promptVersion: result.promptVersion,
    llmStatus,
    failureReason,
    geminiMs,
    genCount,
    generatedAt,
    inputSnapshot: aggregate.inputSnapshot,
  };
  // 이력을 못 남기면 최신본도 바꾸지 않는다. 최신본 upsert가 genCount로 건너뛰어도 응답으로는 나가므로 이력은 남긴다
  // 만드는 사이 철회로 지워졌으면 저장하지 않는다. 다른 프로세스의 삭제가 확인과 저장 사이에 끼지 않게 쓰기 잠금부터 잡는다
  const stored = db
    .transaction(() => {
      const registered = db
        .prepare("SELECT 1 FROM participants WHERE anonymousId = ?")
        .get(anonymousId);
      if (!registered) return false;
      upsertTodayReview(db, saved);
      insertTodayReviewVersion(db, saved);
      return true;
    })
    .immediate();
  if (!stored) return null;

  return {
    reviewDate: aggregate.reviewDate,
    review: result.feedback,
    reviewTopic: result.topic,
    source: result.source,
    promptVersion: result.promptVersion,
    llmStatus,
    failureReason,
    httpStatus,
    timedOut,
    geminiMs,
    genCount,
    generatedAt,
  };
}

module.exports = { generateAndStoreTodayReview };
