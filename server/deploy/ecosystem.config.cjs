// 처음 한 번 PM2에 등록할 때만 쓴다(사용법은 같은 폴더 README.md). 배포는 pm2 restart로 이 등록을 그대로 쓴다.
// 요청 제한 횟수와 오늘 리뷰 큐가 프로세스 메모리에 있어 fork 모드 하나로 둔다
module.exports = {
  apps: [
    {
      name: "youtube-bias-server",
      cwd: "/home/ubuntu/youtube-bias-feedback/server",
      script: "app.js",
      exec_mode: "fork",
      instances: 1,
    },
  ],
};
