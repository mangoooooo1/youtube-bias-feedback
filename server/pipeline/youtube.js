// 서버 측 YouTube Data API v3 호출
// video_metadata/channel_metadata 캐시 미스를 채우기 위한 순수 조회 모듈
//
// description(영상)/keywords(채널)는 원문 보관 전용이다.
// 결측률·콘텐츠 무관 노이즈가 커 LLM 프롬프트·사용자 응답 등 실시간 기능에 절대 반영하지 않는다.
// 이 두 필드를 읽어 새 기능에 쓰는 PR을 리뷰할 때는 이 정책이 바뀐 근거(재검증 결과 등)가 있는지 반드시 확인할 것.
const { oneLine } = require("../log-line");

const VIDEOS_API_URL = "https://www.googleapis.com/youtube/v3/videos";
const CHANNELS_API_URL = "https://www.googleapis.com/youtube/v3/channels";
// id 파라미터 1회 요청당 최대 개수(YouTube Data API 제약). 쿼터 비용은 이 개수와
// 무관하게 요청 1회당 고정이라, 가능한 한 이 크기로 묶어 보내는 것 자체가 쿼터 절감이다.
const BATCH_SIZE = 50;
const TIMEOUT_MS = 10000;

// 같은 조회 주소에서 서로 다른 요청이 이만큼 실패하면 그 조회를 PAUSE_MS 동안 쉰다.
// 세션이 1분마다 다시 와도 호출이 참여자 수만큼 늘지 않게 한다. 2분이면 30분에 실패 로그가 5번 넘게 남아 알림은 그대로 온다
// 채널 조회가 쉬어도 영상 조회는 계속해, 이미 있는 채널의 영상과 분야는 저장된다
const FAILURES_TO_PAUSE = 3;
const PAUSE_MS = 2 * 60 * 1000;

// 아래 둘 다 조회 주소(영상·채널)별이고 프로세스 메모리에만 둔다. 재시작하면 처음부터 다시 센다
// 조회 주소 → 쉬기가 끝나는 시각(ms)
const pausedUntil = new Map();
// 조회 주소 → 마지막 성공 뒤 실패한 id 묶음. 같은 세션이 되풀이한 실패는 한 번으로 센다
const failedSinceSuccess = new Map();

/**
 * 실패한 요청을 기록하고, 그 주소에서 서로 다른 요청 실패가 FAILURES_TO_PAUSE개면 그 주소를 쉬게 한다.
 * 쉬고 난 뒤 첫 요청도 실패하면 기록이 그대로라 바로 다시 쉰다.
 * @param {string} url - 조회 주소
 * @param {URLSearchParams} params - 요청 파라미터(id로 요청을 구분한다)
 * @returns {void}
 */
function recordFailure(url, params) {
  const failed = failedSinceSuccess.get(url) ?? new Set();
  if (failed.size < FAILURES_TO_PAUSE) failed.add(params.get("id"));
  failedSinceSuccess.set(url, failed);
  if (failed.size >= FAILURES_TO_PAUSE) {
    pausedUntil.set(url, Date.now() + PAUSE_MS);
  }
}

/**
 * 배열을 지정한 크기 단위로 나눈다.
 * @param {Array} arr - 나눌 배열
 * @param {number} size - 청크 하나의 최대 크기
 * @returns {Array[]} 크기 size 이하로 나뉜 배열들의 배열
 */
function chunkArray(arr, size) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

/**
 * id 배열을 받아 모든 값이 null인 맵을 만든다. 조회 실패/결측 기본값으로 쓰인다.
 * @param {string[]} ids - 키로 쓸 id 목록
 * @returns {Object<string, null>} 각 id를 null에 매핑한 객체
 */
function nullMap(ids) {
  return Object.fromEntries(ids.map((id) => [id, null]));
}

/**
 * YouTube 영상 길이(ISO 8601 duration)를 초 단위로 변환한다.
 * 보통 PT#H#M#S이고, 하루가 넘으면 P#DT#H#M#S, 라이브·예정 영상은 P0D다.
 * 0초는 길이를 모르는 값으로 보고 null을 반환한다.
 * @param {string} duration - ISO 8601 duration 문자열 (예: "PT1H2M3S", "P1DT2H")
 * @returns {number|null} 총 초, 형식이 다르거나 0초면 null
 */
function parseIso8601Duration(duration) {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
    duration ?? "",
  );
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  const total =
    Number(days ?? 0) * 86400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  return total > 0 ? total : null;
}

/**
 * 채널마다 topicCategories 배열의 순서·개수가 달라 단순 문자열 비교로는 그룹화가
 * 과소평가되는 문제를 보정하기 위해 정렬한 뒤 저장한다.
 * @param {string[]} topicCategories - 채널의 topicCategories 배열
 * @returns {string|null} 정렬 후 JSON 직렬화한 문자열, 빈 배열/비배열이면 null
 */
function normalizeTopicCategories(topicCategories) {
  if (!Array.isArray(topicCategories) || topicCategories.length === 0) {
    return null;
  }
  return JSON.stringify([...topicCategories].sort());
}

/**
 * 지정한 URL에 타임아웃을 두고 GET 요청을 보내 JSON 응답을 반환한다.
 * 네트워크 오류·타임아웃·비정상 응답 상태는 모두 null로 흡수한다.
 * 이 주소가 쉬는 중이면 묻지 않고 null을 돌려준다.
 * @param {string} url - 요청할 API 엔드포인트
 * @param {URLSearchParams} params - 쿼리 파라미터
 * @returns {Promise<Object|null>} 파싱된 JSON 응답, 실패·쉬는 중이면 null
 */
async function fetchJson(url, params) {
  // 로그를 남기지 않아 알림은 실제로 실패한 호출만 센다
  if (Date.now() < (pausedUntil.get(url) ?? 0)) return null;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(`${url}?${params}`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`[youtube] API 오류: ${response.status}`);
      recordFailure(url, params);
      return null;
    }
    const data = await response.json();
    failedSinceSuccess.delete(url);
    return data;
  } catch (error) {
    console.warn("[youtube] 네트워크 오류:", oneLine(error.message));
    recordFailure(url, params);
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * videoId 최대 BATCH_SIZE개를 한 번의 videos.list 호출로 조회한다.
 * @param {string[]} videoIds - 조회할 videoId 목록 (BATCH_SIZE 이하)
 * @param {string} apiKey - YouTube Data API 키
 * @returns {Promise<Object<string, object|null>>} videoId -> { categoryId, title, durationSeconds, viewCount, channelId, description } | null.
 *   호출 자체가 실패하면(네트워크 오류/쿼터 초과 등) 빈 객체를 반환한다.
 */
async function fetchVideoChunk(videoIds, apiKey) {
  const params = new URLSearchParams({
    part: "snippet,contentDetails,statistics",
    id: videoIds.join(","),
    key: apiKey,
  });
  const data = await fetchJson(VIDEOS_API_URL, params);
  // 청크 전체 호출이 실패하면(네트워크 오류/쿼터 초과 등) 빈 객체를 반환한다.
  if (!data) return {};

  // 응답은 성공했지만 삭제/비공개라 items에 없는 영상은 확정적으로 결측(null)이다.
  const result = nullMap(videoIds);
  for (const item of data.items ?? []) {
    result[item.id] = {
      categoryId: item.snippet?.categoryId ?? null,
      title: item.snippet?.title ?? null,
      // 쇼츠(<=60초) 여부 이진 판별 용도로만 사용(실제 시청 시간이 아님)
      durationSeconds: parseIso8601Duration(item.contentDetails?.duration),
      viewCount:
        item.statistics?.viewCount !== undefined
          ? Number(item.statistics.viewCount)
          : null,
      channelId: item.snippet?.channelId ?? null,
      // 원문 보관 전용
      description: item.snippet?.description ?? null,
    };
  }
  return result;
}

/**
 * channelId 최대 BATCH_SIZE개를 한 번의 channels.list 호출로 조회한다.
 * @param {string[]} channelIds - 조회할 channelId 목록 (BATCH_SIZE 이하)
 * @param {string} apiKey - YouTube Data API 키
 * @returns {Promise<Object<string, object|null>>} channelId -> { channelTitle, subscriberCount, videoCount, topicCategories, keywords } | null.
 *   호출 자체가 실패하면 빈 객체를 반환한다.
 */
async function fetchChannelChunk(channelIds, apiKey) {
  const params = new URLSearchParams({
    part: "snippet,statistics,topicDetails,brandingSettings",
    id: channelIds.join(","),
    key: apiKey,
  });
  const data = await fetchJson(CHANNELS_API_URL, params);
  // videos.list와 동일한 이유로, 청크 전체 실패 시 빈 객체를 반환한다(위 fetchVideoChunk 주석 참고).
  if (!data) return {};

  const result = nullMap(channelIds);
  for (const item of data.items ?? []) {
    result[item.id] = {
      channelTitle: item.snippet?.title ?? null,
      // 구독자 수를 비공개로 설정한 채널은 hiddenSubscriberCount=true이고
      // subscriberCount 필드 자체가 없다 — 그 경우 null로 남는다.
      subscriberCount:
        item.statistics?.subscriberCount !== undefined
          ? Number(item.statistics.subscriberCount)
          : null,
      videoCount:
        item.statistics?.videoCount !== undefined
          ? Number(item.statistics.videoCount)
          : null,
      topicCategories: normalizeTopicCategories(
        item.topicDetails?.topicCategories,
      ),
      // 원문 보관 전용 — tags와 동일 계열 위험으로 실시간 기능에는 미반영(보고서 4·5절)
      keywords: item.brandingSettings?.channel?.keywords ?? null,
    };
  }
  return result;
}

/**
 * 캐시에 없는 videoId들의 메타데이터를 YouTube Data API에서 조회한다.
 * 중복 제거 후 BATCH_SIZE 단위로 청크를 나눠 순차 조회한다.
 * @param {string[]} videoIds - 조회할 videoId 목록 (중복 가능)
 * @param {string} apiKey - YouTube Data API 키
 * @returns {Promise<Object<string, object|null>>} videoId -> { categoryId, title, durationSeconds, viewCount, channelId, description } | null
 *   (null = 확인 결과 존재하지 않는 영상). 청크 전체 호출이 실패한 videoId는 결과 맵에
 *   키 자체가 없다 — 호출부가 이 경우를 재시도 대상으로 구분해야 한다.
 */
async function fetchVideoMetadata(videoIds, apiKey) {
  const uniqueIds = [...new Set(videoIds)];
  const results = {};
  for (const chunk of chunkArray(uniqueIds, BATCH_SIZE)) {
    Object.assign(results, await fetchVideoChunk(chunk, apiKey));
  }
  return results;
}

/**
 * 캐시에 없는 channelId들의 메타데이터를 YouTube Data API에서 조회한다.
 * 중복 제거 후 BATCH_SIZE 단위로 청크를 나눠 순차 조회한다.
 * @param {string[]} channelIds - 조회할 channelId 목록 (중복 가능)
 * @param {string} apiKey - YouTube Data API 키
 * @returns {Promise<Object<string, object|null>>} channelId -> { channelTitle, subscriberCount, videoCount, topicCategories, keywords } | null
 *   (null = 확인 결과 존재하지 않는 채널). 청크 전체 호출이 실패한 channelId는 결과 맵에
 *   키 자체가 없다 — 호출부가 이 경우를 재시도 대상으로 구분해야 한다.
 */
async function fetchChannelMetadata(channelIds, apiKey) {
  const uniqueIds = [...new Set(channelIds)];
  const results = {};
  for (const chunk of chunkArray(uniqueIds, BATCH_SIZE)) {
    Object.assign(results, await fetchChannelChunk(chunk, apiKey));
  }
  return results;
}

module.exports = {
  fetchVideoMetadata,
  fetchChannelMetadata,
  parseIso8601Duration,
  normalizeTopicCategories,
};
