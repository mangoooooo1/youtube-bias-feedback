# 합성 데이터 분석 리허설

지도교수 피드백("본 실험 전에 합성 데이터로 분석 전 과정을 리허설해보자")에 대응해 만든
검증 도구. **본실험 코드(extension/, server/ 프로덕션 파이프라인)는 전혀 건드리지
않는다.** 합성 데이터로 분석 전 과정을 연습하고, 같은 주 분석(주 단위 선형혼합모형)을
서버의 주 단위 반출(`server/scripts/export-weekly-diversity.js`, 암호화 파일)에도 돌릴 수
있다. 반출로 돌릴 때는 집계 결과(모형 표·집단 평균·그림)만 파일로 쓰고, 참여자 단위 값은
쓰지 않는다.

## 왜 Python인가

이 저장소의 프로덕션 코드(추출·서버)는 전부 Node.js지만, 이 리허설은 별도 디렉터리의
독립 실행 스크립트로 두고 Python(pandas/scipy/statsmodels/pingouin)을 썼다. 이유는
`docs/blog/연구방법론/IRB_IMPLEMENTATION_AUDIT.md` §13에 이미 적혀 있듯, 혼합분산분석·
Cronbach's alpha 같은 확증적 통계는 애초에 이 저장소가 아니라 "연구자 도구(R/Python 등)"
에서 실행될 것으로 예정돼 있었기 때문이다. 리허설을 실제 논문 분석에 쓸 도구로 해봐야
"어떤 분석 도구가 필요한지"(피드백 요청 사항 3)를 제대로 검증할 수 있어, 이 저장소의
기존 JS 스크립트 관례보다 실제 분석 도구를 그대로 시험해 보는 쪽을 택했다.

## 무엇을 재사용했는가

`metrics.py`는 `server/pipeline/category-diversity.js`의 `isValidWatch`·
`calculateDistribution`·`calculateWeightedDistribution`·`calculateEntropy`를 Python으로
옮긴 것이다(새 로직이 아니라 포팅). `test_metrics.py`가 옮길 때의 JS 테스트
(`category-diversity.test.js`)와 같은 입출력으로 대조 검증한다.

**합성 데이터 연습용이고, 서버 값과 같지 않다.** 서버는 그 뒤 엔트로피 반올림을 없앴고
(`metrics.py`는 소수 둘째 자리 반올림), 시청 시간을 영상 길이와 백그라운드 3시간 상한으로
자르고, 이어 본 기록을 한 시청으로 합친다(`server/pipeline/viewing-aggregate.js`). 그래서
실제 데이터의 다양성 값은 주 단위 반출의 값을 그대로 쓰고 `metrics.py`로 다시 계산하지
않는다. `run_analysis.py`의 다양성 분석은 합성 데이터에서도 주 단위 리포트의 값만 쓴다.

## 사용법

```bash
cd research/synthetic-rehearsal  # 아래 경로는 모두 이 디렉터리 기준 상대 경로다

python -m pip install -r requirements.txt

# 1) 합성 데이터 생성 (두 시나리오)
python generate_synthetic_data.py --scenario effect --seed 42 --out-dir output/effect
python generate_synthetic_data.py --scenario null   --seed 42 --out-dir output/null

# 2) 분석 실행 (주 분석 선형혼합모형 → 보조 지표·보조 혼합분산분석 → 설문 분석 → 표/그림)
python run_analysis.py --scenario effect --data-dir output/effect --out-dir output/effect
python run_analysis.py --scenario null   --data-dir output/null   --out-dir output/null

# 3) 검증 (CI와 같은 명령)
python -m unittest test_metrics test_run_analysis -v
```

생성기는 시나리오 폴더에 `participants.csv`·`video_events.csv`·`survey_responses.csv`와
서버 주 단위 반출과 같은 틀의 `weekly_report.json`(평문)을 만든다. 분석은 `report.md`(표),
`weekly_lmm.csv`(주 단위 선형혼합모형 고정효과), `entropy_trend_anova.csv`(보조 혼합분산분석),
`fig1_survey_means.png`, `fig2_entropy_trend.png`, 그리고 설문 분석 단계의 CSV를 만든다.
`output/`는 100% 재현 가능한 산출물이라 `.gitignore`로 커밋 대상에서 제외했다 — 필요하면
위 명령으로 즉시 재생성된다.

### 서버 주 단위 반출로 주 분석 돌리기

서버에서 `server/scripts/export-weekly-diversity.js`가 만든 암호화 파일을 받아, 서버와 같은
DB 키를 `DB_ENCRYPTION_KEY` 환경변수로 주고 `--weekly-report`로 넘긴다. 키가 없거나
틀리면 아무 파일도 만들지 않고 멈춘다.

```bash
DB_ENCRYPTION_KEY=... python run_analysis.py --weekly-report <반출 파일> --out-dir <출력 폴더>
# 테스트 집단으로 반출했다면 --groups TEST-EXP TEST-CON
```

이때는 다양성 절(1~5절)만 돌리고 `report.md`·`weekly_lmm.csv`·`entropy_trend_anova.csv`·
`fig2_entropy_trend.png`만 쓴다. 모두 집계 결과이고 참여자 단위 값은 쓰지 않는다(반출
사본은 암호화된 채로 두기 위함). 출력 폴더는 저장소 밖이나 `output/` 아래에 둔다.

반출을 푸는 데 `cryptography`를 쓴다(`requirements.txt`에 고정). 서버 `decryptExport`와
같은 방식(scrypt → AES-256-GCM)이고, 서버로 암호화한 `fixtures/weekly_report_encrypted.json`을
테스트가 풀어 맞는지 확인한다.

## 리포트 순서

가설 번호는 승인 연구계획서(ver 20261030) 기준이다.

- 1절: [1차 가설(시청 다양성) — 주 분석] 참여자×주 weightedEntropy 선형혼합모형. 고정효과는
  집단·개입기·집단×개입기, 무선효과는 참여자 절편(REML). 점수 없는 주는 그 주만 빠진다.
- 2절: [보조 지표] 같은 모형을 entropy(영상 개수 기준)로
- 3절: 주별 다양성 지표 기술통계(집단 평균)
- 4~5절: [보조 분석] 집단×주 혼합분산분석(완전 사례만)
- 6~8절(합성 데이터 폴더가 있을 때만): 신뢰도, [2차 가설(편향 자각)] 사후 단일측정
  t검정, [탐색적] 2×2 혼합분산분석

## 설계

- 실험군 35명 / 대조군 35명 (N=70)
- 본 연구 일정과 같은 6주(주 7일): 기준선 1~2주 + 개입 3~6주. 처음 리허설은 피드백 원문대로
  베이스라인 1주 + 개입 2주였고, 2026-12-20에 본 연구 일정으로 바꿨다.
- 시청 로그(video_events 스키마: categoryId·watchedSeconds·durationSeconds) + 사전/사후
  설문(6개 구성개념: BA·PD·AMCA·SRIS·SoAS·BI)

## 두 시나리오

- `effect`: 개입 주(3~6주) 실험군의 시청 카테고리가 점차 균등해짐(엔트로피 상승) + 설문 중
  BA(편향 자각)·PD(지각된 다양성) 두 구성개념만 실험군 사후 점수 상승(d≈0.5, IRB §8
  문헌 기반 잠정 효과크기 기준). 나머지 4개 구성개념과 대조군은 변화 없음 — 분석이
  "진짜 있는 효과만" 집어내는지(특이도)까지 함께 확인하기 위함.
- `null`: 모든 구성개념·모든 시점·양 집단 모두 변화 없음(잡음만 존재).

## 발견 사항

`findings.md` 참고 — 로그 스키마 갭, 설문-분석 연결 이슈, 필요 도구, 그리고 이번 리허설
실행 과정에서 드러난 연구설계상 결정 필요 사항(사전/사후 설문 vs 현재 확정된 사후 1회
측정 설계의 충돌)을 정리했다.

## 한계 (이 리허설이 하지 않는 것)

- 합성 데이터의 효과크기·문항 로딩·오차분산은 전부 임의로 정한 값이다. 실제 파일럿
  데이터의 신뢰도·분산 구조를 반영하지 않았다 — "파이프라인이 굴러가는지"를 보는 용도지,
  검정력(power) 분석 대체가 아니다.
- 다중비교 보정(Bonferroni/FDR)을 적용하지 않았다 — 의도적으로 그대로 둬서, 보정 없이
  6개 구성개념을 검정하면 어떤 문제가 생기는지 실제로 보여주는 사례로 남겼다(findings.md
  참고).
- 그림은 초안 수준이다(Y축 범위·오차막대 없음). 실제 논문 Results에는 신뢰구간·변화량
  시각화 등으로 다듬어야 한다.
- 합성 시청 로그에는 사람마다 다른 성향이 없어(참여자×주를 같은 분포에서 따로 뽑음) 참여자
  분산이 0에 가깝고, 선형혼합모형이 "MLE may be on the boundary" 경고를 낸다. 참여자
  무선효과가 개인차를 잡는지는 테스트(`test_run_analysis.py`의 효과를 아는 데이터)에서 따로
  확인한다.
- 선형혼합모형은 주 분석 한 가지만 돌린다. 반출에 함께 있는 민감도 조건별 값(`noWatchCap`
  등)이나 지연 오염·코호트를 넣은 모형은 아직 돌리지 않는다.
