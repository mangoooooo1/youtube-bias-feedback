import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import {
  parseTopN,
  run,
  main,
} from "../../scripts/select-interview-candidates.js";
import { fingerprint } from "../../scripts/fingerprint.js";

const SCHEMA = `
  CREATE TABLE participants (anonymousId TEXT, group_code TEXT);
  CREATE TABLE period_reviews (
    anonymousId TEXT, periodIndex INTEGER, isBaseline INTEGER, entropy REAL, weightedEntropy REAL,
    validVideoCount INTEGER
  );
`;
const INSERT_PERIOD = `INSERT INTO period_reviews
  (anonymousId, periodIndex, isBaseline, entropy, weightedEntropy) VALUES (?, ?, ?, ?, ?)`;

// 기준선 1구간(엔트로피 1.0)과 개입 1구간(lastEntropy)이 끝난 참여자. 시간 기준 값도 같게 둔다
function addParticipant(db, anonymousId, groupCode, lastEntropy) {
  db.prepare("INSERT INTO participants VALUES (?, ?)").run(
    anonymousId,
    groupCode,
  );
  const addPeriod = db.prepare(INSERT_PERIOD);
  addPeriod.run(anonymousId, 1, 1, 1.0, 1.0);
  addPeriod.run(anonymousId, 2, 0, lastEntropy, lastEntropy);
}

describe("parseTopN", () => {
  it("생략하면 3, 1 이상의 정수는 그대로", () => {
    expect(parseTopN(undefined)).toBe(3);
    expect(parseTopN("2")).toBe(2);
  });

  it.each(["0", "-1", "2.5", "Infinity", "abc", ""])(
    "%j는 조용히 바꾸지 않고 오류로 알린다",
    (raw) => {
      expect(() => parseTopN(raw)).toThrow("topN은 1 이상의 정수여야 합니다");
    },
  );
});

describe("run — 대상 집단·지문·순위", () => {
  let db;
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(SCHEMA);
    addParticipant(db, "anon-exp-up", "EXP", 2.0);
    addParticipant(db, "anon-exp-flat", "EXP", 1.2);
    addParticipant(db, "anon-exp-down", "EXP", 0.5);
    addParticipant(db, "anon-con", "CON", 1.1);
    // 넣으면 실험군 1위가 되는 내부 테스트 계정
    addParticipant(db, "anon-test-exp", "TEST-EXP", 3.0);
    addParticipant(db, "anon-test-con", "TEST-CON", 3.0);
  });
  afterEach(() => db.close());

  it("TEST 집단은 후보와 순위에 넣지 않는다", () => {
    const report = run(db, { topN: 1 });
    expect(report.EXP.eligibleCount).toBe(3);
    expect(report.CON.eligibleCount).toBe(1);
    expect(report.EXP.topChange[0].participant).toBe(
      fingerprint("anon-exp-up"),
    );
  });

  it("참여자는 지문으로만 나오고, 변화량이 큰 순서로 상위·하위를 고른다", () => {
    const report = run(db, { topN: 1 });
    expect(report.EXP.all.map((r) => r.participant)).toEqual([
      fingerprint("anon-exp-up"),
      fingerprint("anon-exp-flat"),
      fingerprint("anon-exp-down"),
    ]);
    expect(report.EXP.topChange).toEqual([
      {
        participant: fingerprint("anon-exp-up"),
        entropyChange: 1,
        weightedEntropyChange: 1,
        lastInterventionPeriodIndex: 2,
      },
    ]);
    expect(report.EXP.bottomChange[0].participant).toBe(
      fingerprint("anon-exp-down"),
    );
    expect(JSON.stringify(report)).not.toContain("anon-");
  });
});

// periods: [periodIndex, isBaseline, entropy, weightedEntropy]
function addPeriods(db, anonymousId, groupCode, periods) {
  db.prepare("INSERT INTO participants VALUES (?, ?)").run(
    anonymousId,
    groupCode,
  );
  const addPeriod = db.prepare(INSERT_PERIOD);
  for (const p of periods) addPeriod.run(anonymousId, ...p);
}

describe("run — 변화량 정의와 정렬 기준", () => {
  let db;
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(SCHEMA);
  });
  afterEach(() => db.close());

  it("시간 기준(weightedEntropy) 변화량으로 정렬하고 영상 개수 기준 변화량도 함께 낸다", () => {
    // 영상 개수 기준으로는 a가, 시간 기준으로는 b가 크다
    addPeriods(db, "anon-a", "EXP", [
      [1, 1, 1.0, 1.0],
      [2, 0, 3.0, 1.2],
    ]);
    addPeriods(db, "anon-b", "EXP", [
      [1, 1, 1.0, 1.0],
      [2, 0, 1.1, 2.0],
    ]);
    expect(run(db, { topN: 1 }).EXP.all).toEqual([
      {
        participant: fingerprint("anon-b"),
        entropyChange: 0.1,
        weightedEntropyChange: 1,
        lastInterventionPeriodIndex: 2,
      },
      {
        participant: fingerprint("anon-a"),
        entropyChange: 2,
        weightedEntropyChange: 0.2,
        lastInterventionPeriodIndex: 2,
      },
    ]);
  });

  it("시간 기준 변화량이 없으면 빼고, 영상 개수 기준만 없으면 null로 두고 넣는다", () => {
    addPeriods(db, "anon-no-weighted", "EXP", [
      [1, 1, 1.0, null],
      [2, 0, 2.0, null],
    ]);
    addPeriods(db, "anon-no-entropy", "EXP", [
      [1, 1, null, 1.0],
      [2, 0, null, 1.5],
    ]);
    const { EXP } = run(db, { topN: 1 });
    expect(EXP.eligibleCount).toBe(1);
    expect(EXP.all).toEqual([
      {
        participant: fingerprint("anon-no-entropy"),
        entropyChange: null,
        weightedEntropyChange: 0.5,
        lastInterventionPeriodIndex: 2,
      },
    ]);
  });

  it("기준선 여러 기간과 끝난 개입 기간들의 평균으로 변화량을 낸다", () => {
    addPeriods(db, "anon-multi", "CON", [
      [1, 1, 1.0, 1.0],
      [2, 1, 2.0, 2.0],
      [3, 0, 2.0, 3.0],
      [4, 0, 3.0, 4.0],
    ]);
    expect(run(db, { topN: 1 }).CON.all).toEqual([
      {
        participant: fingerprint("anon-multi"),
        entropyChange: 1,
        weightedEntropyChange: 2,
        lastInterventionPeriodIndex: 4,
      },
    ]);
  });

  it("유효 시청 영상이 없는 기간은 DB에 entropy 0으로 있어도 평균에서 뺀다", () => {
    db.prepare("INSERT INTO participants VALUES (?, ?)").run(
      "anon-empty",
      "EXP",
    );
    const addPeriod = db.prepare(
      `INSERT INTO period_reviews
        (anonymousId, periodIndex, isBaseline, entropy, weightedEntropy, validVideoCount)
        VALUES (?, ?, ?, ?, ?, ?)`,
    );
    addPeriod.run("anon-empty", 1, 1, 1.0, 1.0, 5);
    addPeriod.run("anon-empty", 2, 0, 0, null, 0);
    addPeriod.run("anon-empty", 3, 0, 2.0, 2.0, 4);
    expect(run(db, { topN: 1 }).EXP.all).toEqual([
      {
        participant: fingerprint("anon-empty"),
        entropyChange: 1,
        weightedEntropyChange: 1,
        lastInterventionPeriodIndex: 3,
      },
    ]);
  });
});

describe("main — 암호화 DB 파일로 실행", () => {
  const KEY = "test-key";
  let dir;
  let dbPath;
  let outDir;

  const openEncrypted = (p, options) => {
    const db = new Database(p, options);
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(KEY));
    return db;
  };
  // 저널 모드와 테이블 목록. 옛 방식(쓰기 연결 + 스키마 생성)이면 둘 다 바뀐다
  const dbState = () => {
    const db = openEncrypted(dbPath, { readonly: true, fileMustExist: true });
    try {
      return {
        journalMode: db.pragma("journal_mode", { simple: true }),
        tables: db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
          )
          .all()
          .map((r) => r.name),
      };
    } finally {
      db.close();
    }
  };
  const readReport = (outPath) => JSON.parse(fs.readFileSync(outPath, "utf8"));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "interview-candidates-"));
    dbPath = path.join(dir, "test.db");
    outDir = path.join(dir, "out");
    const db = openEncrypted(dbPath);
    db.exec(SCHEMA);
    addParticipant(db, "anon-1", "EXP", 1.5);
    db.close();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("읽기 전용으로 열어 결과만 저장하고, DB의 저널 모드와 테이블은 그대로 둔다", () => {
    const before = dbState();
    expect(before).toEqual({
      journalMode: "delete",
      tables: ["participants", "period_reviews"],
    });

    const report = readReport(
      main({ argv: [dbPath], env: { DB_ENCRYPTION_KEY: KEY }, outDir }),
    );

    expect(report.topN).toBe(3);
    expect(report.EXP.eligibleCount).toBe(1);
    expect(dbState()).toEqual(before);
  });

  it("topN은 DB 경로 다음 인자로, SOURCE_DB_PATH를 쓰면 첫 인자로 받는다", () => {
    const byArg = main({
      argv: [dbPath, "2"],
      env: { DB_ENCRYPTION_KEY: KEY },
      outDir,
    });
    expect(readReport(byArg).topN).toBe(2);

    const byEnv = main({
      argv: ["1"],
      env: { DB_ENCRYPTION_KEY: KEY, SOURCE_DB_PATH: dbPath },
      outDir,
    });
    expect(readReport(byEnv).topN).toBe(1);
  });

  it("DB 파일이 없으면 새로 만들지 않고 실패로 끝난다", () => {
    const missing = path.join(dir, "none.db");
    expect(
      main({ argv: [missing], env: { DB_ENCRYPTION_KEY: KEY }, outDir }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("키가 없거나 topN이 잘못되면 열지 않고 실패로 끝난다", () => {
    expect(
      main({ argv: [], env: { SOURCE_DB_PATH: dbPath }, outDir }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    expect(
      main({ argv: [dbPath, "0"], env: { DB_ENCRYPTION_KEY: KEY }, outDir }),
    ).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("topN은 1 이상의 정수여야 합니다"),
    );
    expect(fs.existsSync(outDir)).toBe(false);
  });
});
