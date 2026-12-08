# 巡检终端退役：双向 TLS 接收端 + 证书停用管理台

巡检终端退役时，网管在网页上停用其客户端证书；终端已接单（已受理）的上传仍可收尾并取回回执，但停用后的新上传一律拒绝——**即使终端复用的是早已建立的 HTTPS 连接**。

零第三方 npm 依赖，Node.js ≥ 20 即可运行；交付物含可启动的 Docker Compose。

## 组成

| 部件 | 说明 |
| --- | --- |
| `server/src/server.js` | 入口：拉起 mTLS 接收端（8443）与管理网页（8080） |
| `server/src/mtls-api.js` | 终端侧 API：`POST /v1/uploads`（受理）、`POST /v1/uploads/:id/finalize`（收尾）、`GET /v1/uploads/:id/receipt`（取回执）、`GET /v1/ping` |
| `server/src/admin.js` / `page.js` | 网管网页与 API：证书列表、停用、停用记录、待收尾上传 |
| `server/src/store.js` | JSON 文件持久化（上传、停用记录、已知证书），重启不丢 |
| `terminal/terminal.js` | 样例终端：keep-alive 单连接循环 上传→收尾→取回执 |
| `scripts/gen-certs.sh` | 生成根 CA、服务器证书、terminal-a/b 客户端证书（同一 CA） |
| `test/scenario.js` | 关键操作自测（17 项断言） |
| `Dockerfile` / `docker-compose.yml` | 单一镜像 + 5 个服务（certgen/server/terminal-a/terminal-b/selftest） |

## 关键设计

- **停用按请求判定，而非按连接判定**：TLS 握手只在建连时验证“证书由本 CA 签发”；“是否已停用”在每个请求到达时查停用列表（`mtls-api.js` 中 `POST /v1/uploads` 的 `isRevoked` 检查）。因此复用旧连接照样被拦。
- **两阶段上传**：`受理(accepted)` → `收尾(finalized)` 发回执。停用检查只在“受理新上传”时执行；`finalize`/`receipt` 只校验上传归属同一证书，不做停用检查——所以停用前已受理的上传能收尾并取回回执。
- **回执**：含上传 ID、内容 SHA-256、签发时间，以及用服务端密钥计算的 HMAC 签名。
- **网页展示**：已知证书（可一键停用）、手动按指纹停用、停用记录（含“停用后拦截次数”）、尚未收尾的上传、最近上传。3 秒自动刷新。
- **持久化**：状态写 `DATA_FILE`（默认 `./data/state.json`，Compose 中为命名卷），临时文件+改名写入，重启后停用记录保留。

## 运行（Docker Compose）

```bash
docker compose up --build          # 起 certgen→server→terminal-a/b
# 打开管理网页 http://localhost:8080/
docker compose --profile test run --rm selftest   # 跑 17 项关键操作自测
docker compose down -v             # 重置演示数据
```

证书由 `certgen` 服务一次性生成到 `./certs`（已存在则跳过；`FORCE=1` 重新生成）。

## 运行（宿主机，便于调试）

```bash
npm run certs        # 生成证书到 ./certs
npm start            # 起服务（8443 mTLS / 8080 网页）
npm run terminal:a   # 另开终端：样例终端 A 持续上传
npm run terminal:b   # 另开终端：样例终端 B 持续上传
npm test             # 一键自测（自动起服务、跑场景、清理）
```

## 实测结果（本机 Node v22.23.4 / OpenSSL 3.0.22 实测）

**1. 关键操作自测 `npm test`：17/17 通过**

```
PASS  A ping 成功且未停用 — cn=terminal-a localPort=56238
PASS  A 基线上传+收尾成功 — localPort=56238
PASS  A 的上传 U1 已受理（待收尾）
PASS  网管停用 A 证书 — HTTP 200
PASS  停用后 A 的 TLS 层仍正常（ping 通、标记已停用） — localPort=56238
PASS  停用后新上传被拒绝 #1 — HTTP 403 localPort=56238
PASS  停用后新上传被拒绝 #2 — HTTP 403 localPort=56238
PASS  全程复用同一条 TCP 连接（localPort 不变） — localPort=56238
PASS  停用前已受理的 U1 收尾成功 — receipt=c93440e6…
PASS  U1 回执可取回
PASS  终端 B 照常上传+收尾
PASS  停用记录已展示（含原因） — 拦截计数=2
PASS  待收尾列表包含 B 的未收尾上传 / 不含已收尾的 U1
结果: 17 通过, 0 失败
```

**2. 实景演示**：两台终端各在一条复用连接上连续上传（localPort 恒定：A=44716，B=44726）；网页/API 停用 A 后——

```
[terminal-a] 上传 #9  被拒绝: HTTP 403 certificate revoked (localPort=44716)   ← 同一旧连接被拦
[terminal-a] 上传 #12 被拒绝: HTTP 403 certificate revoked (localPort=44716)
[terminal-b] 上传 #10 完成: … 回执=cd98efcd… 取回执HTTP=200 (localPort=44726)   ← B 不受影响
```

管理端状态同步显示：`停用记录: terminal-a / 原因“终端退役：巡检终端 A 下线” / 拦截计数 8`（随后续重试继续增长）。

**3. 持久化**：杀掉服务重启后，停用记录（含拦截计数 13、原因）从 `state.json` 完整恢复。

**4. TLS 层负向测试**：无证书连接 → 握手告警 `certificate required`；他用 CA 伪造的 `CN=terminal-a` 证书 → 握手被拒（服务端日志各记录 1 次 `TLS 握手失败`）。

**5. 管理端负向测试**：非法指纹格式 → `400`；重复停用 → `409`。

**6. Compose 文件**：本环境无 Docker，未能实际 `compose up`；已用 YAML 解析器校验语法，并交叉核对服务/镜像/卷/依赖引用一致。Compose 内各命令（`node server/src/server.js`、`node terminal/terminal.js`、`node test/scenario.js`、`bash scripts/gen-certs.sh`）均与上述宿主机实测命令相同，仅主机名换成 `server`（证书 SAN 已含 `server` 与 `localhost`）。

## 未完成项 / 已知限制

- **未实机验证 Docker Compose**：构建环境无 docker 命令。compose 语法与引用已静态校验，等效命令已在宿主机实测；首次在有 Docker 的机器上跑 `docker compose up --build` 若有问题请反馈。
- **管理网页无认证**：8080 端口假定位于受信管理网段，生产应加认证/网关。
- **停用列表为应用层实现**：未接 CRL/OCSP；吊销语义等价（按请求实时判定），但未做 CRL 分发。
- **容器内进程以 root 运行**（演示简化）；生产应加非 root USER 并调整卷属主。
- **存储为单文件 JSON**：演示量级够用；高并发/多实例需换数据库。
- **回执为 HMAC 签收**：非证书数字签名；如需对外可验证回执，应改用服务端私钥签名。
- 终端被停用后不会自动换证重注册（退役场景本就如此，未实现续证流程）。
