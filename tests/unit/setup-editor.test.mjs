import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installBridge } from '../../scripts/setup-editor.mjs';

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'studio-test-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('Cocos extension is shareable and repeated installs preserve local changes', async t => {
  const root = await project(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ creator: { version: '3.8.8' } }));
  const { target, installed } = await installBridge('cocos', root);
  assert.equal(installed, true);
  assert.match(await readFile(join(target, 'main.cjs'), 'utf8'), /art_read_scene/);
  await writeFile(join(target, 'scene.cjs'), 'team changes');
  assert.equal((await installBridge('cocos', root)).installed, false);
  assert.equal(await readFile(join(target, 'scene.cjs'), 'utf8'), 'team changes');
});

test('Unity installs the embedded package without adding machine-specific manifest dependencies', async t => {
  const root = await project(t);
  await mkdir(join(root, 'ProjectSettings'));
  await mkdir(join(root, 'Packages'));
  await writeFile(join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.1.0f1\n');
  const manifest = join(root, 'Packages', 'manifest.json');
  await writeFile(manifest, '{"dependencies":{}}');
  const results = await Promise.all([installBridge('unity', root), installBridge('unity', root)]);
  assert.equal(results.filter(r => r.installed).length, 1);
  const target = join(root, 'Packages', 'com.playablestudio.scene-bridge');
  assert.equal(JSON.parse(await readFile(join(target, 'package.json'))).name, 'com.playablestudio.scene-bridge');
  assert.match(await readFile(join(target, 'Editor', 'BridgeServer.cs'), 'utf8'), /Start Unity Bridge/);
  assert.equal(await readFile(manifest, 'utf8'), '{"dependencies":{}}');
});

test('rejects an unsupported project and avoids writes through a linked extensions directory', async t => {
  const root = await project(t);
  const manifest = join(root, 'package.json');
  await writeFile(manifest, '{"name":"ordinary-npm-project"}');
  await assert.rejects(installBridge('cocos', root), /Cocos Creator/);
  const elsewhere = await project(t);
  await symlink(elsewhere, join(root, 'extensions'), 'junction');
  await writeFile(manifest, '{"creator":{"version":"3.8.7"}}');
  await assert.rejects(installBridge('cocos', root), /实际目录/);
  assert.deepEqual(await readdir(elsewhere), []);
});

test('upgrading a manual-start bridge keeps local customizations in an unscanned backup', async t => {
  const root = await project(t);
  await writeFile(join(root, 'package.json'), '{"creator":{"version":"3.8.8"}}');
  const target = join(root, 'extensions', 'studio-scene-bridge');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'package.json'), '{"name":"studio-scene-bridge","version":"1.0.0"}');
  await writeFile(join(target, 'main.cjs'), 'team changes');
  await assert.rejects(installBridge('cocos', root), /--upgrade/);
  const { backup } = await installBridge('cocos', root, '--upgrade');
  assert.ok(backup.startsWith(join(await realpath(root), '.playable-studio-backup-')));
  assert.equal(await readFile(join(backup, 'main.cjs'), 'utf8'), 'team changes');
  assert.equal(JSON.parse(await readFile(join(target, 'package.json'))).version, '1.1.0');
  assert.equal((await installBridge('cocos', root, '--upgrade')).installed, false);
});
