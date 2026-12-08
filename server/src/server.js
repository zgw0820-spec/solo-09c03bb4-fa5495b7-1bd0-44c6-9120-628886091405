'use strict';

// 入口：同时拉起
//   1) 双向 TLS 接收端（默认 8443，校验 CA 签发的客户端证书）
//   2) 网管操作网页（默认 8080，HTTP）

const fs = require('fs');
const path = require('path');
const https = require('https');
const { Store } = require('./store');
const { handleMtlsRequest } = require('./mtls-api');
const { createAdminServer } = require('./admin');
const { sendJson } = require('./util');

const env = (k, d) => (process.env[k] !== undefined ? process.env[k] : d);
const MTLS_PORT = Number(env('MTLS_PORT', 8443));
const ADMIN_PORT = Number(env('ADMIN_PORT', 8080));
const CA_FILE = env('CA_FILE', './certs/ca.crt');
const SERVER_CERT_FILE = env('SERVER_CERT_FILE', './certs/server.crt');
const SERVER_KEY_FILE = env('SERVER_KEY_FILE', './certs/server.key');
const DATA_FILE = env('DATA_FILE', './data/state.json');
const STATS_FILE = env('STATS_FILE', path.join(path.dirname(DATA_FILE), 'rejection-stats.json'));
const STATS_FLUSH_INTERVAL_MS = Number(env('STATS_FLUSH_INTERVAL_MS', 5000));
const STATS_WRITE_SLOW_MS = Number(env('STATS_WRITE_SLOW_MS', 0) || 0);
const STATS_WRITE_FAIL = env('STATS_WRITE_FAIL', '') === '1';

const store = new Store(DATA_FILE, {
  statsFile: STATS_FILE,
  flushIntervalMs: STATS_FLUSH_INTERVAL_MS,
  fault:
    STATS_WRITE_SLOW_MS > 0 || STATS_WRITE_FAIL
      ? { slowMs: STATS_WRITE_SLOW_MS, failWrites: STATS_WRITE_FAIL }
      : null,
});

const tlsOptions = {
  key: fs.readFileSync(SERVER_KEY_FILE),
  cert: fs.readFileSync(SERVER_CERT_FILE),
  ca: fs.readFileSync(CA_FILE),
  requestCert: true,      // 要求客户端出示证书
  rejectUnauthorized: true, // 非本 CA 签发的证书在握手期直接拒绝
};

const mtlsServer = https.createServer(tlsOptions, (req, res) => {
  handleMtlsRequest(req, res, store).catch((err) => {
    console.error('[mtls] 请求处理异常:', err);
    if (!res.headersSent) sendJson(res, err.statusCode || 500, { error: err.message || 'internal error' });
  });
});
// 复用连接是本演示的核心场景，放宽 keep-alive 超时，避免长连接被过早回收
mtlsServer.keepAliveTimeout = 60_000;
mtlsServer.headersTimeout = 65_000;
mtlsServer.on('tlsClientError', (err) => {
  console.log('[mtls] TLS 握手失败（如对端无证书/证书不受信）:', err.message);
});

const adminServer = createAdminServer(store);

mtlsServer.listen(MTLS_PORT, () => {
  console.log(`[mtls] 双向 TLS 接收端监听 :${MTLS_PORT}（CA=${CA_FILE}）`);
});
adminServer.listen(ADMIN_PORT, () => {
  console.log(`[admin] 网管网页: http://localhost:${ADMIN_PORT}/`);
  console.log(`[stats] 拦截统计保存周期 ${store.settingsView().flushIntervalSeconds}s，统计文件 ${STATS_FILE}`);
});

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${sig}，正在退出...`);
  store.stopTimer();
  // 退出前尽力把内存中尚未保存的批次补写一次（最多等 2s；超时则按网页提示可能丢失）
  try {
    await Promise.race([
      store.flush(),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  } catch (err) {
    console.error('[stats] 退出前补写失败，未保存次数可能丢失:', err.message);
  }
  mtlsServer.close();
  adminServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
