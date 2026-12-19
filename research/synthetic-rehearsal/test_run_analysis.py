"""
코드리뷰 회귀: pd.read_csv()가 빈 셀을 NaN(float)으로 읽는데, metrics.py로 포팅한
프로덕션 로직은 파이썬 None만 결측으로 인식한다. load_data()가 이 경계에서 NaN을
None으로 정규화하는지, 그리고 그 결과로 compute_period_diversity가 실제
isValidWatch/calculateDistribution의 프로덕션 규칙(계측 실패 시 보수적으로 유효
처리, null 카테고리 제외)을 그대로 따르는지 확인한다.

합성 일정(6주, 기준선 2주)과 서버 주 단위 반출과 같은 틀의 합성 리포트, 기간 수를
데이터에서 읽는 혼합분산분석 완전 사례 판정도 함께 확인한다.

실행: python -m unittest test_run_analysis -v
"""

import json
import os
import shutil
import tempfile
import unittest

import numpy as np
import pandas as pd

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
    period_axis_label,
)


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


if __name__ == "__main__":
    unittest.main()
