'use strict';

// 样例巡检终端：持客户端证书，通过 keep-alive 复用同一条 HTTPS 连接，
// 周期性执行 上传(受理) → 收尾(提交) → 取回执。
// 日志打印对端看到的本地端口 localPort：端口不变即说明连接被复用。

const fs = require('fs');
const https = require('https');

const TERMINAL_NAME = process.env.TERMINAL_NAME || 'terminal-a';
const SERVER_URL = process.env.SERVER_URL || 'https://localhost:8443';
const CERT_FILE = process.env.CERT_FILE || `./certs/${TERMINAL_NAME}.crt`;
const KEY_FILE = process.env.KEY_FILE || `./certs/${TERMINAL_NAME}.key`;
const CA_FILE = process.env.CA_FILE || './certs/ca.crt';
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 3000);

const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 1, // 强制单连接，直观展示“同一连接连续上传”
  cert: fs.readFileSync(CERT_FILE),
  key: fs.readFileSync(KEY_FILE),
  ca: fs.readFileSync(CA_FILE),
});

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    let sock = null;
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port,
        path,
        method,
        agent,
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 忽略 */ }
          resolve({ status: res.statusCode, localPort: sock ? sock.localPort : undefined, json });
        });
      }
    );
    req.on('socket', (s) => { sock = s; }); // 复用连接时也会触发，拿到的是同一条 socket
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

const log = (msg) => console.log(`[${new Date().toISOString()}] [${TERMINAL_NAME}] ${msg}`);

let seq = 0;
let running = true;

async function cycle() {
  seq += 1;
  const n = seq;
  const payload = {
    kind: 'inspection-report',
    terminal: TERMINAL_NAME,
    seq: n,
    metrics: {
      checkpoint: 'CP-' + (1 + Math.floor(Math.random() * 8)),
      temperature: +(15 + Math.random() * 20).toFixed(1),
      humidity: +(30 + Math.random() * 60).toFixed(1),
      battery: +(60 + Math.random() * 40).toFixed(0),
    },
    ts: new Date().toISOString(),
  };
  try {
    const up = await call('POST', '/v1/uploads', payload);
    if (up.status !== 201) {
      log(`上传 #${n} 被拒绝: HTTP ${up.status} ${up.json.error || ''} (localPort=${up.localPort})`);
      return;
    }
    const id = up.json.uploadId;
    const fin = await call('POST', `/v1/uploads/${id}/finalize`);
    if (fin.status !== 200) {
      log(`上传 #${n} (${id.slice(0, 8)}…) 收尾失败: HTTP ${fin.status} ${fin.json.error || ''}`);
      return;
    }
    const rc = await call('GET', `/v1/uploads/${id}/receipt`);
    log(`上传 #${n} 完成: id=${id.slice(0, 8)}… 回执=${fin.json.receipt.receiptId.slice(0, 8)}… 取回执HTTP=${rc.status} (localPort=${up.localPort})`);
  } catch (err) {
    log(`上传 #${n} 异常: ${err.message}`);
  }
}

async function loop() {
  log(`启动，目标 ${SERVER_URL}，证书 ${CERT_FILE}，每 ${INTERVAL_MS}ms 上传一次（复用同一连接）`);
  while (running) {
    await cycle();
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }
}

process.on('SIGTERM', () => { running = false; });
process.on('SIGINT', () => { running = false; });
loop();
