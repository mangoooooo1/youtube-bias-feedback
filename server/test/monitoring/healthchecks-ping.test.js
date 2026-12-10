import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import net from "net";
import {
  pingSuccess,
  pingFail,
  shouldPersistState,
} from "../../monitoring/healthchecks-ping.js";

describe("pingSuccess/pingFail — 환경변수 누락", () => {
  it("환경변수가 없으면 네트워크 호출 없이 안전하게 건너뛴다", async () => {
    const fetchImpl = vi.fn();
    const result = await pingSuccess("MISSING_PING_URL", {
      env: {},
      fetchImpl,
    });

    expect(result).toEqual({ skipped: true, ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("pingFail도 환경변수가 없으면 건너뛴다", async () => {
    const fetchImpl = vi.fn();
    const result = await pingFail("MISSING_PING_URL", "에러 상세", {
      env: {},
      fetchImpl,
    });

    expect(result).toEqual({ skipped: true, ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("pingSuccess — 정상 ping", () => {
  it("GET으로 ping URL을 그대로 호출한다", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true });
    const env = { PING_URL: "https://hc-ping.com/abc-123" };

    const result = await pingSuccess("PING_URL", { env, fetchImpl });

    expect(result).toEqual({ skipped: false, ok: true });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://hc-ping.com/abc-123",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("URL 끝의 슬래시는 제거하고 호출한다", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true });
    const env = { PING_URL: "https://hc-ping.com/abc-123/" };

    await pingSuccess("PING_URL", { env, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://hc-ping.com/abc-123",
      expect.anything(),
    );
  });
});

describe("pingFail — 실패 ping", () => {
  it("/fail 경로로 POST하고 detail을 본문에 담는다", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true });
    const env = { PING_URL: "https://hc-ping.com/abc-123" };

    await pingFail("PING_URL", "DB 연결 실패", { env, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://hc-ping.com/abc-123/fail",
      expect.objectContaining({ method: "POST", body: "DB 연결 실패" }),
    );
  });

  it("detail이 10000자를 넘으면 잘라서 보낸다(Healthchecks.io 본문 상한)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true });
    const env = { PING_URL: "https://hc-ping.com/abc-123" };
    const longDetail = "x".repeat(20000);

    await pingFail("PING_URL", longDetail, { env, fetchImpl });

    const [, options] = fetchImpl.mock.calls[0];
    expect(options.body).toHaveLength(10000);
  });

  it("detail 없이 호출해도 예외 없이 빈 본문으로 POST한다", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true });
    const env = { PING_URL: "https://hc-ping.com/abc-123" };

    const result = await pingFail("PING_URL", undefined, { env, fetchImpl });

    expect(result.ok).toBe(true);
    const [, options] = fetchImpl.mock.calls[0];
    expect(options.body).toBe("");
  });
});

describe("네트워크 오류 처리", () => {
  it("fetch가 실패해도 예외를 던지지 않고 ok:false를 반환한다", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("network down"));
    const env = { PING_URL: "https://hc-ping.com/abc-123" };

    const result = await pingSuccess("PING_URL", { env, fetchImpl });

    expect(result).toEqual({
      skipped: false,
      ok: false,
      error: "network down",
    });
  });

  it("타임아웃 시에도 예외를 던지지 않는다(AbortError 흡수)", async () => {
    const fetchImpl = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new Error("The operation was aborted")),
          );
        }),
    );
    const env = { PING_URL: "https://hc-ping.com/abc-123" };

    const result = await pingSuccess("PING_URL", {
      env,
      fetchImpl,
      timeoutMs: 5,
    });

    expect(result.ok).toBe(false);
  });

  it("HTTP 응답은 받았지만 상태 코드가 실패(4xx/5xx)면 ok:false로 판정한다(fetch는 이 경우 reject하지 않음)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const env = { PING_URL: "https://hc-ping.com/abc-123" };

    const result = await pingSuccess("PING_URL", { env, fetchImpl });

    expect(result).toEqual({ skipped: false, ok: false, error: "HTTP 404" });
  });

  it("pingFail도 HTTP 실패 응답을 ok:false로 판정한다", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const env = { PING_URL: "https://hc-ping.com/abc-123" };

    const result = await pingFail("PING_URL", "상세", { env, fetchImpl });

    expect(result).toEqual({ skipped: false, ok: false, error: "HTTP 500" });
  });
});

describe("연결 실패 원인 기록", () => {
  const env = { PING_URL: "https://hc-ping.com/abc-123" };
  const connectError = (code, address) =>
    Object.assign(new Error(`connect ${code} ${address}:443`), {
      code,
      address,
      port: 443,
    });

  it("여러 주소의 연결 실패가 cause에 묶여 오면 주소마다 코드와 주소를 error에 붙인다", async () => {
    const cause = Object.assign(
      new AggregateError([
        connectError("ETIMEDOUT", "178.63.26.145"),
        connectError("ENETUNREACH", "2a01:4f8:141:4258::2"),
      ]),
      { code: "ETIMEDOUT" },
    );
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new TypeError("fetch failed", { cause }));

    const result = await pingSuccess("PING_URL", { env, fetchImpl });

    expect(result).toEqual({
      skipped: false,
      ok: false,
      error:
        "fetch failed (ETIMEDOUT 178.63.26.145:443, ENETUNREACH 2a01:4f8:141:4258::2:443)",
    });
  });

  it("cause가 주소 없는 오류 하나면 그 코드만 붙인다", async () => {
    const cause = Object.assign(new Error("unable to get local issuer"), {
      code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    });
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new TypeError("fetch failed", { cause }));

    const result = await pingFail("PING_URL", "상세", { env, fetchImpl });

    expect(result.error).toBe(
      "fetch failed (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)",
    );
  });

  it("cause에 코드가 없으면 메시지를 붙인다", async () => {
    const cause = new Error("other side closed");
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new TypeError("fetch failed", { cause }));

    const result = await pingSuccess("PING_URL", { env, fetchImpl });

    expect(result.error).toBe("fetch failed (other side closed)");
  });
});

describe("주소당 연결 대기 시간", () => {
  const env = { PING_URL: "https://hc-ping.com/abc-123" };
  let original;

  beforeEach(() => {
    original = net.getDefaultAutoSelectFamilyAttemptTimeout();
  });

  afterEach(() => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(original);
  });

  it("Node 기본값(250ms)이면 보내기 전에 2000ms로 늘린다", async () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(250);
    let seen;
    const fetchImpl = vi.fn(async () => {
      seen = net.getDefaultAutoSelectFamilyAttemptTimeout();
      return { ok: true };
    });

    await pingSuccess("PING_URL", { env, fetchImpl });

    expect(seen).toBe(2000);
  });

  it("이미 더 길게 잡혀 있으면 줄이지 않는다", async () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(5000);
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true });

    await pingSuccess("PING_URL", { env, fetchImpl });

    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(5000);
  });
});

describe("shouldPersistState — ping이 진짜로 성공/스킵했을 때만 상태 저장을 허용", () => {
  it("전송에 성공하면(ok:true) 저장을 허용한다", () => {
    expect(shouldPersistState({ skipped: false, ok: true })).toBe(true);
  });

  it("ping URL이 없어 애초에 안 보냈으면(skipped:true) 저장을 허용한다", () => {
    expect(shouldPersistState({ skipped: true, ok: false })).toBe(true);
  });

  it("실제로 전송을 시도했다가 실패했으면(ok:false, skipped:false) 저장을 막는다", () => {
    expect(
      shouldPersistState({ skipped: false, ok: false, error: "HTTP 404" }),
    ).toBe(false);
  });
});
