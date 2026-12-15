// 모집 차수마다 나이 × 체감 주당 이용 시간 2×2 층으로 실험군·대조군을 배정한다(오프라인, 신원정보 없음).
//
// 배정 규칙:
// - 구간 경계는 그 차수 배정 대상의 중앙값이고, 중앙값 이하는 낮은 구간이다.
// - 층: 1=나이 낮음·시간 적음, 2=나이 낮음·시간 많음, 3=나이 높음·시간 적음, 4=나이 높음·시간 많음.
// - 층 안에서는 SHA-256("시드:번호")이 작은 순으로 세우고, 층을 한 줄로 이어 시작 집단부터 번갈아 넣는다.
//   그래서 층마다, 차수 전체에서 인원 차이가 최대 1명이다.
// - 층 순서: 1차수는 SHA-256("시드:stratumN")이 작은 순(해시 순서)이다. 2차수부터는 해시 순서의 순열 가운데
//   앞 차수와 합친 층 번호별 |EXP−CON|의 최댓값, 같으면 합이 가장 작은 첫 순서다(METHOD.strataOrder).
// - 시작 집단은 1차수면 시드로, 2차수부터는 앞 차수까지 누적 인원이 적은 집단이다(같으면 시드로).
//   시드로 정할 때는 SHA-256("시드:start")의 첫 자리가 0~7이면 EXP, 8~f면 CON이다.
// - 균형은 SMD로 기록만 하고, 결과를 보고 다시 뽑지 않는다.
//
// 사용법(입출력은 저장소 밖, 도구 파일은 커밋한 상태여야 한다):
//   node server/scripts/assign-groups.js --wave 1 --seed 1001 --in <input.csv> --out <폴더>
//   node server/scripts/assign-groups.js --wave 2 --seed 1002 --in <input.csv> \
//     --prev <1차수 result.csv> --out <폴더>      (3차수는 --prev를 1·2차수 결과마다 한 번씩)
// 출력 폴더에 result.csv와 record.json을 만든다. 이미 있으면 덮어쓰지 않고 멈춘다.
// --prev의 result.csv는 같은 폴더 record.json에 기록된 결과 해시와 같아야 한다.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const util = require("util");
const { execFileSync } = require("child_process");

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

/** 그 차수 배정 대상의 나이·시간 중앙값. 배정과 앞 차수 결과 검사가 같은 계산을 쓴다 */
const boundariesOf = (people) => ({
  age: median(people.map((p) => p.age)),
  hours: median(people.map((p) => p.hours)),
});
/** 중앙값 이하는 낮은(적은) 구간 */
const stratumFor = (p, boundaries) =>
  1 + (p.age > boundaries.age ? 2 : 0) + (p.hours > boundaries.hours ? 1 : 0);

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

const countByStratum = (rows) =>
  Object.fromEntries(
    STRATA.map((s) => [s, countGroups(rows.filter((r) => r.stratum === s))]),
  );

/** 앞에서부터 하나씩 고정해 만든 순열이라 items 순서 기준 사전순이고, 첫 번째는 items 그대로다 */
const permutations = (items) =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, i) =>
        permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );

/**
 * 해시 순서의 순열 가운데 이번 차수까지 합친 층 번호별 |EXP−CON|의 최댓값, 같으면 합이 가장 작은 첫 순서를 고른다.
 * 한 줄로 이어 번갈아 넣으면 홀수 인원 층만 한 명이 남고 다음 층의 시작 집단이 바뀐다.
 * 앞 차수가 없으면 모든 순서의 점수가 같아 해시 순서가 된다.
 */
function chooseStrataOrder(hashOrder, sizes, previous, startGroup) {
  const before = countByStratum(previous);
  let best = null;
  for (const order of permutations(hashOrder)) {
    const gaps = Object.fromEntries(
      STRATA.map((s) => [s, before[s].EXP - before[s].CON]),
    );
    let next = startGroup;
    for (const s of order) {
      if (sizes[s] % 2 === 1) {
        gaps[s] += next === "EXP" ? 1 : -1;
        next = next === "EXP" ? "CON" : "EXP";
      }
    }
    const abs = Object.values(gaps).map(Math.abs);
    const score = [Math.max(...abs), abs.reduce((a, b) => a + b, 0)];
    if (
      best === null ||
      score[0] < best.score[0] ||
      (score[0] === best.score[0] && score[1] < best.score[1])
    ) {
      best = { order, score };
    }
  }
  return best.order;
}

/**
 * 한 차수를 층화해 배정한다. 같은 입력·시드면 입력 순서와 상관없이 같은 결과다.
 * @param {object} args
 * @param {number} args.wave
 * @param {string} args.seed - 숫자 문자열
 * @param {{id: string, age: number, hours: number}[]} args.participants - 이번 차수 배정 대상
 * @param {{wave: number, id: string, age: number, hours: number, stratum: number, group: string}[]} [args.previous] - 앞 차수 결과
 */
function assignWave({ wave, seed, participants, previous = [] }) {
  assertWave(wave);
  assertSeed(seed);
  if (participants.length === 0) throw new Error("배정할 사람이 없습니다.");
  checkPrevious(wave, participants, previous);

  const boundaries = boundariesOf(participants);
  const stratumOf = (p) => stratumFor(p, boundaries);

  const hashOrder = STRATA.map((stratum) => ({
    stratum,
    key: sha256Hex(`${seed}:stratum${stratum}`),
  }))
    .sort(byKey)
    .map((s) => s.stratum);
  const members = Object.fromEntries(
    STRATA.map((stratum) => [
      stratum,
      participants
        .filter((p) => stratumOf(p) === stratum)
        .map((p) => ({ p, key: sha256Hex(`${seed}:${p.id}`) }))
        .sort(byKey)
        .map(({ p }) => ({ ...p, stratum })),
    ]),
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

  // 앞 차수 층 번호별 누적이 한쪽으로 쌓이지 않게 층 순서만 고른다. 차수·누적 인원 균형은 한 줄 번갈아로 그대로다
  const strataOrder = chooseStrataOrder(
    hashOrder,
    Object.fromEntries(STRATA.map((s) => [s, members[s].length])),
    previous,
    start.group,
  );
  const line = strataOrder.flatMap((stratum) => members[stratum]);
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
      strata: countByStratum(assignments),
      strataCumulative: countByStratum(all),
      wave: countGroups(assignments),
      cumulative: countGroups(all),
    },
    smd: { wave: smdOf(assignments), cumulative: smdOf(all) },
  };
}

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const TOOL_PATH = "server/scripts/assign-groups.js";
const RESULT_FILE = "result.csv";
const RECORD_FILE = "record.json";
const RESULT_HEADER = [
  "wave",
  "id",
  "age",
  "hours",
  "stratum",
  "order",
  "group",
];
const REQUIRED_ARGS = ["wave", "seed", "in", "out"];
const USAGE = [
  "사용법:",
  "  node server/scripts/assign-groups.js --wave 1 --seed 1001 --in <input.csv> --out <폴더>",
  "  node server/scripts/assign-groups.js --wave 2 --seed 1002 --in <input.csv> --prev <1차수 result.csv> --out <폴더>",
  "  3차수는 --prev를 1·2차수 결과마다 한 번씩 쓴다.",
  "  --prev의 result.csv는 같은 폴더의 record.json과 함께 원본 그대로 둔다.",
].join("\n");

// record.json에 남기는 계산 방식. 이 설명만으로 다른 언어에서도 같은 결과를 만들 수 있어야 한다
const METHOD = {
  strata:
    "1=나이 낮음·시간 적음, 2=나이 낮음·시간 많음, 3=나이 높음·시간 적음, 4=나이 높음·시간 많음",
  boundary:
    "그 차수 배정 대상의 중앙값(짝수 명이면 가운데 두 값의 평균). 중앙값 이하는 낮은(적은) 구간",
  order: 'SHA-256("<시드>:<번호>")의 16진수 값이 작은 순(층 안)',
  strataOrder:
    'SHA-256("<시드>:stratum<층 번호>")의 16진수 값이 작은 순을 기준으로 한 순열 24가지를 사전순으로 보고, 이번 차수까지 합친 층 번호별 |EXP−CON|의 최댓값, 같으면 합이 가장 작은 첫 순서. 앞 차수가 없으면 모두 같아 해시 순서 그대로',
  alternation: "층 순서대로 한 줄로 이어 시작 집단부터 EXP·CON을 번갈아 배정",
  start:
    '1차수이거나 앞 차수까지 누적 인원이 같으면 SHA-256("<시드>:start")의 첫 자리가 0~7이면 EXP, 8~f면 CON. 그 밖에는 누적 인원이 적은 집단',
  smd: "(EXP 평균 − CON 평균) ÷ √((EXP 표본분산 + CON 표본분산) / 2). 한 집단이 2명 미만이거나 분모가 0이면 null",
};

/**
 * 명령줄 인자를 읽는다. --wave·--seed·--in·--out은 정확히 한 번, --prev는 여러 번 쓸 수 있다.
 * util.parseArgs는 같은 옵션이 두 번 오면 말없이 마지막 값을 쓰므로 횟수를 따로 센다.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let values;
  try {
    ({ values } = util.parseArgs({
      args: argv,
      options: Object.fromEntries(
        [...REQUIRED_ARGS, "prev"].map((key) => [
          key,
          { type: "string", multiple: true },
        ]),
      ),
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw new Error(`인자를 읽지 못했습니다: ${err.message}\n${USAGE}`, {
      cause: err,
    });
  }
  const problems = [];
  for (const key of REQUIRED_ARGS) {
    const count = (values[key] ?? []).length;
    if (count === 0) problems.push(`--${key} 없음`);
    if (count > 1) problems.push(`--${key} ${count}번 씀`);
  }
  const [wave] = values.wave ?? [];
  const [seed] = values.seed ?? [];
  if (wave !== undefined && !/^[1-9]\d*$/.test(wave)) {
    problems.push("--wave는 1 이상의 정수");
  }
  if (seed !== undefined && !/^\d+$/.test(seed)) {
    problems.push("--seed는 숫자만");
  }
  if (problems.length > 0) {
    throw new Error(`인자에 문제가 있습니다: ${problems.join(", ")}\n${USAGE}`);
  }
  return {
    wave: Number(wave),
    seed,
    input: values.in[0],
    out: values.out[0],
    prev: values.prev ?? [],
  };
}

/**
 * 앞 차수 result.csv를 읽는다. 이 도구가 쓴 열 그대로여야 하고, 값은 입력 파일과 같은 규칙으로 검사한다.
 * 층 번호는 다음 차수 층 순서를 고르는 데 쓰이므로, 차수마다 그 차수 중앙값으로 다시 계산한 층과 같아야 한다.
 * 문제가 있으면 파일 이름과 원본 줄 번호를 모아 예외를 던진다.
 * @param {string} text
 * @param {string} fileName - 메시지에 쓸 이름
 * @returns {{wave: number, id: string, age: number, hours: number, stratum: number, order: number, group: string}[]}
 */
function parseResultCsv(text, fileName) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const isBlank = (line) => cellsOf(line).every((s) => s === "");
  const headerIndex = lines.findIndex((line) => !isBlank(line));
  if (headerIndex === -1) throw new Error(`${fileName}: 파일이 비어 있습니다.`);
  const header = cellsOf(lines[headerIndex]).map((s) => s.toLowerCase());
  if (header.join(",") !== RESULT_HEADER.join(",")) {
    throw new Error(
      `${fileName}: ${headerIndex + 1}번째 줄이 ${RESULT_HEADER.join(",")} 헤더가 아니라 배정하지 않았습니다. 이 도구가 만든 ${RESULT_FILE}인지 확인하세요.`,
    );
  }

  const rows = [];
  const lineNos = [];
  const problems = [];
  lines.slice(headerIndex + 1).forEach((line, offset) => {
    if (isBlank(line)) return;
    const lineNo = headerIndex + offset + 2;
    const cells = cellsOf(line);
    if (cells.length !== RESULT_HEADER.length) {
      problems.push(`${lineNo}번째 줄(칸 ${cells.length}개)`);
      return;
    }
    if (cells.some((s) => s === "")) {
      problems.push(`${lineNo}번째 줄(빈 칸)`);
      return;
    }
    const [waveText, id, ageText, hoursText, stratumText, orderText, group] =
      cells;
    const reasons = [];
    if (!/^[1-9]\d*$/.test(waveText)) reasons.push("차수");
    else if (!new RegExp(`^${waveText}-\\d+$`).test(id)) {
      reasons.push("번호 형식");
    }
    const age = /^\d+$/.test(ageText) ? Number(ageText) : NaN;
    const hours = /^\d+(\.\d+)?$/.test(hoursText) ? Number(hoursText) : NaN;
    if (!(age >= MIN_AGE)) reasons.push("나이");
    if (!(hours >= 0 && hours <= MAX_WEEKLY_HOURS)) reasons.push("시간");
    if (!/^[1-4]$/.test(stratumText)) reasons.push("층");
    if (!/^[1-9]\d*$/.test(orderText)) reasons.push("줄 순서");
    if (!GROUPS.includes(group)) reasons.push("집단");
    if (reasons.length > 0) {
      problems.push(`${lineNo}번째 줄(${reasons.join(", ")})`);
      return;
    }
    rows.push({
      wave: Number(waveText),
      id,
      age,
      hours,
      stratum: Number(stratumText),
      order: Number(orderText),
      group,
    });
    lineNos.push(lineNo);
  });
  // 값이 틀린 줄이 있으면 중앙값을 믿을 수 없어, 층은 다른 검사를 모두 통과한 뒤에 본다
  if (problems.length === 0) {
    const boundaries = new Map(
      [...new Set(rows.map((r) => r.wave))].map((wave) => [
        wave,
        boundariesOf(rows.filter((r) => r.wave === wave)),
      ]),
    );
    rows.forEach((r, i) => {
      if (stratumFor(r, boundaries.get(r.wave)) !== r.stratum) {
        problems.push(`${lineNos[i]}번째 줄(층이 나이·시간과 맞지 않음)`);
      }
    });
  }
  if (problems.length > 0) {
    throw new Error(
      `${fileName}에 문제가 있어 배정하지 않았습니다: ${problems.join(", ")}`,
    );
  }
  return rows;
}

/**
 * target이 저장소 안인지 실제 경로(정션·subst 해석)로 판단한다. 두 경로 모두 있어야 한다.
 * "..data" 같은 폴더 이름을 밖으로 잘못 보지 않도록 첫 경로 조각이 정확히 ".."인지 본다.
 */
function isInsideRepo(repoRoot, target) {
  const rel = path.relative(
    fs.realpathSync.native(repoRoot),
    fs.realpathSync.native(target),
  );
  return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..";
}

/**
 * HEAD 커밋 번호와, 작업 파일이 HEAD 안 같은 경로의 내용과 같은지 돌려준다.
 * git status는 깨끗한 파일과 git이 모르는 파일을 구별하지 못해 blob 해시를 비교한다.
 * @returns {{commit: string|null, matchesHead: boolean}}
 */
function readToolVersion(repoRoot, toolPath = TOOL_PATH) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  let commit;
  try {
    commit = git(["rev-parse", "HEAD"]);
  } catch {
    return { commit: null, matchesHead: false };
  }
  try {
    const head = git(["rev-parse", "--verify", "--quiet", `HEAD:${toolPath}`]);
    return {
      commit,
      matchesHead: head === git(["hash-object", "--", toolPath]),
    };
  } catch {
    return { commit, matchesHead: false };
  }
}

const seqOf = (id) => Number(id.slice(id.indexOf("-") + 1));

/**
 * String(수)는 1e-6 미만·1e21 이상을 1e-7처럼 써서 parseResultCsv가 다시 읽지 못한다.
 * 자릿수는 그대로 두고 소수점만 옮겨 같은 값으로 읽히게 한다.
 */
function toPlainNumber(value) {
  const text = String(value);
  const match = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;
  const [, lead, rest = "", exponent] = match;
  const digits = lead + rest;
  const point = 1 + Number(exponent);
  return point <= 0
    ? `0.${"0".repeat(-point)}${digits}`
    : digits.padEnd(point, "0");
}

/** 번호 순으로 쓴다. 줄 순서는 order 열에 남는다 */
function toResultCsv(assignments) {
  const rows = [...assignments].sort(
    (a, b) =>
      a.wave - b.wave || seqOf(a.id) - seqOf(b.id) || (a.id < b.id ? -1 : 1),
  );
  const cell = (value) =>
    typeof value === "number" ? toPlainNumber(value) : value;
  return (
    [
      RESULT_HEADER.join(","),
      ...rows.map((row) =>
        RESULT_HEADER.map((key) => cell(row[key])).join(","),
      ),
    ].join("\n") + "\n"
  );
}

/** 파일 경로는 이름만 남긴다(지도교수·OSF에 보낼 수 있고 전체 경로에는 PC 사용자 이름이 들어간다) */
function buildRecord({ result, files, tool, createdAt }) {
  return {
    wave: result.wave,
    seed: result.seed,
    createdAt,
    tool,
    method: METHOD,
    boundaries: result.boundaries,
    strataOrder: result.strataOrder,
    start: result.start,
    counts: result.counts,
    smd: result.smd,
    files,
  };
}

function formatSummary(record, { resultPath, recordPath }) {
  const fmt = (value) => (value === null ? "계산 불가" : value.toFixed(3));
  const pair = ({ EXP, CON }) => `EXP ${EXP}, CON ${CON}`;
  const strata = (counts) =>
    Object.entries(counts)
      .map(([s, { EXP, CON }]) => `${s}층 ${EXP}/${CON}`)
      .join(", ");
  const smdLine = ({ age, hours }) => `나이 ${fmt(age)}, 시간 ${fmt(hours)}`;
  return [
    `${record.wave}차수 배정 완료(시드 ${record.seed}, 시작 ${record.start.group}: ${record.start.reason})`,
    `구간 경계: 나이 ${record.boundaries.age} 이하, 시간 ${record.boundaries.hours} 이하가 낮은 구간`,
    `층별 인원(EXP/CON): ${strata(record.counts.strata)}`,
    `층 번호별 누적(EXP/CON): ${strata(record.counts.strataCumulative)}`,
    `인원: 이번 차수 ${pair(record.counts.wave)} / 누적 ${pair(record.counts.cumulative)}`,
    `SMD(EXP−CON): 이번 차수 ${smdLine(record.smd.wave)} / 누적 ${smdLine(record.smd.cumulative)}`,
    `저장: ${resultPath}`,
    `      ${recordPath}`,
  ].join("\n");
}

const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
// 해시는 파일 바이트 그대로 계산해 Get-FileHash 같은 다른 도구 값과 맞대 볼 수 있게 한다
const fileEntry = (filePath, bytes, rows) => ({
  name: path.basename(filePath),
  sha256: sha256Hex(bytes),
  rows,
});

/**
 * 앞 차수 result.csv가 같은 폴더 record.json에 기록된 결과 그대로인지 해시로 확인한다.
 * 집단 칸 수정이나 줄째 잘림처럼 칸 검사로 못 잡는 변경도 막는다. 문제가 없으면 null.
 */
function checkPrevRecord(prevPath, bytes) {
  const recordPath = path.join(path.dirname(prevPath), RECORD_FILE);
  if (!isFile(recordPath)) return `${RECORD_FILE}이 없습니다: ${recordPath}`;
  let expected;
  try {
    expected = JSON.parse(fs.readFileSync(recordPath, "utf8")).files.result
      .sha256;
  } catch {
    expected = undefined;
  }
  if (typeof expected !== "string") {
    return `${RECORD_FILE}에서 결과 해시(files.result.sha256)를 읽지 못했습니다: ${recordPath}`;
  }
  if (expected !== sha256Hex(bytes)) {
    return `${RECORD_FILE}에 기록된 결과와 다릅니다: ${prevPath}`;
  }
  return null;
}

/**
 * 인자를 확인하고 한 차수를 배정해 result.csv와 record.json을 쓴다.
 * 문제가 있으면 아무것도 쓰지 않고, 쓰는 도중 실패하면 이번 실행이 만든 파일(덜 쓴 파일 포함)을 지운다.
 * @param {string[]} argv
 * @param {object} [deps] - 테스트에서 저장소 위치·git 확인·시각·파일 쓰기를 바꿔 넣는다
 */
function run(argv, deps = {}) {
  const {
    repoRoot = REPO_ROOT,
    readVersion = () => readToolVersion(repoRoot),
    now = () => new Date(),
    writeFile = fs.writeFileSync,
  } = deps;
  const args = parseArgs(argv);
  const input = path.resolve(args.input);
  const prev = args.prev.map((p) => path.resolve(p));
  const out = path.resolve(args.out);

  const missing = [];
  if (!isFile(input)) missing.push(`입력 파일이 없습니다: ${input}`);
  for (const p of prev) {
    if (!isFile(p)) missing.push(`앞 차수 결과 파일이 없습니다: ${p}`);
  }
  if (!fs.existsSync(out) || !fs.statSync(out).isDirectory()) {
    missing.push(`출력 폴더가 없습니다: ${out}`);
  }
  if (missing.length > 0) throw new Error(missing.join("\n"));

  // 신청 정보가 커밋되지 않도록 입출력은 모두 저장소 밖이어야 한다
  const inside = [input, ...prev, out].filter((p) => isInsideRepo(repoRoot, p));
  if (inside.length > 0) {
    throw new Error(
      `저장소 안 경로는 쓰지 않습니다(C:\\viewlens-data 같은 저장소 밖 폴더를 쓰세요): ${inside.join(", ")}`,
    );
  }

  const resultPath = path.join(out, RESULT_FILE);
  const recordPath = path.join(out, RECORD_FILE);
  const existing = [resultPath, recordPath].filter((p) => fs.existsSync(p));
  if (existing.length > 0) {
    throw new Error(
      `이미 있는 파일은 덮어쓰지 않습니다: ${existing.join(", ")}\n쓰기 전이면 지우고 정한 시드로 다시 돌리고, 이미 코드를 보냈으면 그대로 두세요.`,
    );
  }

  // 기록한 커밋 번호가 실제로 돌린 도구를 가리켜야 다시 만들 수 있다
  const version = readVersion();
  if (version.commit === null) {
    throw new Error(
      "git으로 도구 커밋 번호를 확인할 수 없어 배정하지 않았습니다. 저장소 폴더에서 git이 동작하는지 확인하세요.",
    );
  }
  if (!version.matchesHead) {
    throw new Error(
      `${TOOL_PATH}가 커밋 ${version.commit.slice(0, 7)}의 내용과 달라 배정하지 않았습니다. 고친 내용을 커밋하거나 되돌린 뒤 다시 돌리세요.`,
    );
  }

  const inputBytes = fs.readFileSync(input);
  const participants = parseAssignInput(inputBytes.toString("utf8"), args.wave);
  const prevFiles = prev.map((p) => {
    const bytes = fs.readFileSync(p);
    return {
      p,
      bytes,
      rows: parseResultCsv(bytes.toString("utf8"), path.basename(p)),
    };
  });
  // 칸 검사로 줄 번호를 먼저 알리고, 통과한 파일은 그 차수 기록과 대조한다
  const recordProblems = prevFiles
    .map((f) => checkPrevRecord(f.p, f.bytes))
    .filter((problem) => problem !== null);
  if (recordProblems.length > 0) {
    throw new Error(
      `앞 차수 결과가 그 차수 기록과 맞지 않아 배정하지 않았습니다.\n${recordProblems.join("\n")}\n앞 차수 폴더의 ${RESULT_FILE}를 같은 폴더의 ${RECORD_FILE}과 함께 원본 그대로 넣으세요.`,
    );
  }
  const result = assignWave({
    wave: args.wave,
    seed: args.seed,
    participants,
    previous: prevFiles.flatMap((f) => f.rows),
  });

  const resultText = toResultCsv(result.assignments);
  const record = buildRecord({
    result,
    createdAt: now().toISOString(),
    tool: {
      path: TOOL_PATH,
      commit: version.commit,
      sha256: sha256Hex(fs.readFileSync(__filename)),
      node: process.version,
    },
    files: {
      input: fileEntry(input, inputBytes, participants.length),
      previous: prevFiles.map((f) => ({
        ...fileEntry(f.p, f.bytes, f.rows.length),
        waves: [...new Set(f.rows.map((r) => r.wave))],
      })),
      result: fileEntry(
        resultPath,
        Buffer.from(resultText, "utf8"),
        result.assignments.length,
      ),
    },
  });

  // wx로 연 파일만 이번 실행이 만든 것이다. 이미 있던 파일은 EEXIST로 열지 못해 목록에 없다
  const created = [];
  try {
    for (const [filePath, text] of [
      [resultPath, resultText],
      [recordPath, `${JSON.stringify(record, null, 2)}\n`],
    ]) {
      const fd = fs.openSync(filePath, "wx");
      created.push(filePath);
      try {
        writeFile(fd, text);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (err) {
    // 덜 쓴 파일이나 기록 없는 결과가 남으면 덮어쓰기 금지 때문에 다시 돌릴 수도 없다
    for (const filePath of created) fs.rmSync(filePath, { force: true });
    throw err;
  }
  return { resultPath, recordPath, record };
}

if (require.main === module) {
  try {
    const { record, ...paths } = run(process.argv.slice(2));
    console.log(formatSummary(record, paths));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  GROUPS,
  parseAssignInput,
  median,
  smd,
  assignWave,
  parseArgs,
  parseResultCsv,
  isInsideRepo,
  readToolVersion,
  toResultCsv,
  buildRecord,
  formatSummary,
  run,
};
