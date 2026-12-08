#!/usr/bin/env bash
# 宿主机一键自测：生成证书 → 起服务（临时数据卷）→ 跑关键操作场景 → 跑统计合并/容错/迁移测试 → 清理。
# 注意：数据与统计文件写到 mktemp 临时目录，不会改动仓库自带的 data/state.json（旧卷样例）。
set -euo pipefail
cd "$(dirname "$0")/.."

./scripts/gen-certs.sh ./certs

TMP_DATA="$(mktemp -d -t mtls-test-data-XXXXXX)"
cleanup() {
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  rm -rf "$TMP_DATA"
}
trap cleanup EXIT

export CA_FILE=./certs/ca.crt \
       SERVER_CERT_FILE=./certs/server.crt \
       SERVER_KEY_FILE=./certs/server.key \
       DATA_FILE="$TMP_DATA/state.json" \
       STATS_FILE="$TMP_DATA/rejection-stats.json" \
       STATS_FLUSH_INTERVAL_MS=1000 \
       MTLS_PORT=8443 ADMIN_PORT=8080

node server/src/server.js &
SERVER_PID=$!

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

echo "================ 关键操作场景 ================"
SERVER_URL=https://localhost:8443 ADMIN_URL=http://127.0.0.1:8080 CERT_DIR=./certs \
  node test/scenario.js

echo
echo "================ 统计合并 / 失败补记 / 旧卷迁移 / 容错 ================"
CERT_DIR=./certs node test/stats-resilience.js
