#!/usr/bin/env node
/**
 * 참여자 × 주 단위 다양성 반출
 *
 * 주 분석(주 단위 선형혼합모형)과 보조 지표 분석의 입력을 한 파일로 만든다.
 * 본 연구 일정에서는 기간 하나가 1주다. 기간·영상 기록은 H2 민감도 분석과 같은 틀(buildPeriodReport)을 쓴다.
 * - 주 분석 값: validCount, entropy(영상 개수 기준), weightedEntropy(시청 시간 기준)
 * - 측정 정의 민감도: compute-h2-measurement-sensitivity.js의 조건별 { validCount, weightedEntropy }
 * - 유입 경로 민감도: compute-h2-referrer-sensitivity.js의 directSearch
 * 분야를 아는 유효 영상이 없는 기간의 entropy는 0이 아니라 null이다(다양성 0이 아니라 결측).
 * 끝난 기간 안의 기록만 쓰므로 설치 전·종료 뒤 기록은 빠진다.
 *
 * 참여자는 지문으로만 출력한다. DB는 읽기 전용으로 연다.
 */
const {
  buildPeriodReport,
  computePeriodSensitivity,
} = require("./compute-h2-referrer-sensitivity");
const {
  computePeriodMeasurementSensitivity,
} = require("./compute-h2-measurement-sensitivity");
const { aggregateViewing } = require("../pipeline/viewing-aggregate");

/** 한 기간의 영상 기록으로 주 분석 값과 민감도 조건별 값을 계산한다. 순수 함수. */
function computePeriodExport(records) {
  const { entropy, analysisDistribution } = aggregateViewing(records);
  const { directSearch } = computePeriodSensitivity(records);
  const { validCount, weightedEntropy, ...variants } =
    computePeriodMeasurementSensitivity(records);
  return {
    validCount,
    entropy: Object.keys(analysisDistribution).length > 0 ? entropy : null,
    weightedEntropy,
    ...variants,
    directSearch,
  };
}

/** 참여자 × 끝난 기간 행 목록 */
function run(db, options) {
  return buildPeriodReport(db, options, computePeriodExport);
}

module.exports = {
  computePeriodExport,
  run,
};
