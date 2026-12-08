# 巡检终端退役：双向 TLS 接收端 + 证书停用管理台（拦截计数合并保存版）

巡检终端退役时，网管在网页上停用其客户端证书；终端已接单（已受理）的上传仍可收尾并取回回执，但停用后的新上传一律拒绝——**即使终端复用的是早已建立的 HTTPS 连接**。

本次改造针对“退役终端反复报送、接收端每拒收一次就同步写盘、拖慢在用终端”的问题：**拦截次数改为按证书、按保存周期合并计数与落盘**；统计写盘慢或失败时，在用终端的受理、收尾、回执查询完全不受影响；旧版状态卷里的累计数与停用状态自动沿用；重启后已保存统计恢复，网页明确提示未保存次数可能丢失。

零第三方 npm 依赖（运行时），Node.js ≥ 20 即可运行；交付物含可启动的 Docker Compose。

## 组成

| 部件 | 说明 |
| --- | --- |
| `server/src/server.js` | 入口：拉起 mTLS 接收端（8443）与管理网页（8080）；装配统计批次层；退出前尽力补写 |
| `server/src/mtls-api.js` | 终端侧 API：`POST /v1/uploads`（受理）、`POST /v1/uploads/:id/finalize`（收尾）、`GET /v1/uploads/:id/receipt`（取回执）、`GET /v1/ping`；拒收只做内存计数 |
| `server/src/store.js` | 业务 JSON 存储（`data/state.json`：上传、停用记录、已知证书、周期设置）+ 拦截统计批次层（`rejection-stats.json`：每证书已保存累计）、旧卷迁移、失败保留补记、周期定时器 |
| `server/src/admin.js` / `page.js` | 网管网页与 API：证书列表、停用、停用记录、待收尾上传、**保存周期调整、各证书已保存累计/待保存分列、批次写入状态、重启丢失提示** |
| `terminal/terminal.js` | 样例终端：keep-alive 单连接循环 上传→收尾→取回执 |
| `scripts/gen-certs.sh` | 生成根 CA、服务器证书、terminal-a/b 客户端证书（同一 CA） |
| `test/scenario.js` | 关键操作场景自测（**37 项断言**，含周期设置与批次合并核对） |
| `test/stats-resilience.js` | 统计专项自测（**38 项**）：旧卷迁移、按证书/周期合并、保存窗口内计数、写失败补记且只计一次、重启恢复，以及真实服务下慢/故障写盘不影响业务 |
| `test/fixtures/legacy-state.json` | 旧版状态卷夹具（terminal-a 已停用、旧 `rejectedCount=2`；terminal-b 有一笔待收尾），供迁移测试 |
| `Dockerfile` / `docker-compose.yml` | 单一镜像 + 5 个服务（certgen/server/terminal-a/terminal-b/selftest）；selftest 依次跑两个测试脚本 |

## 拦截统计的合并保存模型（本次核心）

每张证书维护两个计数：

- `savedCount`（`totalSaved`）：**已成功写入统计卷并提交**的累计拦截数，重启可恢复；旧卷的 `revocations[fp].rejectedCount` 首次启动时迁入这里。
- `pendingCount`（`pending`）：当前保存周期内在内存新增、尚未落盘的次数；页面实时可见，**进程重启可能丢失**（网页常驻提示）。

一次拒收的处理路径（`mtls-api.js` → `store.recordRejection`）只有一次 O(1) 内存自增，**不做任何磁盘 I/O**。已登记证书的普通请求也只更新内存 `lastSeen`，不再像旧版那样每个请求同步写整份 state.json；只有“全新证书首次登记”才同步落盘一次。

保存周期（默认 5 秒，网管可在网页调整为 1–86400 秒整数，持久化到 `state.json.settings`，重启后优先于环境变量）到达后：

1. 同步收集各证书本周期的 `pending` 增量，组成一个**批次** `{id, at, items:[{fingerprint,cn,delta}], total}`；
2. 把“本批并入后”的累计视图**异步原子写**到独立统计卷 `rejection-stats.json`（唯一临时文件 + rename；批次写入串行去重，不并发写同一文件）；
3. **写成功后才提交**：`totalSaved += delta`、`pending -= delta`。写盘期间新到的拒收不在本批捕获量内，自然留在 `pending` 进入下一批——保存期间计数照常；
4. **写失败则什么都不提交**：`pending` 与批次原样保留，记录 `lastError`/连续失败次数，下一定时周期或网管点“立即保存”时用同一批增量补记。因为计数是“成功后才并入累计”的增量提交，重试不会重复计数（每次拦截只计一次）。

统计写与业务写分属两个文件、两条路径：上传/收尾/回执仍走 `state.json` 的同步原子写（保证两阶段流程的耐久语义），统计写全程异步且故障被捕获在批次层，因此**统计写入慢或失败时，在用终端的受理、收尾、回执查询照常**。进程收到 SIGTERM/SIGINT 时会停定时器并尽力做一次补写（最多等 2 秒）。

## 关键设计（原有安全语义不变）

- **停用按请求判定，而非按连接判定**：TLS 握手只在建连时验证“证书由本 CA 签发”；“是否已停用”在每个请求到达时查停用列表（`mtls-api.js` 中 `POST /v1/uploads` 的 `isRevoked` 检查）。因此复用旧连接照样被拦。
- **两阶段上传**：`受理(accepted)` → `收尾(finalized)` 发回执。停用检查只在“受理新上传”时执行；`finalize`/`receipt` 只校验上传归属同一证书，不做停用检查——停用前已受理的上传能收尾并取回回执。
- **回执**：含上传 ID、内容 SHA-256、签发时间，以及用服务端密钥计算的 HMAC 签名。
- **持久化与旧卷兼容**：业务状态写 `DATA_FILE`（默认 `./data/state.json`，Compose 中为命名卷 `/data/state.json`），统计写 `STATS_FILE`（默认与 DATA_FILE 同目录的 `rejection-stats.json`，Compose 中 `/data/rejection-stats.json`），均为临时文件+改名原子写。升级时直接沿用旧卷里的停用记录与 `rejectedCount` 累计；本仓库自带的 `data/state.json` 就是一份旧卷样例（terminal-a 已停用、计数 2）。
- **网页**：3 秒自动刷新；新增“拦截统计”区（周期输入 + 应用 + 立即保存、批次/写入状态条、按证书的已保存累计/待保存/合计/最近保存/写入状态表），停用记录表同步显示“合计（已保存/待保存）”，顶部有重启丢失提示与旧卷迁移/统计卷恢复标记。

## 管理 API（除原有 `/api/state`、`/api/revoke` 外新增）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/state` | 全量状态；`stats.certificates[]` 每证书含 `savedCount/pendingCount/totalCount/lastFlushAt/lastError/flushCount`，`stats.totals`、`stats.lastBatch`、`stats.migratedLegacy`、`stats.restoredFromStatsFile`、`settings` |
| `GET /api/settings` | 当前保存周期与合法范围（毫秒/秒） |
| `POST /api/settings` | 调整周期；接受 `flushIntervalSeconds`（主）或 `flushIntervalMs`，兼容 `intervalSeconds/savePeriod` 等别名；非法值返回 `400`；成功后持久化并重启定时器 |
| `POST /api/stats/flush` | 立即合并保存当前批次，返回批次结果与最新统计视图 |
| `POST /api/test/stats-fault` | 自测故障注入（`{failWrites, slowMs}`），**仅当进程设置 `STATS_FAULT_CONTROL=1` 时开放**，否则 404；正常 Compose/宿主机启动不开启 |

环境变量新增：`STATS_FILE`（统计卷路径）、`STATS_FLUSH_INTERVAL_MS`（首次默认周期，持久化设置优先）、`STATS_WRITE_SLOW_MS` / `STATS_WRITE_FAIL`（启动期故障注入，演示/测试用）。

## 运行（Docker Compose）

```bash
docker compose up --build          # 起 certgen→server→terminal-a/b（默认周期 5s）
# 打开管理网页 http://localhost:8080/
docker compose --profile test run --rm selftest   # 跑 37+38 项自测（含容器内故障注入专项）
docker compose down -v             # 重置演示数据卷
```

证书由 `certgen` 服务一次性生成到 `./certs`（已存在则跳过；`FORCE=1` 重新生成）。

## 运行（宿主机，便于调试）

```bash
npm run certs        # 生成证书到 ./certs（仓库已附带匹配 data/state.json 的证书）
npm start            # 起服务（8443 mTLS / 8080 网页；默认读 ./data/state.json 旧卷并自动迁移）
npm run terminal:a   # 另开终端：样例终端 A（已在旧卷中停用，持续被 403，复用同一连接）
npm run terminal:b   # 另开终端：样例终端 B（在用，持续上传→收尾→回执）
npm test             # 一键自测：临时数据目录起服务，跑 scenario(37) + stats-resilience(38)，自动清理
```

`npm test` 不再删除仓库自带的 `data/state.json`：测试数据全部落在 `mktemp` 临时目录。想手动复现旧卷迁移演示，直接 `npm start`（会读取 `./data/state.json` 并在 `./data/rejection-stats.json` 写迁移结果）。

## 实测结果（本机 Node v22.23.4 / OpenSSL 3.0.22 / Linux，2026-12-08 实测）

**1. 一键自测 `npm test`：75/75 通过，退出码 0**

- `test/scenario.js`：**37 通过, 0 失败**。覆盖原 17 项关键流程（同连接复用 localPort 不变、停用后 403、停用前 U1 收尾取回执、B 不受影响、待收尾列表）并新增：周期 API 读取/校验（0 秒、500ms、99999 秒均 400）、调整为 2 秒生效、周期暂停时两次拒收 `pending=2/saved=0`、手动批次 `2` → 周期内 3 次 `pending=3` 不写盘 → 合并后 `saved=5` → 再 2 次合并后 `saved=7`（无重复）、页面含周期控件与“可能丢失”提示、结束恢复 5 秒周期。
- `test/stats-resilience.js`：**38 通过, 0 失败**。关键输出：

```
PASS  旧卷累计 rejectedCount=2 迁移为已保存累计 totalSaved=2
PASS  首次合并批次成功（8 次 / 2 张证书）
PASS  慢写期间批次仍按开批边界合并（本批 A 增量=4）
PASS  写盘期间新到的 2 次保留为待保存（saved=11, pending=2）
PASS  写失败时批次返回失败且错误信息可见 — injected stats write failure
PASS  失败批次 3 次原样保留（pending=3，已保存仍=13）
PASS  写入恢复后滞留批次补记成功（同一批 3 次）
PASS  补记后 A 累计=16、待保存=0，且卷上=16（每次只计一次）
PASS  重启后已保存统计恢复（A=16）且停用状态仍在
PASS  重启前未保存的 4 次不恢复（与网页“可能丢失”提示一致）
PASS  统计持续写失败期间，A 的 12 次拒收全部即时返回 403 — 耗时 14ms
PASS  统计写失败时 B 的受理→收尾→回执照常 — B 全流程 3ms
PASS  失败批次滞留：A 待保存=12、已保存=0，全局记录写入错误与连续失败
PASS  慢统计批次最终补记滞留的 12 次 — flush=200 total=12 耗时 1505ms
PASS  慢写确实耗时约 1.5s（统计路径自身慢） — flushMs=1505
PASS  慢写期间 B 的完整业务照常且未被拖慢（<1.5s） — B 全流程 4ms
PASS  重启后 A 已保存累计 15 恢复 / 重启后 A 停用状态恢复（ping 仍 revoked）
```

**2. 两台样例终端 + 仓库自带旧卷的实景演示**（`npm start` 直接沿用 `data/state.json`：terminal-a 已停用、旧计数 2；terminal-b 正常且留有一笔待收尾上传）

启动日志即完成迁移：

```
[stats] 沿用旧卷累计拦截数与停用状态: terminal-a=2
[mtls] 双向 TLS 接收端监听 :8443（CA=./certs/ca.crt）
[stats] 拦截统计保存周期 2s，统计文件 /workspace/data/rejection-stats.json
```

两台终端各持 keep-alive 单连接跑约 30 秒：

```
[terminal-a] 上传 #1  被拒绝: HTTP 403 certificate revoked (localPort=43196)
[terminal-a] 上传 #27 被拒绝: HTTP 403 certificate revoked (localPort=43196)   ← 27 次拒收全部同一旧连接
[terminal-b] 上传 #1  完成: id=3ba6533f… 回执=0da43b58… 取回执HTTP=200 (localPort=43202)
[terminal-b] 上传 #19 完成: id=a20e16af… 回执=82c63007… 取回执HTTP=200 (localPort=43202)  ← B 全程不受影响
```

管理端按 3 秒采样各证书计数，可直接看到“周期内 pending 累积 → 批次落盘后清零、saved 阶梯上涨”：

```
t+0s  A: saved=5  pending=0 | batches=3
t+6s  A: saved=7  pending=1 | batches=5
t+12s A: saved=10 pending=0 | batches=8
t+19s A: saved=12 pending=1 | batches=10
t+22s A: saved=13 pending=1 | flush: running=true
t+25s A: saved=15 pending=0 | batches=13
```

停止终端后最终状态：`terminal-a saved=29 pending=0`（= 旧卷迁移 2 + 本次 27 次拒收，共 27 个合并批次，`lastError=null`）；`terminal-b saved=0 pending=0`（正常上传不产生拦截统计）；旧卷中 terminal-b 那笔 `accepted` 上传仍在“尚未收尾”列表。

**3. 周期调整与重启恢复**

- `POST /api/settings {"flushIntervalSeconds":3}` → `200 {"savedFlushIntervalMs":3000}`，`state.json` 写入 `settings:{"flushIntervalMs":3000}`；`0`/`500ms`/`99999s` 均 `400`。
- SIGTERM 优雅退出（退出码 0）后用同一数据卷重启：启动日志周期为 3s（持久化设置覆盖环境变量 2000）；`/api/state` 返回 `restoredFromStatsFile=true`、A `saved=29 pending=0 revoked=true`；用 terminal-a 证书 ping 仍为 `revoked:true`。

**4. TLS 层负向测试（Node 客户端实测）**

- 无客户端证书连接 → 客户端报错 `ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED`，服务端日志 `TLS 握手失败 … peer did not return a certificate`；
- 用独立伪造 CA 签发 `CN=terminal-a` 的证书连接 → 客户端 `ECONNRESET`（握手期被拒），服务端记录 `TLS 握手失败 … socket hang up`；
- 合法 terminal-b 证书 → `GET /v1/ping` 200。

**5. Docker Compose**：本环境无 `docker` 命令（也无 docker.sock），未能实机 `compose up`。已用 js-yaml（仅装在 `/tmp` 临时校验目录，未进入项目依赖）解析 `docker-compose.yml` 通过，并交叉核对 5 个服务、`server-data` 卷、`depends_on`/健康检查/挂载引用一致；Compose 内各命令（`node server/src/server.js`、`node terminal/terminal.js`、`node test/scenario.js && node test/stats-resilience.js`、`bash scripts/gen-certs.sh /certs`）与上述宿主机实测命令完全相同，仅主机名换成 `server`（服务器证书 SAN 已含 `server`、`localhost`、`127.0.0.1`）；`Dockerfile` 的 `COPY test ./test` 会把新专项脚本与夹具一并打入镜像。

## 未完成项 / 已知限制

- **未实机验证 Docker Compose**：构建环境无 docker。YAML 语法与引用已静态校验，等效命令均已在宿主机实测；首次在有 Docker 的机器上跑 `docker compose up --build` 若有问题请反馈。
- **未做浏览器自动化点击测试**：页面原生 JS 已通过语法检查与接口/标记核对（周期控件、分列表格、提示文案均由 `/` 与 `/api/state` 验证），但未在真实浏览器中跑 3 秒刷新与按钮点击；逻辑为零依赖原生 JS。
- **崩溃窗口内的 pending 不跨进程保留**：按需求语义，只有已成功写入的累计数可重启恢复；写失败批次在进程存活期间无限重试补记（已实测），但若进程在批次写入前被 kill -9/宕机，当前周期 `pending` 会丢失——网页常驻提示正是针对这一窗口。若要求跨崩溃的失败批次也不丢，可再加 append-only 统计日志与去重批次 ID。
- **管理网页无认证**：8080 端口假定位于受信管理网段，生产应加认证/网关；故障注入端点也仅在显式 `STATS_FAULT_CONTROL=1` 时存在。
- **停用列表为应用层实现**：未接 CRL/OCSP；吊销语义等价（按请求实时判定），但未做 CRL 分发。
- **存储为单文件 JSON + 统计 JSON**：演示量级够用；高并发/多实例需换数据库或集中统计服务。
- **容器内进程以 root 运行**（演示简化）；生产应加非 root USER 并调整卷属主。
- **回执为 HMAC 签收**：非证书数字签名；如需对外可验证回执，应改用服务端私钥签名。
- 终端被停用后不会自动换证重注册（退役场景本就如此，未实现续证流程）。
