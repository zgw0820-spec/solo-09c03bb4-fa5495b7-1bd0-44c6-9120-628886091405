'use strict';

// 网管操作端：网页 + 管理 API（HTTP，独立于 mTLS 端口）。

const http = require('http');
const { sendJson, readBody } = require('./util');
const { renderPage } = require('./page');

const FP_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/; // SHA-256 指纹 AA:BB:...

function createAdminServer(store) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/') {
        const html = renderPage();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, store.publicState());
      }

      if (req.method === 'POST' && url.pathname === '/api/revoke') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        const fingerprint = String(body.fingerprint || '').trim().toUpperCase();
        if (!FP_RE.test(fingerprint)) {
          return sendJson(res, 400, {
            error: 'fingerprint 必须是 SHA-256 格式（AA:BB:... 共 32 字节）',
          });
        }
        if (store.isRevoked(fingerprint)) {
          return sendJson(res, 409, { error: '该证书已处于停用状态' });
        }
        const reason = String(body.reason || '').slice(0, 200);
        const rec = store.revoke(fingerprint, reason);
        return sendJson(res, 200, { ok: true, revocation: rec });
      }

      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message || 'internal error' });
    }
  });
}

module.exports = { createAdminServer };
