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

describe("periodEntropyChange — 유효 시청 영상이 없는 기간", () => {
  // 유효 영상이 없는 기간은 entropy 0, weightedEntropy null로 저장된다
  const withVideos = (p, validVideoCount) => ({ ...p, validVideoCount });

  it("entropy가 0으로 저장돼 있어도 0으로 세지 않고 평균에서 뺀다", () => {
    const change = periodEntropyChange([
      withVideos(period(1, 1, 0, null), 0),
      withVideos(period(2, 1, 1.0, 2.0), 4),
      withVideos(period(3, 0, 2.0, 1.0), 5),
      withVideos(period(4, 0, 0, null), 0),
      withVideos(period(5, 0, 3.0, 2.0), 3),
    ]);
    expect(change.entropyChange).toBe(1.5);
    expect(change.weightedEntropyChange).toBe(-0.5);
    expect(change.lastIntervention.periodIndex).toBe(5);
  });

  it("기준선 기간에 유효 시청 영상이 하나도 없으면 변화량은 null이다", () => {
    const change = periodEntropyChange([
      withVideos(period(1, 1, 0, null), 0),
      withVideos(period(2, 1, 0, null), 0),
      withVideos(period(3, 0, 1.5, 1.2), 4),
    ]);
    expect(change.entropyChange).toBeNull();
    expect(change.weightedEntropyChange).toBeNull();
  });

  it("영상이 있는데 한 분야만 봐서 0인 기간과 영상 수가 없는 옛 행은 0을 값으로 센다", () => {
    const change = periodEntropyChange([
      withVideos(period(1, 1, 0, 0), 3),
      withVideos(period(2, 1, 0, 0), null),
      withVideos(period(3, 0, 1.0, 0.5), 3),
    ]);
    expect(change.entropyChange).toBe(1.0);
    expect(change.weightedEntropyChange).toBe(0.5);
  });
});
