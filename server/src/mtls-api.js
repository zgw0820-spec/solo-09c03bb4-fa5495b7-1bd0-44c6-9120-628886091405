'use strict';

// 双向 TLS 接收端（终端侧 API）。
//
// 关键点：TLS 握手只在连接建立时验证证书是否由 CA 签发；
// “证书是否已停用”必须在【每个请求】到达时重新判断——
// 这样即使终端复用早已建立的 HTTPS 连接，停用后的新上传照样被拒绝。
// 而“停用前已受理（accepted）的上传”允许继续收尾（finalize）并取回回执，
// 因此 finalize / receipt 路由【不做】停用检查，只校验上传归属同一证书。

const crypto = require('crypto');
const { sendJson, readBody } = require('./util');

async function handleMtlsRequest(req, res, store) {
  const url = new URL(req.url, 'https://localhost');
  const cert = req.socket.getPeerCertificate();
  if (!cert || !cert.fingerprint256) {
    return sendJson(res, 401, { error: 'client certificate required' });
  }
  const fp = cert.fingerprint256;
  const cn = (cert.subject && cert.subject.CN) || 'unknown';
  store.touchCert(fp, cn);

  // 连通性探测：不拦截，但会告知该证书是否已停用（便于演示对照）
  if (req.method === 'GET' && url.pathname === '/v1/ping') {
    return sendJson(res, 200, {
      ok: true,
      cn,
      fingerprint: fp,
      revoked: store.isRevoked(fp),
      now: new Date().toISOString(),
    });
  }

  // 新上传（受理）—— 停用检查在这里，按请求执行。
  // 拒收计数只做内存累加（按证书并入当前保存周期），不在这里写盘：
  // 统计的合并落盘由 Store 的周期批次负责，因此统计写盘慢/失败都不影响本响应。
  if (req.method === 'POST' && url.pathname === '/v1/uploads') {
    if (store.isRevoked(fp)) {
      const pending = store.recordRejection(fp, cn);
      return sendJson(res, 403, {
        error: 'certificate revoked',
        fingerprint: fp,
        countedPending: pending,
        hint: '该证书已被网管停用，新上传被拒绝（拦截次数按周期合并保存）',
      });
    }
    const raw = await readBody(req);
    let meta = {};
    try {
      meta = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      return sendJson(res, 400, { error: 'invalid JSON body' });
    }
    const id = crypto.randomUUID();
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    store.createUpload({
      id,
      fingerprint: fp,
      cn,
      kind: typeof meta.kind === 'string' ? meta.kind.slice(0, 64) : 'unknown',
      bytes: raw.length,
      sha256,
      status: 'accepted', // 已受理，待收尾
      createdAt: new Date().toISOString(),
      finalizedAt: null,
      receipt: null,
    });
    return sendJson(res, 201, { uploadId: id, status: 'accepted' });
  }

  // 收尾（提交）—— 停用前已受理的上传仍可完成；仅校验归属
  const mFinalize = url.pathname.match(/^\/v1\/uploads\/([0-9a-fA-F-]{36})\/finalize$/);
  if (req.method === 'POST' && mFinalize) {
    const u = store.getUpload(mFinalize[1]);
    if (!u) return sendJson(res, 404, { error: 'upload not found' });
    if (u.fingerprint !== fp) {
      return sendJson(res, 403, { error: 'upload belongs to a different certificate' });
    }
    if (u.status === 'finalized') {
      // 幂等：重复收尾直接返回原回执
      return sendJson(res, 200, { uploadId: u.id, status: 'finalized', receipt: u.receipt });
    }
    const issuedAt = new Date().toISOString();
    const receipt = {
      receiptId: crypto.randomUUID(),
      uploadId: u.id,
      sha256: u.sha256,
      bytes: u.bytes,
      issuedAt,
      // HMAC 签收，便于终端校验回执确实出自本接收端
      signature: crypto
        .createHmac('sha256', store.serverSecret())
        .update(`${u.id}.${u.sha256}.${issuedAt}`)
        .digest('hex'),
    };
    store.updateUpload(u.id, { status: 'finalized', finalizedAt: issuedAt, receipt });
    return sendJson(res, 200, { uploadId: u.id, status: 'finalized', receipt });
  }

  // 取回执 —— 同样不做停用检查
  const mReceipt = url.pathname.match(/^\/v1\/uploads\/([0-9a-fA-F-]{36})\/receipt$/);
  if (req.method === 'GET' && mReceipt) {
    const u = store.getUpload(mReceipt[1]);
    if (!u) return sendJson(res, 404, { error: 'upload not found' });
    if (u.fingerprint !== fp) {
      return sendJson(res, 403, { error: 'upload belongs to a different certificate' });
    }
    if (u.status !== 'finalized') {
      return sendJson(res, 409, { error: 'upload not finalized yet', status: u.status });
    }
    return sendJson(res, 200, { uploadId: u.id, receipt: u.receipt });
  }

  return sendJson(res, 404, { error: 'not found' });
}

module.exports = { handleMtlsRequest };
