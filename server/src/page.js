'use strict';

// 网管操作网页（单页，原生 JS，3 秒自动刷新）。
// 新增：保存周期调整、按证书的“已保存累计 / 待保存”分列、批次写盘状态、
// 以及“重启前未保存次数可能丢失”的常驻提示。

function renderPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>巡检终端证书管理台</title>
<style>
  :root { color-scheme: light; }
  body { font-family: system-ui, "PingFang SC", "Microsoft YaHei", sans-serif; margin: 0; background: #f4f6f8; color: #1f2933; }
  header { background: #1f3a5f; color: #fff; padding: 14px 24px; }
  header h1 { font-size: 18px; margin: 0; }
  header .sub { font-size: 12px; opacity: .8; margin-top: 4px; }
  main { max-width: 1080px; margin: 20px auto; padding: 0 16px; }
  section { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px 20px; margin-bottom: 16px; }
  h2 { font-size: 15px; margin: 0 0 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #edf2f7; vertical-align: middle; }
  th { color: #64748b; font-weight: 600; white-space: nowrap; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
  .num { font-variant-numeric: tabular-nums; font-weight: 600; text-align: right; }
  .tag { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; white-space: nowrap; }
  .tag.ok { background: #dcfce7; color: #166534; }
  .tag.bad { background: #fee2e2; color: #991b1b; }
  .tag.warn { background: #fef9c3; color: #854d0e; }
  .tag.info { background: #dbeafe; color: #1e40af; }
  button { background: #b91c1c; color: #fff; border: 0; border-radius: 6px; padding: 5px 12px; font-size: 13px; cursor: pointer; }
  button:hover { background: #991b1b; }
  button:disabled { background: #cbd5e1; cursor: default; }
  button.secondary { background: #1f3a5f; }
  button.secondary:hover { background: #16304f; }
  input { padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 13px; }
  input[type=number] { width: 92px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .empty { color: #94a3b8; font-size: 13px; padding: 6px 0; }
  #toast { position: fixed; top: 14px; right: 14px; padding: 10px 14px; border-radius: 8px; font-size: 13px; display: none; box-shadow: 0 4px 14px rgba(0,0,0,.15); max-width: 420px; }
  #toast.ok { background: #166534; color: #fff; }
  #toast.err { background: #991b1b; color: #fff; }
  .meta { color: #64748b; font-size: 12px; }
  .banner { background: #fffbeb; border: 1px solid #fcd34d; color: #92400e; border-radius: 8px; padding: 9px 12px; font-size: 12.5px; line-height: 1.6; margin-bottom: 12px; }
  .statbar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; font-size: 12.5px; color: #475569; margin: 10px 0 4px; }
  .statbar .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: #94a3b8; margin-right: 5px; vertical-align: middle; }
  .statbar .dot.live { background: #d97706; animation: pulse 1s infinite; }
  .statbar .dot.err { background: #dc2626; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .3; } }
  .errtxt { color: #991b1b; }
  .oktxt { color: #166534; }
</style>
</head>
<body>
<header>
  <h1>巡检终端证书管理台</h1>
  <div class="sub">双向 TLS 接收端运行中 · 停用即时生效（按请求判定，复用连接同样拦截） · 拦截次数按证书与保存周期合并落盘 · <span id="clock"></span></div>
</header>
<main>
  <section>
    <h2>拦截统计（按证书合并保存）</h2>
    <div class="banner">
      计数规则：终端被停用后的每次拒收都在内存按证书累计；网管设定的保存周期到达后，各证书本周期增量合并为一个批次写入统计卷。
      <b>进程重启或异常退出时，“待保存”次数可能丢失</b>；已保存的累计数与停用状态在重启后自动恢复（含从旧版状态卷迁移的历史计数）。
    </div>
    <div class="row">
      <label class="meta" for="intervalSec">保存周期：</label>
      <input id="intervalSec" type="number" min="1" max="86400" step="1" value="5">
      <span class="meta">秒（1–86400，调整后立即生效并持久化）</span>
      <button class="secondary" onclick="applyInterval()">应用周期</button>
      <button class="secondary" onclick="flushNow(event)">立即保存当前批次</button>
      <span id="statsStatus" class="statbar"></span>
    </div>
    <div id="stats" style="margin-top:10px"></div>
  </section>

  <section>
    <h2>已知终端证书</h2>
    <div id="certs"></div>
  </section>

  <section>
    <h2>手动停用（按证书指纹）</h2>
    <div class="row">
      <input id="fp" class="mono" size="52" placeholder="SHA-256 指纹，如 3A:7F:...（共 32 字节）">
      <input id="reason" size="28" placeholder="停用原因（可选），如：终端退役">
      <button onclick="revokeManual()">停用该证书</button>
    </div>
  </section>

  <section>
    <h2>停用记录</h2>
    <div id="revocations"></div>
  </section>

  <section>
    <h2>尚未收尾的上传（已受理、待提交）</h2>
    <div id="pending"></div>
  </section>

  <section>
    <h2>最近上传</h2>
    <div id="recent"></div>
  </section>
</main>
<div id="toast"></div>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const shortFp = (fp) => fp ? esc(fp.split(':').slice(0, 4).join(':')) + '…' : '';
const fmtT = (t) => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '-';
const fmtClock = (t) => t ? new Date(t).toLocaleTimeString('zh-CN', { hour12: false }) : '-';

function toast(msg, ok) {
  const t = $('toast');
  t.textContent = msg;
  t.className = ok ? 'ok' : 'err';
  t.style.display = 'block';
  setTimeout(() => (t.style.display = 'none'), 3600);
}

async function revoke(fingerprint, reason) {
  const r = await fetch('/api/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fingerprint, reason }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok) { toast('已停用 ' + shortFp(fingerprint), true); refresh(); }
  else { toast('停用失败：' + (j.error || r.status), false); }
}

function revokeCert(fp, cn) {
  const reason = prompt('停用 ' + (cn || shortFp(fp)) + ' 的原因：', '终端退役');
  if (reason === null) return;
  revoke(fp, reason);
}

function revokeManual() {
  const fp = $('fp').value.trim().toUpperCase();
  if (!fp) return toast('请填写证书指纹', false);
  revoke(fp, $('reason').value.trim());
}

async function applyInterval() {
  const sec = Number($('intervalSec').value);
  if (!Number.isInteger(sec) || sec < 1 || sec > 86400) {
    return toast('保存周期需为 1–86400 之间的整数秒', false);
  }
  const r = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flushIntervalSeconds: sec }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok) {
    toast('保存周期已调整为 ' + sec + ' 秒', true);
    refresh();
  } else {
    toast('周期调整失败：' + (j.error || r.status), false);
  }
}

async function flushNow(ev) {
  const btn = ev && ev.target ? ev.target : null;
  if (btn) btn.disabled = true;
  try {
    const r = await fetch('/api/stats/flush', { method: 'POST' });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.ok) {
      const f = j.flush || {};
      toast(f.flushed ? ('已合并保存 ' + f.total + ' 次拦截（批次 ' + String(f.batchId || '').slice(0, 8) + '）') : '当前没有待保存计数', true);
      refresh();
    } else {
      toast('立即保存失败：' + ((j.flush && j.flush.error) || j.error || r.status), false);
      refresh();
    }
  } catch (e) {
    toast('立即保存异常：' + e.message, false);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderStatsBar(st) {
  const parts = [];
  let dotClass = 'dot';
  let stateText;
  if (st.lastError && st.consecutiveFailures > 0) {
    dotClass += ' err';
    stateText = '<span class="errtxt">写入失败 ×' + st.consecutiveFailures + '：' + esc(st.lastError) + '（失败批次已保留，恢复后自动补记）</span>';
  } else if (st.running) {
    dotClass += ' live';
    stateText = '正在合并写入批次…';
  } else {
    dotClass += '';
    stateText = '统计写入正常';
  }
  parts.push('<span><span class="' + dotClass + '"></span>' + stateText + '</span>');
  parts.push('<span>上次成功保存：<b>' + fmtClock(st.lastFlushAt) + '</b></span>');
  if (st.lastBatch) {
    parts.push('<span>最近批次：' + String(st.lastBatch.id).slice(0, 8) + '… 合并 <b>' + st.lastBatch.total + '</b> 次 / ' + st.lastBatch.items.length + ' 张证书 @ ' + fmtClock(st.lastBatch.at) + '</span>');
  }
  parts.push('<span>累计批次 ' + st.batchesFlushed + ' · 已保存合计 <b class="oktxt">' + st.totals.saved + '</b> · 待保存 <b style="color:#b45309">' + st.totals.pending + '</b></span>');
  if (st.migratedLegacy && st.migratedLegacy.length) {
    parts.push('<span class="tag info">已沿用旧卷累计：' + st.migratedLegacy.map((m) => esc(m.cn || m.fingerprint.slice(0, 12)) + '=' + m.count).join('，') + '</span>');
  } else if (st.restoredFromStatsFile) {
    parts.push('<span class="tag info">重启后已恢复统计卷</span>');
  }
  $('statsStatus').innerHTML = parts.join('');
}

function renderStats(st) {
  if (!st.certificates.length) return '<div class="empty">暂无证书统计（终端发起请求后在此出现）</div>';
  let html = '<table><tr><th>证书 CN</th><th>指纹</th><th>状态</th><th class="num">已保存累计</th><th class="num">待保存</th><th class="num">合计</th><th>最近保存</th><th>写入状态</th></tr>';
  html += st.certificates.map((c) => {
    const writeState = c.lastError
      ? '<span class="tag bad" title="' + esc(c.lastError) + '">写入失败待补记</span>'
      : (c.lastFlushAt ? '<span class="tag ok">已落盘 ×' + c.flushCount + '</span>' : '<span class="tag warn">尚未保存过</span>');
    return '<tr>' +
      '<td>' + esc(c.cn || '-') + '</td>' +
      '<td class="mono" title="' + esc(c.fingerprint) + '">' + shortFp(c.fingerprint) + '</td>' +
      '<td>' + (c.revoked ? '<span class="tag bad">已停用</span>' : '<span class="tag ok">正常</span>') + '</td>' +
      '<td class="num oktxt">' + c.savedCount + '</td>' +
      '<td class="num" style="color:#b45309">' + (c.pendingCount > 0 ? '<b>' + c.pendingCount + '</b>' : '0') + '</td>' +
      '<td class="num">' + c.totalCount + '</td>' +
      '<td class="meta">' + fmtT(c.lastFlushAt) + '</td>' +
      '<td>' + writeState + '</td>' +
    '</tr>';
  }).join('');
  html += '</table>';
  return html;
}

function renderCerts(list) {
  if (!list.length) return '<div class="empty">暂无终端接入记录（终端发起任意请求后在此出现，也可用上方手动停用）</div>';
  return '<table><tr><th>证书 CN</th><th>指纹（SHA-256）</th><th>首次接入</th><th>最近接入</th><th>状态</th><th class="num">已保存/待保存</th><th></th></tr>' +
    list.map((c) => '<tr>' +
      '<td>' + esc(c.cn || '-') + '</td>' +
      '<td class="mono" title="' + esc(c.fingerprint) + '">' + shortFp(c.fingerprint) + '</td>' +
      '<td>' + fmtT(c.firstSeen) + '</td><td>' + fmtT(c.lastSeen) + '</td>' +
      '<td>' + (c.revoked ? '<span class="tag bad">已停用</span>' : '<span class="tag ok">正常</span>') + '</td>' +
      '<td class="num meta">' + (c.savedCount || 0) + ' / ' + (c.pendingCount || 0) + '</td>' +
      '<td>' + (c.revoked ? '' : '<button onclick=\\'revokeCert("' + c.fingerprint + '", ' + JSON.stringify(c.cn || '') + ')\\'>停用</button>') + '</td>' +
    '</tr>').join('') + '</table>';
}

function renderRevocations(list) {
  if (!list.length) return '<div class="empty">暂无停用记录</div>';
  return '<table><tr><th>证书 CN</th><th>指纹</th><th>原因</th><th>停用时间</th><th>拦截次数（已保存 / 待保存）</th></tr>' +
    list.map((r) => '<tr>' +
      '<td>' + esc(r.cn || '（未知/未接入过）') + '</td>' +
      '<td class="mono" title="' + esc(r.fingerprint) + '">' + shortFp(r.fingerprint) + '</td>' +
      '<td>' + esc(r.reason || '-') + '</td>' +
      '<td>' + fmtT(r.revokedAt) + '</td>' +
      '<td><span class="tag ' + (r.rejectedCount > 0 ? 'bad' : 'warn') + '">合计 ' + r.rejectedCount + ' 次</span> ' +
        '<span class="meta">已保存 <b class="oktxt">' + (r.savedCount || 0) + '</b> · 待保存 <b style="color:#b45309">' + (r.pendingCount || 0) + '</b></span></td>' +
    '</tr>').join('') + '</table>';
}

function renderPending(list) {
  if (!list.length) return '<div class="empty">暂无待收尾上传</div>';
  return '<table><tr><th>上传 ID</th><th>终端 CN</th><th>大小</th><th>SHA-256</th><th>受理时间</th></tr>' +
    list.map((u) => '<tr>' +
      '<td class="mono">' + esc(u.id.slice(0, 8)) + '…</td>' +
      '<td>' + esc(u.cn || '-') + '</td>' +
      '<td>' + u.bytes + ' B</td>' +
      '<td class="mono" title="' + esc(u.sha256) + '">' + esc(u.sha256.slice(0, 12)) + '…</td>' +
      '<td>' + fmtT(u.createdAt) + '</td>' +
    '</tr>').join('') + '</table>';
}

function renderRecent(list) {
  if (!list.length) return '<div class="empty">暂无上传</div>';
  return '<table><tr><th>上传 ID</th><th>终端 CN</th><th>状态</th><th>受理时间</th><th>收尾时间</th><th>回执</th></tr>' +
    list.map((u) => '<tr>' +
      '<td class="mono">' + esc(u.id.slice(0, 8)) + '…</td>' +
      '<td>' + esc(u.cn || '-') + '</td>' +
      '<td>' + (u.status === 'finalized' ? '<span class="tag ok">已收尾</span>' : '<span class="tag warn">待收尾</span>') + '</td>' +
      '<td>' + fmtT(u.createdAt) + '</td>' +
      '<td>' + fmtT(u.finalizedAt) + '</td>' +
      '<td class="mono">' + (u.receipt ? esc(u.receipt.receiptId.slice(0, 8)) + '…' : '-') + '</td>' +
    '</tr>').join('') + '</table>';
}

async function refresh() {
  try {
    const r = await fetch('/api/state');
    const s = await r.json();
    renderStatsBar(s.stats);
    $('stats').innerHTML = renderStats(s.stats);
    $('certs').innerHTML = renderCerts(s.knownCerts);
    $('revocations').innerHTML = renderRevocations(s.revocations);
    $('pending').innerHTML = renderPending(s.pendingUploads);
    $('recent').innerHTML = renderRecent(s.recentUploads);
    const input = $('intervalSec');
    if (document.activeElement !== input) input.value = s.settings.flushIntervalSeconds;
    $('clock').textContent = '页面刷新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
  } catch (e) {
    $('clock').textContent = '状态获取失败：' + e.message;
  }
}
$('intervalSec').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyInterval(); });
refresh();
setInterval(refresh, 3000);
</script>
</body>
</html>`;
}

module.exports = { renderPage };
