import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { problem } from '../core/errors.mjs';
import { now } from '../core/events.mjs';
import { readFile, saveFile } from './files.mjs';
import { ModelGeometryStore } from './model-geometry.mjs';
import { isSceneAsset } from '../shared/scene-kind.js';

export { problem } from '../core/errors.mjs';
export { now, newId, log } from '../core/events.mjs';
export { imageUpload } from './files.mjs';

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
      CREATE TABLE IF NOT EXISTS model_measurements(model_url TEXT PRIMARY KEY, geometry_url TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS embeddings(content_key TEXT PRIMARY KEY, vector TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_settings(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_catalogs(provider TEXT PRIMARY KEY, credential_tag TEXT NOT NULL,
        fetched_at TEXT NOT NULL, catalog TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scene_approvals(project TEXT NOT NULL, version INTEGER NOT NULL,
        receipt TEXT NOT NULL, PRIMARY KEY(project,version));
    `);
    this.geometry = new ModelGeometryStore(this);
    this.migrateSceneBreakdowns();
  }
  migrateSceneBreakdowns() {
    this.transaction(() => {
      const rows = this.db.prepare(`SELECT id, state FROM projects
        WHERE json_type(state, '$.segmentProposals') IS NOT NULL
           OR json_type(state, '$.componentModels') IS NOT NULL`).all();
      const update = this.db.prepare('UPDATE projects SET state = ? WHERE id = ?');
      for (const row of rows) {
        const project = JSON.parse(row.state);
        const scenes = new Set((project.spec?.assets || []).filter(isSceneAsset).map(asset => asset.id));
        const breakdowns = project.sceneBreakdowns ?? [];
        for (const old of project.segmentProposals || []) {
          if (!scenes.has(old.assetKey) || breakdowns.some(item => item.sceneKey === old.assetKey && item.version === old.version)) continue;
          const { assetKey, parts, partImages, ...rest } = old;
          breakdowns.push({ ...rest, sceneKey: assetKey, assetNames: parts ?? [], assetImages: partImages ?? [] });
        }
        if (breakdowns.length) project.sceneBreakdowns = breakdowns;
        if (project.events) {
          project.events = project.events.filter(event => event.step !== 'component-model' &&
            (event.step !== 'segment-proposal' || scenes.has(event.assetKey)));
          for (const event of project.events) {
            if (event.step !== 'segment-proposal') continue;
            event.step = 'scene-breakdown';
            event.sceneKey = event.assetKey;
            event.taskKey = 'scene-breakdown:' + event.sceneKey;
            delete event.assetKey;
          }
        }
        delete project.segmentProposals;
        delete project.componentModels;
        update.run(this.geometry.stringify(project), row.id);
      }
    });
  }
  create(project) {
    this.db
      .prepare('INSERT INTO projects VALUES(?,?,?)')
      .run(project.id, this.geometry.stringify(project), project.updatedAt);
    return project;
  }
  get(id) {
    const row = this.db.prepare('SELECT state FROM projects WHERE id=?').get(id);
    if (!row) throw problem(404, '找不到该项目。');
    return this.geometry.parse(row.state);
  }
  runnableProjects() {
    // Project JSON includes scene data and model history. Only decode the
    // projects the scheduler can actually advance, including opted-in drafts.
    return this.db.prepare(`
      SELECT id FROM projects WHERE json_extract(state, '$.status') = 'running'
      OR (json_extract(state, '$.status') = 'draft' AND EXISTS (
        SELECT 1 FROM json_each(state, '$.tasks') AS task
        WHERE json_extract(task.value, '$.viewAngle') IS NOT NULL
          AND json_extract(task.value, '$.status') IN ('queued', 'waiting')
      )) ORDER BY updated_at DESC`).all();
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
  change(id, edit, guard) {
    return this.transaction(() => {
      const p = this.get(id);
      if (guard && !guard(p)) return null;
      edit(p);
      p.updatedAt = now();
      this.db
        .prepare('UPDATE projects SET state=?,updated_at=? WHERE id=?')
        .run(this.geometry.stringify(p), p.updatedAt, id);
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
  modelMeasurement(url) {
    return this.db.prepare('SELECT geometry_url FROM model_measurements WHERE model_url=?').get(url)?.geometry_url;
  }
  putModelMeasurement(url, geometryUrl) {
    this.db.prepare('INSERT OR IGNORE INTO model_measurements VALUES(?,?)').run(url, geometryUrl);
  }
  saveFile(bytes, mime) {
    return saveFile(this.db, this.blobs, bytes, mime);
  }
  file(url) {
    return readFile(this.db, this.blobs, url);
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
  modelSettings() {
    return this.db.prepare('SELECT revision, state FROM model_settings WHERE id=1').get();
  }
  putModelSettings(revision, state) {
    this.db.prepare('INSERT OR REPLACE INTO model_settings VALUES(1,?,?)').run(revision, JSON.stringify(state));
  }
  providerCatalog(id, tag) {
    const row = this.db.prepare('SELECT catalog, fetched_at FROM provider_catalogs WHERE provider=? AND credential_tag=?')
      .get(id, tag);
    return row ? { ...JSON.parse(row.catalog), fetchedAt: row.fetched_at } : null;
  }
  putProviderCatalog(id, tag, catalog) {
    this.db.prepare('INSERT OR REPLACE INTO provider_catalogs(provider,credential_tag,fetched_at,catalog) VALUES(?,?,?,?)')
      .run(id, tag, now(), JSON.stringify(catalog));
  }
  deleteProviderCatalog(id) {
    this.db.prepare('DELETE FROM provider_catalogs WHERE provider=?').run(id);
  }
  pendingMediaProviders() {
    const pins = this.db.prepare(`
      SELECT DISTINCT json_extract(task.value, '$.mediaRoute.providerId') AS id
      FROM projects, json_each(projects.state, '$.tasks') AS task
      WHERE json_extract(task.value, '$.mediaRoute.providerId') IS NOT NULL
        AND json_extract(task.value, '$.requestKey') IS NOT NULL
        AND NOT coalesce(json_extract(task.value, '$.terminalFailure'), 0)
        AND json_extract(task.value, '$.status') NOT IN ('done', 'skipped')`).all().map(row => row.id);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_reservations'").get())
      pins.push(...this.db.prepare('SELECT DISTINCT provider_id AS id FROM media_reservations').all().map(row => row.id));
    return pins;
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
          sceneUrl: this.saveFile(Buffer.from(this.geometry.stringify(p.scene)), 'application/json'),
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
