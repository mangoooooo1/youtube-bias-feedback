import { describe, it, expect } from "vitest";
import { periodEntropyChange } from "../../scripts/period-entropy-change.js";

const period = (periodIndex, isBaseline, entropy, weightedEntropy) => ({
  periodIndex,
  isBaseline,
  entropy,
  weightedEntropy,
});

describe("periodEntropyChange — 기준선 평균 대비 개입 기간 평균", () => {
  it("기준선 여러 기간과 개입 여러 기간을 각각 평균 내 뺀다", () => {
    const change = periodEntropyChange([
      period(1, 1, 1.0, 2.0),
      period(2, 1, 2.0, 3.0),
      period(3, 0, 2.0, 2.0),
      period(4, 0, 3.0, 4.0),
      period(5, 0, 4.0, 3.0),
    ]);
    expect(change).toEqual({
      lastIntervention: period(5, 0, 4.0, 3.0),
      entropyChange: 1.5,
      weightedEntropyChange: 0.5,
    });
  });

  it("값이 없는 기간은 0으로 세지 않고 평균에서 뺀다", () => {
    const change = periodEntropyChange([
      period(1, 1, 1.0, null),
      period(2, 1, null, 2.0),
      period(3, 0, 2.0, null),
      period(4, 0, 3.0, 3.0),
    ]);
    expect(change.entropyChange).toBe(1.5);
    expect(change.weightedEntropyChange).toBe(1.0);
  });

  it("한쪽 기간들의 값이 모두 없으면 그 지표만 null이다", () => {
    const change = periodEntropyChange([
      period(1, 1, 1.0, null),
      period(2, 0, 2.0, 1.0),
    ]);
    expect(change.entropyChange).toBe(1.0);
    expect(change.weightedEntropyChange).toBeNull();
  });

  it("기준선이나 개입 기간이 하나도 끝나지 않았으면 null이다", () => {
    expect(periodEntropyChange([])).toBeNull();
    expect(periodEntropyChange([period(1, 1, 1.0, 1.0)])).toBeNull();
    expect(periodEntropyChange([period(3, 0, 1.0, 1.0)])).toBeNull();
  });
});
