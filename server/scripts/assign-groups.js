// 모집 차수마다 나이 × 체감 주당 이용 시간 2×2 층으로 실험군·대조군을 배정한다(오프라인, 신원정보 없음).
//
// 배정 규칙:
// - 구간 경계는 그 차수 배정 대상의 중앙값이고, 중앙값 이하는 낮은 구간이다.
// - 층: 1=나이 낮음·시간 적음, 2=나이 낮음·시간 많음, 3=나이 높음·시간 적음, 4=나이 높음·시간 많음.
// - 층 안에서는 SHA-256("시드:번호")이 작은 순, 층 순서는 SHA-256("시드:stratumN")이 작은 순으로
//   한 줄로 이어 시작 집단부터 번갈아 넣는다. 그래서 층마다, 차수 전체에서 인원 차이가 최대 1명이다.
// - 시작 집단은 1차수면 시드로, 2차수부터는 앞 차수까지 누적 인원이 적은 집단이다(같으면 시드로).
//   시드로 정할 때는 SHA-256("시드:start")의 첫 자리가 0~7이면 EXP, 8~f면 CON이다.
// - 균형은 SMD로 기록만 하고, 결과를 보고 다시 뽑지 않는다.

const crypto = require("crypto");

const GROUPS = ["EXP", "CON"];
const HEADER = ["id", "age", "hours"];
const STRATA = [1, 2, 3, 4];
const MIN_AGE = 18;
const MAX_WEEKLY_HOURS = 168;

const sha256Hex = (text) =>
  crypto.createHash("sha256").update(text, "utf8").digest("hex");
const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const cellsOf = (line) => line.split(",").map((s) => s.trim());

function assertWave(wave) {
  if (!Number.isInteger(wave) || wave < 1) {
    throw new Error("차수는 1 이상의 정수여야 합니다.");
  }
}

function assertSeed(seed) {
  // 공백 하나로도 해시가 달라지므로 숫자 문자열만 받는다
  if (typeof seed !== "string" || !/^\d+$/.test(seed)) {
    throw new Error("시드는 숫자로만 된 값이어야 합니다(예: 1001).");
  }
}

/**
 * 배정 입력 CSV(id,age,hours)를 읽는다.
 * - BOM과 CRLF·LF·CR 줄바꿈을 받고, 빈 줄(쉼표만 있는 줄 포함)은 건너뛴다.
 * - 첫 내용 줄은 정확히 id,age,hours여야 한다. 이름 같은 열이 섞이면 멈춘다.
 * - 번호는 "차수-숫자", 나이는 18 이상 정수, 시간은 0~168(소수 허용)이다.
 * - 문제가 있는 줄이 하나라도 있으면 원본 줄 번호를 모아 예외를 던진다. 칸 내용은 메시지에 넣지 않는다.
 * @param {string} text
 * @param {number} wave
 * @returns {{id: string, age: number, hours: number}[]}
 */
function parseAssignInput(text, wave) {
  assertWave(wave);
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const isBlank = (line) => cellsOf(line).every((s) => s === "");
  const headerIndex = lines.findIndex((line) => !isBlank(line));
  if (headerIndex === -1) throw new Error("입력 파일이 비어 있습니다.");
  const header = cellsOf(lines[headerIndex]).map((s) => s.toLowerCase());
  if (header.join(",") !== HEADER.join(",")) {
    throw new Error(
      `${headerIndex + 1}번째 줄이 id,age,hours 헤더가 아니라 배정하지 않았습니다. 번호·나이·시간 세 열만 넣었는지 확인하세요.`,
    );
  }

  const idPattern = new RegExp(`^${wave}-\\d+$`);
  const rows = [];
  const problems = [];
  const firstLineOf = new Map();
  lines.slice(headerIndex + 1).forEach((line, offset) => {
    if (isBlank(line)) return;
    const lineNo = headerIndex + offset + 2;
    const cells = cellsOf(line);
    if (cells.length !== HEADER.length) {
      problems.push(`${lineNo}번째 줄(칸 ${cells.length}개)`);
      return;
    }
    if (cells.some((s) => s === "")) {
      problems.push(`${lineNo}번째 줄(빈 칸)`);
      return;
    }
    const [id, ageText, hoursText] = cells;
    const age = /^\d+$/.test(ageText) ? Number(ageText) : NaN;
    const hours = /^\d+(\.\d+)?$/.test(hoursText) ? Number(hoursText) : NaN;
    const reasons = [];
    if (!idPattern.test(id)) reasons.push("번호 형식");
    else if (firstLineOf.has(id)) {
      reasons.push(`${firstLineOf.get(id)}번째 줄과 같은 번호`);
    }
    if (!(age >= MIN_AGE)) reasons.push("나이");
    if (!(hours >= 0 && hours <= MAX_WEEKLY_HOURS)) reasons.push("시간");
    if (reasons.length > 0) {
      problems.push(`${lineNo}번째 줄(${reasons.join(", ")})`);
      return;
    }
    firstLineOf.set(id, lineNo);
    rows.push({ id, age, hours });
  });
  if (problems.length > 0) {
    throw new Error(
      `입력 파일에 문제가 있어 배정하지 않았습니다(번호는 ${wave}-숫자, 나이는 ${MIN_AGE} 이상 정수, 시간은 0~${MAX_WEEKLY_HOURS}): ${problems.join(", ")}`,
    );
  }
  return rows;
}

/** 짝수 개면 가운데 두 값의 평균 */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

const mean = (values) => values.reduce((s, v) => s + v, 0) / values.length;
const sampleVariance = (values) => {
  const m = mean(values);
  return values.reduce((s, v) => s + (v - m) ** 2, 0) / (values.length - 1);
};

/**
 * SMD = (실험군 평균 − 대조군 평균) ÷ √((실험군 분산 + 대조군 분산) / 2), 분산은 표본분산.
 * 한 집단이 2명 미만이거나 분모가 0이면 계산할 수 없어 null이다.
 * @param {number[]} expValues
 * @param {number[]} conValues
 * @returns {number|null}
 */
function smd(expValues, conValues) {
  if (expValues.length < 2 || conValues.length < 2) return null;
  const pooled = Math.sqrt(
    (sampleVariance(expValues) + sampleVariance(conValues)) / 2,
  );
  if (pooled === 0) return null;
  return (mean(expValues) - mean(conValues)) / pooled;
}

const countGroups = (rows) => ({
  EXP: rows.filter((r) => r.group === "EXP").length,
  CON: rows.filter((r) => r.group === "CON").length,
});

const smdOf = (rows) => {
  const values = (group, key) =>
    rows.filter((r) => r.group === group).map((r) => r[key]);
  return {
    age: smd(values("EXP", "age"), values("CON", "age")),
    hours: smd(values("EXP", "hours"), values("CON", "hours")),
  };
};

// 앞 차수 결과는 1차수부터 바로 앞 차수까지 빠짐없이, 번호가 겹치지 않게 들어와야 한다
function checkPrevious(wave, participants, previous) {
  const problems = [];
  const waves = new Set(previous.map((p) => p.wave));
  const missing = [];
  for (let w = 1; w < wave; w += 1) if (!waves.has(w)) missing.push(w);
  if (missing.length > 0) {
    problems.push(`${missing.join(", ")}차수 결과가 없습니다`);
  }
  const extra = [...waves].filter(
    (w) => !(Number.isInteger(w) && w >= 1 && w < wave),
  );
  if (extra.length > 0) {
    problems.push(
      `이번 ${wave}차수보다 앞 차수가 아닌 결과가 있습니다(${extra.join(", ")}차수)`,
    );
  }
  const badGroup = previous.filter((p) => !GROUPS.includes(p.group)).length;
  if (badGroup > 0) {
    problems.push(`집단이 ${GROUPS.join("·")}이 아닌 줄 ${badGroup}개`);
  }
  const seen = new Set();
  const duplicated = new Set();
  for (const { id } of previous) {
    if (seen.has(id)) duplicated.add(id);
    seen.add(id);
  }
  if (duplicated.size > 0) {
    problems.push(
      `앞 차수 결과에 같은 번호가 있습니다: ${[...duplicated].join(", ")}`,
    );
  }
  const overlap = participants.filter((p) => seen.has(p.id)).map((p) => p.id);
  if (overlap.length > 0) {
    problems.push(`앞 차수와 번호가 겹칩니다: ${overlap.join(", ")}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `앞 차수 결과에 문제가 있어 배정하지 않았습니다: ${problems.join(", ")}`,
    );
  }
}

/**
 * 한 차수를 층화해 배정한다. 같은 입력·시드면 입력 순서와 상관없이 같은 결과다.
 * @param {object} args
 * @param {number} args.wave
 * @param {string} args.seed - 숫자 문자열
 * @param {{id: string, age: number, hours: number}[]} args.participants - 이번 차수 배정 대상
 * @param {{wave: number, id: string, age: number, hours: number, group: string}[]} [args.previous] - 앞 차수 결과
 */
function assignWave({ wave, seed, participants, previous = [] }) {
  assertWave(wave);
  assertSeed(seed);
  if (participants.length === 0) throw new Error("배정할 사람이 없습니다.");
  checkPrevious(wave, participants, previous);

  const boundaries = {
    age: median(participants.map((p) => p.age)),
    hours: median(participants.map((p) => p.hours)),
  };
  const stratumOf = (p) =>
    1 + (p.age > boundaries.age ? 2 : 0) + (p.hours > boundaries.hours ? 1 : 0);

  const strataOrder = STRATA.map((stratum) => ({
    stratum,
    key: sha256Hex(`${seed}:stratum${stratum}`),
  }))
    .sort(byKey)
    .map((s) => s.stratum);
  const line = strataOrder.flatMap((stratum) =>
    participants
      .filter((p) => stratumOf(p) === stratum)
      .map((p) => ({ p, key: sha256Hex(`${seed}:${p.id}`) }))
      .sort(byKey)
      .map(({ p }) => ({ ...p, stratum })),
  );

  const seedGroup =
    parseInt(sha256Hex(`${seed}:start`)[0], 16) < 8 ? "EXP" : "CON";
  const before = countGroups(previous);
  let start;
  if (wave === 1) {
    start = { group: seedGroup, reason: "1차수라 시드로 정함" };
  } else if (before.EXP === before.CON) {
    start = {
      group: seedGroup,
      reason: "앞 차수까지 누적 인원이 같아 시드로 정함",
    };
  } else {
    start = {
      group: before.EXP < before.CON ? "EXP" : "CON",
      reason: "앞 차수까지 누적 인원이 적은 집단",
    };
  }
  const other = start.group === "EXP" ? "CON" : "EXP";

  const assignments = line.map(({ id, age, hours, stratum }, index) => ({
    wave,
    id,
    age,
    hours,
    stratum,
    order: index + 1,
    group: index % 2 === 0 ? start.group : other,
  }));
  const all = [...previous, ...assignments];

  return {
    wave,
    seed,
    boundaries,
    strataOrder,
    start,
    assignments,
    counts: {
      strata: Object.fromEntries(
        STRATA.map((s) => [
          s,
          countGroups(assignments.filter((a) => a.stratum === s)),
        ]),
      ),
      wave: countGroups(assignments),
      cumulative: countGroups(all),
    },
    smd: { wave: smdOf(assignments), cumulative: smdOf(all) },
  };
}

module.exports = { GROUPS, parseAssignInput, median, smd, assignWave };
