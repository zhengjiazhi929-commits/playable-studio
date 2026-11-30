import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';
import { problem } from '../../../core/errors.mjs';

const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
export function extractBrief(file) {
  const m = /^data:[^;,]*;base64,([a-zA-Z0-9+/=]+)$/.exec(file?.dataUrl || '');
  if (
    !m ||
    !String(file.name || '')
      .toLowerCase()
      .endsWith('.docx')
  )
    throw problem(400, '请选择 Word .docx 需求单。');
  const bytes = Buffer.from(m[1], 'base64');
  if (bytes.length > 10 * 1024 * 1024) throw problem(413, '需求单文件最大为 10 MB。');
  try {
    const part = 'word/document.xml';
    const document = unzipSync(bytes, {
      filter: (f) => {
        if (f.name !== part) return false;
        if (f.originalSize > 10 * 1024 * 1024) throw problem(413, '文档正文过大。');
        return true;
      },
    })[part];
    if (!document) throw problem(422, '没有找到 Word 正文。');
    const lines = [],
      parser = new SaxesParser({ xmlns: true });
    let line = '',
      isText = false;
    parser.on('doctype', () => {
      throw problem(422, '该 Word 文档的 XML 声明不受支持。');
    });
    parser.on('opentag', (tag) => {
      if (!wordNamespaces.has(tag.uri)) return;
      if (tag.local === 't') isText = true;
      if (tag.local === 'tab') line += '\t';
      if (tag.local === 'br') line += '\n';
    });
    parser.on('text', (text) => {
      if (isText) line += text;
    });
    parser.on('closetag', (tag) => {
      if (!wordNamespaces.has(tag.uri)) return;
      if (tag.local === 't') isText = false;
      if (tag.local === 'p') {
        if (line.trim()) lines.push(line.trim());
        line = '';
      }
    });
    parser.write(Buffer.from(document).toString('utf8')).close();
    const text = lines.join('\n');
    if (!text) throw problem(422, '文档中没有可读取的正文，请粘贴需求或提供文字版。');
    return { text };
  } catch (error) {
    if (error.status) throw error;
    throw problem(422, '无法读取 Word 文件，请确认是有效的 .docx 文档。');
  }
}
