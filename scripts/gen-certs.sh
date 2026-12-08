#!/usr/bin/env bash
# 生成演示用证书：一个根 CA、服务器证书、两台终端的客户端证书（同一 CA 签发）。
# 用法: gen-certs.sh [输出目录]   （默认 ./certs；已存在则跳过，FORCE=1 强制重建）
set -euo pipefail

DIR="${1:-./certs}"
mkdir -p "$DIR"

if [[ -f "$DIR/ca.crt" && -f "$DIR/server.crt" && -f "$DIR/terminal-a.crt" && -f "$DIR/terminal-b.crt" && "${FORCE:-0}" != "1" ]]; then
  echo "[certgen] 证书已存在于 $DIR，跳过（FORCE=1 可重新生成）"
  exit 0
fi

command -v openssl >/dev/null || { echo "[certgen] 需要 openssl" >&2; exit 1; }

DAYS_CA=3650
DAYS_LEAF=825

echo "[certgen] 生成 CA ..."
openssl genrsa -out "$DIR/ca.key" 4096 2>/dev/null
openssl req -x509 -new -nodes -key "$DIR/ca.key" -sha256 -days $DAYS_CA \
  -out "$DIR/ca.crt" -subj "/O=Inspection Demo/CN=Inspection Demo Root CA"

# 通用函数：make_leaf <名称> <CN> <用途 serverAuth|clientAuth> [SAN]
make_leaf() {
  local name="$1" cn="$2" eku="$3" san="${4:-}"
  openssl genrsa -out "$DIR/$name.key" 2048 2>/dev/null
  openssl req -new -key "$DIR/$name.key" -out "$DIR/$name.csr" \
    -subj "/O=Inspection Demo/CN=$cn"
  local ext="$DIR/$name.ext"
  {
    echo "basicConstraints=CA:FALSE"
    echo "keyUsage=digitalSignature,keyEncipherment"
    echo "extendedKeyUsage=$eku"
    [[ -n "$san" ]] && echo "subjectAltName=$san"
  } > "$ext"
  openssl x509 -req -in "$DIR/$name.csr" -CA "$DIR/ca.crt" -CAkey "$DIR/ca.key" \
    -CAcreateserial -out "$DIR/$name.crt" -days $DAYS_LEAF -sha256 -extfile "$ext"
  rm -f "$DIR/$name.csr" "$ext"
}

# 服务器证书：SAN 同时覆盖容器内主机名 server 与宿主机 localhost
make_leaf server server serverAuth "DNS:server,DNS:localhost,IP:127.0.0.1"
# 两台样例终端的客户端证书
make_leaf terminal-a terminal-a clientAuth
make_leaf terminal-b terminal-b clientAuth

chmod 600 "$DIR"/*.key
rm -f "$DIR"/*.srl
echo "[certgen] 完成："
ls -1 "$DIR"
