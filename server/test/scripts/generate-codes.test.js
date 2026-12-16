import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  generateCodes,
  toCsv,
  writeCodesFile,
  checkOutPath,
  parseArgs,
  CODE_CHARS,
  CODE_SPACE,
} from "../../scripts/generate-codes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCREENS_PATH = path.join(
  __dirname,
  "../../../extension/popup/viewlens-screens.js",
);

// 참여자가 코드를 입력할 때 실제로 거치는 확장 프로그램의 검증 함수를 원본 그대로 실행한다 —
// 생성 규칙과 온보딩 규칙이 어긋나면 발급한 코드가 입력 단계에서 거부된다.
function loadParseParticipantCode() {
  const raw = fs.readFileSync(SCREENS_PATH, "utf8");
  const match = raw.match(
    /function parseParticipantCode\(raw\) \{[\s\S]*?\n\}/,
  );
  if (!match) {
    throw new Error(
      "parseParticipantCode를 찾지 못했습니다 — viewlens-screens.js 구조가 바뀌었을 수 있습니다.",
    );
  }
  return new Function(`${match[0]}\nreturn parseParticipantCode;`)();
}

describe("generateCodes", () => {
  it("요청한 개수만큼 그룹별로 만들고 중복이 없다", () => {
    const rows = generateCodes({ exp: 20, con: 20 });

    expect(rows.filter((r) => r.group === "EXP")).toHaveLength(20);
    expect(rows.filter((r) => r.group === "CON")).toHaveLength(20);
    expect(new Set(rows.map((r) => r.code)).size).toBe(40);
  });

  it("모든 코드가 확장 프로그램 온보딩 형식 검사를 통과하고, 코드만으로 그룹이 정해지지 않는다", () => {
    const parseParticipantCode = loadParseParticipantCode();

    for (const { code } of generateCodes({ exp: 20, con: 20 })) {
      expect(parseParticipantCode(code)).toEqual({ group: null, code });
    }
  });

  it("두 그룹 모두 같은 접두사를 써서 코드만으로 그룹을 알 수 없다", () => {
    for (const { code } of generateCodes({ exp: 20, con: 20 })) {
      expect(code).toMatch(/^VL-[A-Z2-9]{4}$/);
    }
  });

  it("그룹이 달라도 같은 코드를 두 번 발급하지 않는다", () => {
    // EXP의 첫 코드와 같은 코드를 CON에서 한 번 더 내다가 그다음부터 다른 코드를 낸다
    const sequence = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
    let i = 0;
    const rows = generateCodes({ exp: 1, con: 1 }, () => sequence[i++]);

    expect(rows).toEqual([
      { code: "VL-AAAA", group: "EXP" },
      { code: "VL-BBBB", group: "CON" },
    ]);
  });

  it("손으로 입력할 때 헷갈리는 문자(0·1·I·L·O)를 쓰지 않는다", () => {
    expect(CODE_CHARS).not.toMatch(/[01ILO]/);
    for (const { code } of generateCodes({ exp: 50, con: 50 })) {
      expect(code.slice(3)).not.toMatch(/[01ILO]/);
    }
  });

  it("난수가 겹쳐도 다시 뽑아 요청한 개수를 채운다", () => {
    // 첫 코드와 같은 코드를 한 번 더 내다가 그다음부터 다른 코드를 낸다
    const sequence = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
    let i = 0;
    const rows = generateCodes({ exp: 2, con: 0 }, () => sequence[i++]);

    expect(rows.map((r) => r.code)).toEqual(["VL-AAAA", "VL-BBBB"]);
  });

  it.each([
    ["참여자 그룹", { exp: 1, con: CODE_SPACE }],
    ["TEST 그룹 포함", { exp: CODE_SPACE, con: 0, testExp: 1 }],
  ])("%s 합계가 코드 공간을 넘으면 생성 전에 오류를 낸다", (_label, counts) => {
    // 검사가 빠지면 같은 코드만 나와 무한 루프가 되므로, 난수를 뽑는 순간 실패시킨다
    const neverCalled = () => {
      throw new Error("생성 전에 막혀야 합니다");
    };

    expect(() => generateCodes(counts, neverCalled)).toThrow(
      `모든 그룹 합쳐 최대 ${CODE_SPACE}개까지`,
    );
  });

  it("연구자 확인용 TEST 그룹 코드도 같은 형식으로 만들고 다른 그룹과 겹치지 않는다", () => {
    const parseParticipantCode = loadParseParticipantCode();
    const rows = generateCodes({ exp: 20, con: 20, testExp: 2, testCon: 1 });

    expect(rows.filter((r) => r.group === "TEST-EXP")).toHaveLength(2);
    expect(rows.filter((r) => r.group === "TEST-CON")).toHaveLength(1);
    expect(new Set(rows.map((r) => r.code)).size).toBe(43);
    // 글자 그대로의 TEST-EXP와 달리 코드만으로는 연구자용인지 알 수 없다
    for (const { code } of rows.filter((r) => r.group.startsWith("TEST"))) {
      expect(parseParticipantCode(code)).toEqual({ group: null, code });
    }
  });

  it("TEST 그룹 개수를 주지 않으면 TEST 코드를 만들지 않는다", () => {
    const rows = generateCodes({ exp: 3, con: 3 });
    expect(rows.every((r) => r.group === "EXP" || r.group === "CON")).toBe(
      true,
    );
  });

  it("코드 공간과 같은 개수는 모든 조합을 한 번씩 만들어 채운다", () => {
    // 코드 번호를 CODE_CHARS 진법으로 한 자리씩 내어, 중복 없이 모든 조합을 차례로 만든다
    let n = 0;
    const sequentialRandom = (max) => {
      const digit = n % 4;
      const index = Math.floor(n / 4);
      n += 1;
      return Math.floor(index / max ** (3 - digit)) % max;
    };

    const rows = generateCodes({ exp: CODE_SPACE, con: 0 }, sequentialRandom);

    expect(rows).toHaveLength(CODE_SPACE);
  });
});

describe("CSV 출력", () => {
  let dir;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("seed-codes.js가 읽는 code,group 형식이다", () => {
    const csv = toCsv([
      { code: "QWE-AB23", group: "EXP" },
      { code: "ASD-CD45", group: "CON" },
    ]);

    expect(csv.split("\n")).toEqual([
      "code,group",
      "QWE-AB23,EXP",
      "ASD-CD45,CON",
    ]);
  });

  it("이미 파일이 있으면 덮어쓰지 않는다(나눠준 명단 보호)", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "codes-"));
    const file = path.join(dir, "codes.csv");
    fs.writeFileSync(file, "code,group\nQWE-KEEP,EXP\n");

    expect(() =>
      writeCodesFile(file, [{ code: "QWE-NEW2", group: "EXP" }]),
    ).toThrow(expect.objectContaining({ code: "EEXIST" }));
    expect(fs.readFileSync(file, "utf8")).toContain("QWE-KEEP");
  });
});

describe("parseArgs", () => {
  it("개수를 정수로 읽고, TEST 그룹을 생략하면 0개다", () => {
    expect(parseArgs(["--exp", "20", "--con", "20"])).toMatchObject({
      exp: 20,
      con: 20,
      testExp: 0,
      testCon: 0,
    });
  });

  it("--test-exp·--test-con을 읽는다", () => {
    expect(
      parseArgs([
        "--exp",
        "0",
        "--con",
        "0",
        "--test-exp",
        "1",
        "--test-con",
        "2",
      ]),
    ).toMatchObject({ exp: 0, con: 0, testExp: 1, testCon: 2 });
  });

  it.each([
    [["--exp", "20"]],
    [["--exp", "-1", "--con", "20"]],
    [["--exp", "2.5", "--con", "20"]],
    [["--exp", "20", "--con", "20", "--grp", "x"]],
    [["--exp", "1", "--con", "1", "--test-exp", "-1"]],
    [["--exp", "1", "--con", "1", "--test-con", "x"]],
  ])("잘못된 인자 %j는 거부한다", (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });

  it("--out을 주면 그 경로를 절대 경로로 쓰고, 없으면 기본 경로 없이 비워 둔다", () => {
    expect(
      parseArgs(["--exp", "1", "--con", "1", "--out", "custom/list.csv"]).out,
    ).toBe(path.resolve("custom/list.csv"));
    expect(parseArgs(["--exp", "1", "--con", "1"]).out).toBeNull();
  });

  it("마지막 옵션의 값이 없으면 어떤 옵션인지 알려준다", () => {
    expect(() => parseArgs(["--exp", "20", "--con", "20", "--out"])).toThrow(
      "--out 뒤에 값이 필요합니다.",
    );
  });

  it("값 자리에 다음 옵션이 오면 인자를 밀려 읽지 않고 알려준다", () => {
    expect(() => parseArgs(["--exp", "--con", "20"])).toThrow(
      "--exp 뒤에 값이 필요합니다.",
    );
  });

  it("알 수 없는 옵션은 값 검사보다 먼저 알려준다", () => {
    expect(() => parseArgs(["--grp"])).toThrow("알 수 없는 인자: --grp");
  });
});

describe("checkOutPath", () => {
  let root;
  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  // 임시 폴더에 가짜 저장소와 그 밖 폴더를 만든다
  function makeDirs() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "codes-out-"));
    const repo = path.join(root, "repo");
    const outside = path.join(root, "outside");
    fs.mkdirSync(path.join(repo, "server"), { recursive: true });
    fs.mkdirSync(path.join(repo, "..data"));
    fs.mkdirSync(outside);
    return { repo, outside };
  }

  it("--out이 없으면 기본 경로에 쓰지 않고 멈춘다", () => {
    expect(() => checkOutPath(null)).toThrow(
      "--out으로 저장소 밖 출력 경로를 지정하세요",
    );
  });

  it.each([
    ["저장소 맨 위", []],
    ["저장소 안 폴더", ["server"]],
    ["이름이 ..로 시작하는 저장소 안 폴더", ["..data"]],
  ])("%s에는 쓰지 않는다", (_label, parts) => {
    const { repo } = makeDirs();

    expect(() =>
      checkOutPath(path.join(repo, ...parts, "codes.csv"), repo),
    ).toThrow("저장소 안에는 쓰지 않습니다");
  });

  it("저장소 안을 가리키는 연결 폴더를 거쳐도 쓰지 않는다", () => {
    const { repo, outside } = makeDirs();
    const link = path.join(outside, "link");
    fs.symlinkSync(path.join(repo, "server"), link, "junction");

    expect(() => checkOutPath(path.join(link, "codes.csv"), repo)).toThrow(
      "저장소 안에는 쓰지 않습니다",
    );
  });

  it("저장소 밖 폴더는 받는다", () => {
    const { repo, outside } = makeDirs();

    expect(() =>
      checkOutPath(path.join(outside, "codes.csv"), repo),
    ).not.toThrow();
  });

  it("출력 폴더가 없으면 멈춘다", () => {
    const { repo, outside } = makeDirs();
    const missing = path.join(outside, "missing");

    expect(() => checkOutPath(path.join(missing, "codes.csv"), repo)).toThrow(
      `출력 폴더가 없습니다: ${missing}`,
    );
  });

  it("실제 저장소의 옛 기본 경로(server/codes.csv)도 거부한다", () => {
    expect(() => checkOutPath(path.join(__dirname, "../../codes.csv"))).toThrow(
      "저장소 안에는 쓰지 않습니다",
    );
  });
});
