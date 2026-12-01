import { newId } from '../core/events.mjs';
import { problem } from '../core/errors.mjs';
import { imageUpload } from '../storage/files.mjs';

function spriteFile(file) {
  const filename = typeof file?.name === 'string' ? file.name.trim().normalize('NFC') : '';
  const name = filename.replace(/\.png$/i, '').trim();
  if (!name || name === filename || name.length > 120 || /[/\\\p{Cc}]/u.test(filename))
    throw problem(422, '请选择带有名称的 PNG 文件，素材名最多 120 字。');
  const { bytes, mime } = imageUpload(file);
  if (mime !== 'image/png' || bytes.length < 57 || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('ascii', 12, 16) !== 'IHDR')
    throw problem(422, '素材需要有效的 PNG 文件。');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  let offset = 33, hasData = false, complete = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    offset += 12 + length;
    if (offset > bytes.length) break;
    if (type === 'IDAT' && length > 0) hasData = true;
    if (type === 'IEND') {
      complete = length === 0 && offset === bytes.length;
      break;
    }
  }
  if (!width || !height || !hasData || !complete) throw problem(422, filename + ' 的 PNG 数据不完整。');
  return { name, bytes, width, height };
}

export function saveGameSprites(repo, projectId, input) {
  const category = typeof input.category === 'string' ? input.category.trim().normalize('NFC') : '';
  if (!category || category.length > 60 || /\p{Cc}/u.test(category))
    throw problem(422, '请填写 1–60 字的素材分类。');
  if (!Array.isArray(input.files) || !input.files.length || input.files.length > 32)
    throw problem(422, '每批可上传 1–32 张 PNG 素材。');
  const files = input.files.map(spriteFile);
  if (files.reduce((sum, file) => sum + file.bytes.length, 0) > 30 * 1024 * 1024)
    throw problem(413, '每批 PNG 文件合计最多 30 MB。');
  if (new Set(files.map(file => file.name)).size !== files.length)
    throw problem(422, '同批次出现重名素材，请分别上传。');
  return repo.change(projectId, project => {
    const sprites = (project.gameSprites ??= []);
    for (const file of files) {
      const url = repo.saveFile(file.bytes, 'image/png');
      let sprite = sprites.find(item => item.name === file.name && item.category === category);
      if (!sprite) {
        sprite = { id: newId(), category, name: file.name, versions: [] };
        sprites.push(sprite);
      }
      if (sprite.versions.at(-1)?.url === url) continue;
      sprite.versions.push({ version: sprite.versions.length + 1, width: file.width, height: file.height, url });
    }
  });
}
