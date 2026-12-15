const fs = require("fs");
const path = require("path");

// 커버리지 줄 매핑 오류를 감시한다. 한 문장이라도 실행된 파일인데 `module.exports =` 줄이
// 0회로 찍혔으면 줄이 밀린 것으로 센다(파일이 불리면 그 줄은 반드시 실행된다).
// 기준값보다 많으면 ::warning만 남기고, CI를 실패시키지 않는다.
// 사용: node scripts/coverage-mapping-check.js [coverage-final.json 경로]
const ROOT = path.join(__dirname, "..");
const finalPath =
  process.argv[2] || path.join(ROOT, "coverage", "coverage-final.json");

// 서버를 Node 경로로 불러와 줄이 밀리는 파일 수(server/monitoring/llm-metrics.js)
const BASELINE = 1;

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

function findMappingErrors(final) {
  const errors = [];
  for (const [file, cov] of Object.entries(final)) {
    // 파일 전체가 0%면(자식 프로세스로만 띄우는 app.js 등) 매핑과 무관하다
    if (!Object.values(cov.s).some((n) => n > 0)) continue;
    let source;
    try {
      source = fs.readFileSync(file, "utf8").split(/\r?\n/);
    } catch {
      continue;
    }
    const zeroLines = [];
    source.forEach((text, i) => {
      if (EXPORTS_LINE.test(text) && lineHits(cov, i + 1) === 0) {
        zeroLines.push(i + 1);
      }
    });
    if (zeroLines.length > 0) {
      errors.push({
        file: path.relative(ROOT, file).split(path.sep).join("/"),
        lines: zeroLines,
      });
    }
  }
  return errors.sort((a, b) => a.file.localeCompare(b.file));
}

if (!fs.existsSync(finalPath)) {
  // 테스트가 중간에 멈춰 리포트가 없어도 이 단계 때문에 CI가 실패하지 않게 한다
  console.log(`커버리지 상세 파일이 없습니다: ${finalPath}`);
  process.exit(0);
}

const errors = findMappingErrors(
  JSON.parse(fs.readFileSync(finalPath, "utf8")),
);

report([
  "## 커버리지 줄 매핑 점검",
  "",
  `실행된 파일인데 \`module.exports =\` 줄이 0회로 찍힌 파일: **${errors.length}개** (기준값 ${BASELINE}개)`,
  "",
  ...(errors.length > 0
    ? [
        "| 파일 | 0회로 찍힌 줄 |",
        "|---|---|",
        ...errors.map((e) => `| ${e.file} | ${e.lines.join(", ")} |`),
      ]
    : []),
]);

if (errors.length > BASELINE) {
  console.log(
    `::warning title=커버리지 줄 매핑::줄이 밀린 파일이 ${errors.length}개로 기준값 ${BASELINE}개보다 많습니다: ${errors.map((e) => e.file).join(", ")}`,
  );
}
