const noticeMs = 5 * 60 * 1000;
const graceMs = 30 * 1000;
const checkMs = 30 * 1000;
const jst = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function createRestartSchedule({ onNotice, onRestart, notice = noticeMs, interval = checkMs, now = Date.now }) {
  let checkTimer;
  let restartTimer;
  let lastScheduledDate;

  function stop() {
    clearInterval(checkTimer);
    clearTimeout(restartTimer);
    restartTimer = undefined;
  }

  function configure(enabled, time) {
    stop();
    if (!enabled) return;

    const scheduleTime = time.padStart(5, "0");
    function check() {
      const [date, currentTime] = jst.format(now()).split(" ");
      if (currentTime !== scheduleTime || date === lastScheduledDate || restartTimer) return;

      lastScheduledDate = date;
      onNotice(currentTime);
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        onRestart();
      }, notice).unref();
    }
    check();
    checkTimer = setInterval(check, interval).unref();
  }

  return { configure, stop };
}

function trackServer(server, grace = graceMs) {
  const sockets = new Set();
  const requests = new WeakMap();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.prependListener("request", (request, response) => {
    const socket = request.socket;
    requests.set(socket, (requests.get(socket) ?? 0) + 1);
    response.once("finish", () => {
      const pending = requests.get(socket) - 1;
      requests.set(socket, pending);
      // HTTP keep-alive の待ち時間を待たず、最後のレスポンスを送り終えた接続を閉じる。
      if (!server.listening && pending === 0) socket.end();
    });
  });

  return () => new Promise((resolve, reject) => {
    let forced = false;
    const deadline = setTimeout(() => {
      forced = true;
      server.closeAllConnections();
      // TLS ハンドシェイク中など、HTTP として登録されていない接続も終了する。
      for (const socket of sockets) socket.destroy();
    }, grace);
    server.close((error) => {
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve(forced);
    });
  });
}

module.exports = { createRestartSchedule, trackServer, graceMs };
