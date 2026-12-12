function _lockIcon(size = 12) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" style="flex-shrink:0" xmlns="http://www.w3.org/2000/svg">
    <rect x="5" y="10" width="14" height="10" rx="2.5" fill="currentColor"/>
    <path d="M8 10V7a4 4 0 0 1 8 0v3" stroke="currentColor" stroke-width="2.2" fill="none"/>
  </svg>`;
}

function _chevronIcon(dir, size = 14) {
  const d =
    dir === "left" ? "M14.5 5.5L8 12l6.5 6.5" : "M9.5 5.5L16 12l-6.5 6.5";
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" style="flex-shrink:0" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
    <path d="${d}" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
}

/**
 * 날짜 이동 버튼. 이 앱에서 테두리 있는 버튼은 기간 선택(여러 상태 중 하나 고르기)
 * 뿐이라, 1스텝 이동인 이 버튼은 무테두리 계열로 맞춘다. 평소 투명, 호버 시에만 은은한 배경으로 존재감을 준다.
 * @param {object} opts
 * @param {string} opts.id
 * @param {"left"|"right"} opts.dir
 * @param {boolean} [opts.disabled]
 */
function _dateNavButton({ id, dir, disabled = false }) {
  const color = disabled ? "var(--vl-ink-3)" : "var(--vl-ink-2)";
  const label = dir === "left" ? "이전 날짜" : "다음 날짜";
  return `<button id="${id}" class="vl-date-nav-btn vl-press" aria-label="${label}" ${disabled ? "disabled" : ""}
    style="width:30px;height:30px;border:none;border-radius:50%;color:${color};cursor:${disabled ? "default" : "pointer"};display:grid;place-items:center;opacity:${disabled ? 0.4 : 1}">
    ${_chevronIcon(dir, 15)}
  </button>`;
}

// ── Onboarding ────────────────────────────────────────────────────────────────

function screenOnboarding() {
  return `<div style="padding:34px 22px 26px;display:flex;flex-direction:column;min-height:100%;box-sizing:border-box">
    <div style="display:flex;flex-direction:column;align-items:center;text-align:center;margin-top:18px">
      ${markSVG({ size: 64, accent: "var(--vl-accent)" })}
      <div style="margin-top:18px;font-size:var(--vl-fs-7);font-weight:800;letter-spacing:-0.03em;color:var(--vl-ink)">
        View<span style="color:var(--vl-accent)">Lens</span>
      </div>
      <p style="margin:10px 0 0;font-size:var(--vl-fs-3);line-height:1.6;color:var(--vl-ink-2);text-wrap:pretty;word-break:keep-all">
        추천 알고리즘을 넘어 당신의 시청 습관을 돌아봅니다.<br />연구자에게 받은 참여 코드를 입력하여 시작해 주세요.
      </p>
    </div>

    <div style="margin-top:40px">
      <label style="font-size:var(--vl-fs-3); font-weight:600;letter-spacing:0.12em;text-transform:uppercase;color:var(--vl-ink-3)">참여 코드</label>
      <input id="vl-onboard-input" value="" placeholder="연구자에게 받은 참여 코드" spellcheck="false" autocomplete="off"
        style="display:block;margin-top:9px;width:100%;box-sizing:border-box;padding:13px 15px;
          border:none;border-radius:13px;background:var(--vl-card-2);box-shadow:var(--vl-shadow-inset);
          color:var(--vl-ink);outline:none;
          font-size:var(--vl-fs-3); letter-spacing:0.1em;text-transform:uppercase"/>
      <p id="vl-onboard-err" style="display:none;margin:9px 2px 0;font-size:var(--vl-fs-3);color:var(--vl-warn);line-height:1.5"></p>
      <button id="vl-onboard-btn" class="vl-press"
        style="margin-top:14px;width:100%;padding:13px;border:none;border-radius:13px;
          background:var(--vl-accent);color:var(--vl-on-accent);font-size:var(--vl-fs-4);
          font-weight:700;cursor:pointer;font-family:inherit">시작하기</button>
    </div>

    <div style="margin-top:auto;padding-top:22px">
      <div style="display:flex;align-items:flex-start;gap:9px;padding:12px 13px;background:var(--vl-card-2);border-radius:12px;box-shadow:var(--vl-shadow-card)">
        <div style="width:25px;height:25px;border-radius:7px;background:var(--vl-accent-soft);color:var(--vl-accent);display:grid;place-items:center;flex-shrink:0;margin-top:1px">
          ${_lockIcon(15)}
        </div>
        <p style="margin:0;font-size:var(--vl-fs-2);line-height:1.55;color:var(--vl-ink-2);text-wrap:pretty">
          시청 기록은 가명으로 처리되어 저장됩니다. 누가 어떤 영상을 봤는지는 참여 코드 없이는 특정되지 않으며, 수집된 데이터는 오직 연구 목적으로만 사용됩니다.
        </p>
      </div>
    </div>
  </div>`;
}

// 참여 코드 파싱 → { group, code } 또는 null(형식 오류)
// 형식만 검사한다. 집단은 서버 발급 명단이 정한다(IRB: 코드만으로 집단을 알 수 없어야 함)
// TEST-EXP/TEST-CON만 코드 자체가 그룹이다.
function parseParticipantCode(raw) {
  const code = (raw || "").trim().toUpperCase();
  if (code === "TEST-EXP" || code === "TEST-CON") return { group: code, code };
  return /^[A-Z]{2,3}-[A-Z2-9]{4}$/.test(code) ? { group: null, code } : null;
}

function bindOnboarding(root, onSubmit) {
  const input = root.querySelector("#vl-onboard-input");
  const errEl = root.querySelector("#vl-onboard-err");
  const btn = root.querySelector("#vl-onboard-btn");

  const btnLabel = btn.textContent;

  async function submit() {
    // Enter는 꺼진 버튼과 달리 확인 중이거나 확인 창이 떠 있어도 들어오므로 여기서 거른다
    if (btn.disabled || root.querySelector("#vl-recover-modal")) return;
    const raw = input.value.trim();
    if (!raw) {
      showErr("코드를 입력해 주세요.");
      return;
    }
    const parsed = parseParticipantCode(raw);
    if (!parsed) {
      showErr("유효하지 않은 코드예요. 연구자에게 받은 코드를 확인해 주세요.");
      return;
    }

    // 서버 발급 명단 검증 — 집단을 서버가 정하므로 확인 못 하면 진행하지 않는다
    btn.disabled = true;
    btn.textContent = "확인 중…";
    const check = window.validateParticipantCode
      ? await window.validateParticipantCode(parsed.code)
      : { ok: false, reason: "unavailable" };
    btn.disabled = false;
    btn.textContent = btnLabel;

    const group = check.ok ? check.group || parsed.group : null;
    if (!check.ok && check.reason !== "unavailable") {
      showErr("발급되지 않은 코드예요. 연구자에게 받은 코드를 확인해 주세요.");
      return;
    }
    if (!group) {
      showErr(
        "지금은 코드를 확인할 수 없어요. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.",
      );
      return;
    }

    // 이 참여코드로 이미 등록된 이력이 있으면(TEST 코드는 서버가 항상 false를
    // 반환) 바로 신규 등록하지 않고 재설치 복구 여부를 먼저 확인한다.
    if (check.previouslyRegistered) {
      showRecoverConfirm(group, parsed.code);
      return;
    }
    onSubmit({ group, code: parsed.code });
  }

  // "이전에 설치한 적이 있는 [코드]님이 맞습니까?" 확인 모달 — "예"면 서버에서 기존
  // anonymousId/installDate를 복구해 그대로 쓴다. 이미 등록된 코드로 새로 등록하면 기기마다
  // 일정·리뷰가 갈라지므로, "아니오"는 안내 뒤 코드 입력으로 돌려보내고 복구 실패는 다시 누르게 한다.
  function showRecoverConfirm(group, code) {
    root.insertAdjacentHTML("beforeend", screenRecoverConfirmModal(code));
    const modal = root.querySelector("#vl-recover-modal");
    const yesBtn = modal.querySelector("#vl-recover-yes");
    const noBtn = modal.querySelector("#vl-recover-no");
    const yesLabel = yesBtn.textContent;
    const setShown = (selector, shown) => {
      modal.querySelector(selector).style.display = shown ? "" : "none";
    };

    noBtn.addEventListener("click", () => {
      setShown("#vl-recover-ask", false);
      setShown("#vl-recover-guide", true);
    });
    modal
      .querySelector("#vl-recover-back")
      .addEventListener("click", () => modal.remove());

    yesBtn.addEventListener("click", async () => {
      // 기다리는 중에 답을 바꾸면 늦게 온 성공이 그 답을 덮으므로 "아니오"도 막는다
      yesBtn.disabled = true;
      noBtn.disabled = true;
      yesBtn.textContent = "확인하는 중…";
      setShown("#vl-recover-err", false);
      const recovered = window.recoverParticipant
        ? await window.recoverParticipant(code)
        : null;
      if (!recovered) {
        yesBtn.disabled = false;
        noBtn.disabled = false;
        yesBtn.textContent = yesLabel;
        setShown("#vl-recover-err", true);
        return;
      }
      modal.remove();
      onSubmit({ group: recovered.group_code || group, code, recovered });
    });
  }

  function showErr(msg) {
    errEl.textContent = msg;
    errEl.style.display = "block";
    input.style.boxShadow =
      "var(--vl-shadow-inset), 0 0 0 1.5px var(--vl-warn)";
  }
  input.addEventListener("input", () => {
    errEl.style.display = "none";
    input.style.boxShadow = "var(--vl-shadow-inset)";
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
  btn.addEventListener("click", submit);
}

// ── Today ─────────────────────────────────────────────────────────────────────

// 실제 LLM 리뷰인지(플레이스홀더·빈 값 제외) — feedbackViewed 판정용.
// popup·Studio 양쪽에서 쓰이므로(Studio는 viewlens-popup.js를 로드하지 않음) 여기 둔다.
const POPUP_PLACEHOLDER_REVIEWS = new Set([
  "시청 패턴을 분석하고 있어요. 잠시 후 시청 분석이 업데이트돼요.",
]);
function isRealReview(text) {
  return (
    typeof text === "string" &&
    text.trim() !== "" &&
    !POPUP_PLACEHOLDER_REVIEWS.has(text.trim())
  );
}

// 세션은 마지막 시청 10분 뒤 닫힌다. 재생 중인 탭은 10초마다 마지막 시청 시각을 갱신해, 30초 넘게 갱신이 없으면 멈춘 것으로 본다
const COLLECTING_TIMEOUT_MS = 10 * 60 * 1000;
const COLLECTING_WATCHING_MS = 30 * 1000;

function _isWatching(lastWatchedAt, nowMs) {
  return nowMs - Date.parse(lastWatchedAt) < COLLECTING_WATCHING_MS;
}

/**
 * 수집 중 표시의 굵은 줄. 시청 중이면 영상 수, 멈춘 뒤에는 시청 종료다.
 * @param {number} count - 진행 중인 세션의 영상 수
 * @param {string|null|undefined} lastWatchedAt
 * @param {number} [nowMs]
 * @returns {string}
 */
function collectingTitle(count, lastWatchedAt, nowMs = Date.now()) {
  if (lastWatchedAt && !_isWatching(lastWatchedAt, nowMs)) {
    return "시청 종료 감지";
  }
  return count > 0 ? `영상 ${count}개 수집 중` : "분석 중...";
}

/**
 * 수집 중 표시의 아래 줄. 시청 중이면 안내, 멈춘 뒤에는 피드백까지 남은 시간이고, 10분이 지나면 빈 문자열이다.
 * @param {string|null|undefined} lastWatchedAt
 * @param {number} [nowMs]
 * @returns {string}
 */
function collectingDetail(lastWatchedAt, nowMs = Date.now()) {
  if (!lastWatchedAt) return "";
  if (_isWatching(lastWatchedAt, nowMs)) {
    return "시청 종료 10분 뒤 피드백이 생성돼요.";
  }
  const remaining = COLLECTING_TIMEOUT_MS - (nowMs - Date.parse(lastWatchedAt));
  if (!(remaining > 0)) return "";
  const mins = Math.floor(remaining / 60000);
  const secs = Math.floor((remaining % 60000) / 1000);
  return `${mins}분 ${String(secs).padStart(2, "0")}초 뒤 피드백이 생성돼요.`;
}

function _collectingBanner(count) {
  if (!count) return "";
  const timerText = VL.today?.collectingTimer || "";
  return `<div id="vl-collecting-banner" style="display:flex;align-items:center;gap:9px;padding:10px 16px;background:var(--vl-accent-soft);border-bottom:1px solid var(--vl-line)">
    <span style="width:7px;height:7px;border-radius:50%;background:var(--vl-accent);flex-shrink:0;animation:vlBlink 1.6s ease-in-out infinite"></span>
    <div style="flex:1;min-width:0">
      <div id="vl-collecting-count" style="font-size:var(--vl-fs-3);font-weight:600;color:var(--vl-accent)">${collectingTitle(count, VL._lastWatchedAt)}</div>
      <div id="vl-collecting-timer" style="font-size:var(--vl-fs-2);color:var(--vl-accent);opacity:0.75;margin-top:1px;word-break:keep-all">${timerText}</div>
    </div>
  </div>`;
}

// status: 그 날 서버 집계의 불러오기 상태(_dayViewForDate). 지난 날짜는 집계를 받기 전·받지 못했을 때
// 기록이 없다고 단정하지 않는다. 오늘은 기기 기록으로 판단해 그대로 둔다
// isLatest: 다음 날짜로 갈 수 없는 날(오늘, 수집이 멈췄으면 참여 마지막 날)
function screenTodayEmpty(
  dateLabel,
  collectingCount,
  isToday = true,
  status = "ok",
  isLatest = isToday,
) {
  const pastStatusText = isToday ? null : _summaryStatusText(status);
  return `<div style="display:flex;flex-direction:column;min-height:100%">
    ${_collectingBanner(collectingCount)}
    <div style="display:flex;align-items:center;justify-content:space-between;padding:12px 16px 0">
      ${_dateNavButton({ id: "vl-date-prev", dir: "left" })}
      <div style="font-size:var(--vl-fs-3);font-weight:700;color:var(--vl-ink-2)">${isToday ? "오늘" : dateLabel}</div>
      ${_dateNavButton({ id: "vl-date-next", dir: "right", disabled: isLatest })}
    </div>
    <div style="flex:1;padding:24px 24px 40px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:22px">
      <div style="position:relative;width:80px;height:80px">
        <span style="position:absolute;inset:0;border-radius:50%;background:var(--vl-accent-soft);animation:vlPulse 2.4s ease-out infinite"></span>
        <span style="position:absolute;inset:0;border-radius:50%;border:2px solid var(--vl-accent);opacity:0.4;animation:vlPulse 2.4s ease-out infinite 0.6s"></span>
        <span style="position:absolute;inset:0;display:grid;place-items:center">
          ${markSVG({ size: 36, filled: false, accent: "var(--vl-accent)", animated: true })}
        </span>
      </div>
      <div>
        <div style="font-size:var(--vl-fs-5);font-weight:800;color:var(--vl-ink);letter-spacing:-0.02em;text-wrap:pretty;word-break:keep-all">${pastStatusText ?? (isToday ? "아직 오늘 시청 기록이 없어요" : "이 날은 유효한 시청 기록이 없어요")}</div>
        ${
          isToday
            ? `<p style="margin:8px 0 0;font-size:var(--vl-fs-3);line-height:1.6;color:var(--vl-ink-2);text-wrap:pretty;max-width:240px">
          유튜브를 시청하면 자동으로 수집이 시작돼요.<br>시청 종료 10분 후 분석 결과가 나타나요.
        </p>`
            : ""
        }
      </div>
      ${isToday ? `<div style="font-size:var(--vl-fs-2);color:var(--vl-ink-3)">${dateLabel}</div>` : ""}
    </div>
  </div>`;
}

const SHORT_WATCH_TIP =
  "30초 이상 보거나 영상 길이의 4분의 1 이상 본 영상만 셌어요. 그보다 짧게 본 영상은 잘못 눌렀거나 바로 넘긴 영상으로 판단하고 시청 기록이 확인되면 빼요.";
const UNCATEGORIZED_TIP =
  "유튜브에서 카테고리 정보를 가져오지 못한 영상이에요. 정보를 다시 가져오면 그래프에 들어가요.";

// 키보드(Tab)로도 가서 툴팁을 띄우고, 스크린 리더는 "i" 대신 안내 문구를 읽는다
function _infoTip(tip) {
  return `<span class="vl-tip vl-tip-up vl-tip-line" tabindex="0" role="img" aria-label="${vlEscapeHtml(tip)}" data-tip="${vlEscapeHtml(tip)}" style="display:inline-flex;width:12px;height:12px;border-radius:50%;border:1px solid var(--vl-ink-3);align-items:center;justify-content:center;font-size:8px;font-weight:700;line-height:1;color:var(--vl-ink-3);cursor:default;flex-shrink:0">i</span>`;
}

function _footNote(text, tip) {
  return `<div style="position:relative;display:flex;align-items:center;gap:4px;margin-top:8px;font-size:var(--vl-fs-2);color:var(--vl-ink-3)">${vlEscapeHtml(text)}${_infoTip(tip)}</div>`;
}

// 하루·기간 탭 맨 위 제목
// 분야명만 굵게, 조각마다 이스케이프
// aside는 큰 제목 줄 오른쪽에 붙인다(보조 줄은 그 아래 전체 폭). 줄바꿈은 띄어쓰기에서만
function _titleBlock(title, aside = "") {
  if (!title)
    return aside
      ? `<div style="display:flex;justify-content:flex-end">${aside}</div>`
      : "";
  const pieces = (line) =>
    line
      .map((p) =>
        p.strong ? `<b>${vlEscapeHtml(p.text)}</b>` : vlEscapeHtml(p.text),
      )
      .join("");
  const main = `<div style="flex:1;min-width:0;font-size:var(--vl-fs-5);font-weight:500;line-height:1.4;color:var(--vl-ink);text-wrap:pretty;word-break:keep-all">${pieces(title.title)}</div>`;
  return `<div style="display:flex;flex-direction:column;gap:0px">
      ${aside ? `<div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px">${main}${aside}</div>` : main}
      ${title.sub ? `<div style="font-size:var(--vl-fs-3);line-height:1.4;color:var(--vl-ink-2);text-wrap:pretty;word-break:keep-all">${pieces(title.sub)}</div>` : ""}
    </div>`;
}

// 서버 집계를 받는 중·받지 못했을 때의 안내. 받았으면 null
function _summaryStatusText(status) {
  if (status === "failed")
    return "시청 기록을 불러오지 못했어요. 잠시 후 다시 열어 주세요.";
  if (status === "loading") return "시청 기록을 불러오고 있어요.";
  return null;
}

// 오늘 탭 그래프 영역
function _todayChartCard(view, isToday) {
  if (view.timeDist.length === 0) {
    const text =
      _summaryStatusText(view.status) ??
      "카테고리를 확인한 영상이 아직 없어요.";
    return vlCard({
      pad: 16,
      children: `<div style="font-size:var(--vl-fs-3);color:var(--vl-ink-2);text-align:center">${text}</div>`,
    });
  }
  const { time, count } = VL.donutPair(view);
  return vlCard({
    pad: 16,
    children: `
      <div style="font-size:var(--vl-fs-2);font-weight:700;color:var(--vl-ink-2);margin-bottom:10px">${isToday ? "오늘" : "이 날"} 유튜브 시청 카테고리별 비중</div>
      <div style="display:flex;justify-content:space-around;gap:8px">
        ${vlDonut({ data: time, size: 116, label: "시청 시간" })}
        ${vlDonut({ data: count, size: 116, label: "영상 개수" })}
      </div>
      <div style="margin-top:12px">${vlLegend({ items: view.timeDist })}</div>
      ${view.shortCount > 0 ? _footNote(`잠깐 본 영상 ${view.shortCount}개는 세지 않았어요`, SHORT_WATCH_TIP) : ""}
      ${
        view.uncategorizedConfirmedCount > 0
          ? _footNote(
              `카테고리를 확인하지 못한 영상 ${view.uncategorizedConfirmedCount}개는 그래프에서 뺐어요`,
              UNCATEGORIZED_TIP,
            )
          : ""
      }
    `,
  });
}

function screenToday() {
  const d = VL.today;
  const view = d.view || VL.dayView(null);
  const hasRecord = view.confirmedCount + view.unconfirmedCount > 0;
  const isToday = d.dateLabel === koreanDateLabel(new Date());
  // 지난 날에 잠깐 본 영상만 있으면(집계를 받았고 셀 영상·리뷰가 없음) 기록 없는 날과 같은 화면으로 보인다
  const noValidPastDay =
    !isToday &&
    view.status === "ok" &&
    view.confirmedCount === 0 &&
    !isRealReview(d.review);
  if ((d.isEmpty && !hasRecord) || noValidPastDay) {
    return screenTodayEmpty(
      d.dateLabel,
      d.collectingCount,
      isToday,
      view.status,
      d.isLatestDate ?? isToday,
    );
  }

  // 잠금 상태는 VL._todayCumulative에서 읽는다.
  // d(VL.today, sessions 기준)에서 따로 계산하면 세션 종료 시 두 storage 갱신 사이의 간극 동안 블러 없이 새 리뷰가 잠깐 보이는 경합이 생긴다
  const reviewLocked = isToday && !!VL._todayCumulative?.locked;
  const isCollecting = d.collectingCount > 0 || !!d.collectingTimer;
  const collectingRow = isCollecting
    ? `
    <div style="display:flex;align-items:flex-start;gap:6px">
      <span style="width:6px;height:6px;margin-top:4px;border-radius:50%;background:var(--vl-accent);flex-shrink:0;animation:vlBlink 1.6s ease-in-out infinite"></span>
      <div style="display:flex;flex-direction:column;gap:1px;line-height:1.3">
        <span id="vl-collecting-count" style="font-size:var(--vl-fs-2);font-weight:600;color:var(--vl-accent)">${collectingTitle(d.collectingCount, VL._lastWatchedAt)}</span>
        <span id="vl-collecting-timer" style="font-size:var(--vl-fs-2);font-weight:400;color:var(--vl-accent);opacity:0.8;word-break:keep-all">${d.collectingTimer || ""}</span>
      </div>
    </div>`
    : "";
  // 오늘 탭 안에 들어와 있어도 스크롤 안 하면 확인 카드가 안 보이니, 스크롤하지 않아도
  // 보이는 상단 영역에 내려가 보라는 안내를 띄운다(수집 중 표시와 자리를 공유).
  const scrollNudgeRow = reviewLocked
    ? `<div style="display:flex;align-items:center;gap:6px">
      <span style="display:inline-block;font-size:var(--vl-fs-3);line-height:1;color:var(--vl-accent);animation:vlBounceDown 1.2s ease-in-out infinite">↓</span>
      <span style="font-size:var(--vl-fs-2);font-weight:600;color:var(--vl-accent)">아래로 스크롤해서 피드백 확인하세요!</span>
    </div>`
    : "";
  // "영상 N개"는 시청 시간이 확인된 유효 영상(리뷰와 같은 기준), 확인 중인 영상은 따로 센다.
  const countBlock = `<div style="display:flex;flex-direction:column;align-items:flex-end;gap:1px;color:var(--vl-ink-2);font-size:var(--vl-fs-2);font-weight:600;line-height:1.3;white-space:nowrap">
      <span>영상 ${view.confirmedCount}개</span>
      ${isToday && view.unconfirmedCount > 0 ? `<span style="color:var(--vl-ink-3);font-weight:400">시청 시간 확인 중 ${view.unconfirmedCount}개</span>` : ""}
    </div>`;
  // 수집 중·스크롤 안내가 없으면 제목 아래 줄을 두지 않고 영상 수를 제목 오른쪽에 붙인다
  const statusRow = isCollecting ? collectingRow : scrollNudgeRow;

  return `<div style="display:flex;flex-direction:column">
    <div style="padding:12px 16px 22px;display:flex;flex-direction:column;gap:10px">
    <div style="display:flex;align-items:center;justify-content:space-between">
      ${_dateNavButton({ id: "vl-date-prev", dir: "left" })}
      <div style="text-align:center">
        <div style="font-size:var(--vl-fs-3);font-weight:700;color:var(--vl-ink-2)">${isToday ? "오늘" : d.dateLabel}</div>
      </div>
      ${_dateNavButton({ id: "vl-date-next", dir: "right", disabled: d.isLatestDate ?? isToday })}
    </div>
    ${
      statusRow
        ? `${_titleBlock(view.title)}
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px">
      <div>${statusRow}</div>
      ${countBlock}
    </div>`
        : _titleBlock(view.title, countBlock)
    }

    ${_todayChartCard(view, isToday)}

    ${_todayCumulativeCard(isToday, d, reviewLocked)}
  </div>
  </div>`;
}

// "오늘" 하루 전체를 반영하는 누적 리뷰 카드
// 오늘은 서버의 today_reviews 캐시(VL._todayCumulative)를 쓰고, 과거 날짜는
// buildDataForDate가 서버 이력에서 찾은 리뷰(d.review)를 그대로 보여준다.
// 영상 목록은 그날 재생한 영상 전부(진행 중인 세션 포함, VL.playedVideos)라 위 "영상 N개"와 수가 다를 수 있다.
// "10월 15일 수요일" → "10월 15일엔 어떤 영상을 봤을까요?"
function _pastDayReviewTitle(dateLabel) {
  return `${dateLabel.replace(/\s*\S+요일$/, "")}엔 어떤 영상을 봤을까요?`;
}

function _todayCumulativeCard(isToday, d, locked) {
  const videos = d.videos || [];
  if (!isToday) {
    if (!isRealReview(d.review)) return "";
    return vlReview({
      title: _pastDayReviewTitle(d.dateLabel),
      text: d.review,
      topic: d.reviewTopic || "",
      videos,
      videoListLabel: "이 날 재생한 영상",
      locked: false,
      sessionId: d.sessionId ?? null,
      asOf: VL.reviewAsOfLabel(d.reviewGeneratedAt, d.dateKey),
    });
  }

  const cumulative = VL._todayCumulative;
  if (!cumulative?.eligible) return "";

  // 모든 세션이 서버 응답을 받았는데 리뷰가 없다.
  const noReviewText =
    (d.view?.unconfirmedCount ?? 0) > 0
      ? "지금 보고 있는 영상의 시청 시간이 확인되면 리뷰를 만들어요."
      : "잠깐 본 영상만 있어 아직 리뷰를 만들지 않았어요.";
  const text = cumulative.generating
    ? "오늘 하루 전체 시청을 분석하고 있어요. 잠시 후 업데이트돼요."
    : cumulative.noReview
      ? noReviewText
      : cumulative.review || "";
  const showReview = !cumulative.generating && !cumulative.noReview;

  return vlReview({
    title: "오늘은 어떤 영상을 봤을까요?",
    text,
    topic: showReview ? cumulative.reviewTopic || "" : "",
    videos,
    videoListLabel: "오늘 재생한 영상",
    locked: !!locked && showReview,
    sessionId: cumulative.sessionId ?? null,
    asOf: showReview
      ? VL.reviewAsOfLabel(cumulative.generatedAt, d.dateKey)
      : "",
  });
}

// ── Feedback ──────────────────────────────────────────────────────────────────

/** "2026-06-05" → "6/5" */
function _md(date) {
  const [, m, d] = date.split("-").map(Number);
  return `${m}/${d}`;
}

/**
 * 기간 탭 — 서버 집계(구간 값 + 날짜별 값) 기준. 리뷰는 서버가 만든 기간 리뷰(첫 문장이 직전 구간 비교).
 * @param {number} currentWeek - 지금 진행 중인 구간
 * @param {number} selWeek - 선택한 구간
 * @param {{period: object|null, days: Array, today: string, status: string}} periodView - _periodViewFor 결과
 * @param {string|null} [focus] - 공통 범례에서 강조한 분야 key
 */
function screenFeedback(currentWeek, selWeek, periodView, focus = null) {
  const w = VL.weeks[selWeek - 1];
  const { period, days = [], today, status } = periodView || {};

  // 위 탭 바와 같은 언어(테두리 없이 색+밑줄로 선택 상태 표현)로 맞춘다
  const weekBtns = VL.weeks
    .map((wk) => {
      const locked = wk.week > currentWeek;
      const active = wk.week === selWeek && !locked;
      return `<button data-week="${wk.week}" class="vl-press vl-period-btn" ${locked ? "disabled" : ""}
      style="flex:0 1 56px;min-width:0;padding:2px 0 4px;border:none;cursor:${locked ? "default" : "pointer"};
        color:${locked ? "var(--vl-ink-3)" : active ? "var(--vl-accent)" : "var(--vl-ink-2)"};
        font-family:inherit;font-weight:${active ? 800 : 600};font-size:var(--vl-fs-3);opacity:${locked ? 0.55 : 1};
        display:flex;flex-direction:column;align-items:center;gap:3px">
      <span class="vl-period-label" style="display:flex;align-items:center;gap:4px;padding:3px ${locked ? 0 : 6}px;border-radius:8px;white-space:nowrap">
        ${locked ? _lockIcon(10) : ""}${wk.label}
      </span>
      <span ${active ? 'id="vl-period-indicator" ' : ""}style="width:${active ? 16 : 0}px;height:3px;border-radius:999px;background:var(--vl-accent)"></span>
    </button>`;
    })
    .join("");
  const range = period ? `${_md(period.start)} ~ ${_md(period.end)}` : w.range;

  const timeDist = VL.serverDist(period?.timeDistribution);
  const countDist = VL.serverDist(period?.countDistribution);
  const title = VL.titleSentence(timeDist, countDist, period?.chartCount ?? 0);
  const chart = period ? VL.periodLines(period, days, today) : null;

  const emptyText =
    status === "failed"
      ? "시청 기록을 불러오지 못했어요. 잠시 후 다시 열어 주세요."
      : status === "loading"
        ? "시청 기록을 불러오고 있어요."
        : "이 구간에는 그래프에 넣을 시청 기록이 없어요.";
  const uncategorizedConfirmed = Math.max(
    0,
    (period?.confirmedCount ?? 0) - (period?.chartCount ?? 0),
  );

  const chartCards =
    timeDist.length === 0
      ? vlCard({
          pad: 16,
          children: `<div style="font-size:var(--vl-fs-3);color:var(--vl-ink-2);text-align:center">${emptyText}</div>`,
        })
      : `${vlCard({
          pad: 16,
          children: `
        <div style="font-size:var(--vl-fs-2);font-weight:700;color:var(--vl-ink-2);margin-bottom:10px">날마다 유튜브 시청 시간 중 카테고리별 비중</div>
        <!-- 꺾은선 범례(상위 3개 + 그 밖) — 누르면 그 분야 선만 강조 -->
        <div style="margin-bottom:8px">${vlLegend({ items: chart.lines, focus: focus ?? null, id: "vl-period-legend" })}</div>
        ${vlShareLines({ ...chart, focus })}
        ${period.shortCount > 0 ? _footNote(`잠깐 본 영상 ${period.shortCount}개는 세지 않았어요`, SHORT_WATCH_TIP) : ""}
        ${uncategorizedConfirmed > 0 ? _footNote(`카테고리를 확인하지 못한 영상 ${uncategorizedConfirmed}개는 그래프에서 뺐어요`, UNCATEGORIZED_TIP) : ""}
      `,
        })}
      ${(() => {
        const { time, count } = VL.donutPair({
          timeDist,
          countDist,
          chartSeconds: period.chartSeconds ?? 0,
          chartCount: period.chartCount ?? 0,
        });
        return vlCard({
          pad: 16,
          children: `
        <div style="font-size:var(--vl-fs-2);font-weight:700;color:var(--vl-ink-2);margin-bottom:10px">${w.label} 전체 카테고리별 비중</div>
        <div style="display:flex;justify-content:space-around;gap:8px">
          ${vlDonut({ data: time, size: 116, label: "시청 시간" })}
          ${vlDonut({ data: count, size: 116, label: "영상 개수" })}
        </div>
        <div style="margin-top:12px">${vlLegend({ items: timeDist })}</div>`,
        });
      })()}`;

  return `<div style="padding:16px 16px 22px;display:flex;flex-direction:column;gap:10px">
    <!-- 버튼 라벨이 가운데 정렬이라 박스 왼쪽 끝보다 더 오른쪽에서 시작한다(실측
    약 13.6px) — 아래 제목과 맞추려고 줄 전체를 그만큼 왼쪽으로 당긴다. -->
    <!-- 세로 스크롤바가 생겨 폭이 줄어도 탭이 줄어들어 한 줄에 다 보인다 -->
    <div style="display:flex;gap:4px;overflow-x:auto;scrollbar-width:none;padding-bottom:2px;margin-left:-14px" id="vl-week-btns">${weekBtns}</div>

    <!-- 날짜 범위·카테고리 수는 제목 아래 한 줄의 보조 정보로 둔다 -->
    <div style="display:flex;flex-direction:column;gap:10px">
      ${_titleBlock(title)}
      <div style="font-size:var(--vl-fs-2);line-height:1.4;white-space:nowrap">
        <span style="font-weight:600;color:var(--vl-ink-2)">${range}</span>${timeDist.length > 0 ? `<span style="font-weight:400;color:var(--vl-ink-3)"> · 카테고리 ${timeDist.length}개 · 영상 ${period.confirmedCount ?? 0}개</span>` : ""}
      </div>
    </div>

    ${chartCards}

    ${vlReview({
      text: w.review,
      title: "이번 구간, 시청은 어떻게 달라졌나요?",
    })}
  </div>`;
}

// ── Control group home ────────────────────────────────────────────────────────

function screenControlHome(day, stats = {}) {
  const ended = !!stats.collectionEnded;
  const daysLeft = Math.max(0, VL.TOTAL_DAYS - day);
  // 로컬 기록으로 대체된 때도 ⓘ가 사라지지 않게 늘 단다(문구가 "확인되면 빼요"라 어긋나지 않는다)
  const cells = [
    {
      v: `${stats.todayCount ?? VL.con.todayCount}개`,
      l: "오늘 시청한 영상",
      tip: _infoTip(SHORT_WATCH_TIP),
    },
    {
      v: `${stats.totalCount ?? VL.con.totalCount}개`,
      l: "지금까지 시청한 영상",
    },
    { v: `${day}일째`, l: "ViewLens와 함께한 지" },
    // 마지막 날의 "D-0"은 이미 끝난 것으로 읽혀 따로 적는다(끝난 뒤에는 이 칸들이 없다)
    daysLeft === 0
      ? { v: "오늘", l: "참여 기간 마지막 날" }
      : { v: `D-${daysLeft}`, l: "참여 기간 종료까지" },
  ];
  // 라벨 줄이 position:relative여야 ⓘ(vl-tip-line) 툴팁이 이 줄 위로 펼쳐진다(없으면 팝업 밖으로 나감)
  const gridCells = cells
    .map(
      (cell, i) => `
    <div style="padding:16px 18px;border-right:${i % 2 === 0 ? "1px solid var(--vl-line)" : "none"};border-bottom:${i < 2 ? "1px solid var(--vl-line)" : "none"}">
      <div style="font-weight:700;font-size:var(--vl-fs-7);color:var(--vl-ink);letter-spacing:-0.02em;line-height:1">${cell.v}</div>
      <div style="position:relative;display:flex;align-items:center;gap:4px;font-size:var(--vl-fs-2);color:var(--vl-ink-3);margin-top:6px;font-weight:500">${cell.l}${cell.tip ?? ""}</div>
    </div>
  `,
    )
    .join("");

  // 종료 후에는 위에 배너(아래 여백 10px)가 있어, 배너·카드·버튼 사이가 모두 20px이고 좌우가 배너와 맞게 한다
  const pad = ended ? "10px 16px 20px" : "20px 18px 20px";
  return `<div style="padding:${pad};display:flex;flex-direction:column;gap:20px">
    ${vlCard({
      pad: 22,
      style: "text-align:center",
      children: `
      <div style="position:relative;width:76px;height:76px;margin:6px auto 0">
        <span style="position:absolute;inset:0;border-radius:50%;background:var(--vl-accent-soft)"></span>
        <span style="position:absolute;inset:0;border-radius:50%;border:2px solid var(--vl-accent);opacity:0.5;animation:vlPulse 2.4s ease-out infinite"></span>
        <span style="position:absolute;inset:0;display:grid;place-items:center">
          ${markSVG({ size: 36, filled: false, accent: "var(--vl-accent)", animated: true })}
        </span>
      </div>
      <div style="margin-top:16px;font-size:var(--vl-fs-5);font-weight:800;color:var(--vl-ink)">${ended ? "참여해 주셔서 감사해요" : "시청 기록을 수집하고 있어요"}</div>
      <p style="margin:9px auto 0;max-width:280px;font-size:var(--vl-fs-3);line-height:1.6;color:var(--vl-ink-2);text-wrap:pretty;word-break:keep-all">
        ${
          ended
            ? `시청 기록은 연구 목적으로 안전하게 <span style="white-space:nowrap">보관돼요.</span>`
            : `평소처럼 유튜브를 시청해 주세요.<br>시청 기록은 연구 목적으로 안전하게 <span style="white-space:nowrap">수집·보관돼요.</span>`
        }
      </p>
      ${
        // 베이스라인 중인 EXP에게만 보여주는 한 줄과 알림 테스트 버튼 — CON은 종료 후 일괄 제공이라
        // "언제부터 분석을 받는지"라는 개념 자체가 없어 stats.baselineDaysLeft가 null로 온다.
        // 베이스라인이 끝나면 피드백 화면으로 바뀌어 버튼도 함께 사라진다
        stats.baselineDaysLeft != null
          ? `<p style="margin:8px auto 0;max-width:250px;font-size:var(--vl-fs-3);line-height:1.6;color:var(--vl-accent);font-weight:600;text-wrap:pretty">
        ${stats.baselineDaysLeft}일 뒤부터 나만의 시청 분석을 받아볼 수 있어요.
      </p>
      <button id="vl-setup-notification-btn" class="vl-press" style="margin-top:12px;padding:3px 10px;border:none;border-radius:6px;background:var(--vl-card-2);cursor:pointer;font-family:inherit;font-size:var(--vl-fs-2);font-weight:600;color:var(--vl-ink-2);line-height:1.7">알림 테스트</button>
      ${
        stats.setupNotificationMsg
          ? `<p id="vl-setup-notification-msg" role="status" style="margin:6px auto 0;max-width:250px;font-size:var(--vl-fs-2);line-height:1.5;color:var(--vl-ink-3);text-wrap:pretty;word-break:keep-all">${vlEscapeHtml(stats.setupNotificationMsg)}</p>`
          : ""
      }`
          : ""
      }
    `,
    })}

    ${ended ? "" : vlCard({ pad: 0, children: `<div style="display:grid;grid-template-columns:1fr 1fr">${gridCells}</div>` })}

    ${
      // 종료 안내 모달을 이미 본 뒤엔 리뷰 열람 버튼을 주 버튼으로 둔다. 공개(09:00) 전 종료 홈에는 아무것도 두지 않는다
      stats.studyEndCtaReady
        ? `<button id="vl-study-end-cta" class="vl-press" style="display:flex;align-items:center;justify-content:space-between;gap:9px;padding:15px 16px;background:var(--vl-accent);border:none;border-radius:13px;box-shadow:0 1px 3px color-mix(in oklab,var(--vl-accent) 10%,transparent),0 1px 2px rgba(0,0,0,.03);cursor:pointer;font-family:inherit;text-align:left">
        <span style="font-size:var(--vl-fs-3);font-weight:700;color:var(--vl-on-accent)">${VL.studyDurationLabel()}의 시청 리뷰${stats.studyEndCodeVerified ? " 다시 보기" : "가 준비됐어요"}</span>
        <span style="font-size:var(--vl-fs-4);color:var(--vl-on-accent);flex-shrink:0">→</span>
      </button>`
        : ended
          ? ""
          : `<div style="display:flex;align-items:flex-start;gap:9px;padding:13px 14px;background:var(--vl-card);border-radius:13px;box-shadow:var(--vl-shadow-card)">
      <div style="width:25px;height:25px;border-radius:7px;background:var(--vl-accent-soft);color:var(--vl-accent);display:grid;place-items:center;flex-shrink:0;margin-top:1px">
        ${_lockIcon(15)}
      </div>
      <p style="margin:0;font-size:var(--vl-fs-2);line-height:1.55;color:var(--vl-ink-2);text-wrap:pretty">
        참여 기간 중 피드백 제공 시점은 참여자마다 다를 수 있으며, 참여 기간이 끝나면 모든 참여자에게 결과를 공유합니다.
      </p>
    </div>`
    }
  </div>`;
}

// ── Study end code input ───────────────────────────────────────

function screenStudyEndCodeInput() {
  return `<div style="padding:34px 22px 26px;display:flex;flex-direction:column;min-height:100%;box-sizing:border-box">
    <div style="display:flex;flex-direction:column;align-items:center;text-align:center;margin-top:8px">
      ${markSVG({ size: 52, accent: "var(--vl-accent)" })}
      <div style="margin-top:16px;font-size:var(--vl-fs-5);font-weight:800;letter-spacing:-0.02em;color:var(--vl-ink)">시청 기록 리뷰 열람</div>
      <p style="margin:9px 0 0;font-size:var(--vl-fs-3);line-height:1.6;color:var(--vl-ink-2);text-wrap:pretty">설문에서 안내받은 코드를 입력해 주세요.</p>
    </div>

    <div style="margin-top:32px">
      <label style="font-size:var(--vl-fs-3);font-weight:600;letter-spacing:0.12em;text-transform:uppercase;color:var(--vl-ink-3)">코드</label>
      <input id="vl-study-end-code-input" value="" placeholder="설문에서 안내받은 코드" spellcheck="false" autocomplete="off"
        style="display:block;margin-top:9px;width:100%;box-sizing:border-box;padding:13px 15px;
          border:none;border-radius:13px;background:var(--vl-card-2);box-shadow:var(--vl-shadow-inset);
          color:var(--vl-ink);outline:none;
          font-size:var(--vl-fs-3); letter-spacing:0.1em;text-transform:uppercase"/>
      <p id="vl-study-end-code-err" style="display:none;margin:9px 2px 0;font-size:var(--vl-fs-3);color:var(--vl-warn);line-height:1.5"></p>
      <button id="vl-study-end-code-btn" class="vl-press"
        style="margin-top:14px;width:100%;padding:13px;border:none;border-radius:13px;
          background:var(--vl-accent);color:var(--vl-on-accent);font-size:var(--vl-fs-4);
          font-weight:700;cursor:pointer;font-family:inherit">확인</button>
    </div>
  </div>`;
}

// ── Study end notice modal ───────────────────────────────────────

// 종료 안내(그룹 무관) — 리뷰 공개 시각(마지막 날 다음 날 09:00 KST)에 최초 1회만 노출된다.
function screenStudyEndNoticeModal() {
  return vlConfirmModal({
    icon: markSVG({ size: 34, filled: false, accent: "var(--vl-accent)" }),
    title: "참여 기간이 끝났어요",
    // 문장마다 줄을 바꿔 읽기 쉽게 한다
    message:
      "그동안 연구에 참여해 주셔서 감사해요.<br>곧 연구자가 설문 링크를 보내 드릴 예정이에요.<br>설문 응답을 완료해 주시면 지급 기준에 따라 보상을 받으실 수 있어요.",
    confirmLabel: "확인",
    confirmId: "vl-study-end-notice-confirm",
  });
}

// ── Participation ended notice ────────────────────────────────────────────────

// 수집이 멈춘 참여자에게 "참여 기간 종료" 배지 툴팁으로 보이는 다음 단계 안내. 집단별 문구를 여기 한 곳에서 정한다
function participationEndedNotice({
  isControl = false,
  codeVerified = false,
} = {}) {
  return !isControl
    ? "참여해 주셔서 감사해요.\n연구자가 보내 드릴 설문 안내를 기다려 주세요."
    : codeVerified
      ? "리뷰를 다 보셨다면 2차 설문으로 돌아가 이어서 응답해 주세요."
      : "1차 설문을 마치면 받는 코드로 참여 기간의 시청 리뷰를 볼 수 있어요.";
}

// ── Recover confirm modal ─────────────────────────────────

// 온보딩 중 재설치 확인 모달 — 참여코드가 이미 등록된 이력이 있을 때만 노출된다
// (노출 여부는 bindOnboarding의 previouslyRegistered 분기가 판정). code는 사용자 입력을
// 그대로 화면에 표시하므로 vlEscapeHtml로 이스케이프한다.
// 질문(vl-recover-ask)과 "아니오" 뒤 안내(vl-recover-guide)를 함께 두고 표시만 바꾼다.
function screenRecoverConfirmModal(code) {
  return `<div id="vl-recover-modal" style="position:absolute;inset:0;z-index:20;display:flex;align-items:center;justify-content:center;padding:24px;background:color-mix(in oklab,var(--vl-ink) 45%,transparent)">
    <div style="width:100%;background:var(--vl-card);border-radius:18px;padding:26px 22px 22px;box-shadow:0 24px 60px -12px rgba(0,0,0,.4);text-align:center">
      <div id="vl-recover-ask">
        <div style="width:52px;height:52px;margin:0 auto;border-radius:50%;background:var(--vl-accent-soft);display:grid;place-items:center">
          ${markSVG({ size: 26, filled: false, accent: "var(--vl-accent)" })}
        </div>
        <div style="margin-top:16px;font-size:var(--vl-fs-5);font-weight:800;color:var(--vl-ink);letter-spacing:-0.02em">이전에 설치한 적이 있는<br/>${vlEscapeHtml(code)}님이 맞습니까?</div>
        <p style="margin:9px 0 0;font-size:var(--vl-fs-3);line-height:1.6;color:var(--vl-ink-2);text-wrap:pretty">
          맞다면 이전 기록을 그대로 이어서 확인할 수 있어요.
        </p>
        <p id="vl-recover-err" style="display:none;margin:12px 0 0;font-size:var(--vl-fs-3);line-height:1.5;color:var(--vl-warn);text-wrap:pretty">
          이전 기록을 불러오지 못했어요. 인터넷 연결을 확인하고 잠시 뒤 다시 눌러 주세요. 계속되면 연구자에게 문의해 주세요.
        </p>
        <div style="margin-top:20px;display:flex;flex-direction:column;gap:8px">
          <button id="vl-recover-yes" class="vl-press" style="padding:13px;border:none;border-radius:13px;background:var(--vl-accent);color:var(--vl-on-accent);font-size:var(--vl-fs-4);font-weight:700;cursor:pointer;font-family:inherit">예, 맞아요</button>
          <button id="vl-recover-no" class="vl-press" style="padding:12px;border:none;border-radius:13px;background:transparent;color:var(--vl-ink-3);font-size:var(--vl-fs-3);font-weight:600;cursor:pointer;font-family:inherit">아니오, 처음이에요</button>
        </div>
      </div>
      <div id="vl-recover-guide" style="display:none">
        <div style="font-size:var(--vl-fs-5);font-weight:800;color:var(--vl-ink);letter-spacing:-0.02em">이미 등록된 코드예요</div>
        <p style="margin:9px 0 0;font-size:var(--vl-fs-3);line-height:1.6;color:var(--vl-ink-2);text-wrap:pretty">
          다른 PC에 설치했거나 다시 설치하는 경우라면 '예, 맞아요'를 눌러 주세요. 코드를 잘못 입력했다면 다시 입력해 주시고, 처음 설치하는데 이 화면이 보인다면 연구자에게 문의해 주세요.
        </p>
        <div style="margin-top:20px;display:flex;flex-direction:column">
          <button id="vl-recover-back" class="vl-press" style="padding:13px;border:none;border-radius:13px;background:var(--vl-accent);color:var(--vl-on-accent);font-size:var(--vl-fs-4);font-weight:700;cursor:pointer;font-family:inherit">돌아가기</button>
        </div>
      </div>
    </div>
  </div>`;
}

// popup·Studio 양쪽에서 쓰는 헬퍼라 이 파일에는 호출부가 없을 수 있다(no-unused-vars 방지).
window.isRealReview = isRealReview;
window.collectingTitle = collectingTitle;
window.collectingDetail = collectingDetail;
window.screenOnboarding = screenOnboarding;
window.bindOnboarding = bindOnboarding;
window.screenToday = screenToday;
window.screenFeedback = screenFeedback;
window.screenControlHome = screenControlHome;
window.screenStudyEndCodeInput = screenStudyEndCodeInput;
window.screenStudyEndNoticeModal = screenStudyEndNoticeModal;
window.participationEndedNotice = participationEndedNotice;
window.screenRecoverConfirmModal = screenRecoverConfirmModal;
window.parseParticipantCode = parseParticipantCode;
