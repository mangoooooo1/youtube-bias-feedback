// 원본 영상 기록(video_events + video_metadata)을 유효 시청·시청 시간 기준으로 집계한다.
//
// 세션 단위로 이미 계산된 비율을 다시 합치지 않고 영상 기록에서 직접 계산한다.
// 세션 분포를 전체 영상 수로 병합하면 유효 영상 비율이 다른 세션끼리 가중치가 틀어진다
//
// 화면용 값과 분석용 값을 분리한다.
// - 화면(도넛 두 개): 시청 시간을 알고 + 카테고리가 있는 유효 영상만. 두 도넛이 같은 영상
//   묶음을 그려야 시청 시간·영상 개수 비교가 성립한다.
// - 분석(entropy·weightedEntropy): 시청 시간을 모르는 영상도 유효로 세고 (entropy), 시청 시간은 영상 길이로 상한을 둔다(weightedEntropy).
// 시간 가중치는 화면·리뷰·분석 모두 watchSecondsOf 하나로 정한다(백그라운드 전환 기록은 3시간 상한도 둔다).
const {
  isValidWatch,
  calculateDistribution,
  calculateWeightedDistribution,
  calculateEntropy,
} = require("./category-diversity");
const { kstDateStr } = require("./period-boundaries");

const EXCLUDED_REASONS = {
  SHORT: "short", // 잠깐 봄
  UNCATEGORIZED: "uncategorized", // 유효 시청이지만 카테고리를 못 가져옴
  PENDING_TIME: "pending_time", // 유효 시청이지만 시청 시간을 아직 모름(대부분 보고 있는 영상)
};

// 백그라운드 전환 기록(wasBackgrounded = 1)의 시간 기여 상한. 틀어 두고 자리를 비운 재생이 시간 가중치를 차지하지 않게 한다
const BACKGROUND_WATCH_CAP_SECONDS = 3 * 60 * 60;

/**
 * 영상 하나의 시청 시간을 그 영상 길이로 자른다. 길이를 모르면 길이로는 자르지 않는다.
 * extraCapSeconds를 주면 그 값으로도 자른다.
 */
function cappedWatchSeconds(watchedSeconds, durationSeconds, extraCapSeconds) {
  if (watchedSeconds == null) return null;
  let seconds = watchedSeconds;
  if (durationSeconds && durationSeconds > 0) {
    seconds = Math.min(seconds, durationSeconds);
  }
  if (extraCapSeconds != null) seconds = Math.min(seconds, extraCapSeconds);
  return seconds;
}

/**
 * 집계에 쓰는 영상 하나의 시청 시간. 백그라운드 전환 기록이면 backgroundCapSeconds로도 자르고,
 * 백그라운드 여부를 모르면(NULL) 화면에 띄운 기록처럼 길이로만 자른다. capWatchSeconds가 false면 기록된 값 그대로다.
 * 이어 본 기록은 합친 뒤에 넘긴다(합친 시청 전체에 상한을 둔다).
 * @param {{watchedSeconds: number|null, durationSeconds: number|null, wasBackgrounded?: number|null}} entry
 * @param {{capWatchSeconds?: boolean, backgroundCapSeconds?: number}} [options]
 */
function watchSecondsOf(
  entry,
  {
    capWatchSeconds = true,
    backgroundCapSeconds = BACKGROUND_WATCH_CAP_SECONDS,
  } = {},
) {
  if (!capWatchSeconds) return entry.watchedSeconds;
  return cappedWatchSeconds(
    entry.watchedSeconds,
    entry.durationSeconds,
    entry.wasBackgrounded === 1 ? backgroundCapSeconds : null,
  );
}

function watchedAtMs(entry) {
  const ms = Date.parse(entry.watchedAt);
  return Number.isFinite(ms) ? ms : Infinity;
}

/** 이어진 기록 묶음을 맨 앞 기록의 속성을 가진 한 시청으로 만든다. */
function mergeWatchGroup(group, options) {
  if (group.length === 1) return group[0];
  const ordered = [...group].sort((a, b) => watchedAtMs(a) - watchedAtMs(b));
  const [first] = ordered;
  const known = ordered.filter((e) => e.watchedSeconds != null);
  const knownSeconds = known.reduce((sum, e) => sum + e.watchedSeconds, 0);
  // 모르는 조각이 있으면 아는 합은 최소값이다. 그것만으로 유효하지 않으면 보는 중인 영상처럼 모름으로 둔다
  const settled =
    known.length === ordered.length ||
    (known.length > 0 &&
      isValidWatch(
        {
          watchedSeconds: knownSeconds,
          durationSeconds: first.durationSeconds,
        },
        options,
      ));
  const flags = ordered.map((e) => e.wasBackgrounded).filter((v) => v != null);
  const rates = ordered.filter((e) => e.playbackRate != null);
  return {
    ...first,
    watchedSeconds: settled ? knownSeconds : null,
    wasBackgrounded:
      flags.length > 0 ? (flags.includes(1) ? 1 : 0) : first.wasBackgrounded,
    playbackRate:
      rates.length > 0 ? rates.at(-1).playbackRate : first.playbackRate,
  };
}

/**
 * 같은 목록 안에서 resumedFromEventId로 이어진 기록을 한 시청으로 합친다.
 * 같은 탭에서 10분 넘게 멈췄다가 다시 재생해 나뉜 기록이라 영상 수·유효 시청 판정은 합친 시청 하나로 한다.
 * - 맨 앞 기록의 eventId·본 시각·카테고리·유입 경로를 쓴다
 * - 시청 시간은 아는 값을 더한다. 모르는 조각이 있는데 아는 합만으로 유효 시청이 아니면 null(모름)이다
 * - 백그라운드는 하나라도 1이면 1, 배속은 마지막으로 관측된 값이다
 * 앞 기록이 목록에 없으면(다른 날 등) 그 기록부터 따로 센다. 연결이 순환해도 한 묶음으로 끝난다.
 * @param {Array<object>} entries
 * @param {{minRelativeRatio?: number}} [options] - 유효 시청 기준(isValidWatch 옵션)
 * @returns {Array<object>} 묶음의 첫 기록이 나온 순서
 */
function mergeResumedWatches(entries, options) {
  if (!entries.some((e) => e.resumedFromEventId)) return entries;
  return groupResumedIndexes(entries).map((group) =>
    mergeWatchGroup(
      group.map((i) => entries[i]),
      options,
    ),
  );
}

/** resumedFromEventId로 이어진 기록의 위치 묶음. 묶음의 첫 기록이 나온 순서다 */
function groupResumedIndexes(entries) {
  const indexById = new Map();
  entries.forEach((e, i) => {
    if (e.eventId) indexById.set(e.eventId, i);
  });
  const parent = entries.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  entries.forEach((e, i) => {
    const j = e.resumedFromEventId
      ? indexById.get(e.resumedFromEventId)
      : undefined;
    if (j !== undefined) parent[find(i)] = find(j);
  });
  const groups = new Map();
  entries.forEach((_, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(i);
  });
  return [...groups.values()];
}

/**
 * 그래프에서 빠지는 사유. 그래프에 들어가면 null.
 * 카테고리 없음을 시청 시간 모름보다 먼저 본다 — 시청 시간은 나중에 채워지지만 카테고리는 대개 그렇지 않다.
 */
function excludedReason(entry, minRelativeRatio) {
  if (!isValidWatch(entry, { minRelativeRatio })) return EXCLUDED_REASONS.SHORT;
  if (entry.categoryId == null) return EXCLUDED_REASONS.UNCATEGORIZED;
  if (entry.watchedSeconds == null) return EXCLUDED_REASONS.PENDING_TIME;
  return null;
}

/**
 * @param {Array<{eventId?: string, categoryId: number|null, durationSeconds: number|null,
 *   watchedSeconds: number|null, watchedAt?: string, resumedFromEventId?: string|null,
 *   wasBackgrounded?: number|null}>} entries
 *   - 영상 기록(재시청은 별도 항목, 멈췄다 이어 본 기록은 mergeResumedWatches로 합친다)
 * @param {{capWatchSeconds?: boolean, backgroundCapSeconds?: number, minRelativeRatio?: number}} [options]
 *   민감도 분석용. 시청 시간 상한 적용 여부(기본 true, false면 두 상한 모두 끔), 백그라운드 전환 기록 상한
 *   (기본 3시간, 0이면 시간 가중치에서 빠짐), 유효 시청 상대 기준(기본 isValidWatch 값). 화면·리뷰는 넘기지 않는다
 * @returns {object} 집계 결과 — 필드 설명은 본문 주석 참고
 */
function aggregateViewing(
  entries,
  {
    capWatchSeconds = true,
    backgroundCapSeconds = BACKGROUND_WATCH_CAP_SECONDS,
    minRelativeRatio,
  } = {},
) {
  const withReason = mergeResumedWatches(entries, { minRelativeRatio }).map(
    (e) => ({
      ...e,
      reason: excludedReason(e, minRelativeRatio),
    }),
  );
  const valid = withReason.filter((e) => e.reason !== EXCLUDED_REASONS.SHORT);
  const chart = withReason.filter((e) => e.reason === null);
  const countOf = (reason) =>
    withReason.filter((e) => e.reason === reason).length;

  // 유효 시청 판정은 위에서 원래 시청 시간으로 했고, 상한은 시간 가중치에만 쓴다
  const capped = (e) =>
    watchSecondsOf(e, { capWatchSeconds, backgroundCapSeconds });
  const chartSeconds = chart.reduce((sum, e) => sum + capped(e), 0);

  // 분석용: 사전등록 정의. 상한 적용한 시청 시간이 양수인 영상이 없으면 null(기존 동작과 같음).
  const analysisWeighted = valid
    .filter((e) => e.categoryId != null && capped(e) > 0)
    .map((e) => ({ categoryId: e.categoryId, weight: capped(e) }));
  const weightedDistribution =
    analysisWeighted.length > 0
      ? calculateWeightedDistribution(analysisWeighted)
      : null;
  // 시청 시간을 모르는 유효 영상도 포함(화면용 countDistribution과 다름)
  const analysisDistribution = calculateDistribution(
    valid.map((e) => e.categoryId),
  );

  return {
    // 유효 시청 영상 수(카테고리 없는 영상, 시청 시간을 아직 모르는 영상 포함)
    validCount: valid.length,
    // 시청 시간이 확인된 유효 영상 수(카테고리 없는 영상 포함)
    confirmedCount: valid.filter((e) => e.watchedSeconds != null).length,
    shortCount: countOf(EXCLUDED_REASONS.SHORT),
    uncategorizedCount: countOf(EXCLUDED_REASONS.UNCATEGORIZED),
    pendingTimeCount: countOf(EXCLUDED_REASONS.PENDING_TIME),
    // 도넛 두 개가 함께 쓰는 대상
    chartCount: chart.length,
    chartSeconds,
    countDistribution: calculateDistribution(chart.map((e) => e.categoryId)),
    // 원래 비율. 화면·리뷰가 정수 %로 한 번만 반올림한다(먼저 0.001로 자르면 1%p 어긋난다)
    timeDistribution: calculateWeightedDistribution(
      chart.map((e) => ({ categoryId: e.categoryId, weight: capped(e) })),
      { round: false },
    ),
    // 분석·저장용. 엔트로피는 반올림 전 비율로 계산한다
    analysisDistribution,
    entropy: calculateEntropy(
      calculateDistribution(
        valid.map((e) => e.categoryId),
        { round: false },
      ),
    ),
    weightedDistribution,
    weightedEntropy:
      weightedDistribution != null
        ? calculateEntropy(
            calculateWeightedDistribution(analysisWeighted, { round: false }),
          )
        : null,
    // 화면의 "오늘 시청한 영상" 목록 표시용
    excluded: withReason
      .filter((e) => e.reason !== null)
      .map((e) => ({ eventId: e.eventId ?? null, reason: e.reason })),
  };
}

/**
 * 리뷰 이력에 남기는 입력 스냅샷. 기록마다 나중에 바뀔 수 있는 집계 입력과 그 기록이 속한 시청의 판정(reason)을 담는다.
 * 판정은 aggregateViewing과 같다(null이면 비중에 들어감, 이어 본 조각은 묶음의 판정). 제목·본 시각은 담지 않는다.
 * 받은 순서(본 시각 순) 그대로 aggregateViewing에 넣으면 같은 집계가 나온다.
 * @param {Array<object>} entries - aggregateViewing에 넣은 영상 기록
 */
function reviewInputSnapshot(entries) {
  const reasons = [];
  for (const group of groupResumedIndexes(entries)) {
    const reason = excludedReason(
      mergeWatchGroup(group.map((i) => entries[i])),
    );
    for (const i of group) reasons[i] = reason;
  }
  return entries.map((e, i) => ({
    eventId: e.eventId ?? null,
    resumedFromEventId: e.resumedFromEventId ?? null,
    watchedSeconds: e.watchedSeconds ?? null,
    wasBackgrounded: e.wasBackgrounded ?? null,
    categoryId: e.categoryId ?? null,
    durationSeconds: e.durationSeconds ?? null,
    reason: reasons[i],
  }));
}

/**
 * 영상을 본 시각(KST 날짜) 기준으로 나눠 날짜별로 aggregateViewing을 계산한다.
 * @returns {Array<object>} 날짜 오름차순, 각 항목은 { date, ...aggregateViewing }
 */
function aggregateViewingByDay(entries) {
  const byDate = new Map();
  for (const e of entries) {
    // 빈 값·파싱할 수 없는 값은 날짜를 정할 수 없어 뺀다.
    const ms = Date.parse(e.watchedAt);
    if (!Number.isFinite(ms)) continue;
    const date = kstDateStr(new Date(ms));
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(e);
  }
  return [...byDate.keys()]
    .sort()
    .map((date) => ({ date, ...aggregateViewing(byDate.get(date)) }));
}

module.exports = {
  EXCLUDED_REASONS,
  BACKGROUND_WATCH_CAP_SECONDS,
  cappedWatchSeconds,
  watchSecondsOf,
  mergeResumedWatches,
  aggregateViewing,
  aggregateViewingByDay,
  reviewInputSnapshot,
};
