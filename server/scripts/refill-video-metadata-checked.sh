#!/bin/bash
# 메타데이터 다시 채우기 cron 래퍼 — refill-video-metadata.js를 실행하고
# 성공/실패를 Healthchecks.io에 ping한다(데드맨스위치). today-reviews-checked.sh와 같은 구조.
#
# 사용: refill-video-metadata-checked.sh
# crontab 예(서버 타임존 Asia/Seoul). 오늘 리뷰 마감(00:30)과 기간 리뷰(04:00)가 채운 값을 쓰도록
# 둘보다 먼저 00:15에 실행한다. rsync 배포가 실행 비트를 보존한다고 가정하지 않도록 bash를 명시적으로 붙인다:
#   15 0 * * * bash /home/ubuntu/youtube-bias-feedback/server/scripts/refill-video-metadata-checked.sh >> /home/ubuntu/refill-video-metadata.log 2>&1

set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [ -f "$REPO_DIR/server/.env" ]; then
  set -a
  # shellcheck source=/dev/null
  . "$REPO_DIR/server/.env"
  set +a
fi
PING_URL="${VIDEO_METADATA_REFILL_PING_URL:-}"

# nvm으로 설치된 node를 cron(로그인 셸이 아님) 환경에서도 찾을 수 있게 한다.
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

cd "$REPO_DIR" || exit 1

echo "[$(date '+%Y-%m-%d %H:%M:%S')] refill-video-metadata 시작"
node server/scripts/refill-video-metadata.js
STATUS=$?

if [ -z "$PING_URL" ]; then
  echo "[refill-video-metadata-checked] ping URL이 없어 Healthchecks 알림을 건너뜁니다." >&2
elif [ "$STATUS" -eq 0 ]; then
  # 네트워크 오류로 무한 대기해 다음 cron까지 막지 않도록 타임아웃·재시도 횟수를 제한한다.
  curl -fsS -m 10 --retry 3 "$PING_URL" -o /dev/null
else
  curl -fsS -m 10 --retry 3 "$PING_URL/fail" -o /dev/null
fi

exit "$STATUS"
