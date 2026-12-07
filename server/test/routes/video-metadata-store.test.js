import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";
import Database from "better-sqlite3-multiple-ciphers";
import {
  ensureVideoMetadata,
  fetchAndStoreVideoMetadata,
  findMissingVideoIds,
  findMissingChannelIds,
  upsertChannelMetadata,
  upsertVideoMetadata,
} from "../../routes/video-metadata-store.js";

// video-metadata-store.js는 CommonJS require()로 pipeline/youtube.js를 불러오는데,
// 이 저장소의 vitest 설정에서는 require() 호출이 vi.mock()의 가로채기를 우회한다
// 그래서 today-review-generate.test.js와 동일하게 global.fetch를 스텁해 실제 모듈이 그 스텁을 타고 동작하게 한다.
function jsonResponse(body) {
  return { ok: true, json: async () => body };
}

function createTestDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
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

describe("findMissingVideoIds / findMissingChannelIds", () => {
  let db;
  beforeEach(() => {
    db = createTestDb();
  });

  it("캐시에 없는 id만 반환한다", () => {
    upsertChannelMetadata(db, "chan1", { channelTitle: "채널1" });
    upsertVideoMetadata(db, "v1", { categoryId: "10", channelId: "chan1" });

    expect(findMissingVideoIds(db, ["v1", "v2"])).toEqual(["v2"]);
    expect(findMissingChannelIds(db, ["chan1", "chan2"])).toEqual(["chan2"]);
  });

  it("중복 id는 한 번만 결과에 담는다", () => {
    expect(findMissingVideoIds(db, ["v1", "v1", "v2"])).toEqual(["v1", "v2"]);
  });
});

describe("upsertChannelMetadata / upsertVideoMetadata", () => {
  let db;
  beforeEach(() => {
    db = createTestDb();
  });

  it("data가 null이면 id만 있는 빈 행을 남긴다(확정 결측)", () => {
    upsertChannelMetadata(db, "chan1", null);
    const row = db
      .prepare("SELECT * FROM channel_metadata WHERE channelId = ?")
      .get("chan1");
    expect(row).toEqual({
      channelId: "chan1",
      channelTitle: null,
      subscriberCount: null,
      videoCount: null,
      topicCategories: null,
      keywords: null,
    });
  });

  it("이미 존재하는 id를 다시 upsert해도 덮어쓰지 않는다(스냅샷 고정, 동시 요청 안전)", () => {
    upsertVideoMetadata(db, "v1", { categoryId: "10", title: "원본" });
    upsertVideoMetadata(db, "v1", {
      categoryId: "99",
      title: "덮어쓰기 시도",
    });

    const row = db
      .prepare("SELECT categoryId, title FROM video_metadata WHERE videoId = ?")
      .get("v1");
    expect(row).toEqual({ categoryId: "10", title: "원본" });
  });

  it("길이만 빈 행에 다시 저장하면 길이만 채우고, 제목·조회수는 처음 값을 유지한다", () => {
    upsertVideoMetadata(db, "v1", {
      categoryId: "20",
      title: "라이브",
      viewCount: 10,
    });
    upsertVideoMetadata(db, "v1", {
      categoryId: "20",
      title: "라이브 다시보기",
      durationSeconds: 7200,
      viewCount: 999,
    });

    const row = db
      .prepare(
        "SELECT title, durationSeconds, viewCount FROM video_metadata WHERE videoId = ?",
      )
      .get("v1");
    expect(row).toEqual({
      title: "라이브",
      durationSeconds: 7200,
      viewCount: 10,
    });
  });

  it("값이 모두 빈 행은 받은 값으로 채운다", () => {
    upsertChannelMetadata(db, "chan1", { channelTitle: "채널1" });
    upsertVideoMetadata(db, "v1", null);
    upsertVideoMetadata(db, "v1", {
      categoryId: "10",
      title: "다시 공개된 영상",
      durationSeconds: 300,
      viewCount: 5,
      channelId: "chan1",
      description: "설명",
    });

    const row = db
      .prepare("SELECT * FROM video_metadata WHERE videoId = ?")
      .get("v1");
    expect(row).toEqual({
      videoId: "v1",
      categoryId: "10",
      title: "다시 공개된 영상",
      durationSeconds: 300,
      viewCount: 5,
      channelId: "chan1",
      description: "설명",
    });
  });

  it("다시 확인해도 없음(null)으로 저장하면 기존 값을 지우지 않는다", () => {
    upsertVideoMetadata(db, "v1", {
      categoryId: "10",
      title: "원본",
      durationSeconds: 300,
    });
    upsertVideoMetadata(db, "v1", null);

    const row = db
      .prepare(
        "SELECT categoryId, title, durationSeconds FROM video_metadata WHERE videoId = ?",
      )
      .get("v1");
    expect(row).toEqual({
      categoryId: "10",
      title: "원본",
      durationSeconds: 300,
    });
  });

  it("빈 채널 행은 나중에 받은 값으로 채우고, 값이 있는 채널 행은 덮어쓰지 않는다", () => {
    const channelRow = () =>
      db
        .prepare(
          "SELECT channelTitle, subscriberCount FROM channel_metadata WHERE channelId = ?",
        )
        .get("chan1");

    upsertChannelMetadata(db, "chan1", null);
    upsertChannelMetadata(db, "chan1", {
      channelTitle: "채널1",
      subscriberCount: 5,
    });
    expect(channelRow()).toEqual({ channelTitle: "채널1", subscriberCount: 5 });

    upsertChannelMetadata(db, "chan1", { channelTitle: "덮어쓰기 시도" });
    expect(channelRow()).toEqual({ channelTitle: "채널1", subscriberCount: 5 });
  });

  it("channel_metadata에 없는 channelId를 참조하는 video_metadata는 FK 위반으로 거부된다", () => {
    expect(() =>
      upsertVideoMetadata(db, "v1", {
        categoryId: "10",
        channelId: "no-such-channel",
      }),
    ).toThrow(/FOREIGN KEY/i);
  });
});

describe("ensureVideoMetadata", () => {
  let db;
  const originalFetch = global.fetch;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("apiKey가 없으면 아무 것도 하지 않는다(fetch 호출 안 함)", async () => {
    global.fetch = vi.fn();
    await ensureVideoMetadata(db, ["v1"], undefined);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("이미 캐시된 videoId만 있으면 API를 호출하지 않는다", async () => {
    upsertChannelMetadata(db, "chan1", { channelTitle: "채널1" });
    upsertVideoMetadata(db, "v1", { categoryId: "10", channelId: "chan1" });
    global.fetch = vi.fn();

    await ensureVideoMetadata(db, ["v1"], "test-key");

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("정상 케이스 — channel_metadata를 먼저 넣고 video_metadata를 넣는다(FK 순서)", async () => {
    global.fetch = vi.fn((url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/videos")) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                id: "v1",
                snippet: {
                  categoryId: "10",
                  title: "영상1",
                  channelId: "chan1",
                },
                contentDetails: { duration: "PT5M" },
                statistics: { viewCount: "100" },
              },
            ],
          }),
        );
      }
      if (path.endsWith("/channels")) {
        return Promise.resolve(
          jsonResponse({
            items: [{ id: "chan1", snippet: { title: "채널1" } }],
          }),
        );
      }
      throw new Error(`unexpected url: ${url}`);
    });

    await ensureVideoMetadata(db, ["v1"], "test-key");

    // videos.list가 channels.list보다 먼저 호출됐는지(호출 순서) 확인
    const calledPaths = global.fetch.mock.calls.map(
      ([url]) => new URL(url).pathname,
    );
    expect(calledPaths).toEqual(["/youtube/v3/videos", "/youtube/v3/channels"]);

    const channelRow = db
      .prepare("SELECT channelTitle FROM channel_metadata WHERE channelId = ?")
      .get("chan1");
    expect(channelRow.channelTitle).toBe("채널1");

    const videoRow = db
      .prepare(
        "SELECT categoryId, channelId FROM video_metadata WHERE videoId = ?",
      )
      .get("v1");
    expect(videoRow).toEqual({ categoryId: "10", channelId: "chan1" });
  });

  it("이미 캐시된 channelId를 참조하면 channels.list를 다시 호출하지 않는다", async () => {
    upsertChannelMetadata(db, "chan1", { channelTitle: "기존 채널" });
    global.fetch = vi.fn((url) => {
      if (new URL(url).pathname.endsWith("/channels")) {
        throw new Error("channels.list가 호출되면 안 된다");
      }
      return Promise.resolve(
        jsonResponse({
          items: [
            { id: "v1", snippet: { categoryId: "10", channelId: "chan1" } },
          ],
        }),
      );
    });

    await ensureVideoMetadata(db, ["v1"], "test-key");

    const videoRow = db
      .prepare("SELECT channelId FROM video_metadata WHERE videoId = ?")
      .get("v1");
    expect(videoRow.channelId).toBe("chan1");
  });

  it("확정 결측(null) videoId는 channelId 없이 빈 행으로 캐싱한다", async () => {
    global.fetch = vi.fn((url) => {
      if (new URL(url).pathname.endsWith("/channels")) {
        throw new Error("channels.list가 호출되면 안 된다");
      }
      return Promise.resolve(jsonResponse({ items: [] }));
    });

    await ensureVideoMetadata(db, ["deleted1"], "test-key");

    const row = db
      .prepare("SELECT * FROM video_metadata WHERE videoId = ?")
      .get("deleted1");
    expect(row.channelId).toBeNull();
  });

  it("videos.list 청크 전체가 실패하면 아무 것도 캐싱하지 않는다 — 다음에 재시도", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 403 });

    await ensureVideoMetadata(db, ["v1"], "test-key");

    const row = db
      .prepare("SELECT * FROM video_metadata WHERE videoId = ?")
      .get("v1");
    expect(row).toBeUndefined();
  });

  it("channels.list 청크 전체가 실패하면 그 채널을 참조하는 videoId는 이번엔 캐싱하지 않는다(다른 이미 캐시된 채널의 영상은 정상 캐싱)", async () => {
    // chan_ok는 이미 캐시돼 있어 channels.list 대상에서 제외되고, chan_fail만 조회 대상이 된다.
    upsertChannelMetadata(db, "chan_ok", { channelTitle: "정상 채널" });

    global.fetch = vi.fn((url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/videos")) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                id: "v1",
                snippet: { categoryId: "10", channelId: "chan_fail" },
              },
              {
                id: "v2",
                snippet: { categoryId: "20", channelId: "chan_ok" },
              },
            ],
          }),
        );
      }
      // chan_fail 조회(channels.list) 자체가 실패
      return Promise.resolve({ ok: false, status: 500 });
    });

    await ensureVideoMetadata(db, ["v1", "v2"], "test-key");

    const v1Row = db
      .prepare("SELECT * FROM video_metadata WHERE videoId = ?")
      .get("v1");
    expect(v1Row).toBeUndefined();

    const v2Row = db
      .prepare("SELECT channelId FROM video_metadata WHERE videoId = ?")
      .get("v2");
    expect(v2Row.channelId).toBe("chan_ok");
  });

  it("channelId가 없는 영상(null)은 채널 조회 없이 바로 캐싱한다", async () => {
    global.fetch = vi.fn((url) => {
      if (new URL(url).pathname.endsWith("/channels")) {
        throw new Error("channels.list가 호출되면 안 된다");
      }
      return Promise.resolve(
        jsonResponse({
          items: [{ id: "v1", snippet: { categoryId: "10" } }],
        }),
      );
    });

    await ensureVideoMetadata(db, ["v1"], "test-key");

    const row = db
      .prepare("SELECT channelId FROM video_metadata WHERE videoId = ?")
      .get("v1");
    expect(row.channelId).toBeNull();
  });
});

describe("fetchAndStoreVideoMetadata", () => {
  let db;
  const originalFetch = global.fetch;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("행이 있어도 넘긴 영상은 다시 조회해 빈 칸을 채우고, 응답받은 영상 수를 돌려준다", async () => {
    upsertChannelMetadata(db, "chan1", { channelTitle: "채널1" });
    upsertVideoMetadata(db, "live1", {
      categoryId: "20",
      title: "라이브",
      channelId: "chan1",
    });
    global.fetch = vi.fn((url) => {
      if (new URL(url).pathname.endsWith("/channels")) {
        throw new Error("channels.list가 호출되면 안 된다");
      }
      return Promise.resolve(
        jsonResponse({
          items: [
            {
              id: "live1",
              snippet: {
                categoryId: "20",
                title: "라이브 다시보기",
                channelId: "chan1",
              },
              contentDetails: { duration: "PT2H" },
            },
          ],
        }),
      );
    });

    const result = await fetchAndStoreVideoMetadata(db, ["live1"], "test-key");

    expect(result).toEqual({ fetched: 1 });
    const row = db
      .prepare(
        "SELECT title, durationSeconds FROM video_metadata WHERE videoId = ?",
      )
      .get("live1");
    expect(row).toEqual({ title: "라이브", durationSeconds: 7200 });
  });

  it("값이 모두 빈 행이 새 채널을 가리키게 되면 채널을 먼저 넣고 영상 행을 채운다", async () => {
    upsertVideoMetadata(db, "v1", null);
    global.fetch = vi.fn((url) => {
      if (new URL(url).pathname.endsWith("/videos")) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                id: "v1",
                snippet: { categoryId: "10", channelId: "chan1" },
                contentDetails: { duration: "PT5M" },
              },
            ],
          }),
        );
      }
      return Promise.resolve(
        jsonResponse({ items: [{ id: "chan1", snippet: { title: "채널1" } }] }),
      );
    });

    await fetchAndStoreVideoMetadata(db, ["v1"], "test-key");

    const channelRow = db
      .prepare("SELECT channelTitle FROM channel_metadata WHERE channelId = ?")
      .get("chan1");
    expect(channelRow).toEqual({ channelTitle: "채널1" });
    const videoRow = db
      .prepare(
        "SELECT categoryId, durationSeconds, channelId FROM video_metadata WHERE videoId = ?",
      )
      .get("v1");
    expect(videoRow).toEqual({
      categoryId: "10",
      durationSeconds: 300,
      channelId: "chan1",
    });
  });

  it("영상 조회가 모두 실패하면 응답받은 영상 수 0을 돌려주고 행을 바꾸지 않는다", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    upsertVideoMetadata(db, "v1", { categoryId: "10" });
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 403 });

    const result = await fetchAndStoreVideoMetadata(db, ["v1"], "test-key");

    expect(result).toEqual({ fetched: 0 });
    const row = db
      .prepare(
        "SELECT categoryId, durationSeconds FROM video_metadata WHERE videoId = ?",
      )
      .get("v1");
    expect(row).toEqual({ categoryId: "10", durationSeconds: null });
  });
});

// 채널 실패 기억과 YouTube 쉬기 상태가 모듈에 남아, 테스트마다 두 모듈을 새로 불러 처음 상태에서 시작한다
describe("채널 조회가 계속 실패할 때", () => {
  const nodeRequire = createRequire(import.meta.url);
  const STORE_PATH = nodeRequire.resolve(
    "../../routes/video-metadata-store.js",
  );
  const YOUTUBE_PATH = nodeRequire.resolve("../../pipeline/youtube.js");
  const GIVE_UP_MS = 3 * 60 * 1000;
  const START = new Date("2026-12-21T01:00:00Z").getTime();
  const CHANNEL_OF = {
    v1: "ch1",
    v2: "ch1",
    v3: "ch2",
    v4: "ch3",
    v5: "ch4",
    v6: "chOK",
  };
  const originalFetch = global.fetch;
  let store;
  let db;
  let respondChannels;

  const failed = () => ({ ok: false, status: 500 });
  const found = (ids) =>
    jsonResponse({
      items: ids.map((id) => ({ id, snippet: { title: `채널 ${id}` } })),
    });

  const ensure = (videoIds) =>
    store.ensureVideoMetadata(db, videoIds, "test-key");
  const videoRow = (id) =>
    db
      .prepare(
        "SELECT categoryId, channelId FROM video_metadata WHERE videoId = ?",
      )
      .get(id);
  const channelRow = (id) =>
    db
      .prepare("SELECT channelTitle FROM channel_metadata WHERE channelId = ?")
      .get(id);
  const channelRequests = () =>
    global.fetch.mock.calls
      .map(([url]) => new URL(url))
      .filter((u) => u.pathname.endsWith("/channels"))
      .map((u) => u.searchParams.get("id"));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    delete nodeRequire.cache[STORE_PATH];
    delete nodeRequire.cache[YOUTUBE_PATH];
    store = nodeRequire(STORE_PATH);
    db = createTestDb();
    respondChannels = failed;
    // 영상 조회는 늘 성공하고, 채널 조회 응답은 테스트가 정한다
    global.fetch = vi.fn((url) => {
      const u = new URL(url);
      const ids = u.searchParams.get("id").split(",");
      if (u.pathname.endsWith("/videos")) {
        return Promise.resolve(
          jsonResponse({
            items: ids.map((id) => ({
              id,
              snippet: { categoryId: "10", channelId: CHANNEL_OF[id] },
            })),
          }),
        );
      }
      return Promise.resolve(respondChannels(ids));
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("채널 조회가 처음 실패한 뒤 3분이 지나 또 실패하면, 채널은 빈 행으로 두고 영상은 분야·채널 ID와 함께 저장한다", async () => {
    await ensure(["v1"]);
    expect(videoRow("v1")).toBeUndefined();

    vi.setSystemTime(START + GIVE_UP_MS - 1000);
    await ensure(["v1"]);
    expect(videoRow("v1")).toBeUndefined();

    vi.setSystemTime(START + GIVE_UP_MS);
    await ensure(["v1"]);
    expect(videoRow("v1")).toEqual({ categoryId: "10", channelId: "ch1" });
    expect(channelRow("ch1")).toEqual({ channelTitle: null });
  });

  it("유예를 0으로 넘기면 채널 조회가 처음 실패해도 바로 빈 채널 행을 두고 영상을 저장한다", async () => {
    const result = await store.fetchAndStoreVideoMetadata(
      db,
      ["v1"],
      "test-key",
      { channelGiveUpMs: 0 },
    );

    expect(result).toEqual({ fetched: 1 });
    expect(videoRow("v1")).toEqual({ categoryId: "10", channelId: "ch1" });
    expect(channelRow("ch1")).toEqual({ channelTitle: null });
  });

  it("3분 안에 채널 조회가 성공하면 평소처럼 채널 값과 함께 저장한다", async () => {
    await ensure(["v1"]);

    vi.setSystemTime(START + 60 * 1000);
    respondChannels = found;
    await ensure(["v1"]);
    expect(videoRow("v1")).toEqual({ categoryId: "10", channelId: "ch1" });
    expect(channelRow("ch1")).toEqual({ channelTitle: "채널 ch1" });
  });

  it("첫 실패 시각은 채널마다 따로 잰다", async () => {
    await ensure(["v1"]);
    vi.setSystemTime(START + 2 * 60 * 1000);
    await ensure(["v3"]);

    vi.setSystemTime(START + GIVE_UP_MS);
    await ensure(["v1", "v3"]);
    expect(videoRow("v1")).toEqual({ categoryId: "10", channelId: "ch1" });
    expect(videoRow("v3")).toBeUndefined();
  });

  it("빈 채널 행인 채널의 새 영상은 기다리지 않고 바로 저장하고, 채널을 다시 물어 받으면 빈 행을 채운다", async () => {
    store.upsertChannelMetadata(db, "ch1", null);
    respondChannels = found;

    await ensure(["v2"]);
    expect(videoRow("v2")).toEqual({ categoryId: "10", channelId: "ch1" });
    expect(channelRow("ch1")).toEqual({ channelTitle: "채널 ch1" });
  });

  it("빈 채널을 다시 물어도 실패하면 빈 행은 그대로 두고 영상은 저장한다", async () => {
    store.upsertChannelMetadata(db, "ch1", null);

    await ensure(["v2"]);
    expect(channelRequests()).toEqual(["ch1"]);
    expect(videoRow("v2")).toEqual({ categoryId: "10", channelId: "ch1" });
    expect(channelRow("ch1")).toEqual({ channelTitle: null });
  });

  it("빈 채널과 새 채널은 따로 물어, 빈 채널 조회가 실패해도 새 채널은 저장한다", async () => {
    store.upsertChannelMetadata(db, "ch1", null);
    respondChannels = (ids) => (ids.includes("ch1") ? failed() : found(ids));

    await ensure(["v2", "v3"]);
    expect(channelRequests()).toHaveLength(2);
    expect(channelRequests()).toEqual(expect.arrayContaining(["ch1", "ch2"]));
    expect(channelRow("ch2")).toEqual({ channelTitle: "채널 ch2" });
    expect(videoRow("v2")).toEqual({ categoryId: "10", channelId: "ch1" });
    expect(videoRow("v3")).toEqual({ categoryId: "10", channelId: "ch2" });
  });

  it("채널 조회가 쉬는 동안에도 영상 조회는 계속해, 이미 있는 채널의 영상은 저장한다", async () => {
    store.upsertChannelMetadata(db, "chOK", { channelTitle: "있는 채널" });
    // 서로 다른 채널 요청 3개가 실패해 채널 조회가 쉬기 시작한다
    for (const v of ["v1", "v3", "v4"]) await ensure([v]);

    await ensure(["v6"]);
    expect(videoRow("v6")).toEqual({ categoryId: "10", channelId: "chOK" });
  });

  it("채널 조회가 쉬는 동안 들어온 새 채널도 그때부터 3분을 재, 3분 뒤 또 실패하면 빈 행으로 두고 영상을 저장한다", async () => {
    for (const v of ["v1", "v3", "v4"]) await ensure([v]);

    vi.setSystemTime(START + 60 * 1000);
    await ensure(["v5"]);
    expect(videoRow("v5")).toBeUndefined();

    vi.setSystemTime(START + 60 * 1000 + GIVE_UP_MS);
    await ensure(["v5"]);
    expect(videoRow("v5")).toEqual({ categoryId: "10", channelId: "ch4" });
    expect(channelRow("ch4")).toEqual({ channelTitle: null });
  });
});
