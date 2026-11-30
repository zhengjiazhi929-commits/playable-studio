import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { problem } from '../core/errors.mjs';
import { newId } from '../core/events.mjs';

export function saveFile(db, directory, bytes, mime) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  const dest = join(directory, hash);
  if (!existsSync(dest)) {
    const temp = join(directory, newId());
    writeFileSync(temp, bytes);
    try {
      linkSync(temp, dest);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      unlinkSync(temp);
    }
  }
  db.prepare('INSERT OR IGNORE INTO files VALUES(?,?)').run(hash, mime);
  return '/files/' + hash;
}

export function readFile(db, directory, url) {
  const match = /^\/files\/([0-9a-f]{64})$/.exec(url);
  if (!match) throw problem(404, '无效的资产地址。');
  const row = db.prepare('SELECT mime FROM files WHERE hash=?').get(match[1]);
  if (!row) throw problem(404, '找不到资产文件。');
  return { mime: row.mime, bytes: readFileSync(join(directory, match[1])) };
}

export function imageUpload(upload) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z\d+/=]+)$/.exec(upload?.dataUrl || '');
  if (!m) throw problem(400, '参考图需要 PNG、JPEG 或 WebP 格式。');
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length < 12 || bytes.length > 10 * 1024 * 1024)
    throw problem(400, '参考图大小需要在 10 MB 以内。');
  const mime = m[1];
  const valid =
    mime === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : mime === 'image/jpeg'
        ? bytes[0] === 255 && bytes[1] === 216
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw problem(400, '图片内容与所标注的格式不符。');
  return { bytes, mime };
}
