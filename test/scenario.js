'use strict';

// 关键操作自测脚本（可直接在宿主机跑，也可由 compose 的 selftest 服务跑）。
//
// 场景：
//   1. 终端 A 在复用的同一连接上正常上传（基线）
//   2. 终端 A 再受理一笔上传 U1，但先不收尾
//   3. 网管停用 A 的证书，并把保存周期调长（便于确定性核对批次）
//   4. A 沿【同一条早已建立的连接】发新上传 → 必须 403（计数只进内存待保存）
//   5. A 收尾停用前已受理的 U1 → 必须成功，且能取回回执
//   6. 终端 B 照常上传收尾
//   7. 管理端状态：有停用记录（含实时拦截合计）、有待收尾列表
//   8. 保存周期 API 校验/调整；按证书的“已保存累计 / 待保存”批次合并核对
//   9. 管理页包含周期控件、分列统计与重启丢失提示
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

  // 停用后先把自动周期调长（1 小时），让本场景的批次核对不受定时器干扰
  const pause = await adminCall('POST', '/api/settings', { flushIntervalMs: 3600000 });
  check('自测前置：保存周期已临时调长以固定批次边界', pause.status === 200);

  // 4. 停用后：A 沿同一连接发新上传 → 403（连发两次）
  const upX1 = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('after-revoke-1'));
  const upX2 = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('after-revoke-2'));
  check('停用后新上传被拒绝 #1', upX1.status === 403 && upX1.json.error === 'certificate revoked',
    `HTTP ${upX1.status} localPort=${upX1.localPort} pending=${upX1.json.countedPending}`);
  check('停用后新上传被拒绝 #2', upX2.status === 403, `HTTP ${upX2.status} localPort=${upX2.localPort} pending=${upX2.json.countedPending}`);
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

  // 8. 管理端状态核对（此时周期已暂停，2 次拒收应仍在待保存）
  const st = await adminCall('GET', '/api/state');
  const rec = (st.json.revocations || []).find((r) => r.fingerprint === fpA);
  check('停用记录已展示（含原因）', !!rec && rec.reason.includes('终端退役'),
    rec ? `实时拦截合计=${rec.rejectedCount}（已存=${rec.savedCount} 待存=${rec.pendingCount}）` : '无记录');
  check('停用后拦截计数 ≥ 2（实时合计）', !!rec && rec.rejectedCount >= 2);
  check('周期暂停时两次拒收均在待保存（pending=2, saved=0）',
    !!rec && rec.pendingCount === 2 && rec.savedCount === 0,
    rec ? `saved=${rec.savedCount} pending=${rec.pendingCount}` : '无记录');
  const pendingIds = (st.json.pendingUploads || []).map((u) => u.id);
  check('待收尾列表包含 B 的未收尾上传', pendingIds.includes(upB2.json.uploadId));
  check('待收尾列表不含已收尾的 U1', !pendingIds.includes(u1));

  // 9. 保存周期设置 API：读取 / 校验 / 调整
  const settings0 = await adminCall('GET', '/api/settings');
  check('GET /api/settings 返回周期与合法范围',
    settings0.status === 200 && Number.isInteger(settings0.json.flushIntervalMs) &&
    settings0.json.minFlushIntervalMs === 1000 && settings0.json.maxFlushIntervalMs === 86400000,
    `当前=${settings0.json.flushIntervalMs}ms`);
  const bad0 = await adminCall('POST', '/api/settings', { flushIntervalSeconds: 0 });
  check('非法周期 0 秒 → 400', bad0.status === 400);
  const bad1 = await adminCall('POST', '/api/settings', { flushIntervalMs: 500 });
  check('过短周期 500ms → 400', bad1.status === 400);
  const bad2 = await adminCall('POST', '/api/settings', { flushIntervalSeconds: 99999 });
  check('过长周期 99999 秒 → 400', bad2.status === 400);
  const setOk = await adminCall('POST', '/api/settings', { flushIntervalSeconds: 2 });
  check('网管调整保存周期为 2 秒 → 200 且回显 2000ms',
    setOk.status === 200 && setOk.json.savedFlushIntervalMs === 2000);
  const settings1 = await adminCall('GET', '/api/settings');
  check('新周期已生效（GET 2000ms）', settings1.status === 200 && settings1.json.flushIntervalMs === 2000);
  // 重新调长，固定后续批次边界
  await adminCall('POST', '/api/settings', { flushIntervalMs: 3600000 });

  // 10. 手动合并保存：先把既有 2 次待保存落盘，取得干净基线
  const fl0 = await adminCall('POST', '/api/stats/flush');
  check('POST /api/stats/flush 手动保存成功', fl0.status === 200 && fl0.json.ok === true && fl0.json.flush.flushed === true,
    `批次合并 ${fl0.json.flush && fl0.json.flush.total} 次`);
  const st1 = await adminCall('GET', '/api/state');
  const row1 = (st1.json.stats.certificates || []).find((c) => c.fingerprint === fpA);
  check('首次合并后 A 待保存清零、已保存累计=2',
    !!row1 && row1.pendingCount === 0 && row1.savedCount === 2,
    row1 ? `saved=${row1.savedCount} pending=${row1.pendingCount}` : '无统计行');
  check('统计视图含全局批次状态（lastFlushAt/batchesFlushed/totals）',
    !!st1.json.stats && !!st1.json.stats.lastFlushAt && st1.json.stats.batchesFlushed >= 1 &&
    st1.json.stats.totals.saved >= 2);

  // 11. 周期内新到 3 次拒收：照常计数、不写盘
  const batchResps = [];
  for (let i = 0; i < 3; i += 1) {
    batchResps.push(await mtlsCall(agentA, 'POST', '/v1/uploads', payload(`batch3-${i}`)));
  }
  check('周期内 3 次拒收全部 403', batchResps.every((r) => r.status === 403));
  check('拒收响应回带本证书待保存序号（1/2/3）',
    batchResps[2].json.countedPending === 3, `last countedPending=${batchResps[2].json.countedPending}`);
  const st2 = await adminCall('GET', '/api/state');
  const row2 = (st2.json.stats.certificates || []).find((c) => c.fingerprint === fpA);
  check('保存窗口内新拦截照常累计：pending=3 且 saved 仍为 2',
    !!row2 && row2.pendingCount === 3 && row2.savedCount === 2,
    row2 ? `saved=${row2.savedCount} pending=${row2.pendingCount}` : '无统计行');

  // 12. 合并保存这一批 3 次：每次只计一次
  const fl1 = await adminCall('POST', '/api/stats/flush');
  check('批次合并写入 3 次增量',
    fl1.status === 200 && fl1.json.flush.flushed === true && fl1.json.flush.total === 3 &&
    fl1.json.flush.items.length === 1 && fl1.json.flush.items[0].fingerprint === fpA,
    `total=${fl1.json.flush && fl1.json.flush.total}`);
  const st3 = await adminCall('GET', '/api/state');
  const row3 = (st3.json.stats.certificates || []).find((c) => c.fingerprint === fpA);
  check('提交后已保存累计=5、待保存=0（2+3，无重复）',
    !!row3 && row3.savedCount === 5 && row3.pendingCount === 0,
    row3 ? `saved=${row3.savedCount} pending=${row3.pendingCount}` : '无统计行');

  // 13. 再一批 2 次 → 再合并 → 累计 7
  await mtlsCall(agentA, 'POST', '/v1/uploads', payload('batch2-0'));
  await mtlsCall(agentA, 'POST', '/v1/uploads', payload('batch2-1'));
  const fl2 = await adminCall('POST', '/api/stats/flush');
  const st4 = await adminCall('GET', '/api/state');
  const row4 = (st4.json.stats.certificates || []).find((c) => c.fingerprint === fpA);
  check('第二批 2 次合并后累计=7（按证书+周期合并且每次只计一次）',
    fl2.json.flush.total === 2 && !!row4 && row4.savedCount === 7 && row4.pendingCount === 0,
    `flushTotal=${fl2.json.flush.total} saved=${row4 && row4.savedCount}`);

  // 14. 管理页包含新功能要素
  const pageResp = await fetch(ADMIN_URL + '/');
  const pageHtml = await pageResp.text();
  check('管理页 HTTP 200 且含保存周期控件', pageResp.status === 200 && pageHtml.includes('保存周期') && pageHtml.includes('applyInterval'));
  check('管理页含“已保存累计/待保存”分列与重启丢失提示',
    pageHtml.includes('已保存累计') && pageHtml.includes('待保存') && pageHtml.includes('可能丢失'));

  // 恢复演示用默认周期（5s），避免自测为固定批次边界把周期调到 1h 后影响常驻演示
  const restore = await adminCall('POST', '/api/settings', { flushIntervalSeconds: 5 });
  check('自测结束恢复默认保存周期 5 秒', restore.status === 200 && restore.json.savedFlushIntervalMs === 5000);

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('自测执行异常:', err);
  process.exit(1);
});
