// Studio(디자인 미리보기) 전용 — ViewLens.html에서만 불러온다.
// 배포 zip에서 빠지는 studio 폴더에 두어 팝업 배포 파일에 실리지 않게 한다.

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

window.Studio = Studio;
