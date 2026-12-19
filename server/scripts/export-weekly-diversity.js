#!/usr/bin/env node
/**
 * 참여자 × 주 단위 다양성 반출
 *
 * 주 분석(주 단위 선형혼합모형)과 보조 지표 분석의 입력을 한 파일로 만든다.
 * 본 연구 일정에서는 기간 하나가 1주다. 기간 나누기는 H2 민감도 분석과 같은 함수(periodRows)를 쓴다.
 * - 주 분석 값: validCount, entropy(영상 개수 기준), weightedEntropy(시청 시간 기준)
 * - 측정 정의 민감도: compute-h2-measurement-sensitivity.js의 조건별 { validCount, weightedEntropy }
 * - 유입 경로 민감도: compute-h2-referrer-sensitivity.js의 directSearch
 * 분야를 아는 유효 영상이 없는 기간의 entropy는 0이 아니라 null이다(다양성 0이 아니라 결측).
 * 끝난 기간 안의 기록만 쓰므로 설치 전·종료 뒤 기록은 빠진다.
 *
 * 한 사람(참여 코드)이 두 기기로 등록했으면 기록을 합쳐 먼저 설치한 기기의 기간으로 나눈다(집단별 이탈 확인과 같은 규칙).
 * participant는 먼저 설치한 기기 ID의 지문이다. 차수(cohort)는 그 설치일이 든 주의 월요일이다.
 * 사람마다 기준선·개입기에서 weightedEntropy가 있는 기간 수를 함께 낸다. 중도 탈락 판정은 하지 않는다.
 *
 * 참여자는 지문으로만 출력한다. DB는 읽기 전용으로 연다.
 */
const { fingerprint } = require("./fingerprint");
const {
  computePeriodSensitivity,
  loadEntries,
  periodRows,
  DEFAULT_GROUPS,
  STUDY_SCHEDULE,
} = require("./compute-h2-referrer-sensitivity");
const {
  computePeriodMeasurementSensitivity,
} = require("./compute-h2-measurement-sensitivity");
const { cohortMonday } = require("./group-attrition-report");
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

/**
 * 대상 집단 참여자를 참여 코드(한 사람) 단위로 읽는다. 코드가 없는 ID는 혼자 한 사람이다.
 * 설치일을 읽을 수 없거나 지문이 겹치면 사람을 잘못 묶거나 빠뜨리므로 멈춘다(메시지에 ID·코드는 넣지 않는다).
 */
function loadPeople(db, groups) {
  const placeholders = groups.map(() => "?").join(",");
  const idRows = db
    .prepare(
      `SELECT anonymousId, group_code AS groupCode, installDate, participantCode FROM participants
        WHERE group_code IN (${placeholders})`,
    )
    .all(...groups);

  const unreadable = idRows.filter(
    (r) => !Number.isFinite(Date.parse(r.installDate)),
  ).length;
  if (unreadable > 0) {
    throw new Error(
      `설치일을 읽을 수 없는 참여자가 ${unreadable}명 있어 멈춥니다.`,
    );
  }
  const fingerprints = idRows.map((r) => fingerprint(r.anonymousId));
  if (new Set(fingerprints).size !== fingerprints.length) {
    throw new Error(
      "ID 지문이 겹치는 참여자가 있어 사람을 구분할 수 없어 멈춥니다.",
    );
  }

  const byCode = new Map();
  for (const r of idRows) {
    const key = r.participantCode ?? `id:${r.anonymousId}`;
    if (!byCode.has(key)) byCode.set(key, []);
    byCode.get(key).push(r);
  }
  return [...byCode.values()].map((rows) => {
    const sorted = [...rows].sort(
      (a, b) => Date.parse(a.installDate) - Date.parse(b.installDate),
    );
    const first = sorted[0];
    return {
      participant: fingerprint(first.anonymousId),
      groupCode: first.groupCode,
      cohort: cohortMonday(first.installDate),
      deviceCount: sorted.length,
      installDate: first.installDate,
      entries: sorted.flatMap((r) => loadEntries(db, r.anonymousId)),
    };
  });
}

const scoredCount = (rows, isBaseline) =>
  rows.filter((r) => r.isBaseline === isBaseline && r.weightedEntropy !== null)
    .length;

/** 사람 × 끝난 기간 행과 사람별 요약 */
function run(
  db,
  { groups = DEFAULT_GROUPS, now = new Date(), schedule = STUDY_SCHEDULE } = {},
) {
  const participants = [];
  const rows = [];
  for (const person of loadPeople(db, groups)) {
    const { participant, groupCode, cohort, deviceCount } = person;
    const own = periodRows(
      person.entries,
      person.installDate,
      { now, schedule },
      computePeriodExport,
    ).map((row) => ({ participant, groupCode, cohort, ...row }));
    participants.push({
      participant,
      groupCode,
      cohort,
      deviceCount,
      baselineScoredPeriods: scoredCount(own, 1),
      interventionScoredPeriods: scoredCount(own, 0),
    });
    rows.push(...own);
  }

  return {
    generatedAt: now.toISOString(),
    groups,
    totalDays: schedule.totalDays,
    daysPerPeriod: schedule.daysPerPeriod,
    baselineDays: schedule.baselineDays,
    participants,
    rows,
  };
}

module.exports = {
  computePeriodExport,
  loadPeople,
  run,
};
