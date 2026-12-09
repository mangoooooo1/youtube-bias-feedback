import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import "../study-schedule.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_PATH = path.join(__dirname, "../content.js");
const require = createRequire(import.meta.url);

// content.js 전체를 새 인스턴스로 불러온다.
// 불러오는 순간 최상위 코드가 실행되므로 필요한 브라우저 전역을 먼저 가짜로 넣는다.
async function loadContent(env = {}) {
  vi.resetModules();
  const documentListeners = {};
  // 이벤트 종류별로 캡처 단계에서 등록했는지(세 번째 인자)
  const documentCapture = {};
  const doc = {
    referrer: "",
    title: "",
    hidden: false,
    addEventListener: (type, cb, options) => {
      (documentListeners[type] ??= []).push(cb);
      (documentCapture[type] ??= []).push(
        options === true || options?.capture === true,
      );
    },
    querySelector: () => null,
    ...env.document,
  };
  doc.querySelectorAll ??= (sel) => {
    const el = doc.querySelector(sel);
    return el ? [el] : [];
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { addEventListener: () => {}, ...env.window });
  vi.stubGlobal(
    "location",
    env.location ?? { href: "https://www.youtube.com/" },
  );
  vi.stubGlobal(
    "chrome",
    env.chrome ?? {
      storage: { local: { get: async () => ({}), set: async () => {} } },
    },
  );
  vi.stubGlobal("fetch", env.fetch ?? (() => Promise.resolve()));
  if (env.console) vi.stubGlobal("console", env.console);
  const api = (await import("../content.js")).default;
  return { api, documentListeners, documentCapture };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// 설치일(KST)에서 TOTAL_DAYS일 뒤 00:00 KST — 확장이 수집을 멈추는 시각
function collectionEndsAtFor(installDate) {
  const day = new Date(
    Date.parse(installDate) + globalThis.ViewLensStudy.TOTAL_DAYS * 86400000,
  ).toLocaleDateString("sv", { timeZone: "Asia/Seoul" });
  return Date.parse(`${day}T00:00:00+09:00`);
}

describe("content.js extractVideoId", () => {
  let extractVideoId;

  beforeEach(async () => {
    ({
      api: { extractVideoId },
    } = await loadContent());
  });

  it("/watch?v=ID 형태에서 영상 id를 추출한다", () => {
    expect(extractVideoId("https://www.youtube.com/watch?v=abc123")).toBe(
      "abc123",
    );
  });

  it("추가 쿼리 파라미터가 있어도 v 값만 추출한다", () => {
    expect(extractVideoId("https://www.youtube.com/watch?v=abc123&t=30s")).toBe(
      "abc123",
    );
  });

  it("/shorts/ID 형태에서 영상 id를 추출한다", () => {
    expect(extractVideoId("https://www.youtube.com/shorts/xyz789")).toBe(
      "xyz789",
    );
  });

  it("/shorts/ 뒤에 id가 없으면 null을 반환한다", () => {
    expect(extractVideoId("https://www.youtube.com/shorts/")).toBeNull();
  });

  it("/watch인데 v 파라미터가 없으면 null을 반환한다", () => {
    expect(extractVideoId("https://www.youtube.com/watch")).toBeNull();
  });

  it("/watch, /shorts/ 외의 경로는 null을 반환한다", () => {
    expect(
      extractVideoId("https://www.youtube.com/playlist?list=PL123"),
    ).toBeNull();
  });

  it("파싱 불가능한 URL 문자열은 예외 없이 null을 반환한다", () => {
    expect(extractVideoId("이건 URL이 아님")).toBeNull();
  });
});

describe("content.js parseEntryLocation", () => {
  let parseEntryLocation;

  beforeEach(async () => {
    ({
      api: { parseEntryLocation },
    } = await loadContent());
  });

  it("href가 없으면 entryHost/entryPath 모두 null을 반환한다", () => {
    expect(parseEntryLocation(null)).toEqual({
      entryHost: null,
      entryPath: null,
    });
  });

  it("유튜브 내부 URL이면 도메인과 경로를 모두 반환한다", () => {
    expect(
      parseEntryLocation("https://www.youtube.com/watch?v=abc123"),
    ).toEqual({ entryHost: "www.youtube.com", entryPath: "/watch" });
  });

  // 외부 사이트의 경로는 사용자명 등 직접 식별 정보를 담을 수 있어
  // 도메인만 남기고 경로는 애초에 수집하지 않아야 한다는 지적의 회귀 테스트.
  it("외부 URL이면 도메인만 반환하고 경로는 null로 비운다(개인 식별 정보 유출 방지)", () => {
    expect(
      parseEntryLocation("https://twitter.com/janedoe123/status/12345"),
    ).toEqual({ entryHost: "twitter.com", entryPath: null });
  });

  it("파싱 불가능한 값이면 entryHost/entryPath 모두 null을 반환한다", () => {
    expect(parseEntryLocation("이건 URL이 아님")).toEqual({
      entryHost: null,
      entryPath: null,
    });
  });
});

describe("content.js parseTitle", () => {
  let parseTitle;

  // parseTitle()은 인자 없이 전역 document.title을 읽으므로, 호출 전에 title을 바꿔 넣는 래퍼를 쓴다.
  beforeEach(async () => {
    const { api } = await loadContent();
    parseTitle = (title) => {
      globalThis.document.title = title;
      return api.parseTitle();
    };
  });

  it("안 읽은 알림 개수 접두사와 ' - YouTube' 접미사를 제거한다", () => {
    expect(parseTitle("(3) 영상 제목 - YouTube")).toBe("영상 제목");
  });

  it("접두사가 없어도 접미사만 제거한다", () => {
    expect(parseTitle("영상 제목 - YouTube")).toBe("영상 제목");
  });

  it("제목이 정확히 'YouTube'면 null을 반환한다(placeholder)", () => {
    expect(parseTitle("YouTube")).toBeNull();
  });

  it("접두사 제거 후 'YouTube'만 남아도 placeholder로 판정해 null을 반환한다", () => {
    expect(parseTitle("(5) YouTube")).toBeNull();
  });

  it("document.title이 빈 문자열이면 null을 반환한다", () => {
    expect(parseTitle("")).toBeNull();
  });

  it("공백만 있는 제목은 trim 후 빈 문자열이 되어 null을 반환한다", () => {
    expect(parseTitle("   ")).toBeNull();
  });
});

describe("content.js classifyNavigationTrigger", () => {
  let trigger;
  let capture;

  // lastEndedAt/lastInteractionAt은 모듈 내부 상태라, 그 시각으로 시계를 맞춘 뒤 content.js가
  // 실제로 등록한 ended/click/keydown 리스너를 실행해 기록하게 한다.
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { api, documentListeners, documentCapture } = await loadContent();
    capture = documentCapture;
    const fire = (type, at, event) => {
      vi.setSystemTime(at);
      for (const cb of documentListeners[type]) cb(event);
    };
    trigger = {
      classify: api.classifyNavigationTrigger,
      setEndedAt: (t) => fire("ended", t),
      setInteractionAt: (t) => fire("click", t),
      keydownAt: (t, event) => fire("keydown", t, event),
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ended 신호가 최근이면 'ended'를 반환한다", () => {
    trigger.setEndedAt(1000);
    expect(trigger.classify(1500)).toBe("ended");
  });

  it("interaction 신호가 최근이면 'interaction'을 반환한다", () => {
    trigger.setInteractionAt(1000);
    expect(trigger.classify(1500)).toBe("interaction");
  });

  it("둘 다 없으면 알 수 없음(null)을 반환한다", () => {
    expect(trigger.classify(1500)).toBeNull();
  });

  it("둘 다 창(NAV_TRIGGER_WINDOW_MS)보다 오래됐으면 알 수 없음(null)을 반환한다", () => {
    trigger.setEndedAt(0);
    trigger.setInteractionAt(0);
    expect(trigger.classify(20000)).toBeNull();
  });

  it("더 최근에 일어난 쪽을 원인으로 고른다", () => {
    trigger.setEndedAt(1000);
    trigger.setInteractionAt(1400); // interaction이 더 최근
    expect(trigger.classify(1500)).toBe("interaction");
  });

  // 판정에 쓴 신호가 지워지지 않아, 신호 없이(뒤로가기 등)
  // 일어나는 다음 이동이 이미 써먹은 신호를 재사용해 잘못 분류되던 문제의 회귀 테스트.
  it("한 번 판정에 쓴 ended 신호는 다음 판정에 재사용되지 않는다", () => {
    trigger.setEndedAt(1000);
    expect(trigger.classify(1500)).toBe("ended"); // 1차 판정(자동재생 이동)

    // 새 신호 없이(예: 뒤로가기로 인한 popstate) 같은 창 안에서 다시 판정
    expect(trigger.classify(3000)).toBeNull();
  });

  it("한 번 판정에 쓴 interaction 신호도 다음 판정에 재사용되지 않는다", () => {
    trigger.setInteractionAt(1000);
    expect(trigger.classify(1500)).toBe("interaction");
    expect(trigger.classify(3000)).toBeNull();
  });

  // 유튜브는 영상 제목 링크·재생목록 패널·아이콘 등에서 클릭 전파를 막아 버블 단계까지 오지 않는다
  it("클릭과 키 입력은 영상 끝남처럼 캡처 단계에서 듣는다", () => {
    expect(capture.click).toEqual([true]);
    expect(capture.keydown).toEqual([true]);
    expect(capture.ended).toEqual([true]);
  });

  it.each(["Alt", "AltGraph", "Control", "Meta", "Shift"])(
    "영상이 끝난 뒤 %s만 눌러도(창 전환 등) 자동 넘김으로 판정한다",
    (key) => {
      trigger.setEndedAt(1000);
      trigger.keydownAt(1200, { key });
      expect(trigger.classify(1500)).toBe("ended");
    },
  );

  it("영상이 끝난 뒤 Shift+N처럼 다른 키를 함께 누르면 조작으로 판정한다", () => {
    trigger.setEndedAt(1000);
    trigger.keydownAt(1200, { key: "N", shiftKey: true });
    expect(trigger.classify(1500)).toBe("interaction");
  });
});

// recordVideo는 chrome.storage.local이라는 "탭 간에 공유되는" 저장소를 읽고(get) 고쳐서(modify)
// 다시 쓰는(set) 패턴이다. writeQueue는 같은 탭 안에서 recordVideo가 연달아 호출될 때만
// 순서를 보장한다 — 콘텐츠 스크립트는 유튜브 탭마다 완전히 독립된 실행 환경이라, 탭이
// 여러 개면 탭마다 별도의 writeQueue 변수를 갖는다. 이 테스트는 "탭 2개가 거의 동시에
// recordVideo를 호출하면" 두 writeQueue가 서로를 모른 채 같은 저장소를 놓고 경합해
// 한쪽의 기록이 사라지는지를 재현한다(연구 무결성 점검 항목 3).
//
// content.js를 새 인스턴스로 불러와 그 recordVideo를 돌려준다. 두 번 부르면 "서로 다른 탭 =
// 서로 다른 writeQueue"가 된다. 전역 chrome/fetch는 나중에 부른 쪽으로 바뀌므로, 탭끼리
// 저장소·fetch가 같아야 하는 테스트에서만 쓴다.
async function loadRecordVideo(chromeMock, fetchMock, consoleMock) {
  const { api } = await loadContent({
    chrome: chromeMock,
    fetch: fetchMock,
    console: consoleMock,
  });
  return api.recordVideo;
}

// 설치일이 없으면 기록하지 않으므로 저장소는 온보딩을 마친 상태로 시작한다. 온보딩 전은 installDate: undefined로 시험한다
function onboarded(initial) {
  return { installDate: new Date().toISOString(), ...initial };
}

// 실제 chrome.storage.local과 동일하게 "탭이 몇 개든 저장소 자체는 하나"를 흉내 낸다.
// get()은 실제 API처럼 항상 독립된 사본을 돌려준다(구조적 복제) — 참조를 그대로 넘기면
// 여러 호출자가 같은 객체를 공유하는 비현실적인 상황이 된다.
function createSharedStorage(initial = {}) {
  let store = onboarded(initial);
  const listeners = [];
  // 실제 API처럼 값이 바뀐 키만 모아 쓰기가 끝난 뒤 따로 알린다
  function notify(before) {
    const changes = {};
    for (const k of new Set([...Object.keys(before), ...Object.keys(store)])) {
      if (JSON.stringify(before[k]) !== JSON.stringify(store[k])) {
        changes[k] = { oldValue: before[k], newValue: store[k] };
      }
    }
    if (Object.keys(changes).length === 0) return;
    Promise.resolve().then(() => {
      for (const fn of listeners) fn(structuredClone(changes), "local");
    });
  }
  return {
    get(keys) {
      // 실제 chrome.storage.local.get()은 string|string[]|null 세 형태를 모두 받는다.
      // finalizePreviousWatchStats(content.js)가 videoKey 하나만 문자열로 넘기는
      // 호출부를 추가하면서 이 세 형태를 모두 지원하도록 맞췄다(storage.test.js의
      // createChromeStorageMock과 동일한 계약).
      const keyList = keys == null ? Object.keys(store) : [].concat(keys);
      const out = {};
      for (const k of keyList) {
        out[k] = store[k] === undefined ? undefined : structuredClone(store[k]);
      }
      return Promise.resolve(out);
    },
    set(obj) {
      const before = store;
      store = { ...store, ...structuredClone(obj) };
      notify(before);
      return Promise.resolve();
    },
    // storage.js endSession(세션 종료)이 쓴다
    remove(keys) {
      const before = { ...store };
      for (const k of [].concat(keys)) delete store[k];
      notify(before);
      return Promise.resolve();
    },
    dump: () => structuredClone(store),
    onChanged: { addListener: (fn) => listeners.push(fn) },
  };
}

// get()/set() 응답을 테스트가 원하는 순서로 하나씩 풀어주는 저장소 — 두 탭의 요청이
// 정확히 어떤 순서로 끼어드는지를 타이밍 운에 맡기지 않고 결정론적으로 재현하기 위함.
function createControllableStorage(initial = {}) {
  let store = onboarded(initial);
  const pending = [];
  function schedule(run) {
    return new Promise((resolve) => {
      pending.push(() => resolve(run()));
    });
  }
  return {
    get(keys) {
      return schedule(() => {
        // 실제 chrome.storage.local.get()은 확장 메시징 경계를 거쳐 값을 직렬화해
        // 돌려주므로 호출자마다 항상 독립된 사본을 받는다(참조 공유가 아님) — 여기서
        // 구조적 복제 없이 store[k]를 그대로 돌려주면, 두 탭이 "같은 객체"를 나눠 갖는
        // 비현실적인 상황이 되어 정작 재현하려는 경합이 숨어버린다.
        // createSharedStorage와 동일하게 string|string[]|null 세 형태를 모두 지원한다.
        const keyList = keys == null ? Object.keys(store) : [].concat(keys);
        const out = {};
        for (const k of keyList) {
          out[k] =
            store[k] === undefined ? undefined : structuredClone(store[k]);
        }
        return out;
      });
    },
    set(obj) {
      return schedule(() => {
        store = { ...store, ...structuredClone(obj) };
      });
    },
    dump: () => structuredClone(store),
    pendingCount: () => pending.length,
    // 대기 중인 응답 중 가장 오래된 것 하나를 지금 풀어준다(FIFO).
    release() {
      const op = pending.shift();
      if (op) op();
    },
  };
}

// release()가 프라미스를 resolve해도 그 이어지는 코드(await 다음 줄)는 다음 마이크로태스크에서
// 실행된다 — release 사이사이에 이걸로 큐를 완전히 비워 "다음 storage 호출이 pending에 실제로
// 잡혔는지"를 안정적으로 확인할 수 있게 한다.
const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

function collectVideos(storeDump, sessionId) {
  return Object.entries(storeDump)
    .filter(([k]) => k.startsWith(`video__${sessionId}__`))
    .map(([, v]) => v);
}

// handleVideoChange 재진입 경합 — 실제 recordVideo가 저장소에 남긴 영상 기록으로 검증한다.
// 홈 화면 주소로 불러온다. 영상 주소로 불러오면 최상위 handleVideoChange()가 그 영상을 미리 기록해
// 테스트의 첫 호출이 "같은 영상"으로 무시된다.
describe("content.js handleVideoChange — 재진입 경합(연구 무결성 점검 항목 4)", () => {
  let handleVideoChange, storage, documentMock, locationMock;

  beforeEach(async () => {
    vi.useFakeTimers();
    storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
    });
    const { api } = await loadContent({
      document: { title: "YouTube" },
      chrome: {
        runtime: { id: "fake-extension-id" },
        storage: { local: storage },
      },
      console: { log: () => {}, warn: () => {} },
    });
    handleVideoChange = api.handleVideoChange;
    documentMock = globalThis.document;
    locationMock = globalThis.location;
    locationMock.href = "https://www.youtube.com/watch?v=AAAA";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 실제로 관측된 데이터 오염 재현: 영상 A로 이동했지만 title이 아직 "YouTube"
  // 플레이스홀더라 A의 waitForTitle이 재시도 타이머로 대기하는 사이, 더 빠르게 영상 B로
  // 이동해 title이 곧바로 반영되면(B의 waitForTitle은 동기적으로 해결) — A의 재시도
  // 타이머가 나중에 돌 때도 document.title은 여전히 B의 값이라, 재진입 방지가 없으면
  // A가 B의 title을 가로채 videoId A + title B로 잘못 기록한다.
  it("빠른 연속 이동 시 이전 호출이 다음 이동의 title을 가로채 기록하지 않는다", async () => {
    const callA = handleVideoChange();

    locationMock.href = "https://www.youtube.com/watch?v=BBBB";
    documentMock.title = "영상 B 실제 제목 - YouTube";
    const callB = handleVideoChange();

    await callB;
    // A의 재시도 타이머(200ms)를 흘려보낸다 — 이 시점에도 document.title은 여전히 B의 값이다.
    await vi.advanceTimersByTimeAsync(250);
    await callA;

    const videos = collectVideos(storage.dump(), "s1");
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({
      videoId: "BBBB",
      title: "영상 B 실제 제목",
    });
  });

  it("겹치지 않는 순차 이동은 평소처럼 각각 기록된다(재진입 방지가 정상 흐름을 막지 않음)", async () => {
    documentMock.title = "영상 A 실제 제목 - YouTube";
    await handleVideoChange();

    locationMock.href = "https://www.youtube.com/watch?v=BBBB";
    documentMock.title = "영상 B 실제 제목 - YouTube";
    await handleVideoChange();

    const videos = collectVideos(storage.dump(), "s1");
    expect(videos).toHaveLength(2);
    expect(videos[0]).toMatchObject({
      videoId: "AAAA",
      title: "영상 A 실제 제목",
    });
    expect(videos[1]).toMatchObject({
      videoId: "BBBB",
      title: "영상 B 실제 제목",
    });
  });
});

// 영상 제목 확인 — 실제 유튜브에서 본 순서를 재현한다.
// 일반 영상: 이동 직후 탭 제목·ytd-watch-flexy가 이전 영상 것이고, 잠시 뒤 함께 바뀐다.
// 쇼츠: 이동 시점에 탭 제목이 이미 새 영상 것이다.
describe("content.js handleVideoChange — 직전 영상 제목이 다음 기록에 붙지 않는다", () => {
  let handleVideoChange, storage, documentMock, locationMock, page;

  // 화면 상태를 바꾼다. flexyId가 undefined면 ytd-watch-flexy가 없는 페이지
  function show({ title, flexyId, heading = title }) {
    documentMock.title = title ? `${title} - YouTube` : "YouTube";
    page.flexyId = flexyId;
    page.heading = heading;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    page = { flexyId: undefined, heading: undefined };
    storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
    });
    const { api } = await loadContent({
      document: {
        title: "YouTube",
        querySelector: (sel) => {
          if (sel === "ytd-watch-flexy") {
            return page.flexyId === undefined
              ? null
              : { getAttribute: () => page.flexyId };
          }
          if (sel === "ytd-watch-metadata h1") {
            return page.flexyId === undefined
              ? null
              : { textContent: page.heading };
          }
          return null;
        },
      },
      chrome: {
        runtime: { id: "fake-extension-id" },
        storage: { local: storage },
      },
      console: { log: () => {}, warn: () => {} },
    });
    handleVideoChange = api.handleVideoChange;
    documentMock = globalThis.document;
    locationMock = globalThis.location;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const titles = () =>
    collectVideos(storage.dump(), "s1").map((v) => [v.videoId, v.title]);

  it("일반 영상은 화면이 이 영상으로 바뀐 뒤의 제목을 기록한다(연속 이동 A→B→C)", async () => {
    locationMock.href = "https://www.youtube.com/watch?v=AAAA";
    show({ title: "영상 A", flexyId: "AAAA" });
    await handleVideoChange();

    for (const [id, name, prev] of [
      ["BBBB", "영상 B", ["영상 A", "AAAA"]],
      ["CCCC", "영상 C", ["영상 B", "BBBB"]],
    ]) {
      locationMock.href = `https://www.youtube.com/watch?v=${id}`;
      show({ title: prev[0], flexyId: prev[1] });
      const call = handleVideoChange();
      await vi.advanceTimersByTimeAsync(200);
      show({ title: name, flexyId: id });
      await vi.advanceTimersByTimeAsync(200);
      await call;
    }

    expect(titles()).toEqual([
      ["AAAA", "영상 A"],
      ["BBBB", "영상 B"],
      ["CCCC", "영상 C"],
    ]);
  });

  it("직전에 기록한 제목이 틀렸어도 화면의 videoId로 확인해 밀리지 않는다", async () => {
    // 탭 제목은 이미 X인데 화면은 아직 이전 영상 — 예전 방식이면 기준값과 달라 바로 확정됐다
    locationMock.href = "https://www.youtube.com/watch?v=BBBB";
    show({ title: "영상 X", flexyId: "XXXX" });
    const call = handleVideoChange();
    await vi.advanceTimersByTimeAsync(400);
    show({ title: "영상 B", flexyId: "BBBB" });
    await vi.advanceTimersByTimeAsync(200);
    await call;

    expect(titles()).toEqual([["BBBB", "영상 B"]]);
  });

  it("2초 안에 화면이 이 영상으로 바뀌지 않으면 제목을 비워 둔다", async () => {
    locationMock.href = "https://www.youtube.com/watch?v=BBBB";
    show({ title: "영상 A", flexyId: "AAAA" });
    const call = handleVideoChange();
    await vi.advanceTimersByTimeAsync(2500);
    await call;

    expect(titles()).toEqual([["BBBB", null]]);
  });

  it("화면 제목(h1)과 탭 제목이 다르면 쓰지 않는다", async () => {
    locationMock.href = "https://www.youtube.com/watch?v=BBBB";
    show({ title: "영상 A", flexyId: "BBBB", heading: "영상 B" });
    const call = handleVideoChange();
    await vi.advanceTimersByTimeAsync(400);
    show({ title: "영상 B", flexyId: "BBBB" });
    await vi.advanceTimersByTimeAsync(200);
    await call;

    expect(titles()).toEqual([["BBBB", "영상 B"]]);
  });

  it("공백 차이만 있는 화면 제목은 같은 제목으로 본다", async () => {
    locationMock.href = "https://www.youtube.com/watch?v=BBBB";
    show({ title: "영상  B", flexyId: "BBBB", heading: "\n  영상 B \n" });
    await handleVideoChange();

    expect(titles()).toEqual([["BBBB", "영상  B"]]);
  });

  it("쇼츠는 이동 시점에 이미 바뀐 탭 제목을 기록한다", async () => {
    locationMock.href = "https://www.youtube.com/shorts/S1";
    // 쇼츠 화면에도 숨겨진 ytd-watch-flexy가 이전 일반 영상 ID로 남아 있다
    show({ title: "쇼츠 1", flexyId: "AAAA", heading: "영상 A" });
    await handleVideoChange();

    locationMock.href = "https://www.youtube.com/shorts/S2";
    show({ title: "쇼츠 2", flexyId: "AAAA", heading: "영상 A" });
    await handleVideoChange();

    expect(titles()).toEqual([
      ["S1", "쇼츠 1"],
      ["S2", "쇼츠 2"],
    ]);
  });

  it("화면 요소가 없는 페이지에서 홈을 거쳐도 탭에 남은 직전 제목을 쓰지 않는다", async () => {
    locationMock.href = "https://www.youtube.com/watch?v=AAAA";
    show({ title: "영상 A" });
    await handleVideoChange();

    locationMock.href = "https://www.youtube.com/";
    await handleVideoChange();

    // 홈에서 곧바로 B로 — 탭 제목은 아직 A
    locationMock.href = "https://www.youtube.com/watch?v=BBBB";
    show({ title: "영상 A" });
    const call = handleVideoChange();
    await vi.advanceTimersByTimeAsync(200);
    show({ title: "영상 B" });
    await vi.advanceTimersByTimeAsync(200);
    await call;

    expect(titles()).toEqual([
      ["AAAA", "영상 A"],
      ["BBBB", "영상 B"],
    ]);
  });
});

describe("content.js recordVideo — 다중 탭 경합(연구 무결성 점검 항목 3)", () => {
  async function makeTab(sharedStorage) {
    const chromeMock = {
      runtime: { id: "fake-extension-id" },
      storage: { local: sharedStorage },
    };
    const fetchMock = () => Promise.resolve({ ok: true });
    const consoleMock = { log: () => {}, warn: () => {} };
    return loadRecordVideo(chromeMock, fetchMock, consoleMock);
  }

  it("한 탭에서 연달아 두 영상을 기록하면 각자 독립된 키에 둘 다 남는다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
    });
    const recordVideo = await makeTab(storage);

    await recordVideo("v1", "영상1");
    await recordVideo("v2", "영상2");

    const ids = collectVideos(storage.dump(), "s1")
      .map((v) => v.videoId)
      .sort();
    expect(ids).toEqual(["v1", "v2"]);
    expect(storage.dump().currentSession.videoCount).toBe(2);
    expect(storage.dump().lastRecordedVideo).toEqual({
      videoId: "v2",
      sessionId: "s1",
      eventId: expect.any(String),
    });
  });

  it("같은 영상이 새로고침으로 다시 감지되면(직전과 동일 videoId) 저장을 건너뛴다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
    });
    const recordVideo = await makeTab(storage);

    await recordVideo("v1", "영상1");
    await recordVideo("v1", "영상1"); // 새로고침으로 같은 영상이 다시 감지된 상황

    const videos = collectVideos(storage.dump(), "s1");
    expect(videos).toHaveLength(1);
    expect(storage.dump().currentSession.videoCount).toBe(1);
  });

  it("탭 두 개가 거의 동시에 서로 다른 영상을 기록해도 둘 다 남는다(다중 탭 경합 수정 확인)", async () => {
    const storage = createControllableStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
    });
    // 탭 A와 탭 B는 실제로도 서로 다른 콘텐츠 스크립트 인스턴스라 writeQueue를 공유하지
    // 않는다 — 별도로 만든 두 recordVideo가 정확히 그 상황을 재현한다.
    const recordVideoTabA = await makeTab(storage);
    const recordVideoTabB = await makeTab(storage);

    const pA = recordVideoTabA("vA", "탭A 영상");
    const pB = recordVideoTabB("vB", "탭B 영상");
    await flushMicrotasks();

    // recordVideo는 이제 탭당 storage 호출이 get() 1번 + set() 1번, 총 두 번뿐이다
    // (예전엔 get 1번 + set 2번). 두 탭 모두 서로의 쓰기를 모르는 상태로 읽게 만든다.
    expect(storage.pendingCount()).toBe(2); // A.get, B.get 대기 중
    storage.release(); // A: currentSession/lastRecordedVideo를 읽음
    storage.release(); // B: 마찬가지로 읽음(A의 쓰기가 아직 없었으므로 동일한 값)
    await flushMicrotasks();

    expect(storage.pendingCount()).toBe(2); // A.set, B.set — 각자 고유 키(video__s1__<uuid>)로 쓴다
    storage.release(); // A가 먼저 씀
    await flushMicrotasks();
    storage.release(); // B가 그다음 씀 — 서로 다른 키라 A의 기록을 건드리지 않는다
    await Promise.all([pA, pB]);

    const ids = collectVideos(storage.dump(), "s1")
      .map((v) => v.videoId)
      .sort();
    // 예전 구현(currentSession.videos 배열 하나를 공유)에서는 여기서 vA가 사라졌다.
    // 영상마다 독립된 키를 쓰는 지금은 어느 순서로 쓰든 절대 충돌하지 않는다.
    expect(ids).toEqual(["vA", "vB"]);

    // videoCount는 화면 표시용 참고치일 뿐이라, 이런 경합 상황에선 실제 영상 수(2)보다
    // 적게(1) 어긋날 수 있다는 걸 알고 넘어간다 — 데이터 유실이 아니라 표시 오차라는
    // 트레이드오프를 문서화해 둔다(session.js 주석 참고).
    expect(storage.dump().currentSession.videoCount).toBe(1);
  });
});

// 연구 무결성 점검: /api/video-events 즉시 전송이 fire-and-forget이라 실패해도 조용히
// 버려지던 문제. 이제 성공 여부를 sent 플래그로 남겨, background.js의 재시도 큐
// (retryUnsentVideoEvents)가 실패분을 찾아낼 수 있게 한다.

// captureWatchStatsSnapshot
// 파일을 처음 불러올 때 최상위 handleVideoChange()가 resetWatchTracker()보다 먼저 실행돼
// watchTracker가 아직 null이다. 이 순간에도 예외 없이 진행돼야 첫 영상이 기록된다.
describe("content.js captureWatchStatsSnapshot", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("영상 페이지에서 처음 불러올 때 watchTracker가 아직 없어도 예외 없이 첫 영상을 기록한다", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const set = vi.fn(async () => {});
    const { api } = await loadContent({
      document: { title: "첫 영상 - YouTube" },
      location: { href: "https://www.youtube.com/watch?v=FIRST" },
      chrome: {
        runtime: { id: "fake-extension-id" },
        storage: { local: { get: async () => onboarded({}), set } },
      },
    });

    await vi.waitFor(() => expect(set).toHaveBeenCalled());
    expect(set.mock.calls[0][0].lastRecordedVideo.videoId).toBe("FIRST");
    // 최상위 resetWatchTracker()까지 끝나 이후에는 스냅샷을 만들 수 있다
    expect(api.captureWatchStatsSnapshot()).not.toBeNull();
  });
});

// currentWatchedMs — 순수 함수
describe("content.js currentWatchedMs", () => {
  let currentWatchedMs;

  beforeEach(async () => {
    ({
      api: { currentWatchedMs },
    } = await loadContent());
  });

  it("tracker가 없으면 0을 반환한다", () => {
    expect(currentWatchedMs(null)).toBe(0);
  });

  it("열린 구간이 없으면(재생 중이 아님) accumulatedMs만 반환한다", () => {
    expect(
      currentWatchedMs({ accumulatedMs: 12345, segmentStartAt: null }),
    ).toBe(12345);
  });

  it("열린 구간이 있으면 지금까지의 경과분을 더한다", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    expect(
      currentWatchedMs({ accumulatedMs: 5000, segmentStartAt: 3000 }),
    ).toBe(5000 + (10000 - 3000));
    vi.useRealTimers();
  });
});

// ── 비디오 엘리먼트 계측 통합 테스트
// 벽시계 경과 시간(Date.now() 차이) 기반으로 바뀌었는지를 실제 play/pause/seeking/seeked 이벤트를 발생시켜 검증한다.
function createFakeVideoElement({
  paused = true,
  playbackRate = 1,
  width = 640,
  height = 360,
  // 숫자를 주면 재생 위치(currentTime)와 광고 표시를 흉내 낸다
  position,
} = {}) {
  const listeners = {};
  const el = {
    paused,
    playbackRate,
    getBoundingClientRect: () => ({ width, height }),
    addEventListener(type, cb) {
      (listeners[type] ??= []).push(cb);
    },
    removeEventListener(type, cb) {
      listeners[type] = (listeners[type] || []).filter((fn) => fn !== cb);
    },
    dispatch(type) {
      for (const cb of listeners[type] || []) cb();
    },
  };
  if (position !== undefined) simulatePlaybackPosition(el, position);
  return el;
}

// 재생 중에는 흐른 시간 × 배속만큼 위치가 앞으로 간다. 멈추면 그 자리에 선다.
// 광고 중에는 실제 유튜브처럼 감싸는 플레이어에 ad-showing 클래스가 붙는다(el.player.ad)
function simulatePlaybackPosition(el, start) {
  let base = start;
  let playingSince = el.paused ? null : Date.now();
  const now = () =>
    playingSince == null
      ? base
      : base + ((Date.now() - playingSince) / 1000) * el.playbackRate;
  Object.defineProperty(el, "paused", {
    get: () => playingSince == null,
    set(value) {
      if (value && playingSince != null) {
        base = now();
        playingSince = null;
      } else if (!value && playingSince == null) {
        playingSince = Date.now();
      }
    },
  });
  Object.defineProperty(el, "currentTime", {
    get: now,
    set(value) {
      base = value;
      if (playingSince != null) playingSince = Date.now();
    },
  });
  const player = {
    ad: false,
    classList: { contains: (name) => name === "ad-showing" && player.ad },
  };
  el.player = player;
  el.closest = (selector) =>
    selector === ".html5-video-player" ? player : null;
}

// 재생 중 실제 브라우저처럼 0.25초마다 timeupdate를 보내며 시간을 흘린다
function playFor(el, seconds) {
  for (let i = 0; i < seconds * 4; i++) {
    vi.setSystemTime(Date.now() + 250);
    el.dispatch("timeupdate");
  }
}

function startPlaying(el) {
  el.paused = false;
  el.dispatch("play");
}

function pausePlaying(el) {
  el.paused = true;
  el.dispatch("pause");
}

// 지금 위치에서부터 새 배속으로 움직이게 바꾼다
function changeRate(el, rate) {
  const position = el.currentTime;
  el.currentTime = position;
  el.playbackRate = rate;
  el.dispatch("ratechange");
}

// 실제 브라우저 순서: 위치가 먼저 바뀌고 seeking → timeupdate → seeked
function seekTo(el, position) {
  el.currentTime = position;
  el.dispatch("seeking");
  el.dispatch("timeupdate");
  el.dispatch("seeked");
}

// 불러오는 순간의 최상위 resetWatchTracker()는 <video>가 없는 페이지로 지나가게 하고,
// 그 뒤 querySelector가 videoEl을 돌려주게 해 테스트의 reset() 시점에 연결되게 한다.
async function loadVideoTrackingSection(videoEl, { hidden = false } = {}) {
  let video = null;
  const { api, documentListeners } = await loadContent({
    document: {
      hidden,
      querySelector: () => video,
    },
  });
  video = videoEl;
  return {
    reset: api.resetWatchTracker,
    // 탭이 백그라운드로 가거나 돌아오면 document.hidden이 바뀌고 visibilitychange가 온다
    setHidden: (value) => {
      globalThis.document.hidden = value;
      for (const cb of documentListeners.visibilitychange) cb();
    },
    // SPA 전환으로 페이지의 <video>가 다른 엘리먼트로 바뀐 상황을 만든다
    replaceVideo: (el) => {
      video = el;
    },
    snapshot: api.captureWatchStatsSnapshot,
    currentWatchedMs: () =>
      api.captureWatchStatsSnapshot().watchedSeconds * 1000,
  };
}

describe("content.js 비디오 엘리먼트 계측 — 벽시계 경과 시간 기반 누적 (코드리뷰 회귀)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("2배속으로 실제 15초를 재생해도 watchedSeconds는 15초로 기록된다(콘텐츠 소비량이 아니라 벽시계 경과 시간)", async () => {
    const videoEl = createFakeVideoElement({ paused: false, playbackRate: 2 });
    const section = await loadVideoTrackingSection(videoEl);

    section.reset(); // attachVideoTracking이 이미 재생 중임을 감지해 즉시 구간을 연다.
    vi.setSystemTime(15000); // 벽시계 15초 경과(재생 상태 유지)

    expect(section.currentWatchedMs()).toBe(15000);
  });

  it("0.5배속으로 실제 30초를 재생해도 watchedSeconds는 30초로 기록된다(과소평가되지 않음)", async () => {
    const videoEl = createFakeVideoElement({
      paused: false,
      playbackRate: 0.5,
    });
    const section = await loadVideoTrackingSection(videoEl);

    section.reset();
    vi.setSystemTime(30000);

    expect(section.currentWatchedMs()).toBe(30000);
  });

  it("pause 중에는 시간이 누적되지 않고, 재개하면 그 이후부터 다시 누적된다", async () => {
    const videoEl = createFakeVideoElement({ paused: false });
    const section = await loadVideoTrackingSection(videoEl);

    section.reset();
    vi.setSystemTime(10000); // 10초 재생

    videoEl.paused = true;
    videoEl.dispatch("pause");
    vi.setSystemTime(40000); // 30초간 일시정지 상태로 방치

    expect(section.currentWatchedMs()).toBe(10000); // 정지 구간은 누적 안 됨

    videoEl.paused = false;
    videoEl.dispatch("play");
    vi.setSystemTime(45000); // 재개 후 5초 더 재생

    expect(section.currentWatchedMs()).toBe(15000);
  });

  it("탐색(seeking) 중에는 시간이 누적되지 않고, 탐색 종료 후 재생 중이면 다시 누적된다", async () => {
    const videoEl = createFakeVideoElement({ paused: false });
    const section = await loadVideoTrackingSection(videoEl);

    section.reset();
    vi.setSystemTime(5000); // 5초 재생 후 탐색 시작
    videoEl.dispatch("seeking");
    vi.setSystemTime(5100); // 탐색 자체는 100ms 만에 끝났다고 가정
    videoEl.dispatch("seeked"); // paused=false이므로 다시 구간이 열린다
    vi.setSystemTime(15100); // 10초 더 재생

    expect(section.currentWatchedMs()).toBe(15000); // 5000 + 10000, 탐색 100ms는 제외
  });

  it("탐색 후 일시정지 상태로 남으면(paused=true) 재생을 다시 열지 않는다", async () => {
    const videoEl = createFakeVideoElement({ paused: false });
    const section = await loadVideoTrackingSection(videoEl);

    section.reset();
    vi.setSystemTime(3000);
    videoEl.dispatch("seeking");
    videoEl.paused = true; // 탐색 중 일시정지로 남겨둠
    videoEl.dispatch("seeked");
    vi.setSystemTime(20000); // 17초 동안 정지 상태

    expect(section.currentWatchedMs()).toBe(3000); // 늘어나지 않아야 함
  });

  it("영상이 처음부터 일시정지 상태면(자동재생 꺼짐) 시간이 쌓이지 않는다", async () => {
    const videoEl = createFakeVideoElement({ paused: true });
    const section = await loadVideoTrackingSection(videoEl);

    section.reset();
    vi.setSystemTime(20000);

    expect(section.currentWatchedMs()).toBe(0);
  });

  it("ratechange 발생 시 마지막 배속 값을 기록한다(시간 계산에는 영향 없이 원시 데이터로만 보존)", async () => {
    const videoEl = createFakeVideoElement({ paused: false, playbackRate: 1 });
    const section = await loadVideoTrackingSection(videoEl);

    section.reset();
    videoEl.playbackRate = 1.5;
    videoEl.dispatch("ratechange");

    expect(section.snapshot().playbackRate).toBe(1.5);
  });

  // wasBackgrounded는 분석 변수
  // 시청 중 한 번이라도 탭이 숨겨졌으면 1로 남아야 한다.
  it("시청 중 탭이 백그라운드로 가면 wasBackgrounded가 1로 남고, 다음 영상에서는 다시 0부터 센다", async () => {
    const videoEl = createFakeVideoElement({ paused: false });
    const section = await loadVideoTrackingSection(videoEl);
    section.reset();
    expect(section.snapshot().wasBackgrounded).toBe(0);

    section.setHidden(true);
    expect(section.snapshot().wasBackgrounded).toBe(1);

    section.setHidden(false); // 다시 보여도 이번 영상에서 숨겨졌던 사실은 남는다
    expect(section.snapshot().wasBackgrounded).toBe(1);

    section.reset(); // 보이는 상태에서 다음 영상으로 전환
    expect(section.snapshot().wasBackgrounded).toBe(0);
  });

  // 쇼츠 피드 등 SPA 전환 중 <video> 엘리먼트가 교체되는 경우. 이전 엘리먼트의 play/pause/seeking
  // 리스너를 떼지 않으면 그 엘리먼트의 이벤트가 새 영상의 재생 구간을 열거나 닫는다.
  // (seeked·ratechange는 지금 추적 중인 엘리먼트의 상태를 읽어 값이 섞이지 않는다.)
  it("<video>가 다른 엘리먼트로 바뀌면 이전 엘리먼트의 play/pause/seeking은 새 영상 시청 시간에 반영되지 않는다", async () => {
    const oldVideo = createFakeVideoElement({ paused: false });
    const section = await loadVideoTrackingSection(oldVideo);
    section.reset();
    vi.setSystemTime(10000);

    // 새 영상으로 전환: 새 엘리먼트는 아직 일시정지 상태
    const newVideo = createFakeVideoElement({ paused: true });
    section.replaceVideo(newVideo);
    section.reset();

    vi.setSystemTime(12000);
    oldVideo.dispatch("play"); // 떼어 냈다면 새 영상의 구간을 열지 못한다
    vi.setSystemTime(20000);
    expect(section.currentWatchedMs()).toBe(0);

    newVideo.paused = false;
    newVideo.dispatch("play");
    vi.setSystemTime(22000);
    oldVideo.dispatch("pause"); // 떼어 냈다면 새 영상의 구간을 닫지 못한다
    oldVideo.dispatch("seeking"); // seeking도 구간을 닫는다
    vi.setSystemTime(30000);
    expect(section.currentWatchedMs()).toBe(10000); // 새 영상 20초~30초
  });
});

// <video>가 여럿 남는 페이지. page.videos를 바꾸면 페이지의 <video> 목록이 바뀐다.
async function loadMultiVideoSection(href) {
  const page = { videos: [] };
  const { api, documentListeners } = await loadContent({
    document: {
      querySelector: () => page.videos[0] ?? null,
      querySelectorAll: () => page.videos,
    },
    location: { href },
  });
  return {
    page,
    reset: api.resetWatchTracker,
    // 브라우저는 play를 document capture 리스너에 먼저, 엘리먼트 리스너에 나중에 전달한다
    play(videoEl) {
      videoEl.paused = false;
      for (const cb of documentListeners.play || []) cb({ target: videoEl });
      videoEl.dispatch("play");
    },
    snapshot: api.captureWatchStatsSnapshot,
    currentWatchedMs: () =>
      api.captureWatchStatsSnapshot().watchedSeconds * 1000,
  };
}

// 실제 YouTube에서 확인한 상황: 먼저 연 페이지의 플레이어가 크기 0으로 DOM 앞쪽에 남는다
describe("content.js 비디오 엘리먼트 계측 — <video>가 여럿인 페이지", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("일반 영상을 본 뒤 Shorts로 오면 숨겨진 일반 플레이어가 아니라 재생 중인 Shorts 플레이어를 잰다", async () => {
    const section = await loadMultiVideoSection(
      "https://www.youtube.com/shorts/abc",
    );
    const hiddenWatch = createFakeVideoElement({ width: 0, height: 0 });
    const shorts = createFakeVideoElement({ paused: false });
    section.page.videos = [hiddenWatch, shorts];

    section.reset();
    vi.setSystemTime(10000);

    expect(section.currentWatchedMs()).toBe(10000);
  });

  it("Shorts를 본 뒤 일반 영상으로 오면 숨겨진 Shorts 플레이어가 아니라 일반 플레이어를 잰다", async () => {
    const section = await loadMultiVideoSection(
      "https://www.youtube.com/watch?v=abc",
    );
    const hiddenShorts = createFakeVideoElement({ width: 0, height: 0 });
    const watch = createFakeVideoElement({ paused: false });
    section.page.videos = [hiddenShorts, watch];

    section.reset();
    vi.setSystemTime(10000);

    expect(section.currentWatchedMs()).toBe(10000);
  });

  it("전환 순간에 없던 <video>가 나중에 재생을 시작하면 그쪽으로 옮겨 잰다", async () => {
    const section = await loadMultiVideoSection(
      "https://www.youtube.com/shorts/abc",
    );
    section.reset(); // 아직 <video>가 없다

    const shorts = createFakeVideoElement({ paused: true });
    section.page.videos = [shorts];
    vi.setSystemTime(2000);
    section.play(shorts);
    vi.setSystemTime(12000);

    expect(section.currentWatchedMs()).toBe(10000);
  });

  it("watch·shorts가 아닌 주소에서 재생된 미리보기로는 옮기지 않는다", async () => {
    const section = await loadMultiVideoSection("https://www.youtube.com/");
    const watch = createFakeVideoElement({ paused: true });
    section.page.videos = [watch];
    section.reset();

    const preview = createFakeVideoElement({ paused: true });
    section.play(preview);
    vi.setSystemTime(10000);

    expect(section.currentWatchedMs()).toBe(0);
  });

  it("같은 엘리먼트로 다음 영상이 이미 재생 중이면(Shorts 넘기기) 전환 직후부터 잰다", async () => {
    const section = await loadMultiVideoSection(
      "https://www.youtube.com/shorts/abc",
    );
    const shorts = createFakeVideoElement({ paused: false });
    section.page.videos = [shorts];
    section.reset();

    // 다음 Shorts가 같은 <video>로 재생을 먼저 시작하고, 그 뒤 전환을 감지했다
    vi.setSystemTime(5000);
    section.reset();
    vi.setSystemTime(15000);

    expect(section.currentWatchedMs()).toBe(10000);
  });
});

// 시청 시간에서 광고·버퍼링·절전처럼 재생 위치가 움직이지 않은 시간을 뺀 실제 재생 시간. 되감아 다시 본 부분도 센다
describe("content.js 실제 재생 시간(playedSeconds) — 재생 위치로 잰다", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function startSection(options = {}) {
    const videoEl = createFakeVideoElement({ position: 0, ...options });
    const section = await loadVideoTrackingSection(videoEl);
    section.reset();
    return {
      videoEl,
      played: () => section.snapshot().playedSeconds,
      watched: () => section.snapshot().watchedSeconds,
    };
  }

  it("끊김 없이 재생하면 시청 시간과 같다", async () => {
    const { videoEl, played, watched } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 30);

    expect(played()).toBe(30);
    expect(watched()).toBe(30);
  });

  it("재생하지 않았으면 0이다", async () => {
    const { played } = await startSection();
    vi.setSystemTime(20000);

    expect(played()).toBe(0);
  });

  it("되감아 다시 본 부분도 센다", async () => {
    const { videoEl, played, watched } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 60);
    seekTo(videoEl, 30);
    playFor(videoEl, 60); // 30초 → 90초

    expect(played()).toBe(120);
    expect(watched()).toBe(120);
  });

  it("반복 재생한 만큼 센다", async () => {
    const DURATION = 20;
    const { videoEl, played, watched } = await startSection();
    startPlaying(videoEl);
    for (let i = 0; i < 3; i++) {
      playFor(videoEl, DURATION);
      seekTo(videoEl, 0); // 반복 재생은 끝에서 처음으로 탐색한다
    }

    expect(played()).toBe(60);
    expect(watched()).toBe(60);
  });

  it("탐색 이벤트 없이 처음으로 돌아가며 반복해도 되돌아간 위치를 빼지 않는다", async () => {
    const DURATION = 20;
    const { videoEl, played } = await startSection();
    startPlaying(videoEl);
    for (let i = 0; i < 3; i++) {
      playFor(videoEl, DURATION);
      videoEl.currentTime = 0;
      videoEl.dispatch("timeupdate");
    }

    expect(played()).toBe(60);
  });

  it("배속이어도 실제로 흐른 시간으로 센다(2배속으로 영상 30초 분량을 보면 15초)", async () => {
    const { videoEl, played, watched } = await startSection({
      playbackRate: 2,
    });
    startPlaying(videoEl);
    playFor(videoEl, 15);

    expect(videoEl.currentTime).toBe(30);
    expect(played()).toBe(15);
    expect(watched()).toBe(15);
  });

  // 마지막 배속 하나로 나누면 30초 위치 ÷ 2 = 15초가 된다
  it("재생 중 배속을 바꿔도 그때 배속으로 나눠 실제 시간으로 센다", async () => {
    const { videoEl, played, watched } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 10);
    changeRate(videoEl, 2);
    playFor(videoEl, 10);

    expect(videoEl.currentTime).toBe(30);
    expect(played()).toBe(20);
    expect(watched()).toBe(20);
  });

  // 앞 125ms는 1배속, 뒤 125ms는 2배속이다. 위치 변화 0.375초를 모두 새 배속 2로 나누면 0.1875초로 덜 센다
  it("두 timeupdate 사이에 배속을 높여도 바꾸기 전 구간은 그 전 배속으로 센다", async () => {
    const { videoEl, played } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 10);
    vi.setSystemTime(Date.now() + 125);
    changeRate(videoEl, 2);
    vi.setSystemTime(Date.now() + 125);
    videoEl.dispatch("timeupdate");

    expect(played()).toBe(10.25);
  });

  // 배속이 바뀌는 순간 그 전 배속(2)으로 먼저 센다. 위치 변화를 모두 낮아진 배속(1)으로 나누면 흐른 시간보다 커진다
  it("두 timeupdate 사이에 배속을 낮춰도 흐른 시간보다 많이 세지 않는다", async () => {
    const { videoEl, played } = await startSection({ playbackRate: 2 });
    startPlaying(videoEl);
    playFor(videoEl, 10);
    vi.setSystemTime(Date.now() + 125);
    changeRate(videoEl, 1);
    vi.setSystemTime(Date.now() + 125);
    videoEl.dispatch("timeupdate");

    expect(played()).toBe(10.25);
  });

  // 배속이 바뀐 것을 알리는 ratechange를 받지 못하면 2배속으로 움직인 위치까지 1로 나눈다. 흐른 시간 상한이 막는다
  it("배속 변경 이벤트를 놓쳐도 흐른 시간보다 많이 세지 않는다", async () => {
    const { videoEl, played } = await startSection({ playbackRate: 2 });
    startPlaying(videoEl);
    playFor(videoEl, 10);
    vi.setSystemTime(Date.now() + 125);
    const position = videoEl.currentTime;
    videoEl.currentTime = position; // 이 시점부터 새 배속으로 움직인다
    videoEl.playbackRate = 1; // ratechange는 보내지 않는다
    vi.setSystemTime(Date.now() + 125);
    videoEl.dispatch("timeupdate");

    expect(played()).toBe(10.25);
  });

  it("시작 전 광고는 세지 않는다", async () => {
    const { videoEl, played, watched } = await startSection();
    videoEl.player.ad = true;
    startPlaying(videoEl);
    playFor(videoEl, 15);
    // 광고가 끝나면 본 영상이 처음부터 실리며 위치가 바뀐다
    videoEl.player.ad = false;
    videoEl.currentTime = 0;
    videoEl.dispatch("timeupdate");
    playFor(videoEl, 10);

    expect(played()).toBe(10);
    expect(watched()).toBe(25);
  });

  it("중간 광고는 세지 않고, 광고 뒤 이어 본 부분은 센다", async () => {
    const { videoEl, played, watched } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 20);
    videoEl.player.ad = true;
    videoEl.currentTime = 0; // 광고 영상의 위치
    videoEl.dispatch("timeupdate");
    playFor(videoEl, 10);
    videoEl.player.ad = false;
    videoEl.currentTime = 20;
    videoEl.dispatch("timeupdate");
    playFor(videoEl, 10);

    expect(played()).toBe(30);
    expect(watched()).toBe(40);
  });

  it("일시정지한 동안은 늘지 않고, 멈춘 위치까지는 센다", async () => {
    const { videoEl, played } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 10);
    vi.setSystemTime(Date.now() + 125); // 다음 timeupdate 전에 멈춘다
    pausePlaying(videoEl);
    vi.setSystemTime(Date.now() + 60000);

    expect(played()).toBe(10.125);

    startPlaying(videoEl);
    playFor(videoEl, 5);
    expect(played()).toBe(15.125);
  });

  it("멈춤 이벤트 없이 벽시계만 흐르면(절전 등) 위치가 움직인 만큼만 센다", async () => {
    const { videoEl, played, watched } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 10);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    // 깨어난 뒤 위치는 잠들기 전 자리에서 이어진다
    videoEl.currentTime = 10.25;
    videoEl.dispatch("timeupdate");

    expect(played()).toBe(10.25);
    expect(watched()).toBe(3610);
  });

  it("탐색에 시간이 걸려도 그동안과 건너뛴 구간은 세지 않는다", async () => {
    const { videoEl, played } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 60);
    videoEl.currentTime = 61;
    videoEl.dispatch("seeking");
    vi.setSystemTime(Date.now() + 2000);
    videoEl.currentTime = 61; // 탐색이 끝날 때까지 위치는 움직이지 않는다
    videoEl.dispatch("timeupdate");
    videoEl.dispatch("seeked");
    playFor(videoEl, 10);

    expect(played()).toBe(70);
  });

  // 탐색 중에는 시청 구간이 닫혀 있다. seeked 전에 온 timeupdate로 기준점을 만들면, 그 뒤 진행분이 시청 시간에는 없이 실제 재생 시간에만 들어간다
  it("탐색 중 seeked 전에 온 timeupdate로는 기준점을 만들지 않아 시청 시간을 넘지 않는다", async () => {
    const { videoEl, played, watched } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 10);
    videoEl.currentTime = 30;
    videoEl.dispatch("seeking");
    videoEl.dispatch("timeupdate");
    vi.setSystemTime(Date.now() + 100); // seeked 전에 위치가 진행한다
    videoEl.dispatch("seeked");
    playFor(videoEl, 1);

    expect(watched()).toBe(11);
    expect(played()).toBe(11);
  });

  it("탐색 이벤트 없이 위치가 크게 앞으로 뛰면(다음 영상이 같은 <video>에 실림 등) 그 사이는 세지 않는다", async () => {
    const { videoEl, played } = await startSection();
    startPlaying(videoEl);
    playFor(videoEl, 10);
    vi.setSystemTime(Date.now() + 2000); // 다음 영상이 실리는 데 걸린 시간
    videoEl.currentTime = 1800;
    videoEl.dispatch("timeupdate");
    playFor(videoEl, 1);

    expect(played()).toBe(11);
  });

  it("배속 변경·탐색·광고·절전이 섞여도 시청 시간을 넘지 않는다", async () => {
    const { videoEl, played, watched } = await startSection({
      playbackRate: 2,
    });
    startPlaying(videoEl);
    playFor(videoEl, 10);
    seekTo(videoEl, 5);
    changeRate(videoEl, 0.5);
    playFor(videoEl, 10);
    videoEl.player.ad = true;
    videoEl.currentTime = 0;
    videoEl.dispatch("timeupdate");
    playFor(videoEl, 5);
    videoEl.player.ad = false;
    videoEl.currentTime = 10;
    videoEl.dispatch("timeupdate");
    vi.setSystemTime(Date.now() + 60000);
    videoEl.currentTime = 10.25;
    videoEl.dispatch("timeupdate");

    expect(played()).toBe(20.5);
    expect(played()).toBeLessThanOrEqual(watched());
  });

  it("재생 중 위치를 읽지 못하면 모름(null)이고, 시청 시간은 그대로 잰다", async () => {
    const videoEl = createFakeVideoElement({ paused: false });
    const section = await loadVideoTrackingSection(videoEl);
    section.reset();
    vi.setSystemTime(10000);

    expect(section.snapshot().playedSeconds).toBeNull();
    expect(section.snapshot().watchedSeconds).toBe(10);
  });

  it("다음 영상으로 리셋하면 0부터 다시 센다", async () => {
    const videoEl = createFakeVideoElement({ position: 0 });
    const section = await loadVideoTrackingSection(videoEl);
    section.reset();
    startPlaying(videoEl);
    playFor(videoEl, 10);

    section.reset();
    playFor(videoEl, 5);
    expect(section.snapshot().playedSeconds).toBe(5);
  });

  it("재고 있지 않던 <video>가 재생을 시작하면 그 <video>의 위치부터 센다", async () => {
    const section = await loadMultiVideoSection(
      "https://www.youtube.com/watch?v=abc",
    );
    const first = createFakeVideoElement({ position: 0 });
    section.page.videos = [first];
    section.reset();
    section.play(first);
    playFor(first, 10);
    pausePlaying(first);

    const second = createFakeVideoElement({ position: 100 });
    section.page.videos = [first, second];
    section.play(second);
    playFor(second, 5);

    expect(section.snapshot().playedSeconds).toBe(15);
  });
});

async function loadTrackedVideoIdentityHelpers() {
  const { api } = await loadContent();
  return {
    remember: api.rememberTrackedVideo,
    capture: api.captureTrackedVideoIdentity,
  };
}

// pagehide 핸들러 — 코드리뷰 지적 회귀 테스트(탭 종료 시에도 공유 lastRecordedVideo가
// 아니라 이 탭 자신의 trackedVideoIdentity만 써야 한다). content.js가 window에 등록한
// 실제 핸들러를 받아 실행하고, applyWatchStatsPatch의 로컬 저장 결과로 검증한다.
async function loadPagehideHandler(sharedStorage, fetchMock) {
  let pagehide = null;
  let video = null;
  const { api } = await loadContent({
    chrome: {
      runtime: { id: "fake-extension-id" },
      storage: { local: sharedStorage },
    },
    fetch: fetchMock,
    window: {
      addEventListener: (type, cb) => {
        if (type === "pagehide") pagehide = cb;
      },
    },
    document: { querySelector: () => video },
    console: { log: () => {}, warn: () => {} },
  });
  return {
    api,
    pagehide: () => pagehide(),
    // 0초부터 seconds초까지 재생한 뒤 멈춘다 — 닫힌 구간 seconds초만 남는다
    watchThenPause(seconds) {
      const videoEl = createFakeVideoElement({ paused: false });
      video = videoEl;
      api.resetWatchTracker();
      vi.setSystemTime(seconds * 1000);
      videoEl.paused = true;
      videoEl.dispatch("pause");
    },
  };
}

// 재고 있는 영상의 시청시간을 체크포인트 간격마다·탭 종료 시 체크포인트 키에 남긴다
async function loadCheckpointSection() {
  const store = {};
  let pagehide = null;
  let video = null;
  const { api } = await loadContent({
    chrome: {
      runtime: { id: "fake-extension-id" },
      storage: {
        local: {
          get: async () => ({}),
          set: async (obj) => {
            Object.assign(store, obj);
          },
        },
      },
    },
    window: {
      addEventListener: (type, cb) => {
        if (type === "pagehide") pagehide = cb;
      },
    },
    document: { querySelector: () => video },
    console: { log: () => {}, warn: () => {} },
  });
  return {
    api,
    store,
    pagehide: () => pagehide(),
    // 새 영상이 재생 중인 상태로 전환되고(리셋), 그 영상의 기록이 끝난 순간(remember)
    startVideo(eventId) {
      video = createFakeVideoElement({ paused: false });
      api.resetWatchTracker();
      if (eventId) api.rememberTrackedVideo("s1", eventId);
    },
  };
}

describe("content.js 시청시간 체크포인트", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("접두사는 storage.js와 같고, 쓰는 간격은 오래됐다고 보는 기준보다 짧다", async () => {
    const { api } = await loadCheckpointSection();
    const storage = await import("../storage.js");

    expect(api.WATCH_CHECKPOINT_PREFIX).toBe(storage.WATCH_CHECKPOINT_PREFIX);
    expect(api.WATCH_CHECKPOINT_INTERVAL_MS).toBeLessThan(
      storage.WATCH_CHECKPOINT_STALE_MS,
    );
  });

  it("재고 있는 영상의 시청시간을 체크포인트 간격마다 그 영상의 체크포인트 키에 덮어쓴다", async () => {
    const section = await loadCheckpointSection();
    const INTERVAL = section.api.WATCH_CHECKPOINT_INTERVAL_MS;
    section.startVideo("e1");

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(section.store.watchcp__e1).toMatchObject({
      sessionId: "s1",
      eventId: "e1",
      watchedSeconds: INTERVAL / 1000,
      at: INTERVAL,
    });

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(section.store.watchcp__e1).toMatchObject({
      watchedSeconds: (2 * INTERVAL) / 1000,
      at: 2 * INTERVAL,
    });
  });

  it("다음 영상으로 넘어가 기록이 끝나기 전에는 이전 영상 체크포인트를 0에 가깝게 덮지 않는다", async () => {
    const section = await loadCheckpointSection();
    const INTERVAL = section.api.WATCH_CHECKPOINT_INTERVAL_MS;
    section.startVideo("e1");
    await vi.advanceTimersByTimeAsync(INTERVAL);

    section.startVideo(null); // 리셋됐지만 새 영상 기록 전
    await vi.advanceTimersByTimeAsync(INTERVAL);

    expect(section.store.watchcp__e1).toMatchObject({
      watchedSeconds: INTERVAL / 1000,
    });
    expect(
      Object.keys(section.store).filter((k) => k.startsWith("watchcp__")),
    ).toEqual(["watchcp__e1"]);
  });

  it("다음 영상의 기록이 끝나면 새 eventId 키에 쓴다", async () => {
    const section = await loadCheckpointSection();
    const INTERVAL = section.api.WATCH_CHECKPOINT_INTERVAL_MS;
    section.startVideo("e1");
    await vi.advanceTimersByTimeAsync(INTERVAL);

    section.startVideo("e2");
    await vi.advanceTimersByTimeAsync(INTERVAL);

    expect(section.store.watchcp__e1).toMatchObject({
      watchedSeconds: INTERVAL / 1000,
    });
    expect(section.store.watchcp__e2).toMatchObject({
      eventId: "e2",
      watchedSeconds: INTERVAL / 1000,
    });
  });

  it("탭을 닫으면(pagehide) 다음 주기를 기다리지 않고 그 시점까지의 값을 남긴다", async () => {
    const section = await loadCheckpointSection();
    section.startVideo("e1");
    vi.setSystemTime(7000);

    section.pagehide();

    expect(section.store.watchcp__e1).toMatchObject({
      watchedSeconds: 7,
      at: 7000,
    });
  });
});

// 재생 위치를 테스트가 직접 옮기는 <video>. 옮기지 않으면 재생 상태여도 위치가 그대로다(버퍼링·멈춘 라이브)
function createSteppedVideoElement() {
  const el = createFakeVideoElement({ paused: false });
  el.position = 0;
  Object.defineProperty(el, "currentTime", { get: () => el.position });
  return el;
}

// 재생 중에는 체크포인트가 마지막 시청 시각(lastWatchedAt)을 같은 쓰기에 남겨 세션이 닫히지 않게 한다
async function loadSessionExtendSection() {
  const store = {};
  const setCalls = [];
  const changeListeners = [];
  let video = null;
  const { api, documentListeners } = await loadContent({
    chrome: {
      runtime: { id: "fake-extension-id" },
      storage: {
        local: {
          get: async () => ({}),
          set: async (obj) => {
            setCalls.push(Object.keys(obj).sort());
            Object.assign(store, obj);
          },
        },
        onChanged: { addListener: (cb) => changeListeners.push(cb) },
      },
    },
    document: { querySelector: () => video },
    console: { log: () => {}, warn: () => {} },
  });
  const INTERVAL = api.WATCH_CHECKPOINT_INTERVAL_MS;
  return {
    api,
    setCalls,
    // 재생 중인 영상에 들어와 기록이 끝난 순간
    startVideo({
      sessionId = "s1",
      eventId = "e1",
      el = createSteppedVideoElement(),
    } = {}) {
      video = el;
      api.resetWatchTracker();
      api.rememberTrackedVideo(sessionId, eventId, "v1");
      return el;
    },
    setHidden(value) {
      globalThis.document.hidden = value;
      for (const cb of documentListeners.visibilitychange) cb();
    },
    emitSessionChange(oldValue, newValue) {
      for (const cb of changeListeners) {
        cb({ currentSession: { oldValue, newValue } }, "local");
      }
    },
    // 다른 탭이 마지막 시청 시각을 썼다는 변경 알림
    emitLastWatchedAt(value) {
      for (const cb of changeListeners) {
        cb({ lastWatchedAt: { newValue: value } }, "local");
      }
    },
    // 다음 체크포인트가 쓴 마지막 시청 시각(쓰지 않았으면 undefined)
    async nextCheckpoint() {
      delete store.lastWatchedAt;
      await vi.advanceTimersByTimeAsync(INTERVAL);
      return store.lastWatchedAt;
    },
  };
}

describe("content.js 재생 중에는 세션을 닫지 않는다 — 체크포인트가 마지막 시청 시각을 갱신한다", () => {
  const HOUR = 60 * 60;
  const iso = (ms) => new Date(ms).toISOString();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("재생 위치가 움직였으면 체크포인트와 같은 쓰기에 마지막 시청 시각을 지금으로 쓴다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();

    video.position += 10;
    expect(await section.nextCheckpoint()).toBe(iso(10000));
    expect(section.setCalls).toEqual([["lastWatchedAt", "watchcp__e1"]]);
  });

  it("일시정지 중에는 쓰지 않는다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();
    video.position += 10;
    await section.nextCheckpoint();

    pausePlaying(video);
    expect(await section.nextCheckpoint()).toBeUndefined();
  });

  it("재생 상태여도 재생 위치가 멈춰 있으면(버퍼링·멈춘 라이브) 쓰지 않고, 다시 움직이면 쓴다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();

    expect(await section.nextCheckpoint()).toBeUndefined();
    video.position += 10;
    expect(await section.nextCheckpoint()).toBe(iso(20000));
  });

  it("일시정지 이벤트 없이 시간이 크게 건너뛰면(절전) 쓰지 않고, 깨어나 다시 재생돼도 마지막 시청 뒤 10분이 지났으면 쓰지 않는다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();
    video.position += 10;
    await section.nextCheckpoint();

    // 절전 중에는 재생 위치도 체크포인트 주기도 멈춘다
    vi.setSystemTime(Date.now() + 2 * HOUR * 1000);
    expect(await section.nextCheckpoint()).toBeUndefined();

    // 알람이 아직 닫지 못한 세션이라 되살리지 않는다
    video.position += 10;
    expect(await section.nextCheckpoint()).toBeUndefined();
  });

  it("재생 위치를 읽지 못하는 플레이어는 재생 구간이 열려 있을 때만 쓴다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo({
      el: createFakeVideoElement({ paused: false }),
    });

    expect(await section.nextCheckpoint()).toBe(iso(10000));
    pausePlaying(video);
    expect(await section.nextCheckpoint()).toBeUndefined();
  });

  it("숨은 탭은 그 기록의 시청 시간이 3시간 미만일 때만 쓰고, 3시간이 되면 멈춘다. 다시 보이면 쓴다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();
    section.setHidden(true);

    // 체크포인트를 하나씩 돌리지 않고 3시간 20초 전까지 재생한다
    const played = 3 * HOUR - 20;
    vi.setSystemTime(Date.now() + played * 1000);
    video.position += played + 10;
    expect(await section.nextCheckpoint()).toBeDefined(); // 시청 시간 3시간 - 10초

    video.position += 10;
    expect(await section.nextCheckpoint()).toBeUndefined(); // 시청 시간 3시간

    section.setHidden(false);
    video.position += 10;
    expect(await section.nextCheckpoint()).toBeDefined();
  });

  it("보이는 탭은 시청 시간이 3시간을 넘어도 쓴다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();

    const played = 4 * HOUR;
    vi.setSystemTime(Date.now() + played * 1000);
    video.position += played + 10;
    expect(await section.nextCheckpoint()).toBeDefined();
  });

  it("숨은 탭 상한은 서버 집계의 백그라운드 전환 기록 상한과 같다", async () => {
    const { api } = await loadSessionExtendSection();
    const server = require("../../server/pipeline/viewing-aggregate.js");

    expect(api.BACKGROUND_WATCH_CAP_SECONDS).toBe(
      server.BACKGROUND_WATCH_CAP_SECONDS,
    );
  });

  it("재는 기록의 세션이 닫히면(현재 세션이 비거나 다른 세션으로 바뀜) 계속 재생해도 쓰지 않는다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo({ sessionId: "s1" });

    section.emitSessionChange(
      { sessionId: "s1", videoCount: 1 },
      { sessionId: "s1", videoCount: 2 },
    );
    video.position += 10;
    expect(await section.nextCheckpoint()).toBeDefined(); // 같은 세션에 영상만 늘었다

    section.emitSessionChange({ sessionId: "s1", videoCount: 2 }, null);
    video.position += 10;
    expect(await section.nextCheckpoint()).toBeUndefined();

    section.emitSessionChange(null, { sessionId: "s2", videoCount: 1 });
    video.position += 10;
    expect(await section.nextCheckpoint()).toBeUndefined();
  });

  it("앞 세션이 닫혔다는 알림이 새 기록 뒤에 늦게 와도 새 기록의 세션은 계속 늘린다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo({ sessionId: "s2", eventId: "e2" });

    section.emitSessionChange({ sessionId: "s1", videoCount: 3 }, null);
    video.position += 10;
    expect(await section.nextCheckpoint()).toBeDefined();
  });

  it("앞 세션을 닫는 사이 시작된 이 기록의 세션이 비었다가 되돌려지면 계속 늘린다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo({ sessionId: "s2", eventId: "e2" });

    // background가 앞 세션을 닫으며 현재 세션을 비운 뒤, 그 사이 시작된 세션을 되돌린다
    section.emitSessionChange({ sessionId: "s2", videoCount: 1 }, null);
    section.emitSessionChange(null, { sessionId: "s2", videoCount: 1 });
    video.position += 10;
    expect(await section.nextCheckpoint()).toBeDefined();
  });

  it("두 탭 중 한 탭을 멈춰도 다른 탭이 재생 중이면 체크포인트마다 지금으로 써 뒤로 가지 않고, 둘 다 멈추면 마지막 재생 때 값에 머문다", async () => {
    const store = {};
    const changeListeners = [];
    // 탭마다 따로 불러온 content.js가 저장소 하나를 같이 쓴다. 실제 크롬처럼 쓰기마다 모든 탭에 변경 알림이 간다.
    // 불러올 때의 <video>에 연결되므로 불러오자마자 시작한다
    const openTab = async (eventId) => {
      const el = createSteppedVideoElement();
      const { api } = await loadContent({
        chrome: {
          runtime: { id: "fake-extension-id" },
          storage: {
            local: {
              get: async () => ({}),
              set: async (obj) => {
                const changes = Object.fromEntries(
                  Object.entries(obj).map(([key, newValue]) => [
                    key,
                    { oldValue: store[key], newValue },
                  ]),
                );
                Object.assign(store, obj);
                for (const cb of changeListeners) cb(changes, "local");
              },
            },
            onChanged: { addListener: (cb) => changeListeners.push(cb) },
          },
        },
        document: { querySelector: () => el },
        console: { log: () => {}, warn: () => {} },
      });
      api.resetWatchTracker();
      api.rememberTrackedVideo("s1", eventId, `v-${eventId}`);
      return { api, el };
    };
    const tabA = await openTab("eA");
    const tabB = await openTab("eB");
    const INTERVAL = tabA.api.WATCH_CHECKPOINT_INTERVAL_MS;
    const written = [];
    const checkpoint = async (ms = INTERVAL) => {
      await vi.advanceTimersByTimeAsync(ms);
      written.push(store.lastWatchedAt);
    };

    tabA.el.position += 10;
    tabB.el.position += 10;
    await checkpoint(); // 10초: 둘 다 재생 중

    // B는 15초에 멈춘다. 다음 체크포인트에서 B가 쓸 값은 멈춘 시각(15초)이지만, A가 쓴 더 늦은 값(20초)을 알아 덮지 않는다
    await vi.advanceTimersByTimeAsync(INTERVAL / 2);
    tabB.el.position += 5;
    pausePlaying(tabB.el);
    tabA.el.position += 10;
    await checkpoint(INTERVAL / 2); // 20초

    tabA.el.position += 10;
    await checkpoint(); // 30초: A만 재생 중

    pausePlaying(tabA.el);
    await checkpoint(); // 40초: 둘 다 멈춤

    expect(written).toEqual([iso(10000), iso(20000), iso(30000), iso(30000)]);
  });

  it("멈춘 뒤 다음 체크포인트가 늦게 돌아도(10분보다 짧은 절전) 깬 시각이 아니라 멈춘 시각을 쓴다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();
    video.position += 10;
    await section.nextCheckpoint(); // 10초

    await vi.advanceTimersByTimeAsync(5000);
    video.position += 5;
    pausePlaying(video); // 15초에 멈춤
    // 멈추자마자 잠들어 체크포인트 주기가 5분 동안 돌지 않는다
    vi.setSystemTime(Date.now() + 5 * 60 * 1000);
    expect(await section.nextCheckpoint()).toBe(iso(15000));
  });

  it("절전할 때 멈춤 없이 잠들고 깰 때 멈춰도(10분보다 짧은 절전) 깬 시각이 아니라 잠들기 직전 시각을 쓴다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();
    video.position += 10;
    await section.nextCheckpoint(); // 10초

    // 마지막으로 읽은 뒤 0.2초 더 재생하다 잠들고 3분 뒤 깨어 멈춘다. 깬 뒤 처음 읽은 위치는 그 0.2초만큼 앞서 있다
    vi.setSystemTime(Date.now() + 3 * 60 * 1000);
    video.position += 0.2;
    pausePlaying(video);
    expect(await section.nextCheckpoint()).toBe(iso(10200));
  });

  it("다른 탭이 더 늦은 마지막 시청 시각을 써 뒀으면 멈춘 시각으로 덮지 않는다", async () => {
    const section = await loadSessionExtendSection();
    const video = section.startVideo();
    video.position += 10;
    await section.nextCheckpoint(); // 10초

    await vi.advanceTimersByTimeAsync(5000);
    video.position += 5;
    pausePlaying(video); // 15초에 멈춤
    await vi.advanceTimersByTimeAsync(3000);
    section.emitLastWatchedAt(iso(18000)); // 다른 탭은 아직 재생 중
    expect(await section.nextCheckpoint()).toBeUndefined();
  });
});

// 절전처럼 재생 위치가 10분 넘게 멈췄다가 다시 움직이는 경우. 멈춤 이벤트는 없거나 깰 때 온다.
// 깬 뒤 백그라운드 알람(1분마다)보다 체크포인트(10초마다)가 먼저 돌 수 있다
describe("content.js 재생 위치가 10분 넘게 멈췄다 다시 움직이면 앞 세션을 되살리지 않고 새 시청으로 나눈다", () => {
  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const iso = (ms) => new Date(ms).toISOString();
  let browser;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
    browser = createTabBrowser();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 재생 중인 영상에 들어와 2분 본다. 마지막 시청 시각은 2분째 체크포인트 값이다
  async function watchTwoMinutes() {
    const page = await browser.openPage({ videoId: "AAAA", position: 0 });
    startPlaying(page.video());
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    const dump = browser.storage.dump();
    return {
      page,
      el: page.video(),
      sessionId: dump.currentSession.sessionId,
      lastWatchedMs: Date.parse(dump.lastWatchedAt),
    };
  }

  // 절전: 타이머도 재생 위치도 멈춘 채 시계만 흐른다. 멈춤 이벤트는 오지 않는다
  function sleepFor(el, ms) {
    const position = el.currentTime;
    vi.setSystemTime(Date.now() + ms);
    el.currentTime = position;
  }

  // 재생 상태 그대로 위치만 멈춘다(로딩). 다시 움직이면 그 자리부터 흐른다
  function setPositionRate(el, rate) {
    const position = el.currentTime;
    el.currentTime = position;
    el.playbackRate = rate;
  }

  // background 알람처럼 마지막 시청 뒤 10분이 지났을 때만 닫는다
  async function alarm() {
    const { endSession } = await import("../storage.js");
    await endSession({ minIdleMs: 10 * MINUTE });
    await flushPendingMicrotasks(50);
  }

  async function checkpoints(count) {
    await vi.advanceTimersByTimeAsync(count * 10 * SECOND);
    await flushPendingMicrotasks(50);
  }

  it("깬 뒤 재생 위치가 움직여도 마지막 시청 뒤 10분이 지났으면 쓰지 않고, background에 세션 종료 검사를 바로 맡긴다", async () => {
    const { el, lastWatchedMs } = await watchTwoMinutes();

    sleepFor(el, 12 * MINUTE);
    await checkpoints(1);

    expect(browser.storage.dump().lastWatchedAt).toBe(iso(lastWatchedMs));
    expect(browser.sessionTimeoutChecks).toEqual([Date.now()]);
  });

  it("그 뒤 세션이 닫히면 종료 시각은 잠들기 전 마지막 시청 + 10분이고, 다음 체크포인트에서 이어지는 재생을 새 세션의 새 기록으로 나눈다", async () => {
    const { el, sessionId, lastWatchedMs } = await watchTwoMinutes();
    const [first] = browser.recordsOf("AAAA");

    sleepFor(el, 12 * MINUTE);
    await checkpoints(1);
    await alarm();
    expect(browser.storage.dump().sessions).toEqual([
      expect.objectContaining({
        sessionId,
        endTime: iso(lastWatchedMs + 10 * MINUTE),
      }),
    ]);

    await checkpoints(1);
    const [closed, resumed] = browser.recordsOf("AAAA");
    // 앞 기록의 시청 시간에는 잠든 12분이 들어가고 실제 재생 시간에는 빠진다
    expect(closed).toMatchObject({
      eventId: first.eventId,
      watchedSeconds: 2 * 60 + 12 * 60 + 20,
      playedSeconds: 2 * 60 + 20,
    });
    expect(resumed).toMatchObject({ resumedFromEventId: first.eventId });
    const dump = browser.storage.dump();
    expect(dump.currentSession.sessionId).not.toBe(sessionId);
    expect(dump.lastWatchedAt).toBe(iso(Date.now()));
  });

  it("알람이 늦어도 앞 세션이 닫히기 전에는 나누지 않아, 앞 세션이 새 세션에 묶이지 않고 잠들기 전 마지막 시청 + 10분으로 닫힌다", async () => {
    const { el, sessionId, lastWatchedMs } = await watchTwoMinutes();

    sleepFor(el, 12 * MINUTE);
    await checkpoints(3);
    expect(browser.recordsOf("AAAA")).toHaveLength(1);
    expect(browser.storage.dump().lastWatchedAt).toBe(iso(lastWatchedMs));

    await alarm();
    expect(browser.storage.dump().sessions).toEqual([
      expect.objectContaining({
        sessionId,
        endTime: iso(lastWatchedMs + 10 * MINUTE),
      }),
    ]);
  });

  it("깬 직후 알람이 먼저 세션을 닫아도 같은 결과로 나눈다", async () => {
    const { el, sessionId, lastWatchedMs } = await watchTwoMinutes();
    const [first] = browser.recordsOf("AAAA");

    sleepFor(el, 12 * MINUTE);
    await alarm();
    expect(browser.storage.dump().sessions[0].endTime).toBe(
      iso(lastWatchedMs + 10 * MINUTE),
    );

    await checkpoints(2);
    const [, resumed] = browser.recordsOf("AAAA");
    expect(resumed).toMatchObject({ resumedFromEventId: first.eventId });
    expect(browser.storage.dump().currentSession.sessionId).not.toBe(sessionId);
    expect(browser.sessionTimeoutChecks).toEqual([]);
  });

  it("깰 때 멈춤 이벤트가 오고 곧 저절로 다시 재생돼도, 앞 세션을 되살리지 않고 닫힌 뒤 새 기록으로 나눈다", async () => {
    const { el, sessionId, lastWatchedMs } = await watchTwoMinutes();
    const [first] = browser.recordsOf("AAAA");

    sleepFor(el, 12 * MINUTE);
    pausePlaying(el);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    startPlaying(el);
    await checkpoints(1);
    expect(browser.storage.dump().lastWatchedAt).toBe(iso(lastWatchedMs));

    await alarm();
    await checkpoints(1);
    expect(browser.storage.dump().sessions[0]).toMatchObject({
      sessionId,
      endTime: iso(lastWatchedMs + 10 * MINUTE),
    });
    const [, resumed] = browser.recordsOf("AAAA");
    expect(resumed).toMatchObject({ resumedFromEventId: first.eventId });
  });

  it("깬 뒤 잠깐 재생하고 멈춘 사이 세션이 닫히면, 다시 재생하는 순간 새 기록으로 나눈다", async () => {
    const { el } = await watchTwoMinutes();
    const [first] = browser.recordsOf("AAAA");

    sleepFor(el, 12 * MINUTE);
    await checkpoints(1);
    pausePlaying(el);
    await alarm();
    await checkpoints(1);
    expect(browser.recordsOf("AAAA")).toHaveLength(1);

    startPlaying(el);
    await flushPendingMicrotasks(50);
    const [, resumed] = browser.recordsOf("AAAA");
    expect(resumed).toMatchObject({ resumedFromEventId: first.eventId });
  });

  it("깰 때 멈추고 앞 세션이 닫힌 뒤 다시 재생하면, 깬 뒤 읽은 움직임이 잠들기 직전 것이어도 누르는 순간 새 기록으로 나눈다", async () => {
    const { el } = await watchTwoMinutes();
    const [first] = browser.recordsOf("AAAA");

    // 마지막으로 읽은 뒤 0.2초 더 재생하다 잠들고, 깰 때 멈춘다
    sleepFor(el, 12 * MINUTE);
    el.currentTime = el.currentTime + 0.2;
    pausePlaying(el);
    await alarm();
    await checkpoints(1);
    expect(browser.recordsOf("AAAA")).toHaveLength(1);

    startPlaying(el);
    await flushPendingMicrotasks(50);
    const [, resumed] = browser.recordsOf("AAAA");
    expect(resumed).toMatchObject({ resumedFromEventId: first.eventId });
  });

  it("깬 뒤 처음 읽은 움직임이 잠들기 직전 것뿐이고 재생 상태로 위치가 멈춰 있으면(로딩), 앞 세션이 닫혀도 새 기록을 만들지 않고 위치가 다시 움직일 때 나눈다", async () => {
    const { el, sessionId } = await watchTwoMinutes();
    const [first] = browser.recordsOf("AAAA");

    // 마지막으로 읽은 뒤 0.2초 더 재생하다 잠들고, 깬 뒤 멈춤 없이 로딩만 한다
    sleepFor(el, 12 * MINUTE);
    el.currentTime = el.currentTime + 0.2;
    setPositionRate(el, 0);
    await checkpoints(1);
    await alarm();
    await checkpoints(3);
    expect(browser.recordsOf("AAAA")).toHaveLength(1);

    setPositionRate(el, 1);
    await checkpoints(1);
    const [, resumed] = browser.recordsOf("AAAA");
    expect(resumed).toMatchObject({ resumedFromEventId: first.eventId });
    expect(browser.storage.dump().currentSession.sessionId).not.toBe(sessionId);
  });

  it("10분보다 짧게 잠들었으면 깬 뒤 그대로 마지막 시청 시각을 쓰고 새 기록을 만들지 않는다", async () => {
    const { el } = await watchTwoMinutes();

    sleepFor(el, 8 * MINUTE);
    await checkpoints(2);

    expect(browser.storage.dump().lastWatchedAt).toBe(iso(Date.now()));
    expect(browser.recordsOf("AAAA")).toHaveLength(1);
    expect(browser.sessionTimeoutChecks).toEqual([]);
  });

  it("다른 탭이 마지막 시청 시각을 갱신해 세션이 살아 있는 동안 이 탭만 위치가 10분 넘게 멈췄다 움직이면, 같은 세션의 새 기록으로 나눈다", async () => {
    const { el, sessionId } = await watchTwoMinutes();
    const [first] = browser.recordsOf("AAAA");

    setPositionRate(el, 0);
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      // 다른 탭의 재생 중 체크포인트
      await browser.storage.set({ lastWatchedAt: iso(Date.now()) });
    }
    setPositionRate(el, 1);
    await checkpoints(2);

    const [, resumed] = browser.recordsOf("AAAA");
    expect(resumed).toMatchObject({ resumedFromEventId: first.eventId });
    expect(browser.storage.dump().currentSession).toMatchObject({
      sessionId,
      videoCount: 1,
    });
    expect(browser.sessionTimeoutChecks).toEqual([]);
  });

  it("영상을 연 뒤 위치가 한 번도 움직이지 않은 채(시작부터 로딩) 10분 넘게 지나고 움직여도, 앞 세션이 닫힌 뒤 새 기록으로 나눈다", async () => {
    const page = await browser.openPage({ videoId: "AAAA", position: 0 });
    const el = page.video();
    const { currentSession, lastWatchedAt } = browser.storage.dump();
    const [first] = browser.recordsOf("AAAA");
    setPositionRate(el, 0);
    startPlaying(el);

    await checkpoints(66); // 11분
    await alarm();
    expect(browser.storage.dump().sessions[0]).toMatchObject({
      sessionId: currentSession.sessionId,
      endTime: iso(Date.parse(lastWatchedAt) + 10 * MINUTE),
    });

    setPositionRate(el, 1);
    await checkpoints(2);
    const [, resumed] = browser.recordsOf("AAAA");
    expect(resumed).toMatchObject({ resumedFromEventId: first.eventId });
    expect(browser.storage.dump().currentSession.sessionId).not.toBe(
      currentSession.sessionId,
    );
  });

  it("숨은 탭이 3시간 상한에 걸려 세션이 닫혀도, 위치가 계속 움직이며 재생 중이면 새 기록을 만들지 않는다", async () => {
    const page = await browser.openPage({
      videoId: "AAAA",
      position: 0,
      hidden: true,
    });
    startPlaying(page.video());
    await vi.advanceTimersByTimeAsync(3 * HOUR + 10 * MINUTE);
    await alarm();
    expect(browser.storage.dump().currentSession).toBeNull();

    await checkpoints(6);
    expect(browser.recordsOf("AAAA")).toHaveLength(1);
    expect(browser.storage.dump().currentSession).toBeNull();
    expect(browser.sessionTimeoutChecks).toEqual([]);
  });
});

// 같은 탭에서 같은 영상을 다시 열 때 이어 쓰려고, 체크포인트와 함께 이 탭의 마지막 기록을 남긴다
async function loadTabWatchSection({
  sendMessage = async () => 7,
  set = null,
} = {}) {
  const store = {};
  const setCalls = [];
  let pagehide = null;
  let video = null;
  const runtime = { id: "fake-extension-id" };
  if (sendMessage) runtime.sendMessage = vi.fn(sendMessage);
  const { api } = await loadContent({
    chrome: {
      runtime,
      storage: {
        local: {
          get: async () => ({}),
          set:
            set ??
            (async (obj) => {
              setCalls.push(Object.keys(obj).sort());
              Object.assign(store, obj);
            }),
        },
      },
    },
    window: {
      addEventListener: (type, cb) => {
        if (type === "pagehide") pagehide = cb;
      },
    },
    document: { querySelector: () => video },
    console: { log: () => {}, warn: () => {} },
  });
  await flushPendingMicrotasks(); // 탭 번호 응답을 받는다
  return {
    api,
    store,
    setCalls,
    sendMessage: runtime.sendMessage,
    pagehide: () => pagehide(),
    // 영상에 들어와(리셋) 기록이 끝난 순간(remember)
    startVideo({ playing = true } = {}) {
      video = createFakeVideoElement({ paused: !playing });
      api.resetWatchTracker();
      api.rememberTrackedVideo("s1", "e1", "v1");
      return video;
    },
  };
}

describe("content.js 탭별 마지막 기록(tabwatch__)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("접두사는 storage.js와 같고, 페이지를 열 때 background에 탭 번호를 한 번 묻는다", async () => {
    const section = await loadTabWatchSection();
    const storage = await import("../storage.js");

    expect(section.api.TAB_WATCH_PREFIX).toBe(storage.TAB_WATCH_PREFIX);
    expect(section.sendMessage).toHaveBeenCalledTimes(1);
    expect(section.sendMessage).toHaveBeenCalledWith({ type: "get-tab-id" });
  });

  it("체크포인트 간격마다 체크포인트와 한 번의 쓰기로 이 탭의 마지막 기록을 덮어쓴다", async () => {
    const section = await loadTabWatchSection();
    const INTERVAL = section.api.WATCH_CHECKPOINT_INTERVAL_MS;
    section.startVideo();

    await vi.advanceTimersByTimeAsync(INTERVAL);

    expect(section.store.tabwatch__7).toEqual({
      videoId: "v1",
      sessionId: "s1",
      eventId: "e1",
      watchedSeconds: INTERVAL / 1000,
      wasBackgrounded: 0,
      // 이 테스트의 <video>는 재생 위치가 없어 실제 재생 시간은 모름이다
      playedSeconds: null,
      endedAt: INTERVAL,
    });
    // 재생 중이라 마지막 시청 시각도 같은 쓰기에 들어간다
    expect(section.setCalls).toEqual([
      ["lastWatchedAt", "tabwatch__7", "watchcp__e1"],
    ]);

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(section.store.tabwatch__7).toMatchObject({
      watchedSeconds: (2 * INTERVAL) / 1000,
      endedAt: 2 * INTERVAL,
    });
  });

  it("일시정지 중에는 마지막 재생 시각(endedAt)을 갱신하지 않는다", async () => {
    const section = await loadTabWatchSection();
    const INTERVAL = section.api.WATCH_CHECKPOINT_INTERVAL_MS;
    const video = section.startVideo();
    await vi.advanceTimersByTimeAsync(20000);
    video.paused = true;
    video.dispatch("pause");

    await vi.advanceTimersByTimeAsync(INTERVAL); // 멈춘 뒤 첫 주기
    expect(section.store.tabwatch__7).toMatchObject({
      watchedSeconds: 20,
      endedAt: 20000,
    });

    await vi.advanceTimersByTimeAsync(INTERVAL); // 그다음 주기
    expect(section.store.tabwatch__7).toMatchObject({
      watchedSeconds: 20,
      endedAt: 20000,
    });
  });

  it("한 번도 재생하지 않았으면 영상에 들어온 시각을 endedAt으로 쓴다", async () => {
    const section = await loadTabWatchSection();
    const INTERVAL = section.api.WATCH_CHECKPOINT_INTERVAL_MS;
    await vi.advanceTimersByTimeAsync(5000);
    section.startVideo({ playing: false });

    await vi.advanceTimersByTimeAsync(INTERVAL); // 들어온 뒤 첫 주기

    expect(section.store.tabwatch__7).toMatchObject({
      watchedSeconds: 0,
      endedAt: 5000,
    });
  });

  it("탭을 닫으면(pagehide) 그 시점까지의 값을 남긴다", async () => {
    const section = await loadTabWatchSection();
    section.startVideo();
    vi.setSystemTime(7000);

    section.pagehide();

    expect(section.store.tabwatch__7).toMatchObject({
      eventId: "e1",
      watchedSeconds: 7,
      endedAt: 7000,
    });
  });

  it("탭 번호를 받지 못하면 지금처럼 체크포인트만 쓴다", async () => {
    const section = await loadTabWatchSection({
      sendMessage: async () => {
        throw new Error("Could not establish connection");
      },
    });
    section.startVideo();

    await vi.advanceTimersByTimeAsync(section.api.WATCH_CHECKPOINT_INTERVAL_MS);

    expect(section.setCalls).toEqual([["lastWatchedAt", "watchcp__e1"]]);
  });

  it("탭 번호를 물을 수 없는 환경(runtime.sendMessage 없음)에서도 로드되고 체크포인트만 쓴다", async () => {
    const section = await loadTabWatchSection({ sendMessage: null });
    section.startVideo();

    await vi.advanceTimersByTimeAsync(section.api.WATCH_CHECKPOINT_INTERVAL_MS);

    expect(section.setCalls).toEqual([["lastWatchedAt", "watchcp__e1"]]);
  });

  it("저장소 쓰기가 예외를 던져도 주기 쓰기가 멈추지 않고 밖으로 새지 않는다", async () => {
    const set = vi.fn(() => {
      throw new Error("Extension context invalidated.");
    });
    const section = await loadTabWatchSection({ set });
    section.startVideo();

    await vi.advanceTimersByTimeAsync(
      2 * section.api.WATCH_CHECKPOINT_INTERVAL_MS,
    );

    expect(set).toHaveBeenCalledTimes(2);
  });
});

describe("content.js 탭별 마지막 기록 — 영상을 떠날 때 남긴다", () => {
  let videoEl, documentMock, locationMock, storage, api;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    videoEl = createFakeVideoElement({ paused: true });
    documentMock = {
      title: "YouTube",
      referrer: "",
      hidden: false,
      addEventListener: () => {},
      querySelector: (sel) => (sel === "video" ? videoEl : null),
    };
    locationMock = { href: "https://www.youtube.com/" };
    storage = createSharedStorage({});
    ({ api, document: documentMock } = await loadFullVideoLifecycle(
      documentMock,
      locationMock,
      {
        runtime: { id: "fake-extension-id", sendMessage: async () => 7 },
        storage: { local: storage },
      },
      () => Promise.reject(new Error("네트워크 전송이 없어야 한다")),
    ));
    await flushPendingMicrotasks();

    // 영상 A를 30초 보고 멈춘다
    locationMock.href = "https://www.youtube.com/watch?v=AAAA";
    documentMock.title = "영상 A - YouTube";
    await api.handleVideoChange();
    videoEl.paused = false;
    videoEl.dispatch("play");
    vi.setSystemTime(30000);
    videoEl.paused = true;
    videoEl.dispatch("pause");
    vi.setSystemTime(40000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("홈 등 영상이 아닌 페이지로 가면 떠나는 영상의 기록을 남긴다", async () => {
    const eventIdA = api.getTrackedVideoIdentity().eventId;

    locationMock.href = "https://www.youtube.com/";
    await api.handleVideoChange();

    expect(storage.dump().tabwatch__7).toEqual({
      videoId: "AAAA",
      sessionId: expect.any(String),
      eventId: eventIdA,
      watchedSeconds: 30,
      wasBackgrounded: 0,
      // 이 테스트의 <video>는 재생 위치가 없어 실제 재생 시간은 모름이다
      playedSeconds: null,
      endedAt: 30000,
    });
  });

  it("다른 영상으로 가면 다음 영상을 기록하기 전에 떠나는 영상의 기록을 남긴다", async () => {
    const eventIdA = api.getTrackedVideoIdentity().eventId;
    // 다음 영상을 기록할 때도 탭 기록을 바로 남기므로, 끝난 뒤가 아니라 쓰인 순서를 본다
    const tabWatchWrites = [];
    const set = storage.set;
    storage.set = (obj) => {
      if (obj.tabwatch__7) tabWatchWrites.push(obj.tabwatch__7);
      return set(obj);
    };

    locationMock.href = "https://www.youtube.com/watch?v=BBBB";
    documentMock.title = "영상 B - YouTube";
    await api.handleVideoChange();

    expect(tabWatchWrites).toEqual([
      expect.objectContaining({
        videoId: "AAAA",
        eventId: eventIdA,
        watchedSeconds: 30,
        endedAt: 30000,
      }),
      expect.objectContaining({ videoId: "BBBB", watchedSeconds: 0 }),
    ]);
  });
});

describe("content.js pagehide 핸들러 — 탭별 식별자만 사용한다(코드리뷰 회귀: 다른 탭의 공유 lastRecordedVideo 오염 방지)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // pagehide는 로컬 저장에만 최선노력을 기울인다(네트워크 전송은 background.js의
  // 재시도 큐 몫 — 파일 상단 주석 "탭 종료 시... 로컬에만 남긴다" 참고). 그래서 이
  // 테스트는 network PATCH가 아니라 로컬 storage 갱신 결과로 검증한다.
  it("이 탭의 trackedVideoIdentity로만 로컬 video_events 기록을 갱신하고, 공유 lastRecordedVideo가 가리키는 다른 탭의 항목은 건드리지 않는다", async () => {
    const storage = createSharedStorage({
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
      // 다른 탭이 마지막으로 써 둔 값이라고 가정 — 이 값은 쓰이면 안 된다.
      lastRecordedVideo: {
        videoId: "other-tab-video",
        sessionId: "s-other",
        eventId: "evt-other",
      },
      "video__s1__evt-mine": {
        videoId: "vMine",
        eventId: "evt-mine",
        sent: true,
      },
      "video__s-other__evt-other": {
        videoId: "other-tab-video",
        eventId: "evt-other",
        sent: true,
      },
    });
    const fetchMock = () => Promise.resolve({ ok: true });
    const tab = await loadPagehideHandler(storage, fetchMock);
    // 이미 닫힌 구간 77초만 있고(재생 중은 아님) — captureWatchStatsSnapshot이
    // currentWatchedMs로 계산해 77초를 그대로 돌려줘야 한다.
    tab.watchThenPause(77);
    tab.api.rememberTrackedVideo("s1", "evt-mine");

    tab.pagehide();
    await flushMicrotasks();
    await flushMicrotasks();

    // 다른 탭 소유로 가정한 evt-other는 절대 건드리면 안 된다.
    const untouched = storage.dump()["video__s-other__evt-other"];
    expect(untouched.watchedSeconds).toBeUndefined();

    // 이 탭 자신의 항목(evt-mine)만 로컬에 갱신되고, watchStatsSent:false로 남아
    // background.js의 재시도 큐가 실제 전송을 맡는다.
    const mine = storage.dump()["video__s1__evt-mine"];
    expect(mine.watchedSeconds).toBe(77);
    expect(mine.watchStatsSent).toBe(false);
  });

  // watchTracker는 content.js를 불러오는 순간 만들어져 pagehide 시점에 없을 수 없다.
  // 그래서 "trackedVideoIdentity가 없을 때"만 검증한다. pagehide는 네트워크를 쓰지 않으므로
  // PATCH 0회만으로는 아무것도 지키지 못해, 저장소가 그대로인지까지 확인한다.
  it("trackedVideoIdentity가 없으면(첫 영상도 아직 없음) 아무 것도 하지 않는다", async () => {
    // 다른 탭이 써 둔 공유 값 — 자기 식별자가 없다고 이쪽으로 대신 쓰면 안 된다.
    const storage = createSharedStorage({
      anonymousId: "a1",
      lastRecordedVideo: {
        videoId: "other-tab-video",
        sessionId: "s-other",
        eventId: "evt-other",
      },
      "video__s-other__evt-other": {
        videoId: "other-tab-video",
        eventId: "evt-other",
        sent: true,
      },
    });
    const patchCalls = [];
    const fetchMock = (_url, options) => {
      if (options?.method === "PATCH") patchCalls.push(1);
      return Promise.resolve({ ok: true });
    };
    const tab = await loadPagehideHandler(storage, fetchMock);
    tab.watchThenPause(5);
    const before = storage.dump();

    tab.pagehide();
    await flushMicrotasks();

    expect(patchCalls).toHaveLength(0);
    expect(storage.dump()).toEqual(before);
  });
});

describe("content.js trackedVideoIdentity — 세션 타임아웃에 영향받지 않는 시청시간 확정 대상 추적 (코드리뷰 회귀)", () => {
  it("초기값은 null이다", async () => {
    const { capture } = await loadTrackedVideoIdentityHelpers();
    expect(capture()).toBeNull();
  });

  it("rememberTrackedVideo로 기억해 둔 값을 그대로 돌려준다", async () => {
    const { remember, capture } = await loadTrackedVideoIdentityHelpers();
    remember("s1", "evt-1");
    expect(capture()).toEqual({ sessionId: "s1", eventId: "evt-1" });
  });

  it("여러 번 기억하면 가장 최근 값으로 덮어쓴다(영상이 여러 번 전환된 경우)", async () => {
    const { remember, capture } = await loadTrackedVideoIdentityHelpers();
    remember("s1", "evt-1");
    remember("s1", "evt-2");
    expect(capture()).toEqual({ sessionId: "s1", eventId: "evt-2" });
  });
});

// 브라우저가 꺼져 있으면 background 알람이 세션을 제때 닫지 못한다. 그 사이 기록되는 영상이
// 며칠 전 세션에 붙지 않게, 마지막 영상 기록 후 10분이 지난 세션에는 넣지 않는다.
describe("content.js recordVideo — 10분이 지난 세션에는 새 영상을 넣지 않는다", () => {
  const MIN = 60 * 1000;
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const nextSessionId = (lastWatchedAt) =>
    String(Date.parse(lastWatchedAt) + 10 * MIN);

  async function makeTab(sharedStorage) {
    return loadRecordVideo(
      {
        runtime: { id: "fake-extension-id" },
        storage: { local: sharedStorage },
      },
      () => Promise.resolve({ ok: true }),
      { log: () => {}, warn: () => {} },
    );
  }

  it("10분 기준은 storage.js(background 종료 판정)와 같다", async () => {
    const { SESSION_TIMEOUT_MS } = await import("../storage.js");
    const { api } = await loadContent();
    expect(api.SESSION_TIMEOUT_MS).toBe(SESSION_TIMEOUT_MS);
  });

  it("마지막 영상 후 10분이 안 지났으면 지금 세션에 이어 넣는다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: ago(20 * MIN) },
      lastWatchedAt: ago(5 * MIN),
    });
    await (
      await makeTab(storage)
    )("v1", "영상1");

    expect(collectVideos(storage.dump(), "s1")).toHaveLength(1);
    expect(storage.dump().currentSession.sessionId).toBe("s1");
  });

  it("10분이 지난 세션이 남아 있으면 새 세션(ID = 옛 세션 마지막 영상 + 10분)을 시작하고 옛 세션 영상은 그대로 둔다", async () => {
    const lastWatchedAt = ago(2 * 24 * 60 * MIN);
    const storage = createSharedStorage({
      currentSession: {
        sessionId: "old",
        startTime: lastWatchedAt,
        videoCount: 2,
      },
      lastWatchedAt,
      video__old__e1: { videoId: "v0", watchedAt: lastWatchedAt },
    });
    await (
      await makeTab(storage)
    )("v1", "영상1");

    const newId = nextSessionId(lastWatchedAt);
    const dump = storage.dump();
    expect(dump.currentSession).toMatchObject({
      sessionId: newId,
      videoCount: 1,
    });
    expect(collectVideos(dump, newId).map((v) => v.videoId)).toEqual(["v1"]);
    expect(collectVideos(dump, "old").map((v) => v.videoId)).toEqual(["v0"]);
  });

  it("정확히 10분이 지났으면 새 세션이다(background가 닫는 기준과 같음)", async () => {
    const lastWatchedAt = ago(10 * MIN);
    const storage = createSharedStorage({
      currentSession: { sessionId: "old", startTime: lastWatchedAt },
      lastWatchedAt,
    });
    await (
      await makeTab(storage)
    )("v1", "영상1");

    expect(storage.dump().currentSession.sessionId).not.toBe("old");
  });

  it("마지막 시청 시각을 모르면 지금 세션에 이어 넣는다(기존 동작)", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
    });
    await (
      await makeTab(storage)
    )("v1", "영상1");

    expect(storage.dump().currentSession.sessionId).toBe("s1");
  });

  it("브라우저를 켠 직후 두 탭이 동시에 기록해도 같은 새 세션 하나로 모인다", async () => {
    const lastWatchedAt = ago(2 * 24 * 60 * MIN);
    const storage = createControllableStorage({
      currentSession: { sessionId: "old", startTime: lastWatchedAt },
      lastWatchedAt,
    });
    const tabA = await makeTab(storage);
    const tabB = await makeTab(storage);

    const pA = tabA("vA", "탭A 영상");
    const pB = tabB("vB", "탭B 영상");
    await flushMicrotasks();
    // 두 탭 모두 서로의 쓰기 전에 옛 세션을 읽는다
    storage.release();
    storage.release();
    await flushMicrotasks();
    storage.release();
    await flushMicrotasks();
    storage.release();
    await Promise.all([pA, pB]);

    const newId = nextSessionId(lastWatchedAt);
    const dump = storage.dump();
    expect(dump.currentSession.sessionId).toBe(newId);
    expect(
      collectVideos(dump, newId)
        .map((v) => v.videoId)
        .sort(),
    ).toEqual(["vA", "vB"]);
  });
});

// 서버의 sessionId는 참여자 구분 없이 UNIQUE라, 같은 밀리초에 시작한 두 참여자의 세션이 겹치면 뒤 세션 행이 저장되지 않는다
describe("content.js 세션 ID — 참여자별 접미사", () => {
  const MIN = 60 * 1000;
  const A = "11111111-2222-4333-8444-555555555555";
  const B = "66666666-7777-4888-9999-000000000000";

  async function makeTab(sharedStorage) {
    return loadRecordVideo(
      {
        runtime: { id: "fake-extension-id" },
        storage: { local: sharedStorage },
      },
      () => Promise.resolve({ ok: true }),
      { log: () => {}, warn: () => {} },
    );
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("anonymousId가 있으면 시각 뒤에 해시 8자를 붙이고, 원본 ID와 __는 들어가지 않는다", async () => {
    const { api } = await loadContent();
    const id = api.makeSessionId(1700000000000, A);

    expect(id).toMatch(/^1700000000000-[0-9a-f]{8}$/);
    expect(id).not.toContain("__");
    expect(id).not.toContain(A.slice(0, 8));
    expect(api.makeSessionId(1700000000000, A)).toBe(id);
    expect(api.makeSessionId(1700000000000, B)).not.toBe(id);
  });

  it("온보딩 전(anonymousId 없음)에는 지금처럼 시각만 쓴다", async () => {
    const { api } = await loadContent();
    expect(api.makeSessionId(1700000000000, undefined)).toBe("1700000000000");
  });

  it("두 참여자가 같은 밀리초에 세션을 시작해도 세션 ID가 다르고, 저장 키에서 세션 ID를 그대로 되찾을 수 있다", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const storageA = createSharedStorage({ anonymousId: A });
    const storageB = createSharedStorage({ anonymousId: B });
    await (
      await makeTab(storageA)
    )("v1", "영상1");
    await (
      await makeTab(storageB)
    )("v1", "영상1");

    const idA = storageA.dump().currentSession.sessionId;
    const idB = storageB.dump().currentSession.sessionId;
    expect(idA).not.toBe(idB);
    for (const [dump, id] of [
      [storageA.dump(), idA],
      [storageB.dump(), idB],
    ]) {
      const keys = Object.keys(dump).filter((k) => k.startsWith("video__"));
      expect(keys).toHaveLength(1);
      // storage.js sessionIdOf와 같은 방식으로 나눈다
      expect(keys[0].slice("video__".length).split("__")[0]).toBe(id);
    }
  });

  it("10분이 지난 세션을 이어받을 때도 접미사가 붙고, 두 탭이 동시에 기록해도 같은 새 세션으로 모인다", async () => {
    const lastWatchedAt = new Date(
      Date.now() - 2 * 24 * 60 * MIN,
    ).toISOString();
    const { api } = await loadContent();
    const expected = api.makeSessionId(Date.parse(lastWatchedAt) + 10 * MIN, A);
    const storage = createControllableStorage({
      currentSession: { sessionId: "old", startTime: lastWatchedAt },
      lastWatchedAt,
      anonymousId: A,
    });
    const tabA = await makeTab(storage);
    const tabB = await makeTab(storage);

    const pA = tabA("vA", "탭A 영상");
    const pB = tabB("vB", "탭B 영상");
    await flushMicrotasks();
    // 두 탭 모두 서로의 쓰기 전에 옛 세션을 읽는다
    storage.release();
    storage.release();
    await flushMicrotasks();
    storage.release();
    await flushMicrotasks();
    storage.release();
    await Promise.all([pA, pB]);

    const dump = storage.dump();
    expect(dump.currentSession.sessionId).toBe(expected);
    expect(
      collectVideos(dump, expected)
        .map((v) => v.videoId)
        .sort(),
    ).toEqual(["vA", "vB"]);
  });
});

describe("content.js recordVideo — /api/video-events 전송 결과를 sent 플래그로 남긴다", () => {
  async function makeTabWithFetch(sharedStorage, fetchMock) {
    const chromeMock = {
      runtime: { id: "fake-extension-id" },
      storage: { local: sharedStorage },
    };
    const consoleMock = { log: () => {}, warn: () => {} };
    return loadRecordVideo(chromeMock, fetchMock, consoleMock);
  }

  it("서버가 200을 반환하면 해당 영상 키를 sent:true로 갱신한다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const recordVideo = await makeTabWithFetch(storage, () =>
      Promise.resolve({ ok: true }),
    );

    await recordVideo("v1", "영상1");
    await flushMicrotasks();
    await flushMicrotasks();

    const videos = collectVideos(storage.dump(), "s1");
    expect(videos).toHaveLength(1);
    expect(videos[0].sent).toBe(true);
  });

  it("서버가 오류 응답을 반환하면 sent:false로 남아 재시도 큐의 대상이 된다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const recordVideo = await makeTabWithFetch(storage, () =>
      Promise.resolve({ ok: false, status: 500 }),
    );

    await recordVideo("v1", "영상1");
    await flushMicrotasks();
    await flushMicrotasks();

    const videos = collectVideos(storage.dump(), "s1");
    expect(videos).toHaveLength(1);
    expect(videos[0].sent).toBe(false);
  });

  it("네트워크 오류로 fetch 자체가 실패해도 예외 없이 sent:false로 남는다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const recordVideo = await makeTabWithFetch(storage, () =>
      Promise.reject(new TypeError("network down")),
    );

    await recordVideo("v1", "영상1");
    await flushMicrotasks();
    await flushMicrotasks();

    const videos = collectVideos(storage.dump(), "s1");
    expect(videos).toHaveLength(1);
    expect(videos[0].sent).toBe(false);
  });

  it("서버가 멱등 처리(OR IGNORE)할 수 있도록, 로컬에 저장한 eventId와 서버로 보낸 eventId가 같다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    let sentBody = null;
    const recordVideo = await makeTabWithFetch(storage, (_url, options) => {
      sentBody = JSON.parse(options.body);
      return Promise.resolve({ ok: true });
    });

    await recordVideo("v1", "영상1");
    await flushMicrotasks();
    await flushMicrotasks();

    const videos = collectVideos(storage.dump(), "s1");
    expect(videos[0].eventId).toEqual(expect.any(String));
    expect(sentBody.eventId).toBe(videos[0].eventId);
  });

  it("확장 버전을 X-Extension-Version 헤더로 함께 보낸다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    let sentHeaders = null;
    const recordVideo = await loadRecordVideo(
      {
        runtime: {
          id: "fake-extension-id",
          getManifest: () => ({ version: "3.4.0" }),
        },
        storage: { local: storage },
      },
      (_url, options) => {
        sentHeaders = options.headers;
        return Promise.resolve({ ok: true });
      },
      { log: () => {}, warn: () => {} },
    );

    await recordVideo("v1", "영상1");
    await flushMicrotasks();

    expect(sentHeaders).toEqual({
      "Content-Type": "application/json",
      "X-Extension-Version": "3.4.0",
    });
  });

  // 업데이트 뒤 남은 옛 스크립트는 manifest를 못 읽는다. 그래도 기록은 서버로 가야 한다
  it("버전을 읽지 못해도 헤더 없이 기록은 보낸다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    let sentHeaders = null;
    const recordVideo = await loadRecordVideo(
      {
        runtime: {
          id: "fake-extension-id",
          getManifest: () => {
            throw new Error("Extension context invalidated.");
          },
        },
        storage: { local: storage },
      },
      (_url, options) => {
        sentHeaders = options.headers;
        return Promise.resolve({ ok: true });
      },
      { log: () => {}, warn: () => {} },
    );

    await recordVideo("v1", "영상1");
    await flushMicrotasks();

    expect(sentHeaders).toEqual({ "Content-Type": "application/json" });
  });
});

// 시청시간 원시 데이터 — 다음 영상으로 전환될 때 직전 영상의 시청시간을
// PATCH로 확정 반영하는지 검증한다.
describe("content.js recordVideo — previousWatchStats로 직전 영상의 시청시간을 확정한다", () => {
  async function makeTabWithFetch(sharedStorage, fetchMock) {
    const chromeMock = {
      runtime: { id: "fake-extension-id" },
      storage: { local: sharedStorage },
    };
    const consoleMock = { log: () => {}, warn: () => {} };
    return loadRecordVideo(chromeMock, fetchMock, consoleMock);
  }

  it("직전 영상의 eventId로 PATCH /api/video-events/:eventId를 호출하고, 성공하면 로컬 기록을 watchStatsSent:true로 남긴다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const patchCalls = [];
    const recordVideo = await makeTabWithFetch(storage, (url, options) => {
      if (options?.method === "PATCH") {
        patchCalls.push({ url: String(url), body: JSON.parse(options.body) });
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true }); // POST(신규 영상 기록)
    });

    // 영상 A 기록(previousWatchStats 없음 — 아직 직전 영상이 없음)
    await recordVideo("vA", "영상A");
    await flushMicrotasks();
    const eventIdA = collectVideos(storage.dump(), "s1")[0].eventId;

    // 영상 B로 전환하며 영상 A의 시청시간 스냅샷과 식별자를 함께 전달 — 실제로는
    // handleVideoChange가 captureTrackedVideoIdentity()로 얻어 넘기는 값이다(이
    // 테스트는 recordVideo를 직접 호출하므로 그 값을 인자로 직접 재현한다).
    await recordVideo(
      "vB",
      "영상B",
      null,
      null,
      null,
      null,
      { watchedSeconds: 55.5, playbackRate: 1, wasBackgrounded: 0 },
      { sessionId: "s1", eventId: eventIdA },
    );
    await flushMicrotasks();
    await flushMicrotasks();

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].url).toBe(
      `http://localhost:3000/api/video-events/${eventIdA}`,
    );
    expect(patchCalls[0].body).toMatchObject({
      anonymousId: "a1",
      watchedSeconds: 55.5,
      playbackRate: 1,
      wasBackgrounded: 0,
    });

    const videoA = collectVideos(storage.dump(), "s1").find(
      (v) => v.eventId === eventIdA,
    );
    expect(videoA.watchStatsSent).toBe(true);
    expect(videoA.watchedSeconds).toBe(55.5);
  });

  // 시청 중 오래 쉬어 세션이 끝나면 background.js가 video__ 키를 sessions[]로 옮긴다
  // 그 뒤 다음 영상으로 넘어가 직전 영상을 확정할 때는 sessions[] 안의 항목을 찾아 갱신해야 한다 — 못 찾으면 시청 시간이 조용히 사라진다.
  it("직전 영상 기록이 세션 종료로 sessions[]에 옮겨진 뒤에도 그 항목에 시청시간을 확정하고, 다른 영상은 건드리지 않는다", async () => {
    const archivedSession = {
      sessionId: "s-old",
      videos: [
        { videoId: "vA", eventId: "evt-A", sent: true },
        { videoId: "vX", eventId: "evt-X", sent: true },
      ],
    };
    const otherSession = {
      sessionId: "s-other",
      videos: [{ videoId: "vY", eventId: "evt-Y", sent: true }],
    };
    const storage = createSharedStorage({
      currentSession: { sessionId: "s-new", startTime: "t1" },
      sessions: [archivedSession, otherSession],
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const patchCalls = [];
    const recordVideo = await makeTabWithFetch(storage, (url, options) => {
      if (options?.method === "PATCH") patchCalls.push(String(url));
      return Promise.resolve({ ok: true });
    });

    await recordVideo(
      "vB",
      "영상B",
      null,
      null,
      null,
      null,
      { watchedSeconds: 42, playbackRate: 1.25, wasBackgrounded: 1 },
      { sessionId: "s-old", eventId: "evt-A" },
    );
    await flushMicrotasks();
    await flushMicrotasks();

    expect(patchCalls).toEqual([
      "http://localhost:3000/api/video-events/evt-A",
    ]);
    const [oldSession, untouchedSession] = storage.dump().sessions;
    expect(oldSession.videos[0]).toEqual({
      videoId: "vA",
      eventId: "evt-A",
      sent: true,
      watchedSeconds: 42,
      playbackRate: 1.25,
      wasBackgrounded: 1,
      watchStatsSent: true,
      watchStatsSource: "final",
    });
    expect(oldSession.videos[1]).toEqual(archivedSession.videos[1]);
    expect(untouchedSession).toEqual(otherSession);
  });

  it("PATCH가 실패하면 watchStatsSent:false로 남아 재시도 큐 대상이 된다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const recordVideo = await makeTabWithFetch(storage, (_url, options) =>
      options?.method === "PATCH"
        ? Promise.resolve({ ok: false, status: 500 })
        : Promise.resolve({ ok: true }),
    );

    await recordVideo("vA", "영상A");
    await flushMicrotasks();
    const eventIdA = collectVideos(storage.dump(), "s1")[0].eventId;

    await recordVideo(
      "vB",
      "영상B",
      null,
      null,
      null,
      null,
      { watchedSeconds: 20, playbackRate: 1, wasBackgrounded: 0 },
      { sessionId: "s1", eventId: eventIdA },
    );
    await flushMicrotasks();
    await flushMicrotasks();

    const videoA = collectVideos(storage.dump(), "s1").find(
      (v) => v.eventId === eventIdA,
    );
    expect(videoA.watchStatsSent).toBe(false);
    expect(videoA.watchedSeconds).toBe(20);
  });

  it("previousWatchStats가 없으면(첫 영상 등) PATCH를 시도하지 않는다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const patchCalls = [];
    const recordVideo = await makeTabWithFetch(storage, (_url, options) => {
      if (options?.method === "PATCH") patchCalls.push(1);
      return Promise.resolve({ ok: true });
    });

    await recordVideo("vA", "영상A");
    await flushMicrotasks();

    expect(patchCalls).toHaveLength(0);
  });

  // 코드리뷰 지적 회귀 테스트: 한 영상을 10분 넘게 끊기지 않고 계속 보면
  // checkSessionTimeout이 세션을 먼저 종료해(lastWatchedAt이 영상 "시작" 시각에
  // 고정돼 있으므로) video__ 키가 sessions[]로 옮겨가고 storage의 lastRecordedVideo도
  // null이 된다. 이 상황을 그대로 재현한다.
  it("세션이 먼저 타임아웃돼 storage의 lastRecordedVideo가 null이어도, previousVideoIdentity(이 탭 메모리)로 직전 영상을 찾아 확정한다", async () => {
    const storage = createSharedStorage({
      // endSession이 이미 실행된 상태를 재현: currentSession/lastRecordedVideo는
      // null이고, 영상 A는 sessions[].videos[]로 옮겨가 있다(라이브 video__ 키 없음).
      currentSession: null,
      lastRecordedVideo: null,
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
      sessions: [
        {
          sessionId: "s1",
          videos: [
            {
              videoId: "vA",
              title: "영상A",
              eventId: "evt-A",
              sent: true,
              watchStatsSent: undefined,
            },
          ],
        },
      ],
    });
    const patchCalls = [];
    const recordVideo = await makeTabWithFetch(storage, (url, options) => {
      if (options?.method === "PATCH") {
        patchCalls.push({ url: String(url), body: JSON.parse(options.body) });
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    });

    // handleVideoChange가 captureTrackedVideoIdentity()로 얻어 전달했을 값을 그대로
    // 재현 — 세션 타임아웃과 무관하게 이 탭이 기억하고 있던 영상 A의 식별자.
    await recordVideo(
      "vB",
      "영상B",
      null,
      null,
      null,
      null,
      { watchedSeconds: 620, playbackRate: 1, wasBackgrounded: 0 },
      { sessionId: "s1", eventId: "evt-A" },
    );
    await flushMicrotasks();
    await flushMicrotasks();

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].url).toBe(
      "http://localhost:3000/api/video-events/evt-A",
    );
    expect(patchCalls[0].body).toMatchObject({ watchedSeconds: 620 });

    // 라이브 키가 아니라 sessions[].videos[] 안의 해당 항목이 갱신됐는지 확인 —
    // dual-location 조회가 실제로 동작했다는 증거.
    const { sessions } = storage.dump();
    const videoA = sessions[0].videos.find((v) => v.eventId === "evt-A");
    expect(videoA.watchedSeconds).toBe(620);
    expect(videoA.watchStatsSent).toBe(true);
  });

  // 코드리뷰 지적 회귀 테스트: storage의 lastRecordedVideo는 모든 탭이 공유한다.
  // previousVideoIdentity(이 탭 자신의 메모리)가 비어 있다고 해서(탭 재로드 직후 등)
  // 공유 storage 값으로 대체하면, 그게 실은 "다른 탭이 마지막으로 기록한 영상"일 수
  // 있어 엉뚱한 eventId에 이 탭의 시청시간을 붙이게 된다. 그런 폴백을 두지 않고
  // 조용히 포기하는지 확인한다(데이터 유실 < 데이터 오염).
  it("previousVideoIdentity가 없으면(탭 재로드 등) storage의 lastRecordedVideo로 대체하지 않고 PATCH를 시도하지 않는다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      // 다른 탭이 마지막으로 써 둔 값이라고 가정 — 이 값을 오인해 쓰면 안 된다.
      lastRecordedVideo: { videoId: "vA", sessionId: "s1", eventId: "evt-A" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
      "video__s1__evt-A": {
        videoId: "vA",
        eventId: "evt-A",
        sent: true,
      },
    });
    const patchCalls = [];
    const recordVideo = await makeTabWithFetch(storage, (_url, options) => {
      if (options?.method === "PATCH") patchCalls.push(1);
      return Promise.resolve({ ok: true });
    });

    // previousVideoIdentity를 아예 안 넘긴다(탭 재로드로 이 탭의 메모리가 비어있는 상황) —
    // 7번째 인자 생략.
    await recordVideo("vB", "영상B", null, null, null, null, {
      watchedSeconds: 33,
      playbackRate: 1,
      wasBackgrounded: 0,
    });
    await flushMicrotasks();
    await flushMicrotasks();

    expect(patchCalls).toHaveLength(0);
    // 공유 storage의 값(다른 탭 소유로 가정한 evt-A)도 건드리지 않았어야 한다.
    const untouched = storage.dump()["video__s1__evt-A"];
    expect(untouched.watchedSeconds).toBeUndefined();
  });

  // 코드리뷰가 지적한 시나리오를 두 개의 독립된 recordVideo 인스턴스(=탭)로 직접
  // 재현한다: 탭 A가 영상1을 기록한 뒤, 탭 B가(별도 실행 컨텍스트) 영상2를 기록해
  // 공유 storage의 lastRecordedVideo를 자신의 것으로 덮어쓴다. 그 다음 탭 A가
  // 영상3으로 이동하면, 탭 A는 (공유 storage가 아니라) 자신이 기억해 둔 영상1의
  // eventId로만 확정해야 한다.
  it("탭 A의 시청시간 확정이 탭 B가 덮어쓴 공유 lastRecordedVideo의 영향을 받지 않는다(다중 탭 격리)", async () => {
    const storage = createSharedStorage({
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const patchCalls = [];
    const fetchMock = (_url, options) => {
      if (options?.method === "PATCH") {
        patchCalls.push({ url: String(_url) });
      }
      return Promise.resolve({ ok: true });
    };
    const recordVideoTabA = await makeTabWithFetch(storage, fetchMock);
    const recordVideoTabB = await makeTabWithFetch(storage, fetchMock);

    // 탭 A: 영상1 기록 — 탭 A 자신의 trackedVideoIdentity에 영상1의 eventId가 남는다
    // (이 테스트에서는 recordVideoTabA 클로저 자체가 그 역할을 못하므로, 탭 A가
    // 이후 넘길 previousVideoIdentity를 직접 캡처해 재사용한다).
    await recordVideoTabA("video1", "영상1");
    await flushMicrotasks();
    const videoKey1 = Object.keys(storage.dump()).find((k) =>
      k.startsWith("video__"),
    );
    const [, sessionId1, eventId1] = videoKey1.split("__");

    // 탭 B: 별도 세션에서 영상2 기록 — 공유 storage의 lastRecordedVideo를 자신의
    // 것(영상2)으로 덮어쓴다.
    await recordVideoTabB("video2", "영상2");
    await flushMicrotasks();
    expect(storage.dump().lastRecordedVideo.videoId).toBe("video2");

    // 탭 A: 영상3으로 이동. previousVideoIdentity로 "자신이 기억해 둔" 영상1의
    // eventId를 명시적으로 전달한다(handleVideoChange가 실제로 하는 일을 재현).
    await recordVideoTabA(
      "video3",
      "영상3",
      null,
      null,
      null,
      null,
      { watchedSeconds: 40, playbackRate: 1, wasBackgrounded: 0 },
      { sessionId: sessionId1, eventId: eventId1 },
    );
    await flushMicrotasks();
    await flushMicrotasks();

    // 탭 A가 확정한 PATCH는 영상1(자신의 직전 영상)의 eventId여야 하고, 탭 B가
    // 공유 storage에 남긴 영상2의 eventId로는 절대 나가면 안 된다.
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].url).toBe(
      `http://localhost:3000/api/video-events/${eventId1}`,
    );
  });

  it("라이브 키·sessions[] 어디에도 대상이 없으면(참여자가 데이터를 지운 경우 등) 예외 없이 조용히 포기한다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    const patchCalls = [];
    const recordVideo = await makeTabWithFetch(storage, (_url, options) => {
      if (options?.method === "PATCH") patchCalls.push(1);
      return Promise.resolve({ ok: true });
    });

    await expect(
      recordVideo(
        "vB",
        "영상B",
        null,
        null,
        null,
        null,
        { watchedSeconds: 10, playbackRate: 1, wasBackgrounded: 0 },
        { sessionId: "s-gone", eventId: "evt-gone" },
      ),
    ).resolves.toBeUndefined();
    await flushMicrotasks();
    await flushMicrotasks();

    expect(patchCalls).toHaveLength(0);
  });

  // 직전 영상(A)의 POST가 아직 응답을 못 받은 상태에서,
  // 다음 영상(B)으로 전환하며 A의 시청시간 확정(PATCH 경로, applyWatchStatsPatch)이
  // 먼저 끝나버리면 그 뒤 뒤늦게 도착한 A의 POST 성공 콜백이 옛 클로저 값으로
  // videoKey 전체를 재작성해 방금 병합된 watchedSeconds/watchStatsSent를 지워버리는지
  // 확인한다. 이 테스트는 POST 응답을 의도적으로 지연시켜(deferred) 그 순서를
  // 결정론적으로 재현한다.
  it("직전 영상의 POST 응답이 늦게 도착해도, 먼저 병합된 시청시간을 덮어쓰지 않는다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    let resolveVideoAPost;
    const videoAPostPromise = new Promise((resolve) => {
      resolveVideoAPost = () => resolve({ ok: true });
    });
    const recordVideo = await makeTabWithFetch(storage, (_url, options) => {
      if (options?.method === "PATCH") return Promise.resolve({ ok: true });
      const body = JSON.parse(options.body);
      if (body.videoId === "vA") return videoAPostPromise; // 아직 응답 안 옴
      return Promise.resolve({ ok: true }); // vB의 POST 등
    });

    // 영상 A 기록 — POST가 발사되지만 위 deferred promise 때문에 아직 끝나지 않는다.
    await recordVideo("vA", "영상A");
    await flushMicrotasks();
    const eventIdA = collectVideos(storage.dump(), "s1")[0].eventId;
    expect(collectVideos(storage.dump(), "s1")[0].sent).toBe(false); // 아직 미확정

    // 영상 B로 전환 — A의 시청시간 확정(merge + PATCH)이 A의 POST보다 먼저 끝난다.
    await recordVideo(
      "vB",
      "영상B",
      null,
      null,
      null,
      null,
      { watchedSeconds: 88, playbackRate: 1, wasBackgrounded: 0 },
      { sessionId: "s1", eventId: eventIdA },
    );
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    // 이 시점에 A의 시청시간은 이미 병합·확정돼 있어야 한다.
    let videoA = collectVideos(storage.dump(), "s1").find(
      (v) => v.eventId === eventIdA,
    );
    expect(videoA.watchedSeconds).toBe(88);
    expect(videoA.watchStatsSent).toBe(true);

    // 이제야 A의 POST가 뒤늦게 응답한다 — 이 시점의 성공 콜백이 병합된 값을
    // 지우면 안 된다.
    resolveVideoAPost();
    await flushMicrotasks();
    await flushMicrotasks();

    videoA = collectVideos(storage.dump(), "s1").find(
      (v) => v.eventId === eventIdA,
    );
    expect(videoA.sent).toBe(true); // POST 성공 반영은 여전히 일어나야 한다
    expect(videoA.watchedSeconds).toBe(88); // 하지만 지워지면 안 된다
    expect(videoA.watchStatsSent).toBe(true);
  });
});

// handleVideoChange부터 resetWatchTracker까지 실제 파일 그대로 통째로 이어 붙여 실행한다.
// resetWatchTracker를 별도 리스너로 두면 handleVideoChange가 스냅샷을
// 만들기도 전에 watchTracker를 초기화해, 영상A → 비영상 페이지 → 무관한 영상C로 이동할 때
// A의 시청시간이 0으로 오염될 수 있었다는 지적을 "영상 엘리먼트 재생 → 실제 URL 이동" 흐름
// 그대로 재현해 검증한다.
// 영상 수명주기 전체를 실제 content.js로 돌린다. loadContent는 document를 복사해 전역에 넣으므로,
// 테스트가 title을 바꿀 수 있게 실제로 들어간 전역 document를 함께 돌려준다.
// getTrackedVideoIdentity는 실제 captureTrackedVideoIdentity와 같은 함수다(trackedVideoIdentity를 그대로 반환).
async function loadFullVideoLifecycle(
  documentMock,
  locationMock,
  chromeMock,
  fetchMock,
) {
  const { api } = await loadContent({
    document: documentMock,
    location: locationMock,
    chrome: chromeMock,
    fetch: fetchMock,
    console: { log: () => {}, warn: () => {} },
  });
  return {
    api: {
      handleVideoChange: api.handleVideoChange,
      getTrackedVideoIdentity: api.captureTrackedVideoIdentity,
    },
    document: globalThis.document,
  };
}

// finalizePreviousWatchStats는 handleVideoChange 안에서 await 없이(fire-and-forget) 호출된다.
// vi.useFakeTimers() 아래에서는 setTimeout 기반 flushMicrotasks가 동작하지 않으므로(타이머를 실제로 진행시켜야
// resolve됨), 순수 마이크로태스크만 여러 번 흘려보내 그 내부의 await 체인이 다 끝나게 한다.
async function flushPendingMicrotasks(times = 10) {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

// lastRecordedVideo도 eventId 필드를 갖고 있어 storage 전체를 eventId로만 뒤지면 그쪽이
// 먼저 잡힐 수 있다 — 실제 video_events 행("video__" 키)만 대상으로 좁혀 찾는다.
function findVideoRecordByEventId(storeDump, eventId) {
  return Object.entries(storeDump)
    .filter(([k]) => k.startsWith("video__"))
    .map(([, v]) => v)
    .find((v) => v?.eventId === eventId);
}

describe("content.js handleVideoChange 전체 수명주기 — 비영상 페이지 경유 시 직전 영상 시청시간 오염 방지 (코드리뷰 회귀 5)", () => {
  let videoEl, documentMock, locationMock, storage, api;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    videoEl = createFakeVideoElement({ paused: true });
    documentMock = {
      title: "YouTube",
      referrer: "",
      hidden: false,
      addEventListener: () => {},
      querySelector: (sel) => (sel === "video" ? videoEl : null),
    };
    locationMock = { href: "https://www.youtube.com/" };
    // serverUrl을 비워 둬 PATCH/POST 네트워크 전송은 건너뛰고(다른 테스트에서 이미 검증됨)
    // 로컬 storage 병합 결과만으로 오염 여부를 확인한다.
    storage = createSharedStorage({});
    const chromeMock = {
      runtime: { id: "fake-extension-id" },
      storage: { local: storage },
    };
    const fetchMock = () =>
      Promise.reject(new Error("이 테스트는 네트워크 전송이 없어야 한다"));

    // 불러오는 순간 최상위 handleVideoChange()·resetWatchTracker()가 실행된다
    // (비영상 페이지라 조용히 반환됨) — 실제 스크립트 로드 순서와 동일하다.
    ({ api, document: documentMock } = await loadFullVideoLifecycle(
      documentMock,
      locationMock,
      chromeMock,
      fetchMock,
    ));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("영상A 시청 후 비영상 페이지를 거쳐 무관한 영상C로 이동해도 A의 시청시간은 42초로 확정되고 이후 0으로 재오염되지 않는다", async () => {
    // 1) 영상 A 진입
    locationMock.href = "https://www.youtube.com/watch?v=AAAA";
    documentMock.title = "영상 A 실제 제목 - YouTube";
    await api.handleVideoChange();

    const eventIdA = api.getTrackedVideoIdentity()?.eventId;
    expect(eventIdA).toEqual(expect.any(String));

    // 2) A를 42초 동안 실제로 재생
    videoEl.paused = false;
    videoEl.dispatch("play");
    vi.setSystemTime(42000);
    videoEl.paused = true;
    videoEl.dispatch("pause");

    // 3) 비영상 페이지(홈)로 이탈 — 여기서 A의 시청시간이 먼저 확정돼야 한다.
    locationMock.href = "https://www.youtube.com/";
    await api.handleVideoChange();
    await flushPendingMicrotasks(); // finalizePreviousWatchStats(비동기, 미대기)를 흘려보낸다

    // lastRecordedVideo도 eventId 필드를 갖고 있어 find로 통째로 뒤지면 그쪽이 먼저 잡힌다 —
    // 실제 video_events 행("video__" 키)만 대상으로 찾는다.
    let videoA = findVideoRecordByEventId(storage.dump(), eventIdA);
    expect(videoA.watchedSeconds).toBe(42);

    // 비영상 페이지 이탈 시 이 탭의 추적 대상은 비워져야 다음 영상이 A를 잘못 재확정하지 않는다.
    expect(api.getTrackedVideoIdentity()).toBeNull();

    // 4) 완전히 무관한 영상 C로 이동
    locationMock.href = "https://www.youtube.com/watch?v=CCCC";
    documentMock.title = "영상 C 실제 제목 - YouTube";
    await api.handleVideoChange();
    await flushPendingMicrotasks();

    // A는 두 번째로 확정되지 않아(previousVideoIdentity가 이미 비워짐) 42초 그대로 남아야 한다 —
    // 고쳐지기 전에는 리셋된 watchTracker(0초)가 다시 A의 eventId에 병합돼 0으로 덮어썼다.
    videoA = findVideoRecordByEventId(storage.dump(), eventIdA);
    expect(videoA.watchedSeconds).toBe(42);

    // C는 정상적으로 새로 기록된다.
    const videoC = Object.entries(storage.dump())
      .filter(([k]) => k.startsWith("video__"))
      .map(([, v]) => v)
      .find((v) => v?.videoId === "CCCC");
    expect(videoC).toBeDefined();
  });

  it("같은 영상이 계속 재생 중일 때(스퓨리어스 재이벤트)는 누적 중인 시청시간이 초기화되지 않는다", async () => {
    locationMock.href = "https://www.youtube.com/watch?v=AAAA";
    documentMock.title = "영상 A 실제 제목 - YouTube";
    await api.handleVideoChange();
    const eventIdA = api.getTrackedVideoIdentity()?.eventId;
    expect(eventIdA).toEqual(expect.any(String));

    videoEl.paused = false;
    videoEl.dispatch("play");
    vi.setSystemTime(20000); // 20초 재생 중

    // 스퓨리어스 재이벤트: 같은 videoId로 다시 호출됨
    await api.handleVideoChange();

    vi.setSystemTime(25000); // 5초 더 재생(초기화됐다면 여기서 5초만 잡혀야 함)
    videoEl.dispatch("pause");

    // 재이벤트가 resetWatchTracker를 호출했다면 20초가 사라지고 5초만 남았을 것이다.
    // 아직 확정 전이라 storage에는 watchedSeconds가 없다 — 대신 getTrackedVideoIdentity로
    // 추적이 끊기지 않았는지, 그리고 다음 이탈에서 실제로 25초가 확정되는지로 검증한다.
    expect(findVideoRecordByEventId(storage.dump(), eventIdA)).toBeDefined();

    locationMock.href = "https://www.youtube.com/";
    await api.handleVideoChange();
    await flushPendingMicrotasks();

    const finalized = findVideoRecordByEventId(storage.dump(), eventIdA);
    expect(finalized.watchedSeconds).toBe(25); // 20+5, 재이벤트로 끊기지 않음
  });
});

// 같은 탭에서 같은 영상을 다시 열면(새로고침, 홈에 갔다 돌아옴) 마지막 재생 후 10분 안이면 그 기록에 이어 쓴다.
// 페이지마다 content.js를 새로 불러오고(새로고침 = 이전 페이지 pagehide 후 새 인스턴스), 저장소는 공유한다.
// 서버 전송을 확인할 때만 initialStorage(serverUrl 등)와 fetch를 넘긴다
function createTabBrowser({
  initialStorage = {},
  fetch: fetchImpl,
  storage: injectedStorage,
} = {}) {
  const storage = injectedStorage ?? createSharedStorage(initialStorage);
  const errorReports = [];
  // background에 세션 종료 검사를 맡긴 시각
  const sessionTimeoutChecks = [];

  async function openPage({
    tabId = 7,
    videoId,
    hidden = false,
    tabIdFails = false,
    storageGetFails = false,
    // false면 페이지를 열 때 <video>가 아직 없다(뒤에 열어 둔 탭에서 플레이어가 늦게 생기는 경우)
    withVideo = true,
    // 숫자를 주면 <video>가 재생 위치를 흉내 낸다(실제 재생 시간 확인용)
    position,
    // 영상 주소 뒤에 붙일 쿼리(예: 재생목록 "&list=…")
    query = "",
    // 이 탭을 연 페이지(document.referrer)
    referrer = "",
  }) {
    let video = withVideo
      ? createFakeVideoElement({ paused: true, position })
      : null;
    const location = {
      href: videoId
        ? `https://www.youtube.com/watch?v=${videoId}${query}`
        : "https://www.youtube.com/",
    };
    let pagehide = null;
    const local = storageGetFails
      ? {
          ...storage,
          get: () => Promise.reject(new Error("QUOTA_BYTES quota exceeded")),
        }
      : storage;
    const { api, documentListeners } = await loadContent({
      chrome: {
        runtime: {
          id: "fake-extension-id",
          sendMessage: async (message) => {
            if (message.type === "client-error") errorReports.push(message);
            if (message.type === "check-session-timeout") {
              sessionTimeoutChecks.push(Date.now());
            }
            if (message.type !== "get-tab-id") return undefined;
            if (tabIdFails) throw new Error("Could not establish connection");
            return tabId;
          },
        },
        // 주입한 저장소에 변경 이벤트가 없으면 넘기지 않는다
        storage: { local, onChanged: storage.onChanged },
      },
      location,
      document: {
        title: videoId ? `영상 ${videoId} - YouTube` : "YouTube",
        hidden,
        referrer,
        querySelector: (sel) => (sel === "video" ? video : null),
      },
      window: {
        addEventListener: (type, cb) => {
          if (type === "pagehide") pagehide = cb;
        },
      },
      fetch:
        fetchImpl ??
        (() => Promise.reject(new Error("네트워크 전송이 없어야 한다"))),
      console: { log: () => {}, warn: () => {} },
    });
    // 최초 handleVideoChange(탭 번호 응답 → 기록)가 끝날 때까지 흘려보낸다
    await flushPendingMicrotasks(50);
    let currentVideoId = videoId;

    return {
      api,
      identity: () => api.captureTrackedVideoIdentity(),
      video: () => video,
      async play(seconds) {
        video.paused = false;
        video.dispatch("play");
        await vi.advanceTimersByTimeAsync(seconds * 1000);
        video.paused = true;
        video.dispatch("pause");
      },
      // 지금 재지 않는 새 <video>가 재생을 시작한다. 실제 브라우저처럼 문서 캡처 리스너가 먼저 받는다
      async playNewElement(seconds) {
        video = createFakeVideoElement({ paused: false });
        for (const cb of documentListeners.play ?? []) cb({ target: video });
        video.dispatch("play");
        await vi.advanceTimersByTimeAsync(seconds * 1000);
        video.paused = true;
        video.dispatch("pause");
      },
      async goTo(nextVideoId, { query = "" } = {}) {
        currentVideoId = nextVideoId;
        location.href = nextVideoId
          ? `https://www.youtube.com/watch?v=${nextVideoId}${query}`
          : "https://www.youtube.com/";
        globalThis.document.title = nextVideoId
          ? `영상 ${nextVideoId} - YouTube`
          : "YouTube";
        const done = api.handleVideoChange();
        // 같은 영상으로 돌아오면 탭 제목이 그대로라 제목 폴링(200ms × 10)이 끝나야 기록한다
        await vi.advanceTimersByTimeAsync(2000);
        await done;
        await flushPendingMicrotasks(50);
      },
      // 이동 이벤트(handleVideoChange) 없이 주소만 바꾼다(이동이 끝나기 전 상태)
      setUrl(nextVideoId) {
        location.href = `https://www.youtube.com/watch?v=${nextVideoId}`;
      },
      // 이 페이지를 닫고(pagehide) 같은 탭에서 같은 주소를 새로 연다
      async reload(options = {}) {
        pagehide();
        await flushPendingMicrotasks(50);
        stopTimers();
        return openPage({ tabId, videoId: currentVideoId, ...options });
      },
      // 확장 업데이트: 옛 스크립트는 확장과 끊겨 pagehide도 없이 멈추고, 같은 탭에 새 스크립트가 들어온다
      async reinject(options = {}) {
        stopTimers();
        return openPage({ tabId, videoId: currentVideoId, ...options });
      },
    };
  }

  // 닫힌 페이지의 체크포인트 주기가 더 돌지 않게 한다. clearAllTimers는 가짜 시계를 실제 시각으로 되돌려 다시 맞춘다
  function stopTimers() {
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now);
  }

  // 닫힌 세션(sessions[])과 아직 열린 기록(video__)을 모두 모은다
  function recordsOf(videoId) {
    const dump = storage.dump();
    const closed = (dump.sessions ?? []).flatMap((s) => s.videos ?? []);
    const live = Object.entries(dump)
      .filter(([k]) => k.startsWith("video__"))
      .map(([, v]) => v);
    return [...closed, ...live].filter((v) => v.videoId === videoId);
  }

  return {
    storage,
    errorReports,
    sessionTimeoutChecks,
    openPage,
    recordsOf,
    stopTimers,
  };
}

describe("content.js 온보딩 전(설치일 없음)에는 기록하지 않는다", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function dumpKeys(browser) {
    return Object.keys(browser.storage.dump());
  }

  it("새로 설치해 아무 값도 없으면 영상 기록과 세션을 만들지 않는다", async () => {
    const browser = createTabBrowser({
      initialStorage: { installDate: undefined },
    });
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    await page.goTo("BBBB");

    expect(dumpKeys(browser).filter((k) => k.startsWith("video__"))).toEqual(
      [],
    );
    expect(browser.storage.dump().currentSession).toBeUndefined();
  });

  it("anonymousId가 남아 있어도 설치일이 없으면 기록하지 않고 서버로 보내지 않는다", async () => {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
    const browser = createTabBrowser({
      initialStorage: {
        anonymousId: "a1",
        participantToken: "t1",
        serverUrl: "https://srv.example",
        installDate: undefined,
      },
      fetch: fetchMock,
    });
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    await page.goTo("BBBB");

    expect(dumpKeys(browser).filter((k) => k.startsWith("video__"))).toEqual(
      [],
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("온보딩을 되돌린 뒤 10분 안에 같은 영상을 다시 열어도 앞 기록에 이어 쓰지 않는다", async () => {
    const browser = createTabBrowser({
      initialStorage: {
        anonymousId: "a1",
        group: "TEST-EXP",
        installDate: "2026-10-26T09:00:00.000Z",
      },
    });
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await browser.storage.remove(["group", "installDate"]);

    page = await page.reload();
    await page.play(30);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA").map((r) => r.watchedSeconds)).toEqual([
      60,
    ]);
    expect(browser.recordsOf("BBBB")).toEqual([]);
  });
});

describe("content.js 신원이 바뀌거나 지워지면 열린 탭은 앞 참여자의 기록을 더 재지 않는다", () => {
  const SERVER = "https://srv.example";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createParticipantBrowser() {
    const requests = [];
    const browser = createTabBrowser({
      initialStorage: {
        anonymousId: "a1",
        participantToken: "t1",
        group: "TEST-EXP",
        participantCode: "TEST-EXP",
        serverUrl: SERVER,
      },
      fetch: (url, options = {}) => {
        requests.push({
          url,
          method: options.method,
          body: JSON.parse(options.body),
        });
        return Promise.resolve({ ok: true });
      },
    });
    return { browser, requests };
  }

  // 앞 참여자 기록의 체크포인트·확정값이 신원이 바뀐 뒤의 재생 시간을 담지 않았는가
  function expectStoppedAt(browser, record, seconds) {
    const dump = browser.storage.dump();
    expect(
      dump[`watchcp__${record.eventId}`].watchedSeconds,
    ).toBeLessThanOrEqual(seconds);
    const [latest] = browser.recordsOf(record.videoId);
    expect(latest.watchedSeconds ?? 0).toBeLessThanOrEqual(seconds);
  }

  it("새 영상 기록과 현재 세션에 기록한 참여자를 남긴다", async () => {
    const { browser } = createParticipantBrowser();
    await browser.openPage({ videoId: "AAAA" });

    const [record] = browser.recordsOf("AAAA");
    expect(record.anonymousId).toBe("a1");
    expect(browser.storage.dump().currentSession.anonymousId).toBe("a1");
  });

  it("보던 중 리셋되면 그 뒤 재생 시간을 더하지 않고, 다음 영상으로 넘어가도 앞 영상의 확정을 보내지 않는다", async () => {
    const { browser, requests } = createParticipantBrowser();
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    const [record] = browser.recordsOf("AAAA");

    // 리셋이 지우는 값 — 참여 정보와 참여자 ID·토큰
    await browser.storage.remove([
      "group",
      "participantCode",
      "installDate",
      "participantSynced",
      "anonymousId",
      "participantToken",
    ]);
    requests.length = 0;
    await page.play(30);
    await page.goTo("BBBB");

    expectStoppedAt(browser, record, 30);
    expect(requests).toEqual([]);
    expect(browser.recordsOf("BBBB")).toEqual([]);
  });

  it("보던 중 다른 참여자로 바뀌면 앞 영상을 더 재지 않고 새 참여자 이름으로 보내지 않으며, 다음 영상은 새 참여자의 새 세션에 기록한다", async () => {
    const { browser, requests } = createParticipantBrowser();
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    const [record] = browser.recordsOf("AAAA");
    const firstSessionId = browser.storage.dump().currentSession.sessionId;

    await browser.storage.set({
      anonymousId: "b1",
      participantToken: "t2",
      group: "TEST-CON",
      participantCode: "TEST-CON",
      installDate: new Date().toISOString(),
    });
    requests.length = 0;
    await page.play(30);
    await page.goTo("BBBB");

    expectStoppedAt(browser, record, 30);
    const [next] = browser.recordsOf("BBBB");
    const { currentSession } = browser.storage.dump();
    expect(next.anonymousId).toBe("b1");
    expect(currentSession.anonymousId).toBe("b1");
    expect(currentSession.sessionId).not.toBe(firstSessionId);
    expect(requests).toEqual([
      {
        url: `${SERVER}/api/video-events`,
        method: "POST",
        body: expect.objectContaining({
          anonymousId: "b1",
          eventId: next.eventId,
          sessionId: currentSession.sessionId,
        }),
      },
    ]);
  });

  it("신원이 바뀐 뒤 10분 안에 같은 탭에서 같은 영상을 다시 열면 앞 참여자 기록에 이어 쓰지 않고 새 참여자로 새로 기록한다", async () => {
    const { browser } = createParticipantBrowser();
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    const [first] = browser.recordsOf("AAAA");

    await browser.storage.set({
      anonymousId: "b1",
      participantToken: "t2",
      group: "TEST-CON",
      participantCode: "TEST-CON",
      installDate: new Date().toISOString(),
    });
    page = await page.reload();
    await page.play(20);
    await page.goTo("BBBB");

    const records = browser.recordsOf("AAAA");
    const old = records.find((r) => r.eventId === first.eventId);
    const fresh = records.find((r) => r.eventId !== first.eventId);
    expect(old.watchedSeconds ?? 0).toBeLessThanOrEqual(30);
    expect(fresh).toMatchObject({
      anonymousId: "b1",
      watchedSeconds: 20,
      resumedFromEventId: null,
    });
  });
});

describe("content.js 실제 재생 시간 — 영상 기록의 확정·체크포인트·신원 변경과 함께", () => {
  const SERVER = "https://srv.example";
  const MINUTE = 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createParticipantBrowser() {
    const patches = [];
    const browser = createTabBrowser({
      initialStorage: {
        anonymousId: "a1",
        participantToken: "t1",
        group: "TEST-EXP",
        participantCode: "TEST-EXP",
        serverUrl: SERVER,
      },
      fetch: (url, options = {}) => {
        if (options.method === "PATCH") {
          patches.push({ url, body: JSON.parse(options.body) });
        }
        return Promise.resolve({ ok: true });
      },
    });
    return { browser, patches };
  }

  it("영상을 떠나면 확정값과 시청 통계 PATCH에 실제 재생 시간이 실린다", async () => {
    const { browser, patches } = createParticipantBrowser();
    const page = await browser.openPage({ videoId: "AAAA", position: 0 });
    await page.play(30);
    const [record] = browser.recordsOf("AAAA");
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA")[0]).toMatchObject({
      watchedSeconds: 30,
      playedSeconds: 30,
    });
    expect(patches).toEqual([
      {
        url: `${SERVER}/api/video-events/${record.eventId}`,
        body: expect.objectContaining({
          watchedSeconds: 30,
          playedSeconds: 30,
        }),
      },
    ]);
  });

  it("체크포인트에도 실제 재생 시간을 남긴다", async () => {
    const { browser } = createParticipantBrowser();
    const page = await browser.openPage({ videoId: "AAAA", position: 0 });
    await page.play(30);
    const [record] = browser.recordsOf("AAAA");

    expect(browser.storage.dump()[`watchcp__${record.eventId}`]).toMatchObject({
      watchedSeconds: 30,
      playedSeconds: 30,
    });
  });

  it("보던 중 다른 참여자로 바뀌면 앞 기록의 실제 재생 시간도 더 늘지 않는다", async () => {
    const { browser, patches } = createParticipantBrowser();
    const page = await browser.openPage({ videoId: "AAAA", position: 0 });
    await page.play(30);
    const [record] = browser.recordsOf("AAAA");

    await browser.storage.set({
      anonymousId: "b1",
      participantToken: "t2",
      group: "TEST-CON",
      participantCode: "TEST-CON",
      installDate: new Date().toISOString(),
    });
    await page.play(30);
    await page.goTo("BBBB");

    const dump = browser.storage.dump();
    expect(dump[`watchcp__${record.eventId}`].playedSeconds).toBe(30);
    const [latest] = browser.recordsOf("AAAA");
    expect(latest.playedSeconds ?? 0).toBeLessThanOrEqual(30);
    expect(patches).toEqual([]);
  });

  it("같은 탭에서 다시 연 영상은 앞서 잰 실제 재생 시간에 이어 더한다", async () => {
    const { browser } = createParticipantBrowser();
    let page = await browser.openPage({ videoId: "AAAA", position: 0 });
    await page.play(30);
    page = await page.reload({ position: 30 });
    await page.play(20);
    await page.goTo("BBBB");

    const records = browser.recordsOf("AAAA");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      watchedSeconds: 50,
      playedSeconds: 50,
    });
  });

  it("첫 체크포인트 전에 확장이 업데이트돼 스크립트가 다시 들어와도 이어 더한다", async () => {
    const { browser } = createParticipantBrowser();
    let page = await browser.openPage({ videoId: "AAAA", position: 0 });
    await page.play(5); // 첫 체크포인트 전
    page = await page.reinject({ position: 5 });
    await page.play(30);
    await page.goTo("BBBB");

    // 업데이트 전 5초는 끊긴 스크립트가 쓰지 못해 시청 시간과 함께 잃는다
    expect(browser.recordsOf("AAAA")[0]).toMatchObject({
      watchedSeconds: 30,
      playedSeconds: 30,
    });
  });

  it("실제 재생 시간을 남기지 않던 버전의 탭 기록에 이어 쓰면 그 기록은 모름(null)으로 둔다", async () => {
    const { browser } = createParticipantBrowser();
    let page = await browser.openPage({ videoId: "AAAA", position: 0 });
    await page.play(30);
    // 업데이트 전 버전이 남긴 탭 기록처럼 이 값을 뺀다
    const old = { ...browser.storage.dump().tabwatch__7 };
    delete old.playedSeconds;
    await browser.storage.set({ tabwatch__7: old });
    page = await page.reinject({ position: 30 });
    await page.play(10);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA")[0]).toMatchObject({
      watchedSeconds: 40,
      playedSeconds: null,
    });
  });

  it("10분 넘게 쉬었다 다시 재생해 만든 새 기록은 그 뒤 재생한 시간만 센다", async () => {
    const { browser } = createParticipantBrowser();
    const page = await browser.openPage({ videoId: "AAAA", position: 0 });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.play(30);
    await page.goTo("BBBB");

    const [first, second] = browser.recordsOf("AAAA");
    expect(first).toMatchObject({ watchedSeconds: 60, playedSeconds: 60 });
    expect(second).toMatchObject({
      watchedSeconds: 30,
      playedSeconds: 30,
      resumedFromEventId: first.eventId,
    });
  });
});

describe("content.js 같은 탭에서 다시 연 영상 — 마지막 재생 후 10분 안이면 같은 기록에 이어 쓴다", () => {
  const MINUTE = 60 * 1000;
  let browser;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
    browser = createTabBrowser();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("재현 A: 세션이 닫힌 뒤(11분 시점) 새로고침해도 기록이 2건이 되지 않고, 닫힌 세션 안의 기록에 시간을 더한다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(10 * 60);
    // 마지막 영상 기록 후 10분이 지나 background 알람이 세션을 닫는다
    const { endSession } = await import("../storage.js");
    await endSession();
    await page.play(60);

    page = await page.reload();
    await page.play(60);
    await page.goTo("BBBB");

    const records = browser.recordsOf("AAAA");
    expect(records).toHaveLength(1);
    expect(records[0].watchedSeconds).toBe(12 * 60);
    expect(browser.storage.dump().sessions[0].videos[0]).toMatchObject({
      videoId: "AAAA",
      watchedSeconds: 12 * 60,
    });
  });

  it("세션이 닫힌 뒤 새로고침해 이어 쓰는 기록은 재생해도 마지막 시청 시각을 바꾸지 않고 세션을 되살리지 않는다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    const { endSession } = await import("../storage.js");
    await endSession();
    const closedLastWatchedAt = browser.storage.dump().lastWatchedAt;

    page = await page.reload();
    await page.play(60);

    expect(browser.storage.dump().lastWatchedAt).toBe(closedLastWatchedAt);
    expect(browser.storage.dump().currentSession).toBeNull();
  });

  it("재현 B: 10분 안에 새로고침하면 다시 연 뒤 본 시간까지 같은 기록에 더한다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(180);

    page = await page.reload();
    await page.play(180);
    await page.goTo("BBBB");

    const records = browser.recordsOf("AAAA");
    expect(records).toHaveLength(1);
    expect(records[0].watchedSeconds).toBe(360);
  });

  it("재현 C: 홈에 갔다가 다시 열어 본 시간도 같은 기록에 더한다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    await page.goTo(null);
    await page.goTo("AAAA");
    await page.play(30);
    await page.goTo("BBBB");

    const records = browser.recordsOf("AAAA");
    expect(records).toHaveLength(1);
    expect(records[0].watchedSeconds).toBe(60);
  });

  it("홈에 갔다가 9분 뒤에 다시 열면 이어 쓴다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    await page.goTo(null);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    await page.goTo("AAAA");
    await page.play(30);
    await page.goTo("BBBB");

    const records = browser.recordsOf("AAAA");
    expect(records).toHaveLength(1);
    expect(records[0].watchedSeconds).toBe(60);
  });

  it("홈에 갔다가 11분 뒤에 다시 열면 새 시청으로 기록하고, 앞 기록은 그대로 둔다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    await page.goTo(null);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.goTo("AAAA");
    await page.play(20);
    await page.goTo("BBBB");

    const records = browser.recordsOf("AAAA");
    expect(records.map((r) => r.watchedSeconds)).toEqual([30, 20]);
    expect(records[0].eventId).not.toBe(records[1].eventId);
  });

  it("일시정지한 채 11분이 지난 뒤 새로고침하면 새로 기록한다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);

    page = await page.reload();
    await page.goTo("BBBB");
    expect(browser.recordsOf("AAAA")).toHaveLength(2);
  });

  it("일시정지한 채 새로고침을 거듭해도 마지막 재생 시각은 앞 시청의 것이라, 합쳐 11분이 지나면 새로 기록한다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    page = await page.reload(); // 6분: 이어 씀
    await vi.advanceTimersByTimeAsync(5 * MINUTE);

    page = await page.reload(); // 마지막 재생 후 11분
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA")).toHaveLength(2);
  });

  it("같은 탭에서 다른 영상을 새로 열면 지금처럼 새로 기록하고 앞 영상 기록은 건드리지 않는다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    await page.goTo(null);

    const other = await browser.openPage({ videoId: "BBBB" });

    expect(browser.recordsOf("BBBB")).toHaveLength(1);
    expect(other.identity().eventId).toBe(browser.recordsOf("BBBB")[0].eventId);
    expect(browser.recordsOf("AAAA")[0].watchedSeconds).toBe(30);
  });

  it("다른 탭(저장값이 없는 탭)에서 같은 영상을 열면 앞 탭의 기록에 이어 쓰지 않고 그 탭의 기록을 따로 남긴다", async () => {
    const page = await browser.openPage({ tabId: 7, videoId: "AAAA" });
    await page.play(30);
    browser.stopTimers();

    const otherTab = await browser.openPage({ tabId: 8, videoId: "AAAA" });

    const records = browser.recordsOf("AAAA");
    expect(records.map((r) => r.tabId)).toEqual([7, 8]);
    expect(otherTab.identity().eventId).toBe(records[1].eventId);
    expect(browser.storage.dump().tabwatch__8.eventId).toBe(records[1].eventId);
    // 앞 탭의 기록은 그대로다
    expect(page.identity().eventId).toBe(records[0].eventId);
  });

  it("탭 번호를 받지 못하면 지금 동작과 같다(이어 쓰지 않음)", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(180);

    page = await page.reload({ tabIdFails: true });

    expect(page.identity()).toBeNull();
    expect(browser.recordsOf("AAAA")).toHaveLength(1);
  });

  it("저장소를 읽지 못하면 지금처럼 기록 실패를 보고하고 이어 쓰지 않는다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(180);

    page = await page.reload({ storageGetFails: true });

    expect(page.identity()).toBeNull();
    expect(browser.errorReports).toEqual([
      {
        type: "client-error",
        code: "RECORD_FAILED",
        where: "content.recordVideo",
      },
    ]);
  });

  it("앞 시청이 백그라운드였으면 다시 연 뒤 화면에서 봤어도 백그라운드로 합친다", async () => {
    let page = await browser.openPage({ videoId: "AAAA", hidden: true });
    await page.play(30);

    page = await page.reload({ hidden: false });
    await page.play(30);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA")[0]).toMatchObject({
      watchedSeconds: 60,
      wasBackgrounded: 1,
    });
  });

  it("앞 시청이 화면이었고 다시 연 뒤 백그라운드였으면 백그라운드로 합친다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);

    page = await page.reload({ hidden: true });
    await page.play(30);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA")[0]).toMatchObject({
      watchedSeconds: 60,
      wasBackgrounded: 1,
    });
  });

  it("이어 쓰다가 탭이 갑자기 닫혀도(pagehide 없음) 재시도 큐가 이어 쓴 시간까지 담긴 체크포인트를 보낸다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(180);
    // 영상 기록 POST는 성공했다(체크포인트는 서버에 행이 있어야 보낸다)
    const [key] = Object.keys(browser.storage.dump()).filter((k) =>
      k.startsWith("video__"),
    );
    await browser.storage.set({
      [key]: { ...browser.storage.dump()[key], sent: true },
    });

    page = await page.reload(); // 앞 구간 180초가 최종값으로 남는다
    await page.play(60);
    browser.stopTimers(); // 브라우저 강제 종료

    const { getUnsentWatchStats, pruneWatchCheckpoints } =
      await import("../storage.js");
    const later = Date.now() + 3 * MINUTE;
    await pruneWatchCheckpoints(later);
    const items = await getUnsentWatchStats(later);

    expect(items).toContainEqual(
      expect.objectContaining({
        eventId: browser.recordsOf("AAAA")[0].eventId,
        source: "checkpoint",
        watchedSeconds: 240,
      }),
    );
  });

  it("이어 쓴 뒤 정상적으로 떠나면 합친 시간이 다시 최종값이 된다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(180);

    page = await page.reload();
    expect(browser.recordsOf("AAAA")[0].watchStatsSource).toBe("checkpoint");
    await page.play(60);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA")[0]).toMatchObject({
      watchedSeconds: 240,
      watchStatsSource: "final",
    });
  });

  it("다른 영상을 재는 중에 앞서 본 영상으로 돌아오면 이어 쓰지 않는다(다시 본 영상은 별도 기록)", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(30);
    await page.goTo(null); // A의 마지막 기록을 남김
    await page.goTo("BBBB");
    await page.play(5);
    // B를 떠날 때 탭 기록이 B로 바뀌고, 이 탭이 B를 재는 중이었으므로 A의 앞 기록에 이어 쓰지 않는다
    await page.goTo("AAAA");

    expect(browser.recordsOf("AAAA")).toHaveLength(2);
  });
});

// 다른 탭이 같은 세션에 방금 기록한 영상으로 옮겨 가도 직전 영상 확정과 이 탭의 기록이 빠지지 않는다.
// 페이지를 열 때마다 전역(document·location)이 그 페이지 것으로 바뀌므로, 다른 탭의 기록은
// 먼저 열어 둔 탭의 recordVideo를 직접 불러 만든다(전역을 바꾸지 않는다)
describe("content.js 다중 탭 — 다른 탭이 방금 기록한 영상으로 옮겨 갈 때", () => {
  let browser;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
    browser = createTabBrowser();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function recordInOtherTab(otherTab, videoId) {
    await otherTab.api.recordVideo(
      videoId,
      `영상 ${videoId}`,
      null,
      null,
      null,
      false,
      null,
      null,
    );
  }

  it("직전 영상의 시청 시간을 확정하고, 이 탭의 기록을 따로 남긴다", async () => {
    const otherTab = await browser.openPage({ tabId: 7 });
    const page = await browser.openPage({ tabId: 8, videoId: "V0" });
    await page.play(20);
    await recordInOtherTab(otherTab, "V1");

    await page.goTo("V1");

    expect(browser.recordsOf("V0")[0].watchedSeconds).toBe(20);
    const v1 = browser.recordsOf("V1");
    expect(v1.map((r) => r.tabId)).toEqual([7, 8]);
    expect(page.identity().eventId).toBe(v1[1].eventId);
  });

  it("이어서 다음 영상으로 가면 이 탭의 기록에 시간이 붙고, 앞 영상과 다른 탭의 기록은 그대로다", async () => {
    const otherTab = await browser.openPage({ tabId: 7 });
    const page = await browser.openPage({ tabId: 8, videoId: "V0" });
    await page.play(20);
    await recordInOtherTab(otherTab, "V1");
    await page.goTo("V1");

    await page.play(15);
    await page.goTo("V2");

    expect(browser.recordsOf("V0")[0].watchedSeconds).toBe(20);
    const [fromOtherTab, fromThisTab] = browser.recordsOf("V1");
    expect(fromThisTab.watchedSeconds).toBe(15);
    expect(fromOtherTab.watchedSeconds).toBeUndefined();
    expect(browser.recordsOf("V2")).toHaveLength(1);
  });

  it("탭 번호를 모르면 같은 영상은 새로 기록하지 않지만, 직전 영상은 확정하고 그 뒤 시간이 거기에 다시 붙지 않는다", async () => {
    const otherTab = await browser.openPage({ tabId: 7 });
    const page = await browser.openPage({ videoId: "V0", tabIdFails: true });
    await page.play(20);
    await recordInOtherTab(otherTab, "V1");

    await page.goTo("V1");

    expect(browser.recordsOf("V1")).toHaveLength(1);
    expect(browser.recordsOf("V0")[0].watchedSeconds).toBe(20);
    expect(page.identity()).toBeNull();

    await page.play(15);
    await page.goTo("V2");

    expect(browser.recordsOf("V0")[0].watchedSeconds).toBe(20);
    expect(browser.recordsOf("V2")).toHaveLength(1);
  });
});

describe("content.js 확장 업데이트로 다시 넣은 스크립트 — 첫 체크포인트 전이어도 같은 기록에 이어 쓴다", () => {
  let browser;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
    browser = createTabBrowser();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("기록 후 첫 체크포인트 전에 다시 넣어도 같은 eventId에 다시 넣은 뒤 본 시간이 남는다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    const { eventId } = page.identity();
    const intervalSeconds = page.api.WATCH_CHECKPOINT_INTERVAL_MS / 1000;
    await page.play(intervalSeconds / 2); // 첫 체크포인트 전

    page = await page.reinject();
    expect(page.identity()).toEqual(expect.objectContaining({ eventId }));
    await page.play(60);
    await page.goTo("BBBB");

    // 업데이트 전에 본 시간은 끊긴 스크립트가 쓰지 못해 잃는다
    const records = browser.recordsOf("AAAA");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ eventId, watchedSeconds: 60 });
  });

  it("다시 넣은 뒤 체크포인트 간격이 지나면 그 기록의 체크포인트를 쓴다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    const { eventId } = page.identity();
    await page.play(5);

    page = await page.reinject();
    await page.play(page.api.WATCH_CHECKPOINT_INTERVAL_MS / 1000);

    expect(browser.storage.dump()[`watchcp__${eventId}`]).toEqual(
      expect.objectContaining({ eventId }),
    );
  });
});

describe("content.js 같은 탭에서 일시정지 후 다시 재생 — 마지막 재생 후 10분이 지났으면 새 시청으로 기록한다", () => {
  const MINUTE = 60 * 1000;
  let browser;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
    browser = createTabBrowser();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("11분 멈춘 뒤 재생하면 앞 기록은 멈춘 시점 값으로 확정하고, 다시 재생한 시각으로 앞 기록에 이어진 새 기록을 만든다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    const resumedAt = new Date().toISOString();
    await page.play(30);
    await page.goTo("BBBB");

    const [first, second] = browser.recordsOf("AAAA");
    expect(browser.recordsOf("AAAA")).toHaveLength(2);
    expect(first).toMatchObject({
      watchedSeconds: 60,
      resumedFromEventId: null,
    });
    expect(second).toMatchObject({
      watchedSeconds: 30,
      watchedAt: resumedAt,
      resumedFromEventId: first.eventId,
      entryHost: null,
      entryPath: null,
      navigationTrigger: null,
    });
    expect(second.eventId).not.toBe(first.eventId);
  });

  it("새 기록을 만들면 마지막 시청 시각이 다시 재생한 시각으로 바뀌고, 이어 재생하는 동안 체크포인트가 계속 갱신해 팝업이 수집 중으로 보인다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    const resumedAt = Date.now();
    await page.play(5); // 첫 체크포인트 전

    expect(browser.storage.dump().lastWatchedAt).toBe(
      new Date(resumedAt).toISOString(),
    );

    await page.play(25);
    expect(browser.storage.dump().lastWatchedAt).toBe(
      new Date(resumedAt + 30 * 1000).toISOString(),
    );
  });

  it("9분 멈춘 뒤 재생하면 지금처럼 같은 기록에 이어 쓴다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    await page.play(30);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA").map((r) => r.watchedSeconds)).toEqual([
      90,
    ]);
  });

  it("정확히 10분 멈췄으면 새 시청이다(다시 연 영상의 규칙과 같음)", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await page.play(30);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA").map((r) => r.watchedSeconds)).toEqual([
      60, 30,
    ]);
  });

  it("23:50(KST)에 멈추고 다음 날 다시 재생하면 새 기록은 다음 날 시각으로 남는다", async () => {
    vi.setSystemTime(Date.parse("2026-10-26T23:49:00+09:00"));
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    vi.setSystemTime(Date.parse("2026-10-27T00:05:00+09:00"));
    await page.play(30);

    expect(browser.recordsOf("AAAA")[1].watchedAt).toBe(
      new Date("2026-10-27T00:05:00+09:00").toISOString(),
    );
  });

  it("한 번도 재생하지 않고 11분 뒤 처음 재생하면 연 시점 기록(0초)과 새 기록으로 나눈다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.play(30);
    await page.goTo("BBBB");

    const [first, second] = browser.recordsOf("AAAA");
    expect([first.watchedSeconds, second.watchedSeconds]).toEqual([0, 30]);
    expect(second.resumedFromEventId).toBe(first.eventId);
  });

  it("주소가 이미 다른 영상으로 바뀐 뒤의 재생(이동이 끝나기 전)으로는 앞 영상을 나누지 않는다", async () => {
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    page.setUrl("BBBB");
    await page.play(5);

    expect(browser.recordsOf("AAAA")).toHaveLength(1);
    expect(browser.recordsOf("BBBB")).toHaveLength(0);
  });

  it("새로고침으로 이어 쓴 뒤에도 앞 시청의 마지막 재생 시각을 기준으로, 합쳐 11분 쉬었으면 나눈다", async () => {
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    page = await page.reload(); // 6분: 이어 씀
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await page.play(30);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA").map((r) => r.watchedSeconds)).toEqual([
      60, 30,
    ]);
  });
});

describe("content.js 일시정지 후 다시 재생해 나눌 때 — 세션 종료·참여 종료·체크포인트·전송과 함께", () => {
  const MINUTE = 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("멈춘 사이 세션이 닫혀 앞 기록이 sessions[]로 옮겨졌어도 그 안의 앞 기록을 멈춘 시점 값으로 확정하고, 새 기록은 새 세션에 넣는다", async () => {
    const browser = createTabBrowser();
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    const { endSession } = await import("../storage.js");
    await endSession();
    await page.play(30);
    await page.goTo("BBBB");

    const closed = browser.storage.dump().sessions[0];
    expect(closed.videos).toHaveLength(1);
    expect(closed.videos[0]).toMatchObject({
      videoId: "AAAA",
      watchedSeconds: 60,
      watchStatsSource: "final",
    });
    const [, second] = browser.recordsOf("AAAA");
    expect(second).toMatchObject({
      watchedSeconds: 30,
      resumedFromEventId: closed.videos[0].eventId,
    });
    expect(browser.storage.dump().currentSession.sessionId).not.toBe(
      closed.sessionId,
    );
  });

  it("멈춘 사이 수집 기간이 끝났으면 새 기록을 만들지 않고 앞 기록만 확정하며, 다시 재생한 시간이 앞 기록에 붙지 않는다", async () => {
    // installDate 1970-01-01T09:00 KST → 수집 종료는 설치+TOTAL_DAYS일 00:00 KST
    const collectionEndsAt = collectionEndsAtFor("1970-01-01T00:00:00.000Z");
    vi.setSystemTime(collectionEndsAt - 2 * MINUTE);
    const browser = createTabBrowser({
      initialStorage: { installDate: "1970-01-01T00:00:00.000Z" },
    });
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.play(30);
    await page.goTo("BBBB");

    expect(
      browser
        .recordsOf("AAAA")
        .map((r) => [r.watchedSeconds, r.watchStatsSource]),
    ).toEqual([[60, "final"]]);
    expect(page.identity()).toBeNull();
  });

  it("나눈 뒤 체크포인트와 탭 기록은 새 기록을 가리키고, 앞 기록의 체크포인트는 멈춘 시점 값으로 남는다", async () => {
    const browser = createTabBrowser();
    const page = await browser.openPage({ tabId: 7, videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.play(30); // 그 사이 체크포인트 주기가 돈다

    const [first, second] = browser.recordsOf("AAAA");
    const dump = browser.storage.dump();
    expect(dump[`watchcp__${first.eventId}`].watchedSeconds).toBe(60);
    expect(dump[`watchcp__${second.eventId}`].eventId).toBe(second.eventId);
    expect(dump.tabwatch__7).toMatchObject({
      videoId: "AAAA",
      eventId: second.eventId,
    });
  });

  it("나눈 직후 새로고침하면 앞 기록이 아니라 새 기록에 이어 쓴다", async () => {
    const browser = createTabBrowser();
    let page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.play(30);

    page = await page.reload();
    await page.play(20);
    await page.goTo("BBBB");

    const records = browser.recordsOf("AAAA");
    expect(records.map((r) => r.watchedSeconds)).toEqual([60, 50]);
    expect(records[1].resumedFromEventId).toBe(records[0].eventId);
  });

  it("서버에는 앞 기록의 확정 PATCH를 앞 eventId로, 새 기록 POST를 resumedFromEventId와 함께 보낸다", async () => {
    const requests = [];
    const browser = createTabBrowser({
      initialStorage: { anonymousId: "a1", serverUrl: "https://srv.example" },
      fetch: (url, options = {}) => {
        requests.push({
          url,
          method: options.method,
          body: JSON.parse(options.body),
        });
        return Promise.resolve({ ok: true });
      },
    });
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.play(30);

    const [first, second] = browser.recordsOf("AAAA");
    const afterSplit = requests.slice(1);
    expect(afterSplit).toEqual(
      expect.arrayContaining([
        {
          url: `https://srv.example/api/video-events/${first.eventId}`,
          method: "PATCH",
          body: expect.objectContaining({ watchedSeconds: 60 }),
        },
        {
          url: "https://srv.example/api/video-events",
          method: "POST",
          body: expect.objectContaining({
            eventId: second.eventId,
            resumedFromEventId: first.eventId,
          }),
        },
      ]),
    );
    expect(requests[0].body.resumedFromEventId).toBeNull();
    expect(first.sent).toBe(true);
    expect(first.watchStatsSent).toBe(true);
  });
});

describe("content.js 영상 기록의 탭 번호 — 세션을 닫을 때 다른 탭의 동시 기록만 합친다", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("같은 탭에서 10초 안에 A → B → 뒤로 가기 A를 해도 세션을 닫은 뒤 세 기록이 남고, 탭 번호는 서버로 보내지 않는다", async () => {
    const posts = [];
    const browser = createTabBrowser({
      initialStorage: { anonymousId: "a1", serverUrl: "https://srv.example" },
      fetch: (_url, options = {}) => {
        if (options.method === "POST") posts.push(JSON.parse(options.body));
        return Promise.resolve({ ok: true });
      },
    });
    const page = await browser.openPage({ tabId: 7, videoId: "AAAA" });
    await page.goTo("BBBB");
    await page.goTo("AAAA");
    const { endSession } = await import("../storage.js");
    await endSession();

    const videos = browser.storage.dump().sessions[0].videos;
    expect(videos.map((v) => [v.videoId, v.tabId])).toEqual([
      ["AAAA", 7],
      ["BBBB", 7],
      ["AAAA", 7],
    ]);
    expect(posts).toHaveLength(3);
    for (const body of posts) expect(body).not.toHaveProperty("tabId");
  });

  it("탭 번호를 받지 못하면 기록의 탭 번호는 비어 있다", async () => {
    const browser = createTabBrowser();
    await browser.openPage({ videoId: "AAAA", tabIdFails: true });

    expect(browser.recordsOf("AAAA")).toEqual([
      expect.objectContaining({ tabId: null }),
    ]);
  });
});

describe("content.js 재생목록 여부 — 직전·현재 URL에 재생목록이 있었는지만 보낸다", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const LIST = "&list=PLsecret123&index=2";

  function browserWithPosts() {
    const posts = [];
    const browser = createTabBrowser({
      initialStorage: { anonymousId: "a1", serverUrl: "https://srv.example" },
      fetch: (_url, options = {}) => {
        if (options.method === "POST") posts.push(JSON.parse(options.body));
        return Promise.resolve({ ok: true });
      },
    });
    return { browser, posts };
  }

  it("재생목록 안에서 다음 영상으로 넘어가면 직전·현재 모두 1을 보내고 기록에도 남긴다", async () => {
    const { browser, posts } = browserWithPosts();
    const page = await browser.openPage({ videoId: "AAAA", query: LIST });
    await page.goTo("BBBB", { query: LIST });

    expect(posts.at(-1)).toMatchObject({
      videoId: "BBBB",
      entryPath: "/watch",
      entryHasList: 1,
      watchHasList: 1,
    });
    expect(browser.recordsOf("BBBB")[0]).toMatchObject({
      entryHasList: 1,
      watchHasList: 1,
    });
  });

  it("재생목록 페이지에서 연 영상은 /playlist와 함께 1을 보낸다", async () => {
    const { browser, posts } = browserWithPosts();
    await browser.openPage({
      videoId: "AAAA",
      query: LIST,
      referrer: "https://www.youtube.com/playlist?list=PLsecret123",
    });

    expect(posts[0]).toMatchObject({
      entryPath: "/playlist",
      entryHasList: 1,
      watchHasList: 1,
    });
  });

  it("재생목록에서 옆 추천으로 빠져나가면 현재 URL은 0을 보낸다", async () => {
    const { browser, posts } = browserWithPosts();
    const page = await browser.openPage({ videoId: "AAAA", query: LIST });
    await page.goTo("CCCC");

    expect(posts.at(-1)).toMatchObject({
      videoId: "CCCC",
      entryHasList: 1,
      watchHasList: 0,
    });
  });

  it("직전 페이지를 모르면 직전 값은 비워 둔다", async () => {
    const { browser, posts } = browserWithPosts();
    await browser.openPage({ videoId: "AAAA" });

    expect(posts[0]).toMatchObject({ entryHasList: null, watchHasList: 0 });
  });

  it("같은 영상에 재생목록이 붙은 뒤 다음 영상으로 넘어가면 직전 값도 1이다", async () => {
    const { browser, posts } = browserWithPosts();
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.goTo("AAAA", { query: LIST });
    await page.goTo("BBBB", { query: LIST });

    // 같은 영상에서 주소만 바뀐 것은 새 기록이 아니다
    expect(posts.map((p) => p.videoId)).toEqual(["AAAA", "BBBB"]);
    expect(posts.at(-1)).toMatchObject({ entryHasList: 1, watchHasList: 1 });
  });

  it("같은 영상에서 재생목록이 빠진 뒤 다른 재생목록 영상으로 가면 직전 값은 0이다", async () => {
    const { browser, posts } = browserWithPosts();
    const page = await browser.openPage({ videoId: "AAAA", query: LIST });
    await page.goTo("AAAA");
    await page.goTo("BBBB", { query: "&list=PLother456" });

    expect(posts.map((p) => p.videoId)).toEqual(["AAAA", "BBBB"]);
    expect(posts.at(-1)).toMatchObject({ entryHasList: 0, watchHasList: 1 });
  });

  it("목록 ID와 쿼리 원문은 전송 본문과 로컬 저장소 어디에도 남지 않는다", async () => {
    const { browser, posts } = browserWithPosts();
    const page = await browser.openPage({
      videoId: "AAAA",
      query: LIST,
      referrer: "https://www.youtube.com/playlist?list=PLsecret123",
    });
    await page.goTo("BBBB", { query: LIST });

    for (const text of [
      JSON.stringify(posts),
      JSON.stringify(browser.storage.dump()),
    ]) {
      expect(text).not.toContain("PLsecret123");
      expect(text).not.toContain("list=");
    }
  });
});

describe("content.js 일시정지 후 다시 재생 — 재고 있지 않던 <video>가 재생을 시작하는 경로", () => {
  const MINUTE = 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("열 때 <video>가 없었고 11분 뒤 생긴 플레이어로 처음 재생하면 연 시점 기록(0초)과 새 기록으로 나눈다", async () => {
    const browser = createTabBrowser();
    const page = await browser.openPage({ videoId: "AAAA", withVideo: false });
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.playNewElement(30);
    await page.goTo("BBBB");

    const [first, second] = browser.recordsOf("AAAA");
    expect([first.watchedSeconds, second.watchedSeconds]).toEqual([0, 30]);
    expect(second.resumedFromEventId).toBe(first.eventId);
  });

  it("멈춘 사이 플레이어 요소가 바뀌고 11분 뒤 재생하면 앞 기록은 멈춘 시점 값으로 두고 새 기록으로 나눈다", async () => {
    const browser = createTabBrowser();
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.playNewElement(30);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA").map((r) => r.watchedSeconds)).toEqual([
      60, 30,
    ]);
  });

  it("요소가 바뀌어도 9분 쉬었으면 지금처럼 같은 기록에 이어 쓴다", async () => {
    const browser = createTabBrowser();
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    await page.playNewElement(30);
    await page.goTo("BBBB");

    expect(browser.recordsOf("AAAA").map((r) => r.watchedSeconds)).toEqual([
      90,
    ]);
  });
});

describe("content.js 일시정지 후 다시 재생해 나눌 때 — 수집 중 영상 수", () => {
  const MINUTE = 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("새 기록이 새 세션에 들어가면 그 세션의 수집 중 영상 수는 1이다", async () => {
    const browser = createTabBrowser();
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    const firstSession = browser.storage.dump().currentSession.sessionId;
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await page.play(30);

    const { currentSession } = browser.storage.dump();
    expect(currentSession.sessionId).not.toBe(firstSession);
    expect(currentSession.videoCount).toBe(1);
  });

  it("다른 탭이 그 사이 세션을 이어 줘 앞 기록과 같은 세션에 들어가면 수집 중 영상 수를 올리지 않는다", async () => {
    const browser = createTabBrowser();
    const page = await browser.openPage({ videoId: "AAAA" });
    await page.play(60);
    const firstSession = browser.storage.dump().currentSession.sessionId;
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    // 다른 탭이 방금 영상을 기록했다(같은 세션이 이어짐)
    await browser.storage.set({ lastWatchedAt: new Date().toISOString() });
    await page.play(30);

    const { currentSession } = browser.storage.dump();
    expect(currentSession.sessionId).toBe(firstSession);
    expect(currentSession.videoCount).toBe(1);
    expect(browser.recordsOf("AAAA")).toHaveLength(2);
  });
});

describe("content.js recordVideo — 다시 재생해 나누는 기록(resumedFromEventId)", () => {
  it("앞 기록의 eventId를 저장·전송하고, 같은 세션에 같은 영상이 마지막 기록이어도 새로고침 중복으로 거르지 않는다", async () => {
    const storage = createSharedStorage({
      currentSession: { sessionId: "s1", startTime: "t0" },
      lastRecordedVideo: { videoId: "v1", sessionId: "s1", eventId: "evt-0" },
      anonymousId: "a1",
      serverUrl: "http://localhost:3000",
    });
    let sentBody = null;
    const recordVideo = await loadRecordVideo(
      { runtime: { id: "fake-extension-id" }, storage: { local: storage } },
      (_url, options) => {
        sentBody = JSON.parse(options.body);
        return Promise.resolve({ ok: true });
      },
      { log: () => {}, warn: () => {} },
    );

    await recordVideo(
      "v1",
      "영상1",
      null,
      null,
      null,
      false,
      null,
      null,
      "evt-0",
    );
    await flushMicrotasks();

    const videos = collectVideos(storage.dump(), "s1");
    expect(videos).toHaveLength(1);
    expect(videos[0].resumedFromEventId).toBe("evt-0");
    expect(sentBody).toMatchObject({
      eventId: videos[0].eventId,
      resumedFromEventId: "evt-0",
    });
  });
});

describe("content.js 참여 기간 종료 — 새 수집 중단", () => {
  // installDate 1970-01-01T09:00 KST → 수집 종료는 설치+TOTAL_DAYS일 00:00 KST, 전송 종료 END_GRACE_DAYS일 뒤
  const INSTALL_DATE = "1970-01-01T00:00:00.000Z";
  const COLLECTION_ENDS_AT = collectionEndsAtFor(INSTALL_DATE);
  const TRANSMISSION_ENDS_AT =
    COLLECTION_ENDS_AT + globalThis.ViewLensStudy.END_GRACE_DAYS * 86400000;

  let videoEl, documentMock, locationMock, storage, fetchCalls, api;

  async function setup(initialStorage) {
    videoEl = createFakeVideoElement({ paused: true });
    documentMock = {
      title: "YouTube",
      referrer: "",
      hidden: false,
      addEventListener: () => {},
      querySelector: (sel) => (sel === "video" ? videoEl : null),
    };
    locationMock = { href: "https://www.youtube.com/" };
    storage = createSharedStorage(initialStorage);
    fetchCalls = [];
    const fetchMock = (url, options = {}) => {
      fetchCalls.push({ url, method: options.method });
      return Promise.resolve({ ok: true });
    };
    ({ api, document: documentMock } = await loadFullVideoLifecycle(
      documentMock,
      locationMock,
      { runtime: { id: "fake-extension-id" }, storage: { local: storage } },
      fetchMock,
    ));
  }

  async function watch(videoId, seconds) {
    locationMock.href = `https://www.youtube.com/watch?v=${videoId}`;
    documentMock.title = `영상 ${videoId} - YouTube`;
    await api.handleVideoChange();
    await flushPendingMicrotasks();
    videoEl.paused = false;
    videoEl.dispatch("play");
    vi.setSystemTime(Date.now() + seconds * 1000);
    videoEl.paused = true;
    videoEl.dispatch("pause");
  }

  function recordedVideoIds() {
    return Object.entries(storage.dump())
      .filter(([k]) => k.startsWith("video__"))
      .map(([, v]) => v.videoId);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("수집 종료 후 본 영상은 기록하지 않고, 그 시청시간이 종료 전 영상에 붙지 않는다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(COLLECTION_ENDS_AT - 60000);
    await setup({ installDate: INSTALL_DATE });

    await watch("AAAA", 30);
    const eventIdA = api.getTrackedVideoIdentity()?.eventId;

    vi.setSystemTime(COLLECTION_ENDS_AT + 1000);
    await watch("BBBB", 50); // 종료 후 — 기록되지 않아야 한다
    expect(api.getTrackedVideoIdentity()).toBeNull();

    await watch("CCCC", 10);
    locationMock.href = "https://www.youtube.com/";
    await api.handleVideoChange();
    await flushPendingMicrotasks();

    expect(recordedVideoIds()).toEqual(["AAAA"]);
    // A는 종료 전 30초로 확정되고, 종료 후 본 B의 50초로 덮이지 않는다
    expect(
      findVideoRecordByEventId(storage.dump(), eventIdA).watchedSeconds,
    ).toBe(30);
    expect(storage.dump().currentSession.videoCount).toBe(1);
  });

  it("수집 종료 후에는 새 영상 POST를 보내지 않는다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(COLLECTION_ENDS_AT + 1000);
    await setup({
      installDate: INSTALL_DATE,
      anonymousId: "a1",
      serverUrl: "https://srv.example",
    });

    await watch("AAAA", 10);

    expect(recordedVideoIds()).toEqual([]);
    expect(fetchCalls).toEqual([]);
  });

  it.each([
    ["유예 기간", COLLECTION_ENDS_AT + 1000, 1],
    ["전송 종료 후", TRANSMISSION_ENDS_AT + 1000, 0],
  ])(
    "종료 전 영상의 시청시간을 %s에 확정하면 로컬에는 남기고 PATCH는 %i건 보낸다",
    async (_label, finalizeAt, expectedPatches) => {
      vi.useFakeTimers();
      vi.setSystemTime(COLLECTION_ENDS_AT - 60000);
      await setup({
        installDate: INSTALL_DATE,
        anonymousId: "a1",
        serverUrl: "https://srv.example",
      });

      await watch("AAAA", 30);
      const eventIdA = api.getTrackedVideoIdentity()?.eventId;

      vi.setSystemTime(finalizeAt);
      locationMock.href = "https://www.youtube.com/";
      await api.handleVideoChange();
      await flushPendingMicrotasks();

      expect(
        findVideoRecordByEventId(storage.dump(), eventIdA).watchedSeconds,
      ).toBe(30);
      expect(fetchCalls.filter((c) => c.method === "PATCH")).toHaveLength(
        expectedPatches,
      );
    },
  );
});

describe("content.js recordVideo — 기록 실패를 오류 보고로 넘긴다", () => {
  async function makeFailingTab({ invalidateOnFailure = false } = {}) {
    const chromeMock = {
      runtime: {
        id: "fake-extension-id",
        sendMessage: vi.fn(() => Promise.resolve()),
      },
      storage: {
        local: {
          get: () => {
            if (invalidateOnFailure) delete chromeMock.runtime.id;
            return Promise.reject(new Error("QUOTA_BYTES quota exceeded"));
          },
          set: () => Promise.resolve(),
        },
      },
    };
    const consoleMock = { log: () => {}, warn: () => {} };
    const recordVideo = await loadRecordVideo(
      chromeMock,
      () => Promise.resolve({ ok: true }),
      consoleMock,
    );
    // 로드 때 보낸 탭 번호 요청은 오류 보고가 아니다
    chromeMock.runtime.sendMessage.mockClear();
    return { recordVideo, sendMessage: chromeMock.runtime.sendMessage };
  }

  it("storage 실패면 RECORD_FAILED를 코드·위치만 담아 background에 보낸다", async () => {
    const { recordVideo, sendMessage } = await makeFailingTab();

    await recordVideo("v1", "민감한 영상 제목", "www.google.com", null);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toEqual({
      type: "client-error",
      code: "RECORD_FAILED",
      where: "content.recordVideo",
    });
    const sent = JSON.stringify(sendMessage.mock.calls);
    expect(sent).not.toContain("민감한");
    expect(sent).not.toContain("v1");
    expect(sent).not.toContain("google");
    expect(sent).not.toContain("QUOTA");
  });

  it("컨텍스트가 무효화돼 실패했으면 보고하지 않는다", async () => {
    const { recordVideo, sendMessage } = await makeFailingTab({
      invalidateOnFailure: true,
    });

    await recordVideo("v1", "영상1");

    expect(sendMessage).not.toHaveBeenCalled();
  });
});

// 브라우저는 content.js를 module·exports가 없는 classic script로 실행한다. 테스트용 내보내기
// 블록이 그 환경에서 오류를 내거나 전역을 만들지 않는지 같은 조건(vm, 모듈 아님)으로 확인한다.
describe("content.js classic script 실행 — 테스트용 내보내기가 브라우저에 영향을 주지 않는다", () => {
  function createBrowserLikeContext() {
    return vm.createContext({
      document: {
        referrer: "",
        title: "",
        hidden: false,
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      window: { addEventListener: () => {} },
      location: { href: "https://www.youtube.com/" },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
      },
      fetch: () => Promise.resolve(),
      ViewLensStudy: globalThis.ViewLensStudy,
      console: { log: () => {}, warn: () => {}, error: () => {} },
      crypto: globalThis.crypto,
      setTimeout,
      // 실제 타이머를 남기지 않도록 등록만 받는다
      setInterval: () => 0,
    });
  }

  it("모듈이 아닌 스크립트로 파싱된다(export 문이 없다)", () => {
    expect(
      () => new vm.Script(readFileSync(CONTENT_PATH, "utf8")),
    ).not.toThrow();
  });

  it("module이 없는 환경에서 오류 없이 실행되고 module·exports를 만들지 않는다", () => {
    const context = createBrowserLikeContext();
    expect(() =>
      vm.runInContext(readFileSync(CONTENT_PATH, "utf8"), context),
    ).not.toThrow();
    expect(context.module).toBeUndefined();
    expect(context.exports).toBeUndefined();
  });
});

// 저장 호출 중 조건에 맞는 다음 호출 하나를 붙잡아 둔다. 그동안 다른 쪽 저장을 끝까지 돌려,
// 읽기와 쓰기 사이에 다른 쓰기가 끼는 순간을 타이밍 운 없이 재현한다
function createHoldableStorage(initial = {}) {
  const base = createSharedStorage(initial);
  const holds = [];
  const wrap = (method) => async (arg) => {
    const index = holds.findIndex(
      (h) => h.method === method && h.match(arg ?? null),
    );
    if (index >= 0) {
      const [held] = holds.splice(index, 1);
      held.reach();
      await held.released;
    }
    return base[method](arg);
  };
  return {
    get: wrap("get"),
    set: wrap("set"),
    remove: wrap("remove"),
    dump: base.dump,
    // reached: 붙잡힌 순간 풀린다. release: 붙잡은 호출을 그대로 실행시킨다
    hold(method, match) {
      let reach;
      let release;
      const reached = new Promise((resolve) => (reach = resolve));
      const released = new Promise((resolve) => (release = resolve));
      holds.push({ method, match, reach, released });
      return { reached, release };
    },
  };
}

// 한 탭의 content.js와 같은 저장소를 쓰는 background 쪽 storage.js를 함께 불러온다.
// 영상 기록 고치기 메시지는 background.js처럼 storage.js의 저장 큐로 넘긴다
async function loadTabWithBackground(storage, { tabId = null } = {}) {
  let background;
  const { api } = await loadContent({
    chrome: {
      runtime: {
        id: "fake-extension-id",
        sendMessage: async (message) => {
          if (message?.type === "get-tab-id") return tabId;
          if (message?.type !== "patch-video-record") return undefined;
          const { target, patch } = structuredClone(message);
          return { applied: await background.patchVideoRecord(target, patch) };
        },
      },
      storage: { local: storage },
    },
    console: { log: () => {}, warn: () => {} },
  });
  background = await import("../storage.js");
  return { recordVideo: api.recordVideo, background };
}

const LEFT_STATS = {
  watchedSeconds: 55.5,
  playbackRate: 1,
  wasBackgrounded: 0,
};
const minutesAgo = (minutes) =>
  new Date(Date.now() - minutes * 60 * 1000).toISOString();
const hasKeyWithPrefix = (prefix) => (keys) =>
  [].concat(keys ?? []).some((k) => k.startsWith(prefix));

// 탭 스크립트가 저장 큐 밖에서 쓰던 버그의 재현
describe("content.js 시청 시간 확정과 background 저장이 겹칠 때 — 양쪽 변경이 모두 남는다", () => {
  const closedSession = () => ({
    sessionId: "s-old",
    startTime: minutesAgo(40),
    endTime: minutesAgo(25),
    syncedToServer: true,
    videos: [
      {
        videoId: "vA",
        eventId: "evt-A",
        watchedAt: "2026-11-16T00:00:00.000Z",
        sent: false,
      },
    ],
  });
  const findA = (dump) =>
    dump.sessions
      .find((s) => s.sessionId === "s-old")
      .videos.find((v) => v.eventId === "evt-A");

  it("content가 닫힌 세션 목록을 읽은 뒤 background가 보냄 표시를 하면, 보냄 표시와 최종값이 모두 남는다", async () => {
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s-new", startTime: minutesAgo(1) },
      lastWatchedAt: minutesAgo(1),
      sessions: [closedSession()],
    });
    const { recordVideo, background } = await loadTabWithBackground(storage);
    const contentWrite = storage.hold("set", (obj) => "sessions" in obj);

    recordVideo("vB", "영상B", null, null, null, null, LEFT_STATS, {
      sessionId: "s-old",
      eventId: "evt-A",
    });
    await contentWrite.reached;
    const marking = background.markVideoEventSent({
      location: "session",
      sessionId: "s-old",
      videoId: "vA",
      watchedAt: "2026-11-16T00:00:00.000Z",
    });
    await flushMicrotasks();
    contentWrite.release();
    await marking;
    await flushMicrotasks();

    expect(findA(storage.dump())).toMatchObject({
      sent: true,
      watchedSeconds: 55.5,
      watchStatsSource: "final",
    });
  });

  it("background가 닫힌 세션 목록을 읽은 뒤 content가 최종값을 쓰면, 최종값과 보냄 표시가 모두 남는다", async () => {
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s-new", startTime: minutesAgo(1) },
      lastWatchedAt: minutesAgo(1),
      sessions: [closedSession()],
    });
    const { recordVideo, background } = await loadTabWithBackground(storage);
    const backgroundWrite = storage.hold("set", (obj) => "sessions" in obj);

    const marking = background.markVideoEventSent({
      location: "session",
      sessionId: "s-old",
      videoId: "vA",
      watchedAt: "2026-11-16T00:00:00.000Z",
    });
    await backgroundWrite.reached;
    recordVideo("vB", "영상B", null, null, null, null, LEFT_STATS, {
      sessionId: "s-old",
      eventId: "evt-A",
    });
    await flushMicrotasks();
    backgroundWrite.release();
    await marking;
    await flushMicrotasks();

    expect(findA(storage.dump())).toMatchObject({
      sent: true,
      watchedSeconds: 55.5,
      watchStatsSource: "final",
    });
  });

  it("background가 열린 영상 기록을 읽은 뒤 content가 같은 기록에 최종값을 쓰면, 최종값과 보냄 표시가 모두 남는다", async () => {
    const key = "video__s1__evt-A";
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s1", startTime: minutesAgo(2) },
      lastWatchedAt: minutesAgo(1),
      [key]: {
        videoId: "vA",
        eventId: "evt-A",
        watchedAt: minutesAgo(1),
        sent: false,
      },
    });
    const { recordVideo, background } = await loadTabWithBackground(storage);
    const backgroundWrite = storage.hold("set", (obj) => key in obj);

    const marking = background.markVideoEventSent({ location: "live", key });
    await backgroundWrite.reached;
    recordVideo("vB", "영상B", null, null, null, null, LEFT_STATS, {
      sessionId: "s1",
      eventId: "evt-A",
    });
    await flushMicrotasks();
    backgroundWrite.release();
    await marking;
    await flushMicrotasks();

    expect(storage.dump()[key]).toMatchObject({
      sent: true,
      watchedSeconds: 55.5,
      watchStatsSource: "final",
    });
  });

  it("content가 닫힌 세션 목록을 읽은 뒤 background가 다른 세션을 닫으면, 닫은 세션과 최종값이 모두 남는다", async () => {
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s1", startTime: minutesAgo(15) },
      lastWatchedAt: minutesAgo(11),
      "video__s1__evt-B": {
        videoId: "vB",
        eventId: "evt-B",
        watchedAt: minutesAgo(11),
        sent: true,
      },
      sessions: [closedSession()],
    });
    const { recordVideo, background } = await loadTabWithBackground(storage);
    const contentWrite = storage.hold("set", (obj) => "sessions" in obj);

    recordVideo("vC", "영상C", null, null, null, null, LEFT_STATS, {
      sessionId: "s-old",
      eventId: "evt-A",
    });
    await contentWrite.reached;
    const closing = background.endSession();
    await flushMicrotasks();
    contentWrite.release();
    await closing;
    await flushMicrotasks();

    const dump = storage.dump();
    expect(dump.sessions.map((s) => s.sessionId)).toContain("s1");
    expect(findA(dump)).toMatchObject({ watchedSeconds: 55.5 });
  });

  it("다시 재생으로 앞 기록을 확정하는 순간 background가 세션을 닫아도, 닫은 세션과 앞 기록의 최종값이 모두 남는다", async () => {
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s1", startTime: minutesAgo(15) },
      lastWatchedAt: minutesAgo(11),
      "video__s1__evt-B": {
        videoId: "vB",
        eventId: "evt-B",
        watchedAt: minutesAgo(11),
        sent: true,
      },
      sessions: [closedSession()],
    });
    const { recordVideo, background } = await loadTabWithBackground(storage);
    const contentWrite = storage.hold("set", (obj) => "sessions" in obj);

    recordVideo(
      "vA",
      "영상A",
      null,
      null,
      null,
      null,
      LEFT_STATS,
      { sessionId: "s-old", eventId: "evt-A" },
      "evt-A",
    );
    await contentWrite.reached;
    const closing = background.endSession();
    await flushMicrotasks();
    contentWrite.release();
    await closing;
    await flushMicrotasks();

    const dump = storage.dump();
    expect(dump.sessions.map((s) => s.sessionId)).toContain("s1");
    expect(findA(dump)).toMatchObject({ watchedSeconds: 55.5 });
  });

  it("세션을 닫는 도중 열린 영상 기록에 최종값을 쓰면, 그 값이 닫힌 세션에 반영된다", async () => {
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s1", startTime: minutesAgo(15) },
      lastWatchedAt: minutesAgo(11),
      "video__s1__evt-A": {
        videoId: "vA",
        eventId: "evt-A",
        watchedAt: minutesAgo(11),
        sent: true,
      },
    });
    const { recordVideo, background } = await loadTabWithBackground(storage);
    // 세션 목록 저장은 끝났고 영상 기록 키를 지우기 직전
    const removing = storage.hold("remove", hasKeyWithPrefix("video__s1__"));

    const closing = background.endSession();
    await removing.reached;
    await recordVideo("vB", "영상B", null, null, null, null, LEFT_STATS, {
      sessionId: "s1",
      eventId: "evt-A",
    });
    await flushMicrotasks();
    removing.release();
    await closing;
    await flushMicrotasks();

    const a = storage
      .dump()
      .sessions.find((s) => s.sessionId === "s1")
      .videos.find((v) => v.eventId === "evt-A");
    expect(a).toMatchObject({
      watchedSeconds: 55.5,
      watchStatsSource: "final",
    });
  });
});

describe("content.js 큐 밖 저장 — 세션 종료·정리 작업과 겹칠 때", () => {
  it("세션을 닫는 사이 새 영상이 새 세션을 시작하면, 그 새 세션이 현재 세션으로 남는다", async () => {
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s1", startTime: minutesAgo(15) },
      lastWatchedAt: minutesAgo(11),
      "video__s1__evt-A": {
        videoId: "vA",
        eventId: "evt-A",
        watchedAt: minutesAgo(11),
        sent: true,
      },
    });
    const { recordVideo, background } = await loadTabWithBackground(storage);
    // 전체를 읽었고 세션 목록·현재 세션을 저장하기 직전
    const closingWrite = storage.hold("set", (obj) => "sessions" in obj);

    const closing = background.endSession();
    await closingWrite.reached;
    await recordVideo("vB", "영상B");
    const started = storage.dump().currentSession;
    closingWrite.release();
    await closing;

    expect(started.sessionId).not.toBe("s1");
    expect(storage.dump().currentSession?.sessionId).toBe(started.sessionId);
  });

  it("되돌린 현재 세션으로 새로고침 중복 거르기와 다음 세션 종료가 이어진다", async () => {
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s1", startTime: minutesAgo(15) },
      lastWatchedAt: minutesAgo(11),
      "video__s1__evt-A": {
        videoId: "vA",
        eventId: "evt-A",
        watchedAt: minutesAgo(11),
        sent: true,
      },
    });
    const { recordVideo, background } = await loadTabWithBackground(storage);
    const closingWrite = storage.hold("set", (obj) => "sessions" in obj);

    const closing = background.endSession();
    await closingWrite.reached;
    await recordVideo("vB", "영상B");
    const started = storage.dump().currentSession;
    closingWrite.release();
    await closing;

    // 같은 영상이 다시 감지돼도(새로고침) 기록을 늘리지 않는다
    await recordVideo("vB", "영상B");
    const openKeys = Object.keys(storage.dump()).filter((k) =>
      k.startsWith(`video__${started.sessionId}__`),
    );
    expect(openKeys).toHaveLength(1);
    expect(storage.dump().lastRecordedVideo).toMatchObject({
      videoId: "vB",
      sessionId: started.sessionId,
    });

    // 다음 종료 때 새 세션도 닫힌다
    await background.endSession();
    const dump = storage.dump();
    expect(dump.sessions.map((s) => s.sessionId)).toEqual([
      "s1",
      started.sessionId,
    ]);
    expect(dump.currentSession).toBeNull();
  });

  it("세션을 닫는 사이 새로 시작된 세션이 없으면 현재 세션을 비운 채로 둔다", async () => {
    const storage = createHoldableStorage({
      currentSession: { sessionId: "s1", startTime: minutesAgo(15) },
      lastWatchedAt: minutesAgo(11),
      lastRecordedVideo: { videoId: "vA", sessionId: "s1", eventId: "evt-A" },
      "video__s1__evt-A": {
        videoId: "vA",
        eventId: "evt-A",
        watchedAt: minutesAgo(11),
        sent: true,
      },
    });
    const { background } = await loadTabWithBackground(storage);

    await background.endSession();

    const dump = storage.dump();
    expect(dump.currentSession).toBeNull();
    expect(dump.lastRecordedVideo).toBeNull();
  });

  it("탭별 마지막 기록을 정리하는 사이 같은 탭이 새 영상을 기록하면, 새 탭 기록은 지워지지 않는다", async () => {
    const storage = createHoldableStorage({
      tabwatch__7: {
        videoId: "vOld",
        sessionId: "s0",
        eventId: "evt-old",
        watchedSeconds: 10,
        endedAt: Date.now() - 11 * 60 * 1000,
      },
    });
    const { recordVideo, background } = await loadTabWithBackground(storage, {
      tabId: 7,
    });
    // 전체를 읽고 지울 키를 정한 뒤, 지우기 전 다시 읽는 순간을 붙잡는다
    const pruneRecheck = storage.hold("get", hasKeyWithPrefix("tabwatch__"));

    const pruning = background.pruneTabWatches();
    await pruneRecheck.reached;
    await recordVideo("vNew", "새 영상");
    pruneRecheck.release();
    await pruning;

    expect(storage.dump().tabwatch__7).toMatchObject({ videoId: "vNew" });
  });
});

describe("content.js 큐 밖 저장 — 체크포인트 정리와 같은 탭 이어 쓰기가 겹칠 때", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("체크포인트를 지우기로 정한 뒤 새로고침한 탭이 이어 쓰며 새 체크포인트를 남기면, 그 체크포인트는 지워지지 않는다", async () => {
    const storage = createHoldableStorage();
    const browser = createTabBrowser({ storage });
    const page = await browser.openPage({ tabId: 7, videoId: "AAAA" });
    await page.play(20);
    // 새로고침 뒤 이어 쓴다는 표시(출처를 체크포인트로 되돌림)를 붙잡는다
    const resumeMark = storage.hold("set", (obj) =>
      Object.entries(obj).some(
        ([k, v]) =>
          k.startsWith("video__") && v?.watchStatsSource === "checkpoint",
      ),
    );
    const reopened = await page.reload();
    await resumeMark.reached;

    // 정리는 최종값이 있는 기록을 보고 체크포인트를 지우기로 정한다
    const { pruneWatchCheckpoints } = await import("../storage.js");
    // 지우기 전 다시 읽는 순간을 붙잡는다
    const pruneRecheck = storage.hold("get", hasKeyWithPrefix("watchcp__"));
    const pruning = pruneWatchCheckpoints();
    await pruneRecheck.reached;
    resumeMark.release();
    await reopened.play(20);
    pruneRecheck.release();
    await pruning;

    const [record] = browser.recordsOf("AAAA");
    expect(record.watchStatsSource).toBe("checkpoint");
    expect(storage.dump()[`watchcp__${record.eventId}`]).toBeDefined();
  });
});
