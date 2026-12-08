'use strict';

// 统计层专项自测（零第三方依赖，可单独运行：node test/stats-resilience.js；
// 也由 test/run-local.sh 在 scenario.js 之后调用，compose selftest 同样会跑）。
//
// 两部分：
//   A. 直接驱动 Store（临时目录 + 旧卷夹具）：
//      - 旧版 state.json 的停用状态与 rejectedCount 累计被沿用为 totalSaved
//      - 按证书合并批次；保存窗口内新到计数照常累计
//      - 写失败批次保留、恢复后补记，增量提交保证每次只计一次
//      - 重启后已保存统计恢复；未保存计数丢失（与网页提示一致）
//   B. 拉起真实 server（18443/18080，故障注入开关 STATS_FAULT_CONTROL=1）：
//      - 统计写盘持续失败时，A 的拒收照常 403、B 的受理/收尾/回执照常
//      - 慢写（1.5s）进行中并发跑 B 的完整业务，业务耗时不被统计写拖慢
//      - 故障恢复后滞留批次一次性补记，计数精确；重启服务后累计恢复

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const { Store } = require('../server/src/store');

const ROOT = path.join(__dirname, '..');
const CERT_DIR = process.env.CERT_DIR || path.join(ROOT, 'certs');
const HTTP_PORT = 18080;
const MTLS_PORT = 18443;
const ADMIN_BASE = `http://127.0.0.1:${HTTP_PORT}`;
const MTLS_BASE = `https://127.0.0.1:${MTLS_PORT}`;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function makeAgent(name) {
  return new https.Agent({
    keepAlive: true,
    maxSockets: 1,
    cert: fs.readFileSync(path.join(CERT_DIR, `${name}.crt`)),
    key: fs.readFileSync(path.join(CERT_DIR, `${name}.key`)),
    ca: fs.readFileSync(path.join(CERT_DIR, 'ca.crt')),
  });
}

function mtlsCall(agent, method, p, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(MTLS_BASE);
    const req = https.request(
      { hostname: u.hostname, port: u.port, path: p, method, agent, headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function adminCall(method, p, body) {
  const r = await fetch(ADMIN_BASE + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try { json = await r.json(); } catch { /* ignore */ }
  return { status: r.status, json };
}

async function waitHealth(timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${ADMIN_BASE}/healthz`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    if (Date.now() - t0 > timeoutMs) throw new Error('测试服务启动超时');
    await sleep(200);
  }
}

async function bFullCycle(agentB, tag) {
  const up = await mtlsCall(agentB, 'POST', '/v1/uploads', { kind: 'report', tag, ts: new Date().toISOString() });
  if (up.status !== 201) return { ok: false, up };
  const fin = await mtlsCall(agentB, 'POST', `/v1/uploads/${up.json.uploadId}/finalize`);
  const rc = await mtlsCall(agentB, 'GET', `/v1/uploads/${up.json.uploadId}/receipt`);
  return { ok: up.status === 201 && fin.status === 200 && rc.status === 200 && !!fin.json.receipt, up, fin, rc };
}

// ---------------- A. Store 层 ----------------

async function storeLevelTests() {
  console.log('\n--- A. Store：旧卷迁移 / 周期合并 / 失败补记 / 重启恢复 ---');
  const dir = tmpDir('mtls-stats-unit-');
  const legacy = readJson(path.join(__dirname, 'fixtures', 'legacy-state.json'));
  const fpA = Object.keys(legacy.revocations)[0]; // terminal-a，旧版 rejectedCount=2
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(legacy));
  const statsFile = path.join(dir, 'rejection-stats.json');

  const store = new Store(path.join(dir, 'state.json'), { statsFile, flushIntervalMs: 3600000 });

  check('旧卷停用状态沿用（A 仍判定为已停用）', store.isRevoked(fpA) === true, `fp=${fpA.slice(0, 17)}…`);
  check('旧卷累计 rejectedCount=2 迁移为已保存累计 totalSaved=2',
    store.stats.perCert[fpA] && store.stats.perCert[fpA].totalSaved === 2,
    `totalSaved=${store.stats.perCert[fpA] ? store.stats.perCert[fpA].totalSaved : '无'}`);
  check('迁移结果已写入统计卷 rejection-stats.json',
    fs.existsSync(statsFile) && readJson(statsFile).perCert[fpA].totalSaved === 2);

  // 一个合并周期内：A 新增 5、另一证书 C 新增 3
  for (let i = 0; i < 5; i += 1) store.recordRejection(fpA, 'terminal-a');
  const fpC = 'CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC:CC';
  for (let i = 0; i < 3; i += 1) store.recordRejection(fpC, 'cert-c');
  let view = store.statsView();
  const rowA0 = view.certificates.find((c) => c.fingerprint === fpA);
  const rowC0 = view.certificates.find((c) => c.fingerprint === fpC);
  check('计数只进内存：A 待保存=5、已保存仍=2', rowA0.pendingCount === 5 && rowA0.savedCount === 2,
    `saved=${rowA0.savedCount} pending=${rowA0.pendingCount}`);
  check('按证书分别累计：C 待保存=3', rowC0.pendingCount === 3 && rowC0.savedCount === 0);

  const r1 = await store.flush();
  check('首次合并批次成功（8 次 / 2 张证书）',
    r1.flushed === true && r1.total === 8 && r1.items.length === 2, `total=${r1.total}`);
  view = store.statsView();
  const rowA1 = view.certificates.find((c) => c.fingerprint === fpA);
  const rowC1 = view.certificates.find((c) => c.fingerprint === fpC);
  check('提交后 A 累计=7（旧 2+新 5）、待保存=0', rowA1.savedCount === 7 && rowA1.pendingCount === 0,
    `saved=${rowA1.savedCount}`);
  check('提交后 C 累计=3、待保存=0', rowC1.savedCount === 3 && rowC1.pendingCount === 0);
  const onDisk1 = readJson(statsFile);
  check('统计卷落盘内容与提交一致（A=7, C=3）',
    onDisk1.perCert[fpA].totalSaved === 7 && onDisk1.perCert[fpC].totalSaved === 3);

  // 保存窗口（慢写 250ms）期间新到 2 次：本批只捕获开批时的 4 次
  store.setFault({ slowMs: 250 });
  for (let i = 0; i < 4; i += 1) store.recordRejection(fpA, 'terminal-a');
  const flushP = store.flush();
  await sleep(80); // 批次已捕获、正在慢写
  for (let i = 0; i < 2; i += 1) store.recordRejection(fpA, 'terminal-a');
  const r2 = await flushP;
  check('慢写期间批次仍按开批边界合并（本批 A 增量=4）',
    r2.flushed === true && r2.items.find((i) => i.fingerprint === fpA).delta === 4,
    `batchTotal=${r2.total}`);
  const rowA2 = store.statsView().certificates.find((c) => c.fingerprint === fpA);
  check('写盘期间新到的 2 次保留为待保存（saved=11, pending=2）',
    rowA2.savedCount === 11 && rowA2.pendingCount === 2, `saved=${rowA2.savedCount} pending=${rowA2.pendingCount}`);
  const r2b = await store.flush();
  check('剩余 2 次进入下一批补记', r2b.flushed === true && r2b.total === 2);
  check('A 全程精确合计 13（2 迁移 + 5 + 4 + 2，无重复）',
    store.stats.perCert[fpA].totalSaved === 13 && store.stats.perCert[fpA].pending === 0 &&
    readJson(statsFile).perCert[fpA].totalSaved === 13);

  // 写失败：批次保留，恢复后补记且只计一次
  store.setFault({ failWrites: true });
  for (let i = 0; i < 3; i += 1) store.recordRejection(fpA, 'terminal-a');
  const r3 = await store.flush();
  check('写失败时批次返回失败且错误信息可见', r3.flushed === false && /injected/.test(r3.error || ''),
    r3.error);
  const rowA3 = store.statsView().certificates.find((c) => c.fingerprint === fpA);
  check('失败批次 3 次原样保留（pending=3，已保存仍=13）',
    rowA3.pendingCount === 3 && rowA3.savedCount === 13 && store.statsView().consecutiveFailures >= 1,
    `saved=${rowA3.savedCount} pending=${rowA3.pendingCount}`);
  check('失败不产生半截统计文件（卷上仍为 13）', readJson(statsFile).perCert[fpA].totalSaved === 13);
  store.setFault(null);
  const r4 = await store.flush();
  check('写入恢复后滞留批次补记成功（同一批 3 次）', r4.flushed === true && r4.total === 3);
  check('补记后 A 累计=16、待保存=0，且卷上=16（每次只计一次）',
    store.stats.perCert[fpA].totalSaved === 16 && store.stats.perCert[fpA].pending === 0 &&
    readJson(statsFile).perCert[fpA].totalSaved === 16);

  // 重启恢复 + 未保存丢失语义
  const reopened = new Store(path.join(dir, 'state.json'), { statsFile, flushIntervalMs: 3600000 });
  check('重启后已保存统计恢复（A=16）且停用状态仍在',
    reopened.stats.perCert[fpA].totalSaved === 16 && reopened.isRevoked(fpA) === true);
  for (let i = 0; i < 4; i += 1) reopened.recordRejection(fpA, 'terminal-a');
  const reopened2 = new Store(path.join(dir, 'state.json'), { statsFile, flushIntervalMs: 3600000 });
  check('重启前未保存的 4 次不恢复（与网页“可能丢失”提示一致；已保存 16 不受影响）',
    reopened2.stats.perCert[fpA].totalSaved === 16 && reopened2.stats.perCert[fpA].pending === 0);

  store.stopTimer();
  reopened.stopTimer();
  reopened2.stopTimer();
  return dir;
}

// ---------------- B. 真实 HTTP 服务 + 故障注入 ----------------

async function httpResilienceTests() {
  console.log('\n--- B. 真实服务：慢/失败统计写盘不影响终端业务 + 恢复补记 + 重启恢复 ---');
  const dir = tmpDir('mtls-stats-http-');
  const serverPath = path.join(ROOT, 'server', 'src', 'server.js');
  const env = {
    ...process.env,
    CA_FILE: path.join(CERT_DIR, 'ca.crt'),
    SERVER_CERT_FILE: path.join(CERT_DIR, 'server.crt'),
    SERVER_KEY_FILE: path.join(CERT_DIR, 'server.key'),
    DATA_FILE: path.join(dir, 'state.json'),
    STATS_FILE: path.join(dir, 'rejection-stats.json'),
    MTLS_PORT: String(MTLS_PORT),
    ADMIN_PORT: String(HTTP_PORT),
    STATS_FLUSH_INTERVAL_MS: '1000',
    STATS_FAULT_CONTROL: '1',
  };
  const logs = [];
  const srv = spawn(process.execPath, [serverPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const onLog = (chunk) => {
    const text = chunk.toString().trim();
    if (text) { logs.push(text); console.log(`  [srv] ${text}`); }
  };
  srv.stdout.on('data', onLog);
  srv.stderr.on('data', onLog);
  const exitPromise = new Promise((resolve) => srv.on('exit', (code) => resolve(code)));

  try {
    await waitHealth();
    check('故障注入测试服务启动（18080/18443）', true);

    const agentA = makeAgent('terminal-a');
    const agentB = makeAgent('terminal-b');

    const pingA = await mtlsCall(agentA, 'GET', '/v1/ping');
    check('A 证书可握手并取得指纹', pingA.status === 200 && !!pingA.json.fingerprint, `cn=${pingA.json.cn}`);
    const fpA = pingA.json.fingerprint;
    const rv = await adminCall('POST', '/api/revoke', { fingerprint: fpA, reason: '统计容错自测' });
    check('测试服务停用 A', rv.status === 200);

    // 先让 B 建立复用连接
    const warmB = await bFullCycle(agentB, 'warmup');
    check('故障前 B 完整业务正常（建连预热）', warmB.ok);

    // 开启“统计写失败”，A 连发 12 次拒收
    const faultOn = await adminCall('POST', '/api/test/stats-fault', { failWrites: true, slowMs: 0 });
    check('故障注入开关已开启（failWrites）', faultOn.status === 200 && faultOn.json.fault.failWrites === true);

    const tRej0 = Date.now();
    const codes = [];
    for (let i = 0; i < 12; i += 1) {
      const r = await mtlsCall(agentA, 'POST', '/v1/uploads', { kind: 'report', seq: i, ts: new Date().toISOString() });
      codes.push(r.status);
    }
    const rejectMs = Date.now() - tRej0;
    check('统计持续写失败期间，A 的 12 次拒收全部即时返回 403',
      codes.length === 12 && codes.every((c) => c === 403), `耗时 ${rejectMs}ms`);

    // 并发式验证 B 的受理/收尾/回执不受统计故障影响
    const tB0 = Date.now();
    const bUnderFail = await bFullCycle(agentB, 'under-stats-failure');
    const bFailMs = Date.now() - tB0;
    check('统计写失败时 B 的受理→收尾→回执照常',
      bUnderFail.ok && bUnderFail.up.status === 201 && bUnderFail.fin.status === 200 && bUnderFail.rc.status === 200,
      `B 全流程 ${bFailMs}ms`);

    await sleep(1700); // 等 1s 周期定时器至少尝试一次失败批次
    const stFail = await adminCall('GET', '/api/state');
    const rowFail = stFail.json.stats.certificates.find((c) => c.fingerprint === fpA);
    check('失败批次滞留：A 待保存=12、已保存=0，全局记录写入错误与连续失败',
      rowFail && rowFail.pendingCount === 12 && rowFail.savedCount === 0 &&
      !!stFail.json.stats.lastError && stFail.json.stats.consecutiveFailures >= 1,
      rowFail ? `pending=${rowFail.pendingCount} saved=${rowFail.savedCount} err=${stFail.json.stats.lastError}` : '无行');

    // 恢复写入但注入 1.5s 慢写：手动批次与 B 业务并发
    const faultSlow = await adminCall('POST', '/api/test/stats-fault', { failWrites: false, slowMs: 1500 });
    check('故障切换为“慢写 1.5s”并恢复可写', faultSlow.status === 200 && faultSlow.json.fault.slowMs === 1500);

    const tFlush0 = Date.now();
    const flushP = adminCall('POST', '/api/stats/flush').then((r) => ({ r, ms: Date.now() - tFlush0 }));
    await sleep(150); // 确保慢批次已在写入中
    const tB1 = Date.now();
    const bUnderSlow = await bFullCycle(agentB, 'under-slow-stats');
    const bSlowMs = Date.now() - tB1;
    const { r: flushRes, ms: flushMs } = await flushP;

    check('慢统计批次最终补记滞留的 12 次（flushed, total=12）',
      flushRes.status === 200 && flushRes.json.flush.flushed === true && flushRes.json.flush.total === 12,
      `flush=${flushRes.status} total=${flushRes.json.flush && flushRes.json.flush.total} 耗时 ${flushMs}ms`);
    check('慢写确实耗时约 1.5s（统计路径自身慢）', flushMs >= 1400, `flushMs=${flushMs}`);
    check('慢写期间 B 的完整业务照常且未被拖慢（<1.5s）',
      bUnderSlow.ok && bSlowMs < 1500, `B 全流程 ${bSlowMs}ms`);

    const stRecovered = await adminCall('GET', '/api/state');
    const rowRec = stRecovered.json.stats.certificates.find((c) => c.fingerprint === fpA);
    check('补记后 A 已保存累计=12、待保存=0、错误清除',
      rowRec && rowRec.savedCount === 12 && rowRec.pendingCount === 0 && stRecovered.json.stats.lastError === null,
      rowRec ? `saved=${rowRec.savedCount} pending=${rowRec.pendingCount}` : '无行');

    // 正常速度再记 3 次并保存
    await adminCall('POST', '/api/test/stats-fault', { failWrites: false, slowMs: 0 });
    for (let i = 0; i < 3; i += 1) {
      const r = await mtlsCall(agentA, 'POST', '/v1/uploads', { kind: 'report', seq: 100 + i });
      if (r.status !== 403) throw new Error(`预期 A 拒收 403，实际 ${r.status}`);
    }
    const fl3 = await adminCall('POST', '/api/stats/flush');
    check('恢复后新批次 3 次合并成功（累计 15）',
      fl3.json.flush.flushed === true && fl3.json.flush.total === 3);
    const st15 = await adminCall('GET', '/api/state');
    const row15 = st15.json.stats.certificates.find((c) => c.fingerprint === fpA);
    check('A 累计精确为 15（12 补记 + 3 新计数，无重复）',
      row15.savedCount === 15 && row15.pendingCount === 0, `saved=${row15.savedCount}`);

    // 重启服务（同一数据目录）：已保存统计与停用状态恢复
    srv.kill('SIGTERM');
    await exitPromise;
    await sleep(300);

    const srv2 = spawn(process.execPath, [serverPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const logs2 = [];
    srv2.stdout.on('data', (c) => { const t = c.toString().trim(); if (t) { logs2.push(t); console.log(`  [srv2] ${t}`); } });
    srv2.stderr.on('data', (c) => { const t = c.toString().trim(); if (t) { logs2.push(t); console.log(`  [srv2] ${t}`); } });
    const exit2 = new Promise((resolve) => srv2.on('exit', (code) => resolve(code)));
    try {
      await waitHealth();
      const stRestart = await adminCall('GET', '/api/state');
      const rowRestart = stRestart.json.stats.certificates.find((c) => c.fingerprint === fpA);
      check('重启后 A 已保存累计 15 恢复', !!rowRestart && rowRestart.savedCount === 15,
        rowRestart ? `saved=${rowRestart.savedCount}` : '无行');
      check('重启后 A 停用状态恢复（ping 仍 revoked）',
        (await mtlsCall(makeAgent('terminal-a'), 'GET', '/v1/ping')).json.revoked === true);
      check('重启后统计文件被识别（restoredFromStatsFile）', stRestart.json.stats.restoredFromStatsFile === true);
    } finally {
      srv2.kill('SIGTERM');
      await exit2;
    }
  } catch (err) {
    check('HTTP 容错测试无异常', false, err.stack || err.message);
    console.log(logs.join('\n'));
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
  } finally {
    try { srv.kill('SIGTERM'); } catch { /* ignore */ }
    await exitPromise.catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  console.log(`统计容错自测: CERT_DIR=${CERT_DIR}`);
  const unitDir = await storeLevelTests();
  try {
    await httpResilienceTests();
  } finally {
    fs.rmSync(unitDir, { recursive: true, force: true });
  }
  console.log(`\n统计测试结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('统计自测执行异常:', err);
  process.exit(1);
});
