'use strict';

// 关键操作自测脚本（可直接在宿主机跑，也可由 compose 的 selftest 服务跑）。
//
// 场景：
//   1. 终端 A 在复用的同一连接上正常上传（基线）
//   2. 终端 A 再受理一笔上传 U1，但先不收尾
//   3. 网管停用 A 的证书
//   4. A 沿【同一条早已建立的连接】发新上传 → 必须 403
//   5. A 收尾停用前已受理的 U1 → 必须成功，且能取回回执
//   6. 终端 B 照常上传收尾 → 必须成功
//   7. 管理端状态：有停用记录（含拦截计数）、有待收尾列表
//
// 退出码：0 = 全部通过；1 = 有失败项。

const fs = require('fs');
const https = require('https');

const SERVER_URL = process.env.SERVER_URL || 'https://localhost:8443';
const ADMIN_URL = process.env.ADMIN_URL || 'http://127.0.0.1:8080';
const CERT_DIR = process.env.CERT_DIR || './certs';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function makeAgent(name) {
  return new https.Agent({
    keepAlive: true,
    maxSockets: 1,
    cert: fs.readFileSync(`${CERT_DIR}/${name}.crt`),
    key: fs.readFileSync(`${CERT_DIR}/${name}.key`),
    ca: fs.readFileSync(`${CERT_DIR}/ca.crt`),
  });
}

function mtlsCall(agent, method, path, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    let sock = null;
    const req = https.request(
      { hostname: u.hostname, port: u.port, path, method, agent, headers: { 'content-type': 'application/json' } },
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

async function adminCall(method, path, body) {
  const r = await fetch(ADMIN_URL + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try { json = await r.json(); } catch { /* 忽略 */ }
  return { status: r.status, json };
}

const payload = (tag) => ({ kind: 'inspection-report', tag, ts: new Date().toISOString() });

async function main() {
  console.log(`自测目标: mTLS=${SERVER_URL} admin=${ADMIN_URL} certs=${CERT_DIR}\n`);

  // 0. 服务可达
  const hz = await adminCall('GET', '/healthz');
  check('管理端健康检查', hz.status === 200 && hz.json.ok === true);

  const agentA = makeAgent('terminal-a');
  const agentB = makeAgent('terminal-b');

  // 1. 终端 A 基线：ping + 完整一轮上传
  const ping1 = await mtlsCall(agentA, 'GET', '/v1/ping');
  check('A ping 成功且未停用', ping1.status === 200 && ping1.json.revoked === false,
    `cn=${ping1.json.cn} localPort=${ping1.localPort}`);
  const fpA = ping1.json.fingerprint;
  const portA = ping1.localPort;

  const up0 = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('baseline'));
  const fin0 = up0.status === 201 ? await mtlsCall(agentA, 'POST', `/v1/uploads/${up0.json.uploadId}/finalize`) : { status: 0 };
  check('A 基线上传+收尾成功', up0.status === 201 && fin0.status === 200 && !!fin0.json.receipt,
    `localPort=${up0.localPort}`);

  // 2. A 再受理一笔 U1，暂不收尾
  const up1 = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('accepted-before-revoke'));
  check('A 的上传 U1 已受理（待收尾）', up1.status === 201 && !!up1.json.uploadId);
  const u1 = up1.json.uploadId;

  // 3. 网管停用 A 的证书
  const rv = await adminCall('POST', '/api/revoke', { fingerprint: fpA, reason: '终端退役（自测）' });
  check('网管停用 A 证书', rv.status === 200 || rv.status === 409, `HTTP ${rv.status}`);

  const ping2 = await mtlsCall(agentA, 'GET', '/v1/ping');
  check('停用后 A 的 TLS 层仍正常（ping 通、标记已停用）',
    ping2.status === 200 && ping2.json.revoked === true, `localPort=${ping2.localPort}`);

  // 4. 停用后：A 沿同一连接发新上传 → 403（连发两次）
  const upX1 = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('after-revoke-1'));
  const upX2 = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('after-revoke-2'));
  check('停用后新上传被拒绝 #1', upX1.status === 403 && upX1.json.error === 'certificate revoked',
    `HTTP ${upX1.status} localPort=${upX1.localPort}`);
  check('停用后新上传被拒绝 #2', upX2.status === 403, `HTTP ${upX2.status} localPort=${upX2.localPort}`);
  check('全程复用同一条 TCP 连接（localPort 不变）',
    [ping1, up0, up1, ping2, upX1, upX2].every((r) => r.localPort === portA),
    `localPort=${portA}`);

  // 5. 停用前已受理的 U1 仍可收尾并取回回执
  const fin1 = await mtlsCall(agentA, 'POST', `/v1/uploads/${u1}/finalize`);
  check('停用前已受理的 U1 收尾成功', fin1.status === 200 && !!fin1.json.receipt,
    `receipt=${fin1.json.receipt ? fin1.json.receipt.receiptId.slice(0, 8) + '…' : '-'}`);
  const rc1 = await mtlsCall(agentA, 'GET', `/v1/uploads/${u1}/receipt`);
  check('U1 回执可取回', rc1.status === 200 && rc1.json.receipt && rc1.json.receipt.uploadId === u1);

  // 6. 终端 B 不受影响
  const upB = await mtlsCall(agentB, 'POST', '/v1/uploads', payload('terminal-b'));
  const finB = upB.status === 201 ? await mtlsCall(agentB, 'POST', `/v1/uploads/${upB.json.uploadId}/finalize`) : { status: 0 };
  check('终端 B 照常上传+收尾', upB.status === 201 && finB.status === 200);

  // 7. B 留一笔不收尾的上传，供网页“尚未收尾”展示
  const upB2 = await mtlsCall(agentB, 'POST', '/v1/uploads', payload('terminal-b-pending'));
  check('B 的新上传已受理（留作待收尾演示）', upB2.status === 201);

  // 8. 管理端状态核对
  const st = await adminCall('GET', '/api/state');
  const rec = (st.json.revocations || []).find((r) => r.fingerprint === fpA);
  check('停用记录已展示（含原因）', !!rec && rec.reason.includes('终端退役'),
    rec ? `拦截计数=${rec.rejectedCount}` : '无记录');
  check('停用后拦截计数 ≥ 2', !!rec && rec.rejectedCount >= 2);
  const pendingIds = (st.json.pendingUploads || []).map((u) => u.id);
  check('待收尾列表包含 B 的未收尾上传', pendingIds.includes(upB2.json.uploadId));
  check('待收尾列表不含已收尾的 U1', !pendingIds.includes(u1));

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('自测执行异常:', err);
  process.exit(1);
});
