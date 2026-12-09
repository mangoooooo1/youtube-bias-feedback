/**
 * URL에서 유튜브 영상 ID를 추출한다.
 * @param {string} url - 파싱할 URL
 * @returns {string|null} /watch?v=, /shorts/ 형식만 지원, 그 외는 null
 */
function extractVideoId(url) {
  try {
    const parsed = new URL(url);

    if (parsed.pathname.startsWith("/shorts/")) {
      const id = parsed.pathname.split("/")[2];
      return id || null;
    }

    if (parsed.pathname === "/watch") {
      return parsed.searchParams.get("v");
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * URL이 유튜브 쇼츠(/shorts/) 형식인지 판별한다.
 * @param {string} url - 판별할 URL
 * @returns {boolean} /shorts/ 경로면 true
 */
function isShortsUrl(url) {
  try {
    return new URL(url).pathname.startsWith("/shorts/");
  } catch {
    return false;
  }
}

// server/routes/video-events-classify.js의 YOUTUBE_HOSTS와 동일
// 런타임이 달라 모듈 공유가 안 돼 중복 정의(바뀌면 양쪽 다 갱신).
const YOUTUBE_HOSTS = new Set([
  "www.youtube.com",
  "youtube.com",
  "m.youtube.com",
  "music.youtube.com",
]);

/**
 * 직전 페이지 URL에서 도메인·경로를 뽑는다. 경로는 유튜브 내부 페이지일 때만 담는다.
 * 외부 사이트 경로는 계정ID 등 식별 정보를 담을 수 있어 애초에 안 보낸다(서버가
 * referrerType 분류로 한 번 더 거름, server/routes/video-events.js).
 *
 * @param {string|null} href - 직전 페이지의 URL(예: document.referrer 또는 이전 location.href)
 * @returns {{ entryHost: string|null, entryPath: string|null }}
 */
function parseEntryLocation(href) {
  if (!href) return { entryHost: null, entryPath: null };
  try {
    const parsed = new URL(href);
    const entryPath = YOUTUBE_HOSTS.has(parsed.hostname)
      ? parsed.pathname
      : null;
    return { entryHost: parsed.hostname, entryPath };
  } catch {
    return { entryHost: null, entryPath: null };
  }
}

/**
 * URL에 재생목록(`list` 파라미터)이 있는지. 목록 ID와 쿼리 원문은 읽지도 보내지도 않는다.
 * @param {string|null} href
 * @returns {0|1|null} 주소를 모르거나 읽을 수 없으면 null
 */
function listFlagOf(href) {
  if (!href) return null;
  try {
    return new URL(href).searchParams.has("list") ? 1 : 0;
  } catch {
    return null;
  }
}

/**
 * 문서 제목에서 유튜브 특유의 접두사(안 읽은 알림 수)·접미사(" - YouTube")를 제거한다.
 * @returns {string|null} 정제된 제목, placeholder("YouTube")이거나 없으면 null
 */
function parseTitle() {
  const raw = document.title;
  if (!raw) return null;
  // placeholder 판정은 접두사(안 읽은 알림 개수)·접미사(" - YouTube") 제거 이후에 해야 한다.
  const cleaned = raw
    .replace(/^\(\d+\)\s+/, "")
    .replace(/\s+-\s+YouTube$/, "")
    .trim();
  return cleaned && cleaned !== "YouTube" ? cleaned : null;
}

// watchTracker/trackedVideoEl은 원래 파일 하단(비디오 엘리먼트 계측 섹션)에서 선언됐으나,
// 파일 하단의 handleVideoChange() 최초 동기 호출이 그 선언보다 먼저 실행돼
// 콘텐츠 스크립트가 /watch·/shorts 페이지에 곧바로 주입되는 경우
// captureWatchStatsSnapshot이 "ReferenceError: Cannot access 'watchTracker' before initialization"로
// 조용히 실패해 그 첫 영상이 recordVideo까지 가지 못하고 유실됐다. 최초 호출보다 먼저 초기화되도록 이 위치로 옮겼다.
let watchTracker = null;
let trackedVideoEl = null;

/**
 * 지금까지 추적 중이던 영상의 시청시간 스냅샷을 반환한다(클릭성 이탈 판별용 원시 데이터).
 * typeof 가드는 이 함수만 격리 테스트할 때(watchTracker 자체가 선언 안 된 환경) 예외 대신 null을 반환하게 한다.
 * @returns {{watchedSeconds: number|null, playbackRate: number|null, wasBackgrounded: 0|1, playedSeconds: number|null}|null} watchTracker가 없으면 null
 */
function captureWatchStatsSnapshot() {
  if (typeof watchTracker === "undefined" || !watchTracker) return null;
  // 재생 중이면 지금 위치까지 반영한다. 다음 영상이 이미 실렸으면 위치가 뛰어 더하지 않는다
  if (watchTracker.lastPosition != null) samplePlayedPosition();
  return {
    watchedSeconds: currentWatchedMs(watchTracker) / 1000,
    playbackRate: watchTracker.lastPlaybackRate ?? null,
    wasBackgrounded: watchTracker.sawHidden ? 1 : 0,
    playedSeconds: currentPlayedSeconds(watchTracker),
  };
}

/**
 * recordVideo가 방금 기록한 영상의 sessionId·eventId
 * 이 탭의 실행 컨텍스트 안에서만 사는 값이라, background.js의 세션 타임아웃이
 * storage의 lastRecordedVideo를 null로 지워도 영향받지 않는다.
 * rememberTrackedVideo(recordVideo 안에서 호출)가 갱신한다.
 * anonymousId는 그 기록을 기록한 참여자다(기록할 때 참여자 ID가 없었으면 없다).
 * @type {{sessionId: string, eventId: string, anonymousId?: string}|null}
 */
let trackedVideoIdentity = null;

/**
 * 이 탭의 번호. 콘텐츠 스크립트는 자기 탭 번호를 몰라 페이지를 열 때 background에 한 번 묻는다.
 * 최초 handleVideoChange() 호출보다 먼저 선언해야 한다(watchTracker와 같은 이유). 못 받으면 null.
 * @type {number|null}
 */
let currentTabId = null;
const tabIdReady = requestTabId();

/**
 * background에 이 탭의 번호를 물어 currentTabId에 담는다.
 * @returns {Promise<number|null>}
 */
function requestTabId() {
  try {
    return chrome.runtime
      .sendMessage({ type: "get-tab-id" })
      .then((id) => (currentTabId = Number.isInteger(id) ? id : null))
      .catch(() => null);
  } catch {
    // 컨텍스트가 무효화됐으면 탭 기록 없이 지금처럼 동작한다
    return Promise.resolve(null);
  }
}

/**
 * 지금 추적 중인 영상의 식별자를 반환한다. handleVideoChange가 이동 감지 직후(동기
 * 구간, resetWatchTracker가 다음 영상용으로 리셋하기 전)에 호출해야 정확하다.
 * typeof 가드는 이 함수만 격리 테스트할 때 예외 대신 null을 반환하게 한다.
 * @returns {{sessionId: string, eventId: string}|null}
 */
function captureTrackedVideoIdentity() {
  return typeof trackedVideoIdentity !== "undefined"
    ? trackedVideoIdentity
    : null;
}

/**
 * 일반 영상 페이지가 videoId의 화면으로 바뀌었으면 그 제목을 돌려준다.
 * 유튜브는 이동 직후 잠깐 탭 제목·화면을 이전 영상 것으로 두고, 둘을 함께 바꾼다.
 * 홈 등으로 가도 ytd-watch-flexy는 숨겨진 채 이전 videoId를 갖고 있어 반드시 비교한다.
 * @param {string} videoId - 주소에서 뽑은 영상 ID
 * @returns {string|null|undefined} 확인된 제목, 아직이면 null, 확인할 요소가 없으면 undefined
 */
function readWatchPageTitle(videoId) {
  const flexy = document.querySelector("ytd-watch-flexy");
  if (!flexy) return undefined;
  if (flexy.getAttribute("video-id") !== videoId) return null;
  const title = parseTitle();
  const heading = document.querySelector("ytd-watch-metadata h1")?.textContent;
  const normalize = (s) => (s ?? "").replace(/\s+/g, " ").trim();
  // 탭 제목과 화면 제목이 같아야 둘 다 이 영상 것으로 본다
  return title && normalize(heading) === normalize(title) ? title : null;
}

/**
 * 새 영상의 제목을 폴링해 기다린다.
 * 일반 영상은 화면의 videoId로 확인하고, 쇼츠·확인할 요소가 없는 페이지는
 * document.title이 prevTitle과 달라지면 새 제목으로 본다(쇼츠는 탭 제목이 먼저 바뀐다).
 * @param {string|null} prevTitle - 비교 기준이 되는 이전 제목
 * @param {string|null} [videoId=null] - 일반 영상이면 그 ID, 쇼츠면 null
 * @param {number} [maxRetries=10] - 최대 폴링 횟수
 * @param {number} [interval=200] - 폴링 간격(ms)
 * @returns {Promise<string|null>} 새 제목, 시간 내 못 구하면 null
 */
function waitForTitle(
  prevTitle,
  videoId = null,
  maxRetries = 10,
  interval = 200,
) {
  return new Promise((resolve) => {
    let attempts = 0;

    const check = () => {
      const confirmed = videoId ? readWatchPageTitle(videoId) : undefined;
      if (confirmed) {
        resolve(confirmed);
        return;
      }
      const title = parseTitle();
      if (confirmed === undefined && title && title !== prevTitle) {
        resolve(title);
        return;
      }
      attempts++;
      if (attempts >= maxRetries) {
        resolve(null);
        return;
      }
      setTimeout(check, interval);
    };

    check();
  });
}

// 서비스 워커 수면과 무관하게 storage에 직접 기록
let writeQueue = Promise.resolve();

// 마지막 시청(영상 기록·재생 중 체크포인트) 후 이 시간이 지난 세션에는 새 영상을 넣지 않는다.
const SESSION_TIMEOUT_MS = 10 * 60 * 1000;

// 이 탭이 아는 가장 늦은 마지막 시청 시각(ms). 자기가 쓴 값, 다른 탭이 쓴 값(저장소 변경 알림), 기록할 때 읽은 값으로 갱신한다
let lastKnownWatchedAtMs = null;

/**
 * 알게 된 마지막 시청 시각을 반영한다. 아는 값보다 이르면 무시한다.
 * @param {string|number|null|undefined} value - ISO 문자열 또는 ms
 * @returns {void}
 */
function noteLastWatchedAt(value) {
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return;
  if (lastKnownWatchedAtMs == null || ms > lastKnownWatchedAtMs) {
    lastKnownWatchedAtMs = ms;
  }
}

/**
 * background 알람이 닫을 세션인가(마지막 시청 뒤 10분이 지남). 아는 값이 없으면 아니다.
 * @param {number} now
 * @returns {boolean}
 */
function lastWatchedIsStale(now) {
  return (
    lastKnownWatchedAtMs != null &&
    now - lastKnownWatchedAtMs >= SESSION_TIMEOUT_MS
  );
}

/**
 * 세션 ID를 만든다. 서버의 sessionId는 참여자 구분 없이 UNIQUE라, 같은 밀리초에 시작한 다른 참여자와
 * 겹치지 않게 anonymousId 해시(FNV-1a 32비트, 16진수 8자)를 붙인다. 원본 ID는 세션 ID에 드러나지 않는다.
 * 저장 키 video__<세션>__<eventId>를 "__"로 나누므로 구분자는 "-"다. 온보딩 전(anonymousId 없음)은 시각만 쓴다
 * @param {number} ms - 세션 시작 기준 시각
 * @param {string|undefined} anonymousId
 * @returns {string}
 */
function makeSessionId(ms, anonymousId) {
  if (!anonymousId) return String(ms);
  let hash = 0x811c9dc5;
  for (let i = 0; i < anonymousId.length; i++) {
    hash ^= anonymousId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${ms}-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * 이 탭의 실행 컨텍스트 안에서만 사는 값이다. storage의 lastRecordedVideo는
 * background.js의 세션 타임아웃(endSession)이 전혀 다른 실행 컨텍스트에서
 * 언제든 null로 지울 수 있다. 영상에 머문 채 10분 넘게 멈춰 두거나 숨은 탭에서 3시간을 넘기면
 * 영상을 떠나기 전에 세션이 닫히기 때문이다
 * 이 값에 우선 의존하면 그 클로버링에 영향받지 않는다.
 * @type {{sessionId: string, eventId: string}|null}
 */
function rememberTrackedVideo(
  sessionId,
  eventId,
  videoId = null,
  anonymousId = undefined,
) {
  if (typeof trackedVideoIdentity === "undefined") return;
  trackedVideoIdentity = {
    sessionId,
    eventId,
    ...(anonymousId && { anonymousId }),
  };
  // 체크포인트는 지금 재는 값(watchTracker)과 같은 영상에만 쓴다. 다음 영상으로 넘어가며
  // watchTracker가 리셋된 뒤 이 함수가 불리기 전까지는 대상이 없어 이전 영상 체크포인트를 덮지 않는다.
  if (typeof watchTracker !== "undefined" && watchTracker) {
    watchTracker.checkpointTarget = { sessionId, eventId };
    // 탭별 마지막 기록에 영상 ID를 남기는 용도
    watchTracker.videoId = videoId;
    // 탭별 마지막 기록에 남겨, 신원이 바뀐 뒤 같은 영상을 다시 열어도 앞 참여자 기록에 이어 쓰지 않게 한다
    watchTracker.recorder = anonymousId;
  }
}

/**
 * 같은 탭에서 다시 연 영상을 새로 기록하지 않고 이 탭의 마지막 기록에 이어 쓴다.
 * 시청 시간과 실제 재생 시간은 다시 연 뒤 이미 잰 값에 저장된 값을 더하고, 백그라운드 여부는 하나라도 백그라운드였으면 백그라운드다.
 * @param {{sessionId: string, eventId: string, watchedSeconds: number, wasBackgrounded: 0|1, endedAt: number, playedSeconds?: number|null, anonymousId?: string}} saved - tabwatch__ 값
 * @param {string} videoId
 * @returns {void}
 */
function resumeTrackedVideo(saved, videoId) {
  rememberTrackedVideo(
    saved.sessionId,
    saved.eventId,
    videoId,
    saved.anonymousId,
  );
  if (typeof watchTracker === "undefined" || !watchTracker) return;
  if (Number.isFinite(saved.watchedSeconds)) {
    watchTracker.accumulatedMs += saved.watchedSeconds * 1000;
  }
  if (Number.isFinite(saved.playedSeconds)) {
    watchTracker.playedSeconds += saved.playedSeconds;
  } else {
    // 앞부분의 실제 재생 시간을 모르면(위치를 못 읽었거나 이 값이 없던 버전의 기록) 이 기록 전체가 모름이다
    watchTracker.playedUnknown = true;
  }
  if (saved.wasBackgrounded) watchTracker.sawHidden = true;
  // 다시 연 뒤 재생하지 않으면 마지막 재생 시각은 앞 시청의 것이다
  watchTracker.lastPlayedAt ??= saved.endedAt;
}

/**
 * 직전 영상의 시청시간을 확정 처리한 뒤(finalizePreviousWatchStats) 호출해, 같은
 * 영상이 다음 전환에서 또 한 번(이번엔 리셋된 0에 가까운 값으로) 확정되지 않게 한다.
 * @returns {void}
 */
function clearTrackedVideo() {
  if (typeof trackedVideoIdentity === "undefined") return;
  trackedVideoIdentity = null;
}

/**
 * 특정 영상의 video_events 행(들)에 patch를 병합한다. 라이브 키(video__)가 있으면
 * 그쪽을, 이미 세션 종료로 sessions[]에 옮겨갔다면 그 안의 해당 영상 항목을 찾아 갱신한다.
 * @param {{sessionId: string, eventId: string}} target - 갱신 대상 식별 정보
 * @param {object} patch - 병합할 필드
 * 직접 쓰면 background의 세션 종료·보냄 표시와 겹쳐 한쪽 변경이 사라져, background의 저장 큐에 맡긴다.
 * @returns {Promise<boolean>} 실제로 어딘가에서 찾아 갱신했으면 true
 */
async function applyWatchStatsPatch(target, patch) {
  try {
    const response = await chrome.runtime.sendMessage({
      type: "patch-video-record",
      target: { sessionId: target.sessionId, eventId: target.eventId },
      patch,
    });
    if (typeof response?.applied === "boolean") return response.applied;
  } catch {
    // background와 연결되지 않으면 아래에서 직접 쓴다
  }
  return writeWatchStatsPatch(target, patch);
}

/**
 * 메시지를 넘기지 못했을 때 직접 병합한다. storage.js patchVideoRecord와 같은 규칙이다.
 * @param {{sessionId: string, eventId: string}} target
 * @param {object} patch
 * @returns {Promise<boolean>}
 */
async function writeWatchStatsPatch(target, patch) {
  const videoKey = `video__${target.sessionId}__${target.eventId}`;
  const { [videoKey]: live } = await chrome.storage.local.get(videoKey);
  if (live) {
    await chrome.storage.local.set({ [videoKey]: { ...live, ...patch } });
    return true;
  }

  const { sessions } = await chrome.storage.local.get("sessions");
  if (!Array.isArray(sessions)) return false;
  let found = false;
  const updated = sessions.map((session) => {
    if (session.sessionId !== target.sessionId) return session;
    return {
      ...session,
      videos: (session.videos ?? []).map((v) => {
        if (v.eventId !== target.eventId) return v;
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
 * 방금 떠난 영상의 실제 시청시간·배속·백그라운드 여부를 서버 video_events 행에 반영한다.
 * 실패해도 로컬에 watchStatsSent:false로 남겨 background.js의 재시도 큐가 찾아내게 한다.
 * @param {{sessionId: string, eventId: string}} target - 방금 떠난 영상의 식별 정보
 * @param {{watchedSeconds: number|null, playbackRate: number|null, wasBackgrounded: 0|1, playedSeconds?: number|null}} stats - captureWatchStatsSnapshot 결과
 * @returns {Promise<void>}
 */
async function finalizePreviousWatchStats(target, stats) {
  const { anonymousId, serverUrl, participantToken, installDate } =
    await chrome.storage.local.get([
      "anonymousId",
      "serverUrl",
      "participantToken",
      "installDate",
    ]);
  // 신원이 바뀐 직후 변경 알림보다 먼저 영상을 넘기면 측정이 아직 멈추지 않았다. 앞 참여자의 기록에는 더 쓰지 않는다
  if (target.anonymousId && target.anonymousId !== anonymousId) return;

  // 라이브 키·sessions[] 어디에도 없으면(참여자가 데이터를 지웠거나 하는 극단적
  // 경우) 조용히 포기한다. 갱신할 대상 자체가 없다.
  // 최종값은 체크포인트로 대신 보낸 값보다 항상 우선한다(storage.js hasFinalWatchStats)
  const applied = await applyWatchStatsPatch(target, {
    ...stats,
    watchStatsSent: false,
    watchStatsSource: "final",
  });
  if (!applied) return;

  if (!anonymousId || !serverUrl || serverUrl.startsWith("YOUR_")) return;
  if (ViewLensStudy.getParticipationState(installDate) === "ended") return;

  try {
    const response = await fetch(
      `${serverUrl.replace(/\/$/, "")}/api/video-events/${encodeURIComponent(target.eventId)}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...extensionVersionHeader(),
        },
        body: JSON.stringify({ anonymousId, participantToken, ...stats }),
      },
    );
    if (response.ok && chrome.runtime?.id) {
      await applyWatchStatsPatch(target, { watchStatsSent: true });
    }
  } catch {
    // 네트워크 오류 — watchStatsSent:false로 남아 재시도 큐 대상이 된다.
  }
}

// 어느 버전이 보낸 기록인지 서버가 남기도록 붙인다. 업데이트로 컨텍스트가 무효화돼 버전을 못 읽어도
// 전송은 그대로 보낸다
function extensionVersionHeader() {
  try {
    return { "X-Extension-Version": chrome.runtime.getManifest().version };
  } catch {
    return {};
  }
}

/**
 * 오류를 background에 넘겨 원격 보고에 모은다. 원본 에러·시청 콘텐츠는 넘기지 않는다.
 * @param {string} code - error-report.js의 오류 코드
 * @param {string} where - error-report.js의 발생 위치
 * @returns {void}
 */
function reportClientError(code, where) {
  // 무효화된 컨텍스트(확장 리로드·업데이트)는 보낼 수도 없고 버그도 아니다
  if (!chrome.runtime?.id) return;
  try {
    chrome.runtime
      .sendMessage({ type: "client-error", code, where })
      .catch(() => {});
  } catch {
    // 보고 실패가 기록 흐름을 깨뜨리면 안 된다
  }
}

/**
 * 새 영상 감지를 로컬 저장소에 기록하고 서버로 전송한다. 탭마다 독립된 콘텐츠 스크립트가
 * 돌아 큐만으로는 다중 탭 동시 시청 시 경합을 못 막는다.
 * @param {string} videoId - 감지된 videoId
 * @param {string|null} title - 영상 제목
 * @param {string|null} entryHost - 직전 페이지 도메인
 * @param {string|null} entryPath - 직전 페이지 경로(유튜브 내부일 때만)
 * @param {"ended"|"interaction"|null} navigationTrigger - 전환 원인 추정값
 * @param {boolean} isShorts - 이 영상이 /shorts/ URL로 시청됐는지
 * @param {{watchedSeconds: number|null, playbackRate: number|null, wasBackgrounded: 0|1, playedSeconds?: number|null}|null} previousWatchStats - 직전 영상의 시청시간 스냅샷
 * @param {{sessionId: string, eventId: string}|null} previousVideoIdentity - captureTrackedVideoIdentity 결과(이 탭 메모리 기준)
 * @param {string|null} [resumedFromEventId=null] - 10분 넘게 쉬었다가 다시 재생해 새로 기록하면 앞 기록의 eventId
 * @param {{entryHasList?: 0|1|null, watchHasList?: 0|1|null}} [lists] - 직전·현재 URL에 재생목록이 있었는지(이동으로 생긴 기록만)
 * @returns {Promise<void>}
 */
function recordVideo(
  videoId,
  title,
  entryHost,
  entryPath,
  navigationTrigger,
  isShorts,
  previousWatchStats,
  previousVideoIdentity,
  resumedFromEventId = null,
  { entryHasList = null, watchHasList = null } = {},
) {
  writeQueue = writeQueue.then(async () => {
    // 확장 리로드/업데이트 후 남은 탭은 새로고침 전까지 컨텍스트가 무효화돼 chrome.*
    // 호출이 전부 예외를 던진다 — 조용히 삼키지 않고 콘솔에 남긴다.
    if (!chrome.runtime?.id) {
      console.warn(
        "[content] 확장 컨텍스트 무효화됨(리로드/업데이트) — 이 탭을 새로고침해야 기록이 재개됩니다.",
      );
      return;
    }

    try {
      const now = new Date().toISOString();
      const tabId = await tabIdReady;
      const tabWatchKey = tabId != null ? `${TAB_WATCH_PREFIX}${tabId}` : null;
      const stored = await chrome.storage.local.get([
        "currentSession",
        "lastRecordedVideo",
        "lastWatchedAt",
        "anonymousId",
        "serverUrl",
        "participantToken",
        "installDate",
        ...(tabWatchKey ? [tabWatchKey] : []),
      ]);
      const {
        currentSession,
        lastRecordedVideo,
        lastWatchedAt,
        anonymousId,
        serverUrl,
        participantToken,
        installDate,
      } = stored;
      noteLastWatchedAt(lastWatchedAt);

      // 이 탭에서 마지막 재생 후 10분 안에 같은 영상을 다시 열었으면(새로고침, 홈에 갔다 돌아옴) 그 기록에 이어 쓴다.
      // 세션이 이미 닫혔어도 이어 쓴다. 이 탭이 다른 기록을 재는 중이면 저장값이 그보다 오래된 것이라 쓰지 않는다
      const saved = tabWatchKey ? stored[tabWatchKey] : null;
      if (
        !previousVideoIdentity?.eventId &&
        saved?.videoId === videoId &&
        saved.sessionId &&
        saved.eventId &&
        Number.isFinite(saved.endedAt) &&
        Date.parse(now) - saved.endedAt < SESSION_TIMEOUT_MS &&
        ViewLensStudy.getParticipationState(installDate) === "active" &&
        // 신원이 바뀌었으면 앞 참여자의 기록이라 이어 쓰지 않고 새로 기록한다
        (!saved.anonymousId || saved.anonymousId === anonymousId)
      ) {
        resumeTrackedVideo(saved, videoId);
        // 세션이 이미 닫혔으면 이어 써도 그 세션을 다시 늘리지 않는다
        if (watchTracker && currentSession?.sessionId !== saved.sessionId) {
          watchTracker.sessionClosed = true;
        }
        // 앞 구간을 떠날 때 남긴 최종값은 이어 쓰는 동안 더 커진다. 체크포인트로 대신 보낸 값처럼
        // 확정값으로 보지 않아야, 탭이 갑자기 닫혀도 이어 쓴 시간까지 담긴 체크포인트가 전송된다.
        // 실패하면 앞 구간 값만 남을 뿐이라 보고하지 않는다
        await applyWatchStatsPatch(saved, {
          watchStatsSource: "checkpoint",
        }).catch(() => {});
        return;
      }

      // 브라우저가 꺼져 있어 알람이 아직 닫지 못한 세션은 이어 쓰지 않고 새 세션을 시작한다.
      // 새 세션 ID를 "옛 세션 마지막 시청 + 10분"으로 정해, 같은 옛 세션을 본 탭들이 같은 세션으로 모인다.
      // 옛 세션은 background 알람이 닫는다
      const lastMs = Date.parse(lastWatchedAt);
      const isStale =
        !!currentSession &&
        Number.isFinite(lastMs) &&
        Date.parse(now) - lastMs >= SESSION_TIMEOUT_MS;
      // 신원이 바뀌었으면 앞 참여자의 세션에 새 기록을 넣지 않는다. 그 세션은 background 알람이 닫는다
      const isForeignSession =
        !!currentSession?.anonymousId &&
        currentSession.anonymousId !== anonymousId;
      const session =
        currentSession && !isStale && !isForeignSession
          ? currentSession
          : {
              sessionId: makeSessionId(
                isStale && !isForeignSession
                  ? lastMs + SESSION_TIMEOUT_MS
                  : Date.now(),
                anonymousId,
              ),
              startTime: now,
              ...(anonymousId && { anonymousId }),
            };

      // 직전 영상의 시청시간 스냅샷을 여기서 확정한다. 아래 새로고침 검사로 돌아가도 확정은 해야 한다.
      // previousVideoIdentity(이 탭 자신의 메모리)만 신뢰한다.
      // storage의 lastRecordedVideo는 모든 탭이 공유해, 폴백으로 쓰면
      // 다른 탭이 마지막으로 쓴 eventId에 이 탭의 시청시간을 잘못 붙일 수 있다.
      // 이 탭이 막 로드돼 아직 기억해 둔 값이 없으면 확정을 포기한다. 데이터 유실은 눈에 보이지만
      // 다른 탭 데이터로 오염되는 건 눈에 안 보이므로, 유실 쪽이 안전하다.
      if (previousWatchStats && previousVideoIdentity?.eventId) {
        finalizePreviousWatchStats(previousVideoIdentity, previousWatchStats);
      }

      // 새로고침(F5)으로 같은 영상이 다시 감지되는 경우를 막는다. 탭 번호가 있으면 위 탭별 기록이 판단하므로,
      // 모든 탭이 함께 쓰는 lastRecordedVideo는 탭 번호를 모를 때만 본다. 다른 탭이 방금 기록한 영상을 거르지 않기 위해서다.
      // 다시 재생해 나누는 기록은 일부러 만드는 것이라 거르지 않는다
      if (
        !tabWatchKey &&
        !resumedFromEventId &&
        lastRecordedVideo?.videoId === videoId &&
        lastRecordedVideo?.sessionId === session.sessionId
      ) {
        // 이미 확정한 직전 영상에 다음 영상의 시간이 다시 붙지 않게 한다
        clearTrackedVideo();
        return;
      }

      if (ViewLensStudy.getParticipationState(installDate) !== "active") {
        clearTrackedVideo();
        return;
      }

      // uuid를 videoKey와 eventId 양쪽에 재사용한다.
      const eventId = crypto.randomUUID();
      rememberTrackedVideo(session.sessionId, eventId, videoId, anonymousId);
      const videoKey = `video__${session.sessionId}__${eventId}`;
      // sent:false로 시작 — 전송 실패 시 이 값이 남아 background.js의 재시도 큐가 찾아낸다.
      await chrome.storage.local.set({
        lastWatchedAt: now,
        currentSession: {
          ...session,
          // 화면의 "N개 수집 중" 표시용 참고치일 뿐 저장 근거로는 쓰이지 않는다 —
          // 탭 경합으로 순간적으로 1 어긋나도(드묾) 실제 데이터에는 영향이 없다.
          // 멈췄다 이어 본 기록이 앞 기록과 같은 세션이면 같은 시청이라 세지 않는다
          videoCount:
            (session.videoCount ?? 0) +
            (resumedFromEventId &&
            previousVideoIdentity?.sessionId === session.sessionId
              ? 0
              : 1),
        },
        // eventId를 함께 저장해야, 다음 영상 전환 때 이 영상의 시청시간을 finalize할
        // video_events 행을 정확히 특정할 수 있다.
        lastRecordedVideo: { videoId, sessionId: session.sessionId, eventId },
        [videoKey]: {
          videoId,
          title,
          watchedAt: now,
          sent: false,
          eventId,
          entryHost,
          entryPath,
          navigationTrigger,
          entryHasList,
          watchHasList,
          isShortsUrl: isShorts ? 1 : 0,
          resumedFromEventId,
          tabId,
          // 신원이 바뀐 뒤 재시도 큐가 이 기록을 새 참여자 이름으로 보내지 않게 기록한 참여자를 남긴다
          ...(anonymousId && { anonymousId }),
        },
        // 첫 체크포인트 전에 확장이 업데이트되면 옛 스크립트는 pagehide도 없이 끊긴다.
        // 기록할 때 탭별 기록을 바로 남겨야 다시 넣은 스크립트가 이 기록에 이어 쓴다
        ...(tabWatchKey && {
          [tabWatchKey]: {
            videoId,
            sessionId: session.sessionId,
            eventId,
            watchedSeconds: 0,
            wasBackgrounded: watchTracker?.sawHidden ? 1 : 0,
            playedSeconds: 0,
            endedAt: Date.parse(now),
            ...(anonymousId && { anonymousId }),
          },
        }),
      });
      noteLastWatchedAt(now);
      console.log("[content] recorded:", { videoId, title });

      // 서버에 즉시 전송 — 성공(200) 시에만 sent:true로 갱신, 실패해도 여기서 재시도 안 함.
      if (anonymousId && serverUrl && !serverUrl.startsWith("YOUR_")) {
        fetch(`${serverUrl.replace(/\/$/, "")}/api/video-events`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...extensionVersionHeader(),
          },
          body: JSON.stringify({
            anonymousId,
            participantToken,
            videoId,
            title: title ?? null,
            watchedAt: now,
            sessionId: session.sessionId,
            eventId,
            entryHost,
            entryPath,
            navigationTrigger,
            entryHasList,
            watchHasList,
            isShortsUrl: isShorts ? 1 : 0,
            resumedFromEventId,
          }),
        })
          .then((response) => {
            if (response.ok && chrome.runtime?.id) {
              // 클로저에 담긴 옛 값으로 키 전체를 재작성하면 안 된다.
              // 이 videoKey는 이 영상이 "직전 영상"이 될 때 finalizePreviousWatchStats가 시청시간을
              // 병합하는 대상과 같다. 이 POST가 그 병합보다 늦게 끝나면(느린 네트워크 + 빠른 다음 영상 전환)
              // 전체 재작성이 이미 저장된 watchedSeconds/watchStatsSent를 지워버린다.
              // applyWatchStatsPatch로 최신 값을 다시 읽어 sent만 병합한다.
              applyWatchStatsPatch(
                { sessionId: session.sessionId, eventId },
                { sent: true },
              );
            }
          })
          .catch(() => {});
      }
    } catch (error) {
      // 컨텍스트가 호출 도중 무효화된 경우 등 — 조용히 삼키지 않고 원인을 남긴다.
      console.warn("[content] 영상 기록 실패:", error.message);
      reportClientError("RECORD_FAILED", "content.recordVideo");
    }
  });
  return writeQueue;
}

let lastVideoId = null;
// waitForTitle의 staleness 비교 기준(새 title을 실제로 확보했을 때만 갱신)
let lastTitle = null;
// 탭 최초 진입은 document.referrer로 시작, 이후 SPA 이동마다 갱신(referrer는 최초 이후 안 바뀜).
let previousLocationHref = document.referrer || null;

// 자동재생 종료 vs 관련영상 클릭 구분용 상태
let lastEndedAt = null;
let lastInteractionAt = null;
// 자동재생 카운트다운(~8초)보다 여유를 둔 판정 창
const NAV_TRIGGER_WINDOW_MS = 12000;

// ended는 버블링 안 돼 캡처 단계(3번째 인자 true)에서 등록 — SPA로 <video>가 바뀌어도 재등록 불필요.
document.addEventListener(
  "ended",
  () => {
    lastEndedAt = Date.now();
  },
  true,
);
// 유튜브는 영상 제목 링크·재생목록 패널 등에서 클릭 전파를 막아, 클릭·키 입력도 캡처 단계에서 듣는다
document.addEventListener(
  "click",
  () => {
    lastInteractionAt = Date.now();
  },
  true,
);
// 보조 키 하나로는 영상을 넘길 수 없다. 창 전환(Alt+Tab)의 Alt 등은 조작으로 세지 않는다
const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "Control", "Meta", "Shift"]);
document.addEventListener(
  "keydown",
  (event) => {
    if (MODIFIER_KEYS.has(event?.key)) return;
    lastInteractionAt = Date.now();
  },
  true,
);

/**
 * 영상 전환 직전 lastEndedAt/lastInteractionAt 중 더 최근 신호를 전환 원인으로 추정한다.
 * 판정에 쓴 신호는 즉시 초기화해 다음 전환이 오래된 신호를 재사용하지 않게 한다.
 *
 * @param {number} now - 판정 시각(Date.now())
 * @returns {"ended"|"interaction"|null} 둘 다 판정 창 밖이거나 없으면 null
 */
function classifyNavigationTrigger(now) {
  const endedDelta = lastEndedAt === null ? Infinity : now - lastEndedAt;
  const interactionDelta =
    lastInteractionAt === null ? Infinity : now - lastInteractionAt;

  lastEndedAt = null;
  lastInteractionAt = null;

  if (
    endedDelta > NAV_TRIGGER_WINDOW_MS &&
    interactionDelta > NAV_TRIGGER_WINDOW_MS
  ) {
    return null;
  }
  return endedDelta <= interactionDelta ? "ended" : "interaction";
}

// handleVideoChange 재진입 감지용 세대 카운터 — document.title은 탭 전체가 공유하는 값이라
// 빠른 연속 이동 시 이전 호출의 waitForTitle 폴링이 다음 영상의 title을 가로챌 수 있다(실제
// 데이터 오염 사례 있음). await 후 세대가 앞질러졌으면 잡은 title을 못 믿으므로 포기한다.
let handleVideoChangeGen = 0;

/**
 * URL 변경(SPA 이동)을 감지해 새 영상이면 제목을 기다렸다가 recordVideo로 기록한다.
 * @returns {Promise<void>}
 */
async function handleVideoChange() {
  const videoId = extractVideoId(location.href);

  if (!videoId) {
    // watch/shorts가 아닌 페이지(홈, 검색결과 등)로 이탈 직전 영상의 시청시간을 여기서 먼저 확정해야 한다.
    // resetWatchTracker를 별도 리스너로 두면 이 분기가 return한 뒤에도 같은 이벤트에서 곧바로 실행되어 watchTracker를 초기화해버려,
    // 다음에 실제로 다른 영상으로 이동할 때 previousVideoIdentity와 previousWatchStats(리셋된 뒤라 0에 가까움)가 어긋나 이 영상에 0초가
    // 잘못 기록됐다.
    const stats = captureWatchStatsSnapshot();
    const identity = captureTrackedVideoIdentity();
    // 리셋 전에 이 탭의 마지막 기록을 남긴다(typeof 가드 이유는 아래 resetWatchTracker와 동일)
    if (typeof writeWatchCheckpoint === "function") writeWatchCheckpoint();
    if (stats && identity?.eventId) {
      finalizePreviousWatchStats(identity, stats);
    }
    clearTrackedVideo();
    // resetWatchTracker는 파일 하단(비디오 엘리먼트 계측 섹션)에 있어 이 함수만
    // 격리 추출한 테스트 환경에는 없을 수 있다 — typeof 가드로 그런 환경에서도
    // 예외 없이 넘어가게 한다(실제 파일에서는 항상 존재해 정상 호출된다).
    if (typeof resetWatchTracker === "function") resetWatchTracker();
    // watch/shorts가 아닌 페이지도 다음 영상의 "직전 페이지"가 될 수 있으므로 갱신한다.
    previousLocationHref = location.href;
    lastVideoId = null;
    // lastTitle은 지우지 않는다. 지우면 탭에 남은 이전 영상 제목이 다음 영상의 제목으로 확정된다.
    return;
  }

  // 같은 영상이 계속되는 중(스퓨리어스 재이벤트 등)
  // resetWatchTracker를 호출하면 안 된다. 호출하면 진행 중인 시청 시간이 그대로 사라진다.
  // 주소만 바뀌었을 수 있어(재생목록이 붙거나 빠짐) 다음 영상의 직전 주소는 갱신한다.
  if (videoId === lastVideoId) {
    previousLocationHref = location.href;
    return;
  }

  // resetWatchTracker보다 먼저 캡처해야 "막 떠나는 영상"의 스냅샷을 얻는다.
  const previousWatchStats = captureWatchStatsSnapshot();
  const previousVideoIdentity = captureTrackedVideoIdentity();
  if (typeof writeWatchCheckpoint === "function") writeWatchCheckpoint();

  // 덮어쓰기 전에 먼저 읽어야 "이 영상 직전 페이지"를 알 수 있다.
  const { entryHost, entryPath } = parseEntryLocation(previousLocationHref);
  const lists = {
    entryHasList: listFlagOf(previousLocationHref),
    watchHasList: listFlagOf(location.href),
  };
  const navigationTrigger = classifyNavigationTrigger(Date.now());
  const isShorts = isShortsUrl(location.href);
  previousLocationHref = location.href;

  lastVideoId = videoId;
  // 위에서 이미 스냅샷을 캡처했으므로 이제 다음 영상용으로 리셋한다.
  // typeof 가드 이유는 위 분기와 동일.
  if (typeof resetWatchTracker === "function") resetWatchTracker();

  const myGen = ++handleVideoChangeGen;
  const title = await waitForTitle(lastTitle, isShorts ? null : videoId);
  if (myGen !== handleVideoChangeGen) {
    // await 도중 더 최신 이동이 시작됨 — 잡은 title이 그쪽 것일 수 있어 조용히 포기.
    console.warn(
      "[content] 더 빠른 다음 이동 감지 — 기록 건너뜀(재진입 방지):",
      {
        videoId,
      },
    );
    return;
  }
  if (title) lastTitle = title;
  console.log("[content] video detected:", { videoId, title });

  await recordVideo(
    videoId,
    title,
    entryHost,
    entryPath,
    navigationTrigger,
    isShorts,
    previousWatchStats,
    previousVideoIdentity,
    null,
    lists,
  );
}

handleVideoChange();

document.addEventListener("yt-navigate-finish", handleVideoChange);
window.addEventListener("popstate", handleVideoChange);

// ── 비디오 엘리먼트 계측 ──
// handleVideoChange와 독립된 후행 리스너로, 항상 "전환 직전 스냅샷 → 다음 영상용 리셋"
// 순서로 실행된다. 시청시간은 "벽시계 경과 시간"(실제로 몇 초 동안 재생 상태였는가)으로
// 누적한다 — video.played(미디어 타임라인 상 재생 구간)를 쓰면 배속에 따라 왜곡된다
// (2배속으로 실제 30초를 시청하면 60초로, 0.5배속이면 15초로 기록됨).
// play/pause/seeking/seeked 이벤트로 "재생 중" 구간의 시작·끝을 감지해 그 구간의
// Date.now() 차이만 더한다 — 배속과 무관하게 항상 실제 경과 시간이 나온다.
// 광고·버퍼링·절전처럼 재생 위치가 움직이지 않은 시간을 뺀 실제 재생 시간(playedSeconds)은 재생 위치로
// 따로 재 비교용으로만 남긴다.
// 페이지에는 <video>가 여럿 남는다(일반 플레이어·Shorts 플레이어·홈 미리보기). 숨겨진 플레이어는
// 크기가 0이고 DOM 순서는 탭에서 먼저 연 페이지 순이라, 첫 번째 <video>는 재생 중인 영상이 아닐 수 있다.
// watchTracker/trackedVideoEl 선언은 파일 상단(captureWatchStatsSnapshot 앞)으로 옮겼다 — 이유는 그쪽 주석 참고.

/**
 * watchTracker의 지금 시점까지 누적된 총 시청 시간(ms)을 계산한다. 재생 중인 구간이
 * 열려 있으면(segmentStartAt != null) 지금까지의 경과분까지 더해 반환한다 — pause를
 * 기다리지 않고 언제든(전환·pagehide 시점 등) 정확한 "지금까지" 값을 구할 수 있다.
 * @param {{accumulatedMs: number, segmentStartAt: number|null}|null} tracker - watchTracker
 * @returns {number} 누적 시청 시간(ms)
 */
function currentWatchedMs(tracker) {
  if (!tracker) return 0;
  const openMs =
    tracker.segmentStartAt != null ? Date.now() - tracker.segmentStartAt : 0;
  return tracker.accumulatedMs + openMs;
}

/**
 * 재생 중이던 구간을 닫는다(pause·탐색 시작·영상 전환 등) — 지금까지의 경과분을
 * accumulatedMs에 반영하고 segmentStartAt을 비운다. 이미 닫혀 있으면 아무 일도 안 한다.
 * @returns {void}
 */
function closeWatchSegment() {
  if (!watchTracker || watchTracker.segmentStartAt == null) return;
  const now = Date.now();
  watchTracker.accumulatedMs += now - watchTracker.segmentStartAt;
  watchTracker.segmentStartAt = null;
  watchTracker.lastPlayedAt = now;
}

/**
 * 마지막으로 재생 중이던 시각. 재생 중이면 지금, 한 번도 재생하지 않았으면 영상에 들어온 시각이다.
 * @param {{segmentStartAt: number|null, lastPlayedAt: number|null, startedAt: number}} tracker - watchTracker
 * @returns {number}
 */
function lastPlayingAt(tracker) {
  if (tracker.segmentStartAt != null) return Date.now();
  return tracker.lastPlayedAt ?? tracker.startedAt;
}

/**
 * 재생 중인 구간을 연다(play·탐색 종료 후 재생 재개 등) — 이미 열려 있으면 아무 일도 안 한다.
 * @returns {void}
 */
function openWatchSegment() {
  if (!watchTracker || watchTracker.segmentStartAt != null) return;
  watchTracker.segmentStartAt = Date.now();
}

/**
 * 실제로 재생이 진행된 시간(초). 시청 시간에서 광고·버퍼링·절전처럼 재생 위치가 움직이지 않은 시간을 뺀 값이고,
 * 되감아 다시 본 부분도 센다. 재생 중 위치를 읽지 못한 적이 있으면 null(모름)이다.
 * @param {object|null} tracker - watchTracker
 * @returns {number|null}
 */
function currentPlayedSeconds(tracker) {
  if (!tracker || tracker.playedUnknown) return null;
  return tracker.playedSeconds;
}

/**
 * 이어진 재생을 끊는다. 다음에 읽은 위치는 앞 위치와 이어 보지 않고 새 기준점이 된다.
 * @returns {void}
 */
function breakPlayedRun() {
  if (watchTracker) watchTracker.lastPosition = null;
}

/**
 * 광고가 재생 중인가. 유튜브 플레이어가 광고 동안 붙이는 클래스로 보고, 확인할 수 없으면 광고가 아닌 것으로 본다.
 * @param {HTMLVideoElement} videoEl
 * @returns {boolean}
 */
function isAdShowing(videoEl) {
  try {
    return !!videoEl
      .closest?.(".html5-video-player")
      ?.classList.contains("ad-showing");
  } catch {
    return false;
  }
}

/**
 * 재생 중인 <video>의 위치를 읽어, 앞에서 읽은 위치부터 움직인 만큼을 그때 배속으로 나눠 실제 재생 시간에 더한다.
 * 재생 중일 때만 부른다. 광고 중에는 세지 않는다. 위치가 뒤로 가거나 흐른 시간보다 크게 앞서면(탐색 이벤트 없이
 * 다음 영상이 같은 <video>에 실린 경우 등) 이어진 재생이 아니라서 더하지 않고 새 기준점으로 삼는다.
 * 더하는 값은 흐른 시간을 넘지 않는다.
 * @param {number} [rateOverride] - 나눌 배속. 배속이 바뀌는 순간 그 전 배속으로 정산할 때 준다
 * @returns {void}
 */
function samplePlayedPosition(rateOverride) {
  if (!watchTracker || !trackedVideoEl) return;
  if (isAdShowing(trackedVideoEl)) {
    breakPlayedRun();
    return;
  }
  let position;
  let rate;
  try {
    position = trackedVideoEl.currentTime;
    rate = rateOverride ?? trackedVideoEl.playbackRate;
  } catch {
    position = NaN;
  }
  if (!Number.isFinite(position)) {
    watchTracker.playedUnknown = true;
    watchTracker.positionUnreadable = true;
    breakPlayedRun();
    return;
  }
  const now = Date.now();
  const tracker = watchTracker;
  tracker.positionUnreadable = false;
  if (tracker.lastPosition != null) {
    const elapsedSeconds = (now - tracker.lastPositionAt) / 1000;
    const realSeconds =
      (position - tracker.lastPosition) / (rate > 0 ? rate : 1);
    // 1초는 이벤트 간격·배속 변경 오차 여유
    if (realSeconds >= 0 && realSeconds <= elapsedSeconds + 1) {
      tracker.playedSeconds += Math.min(realSeconds, elapsedSeconds);
      // 앞에서 읽은 뒤 움직인 만큼 곧바로 재생했다고 보고 그 끝을 움직인 시각으로 남긴다. 재생 중이면 지금과 같고,
      // 잠들기 직전 움직임이 깬 뒤에야 읽혀도 깬 시각으로 남지 않는다
      if (realSeconds > 0) {
        noteAdvanced(
          tracker,
          now,
          Math.min(now, tracker.lastPositionAt + realSeconds * 1000),
        );
      }
    }
  }
  tracker.lastPosition = position;
  tracker.lastPositionAt = now;
}

/**
 * 재생 위치가 앞으로 움직인 것을 남긴다. 멈춤 이벤트 없이(절전·로딩) 위치가 SESSION_TIMEOUT_MS 넘게 안 움직였다가 다시 움직이면
 * 공백을 봤다고 표시한다. 한 번도 움직이지 않았으면 영상에 들어온 시각부터 잰다(시작부터 로딩이 길었던 경우).
 * 공백은 위치를 읽은 시각으로 잰다. 깬 뒤 처음 읽을 때 알아채야 다시 재생을 누르는 순간 나눌 수 있다.
 * 그때 읽은 움직임은 잠들기 직전 재생분일 수 있어, 그다음 읽기에서 또 움직여야 다시 재생된 것으로 본다
 * @param {object} tracker - watchTracker
 * @param {number} now - 위치를 읽은 시각
 * @param {number} advancedAt - 위치가 움직인 시각
 * @returns {void}
 */
function noteAdvanced(tracker, now, advancedAt) {
  tracker.advancedSinceCheckpoint = true;
  if (tracker.gapSeen) tracker.resumedAfterGap = true;
  const since = tracker.lastAdvancedAt ?? tracker.startedAt;
  if (now - since >= SESSION_TIMEOUT_MS) tracker.gapSeen = true;
  tracker.lastAdvancedAt = advancedAt;
}

/**
 * 위치가 10분 넘게 멈췄다 다시 움직인 기록을 새 시청으로 나눌 때인가. 앞 세션이 닫혔거나 다른 탭이 세션을 이어 두고 있을 때다.
 * 아직 닫히지 않은 오래된 세션 위에 새 기록을 만들면, 새 세션이 끝날 때까지 앞 세션이 닫히지 않는다.
 * 재생을 누르면 공백을 본 것만으로 나누고, 체크포인트는 그 뒤 위치가 또 움직였을 때만 나눈다
 * @param {object} tracker - watchTracker
 * @param {{onPlay?: boolean}} [options] - 재생 이벤트에서 부르면 onPlay
 * @returns {boolean}
 */
function readyToSplitAfterGap(tracker, { onPlay = false } = {}) {
  return (
    (onPlay ? tracker.gapSeen : tracker.resumedAfterGap) &&
    (tracker.sessionClosed || !lastWatchedIsStale(Date.now()))
  );
}

/**
 * 마지막 재생 후 SESSION_TIMEOUT_MS 넘게 쉬었다가 다시 재생하면 앞 기록을 멈춘 시점 값으로 확정하고 새 시청으로 기록한다.
 * 같은 탭에서 10분 넘게 지나 영상을 다시 연 경우와 같은 규칙이다. 구간을 열기 전에 불러야 한다.
 * @returns {void}
 */
function startNewWatchIfIdle() {
  if (!watchTracker || watchTracker.segmentStartAt != null) return;
  if (
    Date.now() - lastPlayingAt(watchTracker) < SESSION_TIMEOUT_MS &&
    !readyToSplitAfterGap(watchTracker, { onPlay: true })
  ) {
    return;
  }
  startNewWatch();
}

/**
 * 지금 기록을 지금까지의 값으로 확정하고, 같은 영상의 이어지는 재생을 새 기록으로 남긴다(앞 기록을 가리킴).
 * @returns {boolean} 나눴으면 true
 */
function startNewWatch() {
  const identity = captureTrackedVideoIdentity();
  if (!identity?.eventId) return false;
  // 이동 중 다음 영상의 play가 먼저 오면 주소가 이미 바뀌어 있다. 그 영상은 handleVideoChange가 기록한다
  const videoId = extractVideoId(location.href);
  if (!videoId || videoId !== watchTracker.videoId) return false;

  const stats = captureWatchStatsSnapshot();
  writeWatchCheckpoint();
  clearTrackedVideo();
  resetWatchTracker();

  const isShorts = isShortsUrl(location.href);
  const confirmed = isShorts ? undefined : readWatchPageTitle(videoId);
  const title = confirmed === undefined ? parseTitle() : confirmed;
  // 이동으로 생긴 기록이 아니라 유입 경로는 비워 둔다
  recordVideo(
    videoId,
    title,
    null,
    null,
    null,
    isShorts,
    stats,
    identity,
    identity.eventId,
  );
  return true;
}

function onTrackedVideoPlay() {
  startNewWatchIfIdle();
  openWatchSegment();
  samplePlayedPosition();
}

function onTrackedVideoPause() {
  closeWatchSegment();
  // 멈춘 위치까지 센 뒤 끊는다
  if (watchTracker?.lastPosition != null) samplePlayedPosition();
  breakPlayedRun();
}

// 탐색(스크럽바 드래그) 구간은 실제 시청이 아니므로 시작 시점에 열려 있던 구간을 닫는다.
// 이때 위치는 이미 이동할 곳이라 읽지 않고, 실제 재생 시간은 마지막으로 읽은 위치까지만 센다.
function onTrackedVideoSeeking() {
  closeWatchSegment();
  breakPlayedRun();
}

// 탐색이 끝난 뒤에도 계속 재생 중이면(대부분의 경우) 새 구간을 연다. 탐색 도중
// 일시정지해 뒀다면(paused=true) 열지 않는다 — 이후 실제 play 이벤트가 열어 줄 것이다.
function onTrackedVideoSeeked() {
  if (trackedVideoEl && !trackedVideoEl.paused) {
    openWatchSegment();
    samplePlayedPosition();
  }
}

// 재생 중 약 0.25초마다 온다. 탐색 중처럼 시청 구간이 닫혀 있으면 읽지 않는다(seeked에서 다시 연 뒤부터 센다)
function onTrackedVideoTimeUpdate() {
  try {
    if (
      trackedVideoEl &&
      !trackedVideoEl.paused &&
      watchTracker?.segmentStartAt != null
    ) {
      samplePlayedPosition();
    }
  } catch {
    // paused 접근 자체가 실패하는 비표준 플레이어 상태 — 조용히 무시.
  }
}

function onTrackedVideoRateChange() {
  if (!watchTracker || !trackedVideoEl) return;
  // 이벤트 때는 이미 새 배속이라, 지금까지 움직인 만큼은 바뀌기 전 배속으로 먼저 센다
  if (watchTracker.lastPosition != null) {
    samplePlayedPosition(watchTracker.lastPlaybackRate);
  }
  try {
    watchTracker.lastPlaybackRate = trackedVideoEl.playbackRate;
  } catch {
    // playbackRate 접근 자체가 실패하는 비표준 플레이어 상태 — 조용히 무시.
  }
}

/**
 * 측정할 <video>를 고른다. 보이는(크기가 0보다 큰) 것 중 재생 중인 것 → 보이는 첫 번째 → 첫 번째 순.
 * @returns {HTMLVideoElement|null}
 */
function pickVideoElement() {
  const videos = [...document.querySelectorAll("video")];
  const visible = videos.filter((v) => {
    try {
      const rect = v.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return false;
    }
  });
  return visible.find((v) => !v.paused) ?? visible[0] ?? videos[0] ?? null;
}

/**
 * <video> 엘리먼트에 재생 상태 리스너를 연결한다. 엘리먼트가 바뀌면 이전 리스너를 해제하고
 * 새로 연결한다. 같은 엘리먼트를 다시 쓰는 경우(일반 영상끼리·Shorts 넘기기)도 포함해,
 * 연결 시점에 이미 재생 중이면 play 이벤트를 기다리지 않고 그 즉시 구간을 연다.
 * @param {HTMLVideoElement|null} [videoEl] - 연결할 엘리먼트(생략하면 pickVideoElement)
 * @returns {void}
 */
function attachVideoTracking(videoEl = pickVideoElement()) {
  if (!videoEl) return;
  if (videoEl !== trackedVideoEl) {
    if (trackedVideoEl) {
      trackedVideoEl.removeEventListener("play", onTrackedVideoPlay);
      trackedVideoEl.removeEventListener("pause", onTrackedVideoPause);
      trackedVideoEl.removeEventListener("seeking", onTrackedVideoSeeking);
      trackedVideoEl.removeEventListener("seeked", onTrackedVideoSeeked);
      trackedVideoEl.removeEventListener(
        "ratechange",
        onTrackedVideoRateChange,
      );
      trackedVideoEl.removeEventListener(
        "timeupdate",
        onTrackedVideoTimeUpdate,
      );
    }
    trackedVideoEl = videoEl;
    trackedVideoEl.addEventListener("play", onTrackedVideoPlay);
    trackedVideoEl.addEventListener("pause", onTrackedVideoPause);
    trackedVideoEl.addEventListener("seeking", onTrackedVideoSeeking);
    trackedVideoEl.addEventListener("seeked", onTrackedVideoSeeked);
    trackedVideoEl.addEventListener("ratechange", onTrackedVideoRateChange);
    trackedVideoEl.addEventListener("timeupdate", onTrackedVideoTimeUpdate);
  }
  try {
    if (watchTracker)
      watchTracker.lastPlaybackRate = trackedVideoEl.playbackRate;
    if (!trackedVideoEl.paused) {
      openWatchSegment();
      samplePlayedPosition();
    }
  } catch {
    // playbackRate/paused 접근 자체가 실패하는 비표준 플레이어 상태 — 조용히 무시.
  }
}

/**
 * 새 영상 진입 시 watchTracker를 초기화하고 <video> 엘리먼트에 다시 연결한다.
 * @returns {void}
 */
function resetWatchTracker() {
  watchTracker = {
    accumulatedMs: 0,
    segmentStartAt: null,
    lastPlaybackRate: 1,
    sawHidden: document.hidden,
    startedAt: Date.now(),
    lastPlayedAt: null,
    // 실제 재생 시간: 누적값, 마지막으로 읽은 위치와 그 시각(이어진 재생이 끊기면 위치는 null)
    playedSeconds: 0,
    lastPosition: null,
    lastPositionAt: null,
    playedUnknown: false,
    // 세션 유지 판정: 마지막으로 읽은 위치가 읽히지 않았는지, 직전 체크포인트 뒤 위치가 앞으로 움직였는지, 이 기록의 세션이 닫혔는지
    positionUnreadable: false,
    advancedSinceCheckpoint: false,
    sessionClosed: false,
    // 위치가 마지막으로 앞으로 움직인 시각, 10분 넘게 멈췄다 움직인 것을 봤는지, 그 뒤 또 움직였는지(새 시청으로 나눌 대상)
    lastAdvancedAt: null,
    gapSeen: false,
    resumedAfterGap: false,
  };
  attachVideoTracking();
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden && watchTracker) watchTracker.sawHidden = true;
});

// 전환 순간에 아직 없었거나 잘못 고른 <video>가 재생을 시작하면 그쪽으로 옮긴다.
// play는 버블링되지 않아 capture로 듣는다. 홈 미리보기·채널 예고편도 재생되므로 watch·shorts 주소일 때만 따른다.
document.addEventListener(
  "play",
  (event) => {
    if (!watchTracker || event.target === trackedVideoEl) return;
    if (!extractVideoId(location.href)) return;
    // 새 요소에 연결하면 바로 구간이 열리므로, 그 전에 오래 쉬었는지부터 본다(재생 시작 경로를 하나로)
    startNewWatchIfIdle();
    attachVideoTracking(event.target);
  },
  true,
);

// yt-navigate-finish/popstate에서 더 이상 별도로 리스닝하지 않는다.
// handleVideoChange가 스냅샷 캡처 이후 시점에 직접 resetWatchTracker를 호출한다.
// 최초 로드 시 한 번만 직접 호출한다.
resetWatchTracker();

// 탭을 갑자기 닫아도 마지막 기록 시점까지의 시청시간이 남도록, 재고 있는 영상의 시청시간을
// 주기적으로 체크포인트 키에 덮어쓴다. 영상 기록과 따로 두어 읽지 않고 한 번에 쓴다.
// background.js 재시도 큐가 오래된 체크포인트를 대신 보낸다. 접두사는 storage.js의
// WATCH_CHECKPOINT_PREFIX와, 간격은 WATCH_CHECKPOINT_STALE_MS보다 짧게 맞춘다(classic script라 import 불가).
const WATCH_CHECKPOINT_PREFIX = "watchcp__";
const WATCH_CHECKPOINT_INTERVAL_MS = 10 * 1000;
// 같은 탭에서 같은 영상을 다시 열 때 이어 쓰려고 남기는 이 탭의 마지막 기록. storage.js의 TAB_WATCH_PREFIX와 맞춘다.
// 체크포인트와 같은 시점(체크포인트 간격마다·영상을 떠날 때·탭을 닫을 때)에 한 번의 쓰기로 함께 남긴다.
const TAB_WATCH_PREFIX = "tabwatch__";
// 숨은 탭 재생은 그 기록의 시청 시간이 이만큼이 될 때까지만 세션을 늘린다. 서버 집계의 백그라운드 전환 기록 상한과 맞춘다
const BACKGROUND_WATCH_CAP_SECONDS = 3 * 60 * 60;

/**
 * 직전 체크포인트 뒤로 영상이 실제로 재생됐는가. 재생 위치가 앞으로 움직였을 때만 참이라 버퍼링·멈춘 라이브·절전은 빠진다.
 * 위치를 읽지 못하는 플레이어면 재생 구간이 열려 있는지로 본다.
 * @param {object} tracker - watchTracker
 * @returns {boolean}
 */
function playbackAdvancedSinceCheckpoint(tracker) {
  if (tracker.positionUnreadable) return tracker.segmentStartAt != null;
  return tracker.advancedSinceCheckpoint;
}

/**
 * 이번 체크포인트가 세션을 늘릴 재생인가(마지막 시청 시각을 씀). 기록의 세션이 이미 닫혔으면 늘리지 않는다.
 * 마지막 시청 뒤 10분이 지난 세션인지는 writeWatchCheckpoint가 따로 본다.
 * 숨은 탭은 기록 시청 시간이 백그라운드 상한 전일 때만 늘린다. 상한을 넘는 시간은 화면·리뷰·분석에 들어가지 않는다
 * @param {object} tracker - watchTracker
 * @param {{watchedSeconds: number}} stats - captureWatchStatsSnapshot 결과
 * @returns {boolean}
 */
function extendsSession(tracker, stats) {
  if (tracker.sessionClosed || !playbackAdvancedSinceCheckpoint(tracker)) {
    return false;
  }
  return (
    !document.hidden || stats.watchedSeconds < BACKGROUND_WATCH_CAP_SECONDS
  );
}

/**
 * background에 세션 종료 검사를 바로 맡긴다. 깬 직후 알람이 늦게 돌아도 오래된 세션을 곧 닫게 한다.
 * 못 보내도 1분 알람이 같은 검사를 하므로 보고하지 않는다
 * @returns {void}
 */
function requestSessionTimeoutCheck() {
  try {
    chrome.runtime
      .sendMessage({ type: "check-session-timeout" })
      .catch(() => {});
  } catch {
    // 컨텍스트가 무효화됐거나 메시지를 보낼 수 없는 환경
  }
}

function writeWatchCheckpoint() {
  const target = watchTracker?.checkpointTarget;
  const stats = captureWatchStatsSnapshot();
  if (!target?.eventId || !stats) return;
  const now = Date.now();
  const playing = extendsSession(watchTracker, stats);
  // 마지막 시청 뒤 10분이 지난 세션은 알람이 닫을 세션이라 늘리지 않는다. 절전에서 깬 직후처럼 알람보다 먼저 돌아도 되살리지 않는다
  const stale = playing && lastWatchedIsStale(now);
  if (stale) requestSessionTimeoutCheck();
  // 위치가 실제로 움직인 시각을 쓴다(못 읽으면 지금). 재생 중이면 방금 읽어 지금과 같고, 멈춘 뒤에는 멈춘 시각이다.
  // 이 탭이 아는 값(다른 탭이 쓴 값 포함)보다 이르면 쓰지 않아 값이 뒤로 가지 않는다
  const watchedAtMs = watchTracker.positionUnreadable
    ? now
    : (watchTracker.lastAdvancedAt ?? now);
  const extend =
    playing &&
    !stale &&
    (lastKnownWatchedAtMs == null || watchedAtMs > lastKnownWatchedAtMs);
  if (extend) noteLastWatchedAt(watchedAtMs);
  watchTracker.advancedSinceCheckpoint = false;
  const entries = {
    [`${WATCH_CHECKPOINT_PREFIX}${target.eventId}`]: {
      ...target,
      ...stats,
      at: now,
    },
  };
  // 재생 중이면 세션이 마지막 재생 10분 뒤에 닫히도록 같은 쓰기에 남긴다
  if (extend) entries.lastWatchedAt = new Date(watchedAtMs).toISOString();
  if (currentTabId != null && watchTracker.videoId) {
    entries[`${TAB_WATCH_PREFIX}${currentTabId}`] = {
      videoId: watchTracker.videoId,
      sessionId: target.sessionId,
      eventId: target.eventId,
      watchedSeconds: stats.watchedSeconds,
      wasBackgrounded: stats.wasBackgrounded,
      playedSeconds: stats.playedSeconds,
      endedAt: lastPlayingAt(watchTracker),
      ...(watchTracker.recorder && { anonymousId: watchTracker.recorder }),
    };
  }
  try {
    chrome.storage.local.set(entries).catch(() => {});
  } catch {
    // 확장 리로드·업데이트로 컨텍스트가 무효화되면 storage 접근 자체가 예외를 던진다
  }
}

/**
 * 체크포인트 주기마다 돈다. 위치가 10분 넘게 멈췄다 다시 움직인 기록은 나눌 때가 되면 새 시청으로 나누고, 아니면 체크포인트를 쓴다.
 * 영상을 떠날 때·탭을 닫을 때의 체크포인트에서는 나누지 않는다
 * @returns {void}
 */
function runWatchCheckpoint() {
  const tracker = watchTracker;
  if (tracker?.segmentStartAt != null) {
    // 공백을 본 뒤에는 지금 위치부터 읽어, 다시 움직였으면 이번에 나눈다
    if (
      tracker.gapSeen &&
      !tracker.resumedAfterGap &&
      tracker.lastPosition != null
    ) {
      samplePlayedPosition();
    }
    if (readyToSplitAfterGap(tracker) && startNewWatch()) return;
  }
  writeWatchCheckpoint();
}

setInterval(runWatchCheckpoint, WATCH_CHECKPOINT_INTERVAL_MS);

/**
 * 연구자 모드 초기화로 참여자 ID가 지워지거나 다른 참여자로 바뀌면, 보던 영상은 앞 참여자의 기록이라 더 재지 않는다.
 * 지금 재는 기록을 비우면 체크포인트·다음 영상으로 넘어갈 때의 확정·탭을 닫을 때의 기록이 모두 멈춘다.
 * @param {Object<string, {oldValue?: any, newValue?: any}>} changes
 * @param {string} area
 * @returns {void}
 */
function stopTrackingOnIdentityChange(changes, area) {
  if (area !== "local" || !changes.anonymousId) return;
  const identity = captureTrackedVideoIdentity();
  if (!identity) return;
  if (
    identity.anonymousId &&
    identity.anonymousId === changes.anonymousId.newValue
  ) {
    return;
  }
  clearTrackedVideo();
  resetWatchTracker();
}

/**
 * 재는 기록의 세션이 닫히면(현재 세션이 비거나 다른 세션으로 바뀜) 그 기록을 계속 재생해도 세션을 늘리지 않는다.
 * 바뀌기 전 값이 이 기록의 세션일 때만 본다. 앞 세션이 닫혔다는 알림이 새 기록 뒤에 늦게 와도 새 세션은 그대로 늘린다.
 * 앞 세션을 닫는 사이 시작된 세션은 잠깐 비었다가 되돌려지므로, 다시 이 기록의 세션이 되면 다시 늘린다(닫은 세션은 되돌리지 않는다)
 * @param {Object<string, {oldValue?: any, newValue?: any}>} changes
 * @param {string} area
 * @returns {void}
 */
function noteSessionClosed(changes, area) {
  if (area !== "local" || !changes.currentSession) return;
  const sessionId = watchTracker?.checkpointTarget?.sessionId;
  if (!sessionId) return;
  const { oldValue, newValue } = changes.currentSession;
  if (oldValue?.sessionId === sessionId && newValue?.sessionId !== sessionId) {
    watchTracker.sessionClosed = true;
  } else if (
    newValue?.sessionId === sessionId &&
    oldValue?.sessionId !== sessionId
  ) {
    watchTracker.sessionClosed = false;
  }
}

/**
 * 다른 탭(과 이 탭)이 쓴 마지막 시청 시각을 알아 둔다. 다른 탭이 재생 중이면 세션은 오래되지 않았다.
 * @param {Object<string, {oldValue?: any, newValue?: any}>} changes
 * @param {string} area
 * @returns {void}
 */
function noteLastWatchedAtChange(changes, area) {
  if (area !== "local" || !changes.lastWatchedAt) return;
  noteLastWatchedAt(changes.lastWatchedAt.newValue);
}

try {
  // 테스트용 저장소처럼 변경 이벤트가 없는 환경에서도 로드되게 한다
  chrome.storage.onChanged?.addListener(stopTrackingOnIdentityChange);
  chrome.storage.onChanged?.addListener(noteSessionClosed);
  chrome.storage.onChanged?.addListener(noteLastWatchedAtChange);
} catch {
  // 확장 리로드·업데이트로 컨텍스트가 무효화되면 chrome.* 접근이 예외를 던진다
}

// 탭 종료 시 마지막 영상의 시청시간을 최선노력으로 로컬에만 남긴다. sendBeacon은 POST만
// 지원해 이 값을 반영할 PATCH를 못 쓰므로, background.js의 재시도 큐가 다음 기회에
// 전송하게 한다. storage.local.set도 pagehide 시점 완주를 보장하진 않는다.
// trackedVideoIdentity(이 탭 자신의 메모리)만 쓴다. storage의 lastRecordedVideo는
// 다른 탭이 덮어썼을 수 있어 여기서 그걸 읽으면 다른 탭의 eventId를 이 탭의
// 시청시간으로 오염시킬 수 있다.
window.addEventListener("pagehide", () => {
  // 한 번의 쓰기라 아래 읽고-합쳐-쓰는 저장보다 닫히는 순간에 끝날 가능성이 높다
  writeWatchCheckpoint();
  const stats = captureWatchStatsSnapshot();
  if (!stats) return;
  const target = captureTrackedVideoIdentity();
  if (!target?.eventId) return;
  applyWatchStatsPatch(target, {
    ...stats,
    watchStatsSent: false,
    watchStatsSource: "final",
  });
});

// 테스트(Vitest)에서만 내부 함수를 꺼낸다. 콘텐츠 스크립트에는 module이 없어 이 블록은 실행되지 않는다.
// export 문은 classic script에서 SyntaxError라 쓸 수 없다.
/* global module */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    extractVideoId,
    parseEntryLocation,
    parseTitle,
    classifyNavigationTrigger,
    recordVideo,
    makeSessionId,
    handleVideoChange,
    captureWatchStatsSnapshot,
    captureTrackedVideoIdentity,
    rememberTrackedVideo,
    currentWatchedMs,
    resetWatchTracker,
    writeWatchCheckpoint,
    WATCH_CHECKPOINT_PREFIX,
    WATCH_CHECKPOINT_INTERVAL_MS,
    TAB_WATCH_PREFIX,
    SESSION_TIMEOUT_MS,
    BACKGROUND_WATCH_CAP_SECONDS,
  };
}
