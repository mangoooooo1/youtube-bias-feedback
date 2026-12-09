import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import crypto from "node:crypto";

const require = createRequire(import.meta.url);
const {
  parseAssignInput,
  median,
  smd,
  assignWave,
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

  it("층 순서는 SHA-256(시드:stratumN), 층 안 순서는 SHA-256(시드:번호)이 작은 순이다", () => {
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
