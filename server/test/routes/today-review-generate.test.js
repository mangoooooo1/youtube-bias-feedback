process.env.TZ = "Asia/Seoul";

import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import { generateAndStoreTodayReview } from "../../routes/today-review-generate.js";
import { aggregateViewing } from "../../pipeline/viewing-aggregate.js";
import { sharePercents } from "../../pipeline/review-prompt-format.js";

function createTestDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE video_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      eventId TEXT,
      resumedFromEventId TEXT,
      anonymousId TEXT NOT NULL,
      videoId TEXT,
      sessionId TEXT,
      title TEXT,
      watchedAt TEXT,
      watchedSeconds REAL,
      wasBackgrounded INTEGER
    );
    CREATE TABLE video_metadata (
      videoId TEXT PRIMARY KEY,
      categoryId TEXT,
      title TEXT,
      durationSeconds INTEGER
    );
    CREATE TABLE today_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId TEXT NOT NULL,
      reviewDate TEXT NOT NULL,
      sessionCount INTEGER,
      videoCount INTEGER,
      validVideoCount INTEGER,
      timeSharePercents TEXT,
      categoryDistribution TEXT,
      entropy REAL,
      review TEXT,
      reviewTopic TEXT,
      source TEXT,
      promptVersion TEXT,
      llmStatus TEXT,
      failureReason TEXT,
      geminiMs INTEGER,
      genCount INTEGER,
      generatedAt TEXT NOT NULL,
      updatedAt TEXT
    );
    CREATE UNIQUE INDEX idx_today_reviews_participant_date
      ON today_reviews(anonymousId, reviewDate);
    CREATE TABLE today_review_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anonymousId TEXT NOT NULL,
      reviewDate TEXT NOT NULL,
      sessionId TEXT,
      sessionCount INTEGER,
      videoCount INTEGER,
      validVideoCount INTEGER,
      timeSharePercents TEXT,
      categoryDistribution TEXT,
      entropy REAL,
      review TEXT,
      reviewTopic TEXT,
      source TEXT,
      promptVersion TEXT,
      llmStatus TEXT,
      failureReason TEXT,
      geminiMs INTEGER,
      genCount INTEGER,
      generatedAt TEXT NOT NULL,
      inputSnapshot TEXT
    );
    -- 실제로는 등록된 참여자만 영상 기록을 보낸다(requireParticipant). 영상 기록을 넣으면 등록된 것으로 둔다
    CREATE TABLE participants (anonymousId TEXT PRIMARY KEY);
    CREATE TRIGGER register_on_video AFTER INSERT ON video_events
    BEGIN
      INSERT OR IGNORE INTO participants (anonymousId) VALUES (NEW.anonymousId);
    END;
  `);
  return db;
}

// "오늘" 리뷰는 세션이 아니라 영상 기록(video_events + video_metadata)에서 집계한다.
// category가 null이면 메타데이터 행 없이(카테고리를 못 가져온 상태로) 넣는다.
const CATEGORY_ID = { 음악: "10", 게임: "20" };
let videoSeq = 0;
function insertWatchedVideos(
  db,
  {
    anonymousId,
    sessionId = "s1",
    watchedAt,
    category = "음악",
    count = 1,
    title = "영상",
  },
) {
  for (let i = 0; i < count; i++) {
    videoSeq += 1;
    const videoId = `vid-${videoSeq}`;
    if (category !== null) {
      db.prepare(
        "INSERT INTO video_metadata (videoId, categoryId, durationSeconds) VALUES (?, ?, 600)",
      ).run(videoId, CATEGORY_ID[category]);
    }
    db.prepare(
      `INSERT INTO video_events (eventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds)
       VALUES (?, ?, ?, ?, ?, ?, 300)`,
    ).run(`e-${videoSeq}`, anonymousId, videoId, sessionId, title, watchedAt);
  }
}

// 3초만 본 영상 — 유효 시청이 아님
function insertShortVideo(db, anonymousId, watchedAt) {
  videoSeq += 1;
  db.prepare(
    `INSERT INTO video_events (eventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds)
     VALUES (?, ?, ?, 's1', '잠깐', ?, 3)`,
  ).run(`e-${videoSeq}`, anonymousId, `vid-${videoSeq}`, watchedAt);
}

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("generateAndStoreTodayReview", () => {
  it("오늘 본 영상이 하나도 없으면 null을 반환하고 아무것도 저장하지 않는다", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");

    const result = await generateAndStoreTodayReview(db, {
      anonymousId: "no-session-user",
      apiKey: "fake-key",
      now,
    });

    expect(result).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS c FROM today_reviews").get().c).toBe(
      0,
    );
    db.close();
  });

  it("apiKey가 없으면 Gemini를 부르지 않고 폴백만 사용한다", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    insertWatchedVideos(db, {
      anonymousId: "u1",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 3,
    });
    global.fetch = vi.fn();

    const result = await generateAndStoreTodayReview(db, {
      anonymousId: "u1",
      apiKey: undefined,
      now,
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(result.source).toBe("fallback");
    expect(result.llmStatus).toBe("fallback");
    expect(result.genCount).toBe(1);

    const row = db
      .prepare("SELECT * FROM today_reviews WHERE anonymousId = ?")
      .get("u1");
    expect(row.reviewDate).toBe("2026-03-10");
    expect(row.source).toBe("fallback");
    expect(row.review).toContain("음악");
  });

  it("Gemini 호출이 성공하면 llm 결과를 저장한다", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    insertWatchedVideos(db, {
      anonymousId: "u2",
      title: "오늘 영상",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 3,
    });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: '{"topic":"음악","feedback":"관찰 문장"}' }],
            },
          },
        ],
      }),
    });

    const result = await generateAndStoreTodayReview(db, {
      anonymousId: "u2",
      apiKey: "fake-key",
      now,
    });

    expect(result.source).toBe("llm");
    expect(result.review).toBe("관찰 문장");
    expect(global.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ "x-goog-api-key": "fake-key" }),
      }),
    );
  });

  it("Gemini 호출이 실패하면 폴백으로 대체하고 failureReason을 기록한다", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    insertWatchedVideos(db, {
      anonymousId: "u3",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 3,
    });
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => "server error",
    });

    const result = await generateAndStoreTodayReview(db, {
      anonymousId: "u3",
      apiKey: "fake-key",
      now,
    });

    expect(result.source).toBe("fallback");
    expect(result.llmStatus).toBe("fallback");
    expect(result.failureReason).toBe("http_error");
    expect(result.httpStatus).toBe(500);
    expect(result.timedOut).toBeNull();
  });

  it("Gemini 응답을 기다리는 사이 참여자가 지워지면(철회) 리뷰를 저장하지 않고 null을 반환한다", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    insertWatchedVideos(db, {
      anonymousId: "gone",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 3,
    });
    // 응답이 오기 전에 철회 삭제 도구가 이 참여자의 행을 지운 것처럼
    global.fetch = vi.fn(async () => {
      for (const table of [
        "participants",
        "video_events",
        "today_reviews",
        "today_review_versions",
      ]) {
        db.prepare(`DELETE FROM ${table} WHERE anonymousId = ?`).run("gone");
      }
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: '{"topic":"음악","feedback":"관찰 문장"}' }],
              },
            },
          ],
        }),
      };
    });

    const result = await generateAndStoreTodayReview(db, {
      anonymousId: "gone",
      apiKey: "fake-key",
      now,
      recordMetric: vi.fn(),
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();
    for (const table of ["today_reviews", "today_review_versions"]) {
      expect(
        db
          .prepare(`SELECT COUNT(*) FROM ${table} WHERE anonymousId = ?`)
          .pluck()
          .get("gone"),
      ).toBe(0);
    }
  });

  it("같은 날짜에 재호출하면 genCount가 1씩 증가하고 최신본으로 덮어쓴다", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T10:00:00+09:00");
    insertWatchedVideos(db, {
      anonymousId: "u4",
      sessionId: "s1",
      watchedAt: "2026-03-10T09:00:00+09:00",
      count: 2,
    });

    const first = await generateAndStoreTodayReview(db, {
      anonymousId: "u4",
      apiKey: undefined,
      now,
    });
    expect(first.genCount).toBe(1);

    insertWatchedVideos(db, {
      anonymousId: "u4",
      sessionId: "s2",
      watchedAt: "2026-03-10T09:30:00+09:00",
      category: "게임",
      count: 5,
    });
    const second = await generateAndStoreTodayReview(db, {
      anonymousId: "u4",
      apiKey: undefined,
      now,
    });
    expect(second.genCount).toBe(2);

    const row = db
      .prepare("SELECT * FROM today_reviews WHERE anonymousId = ?")
      .get("u4");
    expect(row.genCount).toBe(2);
    expect(row.videoCount).toBe(7);
  });

  it("생성 시점의 유효 시청 영상 수를 저장한다(잠깐 본 영상 제외)", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    insertWatchedVideos(db, {
      anonymousId: "u-valid",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 2,
    });
    insertShortVideo(db, "u-valid", "2026-03-10T10:30:00+09:00");

    await generateAndStoreTodayReview(db, {
      anonymousId: "u-valid",
      apiKey: undefined,
      now,
    });

    const row = db
      .prepare("SELECT * FROM today_reviews WHERE anonymousId = ?")
      .get("u-valid");
    expect(row.videoCount).toBe(3);
    expect(row.validVideoCount).toBe(2);
  });

  it("멈췄다 이어 본 두 기록은 한 시청으로 세어, 조각마다 잠깐 본 영상이어도 영상 수·유효 영상 수가 1이다", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    db.prepare(
      "INSERT INTO video_metadata (videoId, categoryId, durationSeconds) VALUES ('vid-resumed', '10', 600)",
    ).run();
    const insert = db.prepare(
      `INSERT INTO video_events (eventId, resumedFromEventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds)
       VALUES (?, ?, 'u-resumed', 'vid-resumed', ?, '이어 본 영상', ?, 20)`,
    );
    insert.run("r1", null, "s1", "2026-03-10T10:00:00+09:00");
    insert.run("r2", "r1", "s2", "2026-03-10T10:30:00+09:00");

    await generateAndStoreTodayReview(db, {
      anonymousId: "u-resumed",
      apiKey: undefined,
      now,
    });

    const row = db
      .prepare("SELECT * FROM today_reviews WHERE anonymousId = ?")
      .get("u-resumed");
    expect(row.videoCount).toBe(1);
    expect(row.validVideoCount).toBe(1);
    expect(row.sessionCount).toBe(2);
    db.close();
  });

  it("오늘 영상이 모두 카테고리를 못 가져왔으면 Gemini 없이 폴백 리뷰를 저장한다(리뷰를 보류하지 않음)", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    insertWatchedVideos(db, {
      anonymousId: "u5",
      watchedAt: "2026-03-10T10:00:00+09:00",
      category: null,
      count: 3,
    });
    global.fetch = vi.fn();

    const result = await generateAndStoreTodayReview(db, {
      anonymousId: "u5",
      apiKey: "fake-key",
      now,
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(result.source).toBe("fallback");
    expect(result.review).toContain("분석하지 못했습니다");
    const row = db
      .prepare("SELECT * FROM today_reviews WHERE anonymousId = ?")
      .get("u5");
    expect(row.videoCount).toBe(3);
  });

  it("카테고리를 못 가져온 영상이 일부만 섞여 있으면 그대로 Gemini를 부르고 그 제목도 넘긴다", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    insertWatchedVideos(db, {
      anonymousId: "u6",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 2,
    });
    insertWatchedVideos(db, {
      anonymousId: "u6",
      title: "분류 없는 영상",
      watchedAt: "2026-03-10T11:00:00+09:00",
      category: null,
    });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: '{"topic":"음악","feedback":"관찰 문장"}' }],
            },
          },
        ],
      }),
    });

    const result = await generateAndStoreTodayReview(db, {
      anonymousId: "u6",
      apiKey: "fake-key",
      now,
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(result.source).toBe("llm");
    const prompt = JSON.parse(global.fetch.mock.calls[0][1].body).contents[0]
      .parts[0].text;
    expect(prompt).toContain("분류 없는 영상");
  });

  it("리뷰 제목은 YouTube 메타데이터 제목을 우선하고, 없으면 확장이 보낸 제목을 쓴다(원본은 그대로)", async () => {
    const db = createTestDb();
    const now = new Date("2026-03-10T20:00:00+09:00");
    const addEvent = (videoId, sentTitle, metadataTitle, hour) => {
      db.prepare(
        "INSERT INTO video_metadata (videoId, categoryId, title, durationSeconds) VALUES (?, '10', ?, 600)",
      ).run(videoId, metadataTitle);
      db.prepare(
        `INSERT INTO video_events (eventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds)
         VALUES (?, 'u-title', ?, 's1', ?, ?, 300)`,
      ).run(
        `e-${videoId}`,
        videoId,
        sentTitle,
        `2026-03-10T${hour}:00:00+09:00`,
      );
    };
    // 직전 영상 제목이 붙은 기록
    addEvent("t-shifted", "직전 영상 제목", "실제 플레이리스트 제목 ", "10");
    addEvent("t-null-sent", null, "제목 없이 보낸 영상", "11");
    addEvent("t-no-meta", "메타데이터 없는 영상", null, "12");
    addEvent("t-empty-meta", "빈 메타데이터 영상", "  ", "13");
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: '{"topic":"음악","feedback":"관찰 문장"}' }],
            },
          },
        ],
      }),
    });

    await generateAndStoreTodayReview(db, {
      anonymousId: "u-title",
      apiKey: "fake-key",
      now,
    });

    const prompt = JSON.parse(global.fetch.mock.calls[0][1].body).contents[0]
      .parts[0].text;
    expect(prompt).toContain("실제 플레이리스트 제목");
    expect(prompt).not.toContain("직전 영상 제목");
    expect(prompt).toContain("제목 없이 보낸 영상");
    expect(prompt).toContain("메타데이터 없는 영상");
    expect(prompt).toContain("빈 메타데이터 영상");
    expect(
      db
        .prepare("SELECT title FROM video_events WHERE videoId = 't-shifted'")
        .get().title,
    ).toBe("직전 영상 제목");
  });
});

// 유효 시청 영상이 늘었을 때만 다시 만든다 — 근거가 같으면 Gemini 비용·중복 알림을 줄인다
describe("generateAndStoreTodayReview — 재생성 조건", () => {
  const NOW = new Date("2026-03-10T20:00:00+09:00");

  function geminiOk(feedback = "관찰 문장") {
    return vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify({ topic: "음악", feedback }) }],
            },
          },
        ],
      }),
    });
  }

  async function generate(db, anonymousId, extra = {}) {
    return generateAndStoreTodayReview(db, {
      anonymousId,
      apiKey: "fake-key",
      now: NOW,
      recordMetric: vi.fn(),
      ...extra,
    });
  }

  function storedRow(db, anonymousId) {
    return db
      .prepare("SELECT * FROM today_reviews WHERE anonymousId = ?")
      .get(anonymousId);
  }

  it("유효 시청 영상이 늘지 않았으면 Gemini 없이 건너뛰고 null을 반환한다(저장된 리뷰 유지)", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "same",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 2,
    });
    global.fetch = geminiOk("첫 리뷰");
    await generate(db, "same");

    const recordMetric = vi.fn();
    const result = await generate(db, "same", { recordMetric });

    expect(result).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(recordMetric).not.toHaveBeenCalled();
    expect(storedRow(db, "same")).toMatchObject({
      genCount: 1,
      review: "첫 리뷰",
      validVideoCount: 2,
    });
  });

  it("잠깐 본 영상만 늘었으면 건너뛴다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "short-only",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = geminiOk();
    await generate(db, "short-only");

    insertShortVideo(db, "short-only", "2026-03-10T11:00:00+09:00");
    const result = await generate(db, "short-only");

    expect(result).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(storedRow(db, "short-only").videoCount).toBe(1);
  });

  it("유효 시청 영상이 1개라도 늘면 다시 생성한다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "plus-one",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = geminiOk();
    await generate(db, "plus-one");

    insertWatchedVideos(db, {
      anonymousId: "plus-one",
      watchedAt: "2026-03-10T11:00:00+09:00",
    });
    const result = await generate(db, "plus-one");

    expect(result.genCount).toBe(2);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(storedRow(db, "plus-one").validVideoCount).toBe(2);
  });

  it("보는 중이던 영상의 시청 시간이 도착하면 다시 생성한다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "pending",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 2,
    });
    db.prepare(
      `INSERT INTO video_events (eventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds)
       VALUES ('e-pending', 'pending', 'vid-pending', 's1', '보는 중', '2026-03-10T11:00:00+09:00', NULL)`,
    ).run();
    global.fetch = geminiOk();
    await generate(db, "pending");
    expect(storedRow(db, "pending").validVideoCount).toBe(2);

    // 다음 영상으로 넘어가며 시청 시간이 도착
    db.prepare(
      "UPDATE video_events SET watchedSeconds = 300 WHERE eventId = 'e-pending'",
    ).run();
    const result = await generate(db, "pending");

    expect(result.genCount).toBe(2);
    expect(storedRow(db, "pending").validVideoCount).toBe(3);
  });

  it("보는 중인 영상이 섞여도 대체 문구는 확인된 영상 수와 비중만 말한다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "fallback-pending",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 2,
    });
    db.prepare(
      `INSERT INTO video_events (eventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds)
       VALUES ('e-fp', 'fallback-pending', 'vid-fp', 's1', '보는 중', '2026-03-10T11:00:00+09:00', NULL)`,
    ).run();

    const result = await generate(db, "fallback-pending", {
      apiKey: undefined,
    });

    expect(result.review).toBe(
      "오늘은 영상 2개를 보셨고, 시청 시간은 모두 음악이었어요.",
    );
  });

  it("지난 결과가 폴백이면 유효 영상이 늘지 않아도 다시 생성한다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "after-fallback",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: async () => "server error",
    });
    const first = await generate(db, "after-fallback");
    expect(first.llmStatus).toBe("fallback");

    global.fetch = geminiOk("다시 만든 리뷰");
    const second = await generate(db, "after-fallback");

    expect(second.llmStatus).toBe("success");
    expect(storedRow(db, "after-fallback")).toMatchObject({
      genCount: 2,
      review: "다시 만든 리뷰",
    });
  });

  // 같은 참여자의 세션 두 개가 거의 동시에 끝난 경우 — 생성을 한 줄로 세운다
  it("같은 참여자의 동시 호출은 순서대로 실행돼, 새 영상이 없으면 Gemini를 한 번만 부른다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "together",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = geminiOk();

    const results = await Promise.all([
      generate(db, "together"),
      generate(db, "together"),
    ]);

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(results[0].genCount).toBe(1);
    expect(results[1]).toBeNull();
    expect(storedRow(db, "together").genCount).toBe(1);
  });

  it("앞 생성 중에 유효 영상이 늘었으면 뒤 호출이 그 영상까지 넣어 다시 만든다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "added",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    const respond = geminiOk();
    let calls = 0;
    // 첫 Gemini 호출 중에 다른 세션의 영상 기록이 도착한 상황
    global.fetch = vi.fn((...args) => {
      calls += 1;
      if (calls === 1) {
        insertWatchedVideos(db, {
          anonymousId: "added",
          watchedAt: "2026-03-10T11:00:00+09:00",
        });
      }
      return respond(...args);
    });

    const results = await Promise.all([
      generate(db, "added"),
      generate(db, "added"),
    ]);

    expect(results.map((r) => r.genCount)).toEqual([1, 2]);
    expect(storedRow(db, "added")).toMatchObject({
      genCount: 2,
      validVideoCount: 2,
    });
  });

  it("다른 참여자의 생성은 서로 기다리지 않는다", async () => {
    const db = createTestDb();
    for (const id of ["slow", "fast"]) {
      insertWatchedVideos(db, {
        anonymousId: id,
        watchedAt: "2026-03-10T10:00:00+09:00",
      });
    }
    let releaseSlow;
    const respond = geminiOk();
    global.fetch = vi.fn((url, init) => {
      // slow 참여자의 Gemini 응답만 붙잡아 둔다(제목으로 구분할 수 없어 첫 호출을 slow로 본다)
      if (global.fetch.mock.calls.length === 1) {
        return new Promise((resolve) => {
          releaseSlow = () => resolve(respond(url, init));
        });
      }
      return respond(url, init);
    });

    const slow = generate(db, "slow");
    const fast = await generate(db, "fast");

    expect(fast.genCount).toBe(1);
    releaseSlow();
    expect((await slow).genCount).toBe(1);
  });

  it("앞 생성이 오류로 끝나도 뒤 호출은 실행된다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "after-error",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = geminiOk();
    const failing = vi.fn(() => {
      throw new Error("메트릭 기록 실패");
    });

    const [first, second] = await Promise.allSettled([
      generate(db, "after-error", { recordMetric: failing }),
      generate(db, "after-error"),
    ]);

    expect(first.status).toBe("rejected");
    expect(second.status).toBe("fulfilled");
    expect(second.value.genCount).toBe(1);
  });
});

describe("generateAndStoreTodayReview — LLM 호출 메트릭", () => {
  function seed(db, anonymousId) {
    insertWatchedVideos(db, {
      anonymousId,
      sessionId: `${anonymousId}-s1`,
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 3,
    });
  }
  const now = new Date("2026-03-10T20:00:00+09:00");

  it("Gemini 실패도 호출 1건으로 사유와 함께 기록하고, 참여자 정보는 넘기지 않는다", async () => {
    const db = createTestDb();
    seed(db, "m1");
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => "quota",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const recordMetric = vi.fn();

    await generateAndStoreTodayReview(db, {
      anonymousId: "m1",
      apiKey: "fake-key",
      now,
      recordMetric,
    });
    vi.restoreAllMocks();

    expect(recordMetric).toHaveBeenCalledTimes(1);
    const [call] = recordMetric.mock.calls[0];
    expect(call).toEqual({
      kind: "today",
      llmStatus: "fallback",
      failureReason: "http_error",
      geminiMs: expect.any(Number),
      calledGemini: true,
    });
  });

  it("키가 없으면 calledGemini:false로 기록한다", async () => {
    const db = createTestDb();
    seed(db, "m2");
    const recordMetric = vi.fn();

    await generateAndStoreTodayReview(db, {
      anonymousId: "m2",
      apiKey: undefined,
      now,
      recordMetric,
    });

    expect(recordMetric.mock.calls[0][0]).toMatchObject({
      llmStatus: "fallback",
      calledGemini: false,
    });
  });

  // 기간 리뷰와 같은 기준. 분석할 분포가 없어 부르지 않은 폴백은 Gemini 호출이 아니라 세지 않는다
  it.each([
    ["키가 있어도", "fake-key"],
    ["키가 없어도", undefined],
  ])(
    "오늘 영상이 모두 카테고리를 못 가져와 Gemini를 부르지 않으면 %s 기록하지 않는다",
    async (_label, apiKey) => {
      const db = createTestDb();
      insertWatchedVideos(db, {
        anonymousId: "m3",
        sessionId: "m3-s1",
        watchedAt: "2026-03-10T10:00:00+09:00",
        category: null,
        count: 3,
      });
      global.fetch = vi.fn();
      const recordMetric = vi.fn();

      const result = await generateAndStoreTodayReview(db, {
        anonymousId: "m3",
        apiKey,
        now,
        recordMetric,
      });

      expect(global.fetch).not.toHaveBeenCalled();
      // 리뷰는 대체 문구로 저장된다(만들지 않아서 안 센 것이 아니다)
      expect(result.llmStatus).toBe("fallback");
      expect(recordMetric).not.toHaveBeenCalled();
    },
  );

  it("오늘 본 영상이 없어 생성하지 않으면 기록하지 않는다", async () => {
    const db = createTestDb();
    const recordMetric = vi.fn();

    await generateAndStoreTodayReview(db, {
      anonymousId: "nobody",
      apiKey: "fake-key",
      now,
      recordMetric,
    });

    expect(recordMetric).not.toHaveBeenCalled();
  });
});

// 영상 수는 그대로이고 시청 시간만 늘어도, 리뷰가 말하는 정수 %가 바뀌면 그래프와 어긋나지 않게 다시 만든다
describe("generateAndStoreTodayReview — 정수 %가 바뀌면 다시 생성", () => {
  const NOW = new Date("2026-03-10T20:00:00+09:00");

  function geminiOk() {
    return vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: '{"topic":"음악","feedback":"관찰 문장"}' }],
            },
          },
        ],
      }),
    });
  }

  const generate = (db, anonymousId) =>
    generateAndStoreTodayReview(db, {
      anonymousId,
      apiKey: "fake-key",
      now: NOW,
      recordMetric: vi.fn(),
    });

  const storedRow = (db, anonymousId) =>
    db
      .prepare("SELECT * FROM today_reviews WHERE anonymousId = ?")
      .get(anonymousId);

  // 길이 600초 영상을 seconds만큼 본 기록. categoryId가 null이면 분야를 못 가져온 영상이다
  function addVideo(db, anonymousId, eventId, categoryId, seconds) {
    if (categoryId !== null) {
      db.prepare(
        "INSERT INTO video_metadata (videoId, categoryId, durationSeconds) VALUES (?, ?, 600)",
      ).run(`vid-${eventId}`, categoryId);
    }
    db.prepare(
      `INSERT INTO video_events (eventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds)
       VALUES (?, ?, ?, 's1', '영상', '2026-03-10T10:00:00+09:00', ?)`,
    ).run(eventId, anonymousId, `vid-${eventId}`, seconds);
  }

  const setSeconds = (db, eventId, seconds) =>
    db
      .prepare("UPDATE video_events SET watchedSeconds = ? WHERE eventId = ?")
      .run(seconds, eventId);

  it("프롬프트에 들어간 정수 %를 저장한다", async () => {
    const db = createTestDb();
    addVideo(db, "saved", "saved-music", "10", 300);
    addVideo(db, "saved", "saved-game", "20", 100);
    global.fetch = geminiOk();

    await generate(db, "saved");

    const prompt = JSON.parse(global.fetch.mock.calls[0][1].body).contents[0]
      .parts[0].text;
    expect(prompt).toContain("음악: 75%");
    expect(prompt).toContain("게임: 25%");
    expect(JSON.parse(storedRow(db, "saved").timeSharePercents)).toEqual({
      음악: 75,
      게임: 25,
    });
  });

  it("시청 시간만 늘어 정수 %가 바뀌면(61%→62%) 다시 만들고, 바뀌지 않으면(61%→61%) 건너뛴다", async () => {
    const db = createTestDb();
    // 음악 305초 : 게임 193초 = 61.2%
    addVideo(db, "pct", "pct-music", "10", 305);
    addVideo(db, "pct", "pct-game", "20", 193);
    global.fetch = geminiOk();
    await generate(db, "pct");
    expect(JSON.parse(storedRow(db, "pct").timeSharePercents)).toEqual({
      음악: 61,
      게임: 39,
    });

    // 307초 = 61.4% → 정수는 그대로
    setSeconds(db, "pct-music", 307);
    expect(await generate(db, "pct")).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    // 310초 = 61.6% → 62%
    setSeconds(db, "pct-music", 310);
    const result = await generate(db, "pct");

    expect(result.genCount).toBe(2);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(storedRow(db, "pct")).toMatchObject({ validVideoCount: 2 });
    expect(JSON.parse(storedRow(db, "pct").timeSharePercents)).toEqual({
      음악: 62,
      게임: 38,
    });
  });

  it("영상 수가 같아도 분야가 새로 생기면 다시 만든다", async () => {
    const db = createTestDb();
    addVideo(db, "new-cat", "new-cat-music", "10", 300);
    // 시청 시간은 확인됐지만 분야를 아직 못 가져온 영상
    addVideo(db, "new-cat", "new-cat-game", null, 300);
    global.fetch = geminiOk();
    await generate(db, "new-cat");
    expect(JSON.parse(storedRow(db, "new-cat").timeSharePercents)).toEqual({
      음악: 100,
    });

    db.prepare(
      "INSERT INTO video_metadata (videoId, categoryId, durationSeconds) VALUES ('vid-new-cat-game', '20', 600)",
    ).run();
    const result = await generate(db, "new-cat");

    expect(result.genCount).toBe(2);
    expect(JSON.parse(storedRow(db, "new-cat").timeSharePercents)).toEqual({
      음악: 50,
      게임: 50,
    });
  });

  it("영상 수가 같아도 분야가 사라지면 다시 만든다", async () => {
    const db = createTestDb();
    addVideo(db, "gone-cat", "gone-cat-music", "10", 300);
    addVideo(db, "gone-cat", "gone-cat-game", "20", 300);
    global.fetch = geminiOk();
    await generate(db, "gone-cat");

    db.prepare(
      "DELETE FROM video_metadata WHERE videoId = 'vid-gone-cat-game'",
    ).run();
    const result = await generate(db, "gone-cat");

    expect(result.genCount).toBe(2);
    expect(JSON.parse(storedRow(db, "gone-cat").timeSharePercents)).toEqual({
      음악: 100,
    });
  });

  it("%를 저장하기 전에 만든 리뷰는 %가 바뀌어도 영상 수가 같으면 건너뛴다", async () => {
    const db = createTestDb();
    addVideo(db, "legacy", "legacy-music", "10", 300);
    addVideo(db, "legacy", "legacy-game", "20", 100);
    global.fetch = geminiOk();
    await generate(db, "legacy");
    db.prepare(
      "UPDATE today_reviews SET timeSharePercents = NULL WHERE anonymousId = 'legacy'",
    ).run();

    setSeconds(db, "legacy-game", 300);
    const result = await generate(db, "legacy");

    expect(result).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(storedRow(db, "legacy").genCount).toBe(1);
  });
});

describe("generateAndStoreTodayReview — 백그라운드 전환 기록의 시간 상한", () => {
  it("백그라운드로 틀어 둔 기록은 저장하는 분야별 %에 3시간까지만 들어간다", async () => {
    const HOUR = 3600;
    const db = createTestDb();
    const add = (eventId, categoryId, durationSeconds, seconds, bg) => {
      db.prepare(
        "INSERT INTO video_metadata (videoId, categoryId, durationSeconds) VALUES (?, ?, ?)",
      ).run(`vid-${eventId}`, categoryId, durationSeconds);
      db.prepare(
        `INSERT INTO video_events (eventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds, wasBackgrounded)
         VALUES (?, 'bg', ?, 's1', '영상', '2026-03-10T10:00:00+09:00', ?, ?)`,
      ).run(eventId, `vid-${eventId}`, seconds, bg);
    };
    // 백그라운드 게임 10시간(길이 7시간) + 화면 음악 1시간 → 3시간 : 1시간
    add("bg-game", "20", 7 * HOUR, 10 * HOUR, 1);
    add("bg-music", "10", 2 * HOUR, 1 * HOUR, 0);

    await generateAndStoreTodayReview(db, {
      anonymousId: "bg",
      apiKey: undefined,
      now: new Date("2026-03-10T20:00:00+09:00"),
      recordMetric: vi.fn(),
    });

    const row = db
      .prepare(
        "SELECT timeSharePercents FROM today_reviews WHERE anonymousId = ?",
      )
      .get("bg");
    expect(JSON.parse(row.timeSharePercents)).toEqual({ 게임: 75, 음악: 25 });
    db.close();
  });
});

describe("generateAndStoreTodayReview — 생성 이력(today_review_versions)", () => {
  const NOW = new Date("2026-03-10T20:00:00+09:00");
  // 최신본과 이력이 함께 가진 열
  const SHARED_COLUMNS = `anonymousId, reviewDate, sessionCount, videoCount, validVideoCount,
    timeSharePercents, categoryDistribution, entropy, review, reviewTopic, source,
    promptVersion, llmStatus, failureReason, geminiMs, genCount, generatedAt`;

  function geminiReplies(...feedbacks) {
    const fetch = vi.fn();
    for (const feedback of feedbacks) {
      fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ topic: "음악", feedback }) }],
              },
            },
          ],
        }),
      });
    }
    return fetch;
  }

  function generate(db, anonymousId, extra = {}) {
    return generateAndStoreTodayReview(db, {
      anonymousId,
      apiKey: "fake-key",
      now: NOW,
      recordMetric: vi.fn(),
      ...extra,
    });
  }

  function versions(db, anonymousId) {
    return db
      .prepare(
        "SELECT * FROM today_review_versions WHERE anonymousId = ? ORDER BY id",
      )
      .all(anonymousId);
  }

  it("두 번 생성하면 today_reviews에는 최신본 하나, 이력에는 두 행이 남고 앞 버전 문장도 남는다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "twice",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = geminiReplies("첫 리뷰", "두 번째 리뷰");
    await generate(db, "twice");
    insertWatchedVideos(db, {
      anonymousId: "twice",
      watchedAt: "2026-03-10T11:00:00+09:00",
      category: "게임",
    });

    await generate(db, "twice");

    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM today_reviews WHERE anonymousId = ?",
        )
        .get("twice").c,
    ).toBe(1);
    expect(versions(db, "twice").map((v) => [v.genCount, v.review])).toEqual([
      [1, "첫 리뷰"],
      [2, "두 번째 리뷰"],
    ]);
  });

  it("이력 행은 그때 저장한 최신본과 같은 값을 담는다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "same-values",
      watchedAt: "2026-03-10T10:00:00+09:00",
      count: 2,
    });
    insertWatchedVideos(db, {
      anonymousId: "same-values",
      watchedAt: "2026-03-10T10:20:00+09:00",
      category: "게임",
    });
    insertShortVideo(db, "same-values", "2026-03-10T10:30:00+09:00");
    global.fetch = geminiReplies("관찰 문장");

    await generate(db, "same-values");

    const select = (table) =>
      db
        .prepare(`SELECT ${SHARED_COLUMNS} FROM ${table} WHERE anonymousId = ?`)
        .all("same-values");
    expect(select("today_review_versions")).toEqual(select("today_reviews"));
  });

  it("다시 만들 필요가 없어 건너뛰면 이력도 늘지 않는다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "skip",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = geminiReplies("첫 리뷰");
    await generate(db, "skip");

    const skipped = await generate(db, "skip");

    expect(skipped).toBeNull();
    expect(versions(db, "skip")).toHaveLength(1);
  });

  it("세션 저장이 일으킨 생성은 그 sessionId를, 세션 없이 부른 생성(자정 배치)은 NULL을 남긴다", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "by-path",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = geminiReplies("세션 리뷰", "배치 리뷰");
    await generate(db, "by-path", { sessionId: "late-session" });
    insertWatchedVideos(db, {
      anonymousId: "by-path",
      watchedAt: "2026-03-10T11:00:00+09:00",
    });

    await generate(db, "by-path");

    expect(versions(db, "by-path").map((v) => v.sessionId)).toEqual([
      "late-session",
      null,
    ]);
  });

  it("이력을 남기지 못하면 최신본도 바꾸지 않는다(한 트랜잭션)", async () => {
    const db = createTestDb();
    insertWatchedVideos(db, {
      anonymousId: "atomic",
      watchedAt: "2026-03-10T10:00:00+09:00",
    });
    global.fetch = geminiReplies("첫 리뷰", "두 번째 리뷰");
    await generate(db, "atomic");
    db.exec("DROP TABLE today_review_versions");
    insertWatchedVideos(db, {
      anonymousId: "atomic",
      watchedAt: "2026-03-10T11:00:00+09:00",
    });

    await expect(generate(db, "atomic")).rejects.toThrow(/no such table/);

    expect(
      db
        .prepare(
          "SELECT genCount, review FROM today_reviews WHERE anonymousId = ?",
        )
        .get("atomic"),
    ).toEqual({ genCount: 1, review: "첫 리뷰" });
  });
});

describe("generateAndStoreTodayReview — 이력의 입력 스냅샷", () => {
  const NOW = new Date("2026-03-10T20:00:00+09:00");
  const HOUR = 3600;

  function addEvent(
    db,
    anonymousId,
    {
      eventId,
      watchedAt = "2026-03-10T10:00:00+09:00",
      watchedSeconds = 300,
      wasBackgrounded = 0,
      resumedFromEventId = null,
      categoryId = "10",
      durationSeconds = 600,
      withMetadata = true,
    },
  ) {
    const videoId = `vid-${eventId}`;
    if (withMetadata) {
      db.prepare(
        "INSERT INTO video_metadata (videoId, categoryId, durationSeconds) VALUES (?, ?, ?)",
      ).run(videoId, categoryId, durationSeconds);
    }
    db.prepare(
      `INSERT INTO video_events (eventId, resumedFromEventId, anonymousId, videoId, sessionId, title, watchedAt, watchedSeconds, wasBackgrounded)
       VALUES (?, ?, ?, ?, 's1', '영상', ?, ?, ?)`,
    ).run(
      eventId,
      resumedFromEventId,
      anonymousId,
      videoId,
      watchedAt,
      watchedSeconds,
      wasBackgrounded,
    );
  }

  function generate(db, anonymousId) {
    return generateAndStoreTodayReview(db, {
      anonymousId,
      apiKey: undefined,
      now: NOW,
      recordMetric: vi.fn(),
    });
  }

  function versionRows(db, anonymousId) {
    return db
      .prepare(
        "SELECT validVideoCount, timeSharePercents, inputSnapshot FROM today_review_versions WHERE anonymousId = ? ORDER BY id",
      )
      .all(anonymousId)
      .map((row) => ({ ...row, snapshot: JSON.parse(row.inputSnapshot) }));
  }

  function recomputed(snapshot) {
    const aggregate = aggregateViewing(snapshot);
    return {
      validVideoCount: aggregate.confirmedCount,
      timeSharePercents: sharePercents(aggregate),
    };
  }

  it("버전 행의 스냅샷만으로 다시 계산한 유효 영상 수·정수 %가 그 행의 값과 같다", async () => {
    const db = createTestDb();
    const id = "recompute";
    addEvent(db, id, { eventId: "music" });
    addEvent(db, id, {
      eventId: "bg-game",
      watchedAt: "2026-03-10T10:05:00+09:00",
      categoryId: "20",
      durationSeconds: 7 * HOUR,
      watchedSeconds: 10 * HOUR,
      wasBackgrounded: 1,
    });
    addEvent(db, id, {
      eventId: "short",
      watchedAt: "2026-03-10T10:10:00+09:00",
      watchedSeconds: 5,
    });
    addEvent(db, id, {
      eventId: "no-meta",
      watchedAt: "2026-03-10T10:15:00+09:00",
      withMetadata: false,
    });
    addEvent(db, id, {
      eventId: "part-1",
      watchedAt: "2026-03-10T11:00:00+09:00",
      watchedSeconds: 20,
    });
    addEvent(db, id, {
      eventId: "part-2",
      watchedAt: "2026-03-10T11:20:00+09:00",
      watchedSeconds: 20,
      resumedFromEventId: "part-1",
    });
    // 어제 본 기록은 오늘 리뷰 입력이 아니다
    addEvent(db, id, {
      eventId: "yesterday",
      watchedAt: "2026-03-09T10:00:00+09:00",
    });

    await generate(db, id);

    const [row] = versionRows(db, id);
    expect(row.snapshot.map((s) => s.eventId)).toEqual([
      "music",
      "bg-game",
      "short",
      "no-meta",
      "part-1",
      "part-2",
    ]);
    expect(recomputed(row.snapshot)).toEqual({
      validVideoCount: row.validVideoCount,
      timeSharePercents: JSON.parse(row.timeSharePercents),
    });
  });

  it("생성 뒤 시청 시간이 바뀌고 기록이 늦게 와도, 앞 버전 스냅샷은 그대로이고 새 버전에만 반영된다", async () => {
    const db = createTestDb();
    const id = "later-change";
    addEvent(db, id, { eventId: "first", watchedSeconds: 300 });
    await generate(db, id);
    // 체크포인트 값으로 만든 뒤 최종값이 오고, 늦게 온 기록이 더해짐
    db.prepare(
      "UPDATE video_events SET watchedSeconds = 500, wasBackgrounded = 1 WHERE eventId = 'first'",
    ).run();
    addEvent(db, id, {
      eventId: "late",
      watchedAt: "2026-03-10T09:00:00+09:00",
      categoryId: "20",
    });

    await generate(db, id);

    const [before, after] = versionRows(db, id);
    expect(before.snapshot).toEqual([
      expect.objectContaining({
        eventId: "first",
        watchedSeconds: 300,
        wasBackgrounded: 0,
      }),
    ]);
    expect(after.snapshot).toEqual([
      expect.objectContaining({ eventId: "late" }),
      expect.objectContaining({
        eventId: "first",
        watchedSeconds: 500,
        wasBackgrounded: 1,
      }),
    ]);
  });

  it("메타데이터가 나중에 채워져도 앞 버전 스냅샷으로 다시 계산한 값은 그 버전 값 그대로다", async () => {
    const db = createTestDb();
    const id = "late-meta";
    addEvent(db, id, { eventId: "music" });
    addEvent(db, id, {
      eventId: "pending-meta",
      watchedAt: "2026-03-10T10:05:00+09:00",
      withMetadata: false,
    });
    await generate(db, id);
    // 세션 재전송 등으로 메타데이터가 뒤늦게 들어옴
    db.prepare(
      "INSERT INTO video_metadata (videoId, categoryId, durationSeconds) VALUES ('vid-pending-meta', '20', 600)",
    ).run();

    const [row] = versionRows(db, id);

    expect(row.snapshot[1]).toMatchObject({
      eventId: "pending-meta",
      categoryId: null,
      reason: "uncategorized",
    });
    expect(recomputed(row.snapshot).timeSharePercents).toEqual(
      JSON.parse(row.timeSharePercents),
    );
    expect(JSON.parse(row.timeSharePercents)).toEqual({ 음악: 100 });
  });
});
