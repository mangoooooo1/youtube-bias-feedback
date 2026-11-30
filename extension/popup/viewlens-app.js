/**
 * 선택한 날짜의 서버 집계 화면 값(VL.dayView)과 불러오기 상태.
 * status: loading(아직 없음) / failed(저장본도 없이 실패) / ok(저장본이든 새 값이든 보여 줄 값이 있음)
 */
function _dayViewForDate(dateKey) {
  const summary = VL._viewingSummary?.data;
  const view = VL.dayView(summary?.days.find((day) => day.date === dateKey));
  view.status = summary
    ? "ok"
    : VL._viewingSummaryStatus === "failed"
      ? "failed"
      : "loading";
  return view;
}

/**
 * 선택한 구간의 서버 집계(구간 값 + 날짜별 값)와 불러오기 상태. 상태 기준은 _dayViewForDate와 같다.
 */
function _periodViewFor(periodIndex) {
  const summary = VL._viewingSummary?.data;
  return {
    period: summary?.periods.find((p) => p.periodIndex === periodIndex) ?? null,
    days: summary?.days ?? [],
    today: dateStr(new Date()),
    status: summary
      ? "ok"
      : VL._viewingSummaryStatus === "failed"
        ? "failed"
        : "loading",
  };
}

function _collectingTimerText() {
  const lastWatchedAt = VL._lastWatchedAt;
  if (!lastWatchedAt) return "";
  const TIMEOUT_MS = 10 * 60 * 1000;
  const elapsed = Date.now() - new Date(lastWatchedAt).getTime();
  const remaining = Math.max(0, TIMEOUT_MS - elapsed);
  if (remaining <= 0) return "";
  const mins = Math.floor(remaining / 60000);
  const secs = Math.floor((remaining % 60000) / 1000);
  return `피드백까지 ${mins}분 ${String(secs).padStart(2, "0")}초`;
}

// 홈 숫자용 서버 날짜별 유효 영상 수(자격이 없는 참여자만 받음). 실험군 화면과 같은 기준이다.
// 오늘 받은 값만 쓴다(지난날 저장본엔 오늘 칸이 없다). 받기에 실패했거나 없으면 null — 로컬 기록으로 센다
function _serverDayCounts() {
  const summary = VL._viewingSummary;
  const counts = summary?.data?.dayCounts;
  if (!counts || VL._viewingSummaryStatus === "failed") return null;
  if (!summary.fetchedAt) return null;
  return dateStr(new Date(summary.fetchedAt)) === dateStr(new Date())
    ? counts
    : null;
}

// 대조군 홈 — 총 누적 시청 영상 수. 서버 값이 없으면 로컬 세션 기준(진행 중 세션 포함).
function _controlTotalCount() {
  const counts = _serverDayCounts();
  if (counts) return counts.reduce((sum, c) => sum + c.validCount, 0);
  const sessions = VL._allSessions || [];
  const ended = sessions.reduce(
    (sum, s) => sum + (s.videoCount ?? s.videos?.length ?? 0),
    0,
  );
  return ended + (VL.today?.collectingCount ?? 0);
}

// 대조군 홈 — 오늘 시청한 영상 수. 서버 값이 없으면 로컬 기록(끝난 세션 + 진행 중 세션)으로 센다.
// 서버 오늘 집계처럼 영상을 본 시각(KST)으로 센다. 자정을 걸친 세션은 오늘 본 영상만 센다.
function _controlTodayCount() {
  const todayStr = dateStr(new Date());
  const counts = _serverDayCounts();
  if (counts) return counts.find((c) => c.date === todayStr)?.validCount ?? 0;
  const sessions = VL._allSessions || [];
  // 영상 기록이 없는 세션은 세션 날짜로 videoCount를 더한다
  const withoutVideos = sessions.reduce(
    (sum, s) =>
      sum +
      (!s.videos?.length && sessionDateStr(s) === todayStr
        ? (s.videoCount ?? 0)
        : 0),
    0,
  );
  return (
    VL.playedVideos(sessions, VL._liveVideos, todayStr).length + withoutVideos
  );
}

// 설치일(KST)을 1일째로 세는 일차. installDate가 없으면 목업 day로 폴백.
function _elapsedDay(fallback) {
  if (!VL._installDate) return fallback;
  const t = new Date(VL._installDate).getTime();
  if (!Number.isFinite(t)) return fallback; // 손상된 installDate → NaN 방지
  return Math.max(1, ViewLensStudy.dayOfStudy(VL._installDate));
}

// Studio 전용 — "설치 N일째"를 오늘 기준 installDate로 역산한다(_elapsedDay의 역함수).
// 이렇게 만든 installDate를 mount/update에 넘기면 _isFeedbackActive의 베이스라인 게이트가
// Studio에서 고른 타임라인 시점을 실제 사용자처럼 그대로 반영한다.
function _installDateForDay(day) {
  return new Date(Date.now() - (day - 1) * 86400000).toISOString();
}

// Studio 전용 시점 — 연구 종료 다음 날 리뷰 공개(09:00 KST) 뒤. VL.TIMELINE은 실제 팝업도 쓰므로 따로 둔다
const STUDIO_REVIEW_RELEASED_KEY = "review_released";

// 시점에 맞는 설치일. 리뷰 공개 시점은 9시간을 더 빼서 접속 시각과 관계없이 공개 뒤가 되게 한다
function _studioInstallDate(timelineKey) {
  if (timelineKey === STUDIO_REVIEW_RELEASED_KEY) {
    return new Date(
      Date.now() - VL.TOTAL_DAYS * 86400000 - 9 * 3600000,
    ).toISOString();
  }
  const tl = VL.TIMELINE[timelineKey] || VL.TIMELINE.w1_mid;
  return _installDateForDay(tl.day);
}

// 수집이 멈췄는지(마지막 날 다음 날 00:00 KST부터) — 수집 관련 표시를 거두고 종료 안내 배너를 띄우는 기준
function _isCollectionEnded(installDate) {
  // 시작 전(not_started)은 끝난 것이 아니다. 코드 입력 직후 첫 화면은 설치일을 아직 모른다
  const state = ViewLensStudy.getParticipationState(installDate);
  return state === "grace" || state === "ended";
}

// 하루 탭에서 갈 수 있는 마지막 날짜. 수집이 멈췄으면 참여 마지막 날, 아니면 오늘
function _latestViewableDate(installDate) {
  return _isCollectionEnded(installDate)
    ? localDateFromDateStr(dayFromInstall(installDate, VL.TOTAL_DAYS - 1))
    : new Date();
}

function _isStudyEndTimeReached(installDate) {
  return ViewLensStudy.isReviewReleased(installDate);
}

// VL.GROUPS에 없는 집단 값일 때 쓰는 설정. 피드백 탭도, 대조군 종료 흐름도 열리지 않는다
const UNKNOWN_GROUP = Object.freeze({ code: "", feedback: false });

// 대조군 종료 후 리뷰 열람 게이트
function _isStudyEndReviewReady(groupCfg, installDate) {
  return VL.isConGroup(groupCfg.code) && _isStudyEndTimeReached(installDate);
}

// 대조군 종료 후 리뷰·코드 입력 화면에서 종료 배너 자리(탭 위)에 두는 뒤로가기 행.
// 탭이 있으면 탭 바와 한 덩어리로 보이게 같은 배경을 쓴다
function _studyEndBackRow(withTabs) {
  const style = withTabs
    ? "padding:6px 16px 0;background:var(--vl-card)"
    : "padding:10px 16px 6px";
  return `<div style="${style}">
    <button id="vl-study-end-back" class="vl-press" style="display:flex;align-items:center;gap:5px;padding:5px 2px;border:none;background:transparent;cursor:pointer;font-family:inherit;font-size:var(--vl-fs-3);font-weight:700;color:var(--vl-ink-2)">‹ 홈으로</button>
  </div>`;
}

function _popupHeader(
  groupCfg,
  day,
  { participantCode, collectionEnded, endedNotice } = {},
) {
  const isTest = groupCfg.code.startsWith("TEST");
  const statusLabel = collectionEnded ? "참여 기간 종료" : "참여 중";
  const dayText = collectionEnded
    ? `${day}일 참여 완료`
    : `설치 ${day}일째 · 종료 D-${Math.max(0, VL.TOTAL_DAYS - day)}`;
  // 수집이 멈추면 배지 앞에 깜빡이는 점을 달고, 올리거나 포커스하면 다음 단계 안내를 띄운다
  const endedDot = endedNotice
    ? `<span style="width:6px;height:6px;border-radius:50%;background:var(--vl-accent);flex-shrink:0;animation:vlBlink 1.6s ease-in-out infinite"></span>`
    : "";
  const badgeHTML = isTest
    ? vlBadge({ text: `${endedDot}연구자 모드`, tone: "accent", size: "sm" })
    : vlBadge({
        text: `${endedDot}${
          participantCode
            ? `${statusLabel} · ${vlEscapeHtml(participantCode)}`
            : statusLabel
        }`,
        tone: "neutral",
        size: "sm",
      });
  const badge = endedNotice
    ? `<span id="vl-participation-ended-banner" class="vl-tip vl-tip-right vl-tip-keep" tabindex="0" role="note" aria-label="${vlEscapeHtml(endedNotice.replace(/\n/g, " "))}" data-tip="${vlEscapeHtml(endedNotice)}" style="display:inline-flex;cursor:help;outline-offset:2px;border-radius:999px">${badgeHTML}</span>`
    : badgeHTML;
  const rightArea = isTest
    ? `<div style="display:flex;align-items:center;gap:7px">
        <button id="vl-researcher-reset" class="vl-press" style="padding:3px 8px;border:none;border-radius:6px;background:var(--vl-card-2);cursor:pointer;font-family:inherit;font-size:var(--vl-fs-2);font-weight:600;color:var(--vl-ink-2);line-height:1.7;white-space:nowrap">↩ 온보딩</button>
        ${badge}
      </div>`
    : badge;
  return `<div style="padding:13px 16px;border-bottom:1px solid var(--vl-line);display:flex;align-items:center;justify-content:space-between;background:var(--vl-card);position:sticky;top:0;z-index:10">
    <div style="display:flex;align-items:center;gap:9px">
      ${markSVG({ size: 26, accent: "var(--vl-accent)" })}
      <div style="display:flex;flex-direction:column;line-height:1.1">
        <span style="font-size:var(--vl-fs-4);font-weight:800;letter-spacing:-0.02em;color:var(--vl-ink)">View<span style="color:var(--vl-accent)">Lens</span></span>
        <span style="font-size:var(--vl-fs-2);color:var(--vl-ink-3);margin-top:2px">${dayText}</span>
      </div>
    </div>
    ${rightArea}
  </div>`;
}

/**
 * 상단 탭 바(하루/기간별)를 그린다. 밑줄은 버튼이 각자 켜고 끄지 않고 공유 인디케이터
 * 하나(#vl-tab-indicator)가 움직이며, 실제 슬라이딩 애니메이션은 _switchTab에서 처리한다.
 * @param {string} activeTab - 현재 활성 탭 id
 * @param {boolean} [needsConfirmNudge] - true면 "오늘" 탭에 미확인 피드백 점을 표시
 */
function _tabs(activeTab, needsConfirmNudge = false) {
  const list = [
    { id: "today", label: "하루 돌아보기" },
    {
      id: "feedback",
      label:
        VL.DAYS_PER_PERIOD === 1
          ? "일별 돌아보기"
          : VL.DAYS_PER_PERIOD === 7
            ? "주차별 돌아보기"
            : "기간별 돌아보기",
    },
  ];
  const activeIndex = Math.max(
    0,
    list.findIndex((t) => t.id === activeTab),
  );
  // 트랙(#vl-tab-indicator 감싸는 div)은 버튼과 같은 좌우 16px 안쪽 영역에 맞춰야
  // 하므로 부모 padding(16px)만큼 인셋한다. 너비/이동 거리도 버튼 사이 4px gap을
  // 포함해 계산해야 트랙이 버튼 폭보다 넓어지거나 위치가 밀리지 않는다.
  const TAB_GAP = 4;
  const totalGapPx = (list.length - 1) * TAB_GAP;
  const indicatorWidth = `calc((100% - ${totalGapPx}px) / ${list.length})`;
  const indicatorTranslate = `calc(${activeIndex} * 100% + ${activeIndex * TAB_GAP}px)`;
  return `<div style="position:relative;display:flex;gap:${TAB_GAP}px;padding:10px 16px 0;background:var(--vl-card)">
    ${list
      .map((t) => {
        const on = t.id === activeTab;
        const nudge =
          t.id === "today" && !on && needsConfirmNudge
            ? `<span style="display:inline-block;width:6px;height:6px;margin-left:5px;border-radius:50%;background:var(--vl-accent);vertical-align:middle;animation:vlBlink 1.4s ease-in-out infinite"></span>`
            : "";
        return `<button data-tab="${t.id}" class="vl-press" style="flex:1;padding:9px 6px 11px;border:none;border-bottom:2px solid transparent;background:transparent;cursor:pointer;font-family:inherit;font-size:var(--vl-fs-3);font-weight:700;color:${on ? "var(--vl-accent)" : "var(--vl-ink-3)"};transition:color .15s,transform .1s ease,filter .15s ease">${t.label}${nudge}</button>`;
      })
      .join("")}
    <div style="position:absolute;left:16px;right:16px;bottom:0;height:2px;pointer-events:none">
      <div id="vl-tab-indicator" style="width:${indicatorWidth};height:100%;background:var(--vl-accent);border-radius:2px;transform:translateX(${indicatorTranslate})"></div>
    </div>
  </div>`;
}

// ── ViewLensPopup class ───────────────────────────────────────────────────────

class ViewLensPopup {
  /**
   * @param {HTMLElement} container - The popup root element
   */
  constructor(container) {
    this.container = container;
    this._tab = "today";
    // 버튼으로 고르기 전엔 비워 두고 현재 구간을 쓴다
    this._selWeek = null;
    // 기간 탭 공통 범례에서 강조한 분야(다시 누르면 해제)
    this._periodFocus = null;
    this._selectedDate = new Date();
    // 대조군 종료 후 리뷰 화면 보기 상태
    this._studyEndReviewOpen = false;
    // 알림 테스트 버튼을 누른 뒤의 안내
    this._setupNotificationMsg = null;
    // External app state (set via mount)
    this._onboarded = false;
    this._group = null;
    this._timelineKey = "w1_mid";
    this._installDate = null;
    this._participantCode = null;
    this._onChange = () => {};
    this._onStudyEndCodeVerified = () => {};
  }

  /**
   * Mount with external state.
   * @param {object} opts
   * @param {boolean}  opts.onboarded
   * @param {string}   opts.group
   * @param {string}   opts.timelineKey
   * @param {string}   [opts.installDate] - ISO 문자열. RealPopup의 베이스라인 게이트가 참조한다.
   * @param {Function} opts.onChange - called with { onboarded, group } on onboard submit
   */
  mount({
    onboarded,
    group,
    timelineKey,
    installDate,
    participantCode,
    onChange,
    onStudyEndCodeVerified,
  }) {
    this._onboarded = onboarded;
    this._group = group;
    this._timelineKey = timelineKey;
    this._installDate = installDate ?? null;
    this._participantCode = participantCode ?? null;
    this._onChange = onChange;
    this._onStudyEndCodeVerified = onStudyEndCodeVerified ?? (() => {});
    this._studyEndReviewOpen = false;
    this.render();
  }

  /** Called by Studio when tweaks change */
  update({ onboarded, group, timelineKey, installDate }) {
    this._onboarded = onboarded;
    this._group = group;
    this._timelineKey = timelineKey;
    this._installDate = installDate ?? null;
    this._studyEndReviewOpen = false;
    this.render();
  }

  // 그룹이 EXP여도 베이스라인 기간(BASELINE_DAYS)에는 피드백을 노출하지 않는다.
  // TEST-EXP(연구자 모드)는 예외(VL.isTestGroup). 실제 팝업과 Studio 프리뷰가
  // 이 하나의 구현을 공유한다 — Studio는 선택한 타임라인 시점에 맞는 installDate를 계산해
  // mount/update에 넘겨줘서(_installDateForDay), 실제 사용자가 그 시점에 보는 화면을 그대로 재현한다.
  _isFeedbackActive(groupCfg) {
    return (
      groupCfg.feedback &&
      (VL.isTestGroup(groupCfg.code) || !VL.isBaselinePeriod(this._installDate))
    );
  }

  // 대조군 종료 후(코드 검증 통과)
  // 실험군과 동일한 오늘/주차별 탭을 노출한다.
  _studyEndTabsActive(groupCfg) {
    return (
      _isStudyEndReviewReady(groupCfg, this._installDate) &&
      this._studyEndReviewOpen &&
      !!VL._studyEndCodeVerified
    );
  }

  /**
   * 탭을 전환한다. render()가 매번 DOM을 통째로 새로 그려 CSS transition이 재생되지
   * 않으므로, FLIP 기법으로 직접 애니메이션한다: 이전 인디케이터 위치를 잰 뒤 새로
   * 렌더된 인디케이터를 그 위치로 순간이동시키고, 다음 프레임에 실제 위치로 되돌린다.
   * @param {string} tabId - 전환할 탭 id
   */
  _switchTab(tabId) {
    this._renderSlidingIndicator("#vl-tab-indicator", () => {
      this._tab = tabId;
    });
  }

  /**
   * change를 적용해 다시 그린 뒤, selector 인디케이터를 이전 위치에서 새 위치로 미끄러뜨린다(FLIP).
   * 탭 바와 기간 버튼 밑줄이 함께 쓴다.
   */
  _renderSlidingIndicator(selector, change) {
    const oldIndicator = this.container.querySelector(selector);
    const oldRect = oldIndicator ? oldIndicator.getBoundingClientRect() : null;

    change();
    this.render();

    const newIndicator = this.container.querySelector(selector);
    if (!oldRect || !newIndicator) return;
    const newRect = newIndicator.getBoundingClientRect();
    const deltaX = oldRect.left - newRect.left;
    if (Math.abs(deltaX) < 0.5) return;

    const finalTransform = newIndicator.style.transform;
    newIndicator.style.transition = "none";
    newIndicator.style.transform = `${finalTransform} translateX(${deltaX}px)`;
    void newIndicator.offsetWidth;
    requestAnimationFrame(() => {
      newIndicator.style.transition = "transform .25s cubic-bezier(.3,.8,.4,1)";
      newIndicator.style.transform = finalTransform;
    });
  }

  render() {
    if (!this._onboarded || !this._group) {
      this._renderOnboarding();
      return;
    }
    const tl = VL.TIMELINE[this._timelineKey] || VL.TIMELINE.w1_mid;
    const collectionEnded = _isCollectionEnded(this._installDate);
    // 수집이 멈추면 일수는 참여 기간 길이에서 멈춘다
    const day = collectionEnded ? VL.TOTAL_DAYS : _elapsedDay(tl.day);
    // 저장된 집단을 알 수 없으면 피드백도 대조군 종료 흐름도 없는 화면으로 그린다(모르면 막는 쪽)
    const groupCfg = VL.GROUPS[this._group] || UNKNOWN_GROUP;
    const totalWeeks = VL.TOTAL_WEEKS;
    const currentWeek = Math.min(
      totalWeeks,
      Math.max(1, Math.ceil(day / VL.DAYS_PER_PERIOD)),
    );
    const selWeek = Math.min(this._selWeek ?? currentWeek, currentWeek);

    // 실제 세션이 없는 Studio에서는 예시 데이터(VL.today)를 그대로 쓴다
    if (this._tab === "today" && VL._allSessions) {
      const latestDate = _latestViewableDate(this._installDate);
      if (dateStr(this._selectedDate) > dateStr(latestDate)) {
        this._selectedDate = latestDate;
      }
      const d = buildDataForDate(VL._allSessions || [], this._selectedDate);
      const isToday = dateStr(this._selectedDate) === dateStr(new Date());
      d.isLatestDate = dateStr(this._selectedDate) === dateStr(latestDate);
      d.collectingCount = isToday ? (VL._collectingCount ?? 0) : 0;
      d.collectingTimer = isToday ? _collectingTimerText() : "";
      const dateKey = dateStr(this._selectedDate);
      d.dateKey = dateKey;
      d.view = _dayViewForDate(dateKey);
      // 기기 기록이 서버 기록 수보다 적으면 그날 목록을 서버에서 받아 다시 그린다
      VL._requestDayVideos?.(dateKey, d.view.serverCount);
      // 그날 재생한 영상 전부(진행 중인 세션 포함, 기기에 없는 서버 기록 덧붙임) + 서버 사유 표시
      d.videos = VL.playedVideos(
        VL._allSessions,
        VL._liveVideos,
        dateKey,
        d.view.excludedReasons,
        { correctedTitles: d.view.correctedTitles },
        VL._dayVideos?.[dateKey],
      );
      VL.today = d;
    }

    const feedbackActive = this._isFeedbackActive(groupCfg);
    // 대조군 종료 후 전체 기간 리뷰 열람 — _isFeedbackActive와 독립된 축이라
    // feedbackActive가 false인 경로 안에서만 추가로 분기한다.
    const studyEndReady = _isStudyEndReviewReady(groupCfg, this._installDate);
    // 그룹 무관(EXP+CON) 리뷰 공개 시각 판정 — 종료 안내 모달이 참조한다.
    const studyEnded = _isStudyEndTimeReached(this._installDate);
    const showStudyEndNotice = studyEnded && !VL._studyEndNoticeShown;
    // 안내를 이미 본 뒤에만 CTA로 전환한다(대조군 전용).
    const showStudyEndCta = studyEndReady && !!VL._studyEndNoticeShown;

    // 대조군이 종료 후 리뷰(또는 코드 입력) 화면을 연 상태. 배너 대신 홈으로 가는 줄을 둔다
    const studyEndReviewOpen =
      !feedbackActive && studyEndReady && this._studyEndReviewOpen;

    let bodyHTML;
    if (feedbackActive) {
      bodyHTML =
        this._tab === "today"
          ? screenToday()
          : screenFeedback(
              currentWeek,
              selWeek,
              _periodViewFor(selWeek),
              this._periodFocus,
            );
    } else if (studyEndReviewOpen) {
      // currentWeek는 day(경과일)로 계산되는데, studyEndReady가 참이면 이미 day >= TOTAL_DAYS라
      bodyHTML = VL._studyEndCodeVerified
        ? this._tab === "today"
          ? screenToday()
          : screenFeedback(
              currentWeek,
              selWeek,
              _periodViewFor(selWeek),
              this._periodFocus,
            )
        : screenStudyEndCodeInput();
    } else {
      // 10-8: groupCfg.feedback이 true인데 feedbackActive가 false라는 건 "EXP인데 베이스라인
      // 게이트에 걸렸다"는 뜻이다(CON은 애초에 groupCfg.feedback이 false). 이 경우에만
      // "베이스라인 이후부터 분석을 받는다"는 안내를 추가한다 — CON에게는 해당 없는 개념.
      // day는 1일째부터 세는 이산값이라, 베이스라인 마지막 날(day=BASELINE_DAYS)에도 아직
      // 하루가 남은 것(내일인 BASELINE_DAYS+1일째부터 게이트가 풀림) — +1을 더해야
      // isBaselinePeriod의 실제 전환 시점과 표시되는 D-N이 어긋나지 않는다.
      const baselineDaysLeft = groupCfg.feedback
        ? Math.max(0, VL.BASELINE_DAYS - day + 1)
        : null;
      bodyHTML = screenControlHome(day, {
        todayCount: _controlTodayCount(),
        totalCount: _controlTotalCount(),
        baselineDaysLeft,
        studyEndCtaReady: showStudyEndCta,
        studyEndCodeVerified: !!VL._studyEndCodeVerified,
        collectionEnded,
        setupNotificationMsg: this._setupNotificationMsg,
      });
    }

    // 저장소 변경 등으로 다시 그려도 입력 중인 종료 확인 코드가 지워지지 않게 값·포커스·커서를 옮긴다
    const typing = this.container.querySelector("#vl-study-end-code-input");
    const typed = typing && {
      value: typing.value,
      focused: typing === this.container.ownerDocument?.activeElement,
      start: typing.selectionStart,
      end: typing.selectionEnd,
    };
    // 키보드로 종료 안내 배지를 읽던 중이면 다시 그린 뒤에도 툴팁이 닫히지 않게 포커스를 옮긴다
    const endedBadgeFocused =
      this.container.ownerDocument?.activeElement?.id ===
      "vl-participation-ended-banner";

    this.container.innerHTML = `<div style="position:relative;height:100%;display:flex;flex-direction:column;background:var(--vl-bg)">
      ${_popupHeader(groupCfg, day, {
        participantCode: this._participantCode,
        collectionEnded,
        endedNotice: collectionEnded
          ? participationEndedNotice({
              isControl: VL.isConGroup(groupCfg.code),
              codeVerified: !!VL._studyEndCodeVerified,
            })
          : null,
      })}
      ${
        studyEndReviewOpen
          ? _studyEndBackRow(this._studyEndTabsActive(groupCfg))
          : ""
      }
      ${
        feedbackActive || this._studyEndTabsActive(groupCfg)
          ? _tabs(this._tab, !VL._todayConfirmed)
          : ""
      }
      <div class="vl-scroll-body" style="flex:1;overflow-y:auto;overflow-x:hidden">${bodyHTML}</div>
      ${showStudyEndNotice ? screenStudyEndNoticeModal() : ""}
    </div>`;

    this._bind(groupCfg, currentWeek);
    this._animateCharts();

    const input = typed
      ? this.container.querySelector("#vl-study-end-code-input")
      : null;
    if (input) {
      input.value = typed.value;
      if (typed.focused) {
        input.focus();
        input.setSelectionRange(typed.start, typed.end);
      }
    }
    if (endedBadgeFocused) {
      this.container.querySelector("#vl-participation-ended-banner")?.focus();
    }
    // 종료 안내 모달이 떠 있으면 배경은 포커스를 받지 않게 하고 확인 버튼에 포커스를 둔다
    if (showStudyEndNotice) {
      const dialog = this.container.querySelector('[role="dialog"]');
      for (const el of this.container.firstElementChild.children) {
        if (!el.contains(dialog)) el.setAttribute("inert", "");
      }
      this.container.querySelector("#vl-study-end-notice-confirm")?.focus();
    }
  }

  /**
   * 도넛은 render()마다 새로 마운트돼 transition이 저절로 재생되지 않아
   * 더블 rAF로 다음 프레임에 목표 상태로 바꾼다.
   * 도넛 가운데 퍼센트 카운트업도 같은 타이밍에 함께 진행한다.
   */
  _animateCharts() {
    const segs = this.container.querySelectorAll(".vl-donut-seg");
    if (this._skipDonutAnim) {
      this._skipDonutAnim = false;
      segs.forEach((el) => {
        el.style.transition = "none";
        el.setAttribute("stroke-dasharray", el.dataset.finalDash);
      });
    } else if (segs.length > 0) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          segs.forEach((el) => {
            el.setAttribute("stroke-dasharray", el.dataset.finalDash);
          });
        });
      });
    }
    const countEl = this.container.querySelector(".vl-donut-count");
    if (countEl) {
      const target = Number(countEl.dataset.target || 0);
      const duration = 900; // vlDonut()의 drawMs(링 스윕 총 재생 시간)와 맞춘다
      const start = performance.now();
      const step = (now) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        countEl.textContent = `${Math.round(target * eased)}%`;
        if (t < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }
  }

  _renderOnboarding() {
    this.container.innerHTML = `<div style="height:100%;overflow-y:auto;background:var(--vl-bg)">${screenOnboarding()}</div>`;
    bindOnboarding(this.container, ({ group, code, recovered }) => {
      this._onboarded = true;
      this._group = group;
      this._participantCode = code;
      this._onChange({
        onboarded: true,
        group,
        participantCode: code,
        recovered,
      });
      this.render();
    });
  }

  _bind(groupCfg, currentWeek) {
    // 영상 목록 페이지네이션(10개 초과 시만 렌더) — 카드가 여러 개 뜰 수 있어 전부 순회.
    this.container.querySelectorAll(".vl-vid-pager").forEach((pager) => {
      const scroller = pager.querySelector(".vl-vid-scroll");
      const label = pager.querySelector(".vl-vid-page-label");
      const prevBtn = pager.querySelector(".vl-vid-prev");
      const nextBtn = pager.querySelector(".vl-vid-next");
      const total = Number(pager.dataset.pages || 1);
      if (!scroller || !label || !prevBtn || !nextBtn) return;
      const updateLabel = () => {
        const width = scroller.clientWidth || 1;
        const page = Math.min(
          total,
          Math.max(1, Math.round(scroller.scrollLeft / width) + 1),
        );
        label.textContent = `${page}/${total}`;
      };
      let scrollTimer = null;
      scroller.addEventListener("scroll", () => {
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(updateLabel, 80);
      });
      prevBtn.addEventListener("click", () => {
        scroller.scrollBy({ left: -scroller.clientWidth, behavior: "smooth" });
      });
      nextBtn.addEventListener("click", () => {
        scroller.scrollBy({ left: scroller.clientWidth, behavior: "smooth" });
      });
    });

    // Tabs
    if (
      this._isFeedbackActive(groupCfg) ||
      this._studyEndTabsActive(groupCfg)
    ) {
      this.container.querySelectorAll("[data-tab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this._switchTab(btn.dataset.tab);
        });
      });
    }
    // Week buttons
    this.container
      .querySelectorAll("#vl-week-btns [data-week]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const w = parseInt(btn.dataset.week, 10);
          if (w <= currentWeek) {
            this._renderSlidingIndicator("#vl-period-indicator", () => {
              this._selWeek = w;
              this._periodFocus = null;
            });
          }
        });
      });
    // 기간 탭 범례 — 누른 분야 선만 강조
    this.container
      .querySelectorAll("#vl-period-legend [data-legend-key]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const key = btn.dataset.legendKey;
          this._periodFocus = this._periodFocus === key ? null : key;
          // 칩은 꺾은선만 바꾸므로 도넛은 다시 차오르지 않게 한다
          this._skipDonutAnim = true;
          this.render();
        });
      });
    // Date navigation
    const prevBtn = this.container.querySelector("#vl-date-prev");
    const nextBtn = this.container.querySelector("#vl-date-next");
    if (prevBtn) {
      prevBtn.addEventListener("click", () => {
        const d = addDaysKst(this._selectedDate, -1);
        if (
          !VL._installDate ||
          dateStr(d) >= dateStr(new Date(VL._installDate))
        ) {
          this._selectedDate = d;
          this.render();
        }
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener("click", () => {
        const latestKey = dateStr(_latestViewableDate(this._installDate));
        if (dateStr(this._selectedDate) < latestKey) {
          this._selectedDate = addDaysKst(this._selectedDate, 1);
          this.render();
        }
      });
    }
    // 종료 안내(그룹 무관) — 확인만 기록한다. 리뷰 열람은 별도 CTA(코드 게이트 예정)가 담당.
    const studyEndNoticeConfirm = this.container.querySelector(
      "#vl-study-end-notice-confirm",
    );
    if (studyEndNoticeConfirm) {
      studyEndNoticeConfirm.addEventListener("click", () => {
        VL._studyEndNoticeShown = true;
        this.render();
      });
    }
    this._bindStudyEndCodeInput();
    // 대조군 전체 기간 리뷰 화면 → 대기 화면으로 돌아가기
    const studyEndBack = this.container.querySelector("#vl-study-end-back");
    if (studyEndBack) {
      studyEndBack.addEventListener("click", () => {
        this._studyEndReviewOpen = false;
        this.render();
      });
    }
    // 베이스라인 중인 실험군 — 알림이 실제로 오는지 시험한다. 안내는 다시 그려도 남게 상태로 둔다
    const setupNotificationBtn = this.container.querySelector(
      "#vl-setup-notification-btn",
    );
    if (setupNotificationBtn) {
      setupNotificationBtn.addEventListener("click", async () => {
        const sent = (await VL._sendSetupNotification?.()) === true;
        this._setupNotificationMsg = sent
          ? "알림을 보냈어요. 보이지 않으면 알림 설정 안내를 확인해 주세요."
          : "알림을 보내지 못했어요. 연구자에게 알려 주세요.";
        this.render();
      });
    }
    // 대조군 상시 CTA(종료 안내를 이미 본 뒤 재진입)
    const studyEndCta = this.container.querySelector("#vl-study-end-cta");
    if (studyEndCta) {
      studyEndCta.addEventListener("click", () => {
        this._studyEndReviewOpen = true;
        this.render();
      });
    }
    // 연구자 모드 전용 — 온보딩 화면으로 돌아가기
    const researcherReset = this.container.querySelector(
      "#vl-researcher-reset",
    );
    if (researcherReset) {
      researcherReset.addEventListener("click", () => {
        this._onboarded = false;
        this._group = null;
        this._onChange({ onboarded: false, group: null });
        this.render();
      });
    }
  }

  // 온보딩(bindOnboarding)과 동일하게 실패 시 전체 재렌더 없이 로컬 DOM만 갱신한다.
  // this.render()를 매 시도마다 부르면 입력값이 날아간다. 검증 성공 시에만 한 번 render().
  _bindStudyEndCodeInput() {
    const btn = this.container.querySelector("#vl-study-end-code-btn");
    if (!btn) return;
    const input = this.container.querySelector("#vl-study-end-code-input");
    const errEl = this.container.querySelector("#vl-study-end-code-err");
    const btnLabel = btn.textContent;

    const showErr = (msg) => {
      errEl.textContent = msg;
      errEl.style.display = "block";
      input.style.boxShadow =
        "var(--vl-shadow-inset), 0 0 0 1.5px var(--vl-warn)";
    };
    input.addEventListener("input", () => {
      errEl.style.display = "none";
      input.style.boxShadow = "var(--vl-shadow-inset)";
    });

    const submit = async () => {
      // 버튼 disabled만으론 Enter 키 재입력을 못 막는다. (요청 중이면 재진입 차단)
      if (btn.disabled) return;
      const code = input.value.trim();
      if (!code) {
        showErr("코드를 입력해 주세요.");
        return;
      }
      btn.disabled = true;
      btn.textContent = "확인 중…";
      const result = window.validateStudyEndCode
        ? await window.validateStudyEndCode(code)
        : { ok: false };
      btn.disabled = false;
      btn.textContent = btnLabel;

      if (!result.ok) {
        showErr(
          result.reason === "invalid"
            ? "코드가 올바르지 않아요. 설문에서 안내받은 코드를 확인해 주세요."
            : result.reason === "not_ready"
              ? "리뷰를 준비하고 있어요. 잠시 후 다시 시도해 주세요."
              : "지금은 확인할 수 없어요. 잠시 후 다시 시도해 주세요.",
        );
        return;
      }
      VL._studyEndCodeVerified = true;
      this._onStudyEndCodeVerified();
      this.render();
    };
    btn.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
  }
}

// ── Studio (browser mock + tweaks panel) ─────────────────────────────────────

class Studio {
  constructor(rootEl) {
    this._root = rootEl;
    this._state = {
      tone: "indigo",
      dark: false,
      group: "EXP",
      onboarded: true,
      timeline: "w2_mid",
    };
    this._popup = null;
    this._panel = null;
    // 서버가 없으므로 종료 확인 코드는 아무 값이나 통과시킨다
    window.validateStudyEndCode = async () => ({ ok: true });
    this._render();
    this._buildPanel();
    this._applyTokens();
  }

  _setState(updates) {
    // 그룹이나 시점을 바꾸면 종료 안내·코드 확인을 처음부터 다시 볼 수 있게 한다(테마 변경은 유지)
    const resetStudyEnd =
      ("group" in updates && updates.group !== this._state.group) ||
      ("timeline" in updates && updates.timeline !== this._state.timeline);
    if (resetStudyEnd) {
      VL._studyEndNoticeShown = false;
      VL._studyEndCodeVerified = false;
    }
    Object.assign(this._state, updates);
    this._applyTokens();
    if (this._popup) {
      this._popup.update({
        onboarded: this._state.onboarded,
        group: this._state.group,
        timelineKey: this._state.timeline,
        installDate: _studioInstallDate(this._state.timeline),
      });
    }
  }

  _applyTokens() {
    const tone = VL.TONES[this._state.tone] || VL.TONES.indigo;
    const tokens = this._state.dark ? tone.dark : tone.light;
    const popEl = document.getElementById("vl-popup-root");
    if (!popEl) return;
    Object.entries(tokens).forEach(([k, v]) => popEl.style.setProperty(k, v));
  }

  _render() {
    const accent = (VL.TONES[this._state.tone] || VL.TONES.indigo).light[
      "--vl-accent"
    ];

    this._root.innerHTML = `
      <div style="min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:40px 24px 120px;gap:30px">
        <!-- brand header -->
        <div style="width:960px;max-width:100%;display:flex;align-items:flex-end;justify-content:space-between;gap:20px;flex-wrap:wrap">
          ${wordmarkHTML({ size: 26, accent, sub: "YouTube Bias Feedback" })}
          <div style="text-align:right;max-width:360px">
            <div style="font-size:var(--vl-fs-3);font-weight:700;color:#3a3531">시청 편향 피드백 · 크롬 확장 프로그램</div>
            <div style="font-size:var(--vl-fs-3);color:#8a837c;margin-top:3px;line-height:1.5">세션별 카테고리 다양성(Shannon Entropy)을 분석해 명확한 시청 분석으로 돌려줍니다.</div>
          </div>
        </div>

        <!-- browser mock -->
        <div id="vl-browser-mock" style="width:960px;max-width:100%;border-radius:14px;overflow:hidden;background:#2b2c2f;box-shadow:0 40px 90px -30px rgba(0,0,0,.45),0 0 0 1px rgba(0,0,0,.08)">
          <!-- tab strip -->
          <div style="height:42px;background:#202124;display:flex;align-items:center;padding-left:14px;gap:8px">
            <div style="display:flex;gap:8px">
              ${["#ff5f57", "#febc2e", "#28c840"].map((c) => `<span style="width:12px;height:12px;border-radius:50%;background:${c}"></span>`).join("")}
            </div>
            <div style="margin-left:14px;height:30px;align-self:flex-end;background:#35363a;border-radius:9px 9px 0 0;padding:0 14px;display:flex;align-items:center;gap:8px;font-size:var(--vl-fs-3);color:#e8eaed;max-width:230px">
              <span style="width:13px;height:13px;border-radius:3px;background:#ff0033"></span>
              <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">YouTube</span>
            </div>
          </div>
          <!-- toolbar -->
          <div style="height:46px;background:#35363a;display:flex;align-items:center;gap:6px;padding:0 12px">
            <span style="color:#9aa0a6;font-size:var(--vl-fs-5);opacity:.7">‹</span>
            <span style="color:#9aa0a6;font-size:var(--vl-fs-5);opacity:.35">›</span>
            <span style="color:#9aa0a6;font-size:var(--vl-fs-4);opacity:.7;margin-left:2px">⟳</span>
            <div style="flex:1;height:30px;border-radius:16px;background:#202124;display:flex;align-items:center;gap:8px;padding:0 14px;margin:0 8px">
              <span style="width:11px;height:11px;border-radius:50%;border:1.5px solid #9aa0a6;opacity:.6"></span>
              <span style="color:#c9ccd1;font-size:var(--vl-fs-3);">youtube.com<span style="color:#9aa0a6">/watch?v=dQw4w9WgXcQ</span></span>
            </div>
            <!-- extension icon -->
            <div style="width:28px;height:28px;border-radius:8px;display:grid;place-items:center">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M10 4a2 2 0 1 1 4 0h3v3a2 2 0 1 0 0 4v3h-3a2 2 0 1 0-4 0H7v-3a2 2 0 1 1 0-4V4h3Z" stroke="#9aa0a6" stroke-width="1.6" stroke-linejoin="round"/></svg>
            </div>
            <div style="width:28px;height:28px;border-radius:8px;display:grid;place-items:center;background:rgba(234,88,12,.18);box-shadow:0 0 0 1px rgba(234,88,12,.45)">
              ${markSVG({ size: 20, accent })}
            </div>
            <span style="width:22px;height:22px;border-radius:50%;margin-left:4px;display:inline-block;background:linear-gradient(135deg,#8a6cff,#ff8a5c)"></span>
          </div>
          <!-- webpage backdrop + popup -->
          <div style="position:relative;height:612px;background:#ffffff;overflow:hidden">
            <!-- yt skeleton -->
            <div style="position:absolute;inset:0;padding:22px;opacity:.5">
              <div style="display:flex;gap:18px">
                <div style="width:150px;display:flex;flex-direction:column;gap:12px">
                  ${Array.from({ length: 6 }, (_, i) => `<div style="height:12px;border-radius:6px;background:#e5e5e5;width:${90 - i * 8}%"></div>`).join("")}
                </div>
                <div style="flex:1;display:grid;grid-template-columns:repeat(3,1fr);gap:16px">
                  ${Array.from(
                    { length: 9 },
                    () => `
                    <div>
                      <div style="aspect-ratio:16/9;border-radius:10px;background:#ececec"></div>
                      <div style="height:9px;border-radius:5px;background:#e5e5e5;margin:9px 0 5px;width:85%"></div>
                      <div style="height:8px;border-radius:5px;background:#ececec;width:55%"></div>
                    </div>
                  `,
                  ).join("")}
                </div>
              </div>
            </div>
            <div style="position:absolute;inset:0;background:linear-gradient(180deg,rgba(255,255,255,0) 60%,rgba(255,255,255,.5))"></div>
            <!-- popup caret -->
            <div style="position:absolute;top:-1px;right:86px;width:0;height:0;border-left:9px solid transparent;border-right:9px solid transparent;border-bottom:10px solid var(--vl-card);filter:drop-shadow(0 -2px 2px rgba(0,0,0,.1));z-index:5"></div>
            <!-- the popup -->
            <div style="position:absolute;top:9px;right:18px;z-index:4">
              <div id="vl-popup-root" class="vl-pop"
                style="width:384px;height:600px;border-radius:16px;overflow:hidden;position:relative;font-family:Pretendard,system-ui,sans-serif;box-shadow:0 24px 60px -12px rgba(0,0,0,.5),0 0 0 1px rgba(0,0,0,.06)">
              </div>
            </div>
          </div>
        </div>

        <div style="font-size:var(--vl-fs-3);color:#9a938c;;letter-spacing:.04em">
          오른쪽 아래 <b id="vl-tweaks-hint" style="cursor:pointer">Tweaks ▲</b> 패널에서 톤 · 그룹 · 실험 시점을 바꿔 보세요
        </div>
      </div>
    `;

    // wire popup hint click to toggle panel
    const hint = document.getElementById("vl-tweaks-hint");
    if (hint)
      hint.addEventListener("click", () => {
        if (this._panel) this._panel.toggle();
      });

    // mount popup
    const popEl = document.getElementById("vl-popup-root");
    this._popup = new ViewLensPopup(popEl);
    this._popup.mount({
      onboarded: this._state.onboarded,
      group: this._state.group,
      timelineKey: this._state.timeline,
      installDate: _studioInstallDate(this._state.timeline),
      onChange: ({ onboarded, group }) => {
        this._state.onboarded = onboarded;
        this._state.group = group;
        if (this._panel) this._panel._syncControls();
      },
    });
  }

  _buildPanel() {
    const tl = VL.TIMELINE;
    this._panel = new TweaksPanel({
      title: "Tweaks",
      defaults: this._state,
      onChange: (key, value) => {
        this._setState({ [key]: value });
      },
    });

    this._panel
      .addSection("디자인")
      .addToggle("다크 모드", "dark")
      .addSection("참여 · 그룹")
      .addRadio(
        "그룹",
        "group",
        Object.entries(VL.GROUPS).map(([k, v]) => ({
          value: k,
          label: v.name,
        })),
      )
      .addButton(
        "온보딩 다시 보기",
        () => this._setState({ onboarded: false }),
        true,
      )
      .addSection("실험 시점")
      .addSelect("시점", "timeline", [
        ...Object.entries(tl).map(([k, v]) => ({ value: k, label: v.label })),
        {
          value: STUDIO_REVIEW_RELEASED_KEY,
          label: "연구 종료 다음 날 · 리뷰 공개",
        },
      ])
      .addHint("시점에 따라 열리는 기간 탭과 설문 팝업이 달라집니다.");

    this._panel.open();
  }
}

window.ViewLensPopup = ViewLensPopup;
window.Studio = Studio;
window._isStudyEndTimeReached = _isStudyEndTimeReached;
window._dayViewForDate = _dayViewForDate;
window._controlTodayCount = _controlTodayCount;
window._controlTotalCount = _controlTotalCount;
window._isStudyEndReviewReady = _isStudyEndReviewReady;
window._isCollectionEnded = _isCollectionEnded;
