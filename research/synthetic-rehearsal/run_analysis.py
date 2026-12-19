"""
분석 파이프라인 본체. 가설 번호는 승인 연구계획서(ver 20261030) 기준이다.

주 단위 리포트(합성 weekly_report.json 또는 서버 주 단위 반출)로 시청 다양성을 분석하고,
합성 데이터 폴더가 있으면 설문 분석까지 해서 논문 Results 절의 골격을 만든다.

수행 순서:
  1. [1차 가설(시청 다양성) — 주 분석] 참여자×주 weightedEntropy 선형혼합모형
  2. [보조 지표] 같은 모형을 entropy(영상 개수 기준)로
  3. 주별 다양성 기술통계, 4~5. [보조 분석] 집단×주 혼합분산분석(완전 사례)
  (합성 데이터 폴더가 있을 때만)
  6. 신뢰도(Cronbach's alpha) — 구성개념 × 시점별
  7. [2차 가설(편향 자각)] 사후(post) 단일측정 EXP vs CON 독립표본 t검정
  8. [탐색적 — 승인 설계(사후 1회)와 전제가 다름, findings.md 참고] 2×2(집단×시점) 혼합분산분석
  그리고 표(Markdown)와 그림(PNG) 저장

다양성 값은 주 단위 리포트의 값을 그대로 쓰고 다시 계산하지 않는다. 서버 반출로 돌리면
집계 결과(모형 표·집단 평균·그림)만 쓰고 참여자 단위 값은 파일로 쓰지 않는다.

사용법:
  python run_analysis.py --scenario effect --data-dir output/effect --out-dir output/effect
  DB_ENCRYPTION_KEY=... python run_analysis.py --weekly-report <반출 파일> --out-dir <출력 폴더>
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from base64 import b64decode

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
import pingouin as pg
import statsmodels.formula.api as smf
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

# 그림에 한글 라벨을 쓰므로, DejaVu Sans(기본값)가 아니라 한글이 지원되는 시스템 폰트를
# 지정한다. Windows 기준 "맑은 고딕"을 우선 사용 — 다른 OS에서 실행한다면 이 값을 그
# 환경에 설치된 한글 폰트(예: macOS "AppleGothic", Linux "NanumGothic")로 바꿔야 한다.
matplotlib.rcParams["font.family"] = "Malgun Gothic"
matplotlib.rcParams["axes.unicode_minus"] = False

from metrics import calculate_distribution, calculate_entropy, calculate_weighted_distribution, is_valid_watch


def load_data(data_dir: str):
    participants = pd.read_csv(os.path.join(data_dir, "participants.csv"))
    video_events = pd.read_csv(os.path.join(data_dir, "video_events.csv"))
    survey = pd.read_csv(os.path.join(data_dir, "survey_responses.csv"))

    # pd.read_csv()는 빈 셀을 NaN(float)으로 읽지만, metrics.py로 포팅한 프로덕션 로직은
    # `watched_seconds is None`/`category_id is not None`처럼 파이썬 None만 결측으로
    # 인식한다. NaN은 모든 비교에서 False가 되므로 is_valid_watch가 "계측 실패 시
    # 보수적으로 유효 처리"하는 프로덕션 동작과 반대로(무효 처리) 판정하고,
    # calculate_distribution은 NaN 카테고리를 그대로 분포에 포함시켜 버린다. 지금
    # 번들된 생성기는 이 필드들을 항상 채워 드러나지 않지만, --data-dir는 임의의
    # CSV를 받을 수 있으므로 입력 경계에서 명시적으로 None으로 정규화한다.
    # .where()만 쓰면 float64 컬럼은 dtype을 유지하려 해 None을 다시 NaN으로 되돌려버린다
    for col in ("watchedSeconds", "durationSeconds", "categoryId"):
        video_events[col] = (
            video_events[col].astype(object).where(video_events[col].notna(), None)
        )

    return participants, video_events, survey


WEEKLY_EXPORT_FORMAT = "viewlens-weekly-diversity-v1"


def decrypt_weekly_export(box: dict, key: str) -> dict:
    """서버 decryptExport와 같은 방식(scrypt → AES-256-GCM)으로 반출 봉투를 푼다."""
    kdf = box.get("kdf") or {}
    if (
        box.get("format") != WEEKLY_EXPORT_FORMAT
        or kdf.get("name") != "scrypt"
        or box.get("cipher") != "aes-256-gcm"
    ):
        raise ValueError("주 단위 반출 파일 형식이 아닙니다.")
    derived = Scrypt(
        salt=b64decode(kdf["salt"]), length=32, n=kdf["N"], r=kdf["r"], p=kdf["p"]
    ).derive(key.encode("utf-8"))
    try:
        plain = AESGCM(derived).decrypt(
            b64decode(box["iv"]), b64decode(box["ciphertext"]) + b64decode(box["tag"]), None
        )
    except InvalidTag:
        raise ValueError("키가 틀렸거나 파일 내용이 바뀌어 풀 수 없습니다.") from None
    return json.loads(plain.decode("utf-8"))


def load_weekly_report(path: str, key: str | None = None) -> dict:
    """주 단위 리포트를 읽는다. 서버 반출(암호화 봉투)은 DB 키로 풀고, 합성 리포트(평문)는 그대로 읽는다."""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if "format" in data:
        if not key:
            raise ValueError("암호화된 반출이라 키가 필요합니다.")
        data = decrypt_weekly_export(data, key)
    if not isinstance(data.get("rows"), list):
        raise ValueError("주 단위 리포트에 rows가 없습니다.")
    return data


# ── 1. 신뢰도 ────────────────────────────────────────────────────────────
def compute_reliability(survey: pd.DataFrame) -> pd.DataFrame:
    rows = []
    for (construct, timepoint), grp in survey.groupby(["construct", "timepoint"]):
        wide = grp.pivot(index="anonymousId", columns="item", values="response")
        alpha, ci = pg.cronbach_alpha(data=wide)
        rows.append(
            {
                "construct": construct,
                "timepoint": timepoint,
                "n_items": wide.shape[1],
                "cronbach_alpha": round(alpha, 3),
                "ci_low": round(ci[0], 3),
                "ci_high": round(ci[1], 3),
            }
        )
    return pd.DataFrame(rows).sort_values(["construct", "timepoint"])


# ── 2/3. 설문 구성개념 점수(문항 평균) → 확증/탐색 검정 ──────────────────
def construct_scores(survey: pd.DataFrame) -> pd.DataFrame:
    return (
        survey.groupby(["anonymousId", "group", "construct", "timepoint"])["response"]
        .mean()
        .reset_index(name="score")
    )


def confirmatory_post_only_ttest(scores: pd.DataFrame) -> pd.DataFrame:
    """[2차 가설(편향 자각)] 승인 설계(사후 1회 측정)와 같음 — EXP vs CON, post 시점만."""
    rows = []
    post = scores[scores.timepoint == "post"]
    for construct, grp in post.groupby("construct"):
        exp = grp[grp.group == "EXP"]["score"]
        con = grp[grp.group == "CON"]["score"]
        res = pg.ttest(exp, con, paired=False)
        rows.append(
            {
                "construct": construct,
                "exp_mean": round(exp.mean(), 3),
                "con_mean": round(con.mean(), 3),
                "t": round(res["T"].iloc[0], 3),
                "dof": round(res["dof"].iloc[0], 1),
                "p_unc": round(res["p_val"].iloc[0], 4),
                "cohens_d": round(res["cohen_d"].iloc[0], 3),
            }
        )
    return pd.DataFrame(rows).sort_values("construct")


def exploratory_mixed_anova(scores: pd.DataFrame) -> pd.DataFrame:
    """[탐색적] 2(집단)×2(사전/사후) 혼합분산분석 — pre 데이터가 있어야 성립.
    findings.md에 적었듯 현재 확정 설계(사후 1회)와 전제가 다르므로 '탐색적'으로만 쓴다.
    """
    rows = []
    for construct, grp in scores.groupby("construct"):
        aov = pg.mixed_anova(
            data=grp, dv="score", within="timepoint", between="group", subject="anonymousId"
        )
        aov.insert(0, "construct", construct)
        rows.append(aov)
    return pd.concat(rows, ignore_index=True)


# ── 4. 시청 로그 → 기간별 entropy/weightedEntropy(1차 가설·보조 지표) ──────
def compute_period_diversity(video_events: pd.DataFrame) -> pd.DataFrame:
    """metrics.py의 isValidWatch → calculateDistribution/calculateWeightedDistribution →
    calculateEntropy 포팅을 참여자×기간 단위로 돌린다. 합성 데이터 연습용이라 서버 값과 같지 않다."""
    rows = []
    for (anon_id, group, period), grp in video_events.groupby(
        ["anonymousId", "group", "periodIndex"]
    ):
        valid = grp[
            grp.apply(
                lambda r: is_valid_watch(r["watchedSeconds"], r["durationSeconds"]), axis=1
            )
        ]
        category_dist = calculate_distribution(valid["categoryId"].tolist())
        entropy = calculate_entropy(category_dist)

        weighted_entries = [
            {"category_id": c, "weight": w}
            for c, w in zip(valid["categoryId"], valid["watchedSeconds"])
        ]
        weighted_dist = calculate_weighted_distribution(weighted_entries)
        weighted_entropy = calculate_entropy(weighted_dist) if weighted_dist else None

        rows.append(
            {
                "anonymousId": anon_id,
                "group": group,
                "periodIndex": period,
                "validVideoCount": len(valid),
                "entropy": entropy,
                "weightedEntropy": weighted_entropy,
            }
        )
    return pd.DataFrame(rows).sort_values(["anonymousId", "periodIndex"])


def entropy_trend_mixed_anova(period_diversity: pd.DataFrame, value_col: str) -> pd.DataFrame:
    """[보조 분석] 집단×기간(데이터에 있는 기간 수만큼의 수준) 혼합분산분석. 결측(weightedEntropy
    None) 참여자는 pingouin이 처리 못 하므로 완전 사례(complete case)만 사용하고, 제외 수를 함께 보고한다.
    """
    n_periods = period_diversity["periodIndex"].nunique()
    complete_ids = (
        period_diversity.dropna(subset=[value_col])
        .groupby("anonymousId")
        .filter(lambda g: len(g) == n_periods)["anonymousId"]
        .unique()
    )
    excluded = period_diversity["anonymousId"].nunique() - len(complete_ids)
    data = period_diversity[period_diversity.anonymousId.isin(complete_ids)]
    aov = pg.mixed_anova(
        data=data,
        dv=value_col,
        within="periodIndex",
        between="group",
        subject="anonymousId",
    )
    return aov, excluded


INTERACTION_TERM = "exp:intervention"


def weekly_lmm(
    rows: list, value_col: str = "weightedEntropy", exp_group: str = "EXP", con_group: str = "CON"
) -> dict:
    """[주 분석] 참여자×주 선형혼합모형(REML). 고정효과: 집단, 개입기, 집단×개입기 / 무선효과: 참여자 절편.
    점수가 없는 주는 그 주만 빼고, 그 참여자의 다른 주는 그대로 쓴다.
    """
    data = pd.DataFrame(rows)
    found = set(data["groupCode"])
    if found != {exp_group, con_group}:
        raise ValueError(f"집단은 {exp_group}·{con_group} 둘이어야 합니다: {sorted(found)}")
    scored = data[data[value_col].notna()].copy()
    scored[value_col] = scored[value_col].astype(float)
    scored["exp"] = (scored["groupCode"] == exp_group).astype(int)
    scored["intervention"] = 1 - scored["isBaseline"].astype(int)

    fit = smf.mixedlm(
        f"{value_col} ~ exp * intervention", scored, groups=scored["participant"]
    ).fit(reml=True)
    terms = fit.fe_params.index
    ci = fit.conf_int().loc[terms]
    table = pd.DataFrame(
        {
            "term": terms,
            "coef": fit.fe_params.values,
            "se": fit.bse_fe.loc[terms].values,
            "p": fit.pvalues.loc[terms].values,
            "ciLow": ci[0].values,
            "ciHigh": ci[1].values,
        }
    )
    used = scored["participant"].nunique()
    return {
        "interaction": table.set_index("term").loc[INTERACTION_TERM].to_dict(),
        "fixedEffects": table,
        "participantVariance": float(fit.cov_re.iloc[0, 0]),
        "residualVariance": float(fit.scale),
        "participants": used,
        "participantsWithoutScore": data["participant"].nunique() - used,
        "weeks": len(scored),
        "droppedWeeks": len(data) - len(scored),
        "converged": bool(fit.converged),
    }


WEEKLY_VALUE_COLUMNS = ("validCount", "entropy", "weightedEntropy")


def weekly_frame(report: dict) -> pd.DataFrame:
    """주 단위 리포트 행을 분석 표로. 혼합분산분석 함수가 쓰는 칸 이름(anonymousId·group)도 붙인다."""
    data = pd.DataFrame(report["rows"])
    for col in WEEKLY_VALUE_COLUMNS:
        data[col] = pd.to_numeric(data[col])
    return data.assign(anonymousId=data["participant"], group=data["groupCode"])


# ── 5. 출력 ───────────────────────────────────────────────────────────────
def append_text(path: str, text: str):
    with open(path, "a", encoding="utf-8") as f:
        f.write(text)


def lmm_table(result: dict) -> pd.DataFrame:
    table = result["fixedEffects"].copy()
    for col in ("coef", "se", "ciLow", "ciHigh"):
        table[col] = table[col].round(4)
    table["p"] = table["p"].map(lambda p: f"{p:.3g}")
    return table


def save_lmm_section(result: dict, path: str, title: str):
    append_text(
        path,
        f"\n## {title}\n\n"
        f"참여자 {result['participants']}명(점수 있는 주가 없어 빠진 참여자 "
        f"{result['participantsWithoutScore']}명), 주 {result['weeks']}개(점수가 없어 빠진 주 "
        f"{result['droppedWeeks']}개). 참여자 분산 {result['participantVariance']:.4f}, "
        f"잔차 분산 {result['residualVariance']:.4f}, 수렴 {'예' if result['converged'] else '아니오'}.\n"
        "항: exp=실험군, intervention=개입기, exp:intervention=집단×개입기(가설을 보는 항).\n\n",
    )
    append_text(path, lmm_table(result).to_markdown(index=False) + "\n")


def save_markdown_table(df: pd.DataFrame, path: str, title: str):
    with open(path, "a", encoding="utf-8") as f:
        f.write(f"\n## {title}\n\n")
        f.write(df.to_markdown(index=False))
        f.write("\n")


def _span(periods: list) -> str:
    return f"{periods[0]}" if len(periods) == 1 else f"{periods[0]}-{periods[-1]}"


def period_axis_label(video_events: pd.DataFrame) -> str:
    """추세 그림 x축 이름. 베이스라인 기간은 시청 로그의 isBaseline으로 정한다."""
    if "isBaseline" not in video_events.columns:
        return "기간"
    periods = sorted(video_events["periodIndex"].unique())
    baseline = sorted(video_events.loc[video_events["isBaseline"] == 1, "periodIndex"].unique())
    intervention = [p for p in periods if p not in baseline]
    parts = [f"{_span(baseline)}=베이스라인"] if baseline else []
    if intervention:
        parts.append(f"{_span(intervention)}=개입")
    return f"기간({', '.join(parts)})"


def save_survey_figure(scores: pd.DataFrame, out_dir: str):
    """구성개념별 EXP/CON × pre/post 평균"""
    fig, ax = plt.subplots(figsize=(9, 4.5))
    summary = scores.groupby(["construct", "group", "timepoint"])["score"].mean().reset_index()
    pivot = summary.pivot_table(index=["construct"], columns=["group", "timepoint"], values="score")
    pivot.plot(kind="bar", ax=ax)
    ax.set_ylabel("구성개념 문항 평균 (1-7)")
    ax.set_title("설문 구성개념별 집단×시점 평균")
    fig.tight_layout()
    fig.savefig(os.path.join(out_dir, "fig1_survey_means.png"), dpi=120)
    plt.close(fig)


def save_trend_figure(weekly: pd.DataFrame, groups: list, out_dir: str):
    """주별 weightedEntropy 집단 평균 추세"""
    fig, ax = plt.subplots(figsize=(6, 4.5))
    trend = weekly.groupby(["group", "periodIndex"])["weightedEntropy"].mean().reset_index()
    for group, style in zip(groups, ("o-", "s--")):
        sub = trend[trend.group == group]
        ax.plot(sub.periodIndex, sub.weightedEntropy, style, label=group)
    ax.set_xlabel(period_axis_label(weekly))
    ax.set_ylabel("시청시간 가중 엔트로피 평균")
    ax.set_title("기간별 시간 가중 다양성 추세")
    ax.legend()
    ax.set_xticks(sorted(trend.periodIndex.unique()))
    fig.tight_layout()
    fig.savefig(os.path.join(out_dir, "fig2_entropy_trend.png"), dpi=120)
    plt.close(fig)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--scenario", default=None, help="합성 시나리오 이름(리포트 제목에만 쓴다)")
    parser.add_argument(
        "--data-dir", default=None, help="합성 데이터 폴더. 있으면 설문 분석까지 한다"
    )
    parser.add_argument(
        "--weekly-report",
        default=None,
        help="주 단위 리포트. 서버 반출(암호화)은 DB_ENCRYPTION_KEY 환경변수로 푼다. "
        "없으면 <data-dir>/weekly_report.json",
    )
    parser.add_argument(
        "--groups",
        nargs=2,
        default=["EXP", "CON"],
        metavar=("EXP", "CON"),
        help="실험군·대조군 집단 코드",
    )
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args(argv)
    if not args.data_dir and not args.weekly_report:
        parser.error("--data-dir나 --weekly-report 중 하나는 있어야 합니다.")
    return args


def diversity_models(rows: list, groups: list):
    """주 분석(weightedEntropy)과 보조 지표(entropy)의 주 단위 선형혼합모형"""
    exp_group, con_group = groups
    return (
        weekly_lmm(rows, "weightedEntropy", exp_group, con_group),
        weekly_lmm(rows, "entropy", exp_group, con_group),
    )


def write_diversity_sections(
    weekly: pd.DataFrame, models: tuple, groups: list, report_path: str, out_dir: str
):
    """1~5절. 주 단위 리포트의 값만 쓰고, 파일에는 집계 결과만 남긴다."""
    lmm, lmm_count = models
    save_lmm_section(
        lmm,
        report_path,
        "1. [1차 가설(시청 다양성) — 주 분석] 주 단위 선형혼합모형 — weightedEntropy(시간 가중)",
    )
    save_lmm_section(
        lmm_count,
        report_path,
        "2. [보조 지표] 주 단위 선형혼합모형 — entropy(영상 개수 기준)",
    )
    pd.concat(
        [
            lmm_table(lmm).assign(value="weightedEntropy"),
            lmm_table(lmm_count).assign(value="entropy"),
        ]
    ).to_csv(os.path.join(out_dir, "weekly_lmm.csv"), index=False)

    save_markdown_table(
        weekly.groupby(["group", "periodIndex"])[list(WEEKLY_VALUE_COLUMNS)]
        .mean()
        .round(3)
        .reset_index(),
        report_path,
        "3. 주별 다양성 지표 기술통계(집단 평균)",
    )
    aux_tables = []
    for number, value_col, label in (
        (4, "weightedEntropy", "weightedEntropy(시간 가중)"),
        (5, "entropy", "entropy(영상 개수 기준)"),
    ):
        append_text(
            report_path, f"\n## {number}. [보조 분석] 집단×주 혼합분산분석(완전 사례) — {label}\n\n"
        )
        try:
            aov, excluded = entropy_trend_mixed_anova(weekly, value_col)
        except Exception as err:  # 보조 분석이 안 돼도 주 분석 결과는 남긴다
            append_text(report_path, f"돌릴 수 없음: {err}\n")
            continue
        n_participants = weekly["anonymousId"].nunique()
        append_text(
            report_path,
            f"완전 사례({weekly['periodIndex'].nunique()}개 주 모두 {value_col} 있음): "
            f"{n_participants - excluded}/{n_participants}명 (제외 {excluded}명)\n\n"
            + aov[["Source", "F", "p_unc", "np2"]].to_markdown(index=False)
            + "\n",
        )
        aux_tables.append(aov.assign(value=value_col))
    if aux_tables:
        pd.concat(aux_tables).to_csv(os.path.join(out_dir, "entropy_trend_anova.csv"), index=False)

    save_trend_figure(weekly, groups, out_dir)


def write_survey_sections(synthetic: tuple, report_path: str, out_dir: str):
    """6~8절. 합성 데이터 폴더가 있을 때만."""
    participants, video_events, survey = synthetic
    reliability = compute_reliability(survey)
    scores = construct_scores(survey)
    confirmatory = confirmatory_post_only_ttest(scores)
    exploratory_aov = exploratory_mixed_anova(scores)

    save_markdown_table(reliability, report_path, "6. 신뢰도 (Cronbach's alpha, 구성개념×시점)")
    save_markdown_table(
        confirmatory,
        report_path,
        "7. [2차 가설(편향 자각) — 승인 설계(사후 1회)와 일치] 사후 단일측정 EXP vs CON 독립표본 t검정",
    )
    save_markdown_table(
        exploratory_aov[["construct", "Source", "F", "p_unc", "np2"]],
        report_path,
        "8. [탐색적 — 승인 설계(사후 1회)와 전제가 다름] 2×2 혼합분산분석",
    )
    save_survey_figure(scores, out_dir)

    compute_period_diversity(video_events).to_csv(
        os.path.join(out_dir, "period_diversity.csv"), index=False
    )
    confirmatory.to_csv(os.path.join(out_dir, "confirmatory_ttest.csv"), index=False)
    exploratory_aov.to_csv(os.path.join(out_dir, "exploratory_mixed_anova.csv"), index=False)


def report_header(scenario, report: dict, synthetic) -> str:
    title = f"합성 데이터 분석 리허설 결과 — 시나리오: {scenario}" if scenario else "주 단위 분석 결과"
    text = (
        f"# {title}\n\n"
        f"주 단위 리포트: 생성 {report.get('generatedAt')}, 집단 {report.get('groups')}, "
        f"일정 {report.get('totalDays')}일(주 {report.get('daysPerPeriod')}일, 기준선 "
        f"{report.get('baselineDays')}일), 참여자 {len(report.get('participants', []))}명, "
        f"주 행 {len(report['rows'])}개, 설치 전이라 뺀 기록 "
        f"{report.get('preInstallExcludedRecords')}건.\n"
    )
    if synthetic:
        participants, video_events, survey = synthetic
        text += (
            f"\n합성 데이터 폴더: 참여자 {len(participants)}명, 시청 이벤트 {len(video_events)}건, "
            f"설문 응답 {len(survey)}건.\n"
        )
    return text


def main(argv=None) -> int:
    args = parse_args(argv)
    weekly_path = args.weekly_report or os.path.join(args.data_dir, "weekly_report.json")
    # 모형까지 먼저 계산해, 실패하면 출력 파일을 만들지 않는다
    try:
        report = load_weekly_report(weekly_path, os.environ.get("DB_ENCRYPTION_KEY"))
        models = diversity_models(report["rows"], args.groups)
    except (OSError, ValueError) as err:
        print(f"[analyze] 주 분석을 할 수 없습니다: {err}", file=sys.stderr)
        return 1
    synthetic = load_data(args.data_dir) if args.data_dir else None

    os.makedirs(args.out_dir, exist_ok=True)
    report_path = os.path.join(args.out_dir, "report.md")
    with open(report_path, "w", encoding="utf-8") as f:
        f.write(report_header(args.scenario, report, synthetic))
    write_diversity_sections(weekly_frame(report), models, args.groups, report_path, args.out_dir)
    if synthetic:
        write_survey_sections(synthetic, report_path, args.out_dir)

    print(f"[analyze] -> {report_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
