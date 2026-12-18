# 서버 설정 사본

연구 서버를 다시 만들거나 옮길 때 쓰는 설정 사본이다. 원본은 서버에 있으므로 서버 설정을 바꾸면 이 폴더도 함께 고친다.

## 넣지 않는 것

- 비밀값: 배포 워크플로(`.github/workflows/deploy-server.yml`)가 GitHub Secrets로 `server/.env`를 만든다.
- 도메인과 서버 IP: 도메인 자리는 `example.com`으로 둔다.
- crontab 일정: `<일정>` 자리로 둔다. 실제 일정은 비공개 운영 문서와 Healthchecks Check 일정에 있다.

`server/test/deploy-config.test.js`는 이 폴더에 Healthchecks 핑 주소, API 키, IP 주소, 실제 도메인, crontab 일정이 들어오면 실패한다.

## 파일

| 파일                             | 서버 위치                                                       | 적용                                                                                            |
| -------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `ecosystem.config.cjs`           | PM2 프로세스 목록                                               | 처음 한 번 `pm2 start ~/youtube-bias-feedback/server/deploy/ecosystem.config.cjs` 뒤 `pm2 save` |
| `crontab.example`                | `ubuntu` 사용자 crontab                                         | `mkdir -p ~/db-backups` 뒤 `crontab -e`로 넣고 `<일정>`을 채운다                                |
| `nginx-noquery-log.conf.example` | `/etc/nginx/conf.d/noquery-log.conf`                            | `nginx.conf.example`보다 먼저 넣는다(사이트 설정이 이 형식 이름을 쓴다)                         |
| `nginx.conf.example`             | `/etc/nginx/sites-available/` 아래 파일과 `sites-enabled/` 링크 | `example.com`을 도메인으로 바꾼 뒤 `sudo nginx -t && sudo systemctl reload nginx`               |
| `datadog-agent-pm2.yaml`         | `/etc/datadog-agent/conf.d/pm2.d/conf.yaml`                     | `sudo systemctl restart datadog-agent`                                                          |

## 확인할 점

- **PM2:** 배포는 `pm2 restart youtube-bias-server`만 하므로 처음 등록한 실행 방식이 계속 쓰인다. 요청 제한 횟수와 오늘 리뷰 큐가 프로세스 메모리에 있어 fork 모드 하나로 둔다. 클러스터 모드로 등록하면 서버가 기동 검사(`server/startup-check.js`)에서 멈춘다. 재부팅 뒤에도 뜨게 하려면 `pm2 startup`이 출력하는 명령을 한 번 실행한다.
- **PM2 로그 정리:** `pm2 install pm2-logrotate` 뒤 `pm2 set pm2-logrotate:max_size 10M`, `pm2 set pm2-logrotate:retain 30`, `pm2 set pm2-logrotate:compress false`를 실행한다. `retain`은 날짜 수가 아니라 파일 수다.
- **Node:** Node 24를 nvm으로 설치하고 PM2·pnpm·래퍼 스크립트(`server/scripts/*-checked.sh`)가 그 node를 쓴다. crontab의 `node` 줄은 cron의 PATH에 있는 시스템 node(`/usr/bin/node`)를 부르므로 같은 주 버전으로 맞춘다.
- **crontab 로그 폴더:** 백업 두 줄은 `~/db-backups/backup.log`에 쓴다. 이 폴더가 없으면 cron이 로그 파일을 열지 못해 백업 래퍼(`server/scripts/backup-checked.sh`)를 실행하지 않고, 래퍼가 보내는 Healthchecks 핑도 가지 않아 Check 유예 시간이 지난 뒤에야 알림이 온다. 폴더는 `server/scripts/backup-db.js`가 실행돼야 생기므로 crontab을 넣기 전에 `mkdir -p ~/db-backups`로 만든다. 나머지 줄은 홈 폴더에 바로 쓴다.
- **nginx와 인증서:** 새 서버에는 인증서가 없으므로 `listen 443 ssl;`부터 `ssl_dhparam`까지 다섯 줄과 두 번째 `server` 블록을 빼고 `listen 80;`을 넣어 띄운 뒤 `sudo certbot --nginx -d <도메인>`을 실행한다. Certbot이 뺀 줄을 다시 넣는다. 자동 갱신은 certbot 패키지의 `certbot.timer`가 맡는다.
- **nginx 접근 로그:** 사이트 설정의 두 `server` 블록은 쿼리를 뺀 `noquery` 형식으로 기록한다. 참여 코드 확인 요청이 코드를 쿼리로 보내므로, 기본 형식(combined)으로 두면 코드가 접속 IP와 함께 접근 로그에 남는다. Referer 칸도 적지 않는다(`"-"`). 다른 페이지 주소와 그 쿼리를 담을 수 있어서다. 예를 들어 YouTube 페이지에서 보낸 기록 요청이면 브라우저 설정에 따라 영상 주소가 담긴다. `conf.d`는 nginx.conf에서 `sites-enabled`보다 먼저 읽힌다. 바꾼 뒤에는 reload하고 몇 초 지나, 다른 요청과 섞이지 않게 고유한 경로를 쿼리와 Referer를 붙여 부른다: `T=noquery-check-$(date +%s); curl -s -o /dev/null -H "Referer: https://example.com/r?ref=1" "https://<도메인>/$T?check=1"`(앱은 404를 준다). 그리고 `sudo grep "$T" /var/log/nginx/access.log`로 그 줄을 찾는다. 줄이 있고, 경로 뒤에 `?check=1`이 없고, Referer 칸이 `"-"`이면 된다. 줄이 없으면 요청이 nginx에 닿지 않은 것이라 확인한 것이 아니다. reload와 같은 순간의 요청은 이전 형식으로 적힐 수 있다. 인증서 갱신이 nginx 설정을 다시 읽으므로 `sudo certbot renew --dry-run`도 한 번 돌린다.
- **비밀 파일 권한:** `server/.env`(DB 키·토큰 비밀값)와 참여 코드 명단은 `600`으로 둔다. 배포는 `.env`에 쓰기 전에 `600`으로 만든다. 서버에서 명단 파일을 새로 만들면 직접 `chmod 600`을 한다.
- **요청 제한:** 앱은 `127.0.0.1:3000`만 열고, nginx가 붙이는 `X-Real-IP`로 요청한 곳을 구분한다(`server/middleware/rateLimiter.js`).
- **Datadog 로그:** 두 로그 파일에서 참여 코드와 경로 속 ID를 가린 뒤 보낸다. 익명 ID(무작위 UUID)는 참여자별 로그 조회에 쓰므로 가리지 않는다(처리방침의 Datadog 전송 항목). 로그 수집을 새로 설정하면서 이 규칙을 빼면 참여 코드가 그대로 나가므로 이 파일을 그대로 쓴다. 로그 파일 이름은 fork 모드 이름이라 클러스터 모드에서는 수집되지 않는다. Agent의 API 키는 이 파일이 아니라 Agent 기본 설정에 있다.
- **Datadog Agent의 파일 권한:** Agent 계정(`dd-agent`)은 `ubuntu` 그룹에 넣지 않는다. 그룹에 넣으면 홈 아래 그룹 권한 파일(`.env` 등)을 읽고, PM2 소켓과 저장소 파일에 쓸 수 있게 된다. PM2 로그 폴더와 파일은 누구나 읽을 수 있으므로, 홈 폴더(`750`)를 지나갈 권한만 ACL로 준다: `sudo apt-get install -y acl` 뒤 `sudo setfacl -m u:dd-agent:x /home/ubuntu`, 그리고 `sudo systemctl restart datadog-agent`. 이러면 홈 아래에서 누구나 읽을 수 있는 파일은 Agent도 읽으므로 비밀 파일 권한(`600`)을 먼저 맞춘다. 확인: `getfacl -p /home/ubuntu`에 `mask::r-x`(쓰기 권한이 있으면 SSH 키 로그인이 거부된다), `sudo -u dd-agent cat ~/youtube-bias-feedback/server/.env`는 거부, `sudo datadog-agent status`의 두 로그는 `Status: OK`, 새 SSH 창으로 로그인되는지 본다.
