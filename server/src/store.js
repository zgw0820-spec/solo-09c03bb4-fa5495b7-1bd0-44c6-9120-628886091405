'use strict';

// 简单 JSON 文件存储：上传记录、停用记录、出现过的证书。
// 演示量级（低频写）直接同步写 + 临时文件改名，保证不写坏。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class Store {
  constructor(file) {
    this.file = file;
    this.state = { uploads: {}, revocations: {}, knownCerts: {}, serverSecret: null };
    this._load();
  }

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
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  serverSecret() {
    return this.state.serverSecret;
  }

  // ---- 上传 ----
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

  // ---- 停用 ----
  revoke(fingerprint, reason) {
    const known = this.state.knownCerts[fingerprint];
    const rec = {
      fingerprint,
      cn: known ? known.cn : null,
      reason: reason || '',
      revokedAt: new Date().toISOString(),
      rejectedCount: 0, // 停用后拦截到的新上传次数
    };
    this.state.revocations[fingerprint] = rec;
    this.save();
    return rec;
  }

  isRevoked(fingerprint) {
    return Boolean(this.state.revocations[fingerprint]);
  }

  bumpRejected(fingerprint) {
    const rec = this.state.revocations[fingerprint];
    if (rec) {
      rec.rejectedCount += 1;
      this.save();
    }
  }

  revocations() {
    return Object.values(this.state.revocations)
      .sort((a, b) => b.revokedAt.localeCompare(a.revokedAt));
  }

  // ---- 已知证书（按客户端 hello 中出现过的证书登记）----
  touchCert(fingerprint, cn) {
    const now = new Date().toISOString();
    const cur = this.state.knownCerts[fingerprint];
    if (cur) {
      cur.lastSeen = now;
      if (cn && cur.cn !== cn) cur.cn = cn;
    } else {
      this.state.knownCerts[fingerprint] = { fingerprint, cn: cn || null, firstSeen: now, lastSeen: now };
    }
    this.save();
  }

  publicState() {
    const rev = this.state.revocations;
    return {
      now: new Date().toISOString(),
      knownCerts: Object.values(this.state.knownCerts)
        .map((c) => ({ ...c, revoked: Boolean(rev[c.fingerprint]) }))
        .sort((a, b) => a.firstSeen.localeCompare(b.firstSeen)),
      revocations: this.revocations(),
      pendingUploads: this.pendingUploads(),
      recentUploads: this.recentUploads(20),
    };
  }
}

module.exports = { Store };
