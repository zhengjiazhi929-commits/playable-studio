// Install once with npm run setup:bge. Queries subsequently run entirely on this machine.
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cliSettings } from '../apps/api/server.mjs';
import { bgePaths, bgeCacheId, encodeBge } from '../assets/embeddings/bge.mjs';

const { env } = cliSettings();
const { directory, marker, python } = bgePaths(env);
const files = [
  {
    name: 'model.onnx',
    url: 'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/onnx/model.onnx',
    sha: '69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a',
  },
  {
    name: 'tokenizer.json',
    url: 'https://huggingface.co/BAAI/bge-small-zh-v1.5/resolve/7999e1d3359715c523056ef9478215996d62a620/tokenizer.json',
    sha: '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  },
];

async function run(program, args) {
  const cp = spawn(program, args, { stdio: 'inherit' });
  return new Promise((done, fail) => {
    cp.once('error', fail);
    cp.once('close', (code) => (code === 0 ? done() : fail(Error(program + ' 退出，状态 ' + code))));
  });
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest('hex');
}

async function installFile({ name, url, sha }) {
  const dest = join(directory, name);
  if (existsSync(dest) && (await sha256(dest)) === sha) return;
  const temp = dest + '.' + randomUUID() + '.part';
  try {
    console.log('下载并校验 ' + name);
    await run('curl', [
      '--fail',
      '--location',
      '--show-error',
      '--silent',
      '--retry',
      '3',
      '--connect-timeout',
      '20',
      '--max-time',
      '900',
      '--output',
      temp,
      url,
    ]);
    if ((await sha256(temp)) !== sha) throw Error(name + ' 的 SHA256 与固定版本不符。');
    await rename(temp, dest);
  } finally {
    await rm(temp, { force: true });
  }
}

await mkdir(directory, { recursive: true });
// An OS-backed transaction serializes installers, including after an interrupted setup.
const lock = new DatabaseSync(join(directory, 'setup.sqlite'));
try {
  lock.exec('BEGIN IMMEDIATE');
  for (const file of files) await installFile(file);
  if (!existsSync(python)) {
    const interpreter = env.STUDIO_BGE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    await run(interpreter, ['-m', 'venv', join(directory, 'venv')]);
  }
  console.log('检查本地 CPU 推理依赖（Python 3.9–3.12）');
  await run(python, [
    '-m',
    'pip',
    '--disable-pip-version-check',
    'install',
    '--only-binary=:all:',
    'numpy==1.26.4',
    'onnxruntime==1.19.2',
    'tokenizers==0.19.1',
  ]);
  const [vector] = await encodeBge(['用于核对安装的本地三维道具'], env);
  if (Math.abs(Math.hypot(...vector) - 1) > 0.0001) throw Error('BGE 归一化向量检查失败。');
  const temp = marker + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify({ cacheId: bgeCacheId }) + '\n');
  await rename(temp, marker);
  console.log('BGE 已就绪，实测 512 维向量：' + directory);
} finally {
  lock.close();
}
