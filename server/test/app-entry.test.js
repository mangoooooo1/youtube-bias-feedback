import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 운영과 같은 방식(node app.js)으로 진입점을 자식 프로세스로 띄워 기동·종료를 확인한다.
// 자식 프로세스는 커버리지에 잡히지 않으므로 app.js 수치는 오르지 않는다.
const APP_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "app.js",
);
const BOOT_TIMEOUT_MS = 15000;

let child;
let workDir;

afterEach(() => {
  if (child && child.exitCode === null) child.kill();
  child = undefined;
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  workDir = undefined;
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// PM2 클러스터 모드처럼 app.js를 cluster 워커로 띄우고, 워커의 종료 코드로 끝나는 주 프로세스.
// execArgv를 비우지 않으면 워커가 -e 코드를 물려받아 app.js 대신 그 코드를 다시 실행한다
const CLUSTER_PRIMARY_ARGS = [
  "-e",
  'const cluster = require("node:cluster"); cluster.setupPrimary({ exec: process.argv[1], execArgv: [] }); cluster.fork().on("exit", (code) => process.exit(code ?? 1));',
  APP_PATH,
];

// 작업 디렉터리를 빈 임시 폴더로 두어 dotenv가 개발자의 server/.env를 읽지 않게 하고,
// 부모 프로세스의 환경 변수(운영 키·경로 등)도 넘기지 않는다.
function startApp(env, args = [APP_PATH]) {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "viewlens-app-entry-"));
  env = typeof env === "function" ? env(workDir) : env;
  child = spawn(process.execPath, args, {
    cwd: workDir,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      NODE_ENV: "test",
      DD_TRACE_ENABLED: "false",
      ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  // exit 뒤에도 출력이 남아 있을 수 있어, 출력까지 다 받은 시점은 close로 안다
  const closed = new Promise((resolve) => child.once("close", resolve));
  return { output: () => output, exited, closed };
}

// 거부해야 할 설정에서도 서버가 뜨면 끝나기를 기다리다 시간 초과로만 실패하므로,
// 프로세스가 끝나거나 포트를 열 때까지만 기다린다
async function waitForExitOrListen(proc) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (child.exitCode === null && !proc.output().includes("Server running")) {
    if (Date.now() > deadline) {
      throw new Error(`종료도 기동도 없이 시간 초과:\n${proc.output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (child.exitCode !== null) await proc.closed;
}

// 떠 있는 서버는 DB 파일 잠금이 풀린 뒤 폴더를 지우도록 종료까지 기다린다
async function stopApp(proc) {
  if (child.exitCode === null) child.kill();
  await proc.exited;
}

async function waitFor(condition, proc) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (!condition()) {
    if (child.exitCode !== null) {
      throw new Error(
        `기동 중 종료됨(code ${child.exitCode}):\n${proc.output()}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(`기동 시간 초과:\n${proc.output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("app.js 진입점", () => {
  it(
    "빈 DB로 기동해 스키마를 만들고 지정한 포트의 루프백에서 /health에 응답한다",
    async () => {
      const port = await freePort();
      // DB 파일은 작업 폴더 안에 두어 afterEach에서 함께 지운다
      const proc = startApp((dir) => ({
        DB_ENCRYPTION_KEY: "vitest-app-entry-only",
        DB_PATH: path.join(dir, "app-entry.db"),
        PORT: String(port),
      }));

      try {
        await waitFor(
          () => proc.output().includes(`Server running on port ${port}`),
          proc,
        );

        const res = await fetch(`http://127.0.0.1:${port}/health`);
        expect(res.status).toBe(200);
        expect((await res.json()).data).toMatchObject({
          status: "healthy",
          db: "ok",
        });
      } finally {
        // DB 파일 잠금이 풀린 뒤 폴더를 지우도록 종료를 기다린다
        child.kill();
        await proc.exited;
      }
    },
    BOOT_TIMEOUT_MS + 5000,
  );

  it(
    "DB_ENCRYPTION_KEY가 없으면 포트를 열지 않고 0이 아닌 종료 코드로 끝난다",
    async () => {
      const port = await freePort();
      const proc = startApp({ PORT: String(port) });

      const code = await proc.exited;

      expect(code).not.toBe(0);
      expect(proc.output()).toContain(
        "DB_ENCRYPTION_KEY 환경변수가 필요합니다.",
      );
      expect(proc.output()).not.toContain("Server running");
    },
    BOOT_TIMEOUT_MS + 5000,
  );

  it(
    "운영 설정에서 PARTICIPANT_TOKEN_SECRET이 비면 포트를 열지 않고 오류 감시가 잡는 줄을 남기고 끝난다",
    async () => {
      const port = await freePort();
      const proc = startApp((dir) => ({
        NODE_ENV: "production",
        DB_ENCRYPTION_KEY: "vitest-app-entry-only",
        DB_PATH: path.join(dir, "app-entry.db"),
        PORT: String(port),
      }));

      try {
        await waitForExitOrListen(proc);

        expect(proc.output()).not.toContain("Server running");
        expect(child.exitCode).toBeGreaterThan(0);
        expect(proc.output()).toMatch(/^\[Error\] .*PARTICIPANT_TOKEN_SECRET/m);
      } finally {
        await stopApp(proc);
      }
    },
    BOOT_TIMEOUT_MS + 5000,
  );

  it(
    "NODE_ENV가 없으면 포트를 열지 않고 오류 감시가 잡는 줄을 남기고 끝난다",
    async () => {
      const port = await freePort();
      // 토큰 비밀값까지 넣어 NODE_ENV 하나만 빠진 설정으로 띄운다
      const proc = startApp((dir) => ({
        NODE_ENV: undefined,
        DB_ENCRYPTION_KEY: "vitest-app-entry-only",
        PARTICIPANT_TOKEN_SECRET: "vitest-app-entry-only",
        DB_PATH: path.join(dir, "app-entry.db"),
        PORT: String(port),
      }));

      try {
        await waitForExitOrListen(proc);

        expect(proc.output()).not.toContain("Server running");
        expect(child.exitCode).toBeGreaterThan(0);
        expect(proc.output()).toMatch(/^\[Error\] .*NODE_ENV/m);
      } finally {
        await stopApp(proc);
      }
    },
    BOOT_TIMEOUT_MS + 5000,
  );

  it(
    "운영 설정에서 토큰 비밀값이 있어도 DB_ENCRYPTION_KEY가 비면 포트를 열지 않고 끝난다",
    async () => {
      const port = await freePort();
      const proc = startApp((dir) => ({
        NODE_ENV: "production",
        PARTICIPANT_TOKEN_SECRET: "vitest-app-entry-only",
        DB_PATH: path.join(dir, "app-entry.db"),
        PORT: String(port),
      }));

      try {
        await waitForExitOrListen(proc);

        expect(proc.output()).not.toContain("Server running");
        expect(child.exitCode).toBeGreaterThan(0);
        expect(proc.output()).toContain(
          "DB_ENCRYPTION_KEY 환경변수가 필요합니다.",
        );
      } finally {
        await stopApp(proc);
      }
    },
    BOOT_TIMEOUT_MS + 5000,
  );

  // 이 검사가 없으면 같은 설정으로 포트를 연다(첫 테스트와 같은 값)
  it(
    "cluster 워커로 띄우면 다른 값이 맞아도 포트를 열지 않고 기동 중단 줄을 출력하고 끝난다",
    async () => {
      const port = await freePort();
      const proc = startApp(
        (dir) => ({
          DB_ENCRYPTION_KEY: "vitest-app-entry-only",
          DB_PATH: path.join(dir, "app-entry.db"),
          PORT: String(port),
        }),
        CLUSTER_PRIMARY_ARGS,
      );

      try {
        await waitForExitOrListen(proc);

        expect(proc.output()).not.toContain("Server running");
        expect(child.exitCode).toBeGreaterThan(0);
        expect(proc.output()).toMatch(/^\[Error\] 기동 중단: .*클러스터 모드/m);
      } finally {
        await stopApp(proc);
      }
    },
    BOOT_TIMEOUT_MS + 5000,
  );
});
