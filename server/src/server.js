'use strict';

// 入口：同时拉起
//   1) 双向 TLS 接收端（默认 8443，校验 CA 签发的客户端证书）
//   2) 网管操作网页（默认 8080，HTTP）

const fs = require('fs');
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

const store = new Store(DATA_FILE);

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
});

function shutdown(sig) {
  console.log(`\n收到 ${sig}，正在退出...`);
  mtlsServer.close();
  adminServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
