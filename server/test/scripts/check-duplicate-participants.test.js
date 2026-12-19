import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import crypto from "crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  run,
  main,
  fingerprint,
} from "../../scripts/check-duplicate-participants.js";

const SCHEMA = `
  CREATE TABLE participants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    anonymousId TEXT NOT NULL UNIQUE,
    participantCode TEXT,
    group_code TEXT NOT NULL,
    installDate TEXT NOT NULL
  );
`;

function createTestDb() {
  const db = new Database(":memory:");
  db.exec(SCHEMA);
  return db;
}

function insertParticipant(
  db,
  { anonymousId, participantCode, groupCode, installDate },
) {
  db.prepare(
    "INSERT INTO participants (anonymousId, participantCode, group_code, installDate) VALUES (?, ?, ?, ?)",
  ).run(anonymousId, participantCode, groupCode, installDate);
}

function sha10(value) {
  return crypto
    .createHash("sha256")
    .update(String(value))
    .digest("hex")
    .slice(0, 10);
}

describe("fingerprint", () => {
  it("같은 입력에 대해 항상 같은 지문을 반환한다", () => {
    expect(fingerprint("QWE-K7M2")).toBe(fingerprint("QWE-K7M2"));
  });

  it("다른 입력에 대해 다른 지문을 반환한다", () => {
    expect(fingerprint("QWE-K7M2")).not.toBe(fingerprint("ASD-9X3P"));
  });

  it("SHA-256 해시의 앞 10자와 일치한다", () => {
    expect(fingerprint("QWE-K7M2")).toBe(sha10("QWE-K7M2"));
  });

  it.each([null, undefined, ""])("빈 값(%s)은 (none)을 반환한다", (value) => {
    expect(fingerprint(value)).toBe("(none)");
  });
});

describe("run", () => {
  let db;
  let logSpy;

  beforeEach(() => {
    db = createTestDb();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    db.close();
    logSpy.mockRestore();
  });

  function loggedOutput() {
    return logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
  }

  it("중복이 없으면 통과 메시지만 출력한다", () => {
    insertParticipant(db, {
      anonymousId: "user-1",
      participantCode: "QWE-K7M2",
      groupCode: "EXP",
      installDate: "2026-06-01T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "user-2",
      participantCode: "ASD-9X3P",
      groupCode: "CON",
      installDate: "2026-06-01T00:00:00+09:00",
    });

    run(db);

    expect(loggedOutput()).toContain("중복 등록 없음");
  });

  it("participantCode가 NULL인 행은 서로 다른 참여자여도 중복으로 잡히지 않는다", () => {
    insertParticipant(db, {
      anonymousId: "user-1",
      participantCode: null,
      groupCode: "EXP",
      installDate: "2026-06-01T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "user-2",
      participantCode: null,
      groupCode: "CON",
      installDate: "2026-06-02T00:00:00+09:00",
    });

    run(db);

    expect(loggedOutput()).toContain("중복 등록 없음");
  });

  it("같은 participantCode로 여러 번 등록된 경우 건수와 지문을 출력한다", () => {
    insertParticipant(db, {
      anonymousId: "user-earliest",
      participantCode: "QWE-K7M2",
      groupCode: "EXP",
      installDate: "2026-06-01T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "user-later",
      participantCode: "QWE-K7M2",
      groupCode: "EXP",
      installDate: "2026-06-10T00:00:00+09:00",
    });

    run(db);

    const output = loggedOutput();
    expect(output).toContain("중복 참여코드 1건 발견");
    expect(output).toContain(`participantCode(지문)=${sha10("QWE-K7M2")}`);
    expect(output).toContain("(2건)");
  });

  it("출력에 원본 participantCode/anonymousId가 그대로 노출되지 않는다", () => {
    insertParticipant(db, {
      anonymousId: "sensitive-anon-id-1",
      participantCode: "SECRET-CODE-1",
      groupCode: "EXP",
      installDate: "2026-06-01T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "sensitive-anon-id-2",
      participantCode: "SECRET-CODE-1",
      groupCode: "EXP",
      installDate: "2026-06-05T00:00:00+09:00",
    });

    run(db);

    const output = loggedOutput();
    // 탐지 자체가 안 됐거나 조용히 실패해 원본이 우연히 안 찍힌 경우를 걸러내기 위해,
    // 지문/건수가 실제로 출력됐는지부터 확인한 뒤에 원본 미노출을 검증한다.
    expect(output).toContain("중복 참여코드 1건 발견");
    expect(output).toContain(`participantCode(지문)=${sha10("SECRET-CODE-1")}`);
    expect(output).toContain(sha10("sensitive-anon-id-1"));
    expect(output).toContain(sha10("sensitive-anon-id-2"));

    expect(output).not.toContain("SECRET-CODE-1");
    expect(output).not.toContain("sensitive-anon-id-1");
    expect(output).not.toContain("sensitive-anon-id-2");
  });

  it("installDate는 마스킹하지 않고 그대로 출력한다", () => {
    insertParticipant(db, {
      anonymousId: "user-earliest",
      participantCode: "QWE-K7M2",
      groupCode: "EXP",
      installDate: "2026-06-01T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "user-later",
      participantCode: "QWE-K7M2",
      groupCode: "EXP",
      installDate: "2026-06-10T00:00:00+09:00",
    });

    run(db);

    const output = loggedOutput();
    expect(output).toContain("2026-06-01T00:00:00+09:00");
    expect(output).toContain("2026-06-10T00:00:00+09:00");
  });

  it("서로 다른 participantCode의 중복은 각각 별도로 집계된다", () => {
    insertParticipant(db, {
      anonymousId: "user-1",
      participantCode: "AAA-1111",
      groupCode: "EXP",
      installDate: "2026-06-01T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "user-2",
      participantCode: "AAA-1111",
      groupCode: "EXP",
      installDate: "2026-06-02T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "user-3",
      participantCode: "BBB-2222",
      groupCode: "CON",
      installDate: "2026-06-03T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "user-4",
      participantCode: "BBB-2222",
      groupCode: "CON",
      installDate: "2026-06-04T00:00:00+09:00",
    });

    run(db);

    const output = loggedOutput();
    expect(output).toContain("중복 참여코드 2건 발견");
    expect(output).toContain(`participantCode(지문)=${sha10("AAA-1111")}`);
    expect(output).toContain(`participantCode(지문)=${sha10("BBB-2222")}`);
  });
});

describe("main — 암호화 DB 파일로 실행", () => {
  const KEY = "test-key";
  let dir;
  let dbPath;

  const openEncrypted = (p, options) => {
    const db = new Database(p, options);
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(KEY));
    return db;
  };
  // 저널 모드와 테이블 목록. 옛 방식(서버와 같은 쓰기 연결)이면 저널 모드가 바뀐다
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
  const loggedOutput = () =>
    console.log.mock.calls.map((args) => args.join(" ")).join("\n");

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-duplicates-"));
    dbPath = path.join(dir, "test.db");
    const db = openEncrypted(dbPath);
    db.exec(SCHEMA);
    insertParticipant(db, {
      anonymousId: "user-1",
      participantCode: "QWE-K7M2",
      groupCode: "EXP",
      installDate: "2026-06-01T00:00:00+09:00",
    });
    insertParticipant(db, {
      anonymousId: "user-2",
      participantCode: "QWE-K7M2",
      groupCode: "EXP",
      installDate: "2026-06-10T00:00:00+09:00",
    });
    db.close();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("읽기 전용으로 열어 점검하고, DB의 저널 모드와 테이블은 그대로 둔다", () => {
    const before = dbState();
    expect(before.journalMode).toBe("delete");

    main({ env: { DB_PATH: dbPath, DB_ENCRYPTION_KEY: KEY } });

    expect(process.exitCode).toBeUndefined();
    expect(loggedOutput()).toContain("중복 참여코드 1건 발견");
    expect(dbState()).toEqual(before);
  });

  it("DB 파일이 없으면 새로 만들지 않고 실패로 끝난다", () => {
    const missing = path.join(dir, "none.db");

    main({ env: { DB_PATH: missing, DB_ENCRYPTION_KEY: KEY } });

    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(missing)).toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("DB 파일이 없습니다"),
    );
    expect(console.log).not.toHaveBeenCalled();
  });

  it("키가 없으면 열지 않고 실패로 끝난다", () => {
    main({ env: { DB_PATH: dbPath } });

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("DB_ENCRYPTION_KEY"),
    );
    expect(console.log).not.toHaveBeenCalled();
  });
});
