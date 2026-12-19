#!/usr/bin/env node
/**
 * 참여자 × 주 단위 다양성 반출
 *
 * 주 분석(주 단위 선형혼합모형)과 보조 지표 분석의 입력을 한 파일로 만든다.
 * 본 연구 일정에서는 기간 하나가 1주다. 기간 나누기는 H2 민감도 분석과 같은 함수(periodRows)를 쓴다.
 * - 주 분석 값: validCount, entropy(영상 개수 기준), weightedEntropy(시청 시간 기준)
 * - 측정 정의 민감도: compute-h2-measurement-sensitivity.js의 조건별 { validCount, weightedEntropy }
 * - 유입 경로 민감도: compute-h2-referrer-sensitivity.js의 directSearch
 * 분야를 아는 유효 영상이 없는 기간의 entropy는 0이 아니라 null이다(다양성 0이 아니라 결측).
 * 기기(ID)마다 그 기기의 설치 시각보다 이른 기록은 빼고, 뺀 수는 리포트 머리에 낸다.
 * 주는 KST 날짜로 나누고 끝난 주만 쓰므로 종료 뒤 기록도 빠진다.
 *
 * 한 사람(참여 코드)이 두 기기로 등록했으면 기록을 합쳐 먼저 설치한 기기의 기간으로 나눈다(집단별 이탈 확인과 같은 규칙).
 * participant는 먼저 설치한 기기 ID의 지문이다. 차수(cohort)는 그 설치일이 든 주의 월요일이다.
 * 사람마다 기준선·개입기에서 weightedEntropy가 있는 기간 수를 함께 낸다. 중도 탈락 판정은 하지 않는다.
 * 실험군은 지연 오염도 판정한다(H2 민감도 분석에서 뺄 참여자). 끝난 개입 기간의 날마다 기기(ID)별로,
 * 그날 오늘 리뷰 마지막 판의 영상 수가 지금 기록으로 다시 센 수보다 적으면 오염된 날이다.
 * 두 수 모두 시청 시간이 확인된 유효 영상 수(aggregateViewing의 confirmedCount)이고, 리뷰가 없던 날은 0개로 본다.
 *
 * 참여자는 지문으로만 출력한다. DB는 읽기 전용으로 연다.
 * 반출 파일은 평문으로 남기지 않는다. DB 키로 scrypt 키를 만들어 AES-256-GCM으로 암호화한 JSON 봉투로만 저장한다.
 *
 * 사용:
 *   node server/scripts/export-weekly-diversity.js <DB 경로> [그룹...]
 *   (DB 경로는 SOURCE_DB_PATH로도 지정 가능, 그룹 기본값 EXP CON, 키는 DB_ENCRYPTION_KEY)
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3-multiple-ciphers");

require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const { fingerprint } = require("./fingerprint");
const { parseGroupsArg } = require("./check-referrer-trigger-quality");
const {
  computePeriodSensitivity,
  loadEntries,
  periodRows,
  DEFAULT_GROUPS,
  STUDY_SCHEDULE,
} = require("./compute-h2-referrer-sensitivity");
const {
  computePeriodMeasurementSensitivity,
} = require("./compute-h2-measurement-sensitivity");
const { cohortMonday } = require("./group-attrition-report");
const { aggregateViewing } = require("../pipeline/viewing-aggregate");
const { kstDateStr, dayFromInstall } = require("../pipeline/period-boundaries");

// 오늘 리뷰를 보는 집단. 지연 오염은 이 집단만 판정한다
const FEEDBACK_GROUPS = new Set(["EXP", "TEST-EXP"]);

/** 한 기간의 영상 기록으로 주 분석 값과 민감도 조건별 값을 계산한다. 순수 함수. */
function computePeriodExport(records) {
  const { entropy, analysisDistribution } = aggregateViewing(records);
  const { directSearch } = computePeriodSensitivity(records);
  const { validCount, weightedEntropy, ...variants } =
    computePeriodMeasurementSensitivity(records);
  return {
    validCount,
    entropy: Object.keys(analysisDistribution).length > 0 ? entropy : null,
    weightedEntropy,
    ...variants,
    directSearch,
  };
}

/**
 * 대상 집단 참여자를 참여 코드(한 사람) 단위로 읽는다. 코드가 없는 ID는 혼자 한 사람이다.
 * 설치일을 읽을 수 없거나 지문이 겹치면 사람을 잘못 묶거나 빠뜨리므로 멈춘다(메시지에 ID·코드는 넣지 않는다).
 * 기기마다 그 기기의 설치 시각보다 이른 기록은 뺀다.
 */
function loadPeople(db, groups) {
  const placeholders = groups.map(() => "?").join(",");
  const idRows = db
    .prepare(
      `SELECT anonymousId, group_code AS groupCode, installDate, participantCode FROM participants
        WHERE group_code IN (${placeholders})`,
    )
    .all(...groups);

  const unreadable = idRows.filter(
    (r) => !Number.isFinite(Date.parse(r.installDate)),
  ).length;
  if (unreadable > 0) {
    throw new Error(
      `설치일을 읽을 수 없는 참여자가 ${unreadable}명 있어 멈춥니다.`,
    );
  }
  const fingerprints = idRows.map((r) => fingerprint(r.anonymousId));
  if (new Set(fingerprints).size !== fingerprints.length) {
    throw new Error(
      "ID 지문이 겹치는 참여자가 있어 사람을 구분할 수 없어 멈춥니다.",
    );
  }

  const byCode = new Map();
  for (const r of idRows) {
    const key = r.participantCode ?? `id:${r.anonymousId}`;
    if (!byCode.has(key)) byCode.set(key, []);
    byCode.get(key).push(r);
  }
  return [...byCode.values()].map((rows) => {
    const sorted = [...rows].sort(
      (a, b) => Date.parse(a.installDate) - Date.parse(b.installDate),
    );
    const first = sorted[0];
    const devices = sorted.map((r) => {
      const installedAt = Date.parse(r.installDate);
      const all = loadEntries(db, r.anonymousId);
      // 읽을 수 없는 시각은 여기서 세지 않는다(기간 나누기에서 빠진다)
      const entries = all.filter(
        (e) => !(Date.parse(e.watchedAt) < installedAt),
      );
      return {
        anonymousId: r.anonymousId,
        entries,
        preInstall: all.length - entries.length,
      };
    });
    return {
      participant: fingerprint(first.anonymousId),
      groupCode: first.groupCode,
      cohort: cohortMonday(first.installDate),
      deviceCount: sorted.length,
      installDate: first.installDate,
      devices,
      entries: devices.flatMap((d) => d.entries),
      preInstallExcluded: devices.reduce((n, d) => n + d.preInstall, 0),
    };
  });
}

const scoredCount = (rows, isBaseline) =>
  rows.filter((r) => r.isBaseline === isBaseline && r.weightedEntropy !== null)
    .length;

/** 끝난 개입 기간의 날짜(KST) */
function interventionDates(rows, installDate, schedule) {
  return rows
    .filter((r) => r.isBaseline === 0)
    .flatMap((r) =>
      Array.from({ length: schedule.daysPerPeriod }, (_, k) =>
        dayFromInstall(
          installDate,
          (r.periodIndex - 1) * schedule.daysPerPeriod + k,
        ),
      ),
    );
}

/** ID의 날짜별 오늘 리뷰 마지막 판 영상 수 */
function lastReviewCounts(db, anonymousId) {
  const counts = new Map();
  const versions = db
    .prepare(
      `SELECT reviewDate, validVideoCount FROM today_review_versions
        WHERE anonymousId = ? ORDER BY id ASC`,
    )
    .all(anonymousId);
  for (const v of versions) counts.set(v.reviewDate, v.validVideoCount ?? 0);
  return counts;
}

/** 지연 오염된 날 수. 기기마다 그 기기의 리뷰와 기록으로 비교하고, 같은 날은 한 번만 센다 */
function delayContaminatedDays(db, devices, dates) {
  const contaminated = new Set();
  for (const { anonymousId, entries } of devices) {
    const reviewed = lastReviewCounts(db, anonymousId);
    const byDate = new Map();
    for (const e of entries) {
      const date = kstDateStr(new Date(e.watchedAt));
      if (!byDate.has(date)) byDate.set(date, []);
      byDate.get(date).push(e);
    }
    for (const date of dates) {
      const recount = aggregateViewing(byDate.get(date) ?? []).confirmedCount;
      if ((reviewed.get(date) ?? 0) < recount) contaminated.add(date);
    }
  }
  return contaminated.size;
}

/** 사람 × 끝난 기간 행과 사람별 요약 */
function run(
  db,
  { groups = DEFAULT_GROUPS, now = new Date(), schedule = STUDY_SCHEDULE } = {},
) {
  const participants = [];
  const rows = [];
  let preInstallExcludedRecords = 0;
  for (const person of loadPeople(db, groups)) {
    const { participant, groupCode, cohort, deviceCount } = person;
    preInstallExcludedRecords += person.preInstallExcluded;
    const own = periodRows(
      person.entries,
      person.installDate,
      { now, schedule },
      computePeriodExport,
    ).map((row) => ({ participant, groupCode, cohort, ...row }));
    const delayDays = FEEDBACK_GROUPS.has(groupCode)
      ? delayContaminatedDays(
          db,
          person.devices,
          interventionDates(own, person.installDate, schedule),
        )
      : null;
    participants.push({
      participant,
      groupCode,
      cohort,
      deviceCount,
      baselineScoredPeriods: scoredCount(own, 1),
      interventionScoredPeriods: scoredCount(own, 0),
      delayContaminated: delayDays === null ? null : delayDays > 0,
      delayContaminatedDays: delayDays,
    });
    rows.push(...own);
  }

  return {
    generatedAt: now.toISOString(),
    groups,
    totalDays: schedule.totalDays,
    daysPerPeriod: schedule.daysPerPeriod,
    baselineDays: schedule.baselineDays,
    preInstallExcludedRecords,
    participants,
    rows,
  };
}

const EXPORT_FORMAT = "viewlens-weekly-diversity-v1";
const SCRYPT_PARAMS = { N: 2 ** 14, r: 8, p: 1 };
const KEY_BYTES = 32;
const TAG_BYTES = 16;

/** 리포트를 암호화한 JSON 봉투 문자열. 솔트·IV는 매번 새로 만든다 */
function encryptExport(report, key) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const derived = crypto.scryptSync(
    Buffer.from(key, "utf8"),
    salt,
    KEY_BYTES,
    SCRYPT_PARAMS,
  );
  const cipher = crypto.createCipheriv("aes-256-gcm", derived, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(report), "utf8"),
    cipher.final(),
  ]);
  return JSON.stringify({
    format: EXPORT_FORMAT,
    kdf: { name: "scrypt", ...SCRYPT_PARAMS, salt: salt.toString("base64") },
    cipher: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
}

/** encryptExport 봉투를 풀어 리포트를 돌려준다. 키가 틀리거나 내용이 바뀌었으면 예외 */
function decryptExport(text, key) {
  const box = JSON.parse(text);
  if (
    box.format !== EXPORT_FORMAT ||
    box.kdf?.name !== "scrypt" ||
    box.cipher !== "aes-256-gcm"
  ) {
    throw new Error("주 단위 반출 파일 형식이 아닙니다.");
  }
  const { N, r, p, salt } = box.kdf;
  const derived = crypto.scryptSync(
    Buffer.from(key, "utf8"),
    Buffer.from(salt, "base64"),
    KEY_BYTES,
    { N, r, p },
  );
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    derived,
    Buffer.from(box.iv, "base64"),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAuthTag(Buffer.from(box.tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(box.ciphertext, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8"));
}

/** 저장한 파일 경로를 돌려준다. 입력이 잘못되면 exitCode 1로 두고 null */
function main({
  argv = process.argv.slice(2),
  env = process.env,
  outDir = path.join(__dirname, "output"),
} = {}) {
  const args = [...argv];
  // SOURCE_DB_PATH를 쓰면 첫 인자부터 그룹이다
  const dbPath = env.SOURCE_DB_PATH || args.shift();
  const key = env.DB_ENCRYPTION_KEY;
  if (!dbPath || !fs.existsSync(dbPath)) {
    console.error(
      `[weekly-export] DB 경로가 없거나 파일이 없습니다: ${dbPath}`,
    );
    process.exitCode = 1;
    return null;
  }
  if (!key) {
    console.error("[weekly-export] DB_ENCRYPTION_KEY 환경변수가 필요합니다.");
    process.exitCode = 1;
    return null;
  }
  const groups = parseGroupsArg(args, DEFAULT_GROUPS);

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let report;
  try {
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(key));
    report = run(db, { groups });
  } finally {
    db.close();
  }

  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `weekly-diversity-${Date.now()}.json.enc`);
  fs.writeFileSync(outPath, encryptExport(report, key));
  console.log(
    `[weekly-export] 참여자 ${report.participants.length}명, 기간 ${report.rows.length}행 — 암호화해 저장함: ${outPath}`,
  );
  return outPath;
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error("[weekly-export] 스크립트 오류:", err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  computePeriodExport,
  loadPeople,
  run,
  encryptExport,
  decryptExport,
  main,
  EXPORT_FORMAT,
};
