# 제목 임베딩 다양성 지표 검증

영상 제목 임베딩으로 만든 클러스터 다양성이 카테고리 엔트로피를 보완하는지 1차 파일럿 데이터로 확인한 도구다.
운영 서버와 본 연구 분석은 이 폴더를 쓰지 않는다. 검증을 다시 돌릴 때만 쓴다.

## 설치

임베딩 패키지가 커서 워크스페이스에 넣지 않았다. 운영 서버에는 설치되지 않으므로 필요할 때 이 폴더에서 따로 설치한다.

```bash
cd research/title-embedding
pnpm install --ignore-workspace
```

## 실행 순서

저장소 맨 위에서 실행한다. 사용법은 각 파일 머리 주석에 있다.

| 순서 | 파일                                      | 하는 일                                    |
| ---- | ----------------------------------------- | ------------------------------------------ |
| 1    | `profile-first-pilot-data.js`             | 백업 DB의 데이터 규모 확인(읽기 전용)      |
| 2    | `sample-embedding-validation-sessions.js` | 골드스탠다드 세션 추출(읽기 전용)          |
| 3    | `export-gold-standard-titles.js`          | 평정용 제목 시트와 비공개 키 파일 분리     |
| 4    | `format-for-google-form.js`               | 평정 시트를 Google Forms용 문구로 변환     |
| 5    | `analyze-human-ratings.js`                | 평정자 간 일치도와 지표 상관               |
| 6    | `compute-embedding-cluster-diversity.js`  | 제목 임베딩, 클러스터링, 클러스터 엔트로피 |
| 7    | `compare-cluster-stability.js`            | 두 실행의 클러스터 재현성(ARI)             |
| 8    | `average-embedding-seeds.js`              | 시드별 결과 평균                           |
| 9    | `compare-diversity-metrics.js`            | 카테고리 엔트로피와의 순위상관             |

## 주의

- DB를 읽는 1~3번은 `server/.env`의 `DB_ENCRYPTION_KEY`를 쓴다.
- 결과는 `output/`에 저장된다. 영상 제목과 평정자 이름이 들어 있어 gitignore 대상이다. 커밋하지 않는다.
- 기존 평정(1차, 2026-09-08)을 다시 분석할 때는 1~3번을 다시 돌리지 않는다. 2번은 세션을 무작위로 뽑고, 3번은 세션 순서를 무작위로 섞어 평정 ID를 새로 매긴다. 4번 이후는 경로를 따로 주지 않으면 `output/`에서 가장 최근 파일을 고르므로(7번은 두 파일을 직접 지정한다), 다시 돌린 뒤에는 기존 응답이 다른 세션의 점수와 짝지어져 오류 없이 틀린 상관이 나온다.
- 기존 평정에 쓴 표본·키·시트·응답 CSV·임베딩 결과는 이미 `output/`에 있다(옛 `server/scripts/output/`에는 남아 있지 않다). 다시 분석할 때는 5번부터 돌린다.
- 새로 평정을 받으려면 지금 `output/`을 다른 폴더로 옮겨 둔 뒤 1번부터 돌린다.
