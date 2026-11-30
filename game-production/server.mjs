import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, dirname, extname, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { Repository, problem, log } from './core/db.mjs';
import { stageWitness } from './core/scene-acceptance.mjs';
import { assetRequirements } from './core/asset-requirements.mjs';
import { Harness } from './core/harness.mjs';
import { validateModel } from './model-production/tools.mjs';
import { exportScene } from './scene/tools.mjs';
import { syncToEngine } from './core/engine-bridge.mjs';
import { extractBrief } from './core/brief-text.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
// A pull renames tracked source files but leaves ignored databases and configuration in place.
function persistedFile(appDirectory, relative) {
  const current = resolve(appDirectory, relative);
  if (existsSync(current)) return current;
  const previous = resolve(appDirectory, '..', 'art-studio', relative);
  return existsSync(previous) ? previous : current;
}

export function cliSettings(appDirectory = root, ambient = process.env) {
  const envFile = persistedFile(appDirectory, '.env');
  const fileSettings = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
  const env = { ...fileSettings, ...ambient };
  const directory = env.STUDIO_DATA_DIR
    ? resolve(ambient.STUDIO_DATA_DIR ? process.cwd() : dirname(envFile), env.STUDIO_DATA_DIR)
    : dirname(persistedFile(appDirectory, '.art-data/studio.sqlite'));
  return { directory, env };
}

const mimeTypes = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};
async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 48 * 1024 * 1024) throw problem(413, '上传大小超出限制。');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (!data || Array.isArray(data) || typeof data !== 'object') throw Error();
    return data;
  } catch {
    throw problem(400, '请求需要一个 JSON 对象。');
  }
}
function send(res, status, bytes, type, extra = {}) {
  res.writeHead(status, {
    'content-type': type,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(bytes);
}
const json = (res, v, code = 200) => send(res, code, JSON.stringify(v), 'application/json; charset=utf-8');
function importAsset(repo, input) {
  const name = String(input.name || '')
    .trim()
    .slice(0, 80);
  const src = input.file?.dataUrl ?? input.dataUrl ?? '';
  const m = /^data:[^;,]*;base64,([a-zA-Z0-9+/=]+)$/.exec(src);
  if (!name || !m) throw problem(400, '请输入模型名称并选择 GLB 文件。');
  const bytes = Buffer.from(m[1], 'base64');
  if (bytes.length > 32 * 1024 * 1024) throw problem(413, '单个 GLB 最大为 32 MB。');
  const parts = input.parts ?? ['body'],
    tags = input.tags ?? [];
  if (
    ![parts, tags].every(
      (arr) =>
        Array.isArray(arr) &&
        arr.length <= 32 &&
        arr.every((v) => typeof v === 'string' && v.trim() && v.length <= 80),
    )
  )
    throw problem(400, '分件或标签格式无效。');
  const asset = {
    name,
    kind: String(input.kind || 'prop').slice(0, 40),
    parts: parts.length ? parts : ['body'],
  };
  const validation = validateModel(bytes, asset);
  if (!validation.ok) throw problem(422, '模型校验失败：' + validation.issues.join('；'));
  return repo.transaction(() => {
    const id =
      input.assetId || 'lib-' + createHash('sha256').update(name).update(bytes).digest('hex').slice(0, 20);
    if (!/^lib-[a-z0-9_-]{1,64}$/.test(id)) throw problem(400, '资产标识无效。');
    const prev = repo.cards().find((c) => c.id === id);
    if (input.assetId && (!prev || prev.version !== input.expectedVersion))
      throw problem(409, '资产版本已经变化，请重新选择。');
    const url = repo.saveFile(bytes, 'model/gltf-binary');
    if (prev?.url === url && !input.assetId) return prev;
    return repo.putCard({
      ...asset,
      id,
      version: (prev?.version || 0) + 1,
      tags,
      description: String(input.description || name).slice(0, 1000),
      requirements: assetRequirements(input.requirements),
      styleVersion: String(input.styleVersion || '').slice(0, 120),
      url,
      source: 'upload',
      evidence: validation.evidence,
    });
  });
}
export function createStudio({ directory, env = process.env, ...options } = {}) {
  const dataDirectory = directory || env.STUDIO_DATA_DIR || dirname(persistedFile(root, '.art-data/studio.sqlite'));
  const repo = new Repository(resolve(dataDirectory));
  const harness = new Harness(repo, env, options);
  repo.archiveLegacyApprovals();
  harness.seed();
  harness.recover();
  const handler = async (req, res) => {
    const host = req.headers.host || '',
      local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
    if (!local.test(host)) throw problem(403, '仅接受本机工作台请求。');
    const url = new URL(req.url, 'http://' + host),
      path = decodeURIComponent(url.pathname),
      method = req.method;
    if (req.headers.origin && req.headers.origin !== 'http://' + host)
      throw problem(403, '仅接受工作台自己的来源。');
    if (path === '/api/status' && method === 'GET')
      return json(res, {
        integrations: harness.integration,
        embeddingBackend: harness.search.remote ? '公司 Embedding' : harness.search.name,
        workers: { main: true, art: true, scene: true, gameplay: false },
        orchestrator: 'backend',
        agents: [
          { role: 'planning', name: '制作规划 Agent', taskRole: 'main' },
          { role: 'art', name: '3D 美术 Agent', taskRole: 'art' },
          { role: 'scene', name: '地编 Agent', taskRole: 'scene' },
        ],
      });
    if (path === '/api/brief-text' && method === 'POST')
      return json(res, extractBrief((await body(req)).file));
    if (path === '/api/projects') {
      if (method === 'GET') return json(res, { projects: repo.list() });
      if (method === 'POST') return json(res, harness.create(await body(req)), 201);
    }
    if (path === '/api/library') {
      if (method === 'GET')
        return json(
          res,
          await harness.search.find(url.searchParams.get('q') || '', {
            connected: url.searchParams.get('mode') === 'connected',
            limit: 40,
          }),
        );
      if (method === 'POST') return json(res, importAsset(repo, await body(req)), 201);
    }
    const route = /^\/api\/projects\/([a-z0-9-]+)(?:\/([a-z-]+)(?:\/([^/]+))?)?$/.exec(path);
    if (route) {
      const [, id, op, key] = route;
      if (!op && method === 'GET') return json(res, repo.get(id));
      if (op === 'approvals' && method === 'GET') {
        repo.get(id);
        return json(res, { approvals: repo.approvals(id) });
      }
      if (op === 'context' && method === 'GET') {
        const p = repo.get(id),
          t = p.tasks.find((t) => t.key === key);
        if (!t) throw problem(404, '未找到任务。');
        return json(res, harness.context(p, t));
      }
      if (op === 'export' && method === 'GET') {
        const p = repo.get(id);
        if (!p.scene || !['review', 'complete'].includes(p.status))
          throw problem(409, '场景资产核对后可导出。');
        const zip = await exportScene({
          scene: p.scene,
          title: p.title,
          loadModel: (u) => repo.file(u).bytes,
        });
        return send(res, 200, zip, 'application/zip', {
          'content-disposition': 'attachment; filename="art-scene-v' + p.scene.version + '.zip"',
        });
      }
      if (method === 'POST' || method === 'PATCH') {
        const input = await body(req);
        if (method === 'PATCH' && op === 'scene') return json(res, harness.manualScene(id, input));
        if (method === 'POST')
          switch (op) {
            case 'start':
              return json(res, harness.start(id));
            case 'retry':
              return json(res, harness.retry(id, input.taskKey));
            case 'matches':
              return json(res, harness.resolve(id, input));
            case 'replacement':
              return json(res, harness.replaceFailedAsset(id, input));
            case 'model-review':
              return json(res, await harness.reviewModel(id, input));
            case 'witness':
              return json(
                res,
                repo.change(id, (p) => {
                  if (harness.usesEditor(p)) throw problem(409, '已连接引擎的项目请使用目标镜头原始回执。');
                  stageWitness(p, repo, input);
                }),
              );
            case 'approve':
              return json(res, await harness.approve(id, input));
            case 'scene-agent':
              return json(res, await harness.editEngine(id, input));
            case 'engine-sync': {
              const p = repo.get(id);
              if (!p.scene || p.scene.version !== input.version)
                throw problem(409, '请重新选择希望同步的场景版本。');
              if (harness.usesEditor(p))
                return json(res, await harness.editEngine(id, { version: input.version, mode: 'build' }));
              return json(
                res,
                await harness.withEditor(id, async () => {
                  const receipt = await syncToEngine({ environment: env, project: p, repo });
                  return repo.change(id, (current) => {
                    if (current.scene.version !== input.version)
                      throw problem(409, '同步期间场景版本已变化。');
                    current.engineReceipt = receipt;
                    log(current, 'engine', '引擎已保存场景 v' + receipt.sceneVersion + '。');
                  });
                }),
              );
            }
          }
      }
    }
    if (path.startsWith('/api/')) throw problem(404, '未找到该接口。');
    if (method !== 'GET' && method !== 'HEAD') throw problem(405, '此路径只支持读取。');
    if (path.startsWith('/files/')) {
      const f = repo.file(path);
      return send(res, 200, method === 'HEAD' ? null : f.bytes, f.mime, {
        'cache-control': 'private, max-age=31536000, immutable',
      });
    }
    const vendor = path.startsWith('/vendor/three/');
    const base = resolve(root, vendor ? 'node_modules/three' : 'web');
    const relative = vendor
      ? path.slice('/vendor/three/'.length)
      : path === '/'
        ? 'index.html'
        : path.slice(1);
    if (relative.split('/').some((p) => p.startsWith('.')) || relative.includes('\\'))
      throw problem(404, '文件不存在。');
    const file = resolve(base, relative);
    if (!file.startsWith(base + sep)) throw problem(404, '文件不存在。');
    let bytes;
    try {
      bytes = await readFile(file);
    } catch {
      throw problem(404, '文件不存在。');
    }
    return send(
      res,
      200,
      method === 'HEAD' ? null : bytes,
      mimeTypes[extname(file)] || 'application/octet-stream',
    );
  };
  const server = http.createServer((req, res) =>
    handler(req, res).catch((err) => {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      json(res, { error: err.message || '服务异常', code: err.code || 'ERROR' }, status);
    }),
  );
  return {
    server,
    repo,
    harness,
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections();
      });
      await harness.settle();
      repo.close();
    },
  };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const settings = cliSettings();
  const app = createStudio(settings),
    port = Number(settings.env.PORT || 4388);
  app.server.listen(port, '127.0.0.1', () =>
    console.log('游戏制作平台 http://127.0.0.1:' + app.server.address().port),
  );
  for (const sig of ['SIGTERM', 'SIGINT'])
    process.once(sig, async () => {
      await app.close();
      process.exit(0);
    });
}
