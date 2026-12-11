import { describe, it, expect, afterAll } from "vitest";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const require = createRequire(import.meta.url);
const {
  parseAssignInput,
  median,
  smd,
  assignWave,
  parseArgs,
  parseResultCsv,
  isInsideRepo,
  readToolVersion,
  toResultCsv,
  formatSummary,
  run,
} = require("../../scripts/assign-groups.js");

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const person = (id, age, hours) => ({ id, age, hours });
// 16진수 문자열을 언어 설정과 상관없이 문자 단위로 비교한다
const byHashOf = (toText) => (a, b) =>
  sha256(toText(a)) < sha256(toText(b)) ? -1 : 1;

// 테스트용 결정적 난수(시드가 같으면 같은 수열)
function makeRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 나이·시간을 정수로 만들어 중앙값과 같은 값이 자주 생기게 한다
function makeWave(wave, n, random) {
  return Array.from({ length: n }, (_, i) =>
    person(
      `${wave}-${String(i + 1).padStart(2, "0")}`,
      18 + Math.floor(random() * 25),
      Math.floor(random() * 30),
    ),
  );
}

const diff = ({ EXP, CON }) => Math.abs(EXP - CON);

// 고정 예제: Python hashlib으로 따로 계산한 결과와 같다
const FIXED = [
  person("1-01", 23, 10),
  person("1-02", 21, 4),
  person("1-03", 25, 2),
  person("1-04", 19, 15),
  person("1-05", 30, 6),
  person("1-06", 22, 8),
  person("1-07", 27, 20),
  person("1-08", 24, 3),
];

describe("parseAssignInput", () => {
  it("BOM·CRLF·빈 줄을 받고, 헤더 대소문자·칸 앞뒤 공백은 가리지 않으며 시간은 소수도 받는다", () => {
    const text =
      "\uFEFF ID , Age , HOURS \r\n1-01,23,10\r\n\r\n , , \r\n1-02, 21 ,4.5\r\n";

    expect(parseAssignInput(text, 1)).toEqual([
      person("1-01", 23, 10),
      person("1-02", 21, 4.5),
    ]);
  });

  it("나이 18, 시간 0과 168은 받는다", () => {
    expect(parseAssignInput("id,age,hours\n2-01,18,0\n2-02,40,168", 2)).toEqual(
      [person("2-01", 18, 0), person("2-02", 40, 168)],
    );
  });

  it("헤더만 있으면 빈 목록이다(0명 배정은 assignWave가 막는다)", () => {
    expect(parseAssignInput("id,age,hours\n\n", 1)).toEqual([]);
  });

  it("빈 파일은 멈춘다", () => {
    expect(() => parseAssignInput("\n , \n", 1)).toThrow(
      "입력 파일이 비어 있습니다",
    );
  });

  it.each([
    ["이름 열이 더 있는 헤더", "id,name,age,hours\n1-01,홍길동,23,10"],
    ["순서가 다른 헤더", "id,hours,age\n1-01,10,23"],
    ["헤더 없는 파일", "1-01,23,10\n1-02,21,4"],
    ["세미콜론 구분", "id;age;hours\n1-01;23;10"],
  ])("%s: 헤더가 아니라고 알리고 내용은 메시지에 넣지 않는다", (_l, text) => {
    expect(() => parseAssignInput(text, 1)).toThrow(
      "1번째 줄이 id,age,hours 헤더가 아니라",
    );
    expect(() => parseAssignInput(text, 1)).not.toThrow("홍길동");
  });

  it("문제가 있는 줄을 원본 줄 번호로 한 번에 알리고, 칸 내용은 메시지에 넣지 않는다", () => {
    const text = [
      "id,age,hours",
      "1-01,23,10",
      "1-02,23,10,홍길동",
      "1-03,,10",
      "2-04,23,10",
      "1-05,17,10",
      "1-06,23.5,10",
      "1-07,23,169",
      "1-08,23,-1",
      "1-01,30,5",
      "1-09,abc,1e1",
      "10-01,23,10",
    ].join("\n");

    expect(() => parseAssignInput(text, 1)).toThrow(
      "3번째 줄(칸 4개), 4번째 줄(빈 칸), 5번째 줄(번호 형식), 6번째 줄(나이), 7번째 줄(나이), 8번째 줄(시간), 9번째 줄(시간), 10번째 줄(2번째 줄과 같은 번호), 11번째 줄(나이, 시간), 12번째 줄(번호 형식)",
    );
    expect(() => parseAssignInput(text, 1)).not.toThrow("홍길동");
  });

  it.each([0, 1.5, "1"])("차수가 %j이면 받지 않는다", (wave) => {
    expect(() => parseAssignInput("id,age,hours\n1-01,23,10", wave)).toThrow(
      "차수는 1 이상의 정수",
    );
  });
});

describe("median과 구간 경계", () => {
  it("홀수 개면 가운데 값, 짝수 개면 가운데 두 값의 평균이다", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
  });

  it("중앙값과 같은 값은 낮은 구간에 넣는다", () => {
    const participants = [
      person("1-01", 20, 5),
      person("1-02", 22, 5),
      person("1-03", 22, 9),
      person("1-04", 22, 1),
      person("1-05", 30, 5),
    ];

    const result = assignWave({ wave: 1, seed: "7", participants });

    expect(result.boundaries).toEqual({ age: 22, hours: 5 });
    const stratumOf = Object.fromEntries(
      result.assignments.map((a) => [a.id, a.stratum]),
    );
    expect(stratumOf).toEqual({
      "1-01": 1,
      "1-02": 1,
      "1-03": 2,
      "1-04": 1,
      "1-05": 3,
    });
  });
});

describe("assignWave — 재현성", () => {
  it("고정 예제(시드 1001)는 따로 계산한 경계·층 순서·시작 집단·배정과 같다", () => {
    const result = assignWave({ wave: 1, seed: "1001", participants: FIXED });

    expect(result.boundaries).toEqual({ age: 23.5, hours: 7 });
    expect(result.strataOrder).toEqual([4, 2, 1, 3]);
    expect(result.start).toEqual({
      group: "EXP",
      reason: "1차수라 시드로 정함",
    });
    expect(
      result.assignments.map((a) => [a.id, a.stratum, a.order, a.group]),
    ).toEqual([
      ["1-07", 4, 1, "EXP"],
      ["1-04", 2, 2, "CON"],
      ["1-06", 2, 3, "EXP"],
      ["1-01", 2, 4, "CON"],
      ["1-02", 1, 5, "EXP"],
      ["1-03", 3, 6, "CON"],
      ["1-08", 3, 7, "EXP"],
      ["1-05", 3, 8, "CON"],
    ]);
    expect(result.assignments[0]).toEqual({
      wave: 1,
      id: "1-07",
      age: 27,
      hours: 20,
      stratum: 4,
      order: 1,
      group: "EXP",
    });
  });

  it("고정 예제 2차수(시드 1002)는 해시 순서 대신 층 번호별 누적 차이가 가장 작은 층 순서를 쓰고, 따로 계산한 배정과 같다", () => {
    const wave1 = assignWave({ wave: 1, seed: "1001", participants: FIXED });

    const result = assignWave({
      wave: 2,
      seed: "1002",
      participants: [
        person("2-01", 30, 18),
        person("2-02", 20, 10),
        person("2-03", 29, 11),
        person("2-04", 23, 6),
        person("2-05", 31, 3),
        person("2-06", 29, 5),
      ],
      previous: wave1.assignments,
    });

    // 해시 순서대로면 3층 1/3, 4층 2/0으로 벌어진다
    expect([1, 2, 3, 4].sort(byHashOf((s) => `1002:stratum${s}`))).toEqual([
      2, 3, 4, 1,
    ]);
    expect(result.strataOrder).toEqual([2, 4, 3, 1]);
    expect(result.start).toEqual({
      group: "CON",
      reason: "앞 차수까지 누적 인원이 같아 시드로 정함",
    });
    expect(
      result.assignments.map((a) => [a.id, a.stratum, a.order, a.group]),
    ).toEqual([
      ["2-03", 2, 1, "CON"],
      ["2-02", 2, 2, "EXP"],
      ["2-01", 4, 3, "CON"],
      ["2-05", 3, 4, "EXP"],
      ["2-04", 1, 5, "CON"],
      ["2-06", 1, 6, "EXP"],
    ]);
    expect(result.counts.strataCumulative).toEqual({
      1: { EXP: 2, CON: 1 },
      2: { EXP: 2, CON: 3 },
      3: { EXP: 2, CON: 2 },
      4: { EXP: 1, CON: 1 },
    });
  });

  it("같은 입력·시드면 결과가 같고, 입력 줄 순서를 바꿔도 같다", () => {
    const participants = makeWave(1, 27, makeRandom(42));
    const shuffled = [...participants].reverse();
    shuffled.push(shuffled.shift());

    const first = assignWave({ wave: 1, seed: "1001", participants });

    expect(assignWave({ wave: 1, seed: "1001", participants })).toEqual(first);
    expect(
      assignWave({ wave: 1, seed: "1001", participants: shuffled }),
    ).toEqual(first);
  });

  it("1차수(앞 차수 없음)는 층 순서가 SHA-256(시드:stratumN), 층 안 순서는 SHA-256(시드:번호)이 작은 순이다", () => {
    const participants = makeWave(1, 30, makeRandom(7));
    const seed = "2024";

    const result = assignWave({ wave: 1, seed, participants });

    const expectedStrata = [1, 2, 3, 4].sort(
      byHashOf((s) => `${seed}:stratum${s}`),
    );
    expect(result.strataOrder).toEqual(expectedStrata);
    const expectedIds = expectedStrata.flatMap((stratum) =>
      result.assignments
        .filter((a) => a.stratum === stratum)
        .map((a) => a.id)
        .sort(byHashOf((id) => `${seed}:${id}`)),
    );
    expect(result.assignments.map((a) => a.id)).toEqual(expectedIds);
  });

  it("시드가 다르면 순서가 달라진다", () => {
    const a = assignWave({ wave: 1, seed: "1001", participants: FIXED });
    const b = assignWave({ wave: 1, seed: "1002", participants: FIXED });

    expect(b.assignments.map((x) => x.id)).not.toEqual(
      a.assignments.map((x) => x.id),
    );
  });
});

describe("assignWave — 균형", () => {
  it("시드 100개 × 인원 1~40명에서 줄 순서대로 번갈아 넣고, 층마다·차수 전체 인원 차이가 1명 이하다", () => {
    // 4,000번 돌리므로 어긋난 경우만 모아 한 번에 확인한다
    const failures = [];
    for (let seed = 1; seed <= 100; seed += 1) {
      const random = makeRandom(seed * 7919);
      for (let n = 1; n <= 40; n += 1) {
        const { assignments, counts } = assignWave({
          wave: 1,
          seed: String(seed),
          participants: makeWave(1, n, random),
        });

        const alternates = assignments.every(
          (a, i) =>
            a.order === i + 1 &&
            (i === 0 || a.group !== assignments[i - 1].group),
        );
        const strataBalanced = Object.values(counts.strata).every(
          (c) => diff(c) <= 1,
        );
        if (
          !alternates ||
          !strataBalanced ||
          diff(counts.wave) > 1 ||
          counts.wave.EXP + counts.wave.CON !== n
        ) {
          failures.push(`시드 ${seed}, ${n}명`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("3개 차수를 이어 돌리면 차수마다 층별 인원 차이가 1명 이하이고, 누적 인원 차이도 1명 이하다", () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const random = makeRandom(seed * 104729);
      const previous = [];
      for (let wave = 1; wave <= 3; wave += 1) {
        const n = 5 + Math.floor(random() * 31);
        const result = assignWave({
          wave,
          seed: `${seed}${wave}`,
          participants: makeWave(wave, n, random),
          previous: [...previous],
        });

        for (const counts of Object.values(result.counts.strata)) {
          expect(diff(counts)).toBeLessThanOrEqual(1);
        }
        previous.push(...result.assignments);
        expect(result.counts.cumulative).toEqual({
          EXP: previous.filter((p) => p.group === "EXP").length,
          CON: previous.filter((p) => p.group === "CON").length,
        });
        expect(diff(result.counts.cumulative)).toBeLessThanOrEqual(1);
      }
    }
  });

  const byLabel = (rows) =>
    Object.fromEntries(
      [1, 2, 3, 4].map((s) => {
        const inStratum = rows.filter((r) => r.stratum === s);
        return [
          s,
          {
            EXP: inStratum.filter((r) => r.group === "EXP").length,
            CON: inStratum.filter((r) => r.group === "CON").length,
          },
        ];
      }),
    );

  it("층마다 한 명씩인 두 차수를 같은 시드로 돌려도 층 번호별 누적이 한쪽으로 쌓이지 않는다", () => {
    const people = (wave) =>
      [
        [20, 1],
        [20, 10],
        [40, 1],
        [40, 10],
      ].map(([age, hours], i) => person(`${wave}-0${i + 1}`, age, hours));
    const wave1 = assignWave({
      wave: 1,
      seed: "1001",
      participants: people(1),
    });

    const wave2 = assignWave({
      wave: 2,
      seed: "1001",
      participants: people(2),
      previous: wave1.assignments,
    });

    const balanced = { EXP: 1, CON: 1 };
    const expected = { 1: balanced, 2: balanced, 3: balanced, 4: balanced };
    expect(byLabel([...wave1.assignments, ...wave2.assignments])).toEqual(
      expected,
    );
    expect(wave2.counts.strataCumulative).toEqual(expected);
    expect(wave2.counts.wave).toEqual({ EXP: 2, CON: 2 });
    expect(wave2.counts.cumulative).toEqual({ EXP: 4, CON: 4 });
  });

  it("층 순서 24가지 중 층 번호별 누적 |EXP−CON|의 최댓값, 같으면 합이 가장 작은 첫 순서(해시 순서 기준 사전순)를 쓰고, 기존 균형도 지킨다", () => {
    const permutations = (items) =>
      items.length <= 1
        ? [items]
        : items.flatMap((x, i) =>
            permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(
              (rest) => [x, ...rest],
            ),
          );
    // 한 줄로 이어 번갈아 넣으면 홀수 인원 층만 한 명이 남고, 다음 층의 시작 집단이 바뀐다
    const scoreOf = (order, sizes, gapsBefore, start) => {
      const gaps = { ...gapsBefore };
      let next = start;
      for (const s of order) {
        if (sizes[s] % 2 === 1) {
          gaps[s] += next === "EXP" ? 1 : -1;
          next = next === "EXP" ? "CON" : "EXP";
        }
      }
      const abs = Object.values(gaps).map(Math.abs);
      return [Math.max(...abs), abs.reduce((a, b) => a + b, 0)];
    };
    const failures = [];
    let reordered = 0;
    for (let seed = 1; seed <= 50; seed += 1) {
      const random = makeRandom(seed * 15485863);
      const previous = [];
      for (let wave = 1; wave <= 3; wave += 1) {
        const seedText = `${seed}${wave}`;
        const result = assignWave({
          wave,
          seed: seedText,
          participants: makeWave(wave, 5 + Math.floor(random() * 31), random),
          previous: [...previous],
        });

        const hashOrder = [1, 2, 3, 4].sort(
          byHashOf((s) => `${seedText}:stratum${s}`),
        );
        const sizes = Object.fromEntries(
          [1, 2, 3, 4].map((s) => [
            s,
            result.assignments.filter((a) => a.stratum === s).length,
          ]),
        );
        const gapsBefore = Object.fromEntries(
          Object.entries(byLabel(previous)).map(([s, c]) => [s, c.EXP - c.CON]),
        );
        let expected = null;
        let best = null;
        for (const order of permutations(hashOrder)) {
          const score = scoreOf(order, sizes, gapsBefore, result.start.group);
          if (
            best === null ||
            score[0] < best[0] ||
            (score[0] === best[0] && score[1] < best[1])
          ) {
            best = score;
            expected = order;
          }
        }
        if (JSON.stringify(expected) !== JSON.stringify(hashOrder)) {
          reordered += 1;
        }
        previous.push(...result.assignments);

        const alternates = result.assignments.every(
          (a, i) =>
            a.order === i + 1 &&
            (i === 0 || a.group !== result.assignments[i - 1].group),
        );
        if (
          JSON.stringify(result.strataOrder) !== JSON.stringify(expected) ||
          !alternates ||
          Object.values(result.counts.strata).some((c) => diff(c) > 1) ||
          diff(result.counts.wave) > 1 ||
          diff(result.counts.cumulative) > 1 ||
          JSON.stringify(result.counts.strataCumulative) !==
            JSON.stringify(byLabel(previous))
        ) {
          failures.push(`시드 ${seed}, ${wave}차수`);
        }
      }
    }
    expect(failures).toEqual([]);
    // 해시 순서를 바꾸는 경우가 실제로 시험되었는지
    expect(reordered).toBeGreaterThan(0);
  });

  it("빈 층이 있거나 한 명뿐이어도 배정한다", () => {
    const same = [person("1-01", 25, 5), person("1-02", 25, 5)];
    const one = assignWave({
      wave: 1,
      seed: "3",
      participants: [person("1-01", 25, 5)],
    });

    const result = assignWave({ wave: 1, seed: "3", participants: same });

    expect(result.assignments.map((a) => a.stratum)).toEqual([1, 1]);
    expect(result.counts.strata).toEqual({
      1: { EXP: 1, CON: 1 },
      2: { EXP: 0, CON: 0 },
      3: { EXP: 0, CON: 0 },
      4: { EXP: 0, CON: 0 },
    });
    expect(one.assignments).toHaveLength(1);
    expect(one.assignments[0].group).toBe(one.start.group);
  });
});

describe("assignWave — 시작 집단", () => {
  const seedGroup = (seed) =>
    parseInt(sha256(`${seed}:start`)[0], 16) < 8 ? "EXP" : "CON";
  // 시드 규칙이 EXP를 고르는 시드와 CON을 고르는 시드를 하나씩 찾는다
  const seeds = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
  const expSeed = seeds.find((s) => seedGroup(s) === "EXP");
  const conSeed = seeds.find((s) => seedGroup(s) === "CON");
  const wave1 = (seed) =>
    assignWave({ wave: 1, seed, participants: makeWave(1, 5, makeRandom(1)) })
      .assignments;

  it("1차수는 SHA-256(시드:start)의 첫 자리가 0~7이면 실험군, 8~f면 대조군부터 시작한다", () => {
    expect(expSeed).toBeDefined();
    expect(conSeed).toBeDefined();

    for (const seed of [expSeed, conSeed]) {
      const result = assignWave({ wave: 1, seed, participants: FIXED });
      expect(result.start).toEqual({
        group: seedGroup(seed),
        reason: "1차수라 시드로 정함",
      });
      expect(result.assignments[0].group).toBe(seedGroup(seed));
    }
  });

  it("2차수부터는 시드와 상관없이 앞 차수까지 누적 인원이 적은 집단부터 시작한다", () => {
    // 5명이라 1차수 시작 집단이 3명, 다른 집단이 2명이다
    const previous = wave1(expSeed);
    const fewer = previous[0].group === "EXP" ? "CON" : "EXP";

    for (const seed of [expSeed, conSeed]) {
      const result = assignWave({
        wave: 2,
        seed,
        participants: makeWave(2, 4, makeRandom(2)),
        previous,
      });
      expect(result.start).toEqual({
        group: fewer,
        reason: "앞 차수까지 누적 인원이 적은 집단",
      });
    }
  });

  it("앞 차수까지 누적 인원이 같으면 시드 규칙으로 시작 집단을 정한다", () => {
    const previous = assignWave({
      wave: 1,
      seed: "1",
      participants: makeWave(1, 6, makeRandom(3)),
    }).assignments;

    for (const seed of [expSeed, conSeed]) {
      const result = assignWave({
        wave: 2,
        seed,
        participants: makeWave(2, 3, makeRandom(4)),
        previous,
      });
      expect(result.start).toEqual({
        group: seedGroup(seed),
        reason: "앞 차수까지 누적 인원이 같아 시드로 정함",
      });
    }
  });
});

describe("smd", () => {
  it("(실험군 평균 − 대조군 평균) ÷ √((두 표본분산의 합) / 2)이다", () => {
    expect(smd([20, 22, 24], [18, 20, 22])).toBe(1);
    expect(smd([1, 3], [0, 0, 0, 4])).toBeCloseTo(1 / Math.sqrt(3), 12);
    expect(smd([18, 20, 22], [20, 22, 24])).toBe(-1);
  });

  it("한 집단이 2명 미만이거나 두 집단 모두 값이 하나뿐이면 null이다", () => {
    expect(smd([20], [18, 22])).toBeNull();
    expect(smd([20, 22], [])).toBeNull();
    expect(smd([5, 5], [5, 5, 5])).toBeNull();
  });

  it("고정 예제의 차수별 SMD는 손으로 계산한 값과 같다", () => {
    const result = assignWave({ wave: 1, seed: "1001", participants: FIXED });

    // 나이: 실험 27·22·21·24(평균 23.5, 분산 7), 대조 19·23·25·30(평균 24.25, 분산 251/12)
    expect(result.smd.wave.age).toBeCloseTo(
      -0.75 / Math.sqrt((7 + 251 / 12) / 2),
      12,
    );
    expect(result.smd.cumulative).toEqual(result.smd.wave);
  });

  it("누적 SMD는 앞 차수와 이번 차수를 합쳐 계산한다", () => {
    const previous = assignWave({
      wave: 1,
      seed: "11",
      participants: makeWave(1, 9, makeRandom(5)),
    }).assignments;

    const result = assignWave({
      wave: 2,
      seed: "12",
      participants: makeWave(2, 8, makeRandom(6)),
      previous,
    });

    const all = [...previous, ...result.assignments];
    const values = (group, key) =>
      all.filter((p) => p.group === group).map((p) => p[key]);
    expect(result.smd.cumulative).toEqual({
      age: smd(values("EXP", "age"), values("CON", "age")),
      hours: smd(values("EXP", "hours"), values("CON", "hours")),
    });
    expect(result.smd.cumulative).not.toEqual(result.smd.wave);
  });
});

describe("assignWave — 입력·앞 차수 검사", () => {
  const wave1 = assignWave({
    wave: 1,
    seed: "1",
    participants: makeWave(1, 4, makeRandom(8)),
  }).assignments;
  const wave2 = assignWave({
    wave: 2,
    seed: "2",
    participants: makeWave(2, 4, makeRandom(9)),
    previous: wave1,
  }).assignments;

  it.each(["", "1001 ", "abc", "-1", 1001])(
    "시드가 %j이면 받지 않는다",
    (seed) => {
      expect(() => assignWave({ wave: 1, seed, participants: FIXED })).toThrow(
        "시드는 숫자로만 된 값",
      );
    },
  );

  it.each([0, 2.5, "1"])("차수가 %j이면 받지 않는다", (wave) => {
    expect(() => assignWave({ wave, seed: "1", participants: FIXED })).toThrow(
      "차수는 1 이상의 정수",
    );
  });

  it("배정할 사람이 없으면 멈춘다", () => {
    expect(() => assignWave({ wave: 1, seed: "1", participants: [] })).toThrow(
      "배정할 사람이 없습니다",
    );
  });

  it("1차수에 앞 차수 결과가 들어오면 멈춘다", () => {
    expect(() =>
      assignWave({
        wave: 1,
        seed: "1",
        participants: makeWave(1, 3, makeRandom(10)).map((p) => ({
          ...p,
          id: p.id.replace("1-", "1-9"),
        })),
        previous: wave1,
      }),
    ).toThrow("이번 1차수보다 앞 차수가 아닌 결과가 있습니다(1차수)");
  });

  it("빠진 앞 차수가 있거나 이번 차수 이후 결과가 섞이면 멈춘다", () => {
    const participants = makeWave(3, 3, makeRandom(11));

    expect(() =>
      assignWave({ wave: 3, seed: "3", participants, previous: wave2 }),
    ).toThrow("1차수 결과가 없습니다");
    expect(() =>
      assignWave({
        wave: 3,
        seed: "3",
        participants,
        previous: [...wave1, ...wave2, { ...wave2[0], wave: 3, id: "3-99" }],
      }),
    ).toThrow("이번 3차수보다 앞 차수가 아닌 결과가 있습니다(3차수)");
  });

  it("앞 차수와 번호가 겹치거나, 앞 차수 결과 안에 같은 번호나 다른 집단 이름이 있으면 멈춘다", () => {
    const participants = [person("2-01", 23, 5), person("1-02", 25, 7)];

    expect(() =>
      assignWave({ wave: 2, seed: "2", participants, previous: wave1 }),
    ).toThrow("앞 차수와 번호가 겹칩니다: 1-02");
    expect(() =>
      assignWave({
        wave: 2,
        seed: "2",
        participants: makeWave(2, 3, makeRandom(12)),
        previous: [...wave1, wave1[0]],
      }),
    ).toThrow(`앞 차수 결과에 같은 번호가 있습니다: ${wave1[0].id}`);
    expect(() =>
      assignWave({
        wave: 2,
        seed: "2",
        participants: makeWave(2, 3, makeRandom(12)),
        previous: [...wave1.slice(1), { ...wave1[0], group: "TEST-EXP" }],
      }),
    ).toThrow("집단이 EXP·CON이 아닌 줄 1개");
  });
});

// ---- CLI 입출력: 모두 임시 폴더에서 돌린다 ----

const SCRIPT_PATH = require.resolve("../../scripts/assign-groups.js");
const REAL_REPO = path.resolve(path.dirname(SCRIPT_PATH), "..", "..");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "vl-assign-"));
afterAll(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

const newDir = (name) => fs.mkdtempSync(path.join(TMP_ROOT, `${name}-`));
const toInputCsv = (people) =>
  ["id,age,hours", ...people.map((p) => `${p.id},${p.age},${p.hours}`)].join(
    "\n",
  ) + "\n";
const writeInput = (dir, people) => {
  const file = path.join(dir, "input.csv");
  fs.writeFileSync(file, toInputCsv(people));
  return file;
};
const COMMIT = "c".repeat(40);
const deps = (extra = {}) => ({
  readVersion: () => ({ commit: COMMIT, matchesHead: true }),
  now: () => new Date("2026-12-14T00:00:00.000Z"),
  ...extra,
});
const args = ({ wave, seed, input, out, prev = [] }) => [
  "--wave",
  String(wave),
  "--seed",
  seed,
  "--in",
  input,
  ...prev.flatMap((p) => ["--prev", p]),
  "--out",
  out,
];

describe("parseArgs", () => {
  it("필수 인자와 여러 번 쓴 --prev, --옵션=값 형식을 읽는다", () => {
    expect(
      parseArgs([
        "--wave",
        "3",
        "--seed",
        "1003",
        "--in",
        "a.csv",
        "--prev",
        "w1.csv",
        "--prev=w2.csv",
        "--out",
        "o",
      ]),
    ).toEqual({
      wave: 3,
      seed: "1003",
      input: "a.csv",
      out: "o",
      prev: ["w1.csv", "w2.csv"],
    });
  });

  it("--prev가 없으면 빈 목록이다", () => {
    expect(
      parseArgs(["--wave", "1", "--seed", "1", "--in", "a", "--out", "o"]).prev,
    ).toEqual([]);
  });

  it("빠진 필수 인자를 모두 알리고 사용법을 보여 준다", () => {
    expect(() => parseArgs([])).toThrow(
      "인자에 문제가 있습니다: --wave 없음, --seed 없음, --in 없음, --out 없음\n사용법:",
    );
  });

  it("같은 필수 인자를 두 번 쓰면 마지막 값을 쓰지 않고 멈춘다", () => {
    expect(() =>
      parseArgs([
        "--wave",
        "1",
        "--wave",
        "2",
        "--seed",
        "1",
        "--in",
        "a",
        "--out",
        "o",
      ]),
    ).toThrow("--wave 2번 씀");
  });

  it.each([
    ["0", "1", "--wave는 1 이상의 정수"],
    ["1.5", "1", "--wave는 1 이상의 정수"],
    ["01", "1", "--wave는 1 이상의 정수"],
    ["1", "1001a", "--seed는 숫자만"],
  ])("--wave %s --seed %s는 형식 오류다", (wave, seed, message) => {
    expect(() =>
      parseArgs(["--wave", wave, "--seed", seed, "--in", "a", "--out", "o"]),
    ).toThrow(message);
  });

  it.each([
    ["모르는 옵션", ["--seeds", "1"]],
    ["위치 인자", ["input.csv"]],
    ["값이 빠진 옵션", ["--in"]],
    ["값 자리에 다른 옵션", ["--in", "--out", "o"]],
  ])("%s는 읽지 못했다고 알리고 원래 오류를 cause로 남긴다", (_l, argv) => {
    let error;
    try {
      parseArgs(argv);
    } catch (err) {
      error = err;
    }
    expect(error.message).toContain("인자를 읽지 못했습니다");
    expect(error.message).toContain("사용법:");
    expect(error.cause).toBeInstanceOf(Error);
  });
});

describe("toResultCsv · parseResultCsv", () => {
  it("번호 순(숫자 기준)으로 쓰고, 다시 읽으면 같은 배정이 나온다", () => {
    const { assignments } = assignWave({
      wave: 1,
      seed: "1001",
      participants: [...FIXED, person("1-10", 26, 9), person("1-2", 20, 1)],
    });

    const text = toResultCsv(assignments);

    const lines = text.split("\n");
    expect(lines[0]).toBe("wave,id,age,hours,stratum,order,group");
    expect(lines.slice(1, -1).map((l) => l.split(",")[1])).toEqual([
      "1-01",
      "1-02",
      "1-2",
      "1-03",
      "1-04",
      "1-05",
      "1-06",
      "1-07",
      "1-08",
      "1-10",
    ]);
    expect(text.endsWith("\n")).toBe(true);
    expect(
      parseResultCsv(text, "result.csv").sort((a, b) => a.order - b.order),
    ).toEqual(assignments);
  });

  it("0.000001보다 작은 시간과 10의 21제곱 이상 나이도 지수 표기 없이 써서 다시 읽으면 같은 값이다", () => {
    const participants = parseAssignInput(
      [
        "id,age,hours",
        "1-01,23,0.0000001",
        "1-02,30,0.00000015",
        "1-03,25,0.000001",
        "1-04,1000000000000000000000,0",
        "1-05,40,12.5",
      ].join("\n"),
      1,
    );
    const { assignments } = assignWave({ wave: 1, seed: "1001", participants });

    const text = toResultCsv(assignments);

    expect(text).not.toMatch(/\de[+-]?\d/);
    expect(text).toContain(",0.0000001,");
    expect(text).toContain(",0.00000015,");
    expect(text).toContain(",1000000000000000000000,");
    expect(
      parseResultCsv(text, "result.csv").sort((a, b) => a.order - b.order),
    ).toEqual(assignments);
  });

  it("헤더가 다르거나 비어 있으면 파일 이름과 함께 멈춘다", () => {
    expect(() => parseResultCsv("id,age,hours\n1-01,23,10", "w1.csv")).toThrow(
      "w1.csv: 1번째 줄이 wave,id,age,hours,stratum,order,group 헤더가 아니라",
    );
    expect(() => parseResultCsv("\n", "w1.csv")).toThrow(
      "w1.csv: 파일이 비어 있습니다",
    );
  });

  it("문제가 있는 줄을 파일 이름과 원본 줄 번호로 한 번에 알린다", () => {
    const text = [
      "wave,id,age,hours,stratum,order,group",
      "1,1-01,23,10,1,1,EXP",
      "x,1-02,23,10,1,2,CON",
      "1,2026-01-03,23,10,1,3,EXP",
      "1,1-04,17,10,5,0,TEST-EXP",
      "1,1-05,23,169,1,5,CON",
      "1,1-06,23,10,1,6",
      "1,1-07,,10,1,7,EXP",
    ].join("\r\n");

    expect(() => parseResultCsv(text, "w1.csv")).toThrow(
      "w1.csv에 문제가 있어 배정하지 않았습니다: 3번째 줄(차수), 4번째 줄(번호 형식), 5번째 줄(나이, 층, 줄 순서, 집단), 6번째 줄(시간), 7번째 줄(칸 6개), 8번째 줄(빈 칸)",
    );
  });

  // 층 번호는 다음 차수 층 순서를 고르는 데 쓰이므로, 그 차수 중앙값으로 다시 계산한 값과 같아야 한다
  it("층 번호가 그 차수 나이·시간 중앙값으로 계산한 층과 다르면 줄 번호와 함께 멈추고, 원본은 통과한다", () => {
    const { assignments } = assignWave({
      wave: 1,
      seed: "1001",
      participants: [
        person("1-01", 20, 1),
        person("1-02", 20, 10),
        person("1-03", 40, 1),
        person("1-04", 40, 10),
      ],
    });
    const text = toResultCsv(assignments);
    const tampered = text.replace(/^1,1-01,20,1,1,/m, "1,1-01,20,1,2,");

    expect(tampered).not.toBe(text);
    expect(parseResultCsv(text, "result.csv")).toHaveLength(4);
    expect(() => parseResultCsv(tampered, "result.csv")).toThrow(
      "result.csv에 문제가 있어 배정하지 않았습니다: 2번째 줄(층이 나이·시간과 맞지 않음)",
    );
  });

  it("두 차수가 한 파일에 있으면 차수마다 그 차수 중앙값으로 층을 확인한다", () => {
    const wave1 = assignWave({
      wave: 1,
      seed: "1001",
      participants: makeWave(1, 9, makeRandom(31)),
    });
    const wave2 = assignWave({
      wave: 2,
      seed: "1002",
      participants: makeWave(2, 8, makeRandom(32)).map((p) => ({
        ...p,
        age: p.age + 20,
      })),
      previous: wave1.assignments,
    });
    const text = toResultCsv([...wave1.assignments, ...wave2.assignments]);
    const lines = text.split("\n");
    const index = lines.findIndex((l) => l.startsWith("2,2-05,"));
    const cells = lines[index].split(",");
    cells[4] = String((Number(cells[4]) % 4) + 1);
    const tampered = [
      ...lines.slice(0, index),
      cells.join(","),
      ...lines.slice(index + 1),
    ].join("\n");

    expect(parseResultCsv(text, "both.csv")).toHaveLength(17);
    expect(() => parseResultCsv(tampered, "both.csv")).toThrow(
      `both.csv에 문제가 있어 배정하지 않았습니다: ${index + 1}번째 줄(층이 나이·시간과 맞지 않음)`,
    );
  });
});

describe("isInsideRepo", () => {
  it("실제 저장소 기준으로 저장소 안 파일·저장소 자신은 안, 임시 폴더는 밖이다", () => {
    expect(isInsideRepo(REAL_REPO, path.join(REAL_REPO, "package.json"))).toBe(
      true,
    );
    expect(isInsideRepo(REAL_REPO, REAL_REPO)).toBe(true);
    expect(isInsideRepo(REAL_REPO, TMP_ROOT)).toBe(false);
  });

  it("이름이 ..로 시작하는 저장소 안 폴더를 밖으로 잘못 보지 않는다", () => {
    const repo = newDir("repo");
    const dotted = path.join(repo, "..data");
    fs.mkdirSync(dotted);
    const sibling = newDir("sibling");

    expect(isInsideRepo(repo, dotted)).toBe(true);
    expect(isInsideRepo(repo, sibling)).toBe(false);
  });
});

describe("readToolVersion — 임시 git 저장소", () => {
  // Windows에서는 git 실행 한 번에 0.3초 가까이 걸려 기본 제한 시간(5초)에 닿을 수 있다
  const GIT_TIMEOUT = 20_000;
  // 임시 저장소라 개인 git 설정(서명·줄바꿈 변환)을 따르지 않는다
  const git = (cwd, ...gitArgs) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=vitest",
        "-c",
        "user.email=vitest@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.autocrlf=false",
        ...gitArgs,
      ],
      { cwd, stdio: "ignore" },
    );

  it(
    "저장소가 아니거나 커밋이 없으면 커밋 번호를 알 수 없다",
    () => {
      const plain = newDir("plain");
      const empty = newDir("empty-repo");
      git(empty, "init", "-q");
      fs.writeFileSync(path.join(empty, "tool.js"), "a\n");

      expect(readToolVersion(plain, "tool.js")).toEqual({
        commit: null,
        matchesHead: false,
      });
      expect(readToolVersion(empty, "tool.js")).toEqual({
        commit: null,
        matchesHead: false,
      });
    },
    GIT_TIMEOUT,
  );

  it(
    "도구 파일이 HEAD와 같을 때만 matchesHead이고, 고치거나 커밋하지 않은 파일이면 아니다",
    () => {
      const repo = newDir("git-repo");
      git(repo, "init", "-q");
      const tool = path.join(repo, "tool.js");
      fs.writeFileSync(tool, "a\n");
      git(repo, "add", "tool.js");
      git(repo, "commit", "-q", "-m", "init");
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();

      expect(readToolVersion(repo, "tool.js")).toEqual({
        commit: head,
        matchesHead: true,
      });
      fs.writeFileSync(tool, "b\n");
      expect(readToolVersion(repo, "tool.js").matchesHead).toBe(false);
      git(repo, "add", "tool.js");
      expect(readToolVersion(repo, "tool.js").matchesHead).toBe(false);
      fs.writeFileSync(path.join(repo, "new.js"), "c\n");
      expect(readToolVersion(repo, "new.js")).toEqual({
        commit: head,
        matchesHead: false,
      });
    },
    GIT_TIMEOUT,
  );
});

describe("run — 1→2→3차수", () => {
  it("차수마다 result.csv·record.json을 만들고, 앞 차수 결과를 이어 받아 누적 인원 차이를 1명 이하로 둔다", () => {
    const base = newDir("waves");
    const people = {
      1: makeWave(1, 9, makeRandom(21)),
      2: makeWave(2, 8, makeRandom(22)),
      3: makeWave(3, 7, makeRandom(23)),
    };
    const dirs = {};
    const inputs = {};
    for (const w of [1, 2, 3]) {
      dirs[w] = path.join(base, `wave${w}`);
      fs.mkdirSync(dirs[w]);
      inputs[w] = writeInput(dirs[w], people[w]);
    }
    const toolSha = sha256(fs.readFileSync(SCRIPT_PATH));

    const outputs = [];
    let previous = [];
    for (const w of [1, 2, 3]) {
      const seed = `100${w}`;
      const output = run(
        args({
          wave: w,
          seed,
          input: inputs[w],
          out: dirs[w],
          prev: outputs.map((o) => o.resultPath),
        }),
        deps(),
      );

      const resultText = fs.readFileSync(output.resultPath, "utf8");
      const recordText = fs.readFileSync(output.recordPath, "utf8");
      const expected = assignWave({
        wave: w,
        seed,
        participants: people[w],
        previous,
      });
      expect(output.resultPath).toBe(path.join(dirs[w], "result.csv"));
      expect(resultText).toBe(toResultCsv(expected.assignments));
      expect(JSON.parse(recordText)).toEqual(output.record);
      expect(output.record).toMatchObject({
        wave: w,
        seed,
        createdAt: "2026-12-14T00:00:00.000Z",
        tool: {
          path: "server/scripts/assign-groups.js",
          commit: COMMIT,
          sha256: toolSha,
          node: process.version,
        },
        boundaries: expected.boundaries,
        strataOrder: expected.strataOrder,
        start: expected.start,
        counts: expected.counts,
        smd: expected.smd,
        files: {
          input: {
            name: "input.csv",
            sha256: sha256(fs.readFileSync(inputs[w])),
            rows: people[w].length,
          },
          result: {
            name: "result.csv",
            sha256: sha256(fs.readFileSync(output.resultPath)),
            rows: people[w].length,
          },
        },
      });
      expect(output.record.method.order).toContain("<시드>:<번호>");
      // 앞 차수 결과 해시가 그 차수 기록의 결과 해시와 이어진다
      expect(output.record.files.previous).toEqual(
        outputs.map((o, i) => ({
          name: "result.csv",
          sha256: o.record.files.result.sha256,
          rows: people[i + 1].length,
          waves: [i + 1],
        })),
      );
      // JSON은 Windows 경로의 \를 \\로 쓰므로, 어느 형식이든 남는 폴더 이름으로 확인한다
      expect(recordText).not.toContain(path.basename(base));
      expect(diff(output.record.counts.cumulative)).toBeLessThanOrEqual(1);

      outputs.push(output);
      previous = [...previous, ...parseResultCsv(resultText, "result.csv")];
    }
    expect(outputs[2].record.counts.cumulative).toEqual({ EXP: 12, CON: 12 });
  });
});

describe("run — 쓰기 전에 멈추는 경우", () => {
  const listFiles = (dir) => fs.readdirSync(dir).sort();

  it("입력·앞 차수 결과·출력 폴더가 없으면 모두 알린다", () => {
    const dir = newDir("missing");
    const notDir = path.join(dir, "file.txt");
    fs.writeFileSync(notDir, "x");

    expect(() =>
      run(
        args({
          wave: 2,
          seed: "1",
          input: path.join(dir, "no-input.csv"),
          prev: [path.join(dir, "no-prev.csv")],
          out: path.join(dir, "no-out"),
        }),
        deps(),
      ),
    ).toThrow(
      /입력 파일이 없습니다: .*no-input\.csv\n앞 차수 결과 파일이 없습니다: .*no-prev\.csv\n출력 폴더가 없습니다: .*no-out/,
    );
    expect(() =>
      run(args({ wave: 1, seed: "1", input: notDir, out: notDir }), deps()),
    ).toThrow("출력 폴더가 없습니다");
  });

  it.each([
    ["--in", "in"],
    ["--prev", "prev"],
    ["--out", "out"],
    ["이름이 ..로 시작하는 저장소 안 폴더", "dotted"],
  ])("%s가 저장소 안이면 아무것도 쓰지 않는다", (_l, where) => {
    const repo = newDir("fake-repo");
    const insideDir = path.join(repo, where === "dotted" ? "..data" : "data");
    fs.mkdirSync(insideDir);
    const outside = newDir("outside");
    const insideInput = writeInput(insideDir, FIXED);
    const outsideInput = writeInput(outside, FIXED);
    const insidePrev = path.join(insideDir, "result.csv");
    fs.writeFileSync(insidePrev, "x");

    const argv = args({
      wave: where === "prev" ? 2 : 1,
      seed: "1",
      input: ["in", "dotted"].includes(where) ? insideInput : outsideInput,
      prev: where === "prev" ? [insidePrev] : [],
      out: where === "out" ? insideDir : outside,
    });

    expect(() => run(argv, deps({ repoRoot: repo }))).toThrow(
      "저장소 안 경로는 쓰지 않습니다",
    );
    expect(listFiles(outside)).toEqual(["input.csv"]);
    expect(listFiles(insideDir)).toEqual(["input.csv", "result.csv"]);
    expect(fs.readFileSync(insidePrev, "utf8")).toBe("x");
  });

  it.each(["result.csv", "record.json"])(
    "출력 폴더에 %s가 이미 있으면 덮어쓰지 않고 다른 파일도 만들지 않는다",
    (existing) => {
      const dir = newDir("existing");
      const input = writeInput(dir, FIXED);
      fs.writeFileSync(path.join(dir, existing), "keep");

      expect(() =>
        run(args({ wave: 1, seed: "1001", input, out: dir }), deps()),
      ).toThrow("이미 있는 파일은 덮어쓰지 않습니다");
      expect(listFiles(dir)).toEqual(["input.csv", existing].sort());
      expect(fs.readFileSync(path.join(dir, existing), "utf8")).toBe("keep");
    },
  );

  it("git으로 커밋을 확인할 수 없거나 도구 파일이 커밋과 다르면 배정하지 않는다", () => {
    const dir = newDir("version");
    const input = writeInput(dir, FIXED);
    const argv = args({ wave: 1, seed: "1001", input, out: dir });

    expect(() =>
      run(
        argv,
        deps({ readVersion: () => ({ commit: null, matchesHead: false }) }),
      ),
    ).toThrow("git으로 도구 커밋 번호를 확인할 수 없어 배정하지 않았습니다");
    expect(() =>
      run(
        argv,
        deps({ readVersion: () => ({ commit: COMMIT, matchesHead: false }) }),
      ),
    ).toThrow(
      "server/scripts/assign-groups.js가 커밋 ccccccc의 내용과 달라 배정하지 않았습니다",
    );
    expect(listFiles(dir)).toEqual(["input.csv"]);
  });

  it("입력이나 앞 차수 결과에 문제가 있으면 파일을 만들지 않는다", () => {
    const dir = newDir("bad-files");
    const input = writeInput(dir, [person("1-01", 23, 10)]);
    const badPrev = path.join(dir, "result.csv");
    fs.writeFileSync(badPrev, "wave,id,age,hours,stratum,order,group\n1,1-01");
    const out = newDir("bad-files-out");

    expect(() => run(args({ wave: 2, seed: "2", input, out }), deps())).toThrow(
      "입력 파일에 문제가 있어 배정하지 않았습니다",
    );
    expect(() =>
      run(
        args({
          wave: 2,
          seed: "2",
          input: writeInput(newDir("w2"), [person("2-01", 23, 10)]),
          prev: [badPrev],
          out,
        }),
        deps(),
      ),
    ).toThrow("result.csv에 문제가 있어 배정하지 않았습니다: 2번째 줄(칸 2개)");
    expect(listFiles(out)).toEqual([]);
  });

  const rewrite = (file, change) => {
    const before = fs.readFileSync(file, "utf8");
    const after = change(before);
    expect(after).not.toBe(before);
    fs.writeFileSync(file, after);
  };
  const flipGroup = (text) =>
    text.replace(
      /^(1,1-01,.*,)(EXP|CON)$/m,
      (_m, head, group) => head + (group === "EXP" ? "CON" : "EXP"),
    );

  it.each([
    [
      "앞 차수 result.csv의 집단 칸 하나를 바꾸면",
      (f) => rewrite(f.resultPath, flipGroup),
      (f) => `record.json에 기록된 결과와 다릅니다: ${f.resultPath}`,
    ],
    [
      "앞 차수 result.csv의 마지막 줄을 통째로 지우면",
      (f) => rewrite(f.resultPath, (text) => text.replace(/[^\n]*\n$/, "")),
      (f) => `record.json에 기록된 결과와 다릅니다: ${f.resultPath}`,
    ],
    [
      "앞 차수 폴더에 record.json이 없으면",
      (f) => fs.rmSync(f.recordPath),
      (f) => `record.json이 없습니다: ${f.recordPath}`,
    ],
    [
      "앞 차수 record.json이 JSON이 아니면",
      (f) => fs.writeFileSync(f.recordPath, "{"),
      (f) =>
        `record.json에서 결과 해시(files.result.sha256)를 읽지 못했습니다: ${f.recordPath}`,
    ],
    [
      "앞 차수 record.json에 결과 해시가 없으면",
      (f) => fs.writeFileSync(f.recordPath, "{}"),
      (f) =>
        `record.json에서 결과 해시(files.result.sha256)를 읽지 못했습니다: ${f.recordPath}`,
    ],
  ])("%s 배정하지 않고 파일을 만들지 않는다", (_l, change, message) => {
    const dir = newDir("prev-record");
    // 마지막 줄(1-05)을 지워도 중앙값(나이 30, 시간 10)과 층이 그대로라 칸 검사는 통과한다
    const input = writeInput(dir, [
      person("1-01", 20, 1),
      person("1-02", 30, 10),
      person("1-03", 30, 10),
      person("1-04", 30, 10),
      person("1-05", 40, 20),
    ]);
    const wave1 = run(args({ wave: 1, seed: "1001", input, out: dir }), deps());
    change(wave1);
    expect(() =>
      parseResultCsv(fs.readFileSync(wave1.resultPath, "utf8"), "result.csv"),
    ).not.toThrow();
    const out = newDir("prev-record-out");

    expect(() =>
      run(
        args({
          wave: 2,
          seed: "1002",
          input: writeInput(newDir("w2"), [person("2-01", 23, 10)]),
          prev: [wave1.resultPath],
          out,
        }),
        deps(),
      ),
    ).toThrow(
      `앞 차수 결과가 그 차수 기록과 맞지 않아 배정하지 않았습니다.\n${message(wave1)}\n앞 차수 폴더의 result.csv를 같은 폴더의 record.json과 함께 원본 그대로 넣으세요.`,
    );
    expect(listFiles(out)).toEqual([]);
  });

  // 호출 순서: 1번째 result.csv, 2번째 record.json
  it.each([
    [1, "result.csv"],
    [2, "record.json"],
  ])(
    "%i번째 쓰기(%s)가 일부만 쓰고 실패하면 덜 쓴 파일과 먼저 쓴 파일을 모두 지운다",
    (failAt) => {
      const dir = newDir("write-fail");
      const input = writeInput(dir, FIXED);
      let calls = 0;
      const writeFile = (target, data, options) => {
        calls += 1;
        if (calls === failAt) {
          fs.writeFileSync(target, data.slice(0, 10));
          throw Object.assign(new Error("EFBIG: file too large, write"), {
            code: "EFBIG",
          });
        }
        fs.writeFileSync(target, data, options);
      };

      expect(() =>
        run(
          args({ wave: 1, seed: "1001", input, out: dir }),
          deps({ writeFile }),
        ),
      ).toThrow("EFBIG");
      expect(calls).toBe(failAt);
      expect(listFiles(dir)).toEqual(["input.csv"]);
    },
  );

  it("확인 뒤 다른 곳에서 record.json이 생기면 그 파일은 남기고 이번에 만든 result.csv만 지운다", () => {
    const dir = newDir("write-race");
    const input = writeInput(dir, FIXED);
    const writeFile = (target, data, options) => {
      fs.writeFileSync(target, data, options);
      fs.writeFileSync(path.join(dir, "record.json"), "keep");
    };

    expect(() =>
      run(
        args({ wave: 1, seed: "1001", input, out: dir }),
        deps({ writeFile }),
      ),
    ).toThrow("EEXIST");
    expect(listFiles(dir)).toEqual(["input.csv", "record.json"]);
    expect(fs.readFileSync(path.join(dir, "record.json"), "utf8")).toBe("keep");
  });
});

describe("formatSummary", () => {
  const paths = {
    resultPath: "C:/w1/result.csv",
    recordPath: "C:/w1/record.json",
  };

  it("시드·시작 집단·경계·층별 인원·누적 인원·SMD(소수 셋째 자리)를 한눈에 보여 준다", () => {
    const summary = formatSummary(
      assignWave({ wave: 1, seed: "1001", participants: FIXED }),
      paths,
    );

    expect(summary).toBe(
      [
        "1차수 배정 완료(시드 1001, 시작 EXP: 1차수라 시드로 정함)",
        "구간 경계: 나이 23.5 이하, 시간 7 이하가 낮은 구간",
        "층별 인원(EXP/CON): 1층 1/0, 2층 1/2, 3층 1/2, 4층 1/0",
        "층 번호별 누적(EXP/CON): 1층 1/0, 2층 1/2, 3층 1/2, 4층 1/0",
        "인원: 이번 차수 EXP 4, CON 4 / 누적 EXP 4, CON 4",
        "SMD(EXP−CON): 이번 차수 나이 -0.201, 시간 0.074 / 누적 나이 -0.201, 시간 0.074",
        "저장: C:/w1/result.csv",
        "      C:/w1/record.json",
      ].join("\n"),
    );
  });

  it("SMD를 계산할 수 없으면 계산 불가로 보여 준다", () => {
    const summary = formatSummary(
      assignWave({
        wave: 1,
        seed: "1",
        participants: [person("1-01", 23, 10)],
      }),
      paths,
    );

    expect(summary).toContain("이번 차수 나이 계산 불가, 시간 계산 불가");
  });
});
