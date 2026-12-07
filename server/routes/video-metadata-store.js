// video_metadata/channel_metadata 캐시 조회·upsert 로직
//
// video_metadata.channelId -> channel_metadata.channelId는 실제 FK로 강제돼 있으므로
// channel_metadata를 먼저 upsert한 뒤에만 그 channelId를 참조하는 video_metadata 행을 넣을 수 있다.
// 채널 조회에 실패한 videoId는 이번엔 캐싱하지 않고 다음 시청 시 다시 시도한다. 그 채널이 계속 실패하면
// 빈 채널 행을 두고 영상(분야)을 저장하고, 빈 행은 그 채널의 새 영상이 올 때 다시 물어 채운다.
const {
  fetchVideoMetadata,
  fetchChannelMetadata,
} = require("../pipeline/youtube");

// 새 채널 조회가 처음 실패한 뒤 이 시간이 지나 또 실패하면 빈 행으로 둔다.
// YouTube 조회 쉬기(2분)가 끝난 뒤 확장 재전송(1분)으로 적어도 한 번은 다시 물을 시간이다
const CHANNEL_GIVE_UP_MS = 3 * 60 * 1000;
// channelId → 처음 실패한 시각(ms). 프로세스 메모리에만 둔다
const channelFirstFailedAt = new Map();

// 값이 모두 빈 채널 행: 확인해 보니 없거나, 조회가 계속 실패해 미룬 채널
const EMPTY_CHANNEL_SQL = [
  "channelTitle",
  "subscriberCount",
  "videoCount",
  "topicCategories",
  "keywords",
]
  .map((column) => `channel_metadata.${column} IS NULL`)
  .join(" AND ");

/**
 * videoIds 중 video_metadata 테이블에 아직 없는 것만 골라낸다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string[]} videoIds - 확인할 videoId 목록 (중복 가능)
 * @returns {string[]} 캐시에 없는 videoId 목록 (중복 제거됨)
 */
function findMissingVideoIds(db, videoIds) {
  const uniqueIds = [...new Set(videoIds)];
  if (uniqueIds.length === 0) return [];
  const placeholders = uniqueIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT videoId FROM video_metadata WHERE videoId IN (${placeholders})`,
    )
    .all(...uniqueIds);
  const cached = new Set(rows.map((r) => r.videoId));
  return uniqueIds.filter((id) => !cached.has(id));
}

/**
 * channelIds 중 channel_metadata 테이블에 아직 없는 것만 골라낸다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {(string|null|undefined)[]} channelIds - 확인할 channelId 목록 (중복·null 가능)
 * @returns {string[]} 캐시에 없는 channelId 목록 (중복·null 제거됨)
 */
function findMissingChannelIds(db, channelIds) {
  const uniqueIds = [...new Set(channelIds)].filter((id) => id != null);
  if (uniqueIds.length === 0) return [];
  const placeholders = uniqueIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT channelId FROM channel_metadata WHERE channelId IN (${placeholders})`,
    )
    .all(...uniqueIds);
  const cached = new Set(rows.map((r) => r.channelId));
  return uniqueIds.filter((id) => !cached.has(id));
}

/**
 * channelIds 중 channel_metadata에 값이 모두 빈 행으로 있는 것만 골라낸다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {(string|null|undefined)[]} channelIds - 확인할 channelId 목록 (중복·null 가능)
 * @returns {string[]} 빈 행인 channelId 목록 (중복·null 제거됨)
 */
function findEmptyChannelIds(db, channelIds) {
  const uniqueIds = [...new Set(channelIds)].filter((id) => id != null);
  if (uniqueIds.length === 0) return [];
  const placeholders = uniqueIds.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT channelId FROM channel_metadata
       WHERE channelId IN (${placeholders}) AND ${EMPTY_CHANNEL_SQL}`,
    )
    .all(...uniqueIds)
    .map((r) => r.channelId);
}

/**
 * 조회에 실패한 새 채널의 첫 실패 시각을 기억하고, giveUpMs가 지났으면 빈 행으로 둔다.
 * 빈 행이 생기면 그 채널을 참조하는 영상을 저장할 수 있다(분야는 영상 조회로 이미 받았다).
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string[]} failedChannelIds - 이번 조회에서 결과를 못 받은 channelId 목록
 * @param {number} giveUpMs - 첫 실패 뒤 빈 행으로 두기까지 기다릴 시간(ms). 0이면 바로 둔다
 * @returns {void}
 */
function giveUpLongFailedChannels(db, failedChannelIds, giveUpMs) {
  const now = Date.now();
  for (const channelId of failedChannelIds) {
    const firstFailedAt = channelFirstFailedAt.get(channelId) ?? now;
    if (now - firstFailedAt >= giveUpMs) {
      upsertChannelMetadata(db, channelId, null);
      channelFirstFailedAt.delete(channelId);
    } else {
      channelFirstFailedAt.set(channelId, firstFailedAt);
    }
  }
}

/**
 * 채널 메타데이터를 channel_metadata에 upsert한다.
 * data가 null이면(채널이 삭제됐거나 API 응답에 없음이 확인된 경우, 또는 조회가 계속 실패해 미룬 경우)
 * channelId만 있는 빈 행을 남긴다. 존재하지 않는 채널을 향한 video_metadata FK를 만족시키면서도
 * 매번 재조회하지 않게 한다. 이미 빈 행이 있으면 받은 값으로 채우고, 값이 있는 행은 덮어쓰지 않는다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string} channelId - upsert할 channelId
 * @param {{channelTitle?: string, subscriberCount?: number, videoCount?: number, topicCategories?: string, keywords?: string}|null} data - fetchChannelMetadata 결과 값
 * @returns {void}
 */
function upsertChannelMetadata(db, channelId, data) {
  db.prepare(
    `INSERT INTO channel_metadata
      (channelId, channelTitle, subscriberCount, videoCount, topicCategories, keywords)
     VALUES
      (@channelId, @channelTitle, @subscriberCount, @videoCount, @topicCategories, @keywords)
     ON CONFLICT(channelId) DO UPDATE SET
       channelTitle = excluded.channelTitle,
       subscriberCount = excluded.subscriberCount,
       videoCount = excluded.videoCount,
       topicCategories = excluded.topicCategories,
       keywords = excluded.keywords
     WHERE ${EMPTY_CHANNEL_SQL}`,
  ).run({
    channelId,
    channelTitle: data?.channelTitle ?? null,
    subscriberCount: data?.subscriberCount ?? null,
    videoCount: data?.videoCount ?? null,
    topicCategories: data?.topicCategories ?? null,
    keywords: data?.keywords ?? null,
  });
}

/**
 * 영상 메타데이터를 video_metadata에 upsert한다.
 * data가 null이면(영상이 삭제됐거나 API 응답에 없음이 확인된 경우) videoId만 있는 빈
 * 행을 남겨 세션 저장 때 다시 조회하지 않게 한다.
 * 이미 행이 있으면 빈 칸만 받은 값으로 채우고, 값이 있는 칸은 처음 받은 값을 유지한다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string} videoId - upsert할 videoId
 * @param {{categoryId?: number, title?: string, durationSeconds?: number, viewCount?: number, channelId?: string, description?: string}|null} data - fetchVideoMetadata 결과 값
 * @returns {void}
 */
function upsertVideoMetadata(db, videoId, data) {
  db.prepare(
    `INSERT INTO video_metadata
      (videoId, categoryId, title, durationSeconds, viewCount, channelId, description)
     VALUES
      (@videoId, @categoryId, @title, @durationSeconds, @viewCount, @channelId, @description)
     ON CONFLICT(videoId) DO UPDATE SET
       categoryId = COALESCE(video_metadata.categoryId, excluded.categoryId),
       title = COALESCE(video_metadata.title, excluded.title),
       durationSeconds = COALESCE(video_metadata.durationSeconds, excluded.durationSeconds),
       viewCount = COALESCE(video_metadata.viewCount, excluded.viewCount),
       channelId = COALESCE(video_metadata.channelId, excluded.channelId),
       description = COALESCE(video_metadata.description, excluded.description)`,
  ).run({
    videoId,
    categoryId: data?.categoryId ?? null,
    title: data?.title ?? null,
    durationSeconds: data?.durationSeconds ?? null,
    viewCount: data?.viewCount ?? null,
    channelId: data?.channelId ?? null,
    description: data?.description ?? null,
  });
}

/**
 * 넘긴 videoIds를 YouTube API로 조회해 저장한다. 행이 이미 있으면 빈 칸만 채운다.
 * channel_metadata -> video_metadata 순서(FK 방향)를 지키고, 채널 확보에 실패한
 * videoId는 이번엔 건너뛴다(채널이 유예 시간 넘게 실패하면 빈 채널 행을 두고 저장).
 * 빈 채널 행을 참조하는 영상은 바로 저장하고, 그 채널은 따로 다시 물어 받으면 채운다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string[]} videoIds - 조회할 videoId 목록 (중복 가능)
 * @param {string} apiKey - YouTube Data API 키
 * @param {{channelGiveUpMs?: number}} [options] - channelGiveUpMs: 새 채널 조회가 실패했을 때
 *   빈 행으로 두기까지 기다릴 시간(ms). 기본 CHANNEL_GIVE_UP_MS
 * @returns {Promise<{fetched: number}>} 응답을 받은 영상 수(없음으로 확인된 영상 포함). 조회가 모두 실패하면 0
 */
async function fetchAndStoreVideoMetadata(
  db,
  videoIds,
  apiKey,
  { channelGiveUpMs = CHANNEL_GIVE_UP_MS } = {},
) {
  if (videoIds.length === 0) return { fetched: 0 };

  const videoData = await fetchVideoMetadata(videoIds, apiKey);
  // 청크 전체 호출이 실패한 videoId는 videoData에 키 자체가 없다(fetchVideoMetadata
  // 계약) — 이번엔 저장하지 않고 다음에 다시 시도한다.
  const fetchedVideoIds = Object.keys(videoData);

  const referencedChannelIds = fetchedVideoIds
    .map((id) => videoData[id]?.channelId)
    .filter((id) => id != null);

  const missingChannelIds = findMissingChannelIds(db, referencedChannelIds);
  // 이번에 빈 행으로 둔 채널을 바로 다시 묻지 않게, 새 채널을 처리하기 전에 고른다
  const emptyChannelIds = findEmptyChannelIds(db, referencedChannelIds);
  if (missingChannelIds.length > 0) {
    const channelData = await fetchChannelMetadata(missingChannelIds, apiKey);
    for (const [channelId, data] of Object.entries(channelData)) {
      upsertChannelMetadata(db, channelId, data);
      channelFirstFailedAt.delete(channelId);
    }
    giveUpLongFailedChannels(
      db,
      missingChannelIds.filter((id) => !(id in channelData)),
      channelGiveUpMs,
    );
  }

  // 채널 행이 있으면(값이 비었어도) FK를 만족하므로 저장한다
  const unresolvedChannelIds = new Set(
    findMissingChannelIds(db, referencedChannelIds),
  );
  for (const videoId of fetchedVideoIds) {
    const data = videoData[videoId];
    if (data?.channelId != null && unresolvedChannelIds.has(data.channelId)) {
      continue;
    }
    upsertVideoMetadata(db, videoId, data);
  }

  // 새 채널과 따로 물어, 계속 실패하는 빈 채널이 새 채널 조회를 막지 않게 한다.
  // 실패해도 빈 행은 그대로 두고, 그 채널의 다음 새 영상 때 다시 묻는다
  if (emptyChannelIds.length > 0) {
    const refetched = await fetchChannelMetadata(emptyChannelIds, apiKey);
    for (const [channelId, data] of Object.entries(refetched)) {
      upsertChannelMetadata(db, channelId, data);
    }
  }

  return { fetched: fetchedVideoIds.length };
}

/**
 * videoIds 중 video_metadata에 없는 것만 골라 YouTube API로 채운다(세션 저장 경로).
 * apiKey가 없으면 아무 것도 하지 않는다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string[]} videoIds - 캐시를 채울 videoId 목록
 * @param {string|undefined} apiKey - YouTube Data API 키
 * @returns {Promise<void>}
 */
async function ensureVideoMetadata(db, videoIds, apiKey) {
  if (!apiKey) return;
  await fetchAndStoreVideoMetadata(
    db,
    findMissingVideoIds(db, videoIds),
    apiKey,
  );
}

/**
 * videoIds 순서·중복(재시청)을 그대로 유지한 채 categoryId 배열로 변환한다.
 * calculateDistribution이 다양성 계산 시 영상 개수(재시청 포함)로 가중하므로, 중복을 제거하면 안 된다.
 * 캐시에 없거나 categoryId 자체가 null인 영상은 null로 남기고, calculateDistribution이 null을 걸러낸다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string[]} videoIds - 순서·중복을 유지할 videoId 목록
 * @returns {(number|null)[]} videoIds와 같은 순서·길이의 categoryId 배열
 */
function getCategoryIdsForVideos(db, videoIds) {
  const uniqueIds = [...new Set(videoIds)];
  if (uniqueIds.length === 0) return [];
  const placeholders = uniqueIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT videoId, categoryId FROM video_metadata WHERE videoId IN (${placeholders})`,
    )
    .all(...uniqueIds);
  const categoryById = new Map(rows.map((r) => [r.videoId, r.categoryId]));
  return videoIds.map((id) => categoryById.get(id) ?? null);
}

/**
 * videoIds 순서·중복을 그대로 유지한 채 durationSeconds 배열로 변환한다(getCategoryIdsForVideos와
 * 동일한 계약). isValidWatch()가 절대/상대 시청 기준을 판정하는 데 쓰인다. 캐시에 없거나 값 자체가 없으면 null로 남긴다.
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @param {string[]} videoIds - 순서·중복을 유지할 videoId 목록
 * @returns {(number|null)[]} videoIds와 같은 순서·길이의 durationSeconds 배열
 */
function getDurationsForVideos(db, videoIds) {
  const uniqueIds = [...new Set(videoIds)];
  if (uniqueIds.length === 0) return [];
  const placeholders = uniqueIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT videoId, durationSeconds FROM video_metadata WHERE videoId IN (${placeholders})`,
    )
    .all(...uniqueIds);
  const durationById = new Map(rows.map((r) => [r.videoId, r.durationSeconds]));
  return videoIds.map((id) => durationById.get(id) ?? null);
}

// 리뷰에 쓰는 영상 제목. 확장이 보낸 제목(e.title)은 탭 제목을 읽어 다른 영상 것이 붙을 수 있어
// YouTube 메타데이터 제목(m.title)을 우선한다. 원본 e.title은 바꾸지 않는다.
// video_events는 e, video_metadata는 m으로 LEFT JOIN한 쿼리에서 쓴다.
const PREFERRED_TITLE_SQL = "COALESCE(NULLIF(TRIM(m.title), ''), e.title)";

module.exports = {
  PREFERRED_TITLE_SQL,
  ensureVideoMetadata,
  fetchAndStoreVideoMetadata,
  getCategoryIdsForVideos,
  getDurationsForVideos,
  findMissingVideoIds,
  findMissingChannelIds,
  upsertChannelMetadata,
  upsertVideoMetadata,
};
