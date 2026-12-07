// today_reviews upsert와 today_review_versions 이력 추가 로직
//
// 실제 암호화 DB 연결에 의존하지 않고 db 인스턴스를 인자로 받는 형태로 분리

/** 두 표가 함께 쓰는 바인딩 값. 빠진 값은 NULL, 분포·%는 JSON 문자열로 바꾼다. */
function toRow(payload) {
  return {
    anonymousId: payload.anonymousId,
    reviewDate: payload.reviewDate,
    sessionId: payload.sessionId ?? null,
    sessionCount: payload.sessionCount ?? null,
    videoCount: payload.videoCount ?? null,
    validVideoCount: payload.validVideoCount ?? null,
    timeSharePercents:
      payload.timeSharePercents != null
        ? JSON.stringify(payload.timeSharePercents)
        : null,
    categoryDistribution:
      payload.categoryDistribution != null
        ? JSON.stringify(payload.categoryDistribution)
        : null,
    entropy: payload.entropy ?? null,
    review: payload.review ?? null,
    reviewTopic: payload.reviewTopic ?? null,
    source: payload.source ?? null,
    promptVersion: payload.promptVersion ?? null,
    llmStatus: payload.llmStatus ?? null,
    failureReason: payload.failureReason ?? null,
    geminiMs: payload.geminiMs ?? null,
    genCount: payload.genCount ?? null,
    generatedAt: payload.generatedAt,
  };
}

/** (anonymousId, reviewDate) 기준으로 오늘 누적 리뷰 최신본을 upsert한다. */
function upsertTodayReview(db, payload) {
  db.prepare(
    `INSERT INTO today_reviews
      (anonymousId, reviewDate, sessionCount, videoCount, validVideoCount, timeSharePercents,
       categoryDistribution, entropy, review, reviewTopic, source, promptVersion, llmStatus, failureReason, geminiMs,
       genCount, generatedAt, updatedAt)
     VALUES
      (@anonymousId, @reviewDate, @sessionCount, @videoCount, @validVideoCount, @timeSharePercents,
       @categoryDistribution, @entropy, @review, @reviewTopic, @source, @promptVersion, @llmStatus, @failureReason, @geminiMs,
       @genCount, @generatedAt, @updatedAt)
     ON CONFLICT(anonymousId, reviewDate) DO UPDATE SET
       sessionCount         = excluded.sessionCount,
       videoCount           = excluded.videoCount,
       validVideoCount      = excluded.validVideoCount,
       timeSharePercents    = excluded.timeSharePercents,
       categoryDistribution = excluded.categoryDistribution,
       entropy              = excluded.entropy,
       review               = excluded.review,
       reviewTopic          = excluded.reviewTopic,
       source               = excluded.source,
       promptVersion        = excluded.promptVersion,
       llmStatus            = excluded.llmStatus,
       failureReason        = excluded.failureReason,
       geminiMs             = excluded.geminiMs,
       genCount             = excluded.genCount,
       generatedAt          = excluded.generatedAt,
       updatedAt            = excluded.updatedAt
     WHERE excluded.genCount IS NULL
        OR today_reviews.genCount IS NULL
        OR excluded.genCount >= today_reviews.genCount`,
  ).run({ ...toRow(payload), updatedAt: new Date().toISOString() });
}

/** 생성한 버전을 이력에 한 행 추가한다. 추가만 하고 고치거나 지우지 않는다. 입력 스냅샷은 이력에만 남긴다. */
function insertTodayReviewVersion(db, payload) {
  db.prepare(
    `INSERT INTO today_review_versions
      (anonymousId, reviewDate, sessionId, sessionCount, videoCount, validVideoCount, timeSharePercents,
       categoryDistribution, entropy, review, reviewTopic, source, promptVersion, llmStatus, failureReason, geminiMs,
       genCount, generatedAt, inputSnapshot)
     VALUES
      (@anonymousId, @reviewDate, @sessionId, @sessionCount, @videoCount, @validVideoCount, @timeSharePercents,
       @categoryDistribution, @entropy, @review, @reviewTopic, @source, @promptVersion, @llmStatus, @failureReason, @geminiMs,
       @genCount, @generatedAt, @inputSnapshot)`,
  ).run({
    ...toRow(payload),
    inputSnapshot:
      payload.inputSnapshot != null
        ? JSON.stringify(payload.inputSnapshot)
        : null,
  });
}

module.exports = { upsertTodayReview, insertTodayReviewVersion };
