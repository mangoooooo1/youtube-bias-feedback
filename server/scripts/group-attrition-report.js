#!/usr/bin/env node
/**
 * 집단별 이탈 확인 (읽기 전용)
 *
 * 실험군·대조군마다 철회 인원, 그 구간 다양성 점수가 없는 인원, 5일 이상 무활동 인원을 센다.
 * 집단 정보라 Datadog으로 보내지 않고 화면에만 낸다. 원래 ID·참여 코드는 내지 않는다.
 * 점수는 주 분석과 같은 계산(aggregateViewing 기본값)을, 무활동은 결측 알림과 같은 판정을 쓴다.
 *
 * 사용:
 *   node server/scripts/group-attrition-report.js --withdrawn <철회 목록 파일>
 *   (DB 기본값 server/youtube_bias.db, 사본은 SOURCE_DB_PATH로 지정. 읽기 전용으로 연다)
 */
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3-multiple-ciphers");

require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const { fingerprint } = require("./fingerprint");
const { buildPeriodReport } = require("./compute-h2-referrer-sensitivity");
const {
  evaluateParticipantSilence,
  collectParticipantActivity,
  DEFAULT_THRESHOLD_DAYS,
} = require("./participant-silence-report");
const { kstDateStr } = require("../pipeline/period-boundaries");
const { aggregateViewing } = require("../pipeline/viewing-aggregate");
const {
  TOTAL_DAYS,
  DAYS_PER_PERIOD,
  MIN_VALID_VIDEOS_PER_DAY,
  minValidVideosForPeriod,
} = require("../pipeline/study-constants");

const LOG = "[group-attrition]";
const USAGE =
  "사용: node server/scripts/group-attrition-report.js --withdrawn <철회 목록 파일>";
const DEFAULT_DB_PATH = path.join(__dirname, "..", "youtube_bias.db");
const DAY_MS = 86400000;
const GROUPS = ["EXP", "CON"];
const FINGERPRINT_PATTERN = /^[0-9a-f]{10}$/;

const STATUS = {
  SCORED: "scored",
  NO_RECORDS: "no_records",
  SHORT_ONLY: "short_only",
  UNCONFIRMED: "unconfirmed",
};
const NO_SCORE_KEYS = {
  [STATUS.NO_RECORDS]: "noRecords",
  [STATUS.SHORT_ONLY]: "shortOnly",
  [STATUS.UNCONFIRMED]: "unconfirmed",
};

/** 설치일이 든 주의 월요일(KST, YYYY-MM-DD). 읽을 수 없으면 null */
function cohortMonday(installDate) {
  const ms = Date.parse(installDate);
  if (!Number.isFinite(ms)) return null;
  const [y, m, d] = kstDateStr(new Date(ms)).split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/**
 * 철회 목록 파일 내용. 한 줄에 ID 지문 하나, # 뒤는 메모.
 * 형식이 틀린 줄은 내용 없이 줄 번호만 돌려준다(참여 코드를 잘못 적었을 수 있다).
 */
function parseWithdrawnList(text) {
  const fingerprints = new Set();
  const invalidLineNumbers = [];
  String(text ?? "")
    .split(/\r?\n/)
    .forEach((line, i) => {
      const value = line.split("#")[0].trim().toLowerCase();
      if (value === "") return;
      if (FINGERPRINT_PATTERN.test(value)) fingerprints.add(value);
      else invalidLineNumbers.push(i + 1);
    });
  return { fingerprints, invalidLineNumbers };
}

/** 한 구간 영상 기록의 기록 수, 유효 영상 수, 점수 유무 */
function computePeriodStatus(entries) {
  const aggregate = aggregateViewing(entries);
  return {
    recordCount: entries.length,
    validCount: aggregate.validCount,
    hasScore: aggregate.weightedEntropy !== null,
  };
}

/** 점수가 있으면 scored, 없으면 원인: 기록 없음 / 짧게 본 영상만 / 카테고리·시간 미확인 */
function scoreStatus({ recordCount, validCount, hasScore }) {
  if (hasScore) return STATUS.SCORED;
  if (validCount > 0) return STATUS.UNCONFIRMED;
  if (recordCount > 0) return STATUS.SHORT_ONLY;
  return STATUS.NO_RECORDS;
}

/** 기간 리뷰와 같은 구간 일수 */
function periodLengthDays({ periodStart, periodEnd }) {
  return (
    Math.round((Date.parse(periodEnd) - Date.parse(periodStart)) / DAY_MS) + 1
  );
}

// 기간 번호로 맞춰 더한다. 날짜는 먼저 설치한 기기의 것을 쓴다(rows는 설치일 순)
function mergePeriods(rows) {
  const byIndex = new Map();
  for (const row of rows) {
    for (const p of row.periods) {
      const merged = byIndex.get(p.periodIndex);
      if (!merged) {
        byIndex.set(p.periodIndex, { ...p });
        continue;
      }
      merged.recordCount += p.recordCount;
      merged.validCount += p.validCount;
      merged.hasScore = merged.hasScore || p.hasScore;
    }
  }
  return [...byIndex.values()].sort((a, b) => a.periodIndex - b.periodIndex);
}

function mergePerson(rows) {
  const sorted = [...rows].sort(
    (a, b) => Date.parse(a.installDate) - Date.parse(b.installDate),
  );
  const first = sorted[0];
  const installDays = new Set(
    sorted.map((r) => kstDateStr(new Date(r.installDate))),
  );
  const activities = sorted
    .map((r) => r.lastActivityMs)
    .filter((ms) => ms != null);
  return {
    groupCode: first.groupCode,
    installDate: first.installDate,
    cohort: cohortMonday(first.installDate),
    idFingerprints: sorted.map((r) => fingerprint(r.anonymousId)).sort(),
    lastActivityMs: activities.length > 0 ? Math.max(...activities) : null,
    periods: mergePeriods(sorted),
    installDateMismatch: installDays.size > 1,
  };
}

/** ID별 행을 참여 코드(한 사람) 단위로 합친다. 결과에는 원래 ID·코드를 남기지 않는다 */
function mergeByParticipantCode(idRows) {
  const byCode = new Map();
  for (const row of idRows) {
    if (!byCode.has(row.participantCode)) byCode.set(row.participantCode, []);
    byCode.get(row.participantCode).push(row);
  }
  return [...byCode.values()].map(mergePerson);
}

function isWithdrawn(person, withdrawnFingerprints) {
  return person.idFingerprints.some((fp) => withdrawnFingerprints.has(fp));
}

function emptyCounts() {
  return {
    denominator: 0,
    noScore: 0,
    noRecords: 0,
    shortOnly: 0,
    unconfirmed: 0,
    fewVideos: 0,
  };
}

// 적게 봄 = 점수는 있지만 화면의 "시청이 적은 구간" 기준 미만
function addPeriod(counts, period) {
  counts.denominator += 1;
  const status = scoreStatus(period);
  if (status === STATUS.SCORED) {
    if (period.validCount < minValidVideosForPeriod(periodLengthDays(period))) {
      counts.fewVideos += 1;
    }
    return;
  }
  counts.noScore += 1;
  counts[NO_SCORE_KEYS[status]] += 1;
}

/**
 * 집단별 요약. 철회자는 철회 칸에만 센다.
 * 최근 기간 = 사람마다 지난 한 구간 안에 끝난 기간. 무활동은 연구가 끝난 사람을 뺀다.
 */
function summarizeGroups(
  people,
  {
    now,
    withdrawnFingerprints,
    thresholdDays = DEFAULT_THRESHOLD_DAYS,
    totalDays = TOTAL_DAYS,
    daysPerPeriod = DAYS_PER_PERIOD,
  },
) {
  const nowMs = now.getTime();
  const today = kstDateStr(now);
  const recentFrom = kstDateStr(new Date(nowMs - daysPerPeriod * DAY_MS));

  const result = {};
  for (const group of GROUPS) {
    result[group] = {
      registered: 0,
      withdrawn: 0,
      ended: 0,
      active: 0,
      recent: emptyCounts(),
      silent: { denominator: 0, count: 0 },
    };
  }

  for (const person of people) {
    const summary = result[person.groupCode];
    if (!summary) continue;
    summary.registered += 1;
    if (isWithdrawn(person, withdrawnFingerprints)) {
      summary.withdrawn += 1;
      continue;
    }

    const recent = person.periods
      .filter((p) => p.periodEnd >= recentFrom && p.periodEnd < today)
      .at(-1);
    if (recent) addPeriod(summary.recent, recent);

    const silence = evaluateParticipantSilence({
      now: nowMs,
      installDateMs: Date.parse(person.installDate),
      lastActivityMs: person.lastActivityMs,
      totalDays,
      thresholdDays,
    });
    if (silence.reason === "study_ended") {
      summary.ended += 1;
      continue;
    }
    summary.active += 1;
    summary.silent.denominator += 1;
    if (silence.flagged) summary.silent.count += 1;
  }
  return result;
}

/** 차수×구간별 점수 없음. 분모는 그 구간이 끝난 사람, 철회자는 뺀다 */
function buildCohortTable(people, { withdrawnFingerprints }) {
  const cohorts = new Map();
  for (const person of people) {
    if (!GROUPS.includes(person.groupCode)) continue;
    if (isWithdrawn(person, withdrawnFingerprints)) continue;
    if (!cohorts.has(person.cohort)) cohorts.set(person.cohort, new Map());
    const rows = cohorts.get(person.cohort);
    for (const period of person.periods) {
      if (!rows.has(period.periodIndex)) {
        rows.set(period.periodIndex, {
          periodIndex: period.periodIndex,
          isBaseline: period.isBaseline,
          groups: Object.fromEntries(GROUPS.map((g) => [g, emptyCounts()])),
        });
      }
      addPeriod(rows.get(period.periodIndex).groups[person.groupCode], period);
    }
  }
  return [...cohorts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cohort, rows]) => ({
      cohort,
      periods: [...rows.values()].sort((a, b) => a.periodIndex - b.periodIndex),
    }));
}

// 결측 알림과 같은 계산: 영상·세션 중 늦은 쪽(초 → ms), 활동이 없으면 null
function lastActivityMsOf({ lastVideoTs, lastSessionTs }) {
  const times = [lastVideoTs, lastSessionTs]
    .filter((ts) => ts != null)
    .map((ts) => Number(ts) * 1000);
  return times.length > 0 ? Math.max(...times) : null;
}

function periodsByFingerprint(rows) {
  const byFp = new Map();
  for (const row of rows) {
    if (!byFp.has(row.participant)) byFp.set(row.participant, []);
    byFp.get(row.participant).push({
      periodIndex: row.periodIndex,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      isBaseline: row.isBaseline,
      recordCount: row.recordCount,
      validCount: row.validCount,
      hasScore: row.hasScore,
    });
  }
  return byFp;
}

/**
 * DB에서 EXP·CON 참여자를 읽어 한 사람 단위로 만든다.
 * 기간은 민감도 분석과 같은 틀로, 마지막 활동은 결측 알림과 같은 조회로 읽어 ID 지문으로 잇는다.
 */
function collectPeople(db, { now }) {
  // 두 조회를 한 시점의 DB로 읽는다
  return db.transaction(() => {
    const activity = collectParticipantActivity(db).filter((r) =>
      GROUPS.includes(r.groupCode),
    );
    const unreadable = activity.filter(
      (r) => !Number.isFinite(Date.parse(r.installDate)),
    ).length;
    if (unreadable > 0) {
      throw new Error(
        `설치일을 읽을 수 없는 EXP·CON 참여자가 ${unreadable}명 있어 멈춥니다.`,
      );
    }
    const fingerprints = activity.map((r) => fingerprint(r.anonymousId));
    if (new Set(fingerprints).size !== fingerprints.length) {
      throw new Error(
        "ID 지문이 겹치는 참여자가 있어 기간을 이을 수 없어 멈춥니다.",
      );
    }

    const { rows } = buildPeriodReport(
      db,
      { groups: GROUPS, now },
      computePeriodStatus,
    );
    const periodsByFp = periodsByFingerprint(rows);
    return mergeByParticipantCode(
      activity.map((r, i) => ({
        anonymousId: r.anonymousId,
        // 코드 없는 행끼리 한 사람으로 합치지 않게 ID로 대신한다
        participantCode: r.participantCode ?? `id:${r.anonymousId}`,
        groupCode: r.groupCode,
        installDate: r.installDate,
        lastActivityMs: lastActivityMsOf(r),
        periods: periodsByFp.get(fingerprints[i]) ?? [],
      })),
    );
  })();
}

/** DB에 없는 철회 지문, 두 기기 등록 인원, 기기별 설치일이 다른 인원 */
function collectWarnings(people, { withdrawnFingerprints }) {
  const known = new Set(people.flatMap((p) => p.idFingerprints));
  return {
    unknownWithdrawn: [...withdrawnFingerprints]
      .filter((fp) => !known.has(fp))
      .sort(),
    duplicateCodes: people.filter((p) => p.idFingerprints.length > 1).length,
    installDateMismatchCodes: people.filter((p) => p.installDateMismatch)
      .length,
  };
}

function run(db, { now, withdrawnFingerprints }) {
  const people = collectPeople(db, { now });
  return {
    now,
    totalDays: TOTAL_DAYS,
    daysPerPeriod: DAYS_PER_PERIOD,
    thresholdDays: DEFAULT_THRESHOLD_DAYS,
    withdrawnListSize: withdrawnFingerprints.size,
    summary: summarizeGroups(people, { now, withdrawnFingerprints }),
    cohorts: buildCohortTable(people, { withdrawnFingerprints }),
    warnings: collectWarnings(people, { withdrawnFingerprints }),
  };
}

function percent(n, d) {
  return d > 0 ? `${((n / d) * 100).toFixed(1)}%` : "-";
}

function ratio(n, d) {
  return `${n}/${d}명(${percent(n, d)})`;
}

// 반올림 전 비율끼리 빼고 한 번만 반올림한다
function diff([n1, d1], [n2, d2]) {
  if (d1 === 0 || d2 === 0) return "-";
  const value = Math.round((n1 / d1 - n2 / d2) * 1000) / 10;
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}%p`;
}

function formatCounts(group, c) {
  return (
    `${group} 점수 없음 ${ratio(c.noScore, c.denominator)} ` +
    `[기록 없음 ${c.noRecords} · 짧게 본 영상만 ${c.shortOnly} · 카테고리·시간 미확인 ${c.unconfirmed}] · ` +
    `적게 봄 ${ratio(c.fewVideos, c.denominator)}`
  );
}

function formatCountsDiff(exp, con) {
  const noScore = diff(
    [exp.noScore, exp.denominator],
    [con.noScore, con.denominator],
  );
  const few = diff(
    [exp.fewVideos, exp.denominator],
    [con.fewVideos, con.denominator],
  );
  return `차이: 점수 없음 ${noScore} · 적게 봄 ${few}`;
}

function cohortLines(cohorts) {
  if (cohorts.length === 0) return ["끝난 구간이 아직 없습니다."];
  return cohorts.flatMap(({ cohort, periods }) => [
    `${cohort} 차수`,
    ...periods.flatMap(({ periodIndex, isBaseline, groups }) => [
      `  ${periodIndex}구간${isBaseline ? "(기준선)" : ""}`,
      `    ${formatCounts("EXP", groups.EXP)}`,
      `    ${formatCounts("CON", groups.CON)}`,
      `    ${formatCountsDiff(groups.EXP, groups.CON)}`,
    ]),
  ]);
}

function warningLines({
  unknownWithdrawn,
  duplicateCodes,
  installDateMismatchCodes,
}) {
  const lines = [];
  if (unknownWithdrawn.length > 0) {
    lines.push(
      `- 철회 목록에 있지만 DB에 없는 지문 ${unknownWithdrawn.length}개: ${unknownWithdrawn.join(", ")} (잘못 적었거나 이미 삭제된 참여자일 수 있습니다)`,
    );
  }
  if (duplicateCodes > 0) {
    lines.push(
      `- 두 기기로 등록한 참여 코드 ${duplicateCodes}개 (한 사람으로 합쳐 셌습니다)`,
    );
  }
  if (installDateMismatchCodes > 0) {
    lines.push(
      `- 그중 기기별 설치일이 다른 코드 ${installDateMismatchCodes}개 (차수·구간은 먼저 설치한 기기 기준)`,
    );
  }
  return lines.length > 0 ? lines : ["- 없음"];
}

/** 화면에 낼 글. 원래 ID·참여 코드는 들어 있지 않다 */
function formatReport(report) {
  const { summary: s, cohorts, warnings, thresholdDays } = report;
  const nowKst = report.now
    .toLocaleString("sv", { timeZone: "Asia/Seoul" })
    .slice(0, 16);
  const pair = (pick) =>
    `EXP ${ratio(...pick(s.EXP))} / CON ${ratio(...pick(s.CON))} / 차이 ${diff(pick(s.EXP), pick(s.CON))}`;

  return [
    `${LOG} 집단별 이탈 확인 — 실행 시점 기준 ${nowKst} (KST)`,
    `연구 ${report.totalDays}일 · 구간 ${report.daysPerPeriod}일 · 무활동 기준 ${thresholdDays}일 · 철회 목록 지문 ${report.withdrawnListSize}개`,
    "늦게 도착하는 기록이 있어 지난 구간 숫자도 다음 실행에서 바뀔 수 있습니다.",
    "",
    "■ 집단별 요약 (차이 = EXP − CON, 철회자는 철회 줄에만 셉니다)",
    `등록: EXP ${s.EXP.registered}명 / CON ${s.CON.registered}명`,
    `철회: ${pair((g) => [g.withdrawn, g.registered])}`,
    `연구 끝남: EXP ${s.EXP.ended}명 / CON ${s.CON.ended}명`,
    `${thresholdDays}일 이상 무활동(연구 기간 중인 사람 중): ${pair((g) => [g.silent.count, g.silent.denominator])}`,
    `최근 구간(지난 ${report.daysPerPeriod}일 안에 끝난 구간)`,
    `  ${formatCounts("EXP", s.EXP.recent)}`,
    `  ${formatCounts("CON", s.CON.recent)}`,
    `  ${formatCountsDiff(s.EXP.recent, s.CON.recent)}`,
    `적게 봄 = 점수는 있지만 유효 영상이 화면의 "시청이 적은 구간" 기준(하루 평균 ${MIN_VALID_VIDEOS_PER_DAY}개) 미만`,
    "",
    "■ 차수(설치 주 월요일) × 구간 — 분모는 그 구간이 끝난 사람, 철회자 제외",
    ...cohortLines(cohorts),
    "",
    "■ 확인할 것",
    ...warningLines(warnings),
    "",
    "※ 확장을 지워도 서버는 알 수 없어서, 조용히 지운 사람은 무활동으로 보입니다.",
    "※ 이 화면은 집단 차이 확인용입니다. 참여자 연락은 결측 알림 절차를 따릅니다.",
  ].join("\n");
}

/** 모르는 인자는 문구에 넣지 않는다(참여 코드를 잘못 넣었을 수 있다) */
function parseArgs(argv) {
  let withdrawnPath = null;
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] !== "--withdrawn") {
      throw new Error("알 수 없는 인자가 있습니다.");
    }
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) {
      throw new Error("--withdrawn 뒤에 철회 목록 파일 경로가 필요합니다.");
    }
    withdrawnPath = value;
  }
  if (!withdrawnPath) {
    throw new Error(
      "--withdrawn <철회 목록 파일>이 필요합니다. 철회자가 없으면 빈 파일을 넘기세요.",
    );
  }
  return { withdrawnPath };
}

function readWithdrawnList(withdrawnPath) {
  if (!fs.existsSync(withdrawnPath)) {
    throw new Error(
      `철회 목록 파일이 없습니다: ${withdrawnPath} — 철회자가 없으면 빈 파일을 만들어 넘기세요(touch).`,
    );
  }
  const { fingerprints, invalidLineNumbers } = parseWithdrawnList(
    fs.readFileSync(withdrawnPath, "utf8"),
  );
  if (invalidLineNumbers.length > 0) {
    throw new Error(
      `철회 목록 파일의 ${invalidLineNumbers.join(", ")}번째 줄이 ID 지문(10자리, 0-9·a-f) 형식이 아닙니다. ` +
        "참여 코드나 ID 원문이 아니라 participant-lookup의 'ID 지문'(삭제 도구 미리보기의 'anonymousId 지문')을 적으세요.",
    );
  }
  return fingerprints;
}

/** 화면에 낸 글을 돌려준다. 입력이 잘못되면 exitCode 1로 두고 null */
function main({
  argv = process.argv.slice(2),
  env = process.env,
  now = new Date(),
} = {}) {
  let withdrawnFingerprints;
  try {
    withdrawnFingerprints = readWithdrawnList(parseArgs(argv).withdrawnPath);
  } catch (err) {
    console.error(`${LOG} ${err.message}\n${USAGE}`);
    process.exitCode = 1;
    return null;
  }
  const key = env.DB_ENCRYPTION_KEY;
  if (!key) {
    console.error(`${LOG} DB_ENCRYPTION_KEY 환경변수가 필요합니다.`);
    process.exitCode = 1;
    return null;
  }
  const dbPath = env.SOURCE_DB_PATH || DEFAULT_DB_PATH;
  if (!fs.existsSync(dbPath)) {
    console.error(`${LOG} DB 파일이 없습니다: ${dbPath}`);
    process.exitCode = 1;
    return null;
  }

  // server/db.js는 쓰기 연결이라 읽기 전용으로 따로 연다
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let report;
  try {
    db.pragma("cipher = 'sqlcipher'");
    db.key(Buffer.from(key));
    report = run(db, { now, withdrawnFingerprints });
  } finally {
    db.close();
  }
  const text = formatReport(report);
  console.log(text);
  return text;
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`${LOG} 스크립트 오류:`, err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  cohortMonday,
  parseWithdrawnList,
  computePeriodStatus,
  scoreStatus,
  mergeByParticipantCode,
  summarizeGroups,
  buildCohortTable,
  collectWarnings,
  collectPeople,
  parseArgs,
  formatReport,
  main,
};
