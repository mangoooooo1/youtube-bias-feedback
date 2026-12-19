// 기준선 대비 개입기 엔트로피 변화량. 면담 후보 선정과 피드백 열람 상관 분석이 같은 정의를 쓴다.

/**
 * 값이 있는 기간만의 평균. 하나도 없으면 null.
 * 유효 시청 영상이 없는 기간은 entropy가 0으로 저장되지만 값이 없는 것으로 보고 뺀다.
 */
function meanOf(periods, key) {
  const values = periods
    .filter((p) => p.validVideoCount !== 0)
    .map((p) => p[key])
    .filter((v) => v != null);
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/**
 * 끝난 개입 기간들의 평균에서 기준선 기간들의 평균을 뺀다. 값이 없는 기간과 유효 시청 영상이
 * 없는 기간은 평균에서 뺀다. 반올림하지 않은 값이라 정렬에 그대로 쓴다.
 * @param {{periodIndex: number, isBaseline: number, entropy: number|null, weightedEntropy: number|null, validVideoCount?: number|null}[]} periods
 *   한 참여자의 끝난 기간 리뷰(periodIndex 오름차순)
 * @returns {null | {lastIntervention: object, entropyChange: number|null, weightedEntropyChange: number|null}}
 *   기준선이나 개입 기간이 하나도 끝나지 않았으면 null. 한쪽 값이 모두 없으면 그 지표만 null
 */
function periodEntropyChange(periods) {
  const baseline = periods.filter((p) => p.isBaseline === 1);
  const intervention = periods.filter((p) => p.isBaseline === 0);
  if (baseline.length === 0 || intervention.length === 0) return null;

  const change = (key) => {
    const before = meanOf(baseline, key);
    const after = meanOf(intervention, key);
    return before != null && after != null ? after - before : null;
  };
  return {
    lastIntervention: intervention[intervention.length - 1],
    entropyChange: change("entropy"),
    weightedEntropyChange: change("weightedEntropy"),
  };
}

module.exports = { periodEntropyChange };
