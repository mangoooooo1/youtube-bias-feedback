import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, coverageConfigDefaults } from "vitest/config";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// server/ 아래 소스 파일인지(테스트·node_modules 제외)
function isServerSource(id) {
  const rel = path.relative(ROOT, id.split("?")[0]).split(path.sep).join("/");
  return (
    rel.startsWith("server/") &&
    !rel.startsWith("server/test/") &&
    !rel.startsWith("server/node_modules/")
  );
}

// 확장 테스트는 서버 파일을 require(Node)로만 부른다. Vite가 읽지 못하게 막으면 coverage-v8이
// 원본을 그대로 읽어, 서버 프로젝트와 같은 기준으로 줄을 맞춘다(막지 않으면 두 결과가 중복 합산된다).
const nodeOnlyServerSource = {
  name: "node-only-server-source",
  enforce: "pre",
  load(id) {
    if (isServerSource(id)) {
      throw new Error(`확장 테스트는 서버 파일을 require로만 부른다: ${id}`);
    }
  },
};

export default defineConfig({
  test: {
    environment: "node",
    // SQLCipher DB는 열 때마다 키 유도로 약 160ms가 든다. 병렬 실행 때 겹치면 기본 5초를 넘겨 무작위로 실패해 늘린다
    testTimeout: 20000,
    // 서버 테스트는 Vite 변환 없이 Node가 직접 실행해 커버리지가 원본 기준으로 줄을 센다.
    // 확장 테스트는 vi.resetModules가 필요해 Vite 실행을 유지한다. coverage는 여기 한 곳에서 둘을 합친다.
    projects: [
      {
        extends: true,
        plugins: [nodeOnlyServerSource],
        test: {
          name: "extension",
          include: ["extension/test/**/*.test.js"],
        },
      },
      {
        extends: true,
        test: {
          name: "server",
          include: ["server/test/**/*.test.js"],
          // 이 설정에서는 vi.resetModules·vi.mock을 쓸 수 없다(모킹 훅도 끈다)
          experimental: { viteModuleRunner: false, nodeLoader: false },
        },
      },
    ],
    coverage: {
      provider: "v8",
      all: true,
      include: ["extension/**/*.js", "server/**/*.js"],
      exclude: [
        ...coverageConfigDefaults.exclude,
        "extension/test/**",
        "server/test/**",
        "extension/config.js",
        "extension/config.example.js",
        // 배포 zip에서 빠지는 개발용 디자인 도구(release-extension.yml의 --exclude "studio/*")
        "extension/studio/**",
        // 연구자가 필요할 때 수동으로 한 번씩 돌리는 분석 스크립트
        // 프로덕션 파이프라인(cron)에서 호출되지 않아 자동 테스트 대상이 아니다.
        "server/scripts/compute-referrer-composition-trend.js",
        "server/scripts/compute-feedback-engagement-correlation.js",
        "server/scripts/select-interview-candidates.js",
      ],
      // json(coverage-final.json)은 줄 매핑 점검(scripts/coverage-mapping-check.js)이 읽는다
      reporter: ["text", "json-summary", "json", "html"],
      // 실측치보다 2%p 낮게(소수점 버림) 잡은 회귀 방지용 바닥선. 전역은 2026-10-19 실측(88.67/86.92/89.23/89.35) 기준.
      // 로컬·CI 수치는 .gitattributes(eol=lf) 적용 후 같다. 폴더·파일별 값은 그 범위 파일들을 합친 수치로 검사한다.
      // "이 정도는 유지하자"는 최소선이지 목표치가 아니다. 값을 낮추는 수정은 지양.
      thresholds: {
        statements: 86,
        branches: 84,
        functions: 87,
        lines: 87,
        "server/routes/**": {
          statements: 91,
          branches: 89,
          functions: 96,
          lines: 91,
        },
        "server/pipeline/**": {
          statements: 94,
          branches: 91,
          functions: 96,
          lines: 96,
        },
        // server 바로 아래 파일 — app.js는 자식 프로세스로 기동만 검증해 0%로 잡힌다. 2026-10-20 실측 83.64/80.85/84.21/82.69
        "server/*.js": {
          statements: 81,
          branches: 78,
          functions: 82,
          lines: 80,
        },
        // 운영 CLI — main()·인자 처리는 로컬 실행으로 확인한다. 2026-10-20 실측 81.25/84.12/91.07/80.06
        "server/scripts/**": {
          statements: 79,
          branches: 82,
          functions: 89,
          lines: 78,
        },
        "extension/popup/**": {
          statements: 84,
          branches: 79,
          functions: 79,
          lines: 86,
        },
        "extension/content.js": {
          statements: 92,
          branches: 85,
          functions: 92,
          lines: 95,
        },
      },
    },
  },
});
