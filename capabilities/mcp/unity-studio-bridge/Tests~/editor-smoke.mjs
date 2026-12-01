// Run with a licensed Unity 6 Editor. Keep the throwaway project and log for inspection.
import { mkdtemp, mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { encodeFixture } from '../../../tools/model-production/glb.mjs';

const executable = process.argv[2];
if (!executable) throw Error('请提供 Unity 可执行文件路径。');
const dir = await mkdtemp(join(tmpdir(), 'playable-unity-smoke-'));
const editor = join(dir, 'Assets', 'Editor');
await mkdir(editor, { recursive: true });
await mkdir(join(dir, 'Packages'));
await writeFile(join(dir, '.studio-smoke'), '');
await writeFile(join(dir, 'oven.glb'), encodeFixture({ id: 'oven', kind: 'oven', name: 'Oven', parts: ['body', 'door'] }));
const pkg = fileURLToPath(new URL('../', import.meta.url)).replaceAll('\\', '/');
await writeFile(join(dir, 'Packages', 'manifest.json'), JSON.stringify({
  dependencies: { 'com.playablestudio.scene-bridge': 'file:' + pkg }
}));
await copyFile(new URL('BridgeSmoke.cs', import.meta.url), join(editor, 'BridgeSmoke.cs'));
await writeFile(join(editor, 'Tests.asmref'), JSON.stringify({ reference: 'PlayableStudio.Bridge.Editor' }));
const log = join(dir, 'unity.log');
console.log('Unity 临时测试项目', dir);
const run = spawnSync(resolve(executable), ['-batchmode', '-quit', '-projectPath', dir,
  '-executeMethod', 'PlayableStudio.Editor.BridgeSmoke.Run', '-logFile', log], { stdio: 'inherit' });
if (run.error) throw run.error;
const evidence = await readFile(log, 'utf8');
if (run.status !== 0 || !evidence.includes('STUDIO_UNITY_SMOKE_OK')) {
  console.error(evidence.split('\n').filter(line => /No valid Unity Editor license|error CS\d+|STUDIO_UNITY_SMOKE_FAILED/.test(line)).slice(-10).join('\n'));
  throw Error('Unity 编辑器验收未通过。查看日志 ' + log);
}
console.log('Unity 原生建场、局部修改、GLB 材质、重新开场、冲突与镜头截图通过。');
