import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, readFileSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export function problem(status, message, code = 'INVALID_REQUEST') {
  return Object.assign(new Error(message), { status, code });
}
export const now = () => new Date().toISOString();
export const newId = () => randomUUID();

export class Repository {
  constructor(directory) {
    this.directory = directory;
    this.blobs = join(directory, 'blobs');
    mkdirSync(this.blobs, { recursive: true });
    this.db = new DatabaseSync(join(directory, 'studio.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files(hash TEXT PRIMARY KEY, mime TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS assets(id TEXT NOT NULL, version INTEGER NOT NULL, card TEXT NOT NULL, PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS embeddings(content_key TEXT PRIMARY KEY, vector TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scene_approvals(project TEXT NOT NULL, version INTEGER NOT NULL,
        receipt TEXT NOT NULL, PRIMARY KEY(project,version));
    `);
  }
  create(project) {
    this.db
      .prepare('INSERT INTO projects VALUES(?,?,?)')
      .run(project.id, JSON.stringify(project), project.updatedAt);
    return project;
  }
  get(id) {
    const row = this.db.prepare('SELECT state FROM projects WHERE id=?').get(id);
    if (!row) throw problem(404, '找不到该项目。');
    return JSON.parse(row.state);
  }
  list() {
    return this.db
      .prepare('SELECT state FROM projects ORDER BY updated_at DESC')
      .all()
      .map((row) => {
        const { id, title, status, mode, updatedAt } = JSON.parse(row.state);
        return { id, title, status, mode, updatedAt };
      });
  }
  change(id, edit) {
    return this.transaction(() => {
      const p = this.get(id);
      edit(p);
      p.updatedAt = now();
      this.db
        .prepare('UPDATE projects SET state=?,updated_at=? WHERE id=?')
        .run(JSON.stringify(p), p.updatedAt, id);
      return p;
    });
  }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  saveFile(bytes, mime) {
    const hash = createHash('sha256').update(bytes).digest('hex');
    const dest = join(this.blobs, hash);
    if (!existsSync(dest)) {
      const temp = join(this.blobs, newId());
      writeFileSync(temp, bytes);
      try {
        linkSync(temp, dest);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      } finally {
        unlinkSync(temp);
      }
    }
    this.db.prepare('INSERT OR IGNORE INTO files VALUES(?,?)').run(hash, mime);
    return '/files/' + hash;
  }
  file(url) {
    const match = /^\/files\/([0-9a-f]{64})$/.exec(url);
    if (!match) throw problem(404, '无效的资产地址。');
    const row = this.db.prepare('SELECT mime FROM files WHERE hash=?').get(match[1]);
    if (!row) throw problem(404, '找不到资产文件。');
    return { mime: row.mime, bytes: readFileSync(join(this.blobs, match[1])) };
  }
  putCard(card) {
    this.db
      .prepare('INSERT OR IGNORE INTO assets VALUES(?,?,?)')
      .run(card.id, card.version, JSON.stringify(card));
    return card;
  }
  cards() {
    return this.db
      .prepare('SELECT card FROM assets ORDER BY id, version DESC')
      .all()
      .map((r) => JSON.parse(r.card));
  }
  vector(key) {
    const row = this.db.prepare('SELECT vector FROM embeddings WHERE content_key=?').get(key);
    return row ? JSON.parse(row.vector) : null;
  }
  putVector(key, vec) {
    this.db.prepare('INSERT OR REPLACE INTO embeddings VALUES(?,?)').run(key, JSON.stringify(vec));
  }
  approval(id, version) {
    const row = this.db
      .prepare('SELECT receipt FROM scene_approvals WHERE project=? AND version=?')
      .get(id, version);
    return row ? JSON.parse(row.receipt) : null;
  }
  approvals(id) {
    return this.db
      .prepare('SELECT receipt FROM scene_approvals WHERE project=? ORDER BY version DESC')
      .all(id)
      .map((row) => JSON.parse(row.receipt));
  }
  putApproval(receipt) {
    this.db
      .prepare('INSERT INTO scene_approvals VALUES(?,?,?)')
      .run(receipt.projectId, receipt.sceneVersion, JSON.stringify(receipt));
  }
  archiveLegacyApprovals() {
    for (const { id, status } of this.list()) {
      if (status !== 'complete') continue;
      this.transaction(() => {
        const p = this.get(id),
          version = p.reviewedVersion;
        if (
          !p.witness ||
          !version ||
          p.scene?.version !== version ||
          p.witness.version !== version ||
          this.approval(id, version)
        )
          return;
        // Older releases kept just the latest witness. Label this snapshot's provenance explicitly.
        this.putApproval({
          projectId: id,
          sceneVersion: version,
          sceneUrl: this.saveFile(Buffer.from(JSON.stringify(p.scene)), 'application/json'),
          witness: p.witness,
          approvedAt: p.events.findLast((e) => e.kind === 'review')?.time ?? null,
          legacy: true,
        });
      });
    }
  }
  close() {
    this.db.close();
  }
}

export function log(p, kind, message, taskKey, more = {}) {
  p.events.push({ id: newId(), time: now(), kind, message, taskKey, ...more });
}
export function imageUpload(upload) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z\d+/=]+)$/.exec(upload?.dataUrl || '');
  if (!m) throw problem(400, '参考图需要 PNG、JPEG 或 WebP 格式。');
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length < 12 || bytes.length > 10 * 1024 * 1024)
    throw problem(400, '参考图大小需要在 10 MB 以内。');
  const mime = m[1];
  const valid =
    mime === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : mime === 'image/jpeg'
        ? bytes[0] === 255 && bytes[1] === 216
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw problem(400, '图片内容与所标注的格式不符。');
  return { bytes, mime };
}
