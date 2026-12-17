import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from "vitest";
import request from "supertest";
import express from "express";
import Database from "better-sqlite3-multiple-ciphers";
import {
  success,
  fail,
  ERROR_CODES,
  errorHandler,
} from "../../middleware/responseHandler.js";
import {
  registerParticipant,
  validateParticipantCode,
} from "../../routes/participants-store.js";
import { normalizeParticipantCode } from "../../routes/participant-code.js";

// participants.js도 sessions.js와 동일한 이유(모듈 최상단에서 실제 DB 싱글턴을 열고,
// 네이티브 모듈이 vi.mock을 우회함, server/test/routes/sessions.wiring.test.js 참고)로 그대로
// import할 수 없다. 실제 라우트가 호출하는 함수(registerParticipant/validateParticipantCode)를
// 그대로 가져와 동일하게 조립한 테스트 전용 라우터로 검증한다.
// 이 파일은 그 함수들의 분기를 촘촘하게 도는 데 집중
// participants.js 자체(배선)를 그대로 로드해 검증하는 테스트는 participants.wiring.test.js에 있다.
const db = new Database(":memory:");
db.exec(`
  CREATE TABLE participants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    anonymousId TEXT NOT NULL UNIQUE,
    participantCode TEXT,
    group_code TEXT NOT NULL,
    installDate TEXT NOT NULL
  );
  CREATE TABLE issued_codes (
    code TEXT PRIMARY KEY,
    group_code TEXT NOT NULL
  );
`);

afterAll(() => {
  db.close();
});

function buildTestRouter() {
  const router = express.Router();

  router.post("/", (req, res, next) => {
    let result;
    try {
      result = registerParticipant(db, req.body);
    } catch (err) {
      return next(err);
    }
    switch (result.status) {
      case "missing_field":
        return fail(
          res,
          400,
          ERROR_CODES.MISSING_REQUIRED_FIELD,
          `${result.field} 필드가 올바르지 않습니다.`,
          result.field,
        );
      case "invalid_install_date":
        return fail(
          res,
          400,
          ERROR_CODES.INVALID_FIELD_VALUE,
          "installDate 필드가 올바르지 않습니다.",
          "installDate",
        );
      case "missing_participant_code":
        return fail(
          res,
          400,
          ERROR_CODES.MISSING_REQUIRED_FIELD,
          "참여 코드가 필요합니다.",
          "participantCode",
        );
      case "invalid_participant_code":
        return fail(
          res,
          400,
          ERROR_CODES.INVALID_FIELD_VALUE,
          "발급되지 않은 참여 코드입니다.",
          "participantCode",
        );
      default:
        return success(res);
    }
  });

  router.get("/validate", (req, res) => {
    const code = normalizeParticipantCode(req.query.code);
    if (!code) {
      return fail(
        res,
        400,
        ERROR_CODES.MISSING_REQUIRED_FIELD,
        "code 파라미터가 필요합니다.",
        "code",
      );
    }
    return success(res, validateParticipantCode(db, code));
  });

  return router;
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/participants", buildTestRouter());
  app.use(errorHandler);
  return app;
}

const app = buildApp();

function seedIssuedCode(code, group_code) {
  db.prepare("INSERT INTO issued_codes (code, group_code) VALUES (?, ?)").run(
    code,
    group_code,
  );
}

// 연구자 확인용 코드도 발급 명단에 TEST 그룹으로 넣는다
const TEST_CODE = "VL-TCN3";
const seedTestCode = () => seedIssuedCode(TEST_CODE, "TEST-CON");

beforeEach(() => {
  db.exec("DELETE FROM participants");
  db.exec("DELETE FROM issued_codes");
});

describe("POST /api/participants", () => {
  // 새 등록은 서버 시각 기준 범위의 설치일만 받아, 고정 설치일 직후로 서버 시각을 맞춘다
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-13T01:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("발급 코드 명단이 비어 있어도 코드 없이는 등록되지 않는다", async () => {
    const res = await request(app).post("/api/participants").send({
      anonymousId: "a1",
      group_code: "EXP",
      installDate: "2026-08-13T00:00:00Z",
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: "MISSING_REQUIRED_FIELD",
      detail: "participantCode",
    });
  });

  it("발급 코드 명단이 비어 있으면 클라이언트가 주장한 그룹으로 등록하지 않는다", async () => {
    const res = await request(app).post("/api/participants").send({
      anonymousId: "a1",
      group_code: "EXP",
      installDate: "2026-08-13T00:00:00Z",
      participantCode: "VL-K7M2",
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_FIELD_VALUE");
    expect(db.prepare("SELECT COUNT(*) AS c FROM participants").get().c).toBe(
      0,
    );
  });

  it("글자 그대로의 TEST 코드는 명단에 없으면 등록되지 않는다", async () => {
    const res = await request(app).post("/api/participants").send({
      anonymousId: "a1",
      group_code: "TEST-CON",
      installDate: "2026-08-13T00:00:00Z",
      participantCode: "TEST-CON",
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: "INVALID_FIELD_VALUE",
      detail: "participantCode",
    });
    expect(db.prepare("SELECT COUNT(*) AS c FROM participants").get().c).toBe(
      0,
    );
  });

  it.each(["anonymousId", "group_code", "installDate"])(
    "%s가 없으면 400을 반환하고 저장하지 않는다",
    async (field) => {
      const payload = {
        anonymousId: "a1",
        group_code: "EXP",
        installDate: "2026-08-13T00:00:00Z",
      };
      delete payload[field];

      const res = await request(app).post("/api/participants").send(payload);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: "MISSING_REQUIRED_FIELD",
        detail: field,
      });
      expect(db.prepare("SELECT COUNT(*) AS c FROM participants").get().c).toBe(
        0,
      );
    },
  );

  it("installDate가 파싱 불가능하면 400을 반환한다", async () => {
    const res = await request(app).post("/api/participants").send({
      anonymousId: "a1",
      group_code: "EXP",
      installDate: "not-a-date",
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_FIELD_VALUE");
  });

  it.each([
    ["시간대 없음", "2026-09-01T00:00:00"],
    ["날짜만", "2026-09-01"],
    ["비 ISO 형식", "Sep 1 2026"],
    ["없는 날짜", "2026-02-30T00:00:00Z"],
    ["24시", "2026-09-01T24:00:00Z"],
    ["소문자 t/z", "2026-09-01t00:00:00z"],
    ["초 없음", "2026-09-01T00:00Z"],
    ["콜론 없는 오프셋", "2026-09-01T00:00:00+0900"],
  ])(
    "installDate가 %s(%s)이면 400을 반환하고 저장하지 않는다",
    async (_label, installDate) => {
      seedTestCode();
      const res = await request(app).post("/api/participants").send({
        anonymousId: "a1",
        group_code: "TEST-CON",
        installDate,
        participantCode: TEST_CODE,
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: "INVALID_FIELD_VALUE",
        detail: "installDate",
      });
      expect(db.prepare("SELECT COUNT(*) AS c FROM participants").get().c).toBe(
        0,
      );
    },
  );

  it.each([
    ["Z", "2026-09-01T00:00:00Z", "2026-09-01T00:00:00.000Z"],
    ["+09:00", "2026-09-01T09:00:00+09:00", "2026-09-01T00:00:00.000Z"],
    ["-05:00", "2026-08-31T19:00:00.5-05:00", "2026-09-01T00:00:00.500Z"],
  ])(
    "installDate가 %s 형식이면 같은 순간의 UTC ISO로 정규화해 저장한다",
    async (_label, installDate, expected) => {
      vi.setSystemTime(new Date("2026-09-01T04:00:00Z"));
      seedTestCode();
      const res = await request(app).post("/api/participants").send({
        anonymousId: "a1",
        group_code: "TEST-CON",
        installDate,
        participantCode: TEST_CODE,
      });
      expect(res.status).toBe(200);
      expect(
        db
          .prepare("SELECT installDate FROM participants WHERE anonymousId = ?")
          .get("a1").installDate,
      ).toBe(expected);
    },
  );

  it("확장이 보내는 toISOString 형식은 입력 그대로 저장한다", async () => {
    vi.setSystemTime(new Date("2026-09-01T04:00:00Z"));
    const installDate = new Date(
      Date.UTC(2026, 8, 1, 3, 4, 5, 678),
    ).toISOString();
    seedTestCode();
    const res = await request(app).post("/api/participants").send({
      anonymousId: "a1",
      group_code: "TEST-CON",
      installDate,
      participantCode: TEST_CODE,
    });
    expect(res.status).toBe(200);
    expect(
      db
        .prepare("SELECT installDate FROM participants WHERE anonymousId = ?")
        .get("a1").installDate,
    ).toBe(installDate);
  });

  it("참여 코드 없이 등록된 옛 행은 발급 코드를 보내도 재동기화되지 않는다", async () => {
    db.prepare(
      "INSERT INTO participants (anonymousId, group_code, installDate) VALUES (?, ?, ?)",
    ).run("a1", "EXP", "2026-08-13T00:00:00Z");
    seedIssuedCode("REAL-CODE", "CON");

    // 등록 때 코드가 없어 같은 코드인지 확인할 수 없다
    const res = await request(app).post("/api/participants").send({
      anonymousId: "a1",
      group_code: "EXP",
      installDate: "2026-08-13T00:00:00Z",
      participantCode: "REAL-CODE",
    });
    expect(res.status).toBe(400);
    expect(db.prepare("SELECT COUNT(*) AS c FROM participants").get().c).toBe(
      1,
    );
  });

  describe("발급 코드 명단이 있을 때", () => {
    beforeEach(() => {
      seedIssuedCode("REAL-CODE", "CON");
    });

    it("participantCode가 없으면 400을 반환한다", async () => {
      const res = await request(app).post("/api/participants").send({
        anonymousId: "a1",
        group_code: "EXP",
        installDate: "2026-08-13T00:00:00Z",
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: "MISSING_REQUIRED_FIELD",
        detail: "participantCode",
      });
    });

    it("발급되지 않은 participantCode면 400을 반환한다", async () => {
      const res = await request(app).post("/api/participants").send({
        anonymousId: "a1",
        group_code: "EXP",
        installDate: "2026-08-13T00:00:00Z",
        participantCode: "UNKNOWN-CODE",
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: "INVALID_FIELD_VALUE",
        detail: "participantCode",
      });
    });

    it("발급된 participantCode면, 클라이언트가 보낸 group_code가 아니라 명단의 그룹으로 저장된다", async () => {
      const res = await request(app).post("/api/participants").send({
        anonymousId: "a1",
        group_code: "EXP", // 클라이언트가 다른 그룹을 주장해도
        installDate: "2026-08-13T00:00:00Z",
        participantCode: "REAL-CODE", // 명단에는 CON으로 등록돼 있음
      });
      expect(res.status).toBe(200);

      const row = db
        .prepare("SELECT * FROM participants WHERE anonymousId = ?")
        .get("a1");
      expect(row.group_code).toBe("CON"); // 명단이 권위
    });

    it("연구자 확인용 코드는 클라이언트가 보낸 집단이 아니라 명단의 TEST 그룹으로 저장된다", async () => {
      seedIssuedCode("VL-TEX2", "TEST-EXP");
      const res = await request(app).post("/api/participants").send({
        anonymousId: "a1",
        group_code: "EXP",
        installDate: "2026-08-13T00:00:00Z",
        participantCode: "VL-TEX2",
      });
      expect(res.status).toBe(200);

      const row = db
        .prepare("SELECT * FROM participants WHERE anonymousId = ?")
        .get("a1");
      expect(row.group_code).toBe("TEST-EXP");
    });

    it("소문자로 보낸 participantCode도 등록된다 — GET /validate와 동일하게 정규화(회귀)", async () => {
      const res = await request(app).post("/api/participants").send({
        anonymousId: "a1",
        group_code: "EXP",
        installDate: "2026-08-13T00:00:00Z",
        participantCode: "real-code", // 명단에는 대문자 REAL-CODE/CON으로 등록돼 있음
      });
      expect(res.status).toBe(200);

      const row = db
        .prepare("SELECT * FROM participants WHERE anonymousId = ?")
        .get("a1");
      expect(row.group_code).toBe("CON"); // 명단이 권위
      expect(row.participantCode).toBe("REAL-CODE"); // 정규화된 값으로 저장
    });
  });
});

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// 서버 시각 기준으로 offsetMs만큼 떨어진 설치일
function installDateFromNow(offsetMs) {
  return new Date(Date.now() + offsetMs).toISOString();
}

function register(body) {
  return request(app).post("/api/participants").send(body);
}

function participantRow(anonymousId) {
  return db
    .prepare(
      "SELECT participantCode, group_code, installDate FROM participants WHERE anonymousId = ?",
    )
    .get(anonymousId);
}

function participantCount() {
  return db.prepare("SELECT COUNT(*) AS c FROM participants").get().c;
}

describe("POST /api/participants — 이미 등록된 ID로 다시 등록", () => {
  const REGISTERED = {
    participantCode: "REAL-CODE",
    group_code: "CON",
    installDate: "2026-08-13T00:00:00.000Z",
  };

  beforeEach(() => {
    seedIssuedCode("REAL-CODE", "CON");
    seedIssuedCode("OTHER-CODE", "EXP");
    db.prepare(
      "INSERT INTO participants (anonymousId, participantCode, group_code, installDate) VALUES (?, ?, ?, ?)",
    ).run(
      "a1",
      REGISTERED.participantCode,
      REGISTERED.group_code,
      REGISTERED.installDate,
    );
  });

  it.each([
    ["코드를 비우고", undefined],
    ["명단에 없는 코드로", "UNKNOWN-CODE"],
    ["등록 때와 다른 발급 코드로", "OTHER-CODE"],
  ])(
    "%s 보내면 400이고 등록 정보가 바뀌지 않는다",
    async (_label, participantCode) => {
      const res = await register({
        anonymousId: "a1",
        group_code: "CON",
        installDate: REGISTERED.installDate,
        participantCode,
      });
      expect(res.status).toBe(400);
      expect(participantRow("a1")).toEqual(REGISTERED);
    },
  );

  it("TEST-EXP 코드로 등록한 ID를 TEST-CON 코드로 다시 등록하면 400이고 서버의 집단·설치일은 처음 값 그대로다", async () => {
    seedIssuedCode("VL-TEX2", "TEST-EXP");
    seedTestCode();
    const first = {
      anonymousId: "t1",
      group_code: "TEST-EXP",
      installDate: installDateFromNow(-HOUR_MS),
      participantCode: "VL-TEX2",
    };
    expect((await register(first)).status).toBe(200);

    const res = await register({
      anonymousId: "t1",
      group_code: "TEST-CON",
      installDate: installDateFromNow(0),
      participantCode: TEST_CODE,
    });
    expect(res.status).toBe(400);
    expect(participantRow("t1")).toEqual({
      participantCode: "VL-TEX2",
      group_code: "TEST-EXP",
      installDate: first.installDate,
    });
  });
});

describe("POST /api/participants — 글자 그대로의 TEST 코드는 받지 않는다", () => {
  beforeEach(() => {
    seedTestCode();
  });

  it.each([
    ["TEST-EXP", "TEST-EXP"],
    ["TEST-CON", "TEST-CON"],
    ["TEST-EXP", "EXP"],
  ])(
    "%s 코드에 집단 %s를 보내면 400이고 저장하지 않는다",
    async (participantCode, group_code) => {
      const res = await register({
        anonymousId: "a1",
        group_code,
        installDate: installDateFromNow(0),
        participantCode,
      });
      expect(res.status).toBe(400);
      expect(participantCount()).toBe(0);
    },
  );
});

describe("POST /api/participants — 새 등록의 설치일은 서버 시각 기준 범위 안이어야 한다", () => {
  // 경계값을 정확히 재려고 서버와 테스트가 같은 시각을 보게 고정한다
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-01T00:00:00.000Z"));
    seedTestCode();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["한 달 전", -30 * DAY_MS],
    ["2일 전", -2 * DAY_MS],
    ["2시간 뒤", 2 * HOUR_MS],
  ])("설치일이 %s이면 400이고 저장하지 않는다", async (_label, offsetMs) => {
    const res = await register({
      anonymousId: "a1",
      group_code: "TEST-CON",
      installDate: installDateFromNow(offsetMs),
      participantCode: TEST_CODE,
    });
    expect(res.status).toBe(400);
    expect(participantCount()).toBe(0);
  });

  it.each([
    ["정확히 1일 전", -DAY_MS, 200],
    ["1일 1초 전", -DAY_MS - 1000, 400],
    ["정확히 1시간 뒤", HOUR_MS, 200],
    ["1시간 1초 뒤", HOUR_MS + 1000, 400],
  ])(
    "설치일이 서버 시각보다 %s이면 %i",
    async (_label, offsetMs, expectedStatus) => {
      const res = await register({
        anonymousId: "a1",
        group_code: "TEST-CON",
        installDate: installDateFromNow(offsetMs),
        participantCode: TEST_CODE,
      });
      expect(res.status).toBe(expectedStatus);
      expect(participantCount()).toBe(expectedStatus === 200 ? 1 : 0);
    },
  );

  it("발급 코드로 등록할 때도 범위 밖 설치일은 400이고 저장하지 않는다", async () => {
    seedIssuedCode("REAL-CODE", "CON");
    const res = await register({
      anonymousId: "a1",
      group_code: "CON",
      installDate: installDateFromNow(-30 * DAY_MS),
      participantCode: "REAL-CODE",
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: "INVALID_FIELD_VALUE",
      detail: "installDate",
    });
    expect(participantCount()).toBe(0);
  });
});

describe("POST /api/participants — 확장이 실제로 보내는 값은 계속 등록된다", () => {
  beforeEach(() => {
    seedIssuedCode("REAL-CODE", "CON");
    seedIssuedCode("VL-TEX2", "TEST-EXP");
    seedTestCode();
  });

  it.each([
    ["VL-TEX2", "TEST-EXP"],
    [TEST_CODE, "TEST-CON"],
    ["REAL-CODE", "CON"],
  ])(
    "%s 코드와 집단 %s, 방금 만든 설치일로 등록된다",
    async (participantCode, group_code) => {
      const installDate = installDateFromNow(0);
      const res = await register({
        anonymousId: "a1",
        group_code,
        installDate,
        participantCode,
      });
      expect(res.status).toBe(200);
      expect(participantRow("a1")).toEqual({
        participantCode,
        group_code,
        installDate,
      });
    },
  );

  it("PC 시계가 30초 빠른 설치일도 등록된다", async () => {
    const res = await register({
      anonymousId: "a1",
      group_code: "TEST-CON",
      installDate: installDateFromNow(30 * 1000),
      participantCode: TEST_CODE,
    });
    expect(res.status).toBe(200);
  });
});

describe("GET /api/participants/validate", () => {
  it("code 파라미터가 없으면 400을 반환한다", async () => {
    const res = await request(app).get("/api/participants/validate");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("MISSING_REQUIRED_FIELD");
  });

  it.each(["ANY-CODE", "TEST-EXP"])(
    "발급 명단이 비어 있으면 %s도 valid:false다",
    async (code) => {
      const res = await request(app)
        .get("/api/participants/validate")
        .query({ code });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ valid: false });
    },
  );

  it("글자 그대로의 TEST 코드는 명단에 없으면 valid:false다", async () => {
    seedIssuedCode("REAL-CODE", "CON");
    seedIssuedCode("VL-TEX2", "TEST-EXP");
    const res = await request(app)
      .get("/api/participants/validate")
      .query({ code: "test-exp" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ valid: false });
  });

  it("명단의 TEST 그룹 코드는 그 그룹을 돌려주고, 등록 이력이 있어도 previouslyRegistered는 false다", async () => {
    seedIssuedCode("VL-TEX2", "TEST-EXP");
    db.prepare(
      "INSERT INTO participants (anonymousId, participantCode, group_code, installDate) VALUES (?, ?, ?, ?)",
    ).run("r1", "VL-TEX2", "TEST-EXP", "2026-08-13T00:00:00Z");

    const res = await request(app)
      .get("/api/participants/validate")
      .query({ code: "vl-tex2" }); // 소문자로 보내도 대문자로 정규화되는지 함께 확인
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      valid: true,
      group_code: "TEST-EXP",
      previouslyRegistered: false,
    });
  });

  it("발급된 코드면 valid:true와 그 그룹을 반환한다", async () => {
    seedIssuedCode("REAL-CODE", "CON");
    const res = await request(app)
      .get("/api/participants/validate")
      .query({ code: "REAL-CODE" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      valid: true,
      group_code: "CON",
      previouslyRegistered: false,
    });
  });

  it("발급되지 않은 코드면 valid:false만 반환한다", async () => {
    seedIssuedCode("REAL-CODE", "CON");
    const res = await request(app)
      .get("/api/participants/validate")
      .query({ code: "UNKNOWN-CODE" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ valid: false });
  });

  it("이미 그 코드로 등록된 참여자가 있으면 previouslyRegistered:true를 반환한다", async () => {
    seedIssuedCode("REAL-CODE", "CON");
    db.prepare(
      "INSERT INTO participants (anonymousId, participantCode, group_code, installDate) VALUES (?, ?, ?, ?)",
    ).run("a1", "REAL-CODE", "CON", "2026-08-13T00:00:00Z");

    const res = await request(app)
      .get("/api/participants/validate")
      .query({ code: "REAL-CODE" });
    expect(res.body.data.previouslyRegistered).toBe(true);
  });
});
