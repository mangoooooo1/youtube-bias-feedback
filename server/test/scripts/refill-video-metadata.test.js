import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import {
  run,
  findIncompleteVideos,
  shouldFail,
} from "../../scripts/refill-video-metadata.js";

function createTestDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE video_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId TEXT NOT NULL,
      videoId TEXT NOT NULL,
      watchedAt TEXT NOT NULL
    );
    CREATE TABLE channel_metadata (
      channelId       TEXT PRIMARY KEY,
      channelTitle    TEXT,
      subscriberCount INTEGER,
      videoCount      INTEGER,
      topicCategories TEXT,
      keywords        TEXT
    );
    CREATE TABLE video_metadata (
      videoId         TEXT PRIMARY KEY,
      categoryId      TEXT,
      title           TEXT,
      durationSeconds INTEGER,
      viewCount       INTEGER,
      channelId       TEXT,
      description     TEXT,
      FOREIGN KEY (channelId) REFERENCES channel_metadata(channelId)
    );
  `);
  return db;
}

function addEvent(db, videoId) {
  db.prepare(
    "INSERT INTO video_events (anonymousId, videoId, watchedAt) VALUES ('anon-1', ?, '2026-12-08T12:00:00.000Z')",
  ).run(videoId);
}

function addMetadata(
  db,
  videoId,
  { categoryId = null, durationSeconds = null },
) {
  db.prepare(
    "INSERT INTO video_metadata (videoId, categoryId, durationSeconds) VALUES (?, ?, ?)",
  ).run(videoId, categoryId, durationSeconds);
}

function metadataRow(db, videoId) {
  return db
    .prepare(
      "SELECT categoryId, durationSeconds FROM video_metadata WHERE videoId = ?",
    )
    .get(videoId);
}

// 넘긴 id 중 durations에 있는 영상만 그 길이로 돌려준다(채널 없음)
function youtubeReturning(durations, { onRequest } = {}) {
  return vi.fn((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/channels")) {
      throw new Error("channels.list가 호출되면 안 된다");
    }
    onRequest?.();
    const ids = u.searchParams.get("id").split(",");
    return Promise.resolve({
      ok: true,
      json: async () => ({
        items: ids
          .filter((id) => id in durations)
          .map((id) => ({
            id,
            snippet: { categoryId: "10" },
            contentDetails: { duration: durations[id] },
          })),
      }),
    });
  });
}

function requestedVideoIds() {
  return global.fetch.mock.calls
    .flatMap(([url]) => new URL(url).searchParams.get("id").split(","))
    .sort();
}

describe("findIncompleteVideos", () => {
  it("영상 기록에 있으면서 메타데이터 행이 없거나 길이가 빈 영상만, 기록이 여러 개여도 한 번씩 고른다", () => {
    const db = createTestDb();
    addEvent(db, "v-missing");
    addEvent(db, "v-missing");
    addEvent(db, "v-nolength");
    addEvent(db, "v-empty");
    addEvent(db, "v-complete");
    addMetadata(db, "v-nolength", { categoryId: "20" });
    addMetadata(db, "v-empty", {});
    addMetadata(db, "v-complete", { categoryId: "10", durationSeconds: 300 });
    // 영상 기록이 없는 메타데이터 행은 분석에 쓰이지 않아 고르지 않는다
    addMetadata(db, "v-orphan", { categoryId: "10" });

    const result = findIncompleteVideos(db).sort((a, b) =>
      a.videoId.localeCompare(b.videoId),
    );

    expect(result).toEqual([
      { videoId: "v-empty", hasRow: true },
      { videoId: "v-missing", hasRow: false },
      { videoId: "v-nolength", hasRow: true },
    ]);
  });
});

describe("run", () => {
  const originalFetch = global.fetch;
  let db;

  beforeEach(() => {
    db = createTestDb();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("대상만 YouTube에 묻고 빈 칸을 채운 뒤, 아직 길이가 없는 라이브는 남은 것으로 센다", async () => {
    addEvent(db, "v-missing");
    addEvent(db, "v-nolength");
    addEvent(db, "v-live");
    addEvent(db, "v-complete");
    addMetadata(db, "v-nolength", { categoryId: "20" });
    addMetadata(db, "v-live", { categoryId: "20" });
    addMetadata(db, "v-complete", { categoryId: "10", durationSeconds: 300 });
    global.fetch = youtubeReturning({
      "v-missing": "PT5M",
      "v-nolength": "P1DT2H",
      "v-live": "P0D",
    });

    const summary = await run(db, "test-key");

    expect(requestedVideoIds()).toEqual(["v-live", "v-missing", "v-nolength"]);
    expect(metadataRow(db, "v-missing")).toEqual({
      categoryId: "10",
      durationSeconds: 300,
    });
    expect(metadataRow(db, "v-nolength")).toEqual({
      categoryId: "20",
      durationSeconds: 93600,
    });
    expect(metadataRow(db, "v-live")).toEqual({
      categoryId: "20",
      durationSeconds: null,
    });
    expect(summary).toEqual({
      targets: 3,
      fetched: 3,
      before: { missingRow: 1, nullDuration: 2 },
      after: { missingRow: 0, nullDuration: 1 },
    });
  });

  it("실행 중에 새로 들어온 기록은 이번 대상이 아니라 남은 수에 세지 않는다", async () => {
    addEvent(db, "v-missing");
    global.fetch = youtubeReturning(
      { "v-missing": "PT5M" },
      { onRequest: () => addEvent(db, "v-arrived") },
    );

    const summary = await run(db, "test-key");

    expect(summary.after).toEqual({ missingRow: 0, nullDuration: 0 });
  });

  it("채널 조회가 실패해도 빈 채널 행을 두고 분야·길이를 저장해, 남은 수에 세지 않는다", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    addEvent(db, "v-newchannel");
    global.fetch = vi.fn((url) => {
      if (new URL(url).pathname.endsWith("/channels")) {
        return Promise.resolve({ ok: false, status: 500 });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          items: [
            {
              id: "v-newchannel",
              snippet: { categoryId: "10", channelId: "ch-new" },
              contentDetails: { duration: "PT5M" },
            },
          ],
        }),
      });
    });

    const summary = await run(db, "test-key");

    expect(metadataRow(db, "v-newchannel")).toEqual({
      categoryId: "10",
      durationSeconds: 300,
    });
    expect(
      db
        .prepare(
          "SELECT channelTitle FROM channel_metadata WHERE channelId = ?",
        )
        .get("ch-new"),
    ).toEqual({ channelTitle: null });
    expect(summary.after).toEqual({ missingRow: 0, nullDuration: 0 });
  });

  it("대상이 없으면 YouTube를 부르지 않는다", async () => {
    addEvent(db, "v-complete");
    addMetadata(db, "v-complete", { categoryId: "10", durationSeconds: 300 });
    global.fetch = vi.fn();

    const summary = await run(db, "test-key");

    expect(global.fetch).not.toHaveBeenCalled();
    expect(summary).toEqual({
      targets: 0,
      fetched: 0,
      before: { missingRow: 0, nullDuration: 0 },
      after: { missingRow: 0, nullDuration: 0 },
    });
  });

  it("영상 조회가 모두 실패하면 응답 0개로 끝나 실패로 판정되고, 행은 만들지 않는다", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    addEvent(db, "v-missing");
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });

    const summary = await run(db, "test-key");

    expect(summary.fetched).toBe(0);
    expect(shouldFail(summary)).toBe(true);
    expect(metadataRow(db, "v-missing")).toBeUndefined();
  });
});

describe("shouldFail", () => {
  it("대상이 있는데 응답을 하나도 못 받으면 실패다", () => {
    expect(shouldFail({ targets: 2, fetched: 0 })).toBe(true);
  });

  it("대상이 없으면 실패가 아니다", () => {
    expect(shouldFail({ targets: 0, fetched: 0 })).toBe(false);
  });

  it("일부만 받아도 실패가 아니다(남은 영상은 다음 날 다시 묻는다)", () => {
    expect(shouldFail({ targets: 3, fetched: 1 })).toBe(false);
  });
});
