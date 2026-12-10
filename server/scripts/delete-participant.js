#!/usr/bin/env node
/**
 * 참여 코드로 한 참여자의 행을 연구 DB에서 지운다(철회·중도 탈락)
 *
 * 기본은 미리보기다. 그 코드로 등록된 참여자와 테이블별 지울 행 수를 한 시점에서 읽어 보여 주고 DB는 읽기 전용으로 연다.
 * --confirm을 붙이면 anonymousId 칸이 있는 모든 테이블에서 한 트랜잭션으로 지운다. 센 수와 지운 수가
 * 다르거나 지운 뒤 남은 행이 있으면 전부 되돌린다. 지운 행의 글자가 파일에 남지 않게 secure_delete를 켜고,
 * 같은 트랜잭션에서 그 테이블들의 인덱스를 새로 만든다(인덱스 페이지에 ID가 남는 경우가 있다).
 * 끝나면 WAL을 파일에 반영한다. 반영이 덜 끝나면 같은 DB 경로로 --checkpoint를 실행한다(참여 코드 없이
 * 반영만 한다. 발급 명단에 없는 코드는 지운 뒤 다시 돌리면 찾지 못한다).
 *
 * 지우지 않는 것: issued_codes(코드·집단만 있고, 같은 코드를 다른 집단으로 다시 넣는 실수를 seed-codes가
 * 막게 남긴다), video_metadata·channel_metadata(참여자 식별자 없음). 백업본·연결 명단은 운영 절차로 처리한다.
 * 확장이 남아 있으면 같은 코드로 다시 등록될 수 있으니 확장 삭제를 먼저 확인한다.
 *
 * 출력에는 원본 코드·anonymousId가 나오지 않는다. anonymousId는 지문으로 보이고, 코드는 경우의 수가 작아
 * 지문으로도 되돌릴 수 있어 지문도 내지 않는다.
 *
 * 사용:
 *   node server/scripts/delete-participant.js <참여 코드>            미리보기
 *   node server/scripts/delete-participant.js <참여 코드> --confirm  삭제
 *   node server/scripts/delete-participant.js --checkpoint           지우지 않고 WAL 반영만
 *   (DB 경로는 SOURCE_DB_PATH로 바꿀 수 있다. 기본 server/youtube_bias.db)
 */
const fs = require("fs");
const path = require("path");
const util = require("util");
const Database = require("better-sqlite3-multiple-ciphers");

require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const { fingerprint } = require("./fingerprint");
const { checkpointFully } = require("./backup-db");
const { normalizeParticipantCode } = require("../routes/participant-code");

const DEFAULT_DB_PATH = path.join(__dirname, "..", "youtube_bias.db");
// 실행 중인 서버와 쓰기 잠금이 겹쳐도 바로 실패하지 않게 서버와 같은 값을 둔다
const BUSY_TIMEOUT_MS = 5000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const USAGE = [
  "사용: node server/scripts/delete-participant.js <참여 코드> [--confirm]",
  "      node server/scripts/delete-participant.js --checkpoint  (지우지 않고 WAL 반영만)",
].join("\n");
const KEPT =
  "issued_codes(코드·집단), video_metadata·channel_metadata(참여자 식별자 없음)";

/**
 * 명령줄 인자를 읽는다. 참여 코드는 정확히 하나, --confirm은 많아야 한 번. --checkpoint는 혼자만 쓴다.
 * util.parseArgs는 같은 옵션이 두 번 와도 말없이 받으므로 횟수를 따로 센다.
 * @param {string[]} argv
 * @returns {{code: string, confirm: boolean} | {checkpointOnly: true}}
 */
function parseArgs(argv) {
  let parsed;
  try {
    parsed = util.parseArgs({
      args: argv,
      options: {
        confirm: { type: "boolean", multiple: true },
        checkpoint: { type: "boolean", multiple: true },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    // Node 메시지는 친 값을 그대로 담을 수 있어(--VL-AAA2) 옮기지 않는다. cause는 출력하지 않는다
    const reason =
      err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
        ? "알 수 없는 옵션(쓸 수 있는 것은 --confirm·--checkpoint뿐, 참여 코드 앞에는 -를 붙이지 않는다)"
        : "옵션 형식이 맞지 않음(--confirm·--checkpoint에는 값을 붙이지 않는다)";
    throw new Error(`인자를 읽지 못했습니다: ${reason}\n${USAGE}`, {
      cause: err,
    });
  }
  const { values, positionals } = parsed;
  const confirmCount = (values.confirm ?? []).length;
  const checkpointCount = (values.checkpoint ?? []).length;
  if (checkpointCount > 0) {
    const problems = [];
    if (positionals.length > 0) {
      problems.push("--checkpoint에는 참여 코드를 붙이지 않음");
    }
    if (confirmCount > 0) problems.push("--checkpoint와 --confirm을 함께 씀");
    if (checkpointCount > 1) {
      problems.push(`--checkpoint ${checkpointCount}번 씀`);
    }
    if (problems.length > 0) {
      throw new Error(
        `인자에 문제가 있습니다: ${problems.join(", ")}\n${USAGE}`,
      );
    }
    return { checkpointOnly: true };
  }
  const problems = [];
  if (positionals.length === 0) problems.push("참여 코드 없음");
  if (positionals.length > 1) {
    problems.push(`참여 코드 ${positionals.length}개(한 번에 하나만)`);
  }
  // 등록 때와 같은 정규화(앞뒤 공백 제거·대문자)
  const code = normalizeParticipantCode(positionals[0]);
  if (positionals.length === 1 && !code) problems.push("참여 코드가 비어 있음");
  if (confirmCount > 1) problems.push(`--confirm ${confirmCount}번 씀`);
  if (problems.length > 0) {
    throw new Error(`인자에 문제가 있습니다: ${problems.join(", ")}\n${USAGE}`);
  }
  return { code, confirm: confirmCount === 1 };
}

const quoteIdent = (name) => `"${name.replaceAll('"', '""')}"`;

/** anonymousId 칸이 있는 테이블(이름순). 테이블이 늘어도 삭제에서 빠지지 않게 DB에서 찾는다 */
function findParticipantTables(db) {
  // LIKE는 _를 아무 글자로 봐 sqliteNotes까지 뺀다. GLOB은 sqlite_ 그대로 비교한다
  return db
    .prepare(
      `SELECT m.name FROM sqlite_master m
        WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*'
          AND EXISTS (
            SELECT 1 FROM pragma_table_info(m.name) c
             WHERE c.name = 'anonymousId' COLLATE NOCASE
          )
        ORDER BY m.name`,
    )
    .pluck()
    .all();
}

function countRowsOf(db, table, ids) {
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT COUNT(*) FROM ${quoteIdent(table)} WHERE anonymousId IN (${placeholders})`,
    )
    .pluck()
    .get(...ids);
}

/**
 * 그 코드로 등록된 참여자와 테이블별 행 수를 센다. 한 코드로 여러 ID가 등록됐을 수 있다.
 * 결과에는 원본 식별자가 들어 있으니 출력은 formatReport를 거친다.
 * @param {import("better-sqlite3").Database} db
 * @param {string} code - 정규화한 참여 코드
 */
function planDeletion(db, code) {
  const tables = findParticipantTables(db);
  if (!tables.includes("participants")) {
    throw new Error(
      "participants 테이블이 없습니다. 연구 DB가 맞는지 확인하세요.",
    );
  }
  const participants = db
    .prepare(
      "SELECT anonymousId, group_code AS groupCode FROM participants WHERE participantCode = ? ORDER BY id",
    )
    .all(code);
  const issuedGroup =
    db
      .prepare("SELECT group_code FROM issued_codes WHERE code = ?")
      .pluck()
      .get(code) ?? null;
  const ids = participants.map((p) => p.anonymousId);
  const counts = Object.fromEntries(
    tables.map((table) => [table, countRowsOf(db, table, ids)]),
  );
  return { code, issuedGroup, participants, tables, counts };
}

/** 미리보기. 조회 사이에 다른 연결의 커밋이 섞이지 않게 한 읽기 트랜잭션에서 센다 */
function previewDeletion(db, code) {
  return db.transaction(() => planDeletion(db, code))();
}

/**
 * 한 트랜잭션 안에서 세고 지우고 인덱스를 새로 만든다. 서버가 그사이 행을 더하지 못하게 처음부터 쓰기 잠금(IMMEDIATE)을 잡는다.
 * 센 수와 지운 수가 다르거나 지운 뒤 남은 행이 있으면 throw해 전부 되돌린다.
 * @param {import("better-sqlite3").Database} db - 쓰기 연결
 * @param {string} code - 정규화한 참여 코드
 */
function deleteParticipant(db, code) {
  // 지운 자리를 0으로 덮는다. 행을 넣을 때부터 켜져 있어야 표 페이지의 흔적이 0이 된다(운영 연결은 기본값이 켜짐)
  db.pragma("secure_delete = ON");
  const run = db.transaction(() => {
    const plan = planDeletion(db, code);
    const ids = plan.participants.map((p) => p.anonymousId);
    if (ids.length === 0) return plan;
    const placeholders = ids.map(() => "?").join(", ");
    for (const table of plan.tables) {
      const { changes } = db
        .prepare(
          `DELETE FROM ${quoteIdent(table)} WHERE anonymousId IN (${placeholders})`,
        )
        .run(...ids);
      if (changes !== plan.counts[table]) {
        throw new Error(
          `${table}: 센 ${plan.counts[table]}행과 지운 ${changes}행이 달라 모두 되돌렸습니다.`,
        );
      }
    }
    const left = plan.tables.filter((table) => countRowsOf(db, table, ids) > 0);
    if (left.length > 0) {
      throw new Error(
        `지운 뒤에도 행이 남아 모두 되돌렸습니다: ${left.join(", ")}`,
      );
    }
    // 인덱스 페이지를 다시 짤 때 빈 틈은 0으로 덮이지 않아 ID가 남을 수 있다. 새로 만들면 옛 페이지는 통째로 0이 된다
    for (const table of plan.tables) db.exec(`REINDEX ${quoteIdent(table)}`);
    return plan;
  });
  return run.immediate();
}

function kstIso(date) {
  return new Date(date.getTime() + KST_OFFSET_MS)
    .toISOString()
    .replace(/\.\d{3}Z$/, "+09:00");
}

/** 처리 기록에 옮겨 적을 출력. 원본 코드·anonymousId는 넣지 않는다 */
function formatReport({ plan, confirm, processedAt, checkpoint }) {
  const total = Object.values(plan.counts).reduce((sum, n) => sum + n, 0);
  const width = Math.max(...plan.tables.map((table) => table.length));
  const lines = [
    confirm
      ? "[delete-participant] 삭제"
      : "[delete-participant] 미리보기 — DB는 바뀌지 않았습니다. 지우려면 같은 명령에 --confirm을 붙입니다.",
    `처리 시각 : ${kstIso(processedAt)}`,
    `발급 명단 집단 : ${plan.issuedGroup ?? "없음"}`,
    plan.participants.length > 0
      ? `등록      : ${plan.participants.length}건`
      : "등록      : 0건 — 지울 행이 없습니다",
    ...plan.participants.map(
      (p) =>
        `  anonymousId 지문 ${fingerprint(p.anonymousId)}  집단 ${p.groupCode}`,
    ),
    confirm ? "테이블별 지운 행:" : "테이블별 지울 행:",
    ...plan.tables.map(
      (table) => `  ${table.padEnd(width)}  ${plan.counts[table]}`,
    ),
    `  합계 ${total}`,
    `지우지 않음: ${KEPT}`,
  ];
  if (confirm) {
    lines.push(
      `WAL 반영 : ${checkpoint}`,
      "다음 할 일: 지금과 분석용 사본을 만들기 직전에 같은 코드로 미리보기를 돌려 0건인지 확인하고, 백업본·연결 명단을 운영 절차대로 처리한다.",
    );
  }
  return lines.join("\n");
}

/** WAL 반영 결과 문구. 덜 끝나면 실패로 끝나게 한다 */
async function runCheckpoint(db, checkpoint, retryHint) {
  try {
    await checkpoint(db);
    return "끝남";
  } catch (err) {
    process.exitCode = 1;
    return `덜 끝남(${err.message}). ${retryHint}`;
  }
}

/**
 * @param {object} [options] - 생략하면 명령줄 실행과 같다(테스트에서 바꿔 넣는다)
 * @returns {Promise<object|null>} 출력한 내용의 원본. 시작 전에 멈추면 null
 */
async function main({
  argv = process.argv.slice(2),
  env = process.env,
  now = new Date(),
  checkpoint = checkpointFully,
} = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`[delete-participant] ${err.message}`);
    process.exitCode = 1;
    return null;
  }
  const key = env.DB_ENCRYPTION_KEY;
  if (!key) {
    console.error(
      "[delete-participant] DB_ENCRYPTION_KEY 환경변수가 필요합니다.",
    );
    process.exitCode = 1;
    return null;
  }
  const dbPath = env.SOURCE_DB_PATH || DEFAULT_DB_PATH;
  if (!fs.existsSync(dbPath)) {
    console.error(`[delete-participant] DB 파일이 없습니다: ${dbPath}`);
    process.exitCode = 1;
    return null;
  }

  // server/db.js는 서버와 같은 연결이라 쓰지 않는다. 미리보기는 읽기 전용으로 연다
  const db = new Database(dbPath, {
    readonly: !(args.confirm || args.checkpointOnly),
    fileMustExist: true,
  });
  try {
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(key));
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (args.checkpointOnly) {
      const report = {
        checkpointOnly: true,
        dbPath: path.resolve(dbPath),
        processedAt: now,
        checkpoint: await runCheckpoint(
          db,
          checkpoint,
          "잠시 뒤 다시 실행하세요.",
        ),
      };
      console.log(
        [
          "[delete-participant] WAL 반영만 — 지우지 않습니다",
          `대상 DB  : ${report.dbPath}`,
          `처리 시각 : ${kstIso(now)}`,
          `WAL 반영 : ${report.checkpoint}`,
        ].join("\n"),
      );
      return report;
    }
    const plan = args.confirm
      ? deleteParticipant(db, args.code)
      : previewDeletion(db, args.code);
    if (plan.participants.length === 0 && plan.issuedGroup === null) {
      console.error(
        "[delete-participant] 이 코드는 발급 명단에도 등록에도 없습니다. 코드를 다시 확인하세요.",
      );
      process.exitCode = 1;
      return null;
    }
    // 발급 명단에 없는 코드는 다시 돌리면 찾지 못하니, 코드 없이 같은 DB를 반영하는 --checkpoint로 안내한다
    const checkpointResult = args.confirm
      ? await runCheckpoint(
          db,
          checkpoint,
          `삭제는 반영됐습니다(대상 DB: ${path.resolve(dbPath)}). 잠시 뒤 같은 환경(SOURCE_DB_PATH 그대로)에서 반영만 다시 하세요: node server/scripts/delete-participant.js --checkpoint`,
        )
      : null;
    const report = {
      plan,
      confirm: args.confirm,
      processedAt: now,
      checkpoint: checkpointResult,
    };
    console.log(formatReport(report));
    return report;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[delete-participant] 스크립트 오류:", err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  findParticipantTables,
  planDeletion,
  previewDeletion,
  deleteParticipant,
  formatReport,
  main,
};
