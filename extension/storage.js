let queue = Promise.resolve();

/**
 * 저장 작업을 한 줄로 세운다. 실패는 부른 쪽에만 돌려주고 다음 작업은 그대로 실행한다.
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueue(task) {
  const run = queue.then(task);
  // 앞 작업이 실패해도 다음 작업은 실행되도록 실패를 삼킨 Promise를 줄 끝으로 둔다
  queue = run.catch(() => {});
  return run;
}

// 마지막 시청(영상 기록·재생 중 체크포인트) 후 이 시간 동안 새 시청이 없으면 세션이 끝난 것으로 본다.
// background.js의 종료 판정과 content.js의 새 세션 판정이 같은 값을 쓴다
export const SESSION_TIMEOUT_MS = 10 * 60 * 1000;

// 탭 번호를 모르는 기록에서 같은 영상이 이 값 안에 다시 감지되면 "같은 시청"으로 보고 합친다.
// 10초는 비동기 storage 왕복 시간차보다는 넉넉하고, 사람이 같은 영상을 일부러 다시 재생하는 데 걸리는 시간보다는 짧게 잡은 값이다.
const NEAR_SIMULTANEOUS_MS = 10000;

/**
 * 영상·탭별 기록을 찾는 키. 같은 탭의 새 기록은 새로고침·이어 쓰기 검사를 거친 실제 이동이다.
 * 탭 번호가 없는 기록(업데이트 전 기록, 탭 번호 조회 실패)은 같은 탭을 알 수 없어 null이다.
 */
function tabVideoKey(v) {
  return Number.isInteger(v.tabId) ? `${v.videoId}\n${v.tabId}` : null;
}

/**
 * NEAR_SIMULTANEOUS_MS 이내에 같은 videoId가 다시 나오면 같은 시청으로 보고 합친다. 합치는 것은 탭 번호를 모르는 기록과의 중복뿐이다.
 * 탭 번호가 있는 기록은 이 시간 안에 탭 번호가 있는 같은 영상 기록이 앞에 있으면, 사이에 탭 번호 없는 기록이 끼어도 남긴다.
 * 다른 탭이 따로 연 시청은 탭마다 기록하고 시청 시간도 탭마다 잰다.
 * 같은 탭이 이 시간 안에 같은 영상을 기록한 적이 있으면(A → B → 뒤로 가기 A) 새 시청으로 남긴다.
 * 이미 닫힌 세션에 남은 기록은 다시 판정하지 않는다. 지워진 기록이 목록에 없어 다시 판정하면 결과가 달라진다.
 * @param {Array<{videoId: string, watchedAt: string, tabId?: number|null, eventId?: string}>} videos - watchedAt 오름차순으로 정렬된 목록
 * @param {Set<string>} [keptEventIds] - 판정 없이 남길 기록의 eventId
 * @returns {Array} 중복 제거된 목록
 */
function dedupeNearSimultaneous(videos, keptEventIds = new Set()) {
  const lastSeenAt = new Map(); // videoId -> 탭과 관계없이 직전에 나온 같은 영상의 ms
  const lastSeenWithTabAt = new Map(); // videoId -> 탭 번호가 있는 직전 같은 영상 기록의 ms
  const lastSeenInTabAt = new Map(); // 영상·탭 키 -> 그 탭이 직전에 기록한 같은 영상의 ms
  const result = [];
  for (const v of videos) {
    const t = new Date(v.watchedAt).getTime();
    const prev = lastSeenAt.get(v.videoId);
    const tabKey = tabVideoKey(v);
    const prevInTab = tabKey ? lastSeenInTabAt.get(tabKey) : undefined;
    const prevWithTab = tabKey ? lastSeenWithTabAt.get(v.videoId) : undefined;
    // 건너뛴 기록도 직전 값으로 남겨, 임계값 안에서 이어지는 여러 건을 전부 하나로 묶는다
    lastSeenAt.set(v.videoId, t);
    if (tabKey) {
      lastSeenInTabAt.set(tabKey, t);
      lastSeenWithTabAt.set(v.videoId, t);
    }
    const rewatchedInTab =
      prevInTab !== undefined && t - prevInTab <= NEAR_SIMULTANEOUS_MS;
    // 지워진 탭 번호 없는 기록이 바로 앞에 있어도 탭 번호가 있는 기록끼리 비교한다
    const knownTabNearby =
      prevWithTab !== undefined && t - prevWithTab <= NEAR_SIMULTANEOUS_MS;
    if (
      !keptEventIds.has(v.eventId) &&
      !rewatchedInTab &&
      !knownTabNearby &&
      prev !== undefined &&
      t - prev <= NEAR_SIMULTANEOUS_MS
    ) {
      continue;
    }
    result.push(v);
  }
  return result;
}

/**
 * 진행 중인 세션을 읽는다.
 * @returns {Promise<object|null>}
 */
export async function getCurrentSession() {
  const { currentSession } = await chrome.storage.local.get("currentSession");
  return currentSession ?? null;
}

/**
 * 종료된 세션 전체를 읽는다.
 * @returns {Promise<object[]>}
 */
export async function getAllSessions() {
  const { sessions } = await chrome.storage.local.get("sessions");
  return sessions ?? [];
}

/**
 * 진행 중인 세션을 지운다.
 * @returns {Promise<void>}
 */
export async function clearCurrentSession() {
  await chrome.storage.local.set({ currentSession: null });
}

/**
 * 세션 종료를 큐에 직렬화해 실행한다(동시 호출 시 경합 방지).
 * @param {{minIdleMs?: number}} [options] - 주면 마지막 시청 후 이만큼 지나지 않았을 때 닫지 않는다
 * @returns {Promise<object[]>} 이번에 닫은 세션들(없으면 빈 배열)
 */
export function endSession(options = {}) {
  return enqueue(() => _endSession(options));
}

/**
 * 세션으로 아직 옮기지 않은 영상 기록(video__)이 남아 있는지.
 * @returns {Promise<boolean>}
 */
export async function hasOpenVideoRecords() {
  const all = await chrome.storage.local.get(null);
  return Object.keys(all).some((key) => key.startsWith("video__"));
}

/**
 * "video__<sessionId>__<uuid>" 형식의 키에서 sessionId를 뽑는다.
 * @param {string} videoKey
 * @returns {string}
 */
function sessionIdOf(videoKey) {
  return videoKey.slice("video__".length).split("__")[0];
}

/**
 * video__ 키-값 목록을 sessionId 기준으로 묶는다.
 * @param {Array<[string, object]>} videoEntries - chrome.storage.local의 [key, value] 목록
 * @returns {Map<string, object[]>} sessionId -> 그 세션의 videos 배열
 */
function groupVideosBySession(videoEntries) {
  const bySession = new Map();
  for (const [key, video] of videoEntries) {
    const sessionId = sessionIdOf(key);
    const list = bySession.get(sessionId) ?? [];
    list.push(video);
    bySession.set(sessionId, list);
  }
  return bySession;
}

/**
 * 세션 하나에 속한 video__ 항목들을 시간순 정렬·중복 제거해 최종 세션 객체로 만든다.
 * @param {string} sessionId
 * @param {object[]} videos - 이 세션의 video__ 항목들
 * @param {string|undefined} startTime - 없으면 첫 영상의 watchedAt을 쓴다
 * @param {string} endTime
 * @param {Set<string>} [keptEventIds] - 이미 닫힌 세션에 남은 기록의 eventId(다시 판정하지 않음)
 * @returns {object} { sessionId, startTime, endTime, videos }
 */
function buildClosedSession(
  sessionId,
  videos,
  startTime,
  endTime,
  keptEventIds,
) {
  videos.sort((a, b) => new Date(a.watchedAt) - new Date(b.watchedAt));
  // 마지막 방어선: 탭 번호를 모르는 기록은 모든 탭이 함께 쓰는 새로고침 검사가 탭 경합으로 드물게
  // 놓칠 수 있어, 짧은 시간 안에 다시 나온 같은 videoId를 하나로 합친다.
  const deduped = dedupeNearSimultaneous(videos, keptEventIds);
  // 한 세션은 한 참여자가 기록한다(content.js가 신원이 바뀌면 새 세션을 연다)
  const owner = deduped.find((v) => v.anonymousId)?.anonymousId;
  return {
    sessionId,
    startTime: startTime ?? deduped[0].watchedAt,
    endTime,
    // 이미 닫힌 세션에 합칠 때 원래 값을 지우지 않게 있을 때만 넣는다
    ...(owner && { anonymousId: owner }),
    // sent/eventId를 그대로 들고 간다 — 세션 종료로 video__ 키가 사라진 뒤에도
    // getUnsentVideoEvents()가 sessions[].videos에서 재시도 대상을 판단하고,
    // 재시도 시 같은 eventId로 보내야 서버가 중복을 걸러낸다.
    videos: deduped.map(
      ({
        videoId,
        title,
        watchedAt,
        sent,
        eventId,
        entryHost,
        entryPath,
        navigationTrigger,
        entryHasList,
        watchHasList,
        isShortsUrl,
        resumedFromEventId,
        watchedSeconds,
        playbackRate,
        wasBackgrounded,
        playedSeconds,
        watchStatsSent,
        watchStatsSource,
        checkpointAt,
        tabId,
        anonymousId,
      }) => ({
        videoId,
        title,
        watchedAt,
        sent,
        eventId,
        entryHost,
        entryPath,
        navigationTrigger,
        entryHasList,
        watchHasList,
        isShortsUrl,
        resumedFromEventId,
        // 시청시간 원시 데이터 — 세션이 닫혀 video__ 키가 이 배열로 옮겨간
        // 뒤에도 background.js가 재시도 큐·세션 전송(watchedSecondsList)에 쓸 수 있도록
        // 그대로 들고 간다.
        watchedSeconds,
        playbackRate,
        wasBackgrounded,
        playedSeconds,
        watchStatsSent,
        // 체크포인트로 대신 보낸 값인지 — 세션이 닫힌 뒤에도 더 새로운 체크포인트를 보낼 수 있게 함께 옮긴다
        watchStatsSource,
        checkpointAt,
        // 늦게 온 기록을 합칠 때 이 목록으로 중복 제거를 다시 하므로 함께 옮긴다
        tabId,
        // 재시도 큐가 다른 참여자의 기록을 보내지 않게 세션이 닫힌 뒤에도 남긴다
        anonymousId,
      }),
    ),
  };
}

/**
 * 세션 종료 시각 = 그 세션 마지막 시청 + SESSION_TIMEOUT_MS. 지금보다 늦지 않고 시작보다 이르지 않다.
 * 마지막 시청은 마지막 영상 기록이고, 현재 세션이면 재생 중 체크포인트가 남긴 마지막 시청 시각도 본다.
 * 닫는 순간을 쓰면 브라우저가 꺼져 알람이 늦게 돈 세션이 다시 연 날짜로 기록된다.
 * @param {object[]} videos - 그 세션의 영상 기록
 * @param {string|undefined} startTime
 * @param {number} nowMs
 * @param {number} [lastWatchedMs] - 현재 세션일 때만 넘기는 마지막 시청 시각
 * @returns {string} ISO 시각
 */
function sessionEndTime(videos, startTime, nowMs, lastWatchedMs) {
  const times = videos
    .map((v) => Date.parse(v.watchedAt))
    .filter(Number.isFinite);
  if (Number.isFinite(lastWatchedMs)) times.push(lastWatchedMs);
  if (times.length === 0) return new Date(nowMs).toISOString();
  let endMs = Math.min(nowMs, Math.max(...times) + SESSION_TIMEOUT_MS);
  const startMs = Date.parse(startTime);
  if (Number.isFinite(startMs)) endMs = Math.max(endMs, startMs);
  return new Date(endMs).toISOString();
}

/**
 * 같은 eventId면 뒤(남아 있던 video__ 키) 값을 쓴다. 키가 남아 있는 동안에는 모든 쓰기가 그 키로 가서 그쪽이 최신이다.
 * eventId가 없는 옛 기록은 모두 남긴다.
 */
function mergeVideos(existing, incoming) {
  const byEventId = new Map();
  const withoutEventId = [];
  for (const v of [...existing, ...incoming]) {
    if (v.eventId) byEventId.set(v.eventId, v);
    else withoutEventId.push(v);
  }
  return [...byEventId.values(), ...withoutEventId];
}

/**
 * 세션 영상 목록에서 멈췄다 이어 본 기록이 가리키는 앞 기록의 위치. 앞 기록이 이 세션에 없으면 null.
 * 앞 위치만 가리키게 만들어 순환 연결이 생기지 않는다. 서버는 이 위치로 이어진 기록을 한 시청으로 센다.
 * @param {Array<{eventId?: string, resumedFromEventId?: string|null}>} videos - 본 시각 순 세션 영상
 * @returns {(number|null)[]}
 */
export function resumedFromIndexes(videos) {
  const indexById = new Map();
  return videos.map((v, i) => {
    const from = v.resumedFromEventId
      ? indexById.get(v.resumedFromEventId)
      : undefined;
    if (v.eventId) indexById.set(v.eventId, i);
    return from ?? null;
  });
}

/**
 * 세션의 시청 수. 같은 세션 안에서 멈췄다 이어 본 기록은 하나로 센다.
 * @param {Array<object>} videos - 본 시각 순 세션 영상
 * @returns {number}
 */
export function sessionWatchCount(videos) {
  return resumedFromIndexes(videos).filter((i) => i === null).length;
}

/**
 * 이미 sessions[]에 있는 세션에 영상을 합친다. 시작 시각과 분석 결과 필드는 그대로 둔다.
 * 아직 보내지 않은 세션은 재시도 큐가 찾도록 전송 대기로 둔다.
 */
function mergeIntoSession(session, videos, nowMs, lastWatchedMs) {
  const existing = session.videos ?? [];
  const merged = mergeVideos(existing, videos);
  // eventId가 없는 옛 기록은 구분할 수 없어 예전처럼 다시 판정한다
  const keptEventIds = new Set(existing.map((v) => v.eventId).filter(Boolean));
  return {
    ...session,
    ...buildClosedSession(
      session.sessionId,
      merged,
      session.startTime,
      sessionEndTime(merged, session.startTime, nowMs, lastWatchedMs),
      keptEventIds,
    ),
    syncedToServer: session.syncedToServer ?? false,
  };
}

/**
 * 세션을 닫는 사이 탭이 새 세션을 시작했으면, 닫으며 비운 현재 세션을 그 세션으로 되돌릴 값을 만든다.
 * 열린 기록이 남았는데 현재 세션이 없으면 10분 종료 검사가 그 세션을 닫지 않는다.
 * @param {object} all - 세션을 옮긴 뒤 다시 읽은 저장소 전체
 * @param {Set<string>} closedSessionIds - 이번에 닫은 세션
 * @returns {object|null} 저장할 currentSession·lastRecordedVideo(되돌릴 것이 없으면 null)
 */
function sessionStartedWhileClosing(all, closedSessionIds) {
  if (all.currentSession) return null;
  const open = Object.entries(all).filter(
    ([key]) =>
      key.startsWith("video__") && !closedSessionIds.has(sessionIdOf(key)),
  );
  if (open.length === 0) return null;

  const watchedMs = ([, v]) => Date.parse(v?.watchedAt) || 0;
  const [latestKey, latest] = open.reduce((a, b) =>
    watchedMs(b) > watchedMs(a) ? b : a,
  );
  const sessionId = sessionIdOf(latestKey);
  const videos = open.filter(([key]) => sessionIdOf(key) === sessionId);
  const [, first] = videos.reduce((a, b) =>
    watchedMs(b) < watchedMs(a) ? b : a,
  );
  return {
    currentSession: {
      sessionId,
      startTime: first.watchedAt,
      videoCount: videos.length,
      ...(latest.anonymousId && { anonymousId: latest.anonymousId }),
    },
    lastRecordedVideo: {
      videoId: latest.videoId,
      sessionId,
      eventId: latest.eventId,
    },
  };
}

/**
 * content.js가 video__ 키로 흩어 기록한 영상들을 세션 단위로 모아 sessions[]로 옮긴다.
 * 이후 늦게 도착한 같은 세션의 video__ 키가 있으면 재확인해 병합까지 처리한다.
 * 저장과 삭제를 한 번에 할 수 없어, 중간에 끊겨도 다시 실행하면 같은 결과가 되게 한다 —
 * 이미 있는 세션이면 새로 붙이지 않고 합치고, 새로 닫은 세션은 옮기는 저장에서 바로 전송 대기로 둔다.
 * @returns {Promise<object[]>} 이번에 닫거나 합친 세션 중 아직 서버에 보내지 않은 것(없으면 빈 배열)
 */
async function _endSession({ minIdleMs } = {}) {
  const all = await chrome.storage.local.get(null);
  // 현재 세션 표시가 지워졌어도 남은 기록은 닫는다. 그 세션의 시작 시각은 첫 기록 시각으로 둔다
  const { currentSession, sessions } = all;

  const videoEntries = Object.entries(all).filter(([key]) =>
    key.startsWith("video__"),
  );
  if (videoEntries.length === 0) return [];

  // 탭은 새 기록과 마지막 시청 시각을 한 번에 쓴다. 판정 뒤 새 세션이 시작됐으면 여기서 걸러진다
  const nowMs = Date.now();
  const lastWatchedMs = Date.parse(all.lastWatchedAt);
  if (minIdleMs != null && nowMs - lastWatchedMs < minIdleMs) return [];

  // 마지막 시청 시각은 현재 세션의 것이다. 함께 닫히는 지난 세션은 자기 영상 기록으로만 정한다
  const lastWatchedOf = (sessionId) =>
    sessionId === currentSession?.sessionId ? lastWatchedMs : undefined;
  const bySession = groupVideosBySession(videoEntries);
  const updatedSessions = [...(sessions ?? [])];
  for (const [sessionId, videos] of bySession) {
    const index = updatedSessions.findIndex((s) => s.sessionId === sessionId);
    if (index >= 0) {
      updatedSessions[index] = mergeIntoSession(
        updatedSessions[index],
        videos,
        nowMs,
        lastWatchedOf(sessionId),
      );
      continue;
    }
    const startTime =
      sessionId === currentSession?.sessionId
        ? currentSession.startTime
        : undefined;
    updatedSessions.push({
      ...buildClosedSession(
        sessionId,
        videos,
        startTime,
        sessionEndTime(videos, startTime, nowMs, lastWatchedOf(sessionId)),
      ),
      syncedToServer: false,
    });
  }

  const closedSessionIds = new Set(bySession.keys());
  const unsent = (list) =>
    list.filter(
      (s) => closedSessionIds.has(s.sessionId) && s.syncedToServer !== true,
    );
  const keysToRemove = videoEntries.map(([key]) => key);

  await chrome.storage.local.set({
    sessions: updatedSessions,
    currentSession: null,
    lastRecordedVideo: null,
  });
  await chrome.storage.local.remove(keysToRemove);

  // content.js는 별개 컨텍스트라 위 스냅샷과 remove() 사이에 방금 닫은 sessionId로
  // video__ 키를 새로 썼을 수 있다 — 그대로 두면 영원히 미반영되므로 즉시 재확인해
  // 병합한다. 이미 새로 시작된 *다른* sessionId의 키는 건드리지 않는다.
  const late = await chrome.storage.local.get(null);
  const started = sessionStartedWhileClosing(late, closedSessionIds);
  if (started) await chrome.storage.local.set(started);
  const lateEntries = Object.entries(late).filter(
    ([key]) =>
      key.startsWith("video__") && closedSessionIds.has(sessionIdOf(key)),
  );
  if (lateEntries.length === 0) return unsent(updatedSessions);

  const lateBySession = groupVideosBySession(lateEntries);
  const mergedSessions = updatedSessions.map((session) => {
    const lateVideos = lateBySession.get(session.sessionId);
    return lateVideos
      ? mergeIntoSession(
          session,
          lateVideos,
          nowMs,
          lastWatchedOf(session.sessionId),
        )
      : session;
  });

  await chrome.storage.local.set({ sessions: mergedSessions });
  await chrome.storage.local.remove(lateEntries.map(([key]) => key));
  return unsent(mergedSessions);
}

/**
 * 마지막 시청 시각을 읽는다.
 * @returns {Promise<string|null>}
 */
export async function getLastWatchedAt() {
  const { lastWatchedAt } = await chrome.storage.local.get("lastWatchedAt");
  return lastWatchedAt ?? null;
}

/**
 * 아직 서버에 sent:true로 확정 못한 영상 이벤트를 live(video__)와 종료된
 * sessions[] 양쪽에서 모아 반환한다.
 * @returns {Promise<object[]>}
 */
export async function getUnsentVideoEvents() {
  const all = await chrome.storage.local.get(null);

  const fromLive = Object.entries(all)
    .filter(([key, v]) => key.startsWith("video__") && v?.sent === false)
    .map(([key, v]) => ({
      location: "live",
      key,
      sessionId: sessionIdOf(key),
      videoId: v.videoId,
      title: v.title,
      watchedAt: v.watchedAt,
      eventId: v.eventId,
      entryHost: v.entryHost,
      entryPath: v.entryPath,
      navigationTrigger: v.navigationTrigger,
      entryHasList: v.entryHasList,
      watchHasList: v.watchHasList,
      isShortsUrl: v.isShortsUrl,
      resumedFromEventId: v.resumedFromEventId,
      anonymousId: v.anonymousId,
    }));

  const fromSessions = (all.sessions ?? []).flatMap((session) =>
    (session.videos ?? [])
      .filter((v) => v.sent === false)
      .map((v) => ({
        location: "session",
        sessionId: session.sessionId,
        videoId: v.videoId,
        title: v.title,
        watchedAt: v.watchedAt,
        eventId: v.eventId,
        entryHost: v.entryHost,
        entryPath: v.entryPath,
        navigationTrigger: v.navigationTrigger,
        entryHasList: v.entryHasList,
        watchHasList: v.watchHasList,
        isShortsUrl: v.isShortsUrl,
        resumedFromEventId: v.resumedFromEventId,
        anonymousId: v.anonymousId,
      })),
  );

  return [...fromLive, ...fromSessions];
}

// 영상 POST가 확정되지 않았거나(sent:false) 영구 실패한(sent:"invalid") 항목은 서버에 행이 없어 PATCH가 404가 되므로 POST를 기다린다
function isWatchStatsPending(v) {
  return (
    v?.watchedSeconds != null &&
    v.watchStatsSent === false &&
    v.sent !== false &&
    v.sent !== "invalid"
  );
}

// content.js가 재생 중에 영상마다 덮어쓰는 시청시간 체크포인트 키 접두사(watchcp__<eventId>).
// 탭을 닫아 최종값을 남기지 못한 영상은 이 값을 대신 보낸다.
export const WATCH_CHECKPOINT_PREFIX = "watchcp__";
// 체크포인트가 이 시간 넘게 갱신되지 않으면 그 영상을 재던 탭은 닫혔거나 다른 영상으로 넘어간 것으로 본다
export const WATCH_CHECKPOINT_STALE_MS = 2 * 60 * 1000;
// 영상 기록을 찾지 못하는 체크포인트는 세션 정리가 끝난 뒤에도 남은 것만 지운다
const ORPHAN_CHECKPOINT_MS = 24 * 60 * 60 * 1000;

/** eventId → 영상 기록(live 키가 sessions[]보다 우선). */
function indexVideoEntries(all) {
  const entries = new Map();
  for (const session of all.sessions ?? []) {
    for (const v of session.videos ?? []) {
      if (v.eventId) {
        entries.set(v.eventId, {
          location: "session",
          sessionId: session.sessionId,
          v,
        });
      }
    }
  }
  for (const [key, v] of Object.entries(all)) {
    if (key.startsWith("video__") && v?.eventId) {
      entries.set(v.eventId, {
        location: "live",
        key,
        sessionId: sessionIdOf(key),
        v,
      });
    }
  }
  return entries;
}

/**
 * 영상을 떠날 때·탭을 닫을 때 남긴 최종 시청시간인가. 체크포인트로 대신 보낸 값은 탭이 다시
 * 살아나 더 큰 체크포인트를 쓸 수 있어 확정값으로 보지 않는다. 출처가 없는 예전 기록은 최종값이다.
 */
function hasFinalWatchStats(v) {
  return v.watchedSeconds != null && v.watchStatsSource !== "checkpoint";
}

/** 이 체크포인트가 영상 기록에 이미 반영한 체크포인트보다 새로운가. */
function isNewerCheckpoint(cp, v) {
  return v.checkpointAt == null || (cp.at ?? 0) > v.checkpointAt;
}

/**
 * 더 쓸 일이 없는 체크포인트를 지운다 — 영상 기록에 최종값이 있거나 영구 실패한 것,
 * 이미 보낸 것, 영상 기록을 찾지 못한 채 하루가 지난 것.
 * @param {number} [now]
 * @returns {Promise<void>}
 */
export async function pruneWatchCheckpoints(now = Date.now()) {
  const all = await chrome.storage.local.get(null);
  const entries = indexVideoEntries(all);
  const done = Object.entries(all).filter(([key, cp]) => {
    if (!key.startsWith(WATCH_CHECKPOINT_PREFIX)) return false;
    const entry = entries.get(cp?.eventId);
    if (!entry) return now - (cp?.at ?? 0) > ORPHAN_CHECKPOINT_MS;
    return (
      hasFinalWatchStats(entry.v) ||
      entry.v.watchStatsSent === "invalid" ||
      !isNewerCheckpoint(cp, entry.v)
    );
  });
  await removeUnchanged(done, "at");
}

/**
 * 지우기로 정한 키를 지우기 직전에 다시 읽어, 그사이 탭이 새로 쓴 값은 남긴다.
 * 탭은 쓸 때마다 시각 필드를 새로 넣으므로 그 값이 처음 읽은 값과 같은 키만 지운다.
 * @param {Array<[string, object]>} entries - 처음 읽은 [키, 값]
 * @param {string} stampField - 탭이 쓸 때마다 새로 넣는 시각 필드
 * @returns {Promise<void>}
 */
async function removeUnchanged(entries, stampField) {
  if (entries.length === 0) return;
  const current = await chrome.storage.local.get(entries.map(([key]) => key));
  const unchanged = entries
    .filter(
      ([key, before]) =>
        current[key] !== undefined &&
        current[key]?.[stampField] === before?.[stampField],
    )
    .map(([key]) => key);
  if (unchanged.length > 0) await chrome.storage.local.remove(unchanged);
}

// content.js가 탭마다 남기는 마지막 기록 키 접두사.
// 같은 탭에서 같은 영상을 다시 열면 이 값으로 기존 기록에 이어 쓴다.
export const TAB_WATCH_PREFIX = "tabwatch__";

/**
 * 마지막 재생 후 SESSION_TIMEOUT_MS가 지나 더는 이어 쓰지 않을 탭 기록을 지운다.
 * endedAt을 읽을 수 없는 값도 지운다.
 * @param {number} [now]
 * @returns {Promise<void>}
 */
export async function pruneTabWatches(now = Date.now()) {
  const all = await chrome.storage.local.get(null);
  const expired = Object.entries(all).filter(([key, value]) => {
    if (!key.startsWith(TAB_WATCH_PREFIX)) return false;
    const endedAt = value?.endedAt;
    return !Number.isFinite(endedAt) || now - endedAt >= SESSION_TIMEOUT_MS;
  });
  await removeUnchanged(expired, "endedAt");
}

/**
 * 로컬엔 있지만 아직 서버에 확정 반영 못한 시청시간 원시값을 live/sessions[] 양쪽에서
 * 모은다. content.js는 live 키만 갱신할 수 있어, 세션이 그 사이 닫힌 경우의 안전망이다.
 * 시청시간이 끝내 확정되지 않은 영상은 오래된 체크포인트 값을 대신 넣는다(source:"checkpoint").
 * @param {number} [now]
 * @returns {Promise<object[]>}
 */
export async function getUnsentWatchStats(now = Date.now()) {
  const all = await chrome.storage.local.get(null);

  const fromLive = Object.entries(all)
    .filter(([key, v]) => key.startsWith("video__") && isWatchStatsPending(v))
    .map(([key, v]) => ({
      location: "live",
      key,
      sessionId: sessionIdOf(key),
      eventId: v.eventId,
      watchedSeconds: v.watchedSeconds,
      playbackRate: v.playbackRate,
      wasBackgrounded: v.wasBackgrounded,
      playedSeconds: v.playedSeconds,
      anonymousId: v.anonymousId,
    }));

  const fromSessions = (all.sessions ?? []).flatMap((session) =>
    (session.videos ?? []).filter(isWatchStatsPending).map((v) => ({
      location: "session",
      sessionId: session.sessionId,
      eventId: v.eventId,
      watchedSeconds: v.watchedSeconds,
      playbackRate: v.playbackRate,
      wasBackgrounded: v.wasBackgrounded,
      playedSeconds: v.playedSeconds,
      anonymousId: v.anonymousId,
    })),
  );

  const entries = indexVideoEntries(all);
  const fromCheckpoints = Object.entries(all)
    .filter(([key]) => key.startsWith(WATCH_CHECKPOINT_PREFIX))
    .flatMap(([, cp]) => {
      const entry = entries.get(cp?.eventId);
      if (!entry || now - (cp.at ?? 0) <= WATCH_CHECKPOINT_STALE_MS) return [];
      return canSendCheckpoint(cp, entry.v) ? [checkpointItem(entry, cp)] : [];
    });

  return [...fromLive, ...fromSessions, ...fromCheckpoints];
}

/**
 * 방금 닫은 세션의 영상 중 최종값이 없고 체크포인트가 있는 것을 고른다.
 * 닫히는 순간에도 재생 중일 수 있어, 재시도 큐와 달리 막 갱신된 체크포인트도 넣는다.
 * @param {string} sessionId
 * @returns {Promise<object[]>} getUnsentWatchStats의 체크포인트 항목과 같은 형태
 */
export async function getSessionCheckpointStats(sessionId) {
  const all = await chrome.storage.local.get(null);
  const entries = indexVideoEntries(all);
  return Object.entries(all)
    .filter(([key]) => key.startsWith(WATCH_CHECKPOINT_PREFIX))
    .flatMap(([, cp]) => {
      const entry = entries.get(cp?.eventId);
      if (entry?.sessionId !== sessionId) return [];
      return canSendCheckpoint(cp, entry.v) ? [checkpointItem(entry, cp)] : [];
    });
}

// 최종값이 있거나 영구 실패했거나 이미 보낸 체크포인트거나 영상 POST가 아직이면(PATCH가 404) 보내지 않는다
function canSendCheckpoint(cp, v) {
  if (hasFinalWatchStats(v) || v.watchStatsSent === "invalid") return false;
  if (!isNewerCheckpoint(cp, v)) return false;
  return v.sent !== false && v.sent !== "invalid";
}

function checkpointItem(entry, cp) {
  return {
    location: entry.location,
    ...(entry.key ? { key: entry.key } : {}),
    sessionId: entry.sessionId,
    eventId: cp.eventId,
    watchedSeconds: cp.watchedSeconds,
    playbackRate: cp.playbackRate,
    wasBackgrounded: cp.wasBackgrounded,
    playedSeconds: cp.playedSeconds,
    at: cp.at,
    source: "checkpoint",
    // 체크포인트는 영상 기록을 기록한 참여자의 것이다
    anonymousId: entry.v.anonymousId,
  };
}

/**
 * getUnsentWatchStats()가 돌려준 항목 하나를 watchStatsSent:true로 표시한다.
 * @param {object} item - location/key/sessionId/eventId를 담은 항목
 * @returns {Promise<void>}
 */
export function markWatchStatsSent(item) {
  return enqueue(() => _setWatchStatsSent(item, true));
}

/**
 * 서버가 400으로 영원히 거부할 시청시간을 watchStatsSent:"invalid"로 표시해 재시도 대상에서 뺀다.
 * @param {object} item - location/key/sessionId/eventId를 담은 항목
 * @returns {Promise<void>}
 */
export function markWatchStatsInvalid(item) {
  return enqueue(() => _setWatchStatsSent(item, "invalid"));
}

/**
 * 전송한 값이 아직 그 영상 기록의 최신 상태일 때만 갱신한 기록을 돌려준다(아니면 null).
 * 전송 중에 content.js가 더 새로운 시청시간을 썼다면 그 값이 다음 재시도에서 나가도록 둔다.
 * 체크포인트 값으로 보냈으면 최종값이나 더 새로운 체크포인트 값이 없을 때만 그 값을 출처·시각과 함께 남긴다.
 */
function withWatchStatsSent(v, item, value) {
  if (item.source === "checkpoint") {
    if (hasFinalWatchStats(v) || !isNewerCheckpoint(item, v)) return null;
    if (value !== true) return { ...v, watchStatsSent: value };
    return {
      ...v,
      watchedSeconds: item.watchedSeconds,
      playbackRate: item.playbackRate,
      wasBackgrounded: item.wasBackgrounded,
      playedSeconds: item.playedSeconds,
      watchStatsSent: value,
      watchStatsSource: "checkpoint",
      checkpointAt: item.at,
    };
  }
  if (v.watchedSeconds !== item.watchedSeconds) return null;
  return { ...v, watchStatsSent: value };
}

/**
 * watchStatsSent 갱신 로직 — location(live/session)에 따라 대상을 찾아 갱신한다.
 * @param {object} item
 * @param {true|"invalid"} value
 * @returns {Promise<void>}
 */
async function _setWatchStatsSent(item, value) {
  if (item.location === "live") {
    const { [item.key]: existing } = await chrome.storage.local.get(item.key);
    if (!existing) return;
    const updated = withWatchStatsSent(existing, item, value);
    if (updated) await chrome.storage.local.set({ [item.key]: updated });
    return;
  }

  const { sessions } = await chrome.storage.local.get("sessions");
  if (!sessions) return;
  let changed = false;
  const updatedSessions = sessions.map((session) => {
    if (session.sessionId !== item.sessionId) return session;
    return {
      ...session,
      videos: (session.videos ?? []).map((v) => {
        if (v.eventId !== item.eventId) return v;
        const updated = withWatchStatsSent(v, item, value);
        if (!updated) return v;
        changed = true;
        return updated;
      }),
    };
  });
  if (changed) await chrome.storage.local.set({ sessions: updatedSessions });
}

/**
 * 탭 스크립트가 넘긴 패치를 영상 기록에 병합한다. 열린 키(video__)가 있으면 그쪽을,
 * 세션이 닫혀 sessions[]로 옮겨졌으면 그 안의 항목을 고친다.
 * 탭 스크립트가 직접 쓰면 세션 종료·보냄 표시와 겹쳐 한쪽 변경이 사라져 큐 안에서 쓴다.
 * @param {{sessionId: string, eventId: string}} target
 * @param {object} patch - 병합할 필드
 * @returns {Promise<boolean>} 찾아서 고쳤으면 true
 */
export function patchVideoRecord(target, patch) {
  return enqueue(() => _patchVideoRecord(target, patch));
}

async function _patchVideoRecord({ sessionId, eventId } = {}, patch) {
  if (typeof sessionId !== "string" || typeof eventId !== "string") {
    return false;
  }
  const videoKey = `video__${sessionId}__${eventId}`;
  const { [videoKey]: live } = await chrome.storage.local.get(videoKey);
  if (live) {
    await chrome.storage.local.set({ [videoKey]: { ...live, ...patch } });
    return true;
  }

  const { sessions } = await chrome.storage.local.get("sessions");
  if (!Array.isArray(sessions)) return false;
  let found = false;
  const updated = sessions.map((session) => {
    if (session.sessionId !== sessionId) return session;
    return {
      ...session,
      videos: (session.videos ?? []).map((v) => {
        if (v.eventId !== eventId) return v;
        found = true;
        return { ...v, ...patch };
      }),
    };
  });
  if (!found) return false;
  await chrome.storage.local.set({ sessions: updated });
  return true;
}

/**
 * getUnsentVideoEvents()가 돌려준 항목 하나를 sent:true로 표시한다. sessions 배열
 * 갱신은 다른 쓰기와 마찬가지로 queue를 거쳐 직렬화한다.
 * @param {object} event
 * @returns {Promise<void>}
 */
export function markVideoEventSent(event) {
  return enqueue(() => _setVideoEventSent(event, true));
}

/**
 * 서버가 400으로 영원히 거부할 영상 이벤트를 sent:"invalid"로 표시해 재시도 대상에서 뺀다.
 * 로컬에는 남겨 원인 조사가 가능하다.
 * @param {object} event
 * @returns {Promise<void>}
 */
export function markVideoEventInvalid(event) {
  return enqueue(() => _setVideoEventSent(event, "invalid"));
}

/**
 * sent 갱신 로직 — location(live/session)에 따라 대상을 찾아 갱신한다.
 * @param {object} event
 * @param {true|"invalid"} value
 * @returns {Promise<void>}
 */
async function _setVideoEventSent(event, value) {
  if (event.location === "live") {
    const { [event.key]: existing } = await chrome.storage.local.get(event.key);
    // 이미 세션 종료로 sessions[]로 옮겨졌거나(키 삭제) 다른 재시도가 먼저 표시한 경우.
    if (!existing) return;
    await chrome.storage.local.set({
      [event.key]: { ...existing, sent: value },
    });
    return;
  }

  const { sessions } = await chrome.storage.local.get("sessions");
  if (!sessions) return;
  const updatedSessions = sessions.map((session) => {
    if (session.sessionId !== event.sessionId) return session;
    return {
      ...session,
      videos: (session.videos ?? []).map((v) =>
        v.videoId === event.videoId && v.watchedAt === event.watchedAt
          ? { ...v, sent: value }
          : v,
      ),
    };
  });
  await chrome.storage.local.set({ sessions: updatedSessions });
}

// --- 온보딩 ---

export const VALID_GROUPS = ["EXP", "CON", "TEST-EXP", "TEST-CON"];

/**
 * 온보딩 정보를 읽는다. group이 없으면(온보딩 전) null을 반환한다.
 * @returns {Promise<{anonymousId: string, group: string, installDate: string, participantToken: string}|null>}
 */
export async function getOnboarding() {
  const { anonymousId, group, installDate, participantToken } =
    await chrome.storage.local.get([
      "anonymousId",
      "group",
      "installDate",
      "participantToken",
    ]);
  if (!group) return null;
  return { anonymousId, group, installDate, participantToken };
}

/**
 * 참여자 등록 게이트(background.js의 ensureParticipantSynced)가 쓰는 상태만 모아 읽는다.
 *
 * getOnboarding()에 participantCode·participantSynced를 덧붙이지 않고 별도 접근자를 두는 이유:
 * getOnboarding()은 세션·영상·시청시간 전송 등 다섯 곳이 공유하는데, 이 세 필드는 등록
 * 게이트만 쓴다. 공유 접근자를 게이트 전용 필드로 부풀리지 않고, 게이트가 필요한 값을
 * storage 한 번 읽기로 가져오게 한다.
 *
 * @returns {Promise<{anonymousId: string, group: string, installDate: string,
 *   participantCode: string|null, synced: boolean, failure: object|null,
 *   requestKey: string}|null>}
 *   등록을 시도할 수 없는 상태(온보딩 전, 필수 값 누락)면 null
 */
export async function getParticipantSyncState() {
  const stored = await chrome.storage.local.get([
    "anonymousId",
    "group",
    "installDate",
    "participantCode",
    "participantSynced",
    "participantSyncFailure",
    "participantToken",
  ]);
  // 팝업 boot의 재동기화 조건(viewlens-popup.js)과 같은 값 — 셋 중 하나라도 없으면
  // registerParticipant가 missing_field 400을 돌려주므로 요청 자체를 보내지 않는다.
  if (!stored.group || !stored.anonymousId || !stored.installDate) return null;
  return {
    anonymousId: stored.anonymousId,
    group: stored.group,
    installDate: stored.installDate,
    participantCode: stored.participantCode ?? null,
    synced: !!stored.participantSynced,
    tokenMissing: stored.participantToken === undefined,
    failure: stored.participantSyncFailure ?? null,
    requestKey: participantRequestKey(stored),
  };
}

/**
 * 등록 요청의 내용을 식별하는 키. 영구 실패(400) 판정이 "어떤 요청에 대한 것"인지 묶어둬,
 * 요청 내용이 달라지면 그 판정이 자동으로 무효가 되게 한다.
 */
function participantRequestKey({
  anonymousId,
  group,
  installDate,
  participantCode,
}) {
  return [anonymousId, group, installDate, participantCode ?? ""].join("|");
}

/**
 * 등록 성공을 기록한다. 팝업의 syncParticipant와 같은 두 값을 쓰고, 남아 있던 실패 기록을 지운다.
 * participantToken이 null인 것도 정상이다(서버 PARTICIPANT_TOKEN_SECRET 미설정).
 * @param {string|null} participantToken
 * @returns {Promise<void>}
 */
export async function markParticipantSynced(participantToken) {
  await chrome.storage.local.set({ participantSynced: true, participantToken });
  await chrome.storage.local.remove("participantSyncFailure");
}

/**
 * 등록 실패를 기록한다. attempts와 firstFailedAt은 직전 기록에서 이어받아, 연구자가
 * "이 상태가 얼마나 오래됐는지"를 참여자 PC에서 확인할 수 있게 한다.
 * @param {"retryable"|"permanent"} kind - permanent면 이후 틱에서 재시도하지 않는다
 * @param {number|null} httpStatus - 네트워크 오류·타임아웃이면 null
 * @param {string|null} code - 서버 ERROR_CODES 또는 network/timeout
 * @param {object|null} prev - 직전 participantSyncFailure
 * @param {string} requestKey - 이 판정이 적용되는 요청 내용(participantRequestKey)
 * @returns {Promise<void>}
 */
export async function recordParticipantSyncFailure(
  kind,
  httpStatus,
  code,
  prev,
  requestKey,
) {
  const now = new Date().toISOString();
  await chrome.storage.local.set({
    participantSyncFailure: {
      kind,
      httpStatus,
      code,
      // 어떤 요청에 대한 판정인지 함께 남긴다. 재온보딩으로 참여코드·설치일이 바뀌면
      // 이 키가 달라져 낡은 permanent가 새 등록을 막지 못한다.
      requestKey,
      attempts: (prev?.attempts ?? 0) + 1,
      firstFailedAt: prev?.firstFailedAt ?? now,
      lastFailedAt: now,
    },
  });
}

/**
 * 서버가 토큰을 거부했을 때(INVALID_PARTICIPANT_TOKEN) 등록 확인 상태를 되돌린다.
 *
 * participantSynced는 "서버에 내 participants 행이 있고 내 토큰이 유효하다"의 캐시인데,
 * 서버 응답으로 내려가는 경로가 없으면 한 번 true가 된 뒤 영원히 true로 남는 단방향
 * 래치가 된다. 그 상태에서 PARTICIPANT_TOKEN_SECRET이 새로 설정되면 기존 참여자는
 * 토큰이 null인 채 모든 요청이 403이 되고, 게이트는 synced:true라 아무것도 하지 않아
 * 복구 수단이 사라진다. 이 함수가 그 래치를 푼다.
 *
 * @returns {Promise<boolean>} 이번 호출로 상태가 실제로 바뀌었는지. 403이 연속될 때
 *   매 틱 storage를 쓰거나 같은 로그를 반복하지 않도록 호출부가 이 값으로 거른다.
 */
export async function invalidateParticipantSync() {
  const { participantSynced } =
    await chrome.storage.local.get("participantSynced");
  if (!participantSynced) return false;
  await chrome.storage.local.set({ participantSynced: false });
  return true;
}

/**
 * 참여자를 온보딩 처리한다 — anonymousId를 새로 발급하고 그룹·설치일을 저장한다.
 * @param {string} group - VALID_GROUPS 중 하나
 * @returns {Promise<void>}
 */
export async function saveOnboarding(group) {
  await chrome.storage.local.set({
    anonymousId: crypto.randomUUID(),
    group,
    installDate: new Date().toISOString(),
  });
}

/**
 * 세션 분석 결과 저장을 큐에 직렬화해 실행한다.
 * @param {string} sessionId
 * @param {object} analysisResult - 병합할 필드들
 * @returns {Promise<void>}
 */
export function saveAnalysis(sessionId, analysisResult) {
  return enqueue(() => _saveAnalysis(sessionId, analysisResult));
}

/**
 * saveAnalysis의 실제 병합 로직 — 해당 sessionId의 세션에 필드를 merge한다.
 * @param {string} sessionId
 * @param {object} analysisResult
 * @returns {Promise<void>}
 */
async function _saveAnalysis(sessionId, analysisResult) {
  const { sessions } = await chrome.storage.local.get("sessions");
  if (!sessions) return;

  const updatedSessions = sessions.map((session) =>
    session.sessionId === sessionId
      ? { ...session, ...analysisResult }
      : session,
  );

  await chrome.storage.local.set({ sessions: updatedSessions });
}

// 처치 노출 기록(알림 클릭 열람·피드백 확인·대조군 종료 이벤트) 재시도 큐
const EXPOSURE_EVENTS_KEY = "pendingExposureEvents";
export const EXPOSURE_EVENT_KINDS = new Set([
  "feedback_viewed",
  "feedback_confirmed",
  "study_end",
]);

// 서버는 같은 기록을 처음 한 번만 남겨, 같은 대상이면 한 번만 보내면 된다.
// 신원이 바뀌면 옛 기록은 보내지 않고 빼므로, 다른 신원의 기록은 같은 대상으로 보지 않는다
function sameExposureTarget(a, b) {
  return (
    a.anonymousId === b.anonymousId &&
    a.kind === b.kind &&
    a.sessionId === b.sessionId &&
    a.event === b.event
  );
}

/**
 * 처치 노출 기록을 큐에 넣는다. 같은 대상이 이미 있으면 그 항목을 돌려준다.
 * @param {{anonymousId: string, kind: string, sessionId?: string, event?: string}} event - anonymousId는 기록한 참여자
 * @returns {Promise<object>} 큐에 있는 항목
 */
export function addExposureEvent(event) {
  return enqueue(async () => {
    const { [EXPOSURE_EVENTS_KEY]: queue = [] } =
      await chrome.storage.local.get(EXPOSURE_EVENTS_KEY);
    const existing = queue.find((item) => sameExposureTarget(item, event));
    if (existing) return existing;
    const item = {
      id: crypto.randomUUID(),
      anonymousId: event.anonymousId,
      kind: event.kind,
      ...(event.sessionId != null && { sessionId: event.sessionId }),
      ...(event.event != null && { event: event.event }),
      createdAt: new Date().toISOString(),
    };
    await chrome.storage.local.set({ [EXPOSURE_EVENTS_KEY]: [...queue, item] });
    return item;
  });
}

/**
 * 아직 보내지 못한 처치 노출 기록을 넣은 순서대로 읽는다.
 * @returns {Promise<object[]>}
 */
export async function getPendingExposureEvents() {
  const { [EXPOSURE_EVENTS_KEY]: queue = [] } =
    await chrome.storage.local.get(EXPOSURE_EVENTS_KEY);
  return queue;
}

/**
 * 보냈거나 서버가 영원히 거부한 처치 노출 기록을 큐에서 뺀다.
 * @param {{id: string}} item
 * @returns {Promise<void>}
 */
export function removeExposureEvent(item) {
  return enqueue(async () => {
    const { [EXPOSURE_EVENTS_KEY]: queue = [] } =
      await chrome.storage.local.get(EXPOSURE_EVENTS_KEY);
    const rest = queue.filter((q) => q.id !== item.id);
    if (rest.length === queue.length) return;
    await chrome.storage.local.set({ [EXPOSURE_EVENTS_KEY]: rest });
  });
}
