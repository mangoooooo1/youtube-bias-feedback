const express = require("express");
const { db } = require("../db");
const { success, fail, ERROR_CODES } = require("../middleware/responseHandler");
const { validateSession } = require("./sessions-validate");
const {
  insertSession,
  recordSessionReview,
  recordFeedbackTimestamp,
  clearFeedbackNotifiedAt,
} = require("./sessions-store");
const { requireParticipant } = require("../middleware/requireParticipant");
const { readExtensionVersion } = require("./extension-version");
const { oneLine } = require("../log-line");
const { generateAndStoreTodayReview } = require("./today-review-generate");
const {
  isTodayReviewEligible,
  CONTROL_GROUPS,
} = require("./today-reviews-query");
const {
  ensureVideoMetadata,
  getCategoryIdsForVideos,
  getDurationsForVideos,
  findMissingVideoIds,
} = require("./video-metadata-store");
const { aggregateViewing } = require("../pipeline/viewing-aggregate");

const router = express.Router();

/**
 * 응답에 실을 오늘 리뷰. 생성 결과에는 세션 행에 남길 운영 값(LLM 상태·프롬프트 버전 등)도
 * 들어 있어, 화면이 쓰는 칸만 골라 참여자 기기에 남지 않게 한다.
 * @param {object} generated - generateAndStoreTodayReview 반환값
 * @returns {{reviewDate: string, review: string, reviewTopic: string, source: string, generatedAt: string}}
 */
function toTodayReviewResponse(generated) {
  const { reviewDate, review, reviewTopic, source, generatedAt } = generated;
  return { reviewDate, review, reviewTopic, source, generatedAt };
}

/**
 * categoryId가 전부 해소된 뒤 호출한다. 클릭성 이탈(오클릭) 영상을 걸러낸 1차 지표
 * (영상 개수 가중)와, 같은 필터를 통과한 영상들을 실제 시청 시간으로 가중한 보조 지표(weightedEntropy)를 함께 산출한다.
 * watchedSecondsList가 전혀 없는(구버전 확장) 요청은 isValidWatch가 전부 true를 반환해 기존 동작과 동일하게 유지되고, weighted 계열만 "데이터 없음(null)"으로 남는다.
 * 시청시간은 영상 길이로 상한을 두고, 카테고리가 있는 영상의 시청시간이 하나도 없으면 weighted 계열은 null이다(viewing-aggregate.js).
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string[]} videoIds - 세션에서 시청한 videoId 목록 (중복 포함)
 * @param {(number|null)[]|undefined} watchedSecondsList - videoIds와 병렬인 시청시간(초) 원시값, 없으면 undefined
 * @param {(number|null)[]|undefined} resumedFromIndexes - videoIds와 병렬. 멈췄다 이어 본 기록이면 앞 기록의 위치
 * @returns {{categoryDistribution: object, entropy: number, weightedCategoryDistribution: object|null, weightedEntropy: number|null, validVideoCount: number}}
 */
function computeSessionAnalysis(
  db,
  videoIds,
  watchedSecondsList,
  resumedFromIndexes,
) {
  const categoryIds = getCategoryIdsForVideos(db, videoIds);
  const durations = getDurationsForVideos(db, videoIds);
  const list = Array.isArray(watchedSecondsList)
    ? watchedSecondsList
    : videoIds.map(() => null);

  // 유효 시청 판정·영상 길이 상한·분포 계산은 기간·오늘 집계와 같은 공통 모듈을 쓴다.
  // 세션 요청에는 백그라운드 여부가 없어 백그라운드 상한은 빠지고 영상 길이 상한만 둔다
  const aggregate = aggregateViewing(
    videoIds.map((_, i) => ({
      // 위치를 기록 ID로 써서 이어진 기록을 한 시청으로 합친다
      eventId: String(i),
      resumedFromEventId:
        resumedFromIndexes?.[i] != null ? String(resumedFromIndexes[i]) : null,
      categoryId: categoryIds[i],
      durationSeconds: durations[i],
      watchedSeconds: list[i] ?? null,
    })),
  );

  return {
    categoryDistribution: aggregate.analysisDistribution,
    entropy: aggregate.entropy,
    weightedCategoryDistribution: aggregate.weightedDistribution,
    weightedEntropy: aggregate.weightedEntropy,
    validVideoCount: aggregate.validCount,
  };
}

router.post("/", requireParticipant, async (req, res, next) => {
  const error = validateSession(req.body);
  if (error) {
    return fail(
      res,
      400,
      error.code,
      `${error.field} 필드가 올바르지 않습니다.`,
      error.field,
    );
  }

  // categoryId 조회·다양성 계산은 이제 서버 책임이다.
  // 클라이언트는 이 세션에서 시청한 videoId 목록(중복 포함)과, 같은 순서의 시청시간
  // 원시 데이터(watchedSecondsList, 선택)만 보낸다.
  const { videoIds, watchedSecondsList, resumedFromIndexes } = req.body;
  const youtubeStart = Date.now();
  await ensureVideoMetadata(db, videoIds, process.env.YOUTUBE_API_KEY);
  // YOUTUBE_API_KEY 미설정·일시적 API 장애 등으로 일부 videoId가 끝내 캐시되지
  // 못했으면(ensureVideoMetadata가 건너뛰었거나 청크 전체가 실패한 경우), 이 시점엔
  // 다양성을 확정하지 않는다. {}·0으로 저장해버리면 "확인해봤더니 카테고리가 없음"과
  // "확인 자체를 못함"이 구분되지 않고, insertSession은 UPSERT가 아니라서 원인이
  // 나중에 해소돼도 갱신할 방법이 없어 잘못된 값이 영구히 남는다.
  const unresolvedVideoIds = findMissingVideoIds(db, videoIds);
  const analysis =
    unresolvedVideoIds.length === 0
      ? computeSessionAnalysis(
          db,
          videoIds,
          watchedSecondsList,
          resumedFromIndexes,
        )
      : {
          categoryDistribution: null,
          entropy: null,
          weightedCategoryDistribution: null,
          weightedEntropy: null,
          validVideoCount: null,
        };
  const { categoryDistribution, entropy } = analysis;
  // youtubeMs는 더 이상 클라이언트가 측정해 보내지 않는다.
  const youtubeMs = Date.now() - youtubeStart;

  try {
    insertSession(db, {
      ...req.body,
      ...analysis,
      youtubeMs,
      extensionVersion: readExtensionVersion(req),
    });
  } catch (err) {
    if (err.code === "SQLITE_CONSTRAINT_UNIQUE") {
      // 최초 요청이 서버엔 이미 반영됐지만 응답만 못 받아 재시도가 여기 도달한 경우다.
      // fail()의 detail은 production에서 항상 null로 마스킹돼(민감정보 노출 방지) 여기엔
      // 못 쓰므로, 이 라우트만 직접 응답을 구성해 이미 저장된 categoryDistribution/entropy를
      // 함께 돌려준다. 그래야 클라이언트가 이번에도 로컬 카테고리 그래프를 채울 수 있다.
      const existing = db
        .prepare(
          "SELECT categoryDistribution, entropy FROM sessions WHERE sessionId = ? AND anonymousId = ?",
        )
        .get(req.body.sessionId, req.body.anonymousId);

      // 같은 sessionId를 다른 참여자가 먼저 저장했다. 409는 확장이 "이미 저장됨"으로 확정하므로
      // 400으로 이 세션만 실패시키고, 앞 참여자의 행은 건드리지 않는다
      if (!existing) {
        console.warn(
          `[sessions] 다른 참여자가 쓰는 sessionId라 저장하지 않음 sessionId=${JSON.stringify(req.body.sessionId)}`,
        );
        return fail(
          res,
          400,
          ERROR_CODES.SESSION_ID_CONFLICT,
          "다른 참여자의 세션과 sessionId가 겹칩니다.",
          req.body.sessionId,
        );
      }
      const existingDistribution = existing?.categoryDistribution
        ? JSON.parse(existing.categoryDistribution)
        : null;

      // 이번 재시도에서 새로 계산이 완료됐는데(categoryDistribution !== null) 기존
      // 저장값은 아직 미확정(null)이었다면, 최초 실패 원인이 해소된 것이므로 지금
      // 갱신한다. insertSession이 못 하는 갱신을 여기서 대신 한다. weighted 계열도
      // 같은 시점에 함께 확정되므로 같이 갱신한다.
      if (categoryDistribution !== null && existingDistribution === null) {
        db.prepare(
          `UPDATE sessions SET categoryDistribution = ?, entropy = ?,
             weightedCategoryDistribution = ?, weightedEntropy = ?, validVideoCount = ?
           WHERE sessionId = ? AND anonymousId = ?`,
        ).run(
          JSON.stringify(categoryDistribution),
          entropy,
          analysis.weightedCategoryDistribution != null
            ? JSON.stringify(analysis.weightedCategoryDistribution)
            : null,
          analysis.weightedEntropy,
          analysis.validVideoCount,
          req.body.sessionId,
          req.body.anonymousId,
        );
      }

      const responseDistribution =
        categoryDistribution !== null
          ? categoryDistribution
          : existingDistribution;
      const responseEntropy =
        categoryDistribution !== null ? entropy : (existing?.entropy ?? null);

      return res.status(409).json({
        success: false,
        message: "이미 존재하는 세션입니다.",
        code: ERROR_CODES.DUPLICATE_SESSION,
        detail:
          process.env.NODE_ENV === "production" ? null : req.body.sessionId,
        data: {
          categoryDistribution: responseDistribution,
          entropy: responseEntropy,
        },
      });
    }
    return next(err);
  }

  // "오늘" 누적 리뷰는 유효 시청 영상이 늘었으면 다시 계산해 저장하고, 지금 이 요청자가 볼 자격이 있을 때만 응답에 싣는다.
  // 대조군은 세션마다 만들지 않고 자정 크론이 전날 리뷰를 한 번 만든다(generate-daily-today-reviews.js).
  let todayReview = null;
  try {
    const anonymousId = req.body.anonymousId;
    const participant = db
      .prepare(
        "SELECT group_code, installDate, studyEndCodeVerifiedAt FROM participants WHERE anonymousId = ?",
      )
      .get(anonymousId);
    const generated = CONTROL_GROUPS.has(participant?.group_code)
      ? null
      : await generateAndStoreTodayReview(db, {
          anonymousId,
          sessionId: req.body.sessionId,
          apiKey: process.env.TODAY_REVIEW_GEMINI_API_KEY,
        });
    if (generated) {
      try {
        recordSessionReview(db, req.body.sessionId, anonymousId, generated);
      } catch (err) {
        console.error(
          "[sessions] 오늘 리뷰 생성 오류: 세션 행 기록 실패",
          oneLine(err.message),
        );
      }
      if (isTodayReviewEligible(participant)) {
        todayReview = toTodayReviewResponse(generated);
      }
    }
  } catch (err) {
    console.error("[sessions] 오늘 리뷰 생성 오류:", oneLine(err.message));
  }

  // 리뷰를 싣지 않으면 확장이 알림을 띄우지 않으므로, 미리 기록된 알림 시각을 비운다
  if (!todayReview) {
    try {
      clearFeedbackNotifiedAt(db, req.body.sessionId, req.body.anonymousId);
    } catch (err) {
      console.error("[sessions] 알림 시각 정리 실패:", oneLine(err.message));
    }
  }

  // categoryDistribution/entropy를 응답에 실어 돌려준다.
  return success(res, { todayReview, categoryDistribution, entropy });
});

/**
 * 지정한 컬럼에 피드백 열람/확인 시각을 기록하는 Express 라우트 핸들러를 만든다.
 * 세션 생성 POST와 별도 시점에(알림 클릭, 확인 버튼 클릭 등) 호출되며, anonymousId로
 * 소유권을 확인해 다른 참여자의 세션을 갱신하지 못하도록 막는다. column은 요청 값이
 * 아니라 아래 두 router.patch 호출부에서만 하드코딩으로 주어지므로 SQL 인젝션 경로가
 * 없다(server/db.js의 addColumn(table, name, type) 패턴과 동일한 근거).
 * @param {string} column - 갱신할 sessions 테이블 컬럼명 (예: "feedbackViewedAt")
 * @returns {import("express").RequestHandler} sessionId 세션에 해당 컬럼을 기록하는 핸들러
 */
function makeFeedbackTimestampHandler(column) {
  return (req, res, next) => {
    const { sessionId } = req.params;
    // requireParticipant가 이미 anonymousId 존재·형식을 검증한 뒤에만 여기 도달한다.
    const anonymousId = req.body.anonymousId;

    let result;
    try {
      result = recordFeedbackTimestamp(db, column, sessionId, anonymousId);
    } catch (err) {
      return next(err);
    }

    if (result === "not_found") {
      return fail(
        res,
        404,
        ERROR_CODES.NOT_FOUND,
        "세션을 찾을 수 없습니다.",
        sessionId,
      );
    }

    return success(res);
  };
}

// 알림 클릭 기준 — background.js가 호출 (느슨한 신호)
router.patch(
  "/:sessionId/feedback-viewed",
  requireParticipant,
  makeFeedbackTimestampHandler("feedbackViewedAt"),
);
// "피드백 확인하기" 블러 해제 버튼 클릭 기준 — popup.js가 호출 (가장 엄격한 신호)
router.patch(
  "/:sessionId/feedback-confirmed",
  requireParticipant,
  makeFeedbackTimestampHandler("feedbackConfirmedAt"),
);

module.exports = router;
