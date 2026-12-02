import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, dirname, extname, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { problem } from '../../core/errors.mjs';
import { Repository } from '../../storage/database.mjs';
import { Harness } from '../../core/orchestrator.mjs';
import { gameplayRole } from '../../agents/gameplay/role.mjs';
import { extractBrief } from '../../capabilities/tools/documents/brief-text.mjs';
import { body, json, send } from './http.mjs';
import { projectRoute } from './routes/projects.mjs';
import { libraryRoute } from './routes/library.mjs';
import { probeEditors } from '../../capabilities/mcp/client/engine-bridge.mjs';
import { ModelSettings, modelStages } from '../../capabilities/models/settings.mjs';
import { ModelCatalog } from '../../capabilities/models/model-catalog.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
// A pull renames tracked source files but leaves ignored databases and configuration in place.
function persistedFile(appDirectory, relative) {
  const candidates = ['', 'game-production', 'art-studio'].map((folder) =>
    resolve(appDirectory, folder, relative),
  );
  return candidates.find((file) => existsSync(file)) ?? candidates[0];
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
export function createStudio({ directory, env = process.env, ...options } = {}) {
  const dataDirectory = directory || env.STUDIO_DATA_DIR || dirname(persistedFile(root, '.art-data/studio.sqlite'));
  const repo = new Repository(resolve(dataDirectory));
  const modelSettings = new ModelSettings(repo, env);
  const modelCatalog = new ModelCatalog(modelSettings);
  const harness = new Harness(repo, env, { ...options, modelSettings });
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
    if (path === '/api/model-settings') {
      if (method === 'GET') return json(res, modelSettings.publicView());
      if (method !== 'PUT') throw problem(405, '模型设置支持 GET 和 PUT。');
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        throw problem(415, '模型设置需要 application/json。');
      const settings = modelSettings.save(await body(req, 512 * 1024));
      for (const provider of settings.providers) harness.capacity?.setLimit(provider.id, provider.concurrency);
      harness.kick();
      return json(res, settings);
    }
    const providerCatalog = path.match(/^\/api\/model-settings\/providers\/([A-Za-z0-9][\w-]{0,79})\/models$/);
    if (providerCatalog) {
      if (method !== 'GET') throw problem(405, '模型列表只支持读取。');
      return json(res, await modelCatalog.list(providerCatalog[1]));
    }
    if (path === '/api/status' && method === 'GET')
      return json(res, {
        integrations: harness.integration,
        modelStages: Object.fromEntries(modelStages.map(stage => [stage, modelSettings.resolve(stage).configured])),
        maxModelInputImages: modelSettings.resolve('model').maxInputImages,
        editors: await probeEditors(env),
        embeddingBackend: harness.search.name,
        embeddingBackends: harness.search.backends,
        workers: { main: true, art: true, scene: true, gameplay: gameplayRole.enabled },
        orchestrator: 'backend',
        agents: [
          { role: 'planning', name: '制作规划 Agent', taskRole: 'main' },
          { role: 'art', name: '3D 美术 Agent', taskRole: 'art' },
          { role: 'scene', name: '地编 Agent', taskRole: 'scene' },
        ],
      });
    if (path === '/api/brief-text' && method === 'POST')
      return json(res, extractBrief((await body(req)).file));
    if (path === '/api/library') return libraryRoute(req, res, url, { repo, harness });
    if (path === '/api/projects' || path.startsWith('/api/projects/'))
      return projectRoute(req, res, path, { repo, harness, env });
    if (path.startsWith('/api/')) throw problem(404, '未找到该接口。');
    if (method !== 'GET' && method !== 'HEAD') throw problem(405, '此路径只支持读取。');
    if (path.startsWith('/files/')) {
      const f = repo.file(path);
      return send(res, 200, method === 'HEAD' ? null : f.bytes, f.mime, {
        'cache-control': 'private, max-age=31536000, immutable',
      });
    }
    if (['/shared/character-kind.js', '/shared/scene-kind.js', '/shared/scene-floor-issues.js', '/shared/model-views.js'].includes(path)) {
      const bytes = method === 'HEAD' ? null : await readFile(resolve(root, path.slice(1)));
      return send(res, 200, bytes, mimeTypes['.js']);
    }
    const vendor = path.startsWith('/vendor/three/');
    const base = resolve(root, vendor ? 'node_modules/three' : 'apps/web');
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
    modelSettings,
    async close() {
      const httpClosed = new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections();
      });
      // Closing the capacity queue also releases HTTP handlers waiting for a provider slot.
      await Promise.all([httpClosed, harness.settle()]);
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
