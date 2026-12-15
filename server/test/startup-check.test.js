import { describe, it, expect } from "vitest";
import { findStartupProblems } from "../startup-check.js";

describe("findStartupProblems — 기동 전 환경 값 검사", () => {
  it("운영 설정에 토큰 비밀값이 있으면 문제가 없다", () => {
    expect(
      findStartupProblems({
        NODE_ENV: "production",
        PARTICIPANT_TOKEN_SECRET: "secret",
      }),
    ).toEqual([]);
  });

  it.each([
    ["없으면", undefined],
    ["빈 문자열이면", ""],
  ])("운영 설정에서 토큰 비밀값이 %s 문제 하나를 돌려준다", (_, secret) => {
    const problems = findStartupProblems({
      NODE_ENV: "production",
      PARTICIPANT_TOKEN_SECRET: secret,
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("PARTICIPANT_TOKEN_SECRET");
  });

  it.each(["development", "test"])(
    "%s에서는 토큰 비밀값이 없어도 토큰 검사를 건너뛰는 지금 동작을 유지한다",
    (nodeEnv) => {
      expect(findStartupProblems({ NODE_ENV: nodeEnv })).toEqual([]);
    },
  );

  it.each([
    ["없으면", undefined],
    ["빈 문자열이면", ""],
  ])(
    "NODE_ENV가 %s 토큰 비밀값이 있어도 문제 하나를 돌려준다",
    (_, nodeEnv) => {
      const problems = findStartupProblems({
        NODE_ENV: nodeEnv,
        PARTICIPANT_TOKEN_SECRET: "secret",
      });

      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("NODE_ENV");
    },
  );

  it("NODE_ENV와 토큰 비밀값이 둘 다 비면 NODE_ENV만 문제로 든다", () => {
    const problems = findStartupProblems({});

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("NODE_ENV가 비어 있습니다");
  });
});
