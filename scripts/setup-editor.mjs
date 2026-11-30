import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function installBridge(engine, projectPath) {
  if (!['cocos', 'unity'].includes(engine) || !projectPath) {
    throw new Error('用法：npm run setup:editor -- cocos|unity "目标工程目录"');
  }
  const root = await realpath(projectPath);
  const unity = engine === 'unity';
  if (unity) {
    const version = await readFile(join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8');
    if (!/^m_EditorVersion:\s*6000\./m.test(version)) throw new Error('请选择 Unity 6 工程目录。');
  } else {
    const project = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (!/^3\.8\./.test(project.creator?.version)) throw new Error('请选择 Cocos Creator 3.8 工程目录。');
  }
  const source = fileURLToPath(new URL(`../capabilities/mcp/${engine}-studio-bridge/`, import.meta.url));
  const { name } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const parent = join(root, unity ? 'Packages' : 'extensions');
  await mkdir(parent, { recursive: true });
  if (!(await lstat(parent)).isDirectory()) throw new Error(`请选择包含实际目录的工程：${parent}`);
  const target = join(parent, name);
  async function existingBridge() {
    const current = await statIfPresent(target);
    if (!current) return false;
    const manifest = join(target, 'package.json');
    if (current.isDirectory() && (await statIfPresent(manifest))?.isFile() &&
        JSON.parse(await readFile(manifest, 'utf8')).name === name) return true;
    throw new Error(`目标位置已被占用：${target}`);
  }
  if (await existingBridge()) return { target, installed: false };
  const stage = await mkdtemp(join(parent, '.playable-studio-'));
  try {
    await cp(source, stage, { recursive: true, filter: p => basename(p) !== '.DS_Store' });
    try {
      await rename(stage, target);
    } catch (error) {
      if (await existingBridge()) return { target, installed: false };
      throw error;
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return { target, installed: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { target, installed } = await installBridge(...process.argv.slice(2));
    console.log(installed ? '已安装项目桥接插件：' + target : '工程已包含同名桥接插件，保留现有版本：' + target);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
