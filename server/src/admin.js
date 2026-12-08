'use strict';

// 网管操作端：网页 + 管理 API（HTTP，独立于 mTLS 端口）。

const http = require('http');
const { sendJson, readBody } = require('./util');
const { renderPage } = require('./page');
const { MIN_FLUSH_INTERVAL_MS, MAX_FLUSH_INTERVAL_MS } = require('./store');

const FP_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/; // SHA-256 指纹 AA:BB:...

function parseIntervalBody(body) {
  // 主字段：flushIntervalMs / flushIntervalSeconds；兼容若干直观别名
  let ms;
  if (body.flushIntervalMs !== undefined || body.intervalMs !== undefined || body.saveIntervalMs !== undefined) {
    ms = Number(body.flushIntervalMs ?? body.intervalMs ?? body.saveIntervalMs);
  } else if (
    body.flushIntervalSeconds !== undefined ||
    body.intervalSeconds !== undefined ||
    body.periodSeconds !== undefined ||
    body.savePeriodSeconds !== undefined
  ) {
    ms = Number(body.flushIntervalSeconds ?? body.intervalSeconds ?? body.periodSeconds ?? body.savePeriodSeconds) * 1000;
  } else if (body.flushInterval !== undefined || body.savePeriod !== undefined || body.period !== undefined) {
    const v = Number(body.flushInterval ?? body.savePeriod ?? body.period);
    // 裸数值：>=1000 视为毫秒，否则视为秒
    ms = v >= 1000 ? v : v * 1000;
  }
  if (!Number.isFinite(ms)) {
    const e = new Error('缺少保存周期（flushIntervalSeconds，单位秒，1–86400 的整数）');
    e.statusCode = 400;
    throw e;
  }
  if (!Number.isInteger(ms) || ms < MIN_FLUSH_INTERVAL_MS || ms > MAX_FLUSH_INTERVAL_MS) {
    const e = new Error(
      `保存周期需为 ${MIN_FLUSH_INTERVAL_MS / 1000}–${MAX_FLUSH_INTERVAL_MS / 1000} 秒之间的整数`,
    );
    e.statusCode = 400;
    throw e;
  }
  return ms;
}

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

      // 保存周期设置
      if (req.method === 'GET' && url.pathname === '/api/settings') {
        return sendJson(res, 200, store.settingsView());
      }

      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        const ms = parseIntervalBody(body);
        const saved = store.setFlushInterval(ms);
        return sendJson(res, 200, { ok: true, savedFlushIntervalMs: saved, settings: store.settingsView() });
      }

      // 立即把当前周期的拦截计数合并保存（运维/演示用；与定时器走同一批次逻辑）
      if (req.method === 'POST' && url.pathname === '/api/stats/flush') {
        const result = await store.flush();
        return sendJson(res, 200, { ok: true, flush: result, stats: store.statsView() });
      }

      // 自测专用故障注入（仅当进程显式设置 STATS_FAULT_CONTROL=1 时开放）：
      // 模拟统计写盘慢/失败，验证业务 API 不受影响、失败批次可补记。
      if (req.method === 'POST' && url.pathname === '/api/test/stats-fault') {
        if (process.env.STATS_FAULT_CONTROL !== '1') {
          return sendJson(res, 404, { error: 'not found' });
        }
        const raw = await readBody(req);
        let body = {};
        try {
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        store.setFault({
          failWrites: Boolean(body.failWrites),
          slowMs: Number.isFinite(Number(body.slowMs)) ? Math.max(0, Number(body.slowMs)) : 0,
        });
        return sendJson(res, 200, { ok: true, fault: store.fault });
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
