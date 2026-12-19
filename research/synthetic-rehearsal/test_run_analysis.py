"""
코드리뷰 회귀: pd.read_csv()가 빈 셀을 NaN(float)으로 읽는데, metrics.py로 포팅한
프로덕션 로직은 파이썬 None만 결측으로 인식한다. load_data()가 이 경계에서 NaN을
None으로 정규화하는지, 그리고 그 결과로 compute_period_diversity가 실제
isValidWatch/calculateDistribution의 프로덕션 규칙(계측 실패 시 보수적으로 유효
처리, null 카테고리 제외)을 그대로 따르는지 확인한다.

합성 일정(6주, 기준선 2주)과 서버 주 단위 반출과 같은 틀의 합성 리포트, 기간 수를
데이터에서 읽는 혼합분산분석 완전 사례 판정도 함께 확인한다.

주 단위 반출 읽기(서버가 암호화한 봉투 포함)와 주 단위 선형혼합모형의 효과 복원·
빠진 주 처리도 확인한다. fixtures/weekly_report_encrypted.json은 합성 평문 픽스처를
서버 encryptExport로 암호화한 것이다(키 test-key-not-a-secret). 다시 만들 때:
  node -e "const fs=require('fs');const {encryptExport}=require('../../server/scripts/export-weekly-diversity.js');fs.writeFileSync('fixtures/weekly_report_encrypted.json',encryptExport(JSON.parse(fs.readFileSync('fixtures/weekly_report_plain.json','utf8')),'test-key-not-a-secret'))"
  (그 뒤 저장소 루트에서 prettier --write research/synthetic-rehearsal/fixtures/)

실행: python -m unittest test_run_analysis -v
"""

import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np
import pandas as pd
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

import run_analysis

from generate_synthetic_data import (
    BASELINE_CATEGORY_WEIGHTS,
    UNIFORM_CATEGORY_WEIGHTS,
    category_weights,
    make_participants,
    make_video_events,
    make_weekly_report,
)
from run_analysis import (
    compute_period_diversity,
    entropy_trend_mixed_anova,
    load_data,
    load_weekly_report,
    period_axis_label,
    weekly_lmm,
)

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
PLAIN_FIXTURE = os.path.join(FIXTURES, "weekly_report_plain.json")
ENCRYPTED_FIXTURE = os.path.join(FIXTURES, "weekly_report_encrypted.json")
FIXTURE_KEY = "test-key-not-a-secret"


def write_csv(path, rows, columns):
    pd.DataFrame(rows, columns=columns).to_csv(path, index=False)


class TestLoadDataNaNNormalization(unittest.TestCase):
    """pd.read_csv가 만든 NaN이 load_data를 거치면 None이 되는지 직접 확인."""

    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_missing_cells_become_python_none(self):
        write_csv(
            os.path.join(self.tmp_dir, "participants.csv"),
            [{"anonymousId": "p1", "group": "EXP", "installDate": "2026-01-01"}],
            ["anonymousId", "group", "installDate"],
        )
        write_csv(
            os.path.join(self.tmp_dir, "video_events.csv"),
            [
                {
                    "anonymousId": "p1",
                    "group": "EXP",
                    "periodIndex": 1,
                    "categoryId": "",  # 빈 셀 -> pandas가 NaN으로 읽음
                    "durationSeconds": "",
                    "watchedSeconds": "",
                }
            ],
            [
                "anonymousId",
                "group",
                "periodIndex",
                "categoryId",
                "durationSeconds",
                "watchedSeconds",
            ],
        )
        write_csv(
            os.path.join(self.tmp_dir, "survey_responses.csv"),
            [],
            ["anonymousId", "group", "construct", "timepoint", "item", "response"],
        )

        _, video_events, _ = load_data(self.tmp_dir)
        row = video_events.iloc[0]
        self.assertIsNone(row["watchedSeconds"])
        self.assertIsNone(row["durationSeconds"])
        self.assertIsNone(row["categoryId"])


class TestComputePeriodDiversityWithMissingFields(unittest.TestCase):
    """load_data가 정규화한 None이 실제로 프로덕션과 동일한 판정으로 이어지는지 확인."""

    def test_missing_watched_seconds_is_conservatively_valid_like_production(self):
        # watchedSeconds가 없으면(계측 실패) isValidWatch가 true를 반환하는 프로덕션
        # 규칙과 동일해야 한다 — NaN이면 모든 비교가 False가 돼 반대로(무효) 판정된다.
        video_events = pd.DataFrame(
            [
                {
                    "anonymousId": "p1",
                    "group": "EXP",
                    "periodIndex": 1,
                    "categoryId": 10,
                    "durationSeconds": 600,
                    "watchedSeconds": None,
                }
            ]
        )
        result = compute_period_diversity(video_events)
        self.assertEqual(result.iloc[0]["validVideoCount"], 1)

    def test_missing_category_id_excluded_from_distribution_like_production(self):
        # categoryId가 없는 행은 calculateDistribution(JS)이 제외하는 것과 동일하게
        # 제외돼야 한다 — NaN이면 `is not None`을 통과해 분포에 잘못 섞여 들어간다.
        # pandas는 숫자·None이 섞인 컬럼을 DataFrame 생성 시점에 곧바로 float64로 바꿔
        # None을 NaN으로 흡수해버린다(리스트-of-dict 생성자 자체의 타입 추론). 그 뒤
        # astype(object)만 해서는 그 NaN이 다시 None으로 돌아오지 않는다 — load_data가
        # 실제로 쓰는 것과 동일하게 astype(object).where(notna(), None)까지 해야 진짜
        # 파이썬 None이 들어간, 프로덕션에서 재현하려는 그 상태가 된다.
        video_events = pd.DataFrame(
            [
                {
                    "anonymousId": "p1",
                    "group": "EXP",
                    "periodIndex": 1,
                    "categoryId": 10,
                    "durationSeconds": 600,
                    "watchedSeconds": 60,
                },
                {
                    "anonymousId": "p1",
                    "group": "EXP",
                    "periodIndex": 1,
                    "categoryId": None,
                    "durationSeconds": 600,
                    "watchedSeconds": 60,
                },
            ]
        )
        video_events["categoryId"] = (
            video_events["categoryId"]
            .astype(object)
            .where(video_events["categoryId"].notna(), None)
        )
        self.assertIsNone(video_events.iloc[1]["categoryId"])  # 재현 전제 자체를 확인
        result = compute_period_diversity(video_events)
        # categoryId가 없는 행이 제외돼 유효한 카테고리 1종류(10)만 남으면 entropy는 0이다.
        self.assertEqual(result.iloc[0]["entropy"], 0)


class TestSyntheticSixWeekSchedule(unittest.TestCase):
    """합성 일정은 본 연구와 같은 6주(기준선 2주)이고, 실험군 효과는 개입 주에만 들어간다."""

    def test_events_cover_six_weeks_and_first_two_are_baseline(self):
        rng = np.random.default_rng(0)
        events = make_video_events(rng, make_participants(rng), "effect")
        self.assertEqual(sorted(events["periodIndex"].unique()), [1, 2, 3, 4, 5, 6])
        self.assertTrue(((events["periodIndex"] <= 2) == (events["isBaseline"] == 1)).all())

    def test_exp_moves_toward_uniform_only_in_intervention_weeks(self):
        for period in (1, 2):
            np.testing.assert_array_equal(
                category_weights("effect", "EXP", period), BASELINE_CATEGORY_WEIGHTS
            )
        np.testing.assert_allclose(
            category_weights("effect", "EXP", 3),
            0.5 * BASELINE_CATEGORY_WEIGHTS + 0.5 * UNIFORM_CATEGORY_WEIGHTS,
        )
        np.testing.assert_allclose(
            category_weights("effect", "EXP", 6),
            0.15 * BASELINE_CATEGORY_WEIGHTS + 0.85 * UNIFORM_CATEGORY_WEIGHTS,
        )
        # 개입 주가 지날수록 균등 분포에 더 가까워진다
        distances = [
            np.abs(category_weights("effect", "EXP", p) - UNIFORM_CATEGORY_WEIGHTS).sum()
            for p in range(3, 7)
        ]
        self.assertTrue(all(a > b for a, b in zip(distances, distances[1:])))

    def test_con_and_null_scenario_never_move(self):
        for period in range(1, 7):
            np.testing.assert_array_equal(
                category_weights("effect", "CON", period), BASELINE_CATEGORY_WEIGHTS
            )
            np.testing.assert_array_equal(
                category_weights("null", "EXP", period), BASELINE_CATEGORY_WEIGHTS
            )


def _event(anon_id, group, period, category_id, watched_seconds, duration_seconds=600):
    return {
        "anonymousId": anon_id,
        "group": group,
        "periodIndex": period,
        "categoryId": category_id,
        "durationSeconds": duration_seconds,
        "watchedSeconds": watched_seconds,
    }


class TestWeeklyReport(unittest.TestCase):
    """합성 주 단위 리포트가 서버 반출과 같은 틀·같은 결측 규칙을 따르는지 확인."""

    GENERATED_AT = "2026-03-01T00:00:00.000Z"

    def setUp(self):
        self.participants = pd.DataFrame(
            [
                {"anonymousId": "SYN-EXP-01", "group": "EXP", "installDate": "2026-01-01"},
                {"anonymousId": "SYN-CON-01", "group": "CON", "installDate": "2026-01-01"},
            ]
        )
        # dtype=object라야 None이 NaN으로 바뀌지 않는다(load_data를 거친 상태와 같다)
        self.events = pd.DataFrame(
            [
                _event("SYN-EXP-01", "EXP", 1, 10, 300),
                _event("SYN-EXP-01", "EXP", 1, 20, 300),
                # 2주: 기록 없음
                _event("SYN-EXP-01", "EXP", 3, None, 300),  # 유효하지만 카테고리 없음
                _event("SYN-EXP-01", "EXP", 4, 10, 2),  # 오클릭(유효 아님)
                _event("SYN-EXP-01", "EXP", 5, 10, 300),
                _event("SYN-EXP-01", "EXP", 6, 20, 300),
            ],
            dtype=object,
        )
        self.report = make_weekly_report(self.participants, self.events, self.GENERATED_AT)

    def _rows(self, anon_id):
        return [r for r in self.report["rows"] if r["participant"] == anon_id]

    def test_header_has_export_fields_and_six_week_schedule(self):
        self.assertEqual(
            list(self.report),
            [
                "generatedAt",
                "groups",
                "totalDays",
                "daysPerPeriod",
                "baselineDays",
                "preInstallExcludedRecords",
                "participants",
                "rows",
            ],
        )
        self.assertEqual(self.report["generatedAt"], self.GENERATED_AT)
        self.assertEqual(self.report["groups"], ["EXP", "CON"])
        self.assertEqual(
            (
                self.report["totalDays"],
                self.report["daysPerPeriod"],
                self.report["baselineDays"],
                self.report["preInstallExcludedRecords"],
            ),
            (42, 7, 14, 0),
        )

    def test_every_participant_has_six_week_rows_even_without_records(self):
        con = self._rows("SYN-CON-01")
        self.assertEqual([r["periodIndex"] for r in con], [1, 2, 3, 4, 5, 6])
        self.assertEqual([r["isBaseline"] for r in con], [1, 1, 0, 0, 0, 0])
        for r in con:
            self.assertEqual((r["validCount"], r["entropy"], r["weightedEntropy"]), (0, None, None))
        self.assertEqual(
            list(con[0]),
            [
                "participant",
                "groupCode",
                "cohort",
                "periodIndex",
                "periodStart",
                "periodEnd",
                "isBaseline",
                "validCount",
                "entropy",
                "weightedEntropy",
            ],
        )

    def test_week_dates_and_cohort_follow_install_date(self):
        rows = self._rows("SYN-EXP-01")
        self.assertEqual((rows[0]["periodStart"], rows[0]["periodEnd"]), ("2026-01-01", "2026-01-07"))
        self.assertEqual((rows[5]["periodStart"], rows[5]["periodEnd"]), ("2026-02-05", "2026-02-11"))
        # 2026-01-01은 목요일이라 그 주 월요일이 코호트다
        self.assertEqual({r["cohort"] for r in rows}, {"2025-12-29"})

    def test_week_values_follow_export_null_rules(self):
        rows = self._rows("SYN-EXP-01")
        values = [(r["validCount"], r["entropy"], r["weightedEntropy"]) for r in rows]
        self.assertEqual(
            values,
            [
                (2, 1.0, 1.0),  # 두 카테고리 같은 시청 시간
                (0, None, None),  # 기록 없음
                (1, None, None),  # 유효 시청은 세지만 카테고리가 없으면 엔트로피 없음
                (0, None, None),  # 오클릭만 있음
                (1, 0.0, 0.0),  # 한 카테고리는 0이지 결측이 아니다
                (1, 0.0, 0.0),
            ],
        )

    def test_participant_summary_counts_scored_weeks_and_delay_by_group(self):
        exp, con = self.report["participants"]
        self.assertEqual(
            exp,
            {
                "participant": "SYN-EXP-01",
                "groupCode": "EXP",
                "cohort": "2025-12-29",
                "deviceCount": 1,
                "baselineScoredPeriods": 1,
                "interventionScoredPeriods": 2,
                "delayContaminated": False,
                "delayContaminatedDays": 0,
            },
        )
        self.assertEqual(
            (
                con["baselineScoredPeriods"],
                con["interventionScoredPeriods"],
                con["delayContaminated"],
                con["delayContaminatedDays"],
            ),
            (0, 0, None, None),
        )

    def test_generated_report_is_plain_json(self):
        # numpy 값이 섞이면 json이 실패한다
        rng = np.random.default_rng(0)
        participants = make_participants(rng)
        report = make_weekly_report(
            participants, make_video_events(rng, participants, "effect"), self.GENERATED_AT
        )
        self.assertEqual(json.loads(json.dumps(report, allow_nan=False)), report)
        self.assertEqual(len(report["rows"]), len(participants) * 6)


def _period_frame(n_periods, missing=()):
    rows = []
    for i, group in enumerate(["EXP"] * 3 + ["CON"] * 3):
        anon_id = f"p{i}"
        for period in range(1, n_periods + 1):
            value = 1 + 0.1 * period + 0.03 * i + 0.02 * ((i * period) % 3)
            rows.append(
                {
                    "anonymousId": anon_id,
                    "group": group,
                    "periodIndex": period,
                    "weightedEntropy": None if (anon_id, period) in missing else value,
                }
            )
    return pd.DataFrame(rows)


class TestEntropyTrendCompleteCase(unittest.TestCase):
    """완전 사례는 데이터에 있는 기간 수를 모두 가진 참여자다."""

    def _within_dfs(self, aov):
        row = aov[aov["Source"] == "periodIndex"].iloc[0]
        return int(row["DF1"]), int(row["DF2"])

    def test_six_weeks_excludes_only_participant_with_a_missing_week(self):
        aov, excluded = entropy_trend_mixed_anova(
            _period_frame(6, missing={("p1", 4)}), "weightedEntropy"
        )
        self.assertEqual(excluded, 1)
        # 6수준, 남은 5명(2집단): DF1 = 5, DF2 = (5 - 2) * 5
        self.assertEqual(self._within_dfs(aov), (5, 15))

    def test_three_periods_still_use_all_complete_participants(self):
        aov, excluded = entropy_trend_mixed_anova(_period_frame(3), "weightedEntropy")
        self.assertEqual(excluded, 0)
        self.assertEqual(self._within_dfs(aov), (2, 8))


class TestPeriodAxisLabel(unittest.TestCase):
    def _events(self, n_periods, baseline_periods):
        return pd.DataFrame(
            [
                {"periodIndex": p, "isBaseline": 1 if p <= baseline_periods else 0}
                for p in range(1, n_periods + 1)
            ]
        )

    def test_six_weeks_two_baseline(self):
        self.assertEqual(period_axis_label(self._events(6, 2)), "기간(1-2=베이스라인, 3-6=개입)")

    def test_three_periods_one_baseline_keeps_previous_label(self):
        self.assertEqual(period_axis_label(self._events(3, 1)), "기간(1=베이스라인, 2-3=개입)")

    def test_without_baseline_column(self):
        self.assertEqual(period_axis_label(pd.DataFrame({"periodIndex": [1, 2]})), "기간")


class TestLoadWeeklyReport(unittest.TestCase):
    """합성 리포트(평문)와 서버가 암호화한 반출 봉투를 모두 읽는다."""

    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp()
        with open(PLAIN_FIXTURE, encoding="utf-8") as f:
            self.plain = json.load(f)
        with open(ENCRYPTED_FIXTURE, encoding="utf-8") as f:
            self.box = json.load(f)

    def tearDown(self):
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _write(self, data):
        path = os.path.join(self.tmp_dir, "report.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)
        return path

    def test_reads_plain_report(self):
        self.assertEqual(load_weekly_report(PLAIN_FIXTURE), self.plain)

    def test_decrypts_envelope_made_by_server(self):
        self.assertEqual(load_weekly_report(ENCRYPTED_FIXTURE, FIXTURE_KEY), self.plain)

    def test_wrong_key_fails(self):
        with self.assertRaisesRegex(ValueError, "키가 틀렸거나"):
            load_weekly_report(ENCRYPTED_FIXTURE, "wrong-key")

    def test_changed_ciphertext_fails(self):
        raw = bytearray(base64.b64decode(self.box["ciphertext"]))
        raw[0] ^= 1
        box = {**self.box, "ciphertext": base64.b64encode(bytes(raw)).decode()}
        with self.assertRaisesRegex(ValueError, "키가 틀렸거나"):
            load_weekly_report(self._write(box), FIXTURE_KEY)

    def test_envelope_without_key_fails(self):
        with self.assertRaisesRegex(ValueError, "키가 필요"):
            load_weekly_report(ENCRYPTED_FIXTURE)

    def test_unknown_envelope_format_fails(self):
        for box in (
            {**self.box, "format": "other-format"},
            {**self.box, "kdf": {**self.box["kdf"], "name": "pbkdf2"}},
            {**self.box, "cipher": "aes-128-gcm"},
        ):
            with self.assertRaisesRegex(ValueError, "형식이 아닙니다"):
                load_weekly_report(self._write(box), FIXTURE_KEY)

    def test_report_without_rows_fails(self):
        with self.assertRaisesRegex(ValueError, "rows가 없습니다"):
            load_weekly_report(self._write({"participants": []}))


TRUE_INTERACTION = 0.4
TRUE_INTERVENTION = 0.05
PARTICIPANT_SD = 0.3


def _known_effect_rows(interaction, seed=0, n_per_group=40, missing=()):
    """효과를 아는 참여자×주 행. 참여자 절편 SD 0.3, 주 잡음 SD 0.1, 6주 중 1~2주 기준선."""
    rng = np.random.default_rng(seed)
    rows = []
    for group in ("EXP", "CON"):
        for i in range(n_per_group):
            participant = f"{group}-{i}"
            intercept = rng.normal(0, PARTICIPANT_SD)
            for week in range(1, 7):
                intervention = 0 if week <= 2 else 1
                value = (
                    2.3
                    + intercept
                    + TRUE_INTERVENTION * intervention
                    + interaction * (group == "EXP") * intervention
                    + rng.normal(0, 0.1)
                )
                rows.append(
                    {
                        "participant": participant,
                        "groupCode": group,
                        "periodIndex": week,
                        "isBaseline": 1 - intervention,
                        "weightedEntropy": None if (participant, week) in missing else value,
                    }
                )
    return rows


def _term(result, term):
    return result["fixedEffects"].set_index("term").loc[term]


class TestWeeklyLmm(unittest.TestCase):
    """주 단위 선형혼합모형이 아는 효과를 되찾고, 빠진 주는 그 주만 뺀다."""

    def assertCovers(self, ci_low, ci_high, value):
        self.assertLessEqual(ci_low, value)
        self.assertGreaterEqual(ci_high, value)

    def test_recovers_known_interaction(self):
        result = weekly_lmm(_known_effect_rows(TRUE_INTERACTION))
        inter = result["interaction"]
        self.assertCovers(inter["ciLow"], inter["ciHigh"], TRUE_INTERACTION)
        self.assertLess(abs(inter["coef"] - TRUE_INTERACTION), 0.05)
        self.assertLess(inter["p"], 1e-6)
        intervention = _term(result, "intervention")
        self.assertCovers(intervention["ciLow"], intervention["ciHigh"], TRUE_INTERVENTION)
        # 참여자 무선효과가 개인차(분산 0.09)를 잡아야 잔차에는 주 잡음(분산 0.01)만 남는다
        self.assertTrue(0.045 < result["participantVariance"] < 0.18)
        self.assertTrue(0.007 < result["residualVariance"] < 0.014)
        self.assertEqual(
            list(result["fixedEffects"]["term"]),
            ["Intercept", "exp", "intervention", "exp:intervention"],
        )
        self.assertTrue(result["converged"])
        self.assertEqual((result["participants"], result["weeks"]), (80, 480))

    def test_zero_interaction_is_not_found(self):
        inter = weekly_lmm(_known_effect_rows(0.0))["interaction"]
        self.assertCovers(inter["ciLow"], inter["ciHigh"], 0.0)

    def test_participants_with_missing_weeks_stay_and_only_those_weeks_drop(self):
        missing = {("EXP-0", 4), ("CON-1", 1), ("CON-1", 2)}
        missing |= {("EXP-2", week) for week in range(1, 7)}
        result = weekly_lmm(_known_effect_rows(TRUE_INTERACTION, missing=missing))
        # 기준선 두 주가 다 빠진 CON-1도 개입 주로 남는다. 모든 주가 빠진 EXP-2만 없다
        self.assertEqual(result["participants"], 79)
        self.assertEqual(result["participantsWithoutScore"], 1)
        self.assertEqual((result["weeks"], result["droppedWeeks"]), (471, 9))
        inter = result["interaction"]
        self.assertCovers(inter["ciLow"], inter["ciHigh"], TRUE_INTERACTION)

    def test_other_value_column_and_group_codes(self):
        rows = [
            {
                **r,
                "groupCode": "TEST-" + r["groupCode"],
                "entropy": r["weightedEntropy"],
                "weightedEntropy": None,
            }
            for r in _known_effect_rows(TRUE_INTERACTION)
        ]
        result = weekly_lmm(rows, value_col="entropy", exp_group="TEST-EXP", con_group="TEST-CON")
        expected = weekly_lmm(_known_effect_rows(TRUE_INTERACTION))
        self.assertAlmostEqual(result["interaction"]["coef"], expected["interaction"]["coef"])

    def test_rejects_other_or_missing_groups(self):
        rows = _known_effect_rows(TRUE_INTERACTION)
        with self.assertRaisesRegex(ValueError, "둘이어야"):
            weekly_lmm(rows + [{**rows[0], "groupCode": "TEST-EXP"}])
        with self.assertRaisesRegex(ValueError, "둘이어야"):
            weekly_lmm([r for r in rows if r["groupCode"] == "EXP"])


class TestWeeklyLmmOnSyntheticReport(unittest.TestCase):
    """생성기 리포트를 파일로 쓰고 읽어 주 분석까지. effect는 실험군 쪽 효과, null은 효과 없음."""

    def _lmm_from_report_file(self, scenario):
        rng = np.random.default_rng(42)
        participants = make_participants(rng)
        report = make_weekly_report(
            participants, make_video_events(rng, participants, scenario), "2026-03-01T00:00:00.000Z"
        )
        tmp_dir = tempfile.mkdtemp()
        try:
            path = os.path.join(tmp_dir, "weekly_report.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(report, f)
            return weekly_lmm(load_weekly_report(path)["rows"])
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    def test_effect_scenario_finds_positive_interaction(self):
        inter = self._lmm_from_report_file("effect")["interaction"]
        self.assertGreater(inter["ciLow"], 0)
        self.assertLess(inter["p"], 0.05)

    def test_null_scenario_interval_contains_zero(self):
        inter = self._lmm_from_report_file("null")["interaction"]
        self.assertLessEqual(inter["ciLow"], 0)
        self.assertGreaterEqual(inter["ciHigh"], 0)


def _b64(raw):
    return base64.b64encode(raw).decode()


def _encrypt_like_server(report, key):
    """서버 encryptExport와 같은 봉투. 서버와 맞는지는 fixtures 봉투 테스트가 확인한다."""
    salt, iv = os.urandom(16), os.urandom(12)
    derived = Scrypt(salt=salt, length=32, n=2**14, r=8, p=1).derive(key.encode("utf-8"))
    sealed = AESGCM(derived).encrypt(iv, json.dumps(report).encode("utf-8"), None)
    return {
        "format": "viewlens-weekly-diversity-v1",
        "kdf": {"name": "scrypt", "N": 2**14, "r": 8, "p": 1, "salt": _b64(salt)},
        "cipher": "aes-256-gcm",
        "iv": _b64(iv),
        "tag": _b64(sealed[-16:]),
        "ciphertext": _b64(sealed[:-16]),
    }


class TestMainCommandLine(unittest.TestCase):
    """명령줄: 주 분석을 맨 앞에 쓰고, 서버 반출로 돌리면 집계 결과만 남긴다."""

    KEY = "rehearsal-key"
    AGGREGATE_FILES = {"report.md", "weekly_lmm.csv", "entropy_trend_anova.csv", "fig2_entropy_trend.png"}

    @classmethod
    def setUpClass(cls):
        cls.tmp_dir = tempfile.mkdtemp()
        cls.data_dir = os.path.join(cls.tmp_dir, "data")
        here = os.path.dirname(os.path.abspath(__file__))
        subprocess.run(
            [
                sys.executable,
                os.path.join(here, "generate_synthetic_data.py"),
                "--scenario",
                "effect",
                "--seed",
                "42",
                "--out-dir",
                cls.data_dir,
            ],
            check=True,
            capture_output=True,
        )
        with open(os.path.join(cls.data_dir, "weekly_report.json"), encoding="utf-8") as f:
            cls.report = json.load(f)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp_dir, ignore_errors=True)

    def _out_dir(self, name):
        return os.path.join(self.tmp_dir, self._testMethodName, name)

    def _write_json(self, data, name):
        path = os.path.join(self.tmp_dir, f"{self._testMethodName}-{name}")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)
        return path

    def test_synthetic_folder_report_puts_weekly_lmm_first(self):
        out_dir = self._out_dir("out")
        argv = ["--scenario", "effect", "--data-dir", self.data_dir, "--out-dir", out_dir]
        self.assertEqual(run_analysis.main(argv), 0)
        with open(os.path.join(out_dir, "report.md"), encoding="utf-8") as f:
            headings = [line for line in f.read().splitlines() if line.startswith("## ")]
        self.assertEqual([h.split(".")[0] for h in headings], [f"## {n}" for n in range(1, 9)])
        self.assertIn("[1차 가설(시청 다양성) — 주 분석] 주 단위 선형혼합모형", headings[0])
        self.assertIn("weightedEntropy", headings[0])
        self.assertIn("[보조 분석] 집단×주 혼합분산분석", headings[3])
        self.assertIn("[2차 가설(편향 자각)", headings[6])
        self.assertEqual(
            set(os.listdir(out_dir)),
            self.AGGREGATE_FILES
            | {
                "fig1_survey_means.png",
                "period_diversity.csv",
                "confirmatory_ttest.csv",
                "exploratory_mixed_anova.csv",
            },
        )
        lmm = pd.read_csv(os.path.join(out_dir, "weekly_lmm.csv")).set_index(["value", "term"])
        for value_col in ("weightedEntropy", "entropy"):
            expected = weekly_lmm(self.report["rows"], value_col)["interaction"]["coef"]
            self.assertAlmostEqual(
                lmm.loc[(value_col, "exp:intervention"), "coef"], expected, places=4
            )
            self.assertGreater(lmm.loc[(value_col, "exp:intervention"), "ciLow"], 0)
        aux = pd.read_csv(os.path.join(out_dir, "entropy_trend_anova.csv")).set_index(
            ["value", "Source"]
        )
        weekly = run_analysis.weekly_frame(self.report)
        for value_col in ("weightedEntropy", "entropy"):
            expected = entropy_trend_mixed_anova(weekly, value_col)[0].set_index("Source")
            self.assertAlmostEqual(
                aux.loc[(value_col, "Interaction"), "F"], expected.loc["Interaction", "F"]
            )

    def test_encrypted_export_writes_only_aggregates(self):
        path = self._write_json(_encrypt_like_server(self.report, self.KEY), "export.json.enc")
        out_dir = self._out_dir("out")
        with mock.patch.dict(os.environ, {"DB_ENCRYPTION_KEY": self.KEY}):
            self.assertEqual(run_analysis.main(["--weekly-report", path, "--out-dir", out_dir]), 0)
        self.assertEqual(set(os.listdir(out_dir)), self.AGGREGATE_FILES)
        ids = {row["participant"] for row in self.report["rows"]}
        for name in ("report.md", "weekly_lmm.csv", "entropy_trend_anova.csv"):
            with open(os.path.join(out_dir, name), encoding="utf-8") as f:
                text = f.read()
            self.assertFalse([i for i in ids if i in text], name)
        with open(os.path.join(out_dir, "report.md"), encoding="utf-8") as f:
            report_text = f.read()
        self.assertTrue(report_text.startswith("# 주 단위 분석 결과"))
        self.assertIn("참여자 70명, 주 행 420개", report_text)
        self.assertNotIn("## 6.", report_text)

    def test_encrypted_export_without_key_writes_nothing(self):
        path = self._write_json(_encrypt_like_server(self.report, self.KEY), "export.json.enc")
        out_dir = self._out_dir("out")
        with mock.patch.dict(os.environ):
            os.environ.pop("DB_ENCRYPTION_KEY", None)
            self.assertEqual(run_analysis.main(["--weekly-report", path, "--out-dir", out_dir]), 1)
        self.assertFalse(os.path.exists(out_dir))

    def test_group_codes_follow_groups_option(self):
        rows = [
            {**row, "groupCode": "TEST-" + row["groupCode"]} for row in self.report["rows"]
        ]
        path = self._write_json({**self.report, "rows": rows}, "test-groups.json")
        wrong_out = self._out_dir("wrong")
        self.assertEqual(run_analysis.main(["--weekly-report", path, "--out-dir", wrong_out]), 1)
        self.assertFalse(os.path.exists(wrong_out))
        out_dir = self._out_dir("out")
        argv = ["--weekly-report", path, "--groups", "TEST-EXP", "TEST-CON", "--out-dir", out_dir]
        self.assertEqual(run_analysis.main(argv), 0)
        self.assertEqual(set(os.listdir(out_dir)), self.AGGREGATE_FILES)

    def test_needs_data_dir_or_weekly_report(self):
        with mock.patch("sys.stderr"), self.assertRaises(SystemExit):
            run_analysis.main(["--out-dir", self._out_dir("out")])


if __name__ == "__main__":
    unittest.main()
