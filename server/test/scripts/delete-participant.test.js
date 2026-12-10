import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 실제 스키마(initializeDB)로 검증한다. db.js 연결은 실행 중인 서버 역할이고, 도구는 따로 연결을 연다.
const require = createRequire(import.meta.url);
const KEY = "vitest-in-memory-only";
const TEST_DB_PATH = path.join(
  os.tmpdir(),
  `viewlens-delete-participant-${process.pid}.db`,
);
const removeDbFiles = (file) => {
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${file}${suffix}`, { force: true });
  }
};
removeDbFiles(TEST_DB_PATH);
process.env.DB_ENCRYPTION_KEY = KEY;
process.env.DB_PATH = TEST_DB_PATH;

const Database = require("better-sqlite3-multiple-ciphers");
const { db, initializeDB } = require("../../db.js");
initializeDB();

const { fingerprint } = require("../../scripts/fingerprint.js");
const { checkpointFully } = require("../../scripts/backup-db.js");
const {
  parseArgs,
  findParticipantTables,
  planDeletion,
  previewDeletion,
  deleteParticipant,
  main,
} = require("../../scripts/delete-participant.js");

const PARTICIPANT_TABLES = [
  "participants",
  "period_review_versions",
  "period_reviews",
  "popup_events",
  "sessions",
  "today_review_versions",
  "today_reviews",
  "video_events",
];
// 지우는 순서: video_metadata가 channel_metadata를 참조한다
const ALL_TABLES = [
  ...PARTICIPANT_TABLES,
  "issued_codes",
  "video_metadata",
  "channel_metadata",
];

const TARGET = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TARGET_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TARGET_CODE = "VL-AAA2";
const OTHER_CODE = "VL-BBB3";
const UNREGISTERED_CODE = "VL-CCC4";

// 참여자 한 명의 행: video_events 2행, 나머지 7개 테이블 1행씩
const ONE_EACH = {
  participants: 1,
  period_review_versions: 1,
  period_reviews: 1,
  popup_events: 1,
  sessions: 1,
  today_review_versions: 1,
  today_reviews: 1,
  video_events: 2,
};
const NONE = Object.fromEntries(PARTICIPANT_TABLES.map((t) => [t, 0]));

function addParticipant(id, code, group) {
  db.prepare(
    "INSERT INTO participants (anonymousId, participantCode, group_code, installDate) VALUES (?, ?, ?, ?)",
  ).run(id, code, group, "2026-12-21T09:00:00.000Z");
  db.prepare(
    "INSERT INTO sessions (anonymousId, sessionId, startTime, endTime) VALUES (?, ?, ?, ?)",
  ).run(
    id,
    `session-${id}`,
    "2026-12-21T10:00:00.000Z",
    "2026-12-21T10:30:00.000Z",
  );
  const video = db.prepare(
    "INSERT INTO video_events (eventId, anonymousId, videoId, watchedAt) VALUES (?, ?, ?, ?)",
  );
  video.run(`video-${id}-1`, id, "vid00000001", "2026-12-21T10:00:00.000Z");
  video.run(`video-${id}-2`, id, "vid00000001", "2026-12-21T10:10:00.000Z");
  db.prepare(
    "INSERT INTO popup_events (eventId, anonymousId, openedAt) VALUES (?, ?, ?)",
  ).run(`popup-${id}`, id, "2026-12-21T11:00:00.000Z");
  for (const table of ["period_reviews", "period_review_versions"]) {
    db.prepare(
      `INSERT INTO ${table} (anonymousId, periodIndex, periodStart, periodEnd, isBaseline, generatedAt)
       VALUES (?, 1, '2026-12-21', '2026-12-27', 1, '2026-12-28T00:05:00.000Z')`,
    ).run(id);
  }
  for (const table of ["today_reviews", "today_review_versions"]) {
    db.prepare(
      `INSERT INTO ${table} (anonymousId, reviewDate, generatedAt)
       VALUES (?, '2026-12-21', '2026-12-21T10:31:00.000Z')`,
    ).run(id);
  }
}

/** 테이블별 전체 행(rowid 순) */
function snapshot() {
  return Object.fromEntries(
    ALL_TABLES.map((t) => [
      t,
      db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all(),
    ]),
  );
}

/** 스냅샷에서 그 ID의 행만 뺀 것 — 지운 뒤 남아야 할 모습 */
function withoutIds(snap, ids) {
  return Object.fromEntries(
    Object.entries(snap).map(([t, rows]) => [
      t,
      rows.filter((r) => !ids.includes(r.anonymousId)),
    ]),
  );
}

function rowsOf(id) {
  return Object.fromEntries(
    PARTICIPANT_TABLES.map((t) => [
      t,
      db
        .prepare(`SELECT COUNT(*) FROM ${t} WHERE anonymousId = ?`)
        .pluck()
        .get(id),
    ]),
  );
}

/** 도구처럼 서버와 별도로 여는 연결 */
function openConnection() {
  const conn = new Database(TEST_DB_PATH, { fileMustExist: true });
  conn.pragma("cipher = 'sqlcipher'");
  conn.key(Buffer.from(KEY));
  return conn;
}

beforeEach(() => {
  for (const table of ALL_TABLES) db.exec(`DELETE FROM ${table}`);
  const issue = db.prepare(
    "INSERT INTO issued_codes (code, group_code) VALUES (?, ?)",
  );
  issue.run(TARGET_CODE, "EXP");
  issue.run(OTHER_CODE, "CON");
  issue.run(UNREGISTERED_CODE, "EXP");
  db.exec(`
    INSERT INTO channel_metadata (channelId, channelTitle) VALUES ('ch1', '채널');
    INSERT INTO video_metadata (videoId, categoryId, title, channelId) VALUES ('vid00000001', '27', '영상', 'ch1');
  `);
  addParticipant(TARGET, TARGET_CODE, "EXP");
  addParticipant(OTHER, OTHER_CODE, "CON");
});

afterAll(() => {
  db.close();
  removeDbFiles(TEST_DB_PATH);
});

describe("운영 연결 전제", () => {
  it("서버 연결(db.js)은 secure_delete가 켜져 있다(꺼지면 행을 넣을 때 생긴 사본이 지운 뒤에도 파일에 남는다)", () => {
    expect(db.pragma("secure_delete", { simple: true })).toBe(1);
  });
});

describe("parseArgs", () => {
  it("코드 하나를 등록 때처럼 정리하고, --confirm이 있을 때만 지운다", () => {
    expect(parseArgs([" vl-aaa2 "])).toEqual({
      code: "VL-AAA2",
      confirm: false,
    });
    expect(parseArgs(["VL-AAA2", "--confirm"])).toEqual({
      code: "VL-AAA2",
      confirm: true,
    });
    expect(parseArgs(["--confirm", "vl-aaa2"])).toEqual({
      code: "VL-AAA2",
      confirm: true,
    });
  });

  it.each([
    [[], "참여 코드 없음"],
    [["VL-AAA2", "VL-BBB3"], "참여 코드 2개(한 번에 하나만)"],
    [["   "], "참여 코드가 비어 있음"],
    [["VL-AAA2", "--confirm", "--confirm"], "--confirm 2번 씀"],
    [["VL-AAA2", "--force"], "인자를 읽지 못했습니다"],
    [["VL-AAA2", "--confirm=yes"], "인자를 읽지 못했습니다"],
  ])("%j는 거부한다", (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it("--checkpoint만 쓰면 반영만 하고, 참여 코드·--confirm과 함께 쓰거나 두 번 쓰면 거부한다", () => {
    expect(parseArgs(["--checkpoint"])).toEqual({ checkpointOnly: true });
    for (const [argv, message] of [
      [["--checkpoint", "VL-AAA2"], "--checkpoint에는 참여 코드를 붙이지 않음"],
      [["--checkpoint", "--confirm"], "--checkpoint와 --confirm을 함께 씀"],
      [["--checkpoint", "--checkpoint"], "--checkpoint 2번 씀"],
    ]) {
      expect(() => parseArgs(argv)).toThrow(message);
    }
  });
});

describe("findParticipantTables", () => {
  it("anonymousId 칸이 있는 테이블은 지금 8개다(늘면 철회 때 지우는 범위의 설명도 고친다)", () => {
    expect(findParticipantTables(db)).toEqual(PARTICIPANT_TABLES);
  });

  it("이름을 적어 두지 않아도 새 테이블을 찾아 지운다(따옴표가 든 이름, 대소문자가 다른 칸 이름 포함)", () => {
    const mem = new Database(":memory:");
    mem.exec(`
      CREATE TABLE participants (id INTEGER PRIMARY KEY, anonymousId TEXT, participantCode TEXT, group_code TEXT);
      CREATE TABLE issued_codes (code TEXT PRIMARY KEY, group_code TEXT);
      CREATE TABLE "new ""odd"" table" (ANONYMOUSID TEXT);
      CREATE TABLE plain (x TEXT);
    `);
    mem
      .prepare(
        "INSERT INTO participants (anonymousId, participantCode, group_code) VALUES (?, ?, 'EXP')",
      )
      .run(TARGET, TARGET_CODE);
    mem.prepare('INSERT INTO "new ""odd"" table" VALUES (?)').run(TARGET);
    mem.prepare('INSERT INTO "new ""odd"" table" VALUES (?)').run(OTHER);

    expect(findParticipantTables(mem)).toEqual([
      'new "odd" table',
      "participants",
    ]);
    expect(deleteParticipant(mem, TARGET_CODE).counts).toEqual({
      'new "odd" table': 1,
      participants: 1,
    });
    expect(
      mem.prepare('SELECT ANONYMOUSID FROM "new ""odd"" table"').pluck().all(),
    ).toEqual([OTHER]);
    mem.close();
  });

  it("sqlite로 시작하지만 내부 테이블이 아닌 이름(sqliteNotes)도 찾아 지우고, 내부 테이블은 목록에 넣지 않는다", () => {
    const mem = new Database(":memory:");
    mem.exec(`
      CREATE TABLE participants (id INTEGER PRIMARY KEY AUTOINCREMENT, anonymousId TEXT, participantCode TEXT, group_code TEXT);
      CREATE TABLE issued_codes (code TEXT PRIMARY KEY, group_code TEXT);
      CREATE TABLE sqliteNotes (anonymousId TEXT);
    `);
    mem
      .prepare(
        "INSERT INTO participants (anonymousId, participantCode, group_code) VALUES (?, ?, 'EXP')",
      )
      .run(TARGET, TARGET_CODE);
    mem.prepare("INSERT INTO sqliteNotes VALUES (?)").run(TARGET);
    mem.prepare("INSERT INTO sqliteNotes VALUES (?)").run(OTHER);
    mem.exec("ANALYZE"); // 내부 테이블 sqlite_stat1을 만든다(sqlite_sequence는 AUTOINCREMENT가 만든다)
    expect(
      mem
        .prepare("SELECT name FROM sqlite_master WHERE name GLOB 'sqlite_*'")
        .pluck()
        .all(),
    ).toEqual(expect.arrayContaining(["sqlite_sequence", "sqlite_stat1"]));

    expect(findParticipantTables(mem)).toEqual(["participants", "sqliteNotes"]);
    expect(deleteParticipant(mem, TARGET_CODE).counts).toEqual({
      participants: 1,
      sqliteNotes: 1,
    });
    expect(
      mem.prepare("SELECT anonymousId FROM sqliteNotes").pluck().all(),
    ).toEqual([OTHER]);
    mem.close();
  });
});

describe("planDeletion", () => {
  it("그 코드로 등록된 참여자, 발급 명단 집단, 테이블별 행 수를 센다", () => {
    expect(planDeletion(db, TARGET_CODE)).toEqual({
      code: TARGET_CODE,
      issuedGroup: "EXP",
      participants: [{ anonymousId: TARGET, groupCode: "EXP" }],
      tables: PARTICIPANT_TABLES,
      counts: ONE_EACH,
    });
  });

  it("등록이 없으면 모든 테이블이 0이고, 발급 명단에도 없으면 집단이 없다", () => {
    expect(planDeletion(db, UNREGISTERED_CODE)).toMatchObject({
      issuedGroup: "EXP",
      participants: [],
      counts: NONE,
    });
    expect(planDeletion(db, "VL-ZZZ9")).toMatchObject({
      issuedGroup: null,
      participants: [],
      counts: NONE,
    });
  });

  it("participants 테이블이 없는 DB는 연구 DB가 아니라고 멈춘다", () => {
    const mem = new Database(":memory:");
    mem.exec("CREATE TABLE sessions (anonymousId TEXT)");
    expect(() => planDeletion(mem, TARGET_CODE)).toThrow(
      "participants 테이블이 없습니다",
    );
    mem.close();
  });
});

describe("previewDeletion — 미리보기는 한 시점에서 읽는다", () => {
  /** 도구처럼 연 읽기 전용 연결. 그 코드의 등록을 읽은 직후 서버 연결이 영상 기록 하나를 지워 커밋한다 */
  function openWithCommitAfterLookup(eventId) {
    const conn = new Database(TEST_DB_PATH, {
      readonly: true,
      fileMustExist: true,
    });
    conn.pragma("cipher = 'sqlcipher'");
    conn.key(Buffer.from(KEY));
    const prepare = conn.prepare.bind(conn);
    conn.prepare = (sql) => {
      const stmt = prepare(sql);
      if (!sql.includes("FROM participants WHERE participantCode")) return stmt;
      const all = stmt.all.bind(stmt);
      stmt.all = (...params) => {
        const rows = all(...params);
        db.prepare("DELETE FROM video_events WHERE eventId = ?").run(eventId);
        return rows;
      };
      return stmt;
    };
    return conn;
  }

  it("등록을 읽은 뒤 다른 연결이 행을 지워 커밋해도 등록과 행 수를 같은 시점의 값으로 보인다", () => {
    const conn = openWithCommitAfterLookup(`video-${TARGET}-1`);
    try {
      const plan = previewDeletion(conn, TARGET_CODE);
      expect(plan.participants).toHaveLength(1);
      expect(plan.counts).toEqual(ONE_EACH);
    } finally {
      conn.close();
    }
    expect(rowsOf(TARGET).video_events).toBe(1);

    // 이 검사가 끼어들기를 만든다는 확인: 한 시점에서 읽지 않으면 지운 뒤의 수가 섞인다
    const raw = openWithCommitAfterLookup(`video-${TARGET}-2`);
    try {
      const mixed = planDeletion(raw, TARGET_CODE);
      expect(mixed.participants).toHaveLength(1);
      expect(mixed.counts.video_events).toBe(0);
    } finally {
      raw.close();
    }
  });
});

describe("deleteParticipant — 서버와 따로 연 연결", () => {
  let conn;
  beforeEach(() => {
    conn = openConnection();
  });
  afterEach(() => conn.close());

  it("대상 행만 8개 테이블에서 지우고 다른 참여자·issued_codes·메타데이터는 그대로 둔다", () => {
    const expected = withoutIds(snapshot(), [TARGET]);
    expect(deleteParticipant(conn, TARGET_CODE).counts).toEqual(ONE_EACH);
    expect(rowsOf(TARGET)).toEqual(NONE);
    expect(rowsOf(OTHER)).toEqual(ONE_EACH);
    expect(snapshot()).toEqual(expected);
  });

  it("같은 코드로 등록된 ID가 둘이면 둘 다 지운다", () => {
    addParticipant(TARGET_2, TARGET_CODE, "EXP");
    const expected = withoutIds(snapshot(), [TARGET, TARGET_2]);
    const plan = deleteParticipant(conn, TARGET_CODE);
    expect(plan.participants.map((p) => p.anonymousId)).toEqual([
      TARGET,
      TARGET_2,
    ]);
    expect(plan.counts.video_events).toBe(4);
    expect(rowsOf(TARGET)).toEqual(NONE);
    expect(rowsOf(TARGET_2)).toEqual(NONE);
    expect(snapshot()).toEqual(expected);
  });

  it("마지막 테이블에서 실패하면 앞 테이블에서 지운 행까지 모두 되돌린다", () => {
    const before = snapshot();
    conn.exec(
      "CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON video_events BEGIN SELECT RAISE(ABORT, '삭제 실패 흉내'); END",
    );
    expect(() => deleteParticipant(conn, TARGET_CODE)).toThrow(
      "삭제 실패 흉내",
    );
    expect(snapshot()).toEqual(before);
  });

  it("센 수보다 적게 지워지면 모두 되돌린다", () => {
    const before = snapshot();
    conn.exec(
      `CREATE TEMP TRIGGER skip_one BEFORE DELETE ON video_events
       WHEN OLD.eventId = 'video-${TARGET}-1' BEGIN SELECT RAISE(IGNORE); END`,
    );
    expect(() => deleteParticipant(conn, TARGET_CODE)).toThrow(
      "video_events: 센 2행과 지운 1행이 달라 모두 되돌렸습니다.",
    );
    expect(snapshot()).toEqual(before);
  });

  it("지운 뒤에도 행이 남으면 모두 되돌린다", () => {
    const before = snapshot();
    conn.exec(
      `CREATE TEMP TRIGGER put_back AFTER DELETE ON popup_events
       BEGIN INSERT INTO popup_events (anonymousId) VALUES (OLD.anonymousId); END`,
    );
    expect(() => deleteParticipant(conn, TARGET_CODE)).toThrow(
      "지운 뒤에도 행이 남아 모두 되돌렸습니다: popup_events",
    );
    expect(snapshot()).toEqual(before);
  });
});

// 암호화 파일은 바이트로 확인할 수 없어 평문 파일로 본다. 서버 연결처럼 넣을 때부터 secure_delete를 켠다.
// 인덱스를 새로 만들지 않으면 두 경우 모두 대상 ID가 인덱스 페이지에 1건 남는다
describe("secure_delete와 인덱스 다시 만들기 — 지운 참여자의 글자와 ID가 파일에 남지 않는다", () => {
  const MARK = "DELETE-MARKER-7Q";
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "delete-participant-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const occurrences = (bytes, text) => {
    let n = 0;
    for (
      let i = bytes.indexOf(text);
      i !== -1;
      i = bytes.indexOf(text, i + 1)
    ) {
      n += 1;
    }
    return n;
  };

  it("두 참여자 행이 섞여 들어간 평문 파일에서 대상의 글자와 ID·코드만 사라진다", async () => {
    const file = path.join(dir, "plain.db");
    const writer = new Database(file);
    writer.pragma("journal_mode = WAL");
    writer.pragma("secure_delete = ON");
    writer.exec(`
      CREATE TABLE participants (id INTEGER PRIMARY KEY AUTOINCREMENT, anonymousId TEXT, participantCode TEXT, group_code TEXT);
      CREATE TABLE issued_codes (code TEXT PRIMARY KEY, group_code TEXT);
      CREATE TABLE video_events (id INTEGER PRIMARY KEY AUTOINCREMENT, anonymousId TEXT, title TEXT);
      CREATE INDEX idx_video_events_participant ON video_events(anonymousId);
    `);
    const register = writer.prepare(
      "INSERT INTO participants (anonymousId, participantCode, group_code) VALUES (?, ?, ?)",
    );
    register.run(TARGET, TARGET_CODE, "EXP");
    register.run(OTHER, OTHER_CODE, "CON");
    const add = writer.prepare(
      "INSERT INTO video_events (anonymousId, title) VALUES (?, ?)",
    );
    for (let i = 0; i < 400; i++) {
      add.run(i % 2 === 0 ? TARGET : OTHER, `${MARK}-${i}-${"x".repeat(60)}`);
    }
    writer.pragma("wal_checkpoint(TRUNCATE)");
    const markersIn = (bytes, parity) => {
      let n = 0;
      for (let i = parity; i < 400; i += 2) {
        if (bytes.includes(`${MARK}-${i}-`)) n += 1;
      }
      return n;
    };
    // 지우기 전에는 대상 글자가 파일에 있다(이 검사가 글자를 찾아낸다는 확인)
    const before = fs.readFileSync(file);
    expect(markersIn(before, 0)).toBe(200);
    expect(before.includes(TARGET)).toBe(true);

    const conn = new Database(file);
    deleteParticipant(conn, TARGET_CODE);
    await checkpointFully(conn, { attempts: 1, waitMs: 0 });
    conn.close();
    writer.close();

    const after = fs.readFileSync(file);
    expect(markersIn(after, 0)).toBe(0);
    expect(after.includes(TARGET)).toBe(false);
    expect(after.includes(TARGET_CODE)).toBe(false);
    expect(markersIn(after, 1)).toBe(200);
    expect(after.includes(OTHER)).toBe(true);
  });

  it("운영처럼 20명의 기록이 시간순으로 섞여 (anonymousId, watchedAt) 인덱스에 쌓여도 대상 ID가 남지 않는다", async () => {
    const file = path.join(dir, "plain-20.db");
    const ids = Array.from(
      { length: 20 },
      (_, i) =>
        `${String(i).padStart(8, "0")}-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`,
    );
    const target = ids[10];
    const neighbor = ids[11];
    const writer = new Database(file);
    writer.pragma("journal_mode = WAL");
    writer.pragma("secure_delete = ON");
    writer.exec(`
      CREATE TABLE participants (id INTEGER PRIMARY KEY AUTOINCREMENT, anonymousId TEXT NOT NULL UNIQUE, participantCode TEXT, group_code TEXT);
      CREATE TABLE issued_codes (code TEXT PRIMARY KEY, group_code TEXT);
      CREATE TABLE video_events (id INTEGER PRIMARY KEY AUTOINCREMENT, eventId TEXT, anonymousId TEXT NOT NULL, watchedAt TEXT, title TEXT);
      CREATE UNIQUE INDEX idx_video_events_eventId ON video_events(eventId);
      CREATE INDEX idx_video_events_participant_watched ON video_events(anonymousId, watchedAt);
    `);
    const register = writer.prepare(
      "INSERT INTO participants (anonymousId, participantCode, group_code) VALUES (?, ?, 'EXP')",
    );
    ids.forEach((id, i) => register.run(id, `VL-${i}`));
    const add = writer.prepare(
      "INSERT INTO video_events (eventId, anonymousId, watchedAt, title) VALUES (?, ?, ?, ?)",
    );
    writer.transaction(() => {
      for (let k = 0; k < 500; k++) {
        const watchedAt = new Date(1766000000000 + k * 60000).toISOString();
        for (const id of ids) {
          add.run(
            `${id}-${k}`,
            id,
            watchedAt,
            `${MARK}-${id}-${k}-${"x".repeat(80)}`,
          );
        }
      }
    })();
    writer.pragma("wal_checkpoint(TRUNCATE)");
    const before = fs.readFileSync(file);
    expect(occurrences(before, target)).toBeGreaterThan(0);
    const neighborBefore = occurrences(before, neighbor);

    const conn = new Database(file);
    expect(deleteParticipant(conn, "VL-10").counts).toEqual({
      participants: 1,
      video_events: 500,
    });
    await checkpointFully(conn, { attempts: 1, waitMs: 0 });
    conn.close();
    writer.close();

    const after = fs.readFileSync(file);
    expect(occurrences(after, target)).toBe(0);
    expect(occurrences(after, neighbor)).toBe(neighborBefore);
  });
});

describe("main — 암호화 DB 파일로 실행", () => {
  const env = { SOURCE_DB_PATH: TEST_DB_PATH, DB_ENCRYPTION_KEY: KEY };
  const now = new Date("2026-12-21T10:00:00.000Z");
  let logs;
  let errors;
  beforeEach(() => {
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...a) =>
      logs.push(a.join(" ")),
    );
    vi.spyOn(console, "error").mockImplementation((...a) =>
      errors.push(a.join(" ")),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("미리보기는 지울 행 수와 지문만 보여 주고 DB를 바꾸지 않는다", async () => {
    const before = snapshot();
    const report = await main({ argv: [" vl-aaa2 "], env, now });
    expect(report.plan.counts).toEqual(ONE_EACH);
    expect(snapshot()).toEqual(before);
    const out = logs.join("\n");
    expect(out).toContain("미리보기 — DB는 바뀌지 않았습니다");
    expect(out).toContain("처리 시각 : 2026-12-21T19:00:00+09:00");
    expect(out).toContain("발급 명단 집단 : EXP");
    expect(out).toContain(`anonymousId 지문 ${fingerprint(TARGET)}  집단 EXP`);
    expect(out).toContain("테이블별 지울 행:");
    expect(out).toMatch(/video_events\s+2/);
    expect(out).toContain("합계 9");
    expect(out).not.toContain(TARGET);
    expect(out).not.toContain(TARGET_CODE);
    // 코드는 경우의 수가 작아 지문으로도 되돌릴 수 있어 코드 지문은 내지 않는다
    expect(out).not.toContain(fingerprint(TARGET_CODE));
    expect(out).not.toContain("WAL 반영");
    expect(process.exitCode).toBeUndefined();
  });

  it("--confirm이면 서버 연결에서도 대상 행이 사라지고 WAL 반영까지 끝낸다", async () => {
    const expected = withoutIds(snapshot(), [TARGET]);
    const report = await main({ argv: [TARGET_CODE, "--confirm"], env, now });
    expect(report.plan.counts).toEqual(ONE_EACH);
    expect(rowsOf(TARGET)).toEqual(NONE);
    expect(snapshot()).toEqual(expected);
    const out = logs.join("\n");
    expect(out).toContain("[delete-participant] 삭제");
    expect(out).toContain("테이블별 지운 행:");
    expect(out).toContain("WAL 반영 : 끝남");
    expect(out).toContain(
      "지금과 분석용 사본을 만들기 직전에 같은 코드로 미리보기를 돌려 0건인지 확인하고",
    );
    expect(out).not.toContain(TARGET);
    expect(out).not.toContain(TARGET_CODE);
    expect(out).not.toContain(fingerprint(TARGET_CODE));
    expect(process.exitCode).toBeUndefined();
  });

  it("WAL 반영이 덜 끝나면 삭제는 둔 채 실패로 끝나고, 다시 실행하면 반영만 한다", async () => {
    await main({
      argv: [TARGET_CODE, "--confirm"],
      env,
      now,
      checkpoint: async () => {
        throw new Error("WAL 체크포인트가 끝나지 않았습니다(3회 시도)");
      },
    });
    expect(rowsOf(TARGET)).toEqual(NONE);
    expect(process.exitCode).toBe(1);
    expect(logs.join("\n")).toContain(
      `WAL 반영 : 덜 끝남(WAL 체크포인트가 끝나지 않았습니다(3회 시도)). 삭제는 반영됐습니다(대상 DB: ${path.resolve(TEST_DB_PATH)}). 잠시 뒤 같은 환경(SOURCE_DB_PATH 그대로)에서 반영만 다시 하세요: node server/scripts/delete-participant.js --checkpoint`,
    );

    process.exitCode = undefined;
    logs.length = 0;
    const checkpoint = vi.fn(async () => {});
    const again = await main({
      argv: [TARGET_CODE, "--confirm"],
      env,
      now,
      checkpoint,
    });
    expect(again.plan.counts).toEqual(NONE);
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(logs.join("\n")).toContain("등록      : 0건 — 지울 행이 없습니다");
    expect(logs.join("\n")).toContain("WAL 반영 : 끝남");
    expect(process.exitCode).toBeUndefined();
  });

  it("발급 명단에 없는 옛 등록(TEST 코드)을 지우다 반영이 덜 끝나면, 같은 코드로는 다시 못 찾으니 코드 없이 같은 DB를 반영하는 --checkpoint를 안내하고 그 명령으로 반영이 끝난다", async () => {
    const LEGACY_CODE = "TEST-EXP";
    addParticipant(TARGET_2, LEGACY_CODE, LEGACY_CODE);
    await main({
      argv: [LEGACY_CODE, "--confirm"],
      env,
      now,
      checkpoint: async () => {
        throw new Error("WAL 체크포인트가 끝나지 않았습니다(3회 시도)");
      },
    });
    expect(rowsOf(TARGET_2)).toEqual(NONE);
    expect(process.exitCode).toBe(1);
    const out = logs.join("\n");
    expect(out).toContain(`대상 DB: ${path.resolve(TEST_DB_PATH)}`);
    expect(out).toContain(
      "node server/scripts/delete-participant.js --checkpoint",
    );
    expect(out).not.toContain("같은 명령을 다시 실행");
    expect(out).not.toContain("backup-db.js");

    // 같은 코드로 다시 돌리면 발급 명단에도 등록에도 없어 반영 전에 멈춘다
    process.exitCode = undefined;
    const checkpoint = vi.fn(async () => {});
    expect(
      await main({ argv: [LEGACY_CODE, "--confirm"], env, now, checkpoint }),
    ).toBeNull();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    // 안내한 명령은 같은 SOURCE_DB_PATH(기본이 아닌 경로)의 WAL을 코드 없이 끝까지 반영한다
    process.exitCode = undefined;
    const wal = `${TEST_DB_PATH}-wal`;
    expect(fs.statSync(wal).size).toBeGreaterThan(0);
    const before = snapshot();
    const report = await main({ argv: ["--checkpoint"], env, now });
    expect(report.checkpoint).toBe("끝남");
    expect(fs.statSync(wal).size).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(process.exitCode).toBeUndefined();
  });

  it("--checkpoint는 아무것도 지우지 않고 대상 DB의 WAL만 반영하며, 반영이 덜 끝나면 실패로 끝난다", async () => {
    const before = snapshot();
    const report = await main({ argv: ["--checkpoint"], env, now });
    expect(snapshot()).toEqual(before);
    expect(fs.statSync(`${TEST_DB_PATH}-wal`).size).toBe(0);
    expect(report).toEqual({
      checkpointOnly: true,
      dbPath: path.resolve(TEST_DB_PATH),
      processedAt: now,
      checkpoint: "끝남",
    });
    const out = logs.join("\n");
    expect(out).toContain("WAL 반영만 — 지우지 않습니다");
    expect(out).toContain(`대상 DB  : ${path.resolve(TEST_DB_PATH)}`);
    expect(out).toContain("처리 시각 : 2026-12-21T19:00:00+09:00");
    expect(out).toContain("WAL 반영 : 끝남");
    expect(process.exitCode).toBeUndefined();

    logs.length = 0;
    await main({
      argv: ["--checkpoint"],
      env,
      now,
      checkpoint: async () => {
        throw new Error("WAL 체크포인트가 끝나지 않았습니다(3회 시도)");
      },
    });
    expect(process.exitCode).toBe(1);
    expect(logs.join("\n")).toContain(
      "WAL 반영 : 덜 끝남(WAL 체크포인트가 끝나지 않았습니다(3회 시도)). 잠시 뒤 다시 실행하세요.",
    );
    expect(snapshot()).toEqual(before);
  });

  it("발급만 되고 등록이 없는 코드는 0건으로 정상 종료하고, 어디에도 없는 코드는 실패로 끝낸다", async () => {
    const before = snapshot();
    const report = await main({
      argv: [UNREGISTERED_CODE, "--confirm"],
      env,
      now,
      checkpoint: async () => {},
    });
    expect(report.plan.participants).toEqual([]);
    expect(process.exitCode).toBeUndefined();

    expect(await main({ argv: ["VL-ZZZ9", "--confirm"], env, now })).toBeNull();
    expect(process.exitCode).toBe(1);
    const message = errors.join("\n");
    expect(message).toContain("이 코드는 발급 명단에도 등록에도 없습니다");
    expect(message).not.toContain("VL-ZZZ9");
    expect(message).not.toContain(fingerprint("VL-ZZZ9"));
    expect(snapshot()).toEqual(before);
  });

  it("인자·키·DB 파일에 문제가 있으면 DB를 열지 않고 실패로 끝난다", async () => {
    const missing = path.join(
      os.tmpdir(),
      `viewlens-delete-missing-${process.pid}.db`,
    );
    const cases = [
      [{ argv: [], env }, "참여 코드 없음"],
      [
        { argv: [TARGET_CODE], env: { SOURCE_DB_PATH: TEST_DB_PATH } },
        "DB_ENCRYPTION_KEY 환경변수가 필요합니다",
      ],
      [
        {
          argv: [TARGET_CODE, "--confirm"],
          env: { SOURCE_DB_PATH: missing, DB_ENCRYPTION_KEY: KEY },
        },
        "DB 파일이 없습니다",
      ],
    ];
    for (const [options, message] of cases) {
      process.exitCode = undefined;
      expect(await main({ ...options, now })).toBeNull();
      expect(process.exitCode).toBe(1);
      expect(errors.at(-1)).toContain(message);
    }
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("참여 코드를 옵션처럼 쳐도(--VL-AAA2) 오류 문구에 원문을 넣지 않고 고정 문구로 안내한다", async () => {
    for (const argv of [["--VL-AAA2"], ["--vl-aaa2=x"]]) {
      process.exitCode = undefined;
      expect(await main({ argv, env, now })).toBeNull();
      expect(process.exitCode).toBe(1);
      const message = errors.at(-1);
      expect(message.toUpperCase()).not.toContain(TARGET_CODE);
      expect(message).toContain("인자를 읽지 못했습니다: 알 수 없는 옵션");
    }
    expect(logs).toEqual([]);
  });

  it("키가 틀리면 아무것도 읽지 못하고 오류로 멈춘다", async () => {
    const before = snapshot();
    await expect(
      main({
        argv: [TARGET_CODE, "--confirm"],
        env: { ...env, DB_ENCRYPTION_KEY: "wrong-key" },
        now,
      }),
    ).rejects.toThrow(/not a database/);
    expect(snapshot()).toEqual(before);
    expect(logs).toEqual([]);
  });
});
