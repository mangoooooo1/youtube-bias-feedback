import { describe, it, expect } from "vitest";
import {
  EXCLUDED_REASONS,
  cappedWatchSeconds,
  mergeResumedWatches,
  aggregateViewing,
  aggregateViewingByDay,
  reviewInputSnapshot,
} from "../../pipeline/viewing-aggregate.js";

// 유튜브 categoryId — 10 음악, 17 스포츠, 20 게임
const MUSIC = 10;
const SPORTS = 17;
const GAME = 20;

function video({
  eventId,
  categoryId = MUSIC,
  durationSeconds = 600,
  watchedSeconds = 300,
  watchedAt,
}) {
  return { eventId, categoryId, durationSeconds, watchedSeconds, watchedAt };
}
const short = (props) => video({ watchedSeconds: 5, ...props });

describe("aggregateViewing — 세션 병합 없이 영상 기록에서 직접 집계", () => {
  // 세션 A: 전체 10개 중 유효 음악 2개, 세션 B: 전체 2개 중 유효 게임 2개
  // 세션 분포를 전체 영상 수로 병합하면 83/17이 되던 예시 — 영상 기준이면 50/50
  it("유효 영상 비율이 다른 세션이 섞여도 영상 수 기준 분포가 50/50이다", () => {
    const sessionA = [
      video({ categoryId: MUSIC }),
      video({ categoryId: MUSIC }),
      ...Array.from({ length: 8 }, () => short({ categoryId: SPORTS })),
    ];
    const sessionB = [video({ categoryId: GAME }), video({ categoryId: GAME })];

    const result = aggregateViewing([...sessionA, ...sessionB]);

    expect(result.countDistribution).toEqual({ 음악: 0.5, 게임: 0.5 });
    expect(result.validCount).toBe(4);
    expect(result.shortCount).toBe(8);
  });

  it("잠깐 본 영상은 분포·개수에서 빠지고 사유와 함께 따로 나온다", () => {
    const result = aggregateViewing([
      video({ eventId: "e1", categoryId: MUSIC }),
      short({ eventId: "e2", categoryId: SPORTS }),
    ]);

    expect(result.countDistribution).toEqual({ 음악: 1 });
    expect(result.timeDistribution).toEqual({ 음악: 1 });
    expect(result.validCount).toBe(1);
    expect(result.excluded).toEqual([
      { eventId: "e2", reason: EXCLUDED_REASONS.SHORT },
    ]);
  });

  it("두 도넛(영상 수·시청 시간)은 같은 영상 묶음을 쓴다 — 시청 시간을 모르는 영상은 둘 다에서 빠진다", () => {
    const result = aggregateViewing([
      video({ eventId: "e1", categoryId: MUSIC, watchedSeconds: 300 }),
      video({ eventId: "e2", categoryId: SPORTS, watchedSeconds: null }),
    ]);

    expect(result.chartCount).toBe(1);
    expect(result.countDistribution).toEqual({ 음악: 1 });
    expect(result.timeDistribution).toEqual({ 음악: 1 });
    // 시청 시간을 몰라도 유효 시청으로는 센다(사전등록 §2)
    expect(result.validCount).toBe(2);
    expect(result.pendingTimeCount).toBe(1);
    expect(result.excluded).toEqual([
      { eventId: "e2", reason: EXCLUDED_REASONS.PENDING_TIME },
    ]);
  });

  it("카테고리를 못 가져온 영상은 분포에서만 빠지고 영상 개수에는 들어간다", () => {
    const result = aggregateViewing([
      video({ eventId: "e1", categoryId: MUSIC }),
      video({ eventId: "e2", categoryId: null }),
    ]);

    expect(result.countDistribution).toEqual({ 음악: 1 });
    expect(result.validCount).toBe(2);
    expect(result.uncategorizedCount).toBe(1);
    expect(result.excluded).toEqual([
      { eventId: "e2", reason: EXCLUDED_REASONS.UNCATEGORIZED },
    ]);
  });

  it("카테고리도 시청 시간도 없으면 카테고리 없음으로 분류한다", () => {
    const result = aggregateViewing([
      video({ eventId: "e1", categoryId: null, watchedSeconds: null }),
    ]);

    expect(result.uncategorizedCount).toBe(1);
    expect(result.pendingTimeCount).toBe(0);
  });

  it("시청 시간은 영상 길이로 상한을 둔다", () => {
    // 길이 100초 영상을 250초 본 것으로 기록(잠자기·버퍼링 등) → 100초로 센다
    const result = aggregateViewing([
      video({ categoryId: MUSIC, durationSeconds: 100, watchedSeconds: 250 }),
      video({ categoryId: GAME, durationSeconds: 600, watchedSeconds: 100 }),
    ]);

    expect(result.chartSeconds).toBe(200);
    expect(result.timeDistribution).toEqual({ 음악: 0.5, 게임: 0.5 });
    expect(result.weightedDistribution).toEqual({ 음악: 0.5, 게임: 0.5 });
  });

  it("영상 길이를 모르면 상한 없이 시청 시간을 그대로 쓴다", () => {
    expect(cappedWatchSeconds(250, null)).toBe(250);
    expect(cappedWatchSeconds(250, 0)).toBe(250);
    expect(cappedWatchSeconds(null, 100)).toBeNull();
  });

  it("시청 시간과 영상 개수가 갈리는 경우를 두 분포가 각각 보여준다", () => {
    // 음악 플레이리스트 2개(긴 시간) vs 스포츠 쇼츠 10개(짧은 시간)
    const result = aggregateViewing([
      video({ categoryId: MUSIC, durationSeconds: 3600, watchedSeconds: 3600 }),
      video({ categoryId: MUSIC, durationSeconds: 3600, watchedSeconds: 3600 }),
      ...Array.from({ length: 10 }, () =>
        video({ categoryId: SPORTS, durationSeconds: 40, watchedSeconds: 40 }),
      ),
    ]);

    expect(result.timeDistribution.음악).toBeGreaterThan(0.9);
    expect(result.countDistribution).toEqual({ 음악: 0.167, 스포츠: 0.833 });
  });

  it("한 카테고리 100개인 날은 그 카테고리 100%이고 다양성은 0이다", () => {
    const result = aggregateViewing(
      Array.from({ length: 100 }, () => video({ categoryId: SPORTS })),
    );

    expect(result.countDistribution).toEqual({ 스포츠: 1 });
    expect(result.timeDistribution).toEqual({ 스포츠: 1 });
    expect(result.entropy).toBe(0);
    expect(result.weightedEntropy).toBe(0);
    expect(result.validCount).toBe(100);
  });

  it("영상 1개인 날도 계산된다", () => {
    const result = aggregateViewing([video({ categoryId: GAME })]);

    expect(result.validCount).toBe(1);
    expect(result.chartCount).toBe(1);
    expect(result.countDistribution).toEqual({ 게임: 1 });
  });

  it("영상이 없으면 빈 분포와 0, 시청 시간 가중 다양성은 null이다", () => {
    const result = aggregateViewing([]);

    expect(result.validCount).toBe(0);
    expect(result.countDistribution).toEqual({});
    expect(result.timeDistribution).toEqual({});
    expect(result.entropy).toBe(0);
    expect(result.weightedEntropy).toBeNull();
  });

  // 분석용 entropy는 사전등록 정의 — 시청 시간을 모르는 유효 영상도 영상 수 분포에 넣는다
  it("분석용 entropy는 시청 시간을 모르는 유효 영상도 포함하고, 화면용 분포는 포함하지 않는다", () => {
    const result = aggregateViewing([
      video({ categoryId: MUSIC, watchedSeconds: 300 }),
      video({ categoryId: GAME, watchedSeconds: null }),
    ]);

    expect(result.countDistribution).toEqual({ 음악: 1 });
    expect(result.analysisDistribution).toEqual({ 음악: 0.5, 게임: 0.5 });
    expect(result.entropy).toBe(1); // 음악 50% · 게임 50%
    expect(result.weightedEntropy).toBe(0); // 시간을 아는 음악만
  });
});

describe("aggregateViewingByDay — 영상을 본 시각(KST) 기준 날짜별 집계", () => {
  it("자정을 기준으로 KST 날짜별로 나눈다", () => {
    const result = aggregateViewingByDay([
      video({ categoryId: MUSIC, watchedAt: "2026-10-15T14:59:00Z" }), // KST 10/15 23:59
      video({ categoryId: GAME, watchedAt: "2026-10-15T15:01:00Z" }), // KST 10/16 00:01
      video({ categoryId: GAME, watchedAt: "2026-10-16T03:00:00Z" }), // KST 10/16 12:00
    ]);

    expect(result.map((d) => d.date)).toEqual(["2026-10-15", "2026-10-16"]);
    expect(result[0].countDistribution).toEqual({ 음악: 1 });
    expect(result[1].validCount).toBe(2);
    expect(result[1].countDistribution).toEqual({ 게임: 1 });
  });

  it("오프셋 표기가 섞여도 절대 시각으로 날짜를 정한다", () => {
    const result = aggregateViewingByDay([
      video({ categoryId: MUSIC, watchedAt: "2026-10-16T00:30:00+09:00" }),
      video({ categoryId: GAME, watchedAt: "2026-10-15T15:30:00Z" }), // = KST 10/16 00:30
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].date).toBe("2026-10-16");
  });

  it("본 시각이 없거나 파싱할 수 없는 기록은 날짜를 정할 수 없어 뺀다", () => {
    const result = aggregateViewingByDay([
      video({ categoryId: MUSIC, watchedAt: "2026-10-16T03:00:00Z" }),
      video({ categoryId: GAME, watchedAt: undefined }),
      video({ categoryId: GAME, watchedAt: "not-a-date" }),
    ]);

    expect(result.map((d) => d.date)).toEqual(["2026-10-16"]);

    expect(result).toHaveLength(1);
    expect(result[0].validCount).toBe(1);
  });
});

describe("aggregateViewing — 시청 시간이 확인된 유효 영상 수", () => {
  it("시청 시간을 아직 모르는 영상은 빼고, 분야를 못 가져온 영상은 센다", () => {
    const result = aggregateViewing([
      video({}),
      video({ categoryId: null }),
      video({ categoryId: GAME, watchedSeconds: null }),
      short({}),
    ]);

    expect(result.validCount).toBe(3);
    expect(result.confirmedCount).toBe(2);
  });
});

describe("aggregateViewing — 민감도 분석용 측정 정의 옵션", () => {
  const entries = [
    video({
      eventId: "a",
      categoryId: MUSIC,
      durationSeconds: 100,
      watchedSeconds: 400,
    }), // 길이보다 오래 봄
    video({
      eventId: "b",
      categoryId: SPORTS,
      durationSeconds: 600,
      watchedSeconds: 100,
    }),
    video({
      eventId: "c",
      categoryId: GAME,
      durationSeconds: 100,
      watchedSeconds: 20,
    }), // 20%
    video({
      eventId: "d",
      categoryId: GAME,
      durationSeconds: 100,
      watchedSeconds: null,
    }),
    short({ eventId: "e" }),
  ];

  it("옵션이 없으면 기본값을 직접 넘긴 것과 결과가 완전히 같다", () => {
    const base = aggregateViewing(entries);
    expect(aggregateViewing(entries, {})).toEqual(base);
    expect(
      aggregateViewing(entries, {
        capWatchSeconds: true,
        minRelativeRatio: 0.25,
      }),
    ).toEqual(base);
  });

  it("capWatchSeconds: false면 영상 길이로 자르지 않은 시청 시간으로 가중한다", () => {
    const capped = aggregateViewing(entries);
    const uncapped = aggregateViewing(entries, { capWatchSeconds: false });
    // 상한 적용: 음악 100초 vs 스포츠 100초 / 상한 없음: 음악 400초 vs 스포츠 100초
    expect(capped.weightedDistribution).toEqual({ 음악: 0.5, 스포츠: 0.5 });
    expect(uncapped.weightedDistribution).toEqual({ 음악: 0.8, 스포츠: 0.2 });
    expect(uncapped.weightedEntropy).toBeLessThan(capped.weightedEntropy);
    expect(uncapped.validCount).toBe(capped.validCount);
  });

  it("minRelativeRatio를 낮추면 짧게 본 영상이 유효 시청으로 들어온다", () => {
    expect(aggregateViewing(entries).validCount).toBe(3); // a, b, d
    const loose = aggregateViewing(entries, { minRelativeRatio: 0.1 });
    expect(loose.validCount).toBe(4); // c(20%) 추가
    expect(loose.weightedDistribution).toHaveProperty("게임");
    expect(
      aggregateViewing(entries, { minRelativeRatio: 0.5 }).validCount,
    ).toBe(3);
  });
});

describe("aggregateViewing — 백그라운드 전환 기록의 시간 상한", () => {
  const HOUR = 3600;
  const bg = (props) => ({ ...video(props), wasBackgrounded: 1 });
  const screen = (props) => ({ ...video(props), wasBackgrounded: 0 });
  // 백그라운드 게임 10시간(길이 7시간) + 화면 음악 1시간
  const leftPlaying = () => [
    bg({
      eventId: "g",
      categoryId: GAME,
      durationSeconds: 7 * HOUR,
      watchedSeconds: 10 * HOUR,
    }),
    screen({
      eventId: "m",
      categoryId: MUSIC,
      durationSeconds: 2 * HOUR,
      watchedSeconds: 1 * HOUR,
    }),
  ];

  it("cappedWatchSeconds는 세 번째 인자를 주면 그 값으로도 자르고, 주지 않으면 영상 길이로만 자른다", () => {
    expect(cappedWatchSeconds(10 * HOUR, 7 * HOUR, 3 * HOUR)).toBe(3 * HOUR);
    expect(cappedWatchSeconds(2.5 * HOUR, 2 * HOUR, 3 * HOUR)).toBe(2 * HOUR);
    expect(cappedWatchSeconds(5 * HOUR, null, 3 * HOUR)).toBe(3 * HOUR);
    expect(cappedWatchSeconds(5 * HOUR, null)).toBe(5 * HOUR);
    expect(cappedWatchSeconds(null, 100, 3 * HOUR)).toBeNull();
  });

  it("백그라운드 전환 기록은 시청 시간을 영상 길이와 3시간 중 작은 값으로 자른다", () => {
    const result = aggregateViewing(leftPlaying());

    // 게임 3시간 : 음악 1시간
    expect(result.chartSeconds).toBe(4 * HOUR);
    expect(result.timeDistribution).toEqual({ 게임: 0.75, 음악: 0.25 });
    expect(result.weightedDistribution).toEqual({ 게임: 0.75, 음악: 0.25 });
  });

  it("영상 길이를 몰라도 백그라운드 전환 기록은 3시간으로 자른다", () => {
    const result = aggregateViewing([
      bg({ categoryId: GAME, durationSeconds: null, watchedSeconds: 5 * HOUR }),
    ]);

    expect(result.chartSeconds).toBe(3 * HOUR);
  });

  it("3시간보다 짧은 백그라운드 전환 기록은 영상 길이로만 자른다", () => {
    const result = aggregateViewing([
      bg({ durationSeconds: 2 * HOUR, watchedSeconds: 2.5 * HOUR }),
    ]);

    expect(result.chartSeconds).toBe(2 * HOUR);
  });

  it("화면에 띄워 둔 기록과 백그라운드 여부를 모르는 기록은 3시간을 넘어도 영상 길이로만 자른다", () => {
    const long = { durationSeconds: 5 * HOUR, watchedSeconds: 4 * HOUR };
    const result = aggregateViewing([
      screen({ categoryId: GAME, ...long }),
      { ...video({ categoryId: MUSIC, ...long }), wasBackgrounded: null },
      video({ categoryId: SPORTS, ...long }), // 구버전 기록처럼 칸이 없음
    ]);

    expect(result.chartSeconds).toBe(12 * HOUR);
  });

  it("멈췄다 이어 본 기록은 합친 뒤 자른다 — 조각 하나만 백그라운드여도 합친 시청이 3시간을 넘지 않는다", () => {
    const result = aggregateViewing([
      screen({
        eventId: "e1",
        categoryId: GAME,
        durationSeconds: 6 * HOUR,
        watchedSeconds: 2 * HOUR,
        watchedAt: "2026-03-10T01:00:00Z",
      }),
      {
        ...bg({
          eventId: "e2",
          categoryId: GAME,
          durationSeconds: 6 * HOUR,
          watchedSeconds: 2 * HOUR,
          watchedAt: "2026-03-10T03:30:00Z",
        }),
        resumedFromEventId: "e1",
      },
    ]);

    expect(result.validCount).toBe(1);
    expect(result.chartSeconds).toBe(3 * HOUR);
  });

  it("상한은 시간 가중치에만 쓰이고, 유효 영상 수·영상 수 분포·entropy는 바뀌지 않는다", () => {
    const capped = aggregateViewing(leftPlaying());
    const asScreen = aggregateViewing(
      leftPlaying().map((e) => ({ ...e, wasBackgrounded: 0 })),
    );

    expect(capped.validCount).toBe(asScreen.validCount);
    expect(capped.countDistribution).toEqual(asScreen.countDistribution);
    expect(capped.entropy).toBe(asScreen.entropy);
    expect(capped.weightedEntropy).not.toBe(asScreen.weightedEntropy);
  });

  it("backgroundCapSeconds로 상한을 바꿀 수 있고, 0이면 백그라운드 전환 기록이 시간 가중치에서만 빠진다", () => {
    expect(
      aggregateViewing(leftPlaying(), { backgroundCapSeconds: 1 * HOUR })
        .weightedDistribution,
    ).toEqual({ 게임: 0.5, 음악: 0.5 });

    const zero = aggregateViewing(leftPlaying(), { backgroundCapSeconds: 0 });
    expect(zero.weightedDistribution).toEqual({ 음악: 1 });
    expect(zero.weightedEntropy).toBe(0);
    expect(zero.validCount).toBe(2);
    expect(zero.countDistribution).toEqual({ 게임: 0.5, 음악: 0.5 });
  });

  it("capWatchSeconds: false면 영상 길이 상한과 백그라운드 상한을 모두 끄고 기록된 시청 시간을 그대로 쓴다", () => {
    const raw = aggregateViewing(leftPlaying(), { capWatchSeconds: false });

    // 게임 10시간 : 음악 1시간
    expect(raw.chartSeconds).toBe(11 * HOUR);
  });

  it("옵션이 없으면 3시간 상한을 직접 넘긴 것과 결과가 완전히 같다", () => {
    expect(aggregateViewing(leftPlaying())).toEqual(
      aggregateViewing(leftPlaying(), {
        capWatchSeconds: true,
        backgroundCapSeconds: 3 * HOUR,
      }),
    );
  });
});

describe("aggregateViewing — 화면·리뷰의 시간 비중 퍼센트는 원래 비율에서 한 번만 반올림", () => {
  it("시간 분포는 반올림하지 않은 비율이라 정수 퍼센트가 원래 비율 기준이다(12.496% → 12%)", () => {
    // 0.001로 먼저 반올림하면 0.125 → 13%가 되어 합이 101%가 된다
    const result = aggregateViewing([
      video({
        categoryId: MUSIC,
        durationSeconds: 9000,
        watchedSeconds: 1249.6,
      }),
      video({
        categoryId: GAME,
        durationSeconds: 9000,
        watchedSeconds: 8750.4,
      }),
    ]);
    const percents = Object.fromEntries(
      Object.entries(result.timeDistribution).map(([name, p]) => [
        name,
        Math.round(p * 100),
      ]),
    );

    expect(result.timeDistribution.음악).toBeCloseTo(0.12496, 10);
    expect(percents).toEqual({ 음악: 12, 게임: 88 });
  });
});

describe("aggregateViewing — 엔트로피 정밀도", () => {
  it("엔트로피는 반올림 전 비율로 계산하고, 저장·화면용 분포는 반올림된 값 그대로다", () => {
    // 세 분야 같은 시간 → 원래 비율 1/3, 반올림 비율 0.333
    const entries = [
      video({ categoryId: MUSIC }),
      video({ categoryId: SPORTS }),
      video({ categoryId: GAME }),
    ];
    const result = aggregateViewing(entries);
    expect(result.analysisDistribution).toEqual({
      음악: 0.333,
      스포츠: 0.333,
      게임: 0.333,
    });
    expect(result.weightedDistribution).toEqual({
      음악: 0.333,
      스포츠: 0.333,
      게임: 0.333,
    });
    expect(result.entropy).toBeCloseTo(Math.log2(3), 12);
    expect(result.weightedEntropy).toBeCloseTo(Math.log2(3), 12);
    // 반올림 비율로 계산한 값(약 0.00014 작음)과 구별된다
    const fromRounded = -3 * (0.333 * Math.log2(0.333));
    expect(result.entropy).not.toBeCloseTo(fromRounded, 6);
  });
});

describe("mergeResumedWatches — 멈췄다 이어 본 기록을 한 시청으로 합친다", () => {
  // 같은 탭에서 10분 넘게 멈췄다가 다시 재생하면 기록이 나뉘고 뒤 기록이 앞 기록의 eventId를 가리킨다
  const resumed = (from, props) => ({
    ...video(props),
    resumedFromEventId: from,
  });

  it("같은 목록에서 이어진 두 기록은 1건으로 세고 시청 시간은 더한다", () => {
    const result = aggregateViewing([
      video({
        eventId: "e1",
        watchedSeconds: 300,
        watchedAt: "2026-03-10T01:00:00Z",
      }),
      {
        ...resumed("e1", { eventId: "e2", watchedSeconds: 180 }),
        watchedAt: "2026-03-10T01:20:00Z",
      },
    ]);

    expect(result.validCount).toBe(1);
    expect(result.chartSeconds).toBe(480);
  });

  it("조각마다는 잠깐 본 영상이어도 합쳐서 기준을 넘으면 유효 시청이다", () => {
    const result = aggregateViewing([
      video({
        eventId: "e1",
        watchedSeconds: 20,
        watchedAt: "2026-03-10T01:00:00Z",
      }),
      {
        ...resumed("e1", { eventId: "e2", watchedSeconds: 20 }),
        watchedAt: "2026-03-10T01:20:00Z",
      },
    ]);

    expect(result.validCount).toBe(1);
    expect(result.shortCount).toBe(0);
  });

  it("여러 번 이어진 사슬도 1건이고, 빠지는 사유는 맨 앞 기록의 eventId로 남는다", () => {
    const result = aggregateViewing([
      short({
        eventId: "e1",
        watchedSeconds: 3,
        watchedAt: "2026-03-10T01:00:00Z",
      }),
      {
        ...resumed("e1", { eventId: "e2", watchedSeconds: 3 }),
        watchedAt: "2026-03-10T01:20:00Z",
      },
      {
        ...resumed("e2", { eventId: "e3", watchedSeconds: 3 }),
        watchedAt: "2026-03-10T01:40:00Z",
      },
    ]);

    expect(result.shortCount).toBe(1);
    expect(result.excluded).toEqual([{ eventId: "e1", reason: "short" }]);
  });

  it("연결 없이 같은 영상을 다시 본 기록은 지금처럼 따로 센다", () => {
    const result = aggregateViewing([
      video({ eventId: "e1" }),
      video({ eventId: "e2" }),
    ]);
    expect(result.validCount).toBe(2);
  });

  it("앞 기록이 목록에 없으면(다른 날) 그 기록부터 따로 세고, 그 뒤 기록과는 합친다", () => {
    const result = aggregateViewing([
      {
        ...resumed("yesterday", { eventId: "e2", watchedSeconds: 60 }),
        watchedAt: "2026-03-10T01:00:00Z",
      },
      {
        ...resumed("e2", { eventId: "e3", watchedSeconds: 60 }),
        watchedAt: "2026-03-10T01:20:00Z",
      },
    ]);
    expect(result.validCount).toBe(1);
    expect(result.chartSeconds).toBe(120);
  });

  it("날짜별 집계에서 자정을 넘겨 이어 본 시청은 날마다 1건이다", () => {
    const days = aggregateViewingByDay([
      video({
        eventId: "e1",
        watchedSeconds: 300,
        watchedAt: "2026-03-10T14:50:00Z",
      }), // 23:50 KST
      {
        ...resumed("e1", { eventId: "e2", watchedSeconds: 200 }),
        watchedAt: "2026-03-10T15:05:00Z",
      }, // 다음 날 00:05 KST
    ]);
    expect(days.map((d) => [d.date, d.validCount, d.chartSeconds])).toEqual([
      ["2026-03-10", 1, 300],
      ["2026-03-11", 1, 200],
    ]);
  });
});

describe("mergeResumedWatches — 합친 시청의 속성", () => {
  const first = {
    eventId: "e1",
    videoId: "v1",
    watchedAt: "2026-03-10T01:00:00Z",
    watchedSeconds: 300,
    referrerType: "direct_search",
    relatedTrigger: null,
    wasBackgrounded: 0,
    playbackRate: 1,
  };
  const next = {
    eventId: "e2",
    videoId: "v1",
    watchedAt: "2026-03-10T01:20:00Z",
    watchedSeconds: 100,
    resumedFromEventId: "e1",
    referrerType: "unknown",
    relatedTrigger: null,
    wasBackgrounded: 1,
    playbackRate: 1.5,
  };

  it("맨 앞 기록의 eventId·본 시각·유입 경로를 쓰고, 백그라운드는 하나라도 1이면 1, 배속은 마지막 값이다", () => {
    // 입력 순서가 시각 순이 아니어도 맨 앞은 먼저 본 기록이다
    expect(mergeResumedWatches([next, first])).toEqual([
      {
        ...first,
        watchedSeconds: 400,
        wasBackgrounded: 1,
        playbackRate: 1.5,
      },
    ]);
  });

  it("시청 시간은 아는 값만 더하고, 모두 모르면 null이다", () => {
    expect(
      mergeResumedWatches([{ ...first, watchedSeconds: null }, next]),
    ).toEqual([
      expect.objectContaining({ eventId: "e1", watchedSeconds: 100 }),
    ]);
    expect(
      mergeResumedWatches([
        { ...first, watchedSeconds: null },
        { ...next, watchedSeconds: null },
      ]),
    ).toEqual([
      expect.objectContaining({ eventId: "e1", watchedSeconds: null }),
    ]);
  });

  it("이어 보는 중이라 모르는 조각이 있으면, 아는 합이 유효 시청 기준을 넘을 때만 그 합을 쓰고 아니면 모름으로 둔다", () => {
    const watching = { ...next, watchedSeconds: null };
    const merged = (seconds, durationSeconds, options) =>
      mergeResumedWatches(
        [{ ...first, durationSeconds, watchedSeconds: seconds }, watching],
        options,
      )[0].watchedSeconds;

    expect(merged(40, 600)).toBe(40);
    // 20초는 잠깐 본 영상이지만 아직 보는 중이라 판정하지 않는다
    expect(merged(20, 600)).toBeNull();
    // 60초 영상의 20초(33%)는 기본 상대 기준(25%)은 넘고, 넘겨받은 50% 기준은 못 넘는다
    expect(merged(20, 60)).toBe(20);
    expect(merged(20, 60, { minRelativeRatio: 0.5 })).toBeNull();
  });

  it("앞 조각 20초를 보고 다시 재생 중인 영상은 잠깐 본 영상이 아니라 시간을 모르는 유효 영상으로 센다", () => {
    const result = aggregateViewing([
      video({
        eventId: "e1",
        watchedSeconds: 20,
        watchedAt: "2026-03-10T01:00:00Z",
      }),
      {
        ...video({ eventId: "e2", watchedSeconds: null }),
        watchedAt: "2026-03-10T01:20:00Z",
        resumedFromEventId: "e1",
      },
    ]);

    expect(result.shortCount).toBe(0);
    expect(result.validCount).toBe(1);
    expect(result.pendingTimeCount).toBe(1);
  });

  it("연결이 순환해도(비정상 값) 멈추고 한 묶음으로 합친다", () => {
    const merged = mergeResumedWatches([
      { ...first, resumedFromEventId: "e2" },
      next,
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].watchedSeconds).toBe(400);
  });

  it("연결된 기록이 없으면 받은 목록을 그대로 돌려준다", () => {
    const entries = [first, { ...next, resumedFromEventId: null }];
    expect(mergeResumedWatches(entries)).toBe(entries);
  });
});

describe("reviewInputSnapshot — 리뷰 이력에 남기는 입력 스냅샷", () => {
  const at = (minute) => `2026-03-10T01:${String(minute).padStart(2, "0")}:00Z`;

  it("기록마다 나중에 바뀔 수 있는 집계 입력과 그 시청의 판정을 담고, 제목·본 시각 등은 담지 않는다", () => {
    const entries = [
      {
        ...video({ eventId: "e1", watchedAt: at(0) }),
        title: "음악 영상",
        sessionId: "s1",
        wasBackgrounded: 0,
      },
      short({ eventId: "e2", watchedAt: at(10) }),
      video({ eventId: "e3", categoryId: null, watchedAt: at(20) }),
      video({ eventId: "e4", watchedSeconds: null, watchedAt: at(30) }),
    ];

    expect(reviewInputSnapshot(entries)).toEqual([
      {
        eventId: "e1",
        resumedFromEventId: null,
        watchedSeconds: 300,
        wasBackgrounded: 0,
        categoryId: MUSIC,
        durationSeconds: 600,
        reason: null,
      },
      {
        eventId: "e2",
        resumedFromEventId: null,
        watchedSeconds: 5,
        wasBackgrounded: null,
        categoryId: MUSIC,
        durationSeconds: 600,
        reason: EXCLUDED_REASONS.SHORT,
      },
      {
        eventId: "e3",
        resumedFromEventId: null,
        watchedSeconds: 300,
        wasBackgrounded: null,
        categoryId: null,
        durationSeconds: 600,
        reason: EXCLUDED_REASONS.UNCATEGORIZED,
      },
      {
        eventId: "e4",
        resumedFromEventId: null,
        watchedSeconds: null,
        wasBackgrounded: null,
        categoryId: MUSIC,
        durationSeconds: 600,
        reason: EXCLUDED_REASONS.PENDING_TIME,
      },
    ]);
  });

  it("이어 본 기록은 묶음 전체의 판정을 조각마다 똑같이 적는다", () => {
    const snapshot = reviewInputSnapshot([
      // 20초 + 20초 → 합쳐서 유효
      video({ eventId: "a1", watchedSeconds: 20, watchedAt: at(0) }),
      {
        ...video({ eventId: "a2", watchedSeconds: 20, watchedAt: at(20) }),
        resumedFromEventId: "a1",
      },
      // 3초 + 3초 → 합쳐도 잠깐 봄
      short({ eventId: "b1", watchedSeconds: 3, watchedAt: at(30) }),
      {
        ...short({ eventId: "b2", watchedSeconds: 3, watchedAt: at(50) }),
        resumedFromEventId: "b1",
      },
    ]);

    expect(snapshot.map((s) => [s.eventId, s.reason])).toEqual([
      ["a1", null],
      ["a2", null],
      ["b1", EXCLUDED_REASONS.SHORT],
      ["b2", EXCLUDED_REASONS.SHORT],
    ]);
    expect(snapshot[1].resumedFromEventId).toBe("a1");
  });

  it("스냅샷을 그대로 aggregateViewing에 넣으면 원래 기록과 같은 집계가 나온다", () => {
    const HOUR = 3600;
    const entries = [
      video({ eventId: "m1", watchedAt: at(0) }),
      // 백그라운드 10시간(길이 7시간) — 3시간 상한
      {
        ...video({
          eventId: "g1",
          categoryId: GAME,
          durationSeconds: 7 * HOUR,
          watchedSeconds: 10 * HOUR,
          watchedAt: at(10),
        }),
        wasBackgrounded: 1,
      },
      short({ eventId: "s1", categoryId: SPORTS, watchedAt: at(20) }),
      video({ eventId: "u1", categoryId: null, watchedAt: at(30) }),
      video({ eventId: "r1", watchedSeconds: 20, watchedAt: at(40) }),
      {
        ...video({ eventId: "r2", watchedSeconds: 20, watchedAt: at(50) }),
        resumedFromEventId: "r1",
      },
    ];

    expect(aggregateViewing(reviewInputSnapshot(entries))).toEqual(
      aggregateViewing(entries),
    );
  });
});
