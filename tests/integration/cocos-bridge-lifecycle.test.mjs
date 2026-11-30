import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const folder = new URL('../../capabilities/mcp/cocos-studio-bridge/', import.meta.url);
const script = await readFile(new URL('main.cjs', folder), 'utf8');
const manifest = JSON.parse(await readFile(new URL('package.json', folder), 'utf8'));
const nodeRequire = createRequire(new URL('main.cjs', folder));

// Exercise the shipped extension lifecycle and real HTTP server without starting the editor.
function fixture(port = 0) {
  const process = { env: { STUDIO_ENGINE_BRIDGE_PORT: String(port) }, argv: [] };
  const servers = [], warnings = [], editorMessages = [];
  const editor = { Project: { path: '/test/team-game' }, Message: {
    request(...args) { editorMessages.push(args); throw Error('unexpected scene access'); },
  } };
  function newModule() {
    const exports = {};
    vm.runInNewContext(script, {
      exports, process, Buffer, Editor: editor,
      console: { log() {}, warn(message) { warnings.push(message); } },
      require: name => name === 'node:http' ? {
        createServer(handler) {
          const server = http.createServer(handler);
          servers.push(server);
          return server;
        },
      } : nodeRequire(name),
    });
    return exports;
  }
  return { process, servers, warnings, editorMessages, newModule };
}

test('loading a project starts one loopback bridge; stopping survives extension reload, then Start resumes it', async t => {
  const editor = fixture();
  let extension = editor.newModule();
  t.after(() => extension.unload());
  await Promise.all([extension.load(), extension.load()]);
  assert.equal(editor.servers.length, 1);
  const { address, port } = editor.servers[0].address();
  assert.equal(address, '127.0.0.1');
  const url = 'http://' + address + ':' + port + '/mcp';
  for (const method of ['initialize', 'tools/list']) {
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    if (method === 'initialize') assert.deepEqual(result.serverInfo, { name: manifest.name, version: manifest.version });
    else assert.ok(result.tools.find(tool => tool.name === 'art_read_scene'));
  }
  await extension.methods.stop();
  await extension.unload();
  extension = editor.newModule();
  await extension.load();
  assert.equal(editor.servers.length, 1);
  assert.equal(editor.servers[0].listening, false);
  await extension.methods.start();
  assert.equal(editor.servers[1].listening, true);
  await extension.unload();
  assert.equal(editor.servers[1].listening, false);
  extension = editor.newModule();
  await extension.load();
  assert.equal(editor.servers[2].listening, true);
  assert.deepEqual(editor.editorMessages, []);
});

test('a busy port leaves the other project untouched and a manual retry succeeds after it is released', async t => {
  const first = fixture();
  const original = first.newModule();
  t.after(() => original.unload());
  await original.load();
  const second = fixture(first.servers[0].address().port);
  const extension = second.newModule();
  t.after(() => extension.unload());
  await Promise.all([extension.load(), extension.load()]);
  assert.equal(second.warnings.length, 1);
  assert.match(second.warnings[0], /端口.*已被占用/);
  assert.equal(first.servers[0].listening, true);
  assert.equal(second.servers[0].listening, false);
  await original.unload();
  await extension.methods.start();
  assert.equal(second.servers[1].listening, true);
});

test('build-only processes skip auto-start and stopping while opening releases the listener', async t => {
  const editor = fixture();
  const extension = editor.newModule();
  t.after(() => extension.unload());
  editor.process.argv.push('--build', 'platform=web-desktop');
  await extension.load();
  assert.equal(editor.servers.length, 0);
  editor.process.argv.length = 0;
  const start = extension.load(), cancelled = extension.unload();
  await Promise.all([start, cancelled]);
  assert.equal(editor.servers[0].listening, false);
  await extension.load();
  assert.equal(editor.servers[1].listening, true);
});
