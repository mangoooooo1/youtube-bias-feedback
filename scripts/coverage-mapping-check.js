const fs = require("fs");
const path = require("path");

// 커버리지 줄 매핑 오류를 감시한다. 둘 중 하나라도 해당하는 파일을 센다.
// - 한 문장이라도 실행된 파일인데 `module.exports =` 줄이 0회: 줄이 밀렸다(파일이 불리면 그 줄은 반드시 실행된다)
// - 같은 시작 위치(줄:칸)의 문장이 둘 이상: 프로젝트마다 다르게 맞춘 결과가 합쳐졌다
// 기준값보다 많으면 ::warning만 남기고, CI를 실패시키지 않는다.
// 사용: node scripts/coverage-mapping-check.js [coverage-final.json 경로]
const ROOT = path.join(__dirname, "..");
const finalPath =
  process.argv[2] || path.join(ROOT, "coverage", "coverage-final.json");

// 허용하는 파일 수. 서버 테스트를 Node가 직접 실행하도록 나눈 뒤로 0개다
const BASELINE = 0;

const EXPORTS_LINE = /^\s*module\.exports\s*=/;

function report(lines) {
  const text = lines.join("\n");
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  }
}

// 그 줄에서 시작하는 문장의 실행 횟수 중 최댓값(istanbul 줄 커버리지와 같은 방식). 문장이 없으면 null
function lineHits(cov, line) {
  let hits = null;
  for (const [id, loc] of Object.entries(cov.statementMap)) {
    if (loc.start.line === line) hits = Math.max(hits ?? 0, cov.s[id]);
  }
  return hits;
}

function zeroExportLines(file, cov) {
  // 파일 전체가 0%면(자식 프로세스로만 띄우는 app.js 등) 매핑과 무관하다
  if (!Object.values(cov.s).some((n) => n > 0)) return [];
  let source;
  try {
    source = fs.readFileSync(file, "utf8").split(/\r?\n/);
  } catch {
    return [];
  }
  const lines = [];
  source.forEach((text, i) => {
    if (EXPORTS_LINE.test(text) && lineHits(cov, i + 1) === 0) {
      lines.push(i + 1);
    }
  });
  return lines;
}

function duplicateStarts(cov) {
  const counts = new Map();
  for (const { start } of Object.values(cov.statementMap)) {
    const key = `${start.line}:${start.column}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts].filter(([, n]) => n > 1).map(([key]) => key);
}

function findMappingErrors(final) {
  const errors = [];
  for (const [file, cov] of Object.entries(final)) {
    const zeroLines = zeroExportLines(file, cov);
    const dupStarts = duplicateStarts(cov);
    if (zeroLines.length > 0 || dupStarts.length > 0) {
      errors.push({
        file: path.relative(ROOT, file).split(path.sep).join("/"),
        zeroLines,
        dupStarts,
      });
    }
  }
  return errors.sort((a, b) => a.file.localeCompare(b.file));
}

if (!fs.existsSync(finalPath)) {
  // 테스트가 실패하면 vitest가 리포트를 만들지 않는다. 이때도 CI를 실패시키지 않고, 건너뛴 사실을 요약에 남긴다
  report([
    "## 커버리지 줄 매핑 점검",
    "",
    `커버리지 상세 파일이 없어 점검을 건너뜁니다: ${finalPath}`,
  ]);
  process.exit(0);
}

const errors = findMappingErrors(
  JSON.parse(fs.readFileSync(finalPath, "utf8")),
);

report([
  "## 커버리지 줄 매핑 점검",
  "",
  `줄 매핑이 틀린 파일: **${errors.length}개** (기준값 ${BASELINE}개)`,
  "",
  "- `module.exports =` 0회: 실행된 파일인데 이 줄이 0회로 찍힘(줄이 밀림)",
  "- 시작 위치 겹침: 같은 줄:칸에서 시작하는 문장이 둘 이상(다르게 맞춘 결과가 합쳐짐)",
  "",
  ...(errors.length > 0
    ? [
        "| 파일 | `module.exports =` 0회 줄 | 시작 위치 겹침 |",
        "|---|---|---|",
        ...errors.map(
          (e) =>
            `| ${e.file} | ${e.zeroLines.join(", ") || "-"} | ${e.dupStarts.join(", ") || "-"} |`,
        ),
      ]
    : []),
]);

if (errors.length > BASELINE) {
  console.log(
    `::warning title=커버리지 줄 매핑::줄 매핑이 틀린 파일이 ${errors.length}개로 기준값 ${BASELINE}개보다 많습니다: ${errors.map((e) => e.file).join(", ")}`,
  );
}
