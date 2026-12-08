'use strict';

// 简单 JSON 文件存储：上传记录、停用记录、出现过的证书（state.json，同步原子写）。
//
// 拦截统计（rejection-stats.json + 内存批次）：
//   - 每次拒收只在内存把对应证书的 pending + 1，请求路径【不做任何磁盘 I/O】；
//   - 定时器按网管设定的“保存周期”把各证书本周期的增量合并成一个批次，
//     异步原子写入统计文件；写成功后才把增量并入 totalSaved 并清 pending；
//   - 写慢/写失败只影响统计自身：失败批次（pending）原样保留，下周期/手动补记，
//     每次拦截只计一次（增量提交，重试不重复）；
//   - 旧版 state.json 里 revocations[fp].rejectedCount 是逐次写盘的累计，
//     首次启动时沿用为 totalSaved，停用状态原样保留。

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const MIN_FLUSH_INTERVAL_MS = 1000;          // 网页/API 允许的最短周期（1 秒）
const MAX_FLUSH_INTERVAL_MS = 24 * 3600 * 1000; // 最长 24 小时

class Store {
  constructor(file, options = {}) {
    this.file = file;
    this.statsFile = options.statsFile || path.join(path.dirname(file), 'rejection-stats.json');
    this.fault = options.fault || null; // 测试注入：{ slowMs?, failWrites? }

    const envInterval = Number(options.flushIntervalMs ?? process.env.STATS_FLUSH_INTERVAL_MS);
    this.flushIntervalMs = Number.isFinite(envInterval) && envInterval > 0
      ? Math.min(MAX_FLUSH_INTERVAL_MS, Math.max(MIN_FLUSH_INTERVAL_MS, Math.round(envInterval)))
      : DEFAULT_FLUSH_INTERVAL_MS;

    this.state = {
      uploads: {},
      revocations: {},
      knownCerts: {},
      serverSecret: null,
      settings: { flushIntervalMs: this.flushIntervalMs },
    };

    // 按证书的拦截统计（运行态）：
    //   totalSaved 已成功落盘并提交的累计（含旧卷迁移）
    //   pending    自上次提交以来内存累计、尚未落盘的次数（重启可能丢失）
    this.stats = { perCert: {} };
    this.statsFileExists = false;
    this.statsLoadedAt = null;
    this.migration = { migrated: [], legacyFile: file, statsFile: this.statsFile };

    this.flushStatus = {
      running: false,
      lastCheckAt: null,
      lastFlushAt: null,
      lastError: null,
      consecutiveFailures: 0,
      batchesFlushed: 0,
      lastBatch: null,
      lastCommittedBatch: null,
    };
    this._flushPromise = null;
    this._flushTimer = null;
    this._tmpSeq = 0;

    this._load();
    this._loadStats();
    this._migrateLegacyCounts();
    this._startTimer();
  }

  // ---------------- 基础状态（state.json） ----------------

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      Object.assign(this.state, parsed);
    } catch {
      // 首次启动或文件损坏：从空状态开始
    }
    if (!this.state.serverSecret) {
      this.state.serverSecret = crypto.randomBytes(32).toString('hex');
      this.save();
    }
    // 网管可调的保存周期：以已持久化的设置为准（环境变量仅作首次默认）
    const persisted = Number(this.state.settings && this.state.settings.flushIntervalMs);
    if (Number.isFinite(persisted) && persisted > 0) {
      this.flushIntervalMs = Math.min(
        MAX_FLUSH_INTERVAL_MS,
        Math.max(MIN_FLUSH_INTERVAL_MS, Math.round(persisted)),
      );
      this.state.settings = { flushIntervalMs: this.flushIntervalMs };
    } else {
      this.state.settings = { flushIntervalMs: this.flushIntervalMs };
    }
  }

  // 业务状态同步原子写（上传/停用/设置等低频关键写，保持原有耐久语义）
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  serverSecret() {
    return this.state.serverSecret;
  }

  // ---------------- 上传（业务 API，不受统计写盘影响） ----------------

  createUpload(u) {
    this.state.uploads[u.id] = u;
    this.save();
    return u;
  }

  getUpload(id) {
    return this.state.uploads[id] || null;
  }

  updateUpload(id, patch) {
    const u = this.state.uploads[id];
    if (!u) return null;
    Object.assign(u, patch);
    this.save();
    return u;
  }

  pendingUploads() {
    return Object.values(this.state.uploads)
      .filter((u) => u.status === 'accepted')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  recentUploads(limit = 20) {
    return Object.values(this.state.uploads)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  // ---------------- 停用（停用状态沿用旧卷） ----------------

  revoke(fingerprint, reason) {
    const known = this.state.knownCerts[fingerprint];
    const rec = {
      fingerprint,
      cn: known ? known.cn : null,
      reason: reason || '',
      revokedAt: new Date().toISOString(),
      rejectedCount: 0, // 旧字段保留；对外以统计层的实时合计为准
    };
    this.state.revocations[fingerprint] = rec;
    this._ensureStats(fingerprint, rec.cn || (known ? known.cn : null));
    this.save();
    return rec;
  }

  isRevoked(fingerprint) {
    return Boolean(this.state.revocations[fingerprint]);
  }

  revocations() {
    return Object.values(this.state.revocations)
      .sort((a, b) => b.revokedAt.localeCompare(a.revokedAt));
  }

  // ---------------- 已知证书登记 ----------------
  // 新证书首次出现才同步登记落盘一次；已登记证书的重复请求只更新内存 lastSeen，
  // 不再每次写盘（其新鲜度随 API 实时可见，并由统计批次顺带持久化）。

  touchCert(fingerprint, cn) {
    const now = new Date().toISOString();
    const cur = this.state.knownCerts[fingerprint];
    if (cur) {
      cur.lastSeen = now;
      if (cn && cur.cn !== cn) cur.cn = cn;
    } else {
      this.state.knownCerts[fingerprint] = {
        fingerprint,
        cn: cn || null,
        firstSeen: now,
        lastSeen: now,
      };
      this.save(); // 仅首次登记写一次
    }
    const s = this._ensureStats(fingerprint, cn || (cur ? cur.cn : null));
    s.lastSeen = now;
  }

  // ---------------- 拦截统计：内存计数 + 周期合并落盘 ----------------

  _ensureStats(fingerprint, cn) {
    let s = this.stats.perCert[fingerprint];
    if (!s) {
      s = this.stats.perCert[fingerprint] = {
        fingerprint,
        cn: cn || null,
        totalSaved: 0,
        pending: 0,
        lastSeen: null,
        lastFlushedAt: null,
        flushCount: 0,
        lastError: null,
      };
    }
    if (cn && !s.cn) s.cn = cn;
    return s;
  }

  // 拒收到达时调用：O(1) 内存计数，绝不抛错影响 403 响应
  recordRejection(fingerprint, cn) {
    const s = this._ensureStats(fingerprint, cn);
    s.lastSeen = new Date().toISOString();
    s.pending += 1;
    return s.pending;
  }

  setFault(fault) {
    this.fault = fault || null;
  }

  // 读取已保存的统计文件（新格式；pending 不在文件中）
  _loadStats() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statsFile, 'utf8'));
      this.statsFileExists = true;
      this.statsLoadedAt = parsed.updatedAt || null;
      const perCert = parsed.perCert || {};
      for (const [fp, v] of Object.entries(perCert)) {
        this.stats.perCert[fp] = {
          fingerprint: fp,
          cn: v.cn || null,
          totalSaved: Number(v.totalSaved) || 0,
          pending: 0,
          lastSeen: v.lastSeen || null,
          lastFlushedAt: v.lastFlushedAt || null,
          flushCount: Number(v.flushCount) || 0,
          lastError: null,
        };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error('[stats] 统计文件读取失败，将尝试从旧卷迁移:', err.message);
      }
    }
  }

  // 旧卷兼容：state.json 中停用记录的 rejectedCount 是旧版逐次写盘的累计。
  // 仅当新统计文件没有更高的已保存累计时沿用，避免与新文件重复累加。
  _migrateLegacyCounts() {
    for (const [fp, rec] of Object.entries(this.state.revocations || {})) {
      const legacy = Number(rec.rejectedCount) || 0;
      const s = this._ensureStats(fp, rec.cn);
      if (legacy > s.totalSaved) {
        s.totalSaved = legacy;
        this.migration.migrated.push({ fingerprint: fp, cn: rec.cn || null, count: legacy });
      }
    }
    if (this.migration.migrated.length > 0) {
      const desc = this.migration.migrated
        .map((m) => `${m.cn || m.fingerprint.slice(0, 12)}=${m.count}`)
        .join(', ');
      console.log(`[stats] 沿用旧卷累计拦截数与停用状态: ${desc}`);
      // 迁移结果立即落一次统计文件（启动期一次性同步写；失败也无妨，周期批次会补写）
      try {
        this._writeStatsSync(this._buildStatsPayload());
      } catch (err) {
        console.error('[stats] 迁移统计写入失败，将在首个保存周期补写:', err.message);
      }
    }
  }

  _buildStatsPayload(batchItems = null) {
    // batchItems: 本次批次捕获的增量 [{fingerprint, delta}]；
    // 写文件时把本批增量计入“已保存”视图（原子改名成功即耐久）。
    const prospective = new Map();
    if (batchItems) for (const it of batchItems) prospective.set(it.fingerprint, it.delta);
    const perCert = {};
    for (const s of Object.values(this.stats.perCert)) {
      const add = prospective.get(s.fingerprint) || 0;
      perCert[s.fingerprint] = {
        fingerprint: s.fingerprint,
        cn: s.cn,
        totalSaved: s.totalSaved + add,
        lastSeen: s.lastSeen,
        lastFlushedAt: s.lastFlushedAt || (add > 0 ? new Date().toISOString() : null),
        flushCount: s.flushCount + (add > 0 ? 1 : 0),
      };
    }
    return { version: 1, updatedAt: new Date().toISOString(), perCert };
  }

  _atomicWriteStatsSync(payload) {
    fs.mkdirSync(path.dirname(this.statsFile), { recursive: true });
    const tmp = `${this.statsFile}.tmp-${process.pid}-${++this._tmpSeq}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, this.statsFile);
  }

  _writeStatsSync(payload) {
    if (this.fault && this.fault.failWrites) throw new Error('injected stats write failure');
    this._atomicWriteStatsSync(payload);
  }

  async _writeStatsAtomic(payload) {
    if (this.fault && Number(this.fault.slowMs) > 0) {
      // 故意放慢统计写，验证请求路径不被阻塞（异步等待，不占事件循环）
      await new Promise((r) => setTimeout(r, Number(this.fault.slowMs)));
    }
    if (this.fault && this.fault.failWrites) {
      throw new Error('injected stats write failure');
    }
    await fsp.mkdir(path.dirname(this.statsFile), { recursive: true });
    const tmp = `${this.statsFile}.tmp-${process.pid}-${++this._tmpSeq}`;
    const data = JSON.stringify(payload, null, 2);
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, this.statsFile);
  }

  _startTimer() {
    this._stopTimer();
    this._flushTimer = setInterval(() => {
      this.flush().catch((err) => console.error('[stats] 周期保存异常:', err));
    }, this.flushIntervalMs);
    if (typeof this._flushTimer.unref === 'function') this._flushTimer.unref();
  }

  _stopTimer() {
    if (this._flushTimer) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }
  }

  stopTimer() {
    this._stopTimer();
  }

  // 调整保存周期（网管操作）：校验后的毫秒值，持久化到 state.json 并重启定时器
  setFlushInterval(ms) {
    const n = Number(ms);
    if (!Number.isInteger(n) || n < MIN_FLUSH_INTERVAL_MS || n > MAX_FLUSH_INTERVAL_MS) {
      const e = new Error(
        `保存周期必须是 ${MIN_FLUSH_INTERVAL_MS / 1000}–${MAX_FLUSH_INTERVAL_MS / 1000} 秒之间的整数（毫秒 ${MIN_FLUSH_INTERVAL_MS}–${MAX_FLUSH_INTERVAL_MS}）`,
      );
      e.statusCode = 400;
      throw e;
    }
    this.flushIntervalMs = n;
    this.state.settings = { ...(this.state.settings || {}), flushIntervalMs: n };
    this.save();
    this._startTimer();
    return n;
  }

  settingsView() {
    return {
      flushIntervalMs: this.flushIntervalMs,
      flushIntervalSeconds: this.flushIntervalMs / 1000,
      minFlushIntervalMs: MIN_FLUSH_INTERVAL_MS,
      maxFlushIntervalMs: MAX_FLUSH_INTERVAL_MS,
      minFlushIntervalSeconds: MIN_FLUSH_INTERVAL_MS / 1000,
      maxFlushIntervalSeconds: MAX_FLUSH_INTERVAL_MS / 1000,
    };
  }

  // 触发一次合并保存；已有批次在写时则复用同一个 Promise（不并发写同一文件）
  flush() {
    if (this._flushPromise) return this._flushPromise;
    this._flushPromise = this._runFlush().finally(() => {
      this._flushPromise = null;
    });
    return this._flushPromise;
  }

  async _runFlush() {
    const st = this.flushStatus;
    st.running = true;
    st.lastCheckAt = new Date().toISOString();

    // 1) 同步收集本批次各证书增量（批次边界；收集后新到的计数留下一批）
    const items = [];
    let totalDelta = 0;
    for (const s of Object.values(this.stats.perCert)) {
      if (s.pending > 0) {
        items.push({ fingerprint: s.fingerprint, cn: s.cn, delta: s.pending });
        totalDelta += s.pending;
      }
    }
    const batchId = crypto.randomUUID();

    if (items.length === 0) {
      st.running = false;
      return { batchId, flushed: false, reason: 'no-pending', items: [], total: 0 };
    }

    const batch = { id: batchId, at: st.lastCheckAt, items, total: totalDelta };
    st.lastBatch = batch;

    try {
      // 2) 异步写统计文件（内容为“本批并入后”的累计视图）
      await this._writeStatsAtomic(this._buildStatsPayload(items));

      // 3) 写成功后提交：增量并入已保存累计；pending 减去本批捕获量，
      //    写盘期间新到的计数仍留在 pending，绝不丢失/重复。
      const deltaByFp = new Map(items.map((it) => [it.fingerprint, it.delta]));
      const committedAt = new Date().toISOString();
      for (const s of Object.values(this.stats.perCert)) {
        const d = deltaByFp.get(s.fingerprint);
        if (!d) continue;
        s.totalSaved += d;
        s.pending = Math.max(0, s.pending - d);
        s.lastFlushedAt = committedAt;
        s.flushCount += 1;
        s.lastError = null;
      }
      st.lastFlushAt = committedAt;
      st.lastError = null;
      st.consecutiveFailures = 0;
      st.batchesFlushed += 1;
      st.lastCommittedBatch = { ...batch, committedAt };
      console.log(
        `[stats] 批次 ${batchId.slice(0, 8)} 合并保存 ${totalDelta} 次拦截（${items.length} 张证书）`,
      );
      return { batchId, flushed: true, items, total: totalDelta, committedAt };
    } catch (err) {
      // 写失败：批次原样保留（pending 未动），下周期或手动 flush 补记；
      // 由于只在成功后提交增量，重试不会重复计数。
      const msg = (err && err.message) || String(err);
      st.lastError = msg;
      st.consecutiveFailures += 1;
      for (const it of items) {
        const s = this.stats.perCert[it.fingerprint];
        if (s) s.lastError = msg;
      }
      console.error(
        `[stats] 批次 ${batchId.slice(0, 8)} 写入失败，${totalDelta} 次计数保留待恢复后补记: ${msg}`,
      );
      return { batchId, flushed: false, error: msg, items, total: totalDelta };
    } finally {
      st.running = false;
    }
  }

  // ---------------- 管理端视图 ----------------

  _countsFor(fp) {
    const s = this.stats.perCert[fp];
    const legacy = this.state.revocations[fp]
      ? Number(this.state.revocations[fp].rejectedCount) || 0
      : 0;
    return {
      savedCount: s ? s.totalSaved : legacy,
      pendingCount: s ? s.pending : 0,
    };
  }

  statsView() {
    const fps = new Set([
      ...Object.keys(this.state.knownCerts),
      ...Object.keys(this.state.revocations),
      ...Object.keys(this.stats.perCert),
    ]);
    const certificates = [...fps].map((fp) => {
      const c = this.state.knownCerts[fp];
      const r = this.state.revocations[fp];
      const s = this.stats.perCert[fp];
      const savedCount = s ? s.totalSaved : (r ? Number(r.rejectedCount) || 0 : 0);
      const pendingCount = s ? s.pending : 0;
      return {
        fingerprint: fp,
        cn: (s && s.cn) || (c && c.cn) || (r && r.cn) || null,
        revoked: Boolean(r),
        savedCount,
        pendingCount,
        totalCount: savedCount + pendingCount,
        firstSeen: c ? c.firstSeen : null,
        lastSeen: (s && s.lastSeen) || (c && c.lastSeen) || null,
        lastFlushAt: (s && s.lastFlushedAt) || null,
        flushCount: (s && s.flushCount) || 0,
        lastError: (s && s.lastError) || null,
      };
    });
    certificates.sort((a, b) => {
      if (a.revoked !== b.revoked) return a.revoked ? -1 : 1;
      if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
      return String(a.cn || a.fingerprint).localeCompare(String(b.cn || b.fingerprint));
    });
    const totals = certificates.reduce(
      (acc, c) => ({ saved: acc.saved + c.savedCount, pending: acc.pending + c.pendingCount }),
      { saved: 0, pending: 0 },
    );
    return {
      ...this.settingsView(),
      running: this.flushStatus.running,
      lastCheckAt: this.flushStatus.lastCheckAt,
      lastFlushAt: this.flushStatus.lastFlushAt,
      lastError: this.flushStatus.lastError,
      consecutiveFailures: this.flushStatus.consecutiveFailures,
      batchesFlushed: this.flushStatus.batchesFlushed,
      lastBatch: this.flushStatus.lastBatch
        ? {
            id: this.flushStatus.lastBatch.id,
            at: this.flushStatus.lastBatch.at,
            total: this.flushStatus.lastBatch.total,
            items: this.flushStatus.lastBatch.items.map((i) => ({
              fingerprint: i.fingerprint,
              cn: i.cn,
              delta: i.delta,
            })),
          }
        : null,
      statsFile: this.statsFile,
      restoredFromStatsFile: this.statsFileExists,
      statsLoadedAt: this.statsLoadedAt,
      migratedLegacy: this.migration.migrated,
      totals: { ...totals, all: totals.saved + totals.pending },
      certificates,
    };
  }

  publicState() {
    return {
      now: new Date().toISOString(),
      settings: this.settingsView(),
      stats: this.statsView(),
      knownCerts: Object.values(this.state.knownCerts)
        .map((c) => {
          const counts = this._countsFor(c.fingerprint);
          return { ...c, revoked: Boolean(this.state.revocations[c.fingerprint]), ...counts };
        })
        .sort((a, b) => a.firstSeen.localeCompare(b.firstSeen)),
      revocations: this.revocations().map((r) => {
        const counts = this._countsFor(r.fingerprint);
        // 对外的 rejectedCount 为该证书实时合计（已保存 + 待保存），兼容旧页面/旧自测
        return { ...r, ...counts, rejectedCount: counts.savedCount + counts.pendingCount };
      }),
      pendingUploads: this.pendingUploads(),
      recentUploads: this.recentUploads(20),
    };
  }
}

module.exports = {
  Store,
  DEFAULT_FLUSH_INTERVAL_MS,
  MIN_FLUSH_INTERVAL_MS,
  MAX_FLUSH_INTERVAL_MS,
};
