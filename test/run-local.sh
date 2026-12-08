#!/usr/bin/env bash
# 宿主机一键自测：生成证书 → 起服务 → 跑关键操作场景 → 清理。
set -euo pipefail
cd "$(dirname "$0")/.."

./scripts/gen-certs.sh ./certs
mkdir -p data
rm -f ./data/state.json   # 保证从干净状态开始

export CA_FILE=./certs/ca.crt \
       SERVER_CERT_FILE=./certs/server.crt \
       SERVER_KEY_FILE=./certs/server.key \
       DATA_FILE=./data/state.json \
       MTLS_PORT=8443 ADMIN_PORT=8080

node server/src/server.js &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true' EXIT

# 等服务就绪
node -e '
  const url = "http://127.0.0.1:8080/healthz";
  const t0 = Date.now();
  (function poll() {
    fetch(url).then((r) => {
      if (r.ok) process.exit(0);
      throw new Error("not ready");
    }).catch(() => {
      if (Date.now() - t0 > 15000) { console.error("服务启动超时"); process.exit(1); }
      setTimeout(poll, 200);
    });
  })();
'

SERVER_URL=https://localhost:8443 ADMIN_URL=http://127.0.0.1:8080 CERT_DIR=./certs \
  node test/scenario.js
