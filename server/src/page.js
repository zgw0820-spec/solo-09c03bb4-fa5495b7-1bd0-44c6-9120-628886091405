'use strict';

// 网管操作网页（单页，原生 JS，3 秒自动刷新）。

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
  .tag { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; }
  .tag.ok { background: #dcfce7; color: #166534; }
  .tag.bad { background: #fee2e2; color: #991b1b; }
  .tag.warn { background: #fef9c3; color: #854d0e; }
  button { background: #b91c1c; color: #fff; border: 0; border-radius: 6px; padding: 5px 12px; font-size: 13px; cursor: pointer; }
  button:hover { background: #991b1b; }
  button:disabled { background: #cbd5e1; cursor: default; }
  input { padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 13px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .empty { color: #94a3b8; font-size: 13px; padding: 6px 0; }
  #toast { position: fixed; top: 14px; right: 14px; padding: 10px 14px; border-radius: 8px; font-size: 13px; display: none; box-shadow: 0 4px 14px rgba(0,0,0,.15); }
  #toast.ok { background: #166534; color: #fff; }
  #toast.err { background: #991b1b; color: #fff; }
  .meta { color: #64748b; font-size: 12px; }
</style>
</head>
<body>
<header>
  <h1>巡检终端证书管理台</h1>
  <div class="sub">双向 TLS 接收端运行中 · 停用即时生效（按请求判定，复用连接同样拦截） · <span id="clock"></span></div>
</header>
<main>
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

function toast(msg, ok) {
  const t = $('toast');
  t.textContent = msg;
  t.className = ok ? 'ok' : 'err';
  t.style.display = 'block';
  setTimeout(() => (t.style.display = 'none'), 3200);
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

function renderCerts(list) {
  if (!list.length) return '<div class="empty">暂无终端接入记录（终端发起任意请求后在此出现，也可用上方手动停用）</div>';
  return '<table><tr><th>证书 CN</th><th>指纹（SHA-256）</th><th>首次接入</th><th>最近接入</th><th>状态</th><th></th></tr>' +
    list.map((c) => '<tr>' +
      '<td>' + esc(c.cn || '-') + '</td>' +
      '<td class="mono" title="' + esc(c.fingerprint) + '">' + shortFp(c.fingerprint) + '</td>' +
      '<td>' + fmtT(c.firstSeen) + '</td><td>' + fmtT(c.lastSeen) + '</td>' +
      '<td>' + (c.revoked ? '<span class="tag bad">已停用</span>' : '<span class="tag ok">正常</span>') + '</td>' +
      '<td>' + (c.revoked ? '' : '<button onclick=\\'revokeCert("' + c.fingerprint + '", ' + JSON.stringify(c.cn || '') + ')\\'>停用</button>') + '</td>' +
    '</tr>').join('') + '</table>';
}

function renderRevocations(list) {
  if (!list.length) return '<div class="empty">暂无停用记录</div>';
  return '<table><tr><th>证书 CN</th><th>指纹</th><th>原因</th><th>停用时间</th><th>停用后拦截的新上传</th></tr>' +
    list.map((r) => '<tr>' +
      '<td>' + esc(r.cn || '（未知/未接入过）') + '</td>' +
      '<td class="mono" title="' + esc(r.fingerprint) + '">' + shortFp(r.fingerprint) + '</td>' +
      '<td>' + esc(r.reason || '-') + '</td>' +
      '<td>' + fmtT(r.revokedAt) + '</td>' +
      '<td><span class="tag ' + (r.rejectedCount > 0 ? 'bad' : 'warn') + '">' + r.rejectedCount + ' 次</span></td>' +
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
    $('certs').innerHTML = renderCerts(s.knownCerts);
    $('revocations').innerHTML = renderRevocations(s.revocations);
    $('pending').innerHTML = renderPending(s.pendingUploads);
    $('recent').innerHTML = renderRecent(s.recentUploads);
    $('clock').textContent = '页面刷新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
  } catch (e) {
    $('clock').textContent = '状态获取失败：' + e.message;
  }
}
refresh();
setInterval(refresh, 3000);
</script>
</body>
</html>`;
}

module.exports = { renderPage };
