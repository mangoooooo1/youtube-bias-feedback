/**
 * 메타데이터 다시 채우기 스크립트
 *
 * 영상 기록에 있는데 메타데이터 행이 없거나 영상 길이가 빈 영상을 YouTube에 다시 물어 빈 칸을 채운다.
 * 메타데이터는 세션을 저장할 때만 조회해서, 세션 행이 끝내 오지 않은 영상은 카테고리가 비고
 * 라이브는 끝난 뒤에도 길이가 비어 있다. 이미 있는 값은 바꾸지 않는다(upsertVideoMetadata).
 * 오늘 리뷰 마감(00:30)·기간 리뷰(04:00) 크론보다 먼저 돌아, 그 리뷰들이 채운 값을 쓰게 한다.
 *
 * 대상이 있는데 응답을 하나도 못 받으면(YouTube 장애·키 무효·쿼터 초과) 실패로 끝낸다.
 * 일부만 받았으면 남은 영상은 다음 날 다시 묻는다.
 *
 * 사용:
 *   node server/scripts/refill-video-metadata.js
 */
const path = require("path");

// cron으로 실행될 때는 server/.env가 자동으로 로드되지 않으므로 명시적으로 불러온다
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const {
  fetchAndStoreVideoMetadata,
} = require("../routes/video-metadata-store");

/**
 * 영상 기록에 있으면서 메타데이터 행이 없거나 영상 길이가 빈 영상(값이 모두 빈 행 포함).
 * @param {import("better-sqlite3").Database} db - DB 커넥션
 * @returns {{videoId: string, hasRow: boolean}[]}
 */
function findIncompleteVideos(db) {
  return db
    .prepare(
      `SELECT DISTINCT e.videoId, m.videoId IS NOT NULL AS hasRow
         FROM video_events e
         LEFT JOIN video_metadata m ON m.videoId = e.videoId
        WHERE m.videoId IS NULL OR m.durationSeconds IS NULL`,
    )
    .all()
    .map((r) => ({ videoId: r.videoId, hasRow: r.hasRow === 1 }));
}

/** 행 없음·길이 없음별 영상 수 */
function countByKind(videos) {
  const missingRow = videos.filter((v) => !v.hasRow).length;
  return { missingRow, nullDuration: videos.length - missingRow };
}

async function run(db, apiKey) {
  const targets = findIncompleteVideos(db);
  const targetIds = new Set(targets.map((v) => v.videoId));
  // 다시 물을 기회가 다음 날뿐이라, 채널 조회가 실패하면 기다리지 않고 빈 채널 행을 두고 분야·길이를 저장한다
  const { fetched } = await fetchAndStoreVideoMetadata(
    db,
    [...targetIds],
    apiKey,
    { channelGiveUpMs: 0 },
  );
  // 실행 중에 새로 들어온 기록은 이번 대상이 아니라 세지 않는다
  const remaining = findIncompleteVideos(db).filter((v) =>
    targetIds.has(v.videoId),
  );

  const before = countByKind(targets);
  const after = countByKind(remaining);
  console.log(
    `[refill-video-metadata] 완료 — 대상 ${targets.length}개(행 없음 ${before.missingRow}·길이 없음 ${before.nullDuration}), 응답 ${fetched}개, 남음(행 없음 ${after.missingRow}·길이 없음 ${after.nullDuration})`,
  );

  return { targets: targets.length, fetched, before, after };
}

/** 대상이 있는데 응답을 하나도 못 받았으면 실패. 일부만 받았으면 남은 영상은 다음 날 다시 묻는다 */
function shouldFail({ targets, fetched }) {
  return targets > 0 && fetched === 0;
}

async function main() {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) {
    // 키 없이 돌면 아무것도 채우지 못한 채 성공으로 끝나므로 실패로 끝낸다
    console.error(
      "[refill-video-metadata] YOUTUBE_API_KEY 환경변수가 필요합니다.",
    );
    process.exit(1);
  }

  const { db, initializeDB } = require("../db");
  initializeDB();

  let summary;
  try {
    summary = await run(db, apiKey);
  } finally {
    db.close();
  }

  if (shouldFail(summary)) {
    console.error(
      `[refill-video-metadata] 실패 판정 — 대상 ${summary.targets}개 중 응답 0개`,
    );
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[refill-video-metadata] 실패:", err.message);
    process.exitCode = 1;
  });
}

module.exports = { run, findIncompleteVideos, shouldFail };
