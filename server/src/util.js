'use strict';

const MAX_BODY = 1024 * 1024; // 1 MB

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

// 读取请求体；超过限制时继续排空数据（保持连接可复用），最后以 413 拒绝。
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        return; // 丢弃后续数据但继续排空
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        const e = new Error('payload too large (max 1MB)');
        e.statusCode = 413;
        reject(e);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', reject);
  });
}

module.exports = { sendJson, readBody };
