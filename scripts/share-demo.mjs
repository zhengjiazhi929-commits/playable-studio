import http from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStudio } from '../apps/api/server.mjs';
import { body, json } from '../apps/api/http.mjs';
import { modelStages } from '../capabilities/models/settings.mjs';
import { MAX_MODEL_INPUT_IMAGES } from '../shared/model-views.js';
import { problem } from '../core/errors.mjs';

const cookieName = '__Host-playable_visit';
const cookieLifetime = 60 * 60 * 24 * 60;
const staticPath = /^\/(?:|index\.html|[\w-]+\.(?:js|css)|(?:pages|assets|shared|vendor\/three)\/[\w./-]+)$/;
const filePath = /^\/files\/[a-f0-9]{64}$/;
const projectPath = /^\/api\/projects\/[a-z0-9-]+(?:\/([a-z-]+)(?:\/[^/]+)?)?$/;
const allowedPosts = new Set(['plan', 'conversation', 'start', 'retry', 'matches', 'replacement', 'model-production',
  'concept-proposal', 'concept-views', 'scene-drafts', 'scene-breakdowns', 'game-sprites', 'model-review',
  'witness', 'approve', 'scene-control', 'scene-feedback']);
const allowedPatches = new Set(['asset-card', 'spec', 'scene-floors', 'scene']);
const idleTime = 15 * 60_000;
const publicStyle = '先明确道具的玩法用途、轮廓、配色和必需部件，再按项目参考图检查结果。';

function openStudio(directory) {
  return createStudio({
    directory,
    env: { STUDIO_EMBEDDING_MODE: 'keywords', STUDIO_MODEL_SETTINGS_KEY_FILE: join(directory, 'settings.key') },
    styleSkill: publicStyle,
  });
}

function loadSigningKey(directory) {
  const path = join(directory, 'visit.key');
  try { writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return readFileSync(path);
}

function visitorId(req, key) {
  const text = req.headers.cookie?.split(';').map(c => c.trim()).find(c => c.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const parts = /^([a-f0-9]{40})\.([a-f0-9]{64})$/.exec(text ?? '');
  if (!parts) return;
  const signature = createHmac('sha256', key).update(parts[1]).digest();
  if (timingSafeEqual(signature, Buffer.from(parts[2], 'hex'))) return parts[1];
}

function setVisitor(res, key) {
  const id = randomBytes(20).toString('hex');
  const signature = createHmac('sha256', key).update(id).digest('hex');
  res.setHeader('Set-Cookie', cookieName + '=' + id + '.' + signature + '; Path=/; Max-Age=' + cookieLifetime + '; Secure; HttpOnly; SameSite=Lax');
}

function allowedApi(path, method) {
  if (path === '/api/projects' || path === '/api/library') return ['GET', 'POST'].includes(method);
  if (path === '/api/brief-text') return method === 'POST';
  const match = projectPath.exec(path);
  if (!match) return false;
  const op = match[1];
  if (method === 'GET') return !op || ['asset-card', 'character-rig', 'approvals', 'context', 'export'].includes(op);
  if (method === 'PATCH') return allowedPatches.has(op);
  return method === 'POST' && allowedPosts.has(op);
}

const previewStatus = {
  publicDemo: true,
  maxModelInputImages: MAX_MODEL_INPUT_IMAGES,
  integrations: { model: false, embedding: false, art: false, engine: false },
  modelStages: Object.fromEntries(modelStages.map(key => [key,false])),
  editors: { cocos: { configured: false, connected: false }, unity: { configured: false, connected: false } },
  embeddingBackend: '关键词', embeddingBackends: { local:'关键词', connected:'未配置' },
  workers: { main: true, art: true, scene: true, gameplay: false }, orchestrator:'backend',
  agents: [{role:'planning',name:'制作规划 Agent',taskRole:'main'},{role:'art',name:'3D 美术 Agent',taskRole:'art'},{role:'scene',name:'地编 Agent',taskRole:'scene'}],
};

export function createSharedDemo(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const keys = loadSigningKey(directory);
  const common = openStudio(join(directory, '_fixtures'));
  const studios = new Map();

  function workspace(id, create) {
    let entry = studios.get(id);
    if (!entry) {
      const folder = join(directory, id);
      if (!existsSync(folder)) {
        if (!create) return;
        if (readdirSync(directory).filter(n=>/^[a-f0-9]{40}$/.test(n)).length >= 500)
          throw problem(503, '体验服务器空间已满，请联系分享者。');
      }
      if (studios.size >= 60) throw problem(503, '当前体验人数较多，请稍后再试。');
      entry = { studio: openStudio(folder), requests: 0 };
      studios.set(id, entry);
    }
    entry.touched = Date.now();
    return entry;
  }

  const cleanup = setInterval(() => {
    for (const [id, entry] of studios) {
      const h = entry.studio.harness;
      if (entry.requests || Date.now() - entry.touched < idleTime || h.active.size || h.draining.size) continue;
      studios.delete(id);
      entry.studio.close().catch(() => {});
    }
  }, 60_000).unref();

  function dispatch(studio, req, res) {
    // Only forward a fixed, in-process request after checking the public origin
    // and route. Neither the caller nor the tunnel can supply an upstream URL.
    req.headers.host = '127.0.0.1';
    delete req.headers.origin;
    studio.server.emit('request', req, res);
  }

  async function handle(req,res) {
    if (!req.url.startsWith('/') || req.url.startsWith('//')) throw problem(400,'请求地址无效。');
    const url = new URL(req.url,'http://localhost');
    const path = decodeURIComponent(url.pathname), method = req.method;
    res.setHeader('referrer-policy','no-referrer');
    res.setHeader('x-robots-tag','noindex, nofollow');
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('cache-control','private, no-store');
    res.setHeader('vary','Cookie');
    if (req.headers['sec-fetch-site'] === 'cross-site' && !['GET','HEAD'].includes(method))
      throw problem(403,'操作必须从体验页面发起。');
    if (req.headers.origin) {
      let origin;
      try { origin = new URL(req.headers.origin); } catch { throw problem(403,'无效的请求来源。'); }
      if (!['https:','http:'].includes(origin.protocol) ||
        (origin.host !== req.headers.host && req.headers['sec-fetch-site'] !== 'same-origin'))
        throw problem(403,'请求来源与体验页面不一致。');
    }
    const id = visitorId(req, keys);
    if (path === '/robots.txt') {res.writeHead(200,{'content-type':'text/plain'});res.end('User-agent: *\nDisallow: /\n');return;}
    if (path === '/api/status' && method === 'GET') return json(res,previewStatus);
    if (['GET','HEAD'].includes(method) && staticPath.test(path) && !path.includes('..')) {
      if ((path === '/' || path === '/index.html') && method === 'GET' && !id) setVisitor(res, keys);
      return dispatch(common,req,res);
    }
    const file = filePath.test(path) && ['GET','HEAD'].includes(method);
    if (!file && !allowedApi(path, method)) throw problem(403,'分享体验版仅提供独立项目的本地制作功能。');
    if (!id) throw problem(401,'请先打开平台首页以建立你的体验空间。');
    const writing = ['POST','PATCH'].includes(method);
    if (writing) {
      const size = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(size) || size < 0 || size > 12*1024*1024) throw problem(413,'单次提交上限为 12 MB。');
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        throw problem(415,'请使用 JSON 提交项目。');
    }
    const entry = workspace(id, writing && ['/api/projects','/api/library'].includes(path));
    if (!entry && path === '/api/projects' && method === 'GET') return json(res,{projects:[]});
    if (!entry && !file && !(path === '/api/library' && method === 'GET') && path !== '/api/brief-text')
      throw problem(404,'此工作区没有该项目。');
    const studio = entry?.studio ?? common;
    if (entry) {
      entry.requests++;
      let finished = false;
      const release = () => { if (!finished) {finished=true;entry.requests--;entry.touched=Date.now();} };
      res.once('finish',release);
      res.once('close',release);
    }
    if (path === '/api/projects' && method === 'POST') {
      const input = await body(req,12*1024*1024);
      if (input.mode && input.mode !== 'local') throw problem(403,'分享体验版仅支持本地样例模式。');
      if (studio.repo.list().length >= 30) throw problem(429,'每个体验空间最多可建 30 个项目。');
      return json(res,studio.harness.create({...input,mode:'local'}),201);
    }
    if (file) res.setHeader('content-security-policy',"default-src 'none'; sandbox");
    return dispatch(studio,req,res);
  }

  const server = http.createServer((req,res)=>handle(req,res).catch(e=>{
    if (res.headersSent) return res.destroy();
    json(res,{error:e.status ? e.message : '体验服务遇到问题，请稍后重试。'},e.status || 500);
  }));
  server.requestTimeout = 30_000;
  return { server, async close(){
    clearInterval(cleanup);
    if (server.listening) await new Promise(resolveClose=>{server.close(resolveClose);server.closeIdleConnections();});
    await Promise.all([common,...Array.from(studios.values(),v=>v.studio)].map(app=>app.close()));
  }};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const folder = process.env.SHARE_DATA_DIR || join(homedir(),'Library','Application Support','Playable Studio Share','workspaces');
  const port = Number(process.env.SHARE_PORT || 4389);
  const demo = createSharedDemo(resolve(folder));
  demo.server.listen(port,'127.0.0.1', ()=>console.log('分享体验入口已就绪：127.0.0.1:' + demo.server.address().port));
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>demo.close());
}
