import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const bgeCacheId = 'BAAI/bge-small-zh-v1.5:75c43b069aac4d136ba6bc1122f995fedcfd2781:fp32-cls-l2-v1';
const script = fileURLToPath(new URL('./encode-bge.py', import.meta.url));

export function bgePaths(env) {
  const directory = env.STUDIO_BGE_DIR
    ? resolve(env.STUDIO_BGE_DIR)
    : join(homedir(), '.cache', 'playable-studio', 'bge-small-zh-v1.5');
  const executable = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  return {
    directory,
    python: join(directory, 'venv', executable),
    marker: join(directory, 'installed.json'),
  };
}

export function bgeInstalled(env) {
  const { directory, python, marker } = bgePaths(env);
  try {
    return (
      JSON.parse(readFileSync(marker, 'utf8')).cacheId === bgeCacheId &&
      statSync(python).isFile() &&
      statSync(join(directory, 'model.onnx')).size === 94851877 &&
      statSync(join(directory, 'tokenizer.json')).size === 439125
    );
  } catch {
    return false;
  }
}

// Bound simultaneous cold model sessions when several projects request vectors together.
let previous = Promise.resolve();
export function encodeBge(texts, env) {
  const result = previous.then(() => infer(texts, env));
  previous = result.catch(() => {});
  return result;
}

async function infer(texts, env) {
  if (!texts.length) return [];
  const { directory, python } = bgePaths(env);
  const child = spawn(python, [script, directory], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TOKENIZERS_PARALLELISM: 'false', PYTHONUTF8: '1' },
    timeout: Math.max(60_000, texts.length * 1_000),
  });
  const rows = [];
  let stderr = '',
    parseError;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    try {
      const vector = JSON.parse(line);
      if (!Array.isArray(vector) || vector.length !== 512 || !vector.every(Number.isFinite)) {
        throw Error('BGE 返回的向量无效。');
      }
      rows.push(vector);
    } catch (error) {
      parseError = error;
      child.kill();
    }
  });
  const completed = new Promise((done, fail) => {
    child.once('error', fail);
    child.once('close', (code, signal) => {
      if (parseError) fail(parseError);
      else if (code !== 0) fail(Error('BGE 本地推理失败：' + (stderr.trim() || signal || code)));
      else if (rows.length !== texts.length) fail(Error('BGE 返回的向量数与输入不符。'));
      else done(rows);
    });
  });
  child.stdin.on('error', () => {}); // A failed or timed-out process can close its input first.
  child.stdin.end(JSON.stringify(texts));
  return completed;
}
