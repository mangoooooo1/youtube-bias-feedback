import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";
import {
  fetchVideoMetadata,
  fetchChannelMetadata,
  parseIso8601Duration,
  normalizeTopicCategories,
} from "../../pipeline/youtube.js";

describe("parseIso8601Duration", () => {
  it("시/분/초가 모두 있으면 초 단위로 변환한다", () => {
    expect(parseIso8601Duration("PT1H43M20S")).toBe(6200);
  });

  it("초만 있으면 그대로 변환한다(쇼츠 케이스)", () => {
    expect(parseIso8601Duration("PT45S")).toBe(45);
  });

  it("형식이 예상과 다르면 null을 반환한다", () => {
    expect(parseIso8601Duration("P0D")).toBeNull();
    expect(parseIso8601Duration(undefined)).toBeNull();
  });

  it("하루가 넘는 영상은 일 단위(P#DT#H#M#S)까지 더해 변환한다", () => {
    // 끝난 24시간 라이브의 실제 응답
    expect(parseIso8601Duration("P1407DT10H11M52S")).toBe(121601512);
    expect(parseIso8601Duration("P1DT2H")).toBe(93600);
    expect(parseIso8601Duration("P1D")).toBe(86400);
  });

  it("길이가 0이면(라이브·예정 영상의 P0D 등) 모르는 값으로 보고 null을 반환한다", () => {
    expect(parseIso8601Duration("P0D")).toBeNull();
    expect(parseIso8601Duration("PT0S")).toBeNull();
    expect(parseIso8601Duration("P")).toBeNull();
    expect(parseIso8601Duration("PT")).toBeNull();
  });

  it("YouTube가 쓰지 않는 주 단위는 null을 반환한다", () => {
    expect(parseIso8601Duration("P1W")).toBeNull();
  });
});

describe("normalizeTopicCategories", () => {
  it("배열을 정렬한 뒤 JSON 문자열로 반환한다(채널마다 다른 순서 보정)", () => {
    const result = normalizeTopicCategories([
      "https://en.wikipedia.org/wiki/Pop_music",
      "https://en.wikipedia.org/wiki/Music",
    ]);
    expect(result).toBe(
      JSON.stringify([
        "https://en.wikipedia.org/wiki/Music",
        "https://en.wikipedia.org/wiki/Pop_music",
      ]),
    );
  });

  it("빈 배열/미존재면 null을 반환한다", () => {
    expect(normalizeTopicCategories([])).toBeNull();
    expect(normalizeTopicCategories(undefined)).toBeNull();
  });
});

describe("fetchVideoMetadata", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("snippet/contentDetails/statistics를 파싱해 videoId 기준 맵으로 반환한다", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          {
            id: "abc123",
            snippet: {
              categoryId: "25",
              title: "뉴스 영상",
              channelId: "chan1",
              description: "설명 원문",
            },
            contentDetails: { duration: "PT1H43M20S" },
            statistics: { viewCount: "1234" },
          },
        ],
      }),
    });

    const result = await fetchVideoMetadata(["abc123"], "test-key");

    expect(result).toEqual({
      abc123: {
        categoryId: "25",
        title: "뉴스 영상",
        durationSeconds: 6200,
        viewCount: 1234,
        channelId: "chan1",
        description: "설명 원문",
      },
    });
  });

  it("삭제/비공개 등으로 items에 없는 videoId는 null로 남는다", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });

    const result = await fetchVideoMetadata(["deleted1"], "test-key");
    expect(result).toEqual({ deleted1: null });
  });

  it("50개 초과 videoId는 50개씩 나눠 여러 번 호출한다", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });
    global.fetch = fetchMock;

    const ids = Array.from({ length: 120 }, (_, i) => `v${i}`);
    await fetchVideoMetadata(ids, "test-key");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const firstUrl = fetchMock.mock.calls[0][0];
    const firstIdParam = new URL(firstUrl).searchParams.get("id");
    expect(firstIdParam.split(",")).toHaveLength(50);
  });

  it("중복 videoId는 API 호출 전에 제거된다", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });
    global.fetch = fetchMock;

    await fetchVideoMetadata(["dup", "dup", "dup"], "test-key");

    const url = fetchMock.mock.calls[0][0];
    expect(new URL(url).searchParams.get("id")).toBe("dup");
  });

  it("HTTP 오류 응답이면 청크 전체가 결과 맵에서 빠진다(재시도 대상 — 확정 결측과 구분)", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 403 });

    const result = await fetchVideoMetadata(["v1", "v2"], "test-key");
    expect(result).toEqual({});
  });

  it("네트워크 오류(fetch reject)면 청크 전체가 결과 맵에서 빠진다(재시도 대상)", async () => {
    global.fetch = vi.fn().mockRejectedValue(new TypeError("network down"));

    const result = await fetchVideoMetadata(["v1"], "test-key");
    expect(result).toEqual({});
  });
});

describe("fetchChannelMetadata", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("snippet/statistics/topicDetails/brandingSettings를 파싱해 channelId 기준 맵으로 반환한다", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          {
            id: "chan1",
            snippet: { title: "SBS 뉴스" },
            statistics: { subscriberCount: "1000000", videoCount: "500" },
            topicDetails: {
              topicCategories: [
                "https://en.wikipedia.org/wiki/Society",
                "https://en.wikipedia.org/wiki/Politics",
              ],
            },
            brandingSettings: {
              channel: { keywords: "뉴스 SBS 리포트" },
            },
          },
        ],
      }),
    });

    const result = await fetchChannelMetadata(["chan1"], "test-key");

    expect(result).toEqual({
      chan1: {
        channelTitle: "SBS 뉴스",
        subscriberCount: 1000000,
        videoCount: 500,
        topicCategories: JSON.stringify(
          [
            "https://en.wikipedia.org/wiki/Politics",
            "https://en.wikipedia.org/wiki/Society",
          ].sort(),
        ),
        keywords: "뉴스 SBS 리포트",
      },
    });
  });

  it("구독자 수 비공개 채널(hiddenSubscriberCount)은 subscriberCount가 null이다", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          {
            id: "chan2",
            snippet: { title: "비공개 구독자 채널" },
            statistics: { hiddenSubscriberCount: true, videoCount: "10" },
          },
        ],
      }),
    });

    const result = await fetchChannelMetadata(["chan2"], "test-key");
    expect(result.chan2.subscriberCount).toBeNull();
  });

  it("존재하지 않는 channelId는 null로 남는다", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });

    const result = await fetchChannelMetadata(["nope"], "test-key");
    expect(result).toEqual({ nope: null });
  });

  it("청크 전체 호출이 실패하면 결과 맵에서 빠진다(재시도 대상 — 확정 결측과 구분)", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });

    const result = await fetchChannelMetadata(["chan1"], "test-key");
    expect(result).toEqual({});
  });
});

// 쉬는 상태가 모듈에 남아, 테스트마다 모듈을 새로 불러 처음 상태에서 시작한다
describe("유튜브 조회가 계속 실패할 때 쉬기", () => {
  const nodeRequire = createRequire(import.meta.url);
  const MODULE_PATH = nodeRequire.resolve("../../pipeline/youtube.js");
  const PAUSE_MS = 2 * 60 * 1000;
  const START = new Date("2026-12-21T01:00:00Z").getTime();
  const originalFetch = global.fetch;
  let yt;
  let warn;

  const failed = (status) => ({ ok: false, status });
  const empty = () => ({ ok: true, json: async () => ({ items: [] }) });

  async function askVideos(ids) {
    for (const id of ids) await yt.fetchVideoMetadata([id], "test-key");
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    delete nodeRequire.cache[MODULE_PATH];
    yt = nodeRequire(MODULE_PATH);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("서로 다른 영상 요청 3개가 실패하면 2분 동안 영상 조회만 묻지 않고 실패로 돌려주며 로그도 남기지 않는다", async () => {
    global.fetch = vi.fn().mockResolvedValue(failed(500));
    await askVideos(["a", "b", "c"]);
    expect(global.fetch).toHaveBeenCalledTimes(3);
    warn.mockClear();

    vi.setSystemTime(START + PAUSE_MS - 1000);
    expect(await yt.fetchVideoMetadata(["d"], "test-key")).toEqual({});
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(warn).not.toHaveBeenCalled();

    await yt.fetchChannelMetadata(["ch"], "test-key");
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });

  it("같은 요청이 되풀이돼 실패한 것은 한 번으로 센다", async () => {
    global.fetch = vi.fn().mockResolvedValue(failed(500));
    await askVideos(["a", "a", "a", "b", "c"]);
    expect(global.fetch).toHaveBeenCalledTimes(5);

    await askVideos(["d"]);
    expect(global.fetch).toHaveBeenCalledTimes(5);
  });

  it("영상 조회가 성공해도 채널 조회 실패는 따로 세어, 서로 다른 채널 요청 3개가 실패하면 채널 조회만 쉬고 영상 조회는 계속한다", async () => {
    global.fetch = vi.fn((url) =>
      Promise.resolve(
        new URL(url).pathname.endsWith("/videos") ? empty() : failed(500),
      ),
    );
    for (const n of [1, 2, 3]) {
      await yt.fetchVideoMetadata([`v${n}`], "test-key");
      await yt.fetchChannelMetadata([`ch${n}`], "test-key");
    }
    expect(global.fetch).toHaveBeenCalledTimes(6);

    expect(await yt.fetchChannelMetadata(["ch4"], "test-key")).toEqual({});
    expect(global.fetch).toHaveBeenCalledTimes(6);
    expect(await yt.fetchVideoMetadata(["v4"], "test-key")).toEqual({
      v4: null,
    });
    expect(global.fetch).toHaveBeenCalledTimes(7);
  });

  it("같은 쪽 조회가 성공하면 그쪽 실패 기록이 지워진다", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(failed(500))
      .mockResolvedValueOnce(failed(500))
      .mockResolvedValueOnce(empty())
      .mockResolvedValue(failed(500));
    // a·b 실패, c 성공, d·e·f 실패 — 성공 뒤 실패 3개째(f)에서 쉰다
    await askVideos(["a", "b", "c", "d", "e", "f"]);
    expect(global.fetch).toHaveBeenCalledTimes(6);

    await askVideos(["g"]);
    expect(global.fetch).toHaveBeenCalledTimes(6);
  });

  it("2분이 지나면 다시 묻고, 그 요청도 실패하면 바로 다시 2분 쉰다", async () => {
    global.fetch = vi.fn().mockResolvedValue(failed(500));
    await askVideos(["a", "b", "c"]);

    vi.setSystemTime(START + PAUSE_MS);
    await askVideos(["d"]);
    expect(global.fetch).toHaveBeenCalledTimes(4);

    vi.setSystemTime(START + 2 * PAUSE_MS - 1000);
    await askVideos(["e"]);
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });

  it("2분 뒤 물어서 성공하면 다시 실패 한 번만으로는 쉬지 않는다", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(failed(500))
      .mockResolvedValueOnce(failed(500))
      .mockResolvedValueOnce(failed(500))
      .mockResolvedValueOnce(empty())
      .mockResolvedValue(failed(500));
    await askVideos(["a", "b", "c"]);

    vi.setSystemTime(START + PAUSE_MS);
    await askVideos(["d", "e", "f"]);
    expect(global.fetch).toHaveBeenCalledTimes(6);
  });

  it.each([
    ["400(API 키 오류)", () => Promise.resolve(failed(400))],
    ["403", () => Promise.resolve(failed(403))],
    ["429", () => Promise.resolve(failed(429))],
    ["500", () => Promise.resolve(failed(500))],
    ["네트워크 오류", () => Promise.reject(new TypeError("network down"))],
  ])("%s도 실패로 센다", async (_, respond) => {
    global.fetch = vi.fn(respond);
    await askVideos(["a", "b", "c", "d"]);
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });
});
