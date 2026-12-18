// server/deploy/의 서버 설정 사본이 저장소와 맞는지, 공개 저장소에 두면 안 되는 값이 없는지 본다
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const REPO = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DEPLOY = path.join(REPO, "server", "deploy");
// 서버에서 저장소를 둔 경로(배포 워크플로의 rsync 대상)
const SERVER_REPO = "/home/ubuntu/youtube-bias-feedback";
const PM2_LOG_DIR = "/home/ubuntu/.pm2/logs";

const read = (name) => readFileSync(path.join(DEPLOY, name), "utf8");

// 주석과 빈 줄을 뺀 crontab 작업 줄
function cronJobs() {
  return read("crontab.example")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
}

// 작업 줄이 실행하는 스크립트의 저장소 안 경로
function cronScript(line) {
  const m =
    line.match(new RegExp(`${SERVER_REPO}/(server/\\S+\\.(?:sh|js))`)) ??
    line.match(/\bnode\s+(?:--\S+\s+)*(server\/\S+\.js)/);
  return m ? m[1] : null;
}

describe("server/deploy 설정 사본", () => {
  it("crontab 예시의 작업마다 실행하는 스크립트가 저장소에 있다", () => {
    const jobs = cronJobs();
    expect(jobs.length).toBeGreaterThan(0);
    for (const line of jobs) {
      const script = cronScript(line);
      expect(script, line).not.toBeNull();
      expect(existsSync(path.join(REPO, script)), script).toBe(true);
    }
  });

  it("crontab 예시에는 실제 일정 대신 자리표시자만 둔다", () => {
    for (const line of cronJobs()) {
      expect(line.startsWith("<일정> "), line).toBe(true);
    }
  });

  it("PM2 설정은 fork 모드 프로세스 하나로 app.js를 띄우고, 이름이 배포 워크플로·Datadog 로그 경로와 같다", () => {
    const { apps } = require(path.join(DEPLOY, "ecosystem.config.cjs"));
    expect(apps).toHaveLength(1);
    const [app] = apps;
    expect(app).toMatchObject({ exec_mode: "fork", instances: 1 });
    expect(app.cwd.startsWith(`${SERVER_REPO}/`)).toBe(true);
    expect(
      path.posix.join(path.posix.relative(SERVER_REPO, app.cwd), app.script),
    ).toBe("server/app.js");

    const workflow = readFileSync(
      path.join(REPO, ".github", "workflows", "deploy-server.yml"),
      "utf8",
    );
    expect(workflow).toMatch(
      new RegExp(`^\\s*pm2 restart ${app.name}\\s*$`, "m"),
    );
    expect(workflow).toContain(
      `ERROR_LOG_PATH=${PM2_LOG_DIR}/${app.name}-error.log`,
    );
    const agent = read("datadog-agent-pm2.yaml");
    expect(agent).toContain(`path: ${PM2_LOG_DIR}/${app.name}-error.log`);
    expect(agent).toContain(`path: ${PM2_LOG_DIR}/${app.name}-out.log`);
  });

  it("배포는 server/.env에 처음 쓰기 전에 권한을 600으로 만든다", () => {
    const workflow = readFileSync(
      path.join(REPO, ".github", "workflows", "deploy-server.yml"),
      "utf8",
    );
    const chmod = workflow.search(
      /^\s*touch server\/\.env && chmod 600 server\/\.env\s*$/m,
    );
    const firstWrite = workflow.search(/>>?\s*server\/\.env\b/);
    expect(chmod).toBeGreaterThan(-1);
    expect(firstWrite).toBeGreaterThan(chmod);
  });

  it("nginx 사본은 모든 server 블록을 쿼리 없는 noquery 형식으로 기록한다", () => {
    const format = read("nginx-noquery-log.conf.example")
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(format).toMatch(/^log_format noquery '/m);
    // 요청 줄 전체·원래 주소·쿼리 변수는 쿼리를, Referer는 다른 주소와 그 쿼리를 담는다
    expect(format).not.toMatch(
      /\$(?:request|request_uri|args|query_string|arg_\w+|http_referer)\b/,
    );

    const site = read("nginx.conf.example");
    const servers = site.split(/^server\s*\{/m).slice(1);
    expect(servers.length).toBeGreaterThan(0);
    for (const block of servers) {
      expect(block).toMatch(/^\s*access_log \S+ noquery;/m);
    }
  });

  it("핑 주소·API 키·IP 주소·실제 도메인을 적지 않는다", () => {
    for (const name of readdirSync(DEPLOY)) {
      const text = read(name);
      expect(text, name).not.toMatch(/hc-ping\.com/i);
      expect(text, name).not.toMatch(/api[_-]?key/i);
      const ips = text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];
      expect(
        ips.filter((ip) => ip !== "127.0.0.1"),
        name,
      ).toEqual([]);
    }

    const nginx = read("nginx.conf.example");
    const hosts = [
      ...nginx.matchAll(
        /server_name\s+([^;]+);|\$host\s*=\s*([^\s)]+)|letsencrypt\/live\/([^/\s]+)\//g,
      ),
    ].map((m) => (m[1] ?? m[2] ?? m[3]).trim());
    expect(hosts.length).toBeGreaterThan(0);
    expect([...new Set(hosts)]).toEqual(["example.com"]);
  });
});
