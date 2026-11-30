import { deflateSync } from 'node:zlib';
import { fixtureGeometry, fixtureMaterials } from './geometry.mjs';

const crcTable = Array.from({ length: 256 }, (_, i) => {
  let value = i;
  for (let j = 0; j < 8; j++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value >>> 0;
});
function pngChunk(type, content) {
  const header = Buffer.alloc(8),
    footer = Buffer.alloc(4);
  header.writeUInt32BE(content.length);
  header.write(type, 4);
  let crc = 0xffffffff;
  for (const part of [header.subarray(4), content])
    for (const byte of part) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  footer.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([header, content, footer]);
}
export function packPng(width, height, pixels, tag) {
  const info = Buffer.alloc(13);
  info.writeUInt32BE(width);
  info.writeUInt32BE(height, 4);
  info[8] = 8;
  info[9] = 6;
  const bytes = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++)
    pixels.copy(bytes, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', info),
    pngChunk('tEXt', Buffer.from('Description\0' + tag, 'latin1')),
    pngChunk('IDAT', deflateSync(bytes)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const normalize = (v) => {
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};
const dot3 = (x, y, z, v) => x * v[0] + y * v[1] + z * v[2];
const light = normalize([-0.45, 0.83, 0.6]);
const orient = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

export function renderFixture(asset, { part, reference = false } = {}) {
  const materials = fixtureMaterials(asset);
  const all = fixtureGeometry(asset),
    groups = part ? all.filter((g) => g.name === part) : all;
  if (!groups.length) throw new Error('未找到要预览的独立部件。');
  const pixels = rasterize(groups.flatMap(g => [...g.primitives.values()]), materials, {
    width: 480, height: 380, direction: [2.9, 1.95, 5.1], transparent: Boolean(part), reference,
  });
  return {
    bytes: packPng(
      480,
      380,
      pixels,
      'LOCAL PROCEDURAL FIXTURE. No AI generation or company style approval.',
    ),
    mime: 'image/png',
    ext: 'png',
    mode: 'local-fixture',
  };
}

// Both procedural examples and inspected GLBs use the same orthographic depth buffer.
export function rasterize(primitives, materials, { width, height, direction, transparent, reference, maxSamples = Infinity }) {
  const eye = normalize(direction);
  const right = normalize([eye[2], 0, -eye[0]]);
  const up = [eye[1] * right[2], eye[2] * right[0] - eye[0] * right[2], -eye[1] * right[0]];
  const scale = 2, w = width * scale, h = height * scale;
  let samples = 0;
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const primitive of primitives) {
    const pos = primitive.positions;
    for (let i = 0; i < pos.length; i += 3) {
      const u = dot3(pos[i], pos[i + 1], pos[i + 2], right),
        v = dot3(pos[i], pos[i + 1], pos[i + 2], up);
      minX = Math.min(minX, u);
      maxX = Math.max(maxX, u);
      minY = Math.min(minY, v);
      maxY = Math.max(maxY, v);
    }
  }
  const zoom = Math.min((w * 0.77) / (maxX - minX || 1), (h * 0.74) / (maxY - minY || 1)),
    mx = (minX + maxX) / 2,
    my = (minY + maxY) / 2;
  const rgba = Buffer.alloc(w * h * 4),
    zbuffer = new Float32Array(w * h);
  zbuffer.fill(-Infinity);
  if (!transparent) {
    const bg = reference ? [246, 235, 212] : [246, 242, 231];
    const base = h * 0.5 + (my - minY) * zoom;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4,
          fx = (x - w / 2) / (w * 0.24),
          fy = (y - base + 7 * scale) / (h * 0.04);
        const shadow = 0.115 * Math.exp(-fx * fx - fy * fy),
          upper = 2 * (1 - y / h);
        for (let c = 0; c < 3; c++) rgba[i + c] = Math.round(bg[c] * (1 - shadow) + upper);
        rgba[i + 3] = 255;
      }
  }
  for (const { positions: pos, normals, material } of primitives) {
    const color = materials[material].srgb.map((v) => v * 255);
    for (let j = 0; j < pos.length; j += 9) {
      const coord = [];
      for (let k = j; k < j + 9; k += 3) {
        const u = dot3(pos[k], pos[k + 1], pos[k + 2], right),
          v = dot3(pos[k], pos[k + 1], pos[k + 2], up);
        coord.push([
          w / 2 + (u - mx) * zoom,
          h / 2 - (v - my) * zoom,
          dot3(pos[k], pos[k + 1], pos[k + 2], eye),
          dot3(normals[k], normals[k + 1], normals[k + 2], light),
        ]);
      }
      const [a, b, c] = coord,
        area = orient(a[0], a[1], b[0], b[1], c[0], c[1]);
      if (Math.abs(area) < 0.02) continue;
      const left = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))),
        rightEdge = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const top = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))),
        bottom = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      samples += (bottom - top + 1) * (rightEdge - left + 1);
      if (samples > maxSamples) return null;
      for (let y = top; y <= bottom; y++)
        for (let x = left; x <= rightEdge; x++) {
          const s = orient(b[0], b[1], c[0], c[1], x + 0.5, y + 0.5) / area;
          const t = orient(c[0], c[1], a[0], a[1], x + 0.5, y + 0.5) / area;
          const u = 1 - s - t;
          if (s < 0 || t < 0 || u < 0) continue;
          const depth = s * a[2] + t * b[2] + u * c[2],
            i = y * w + x;
          if (depth <= zbuffer[i]) continue;
          zbuffer[i] = depth;
          const shade = 0.79 + 0.24 * Math.max(0, s * a[3] + t * b[3] + u * c[3]);
          for (let k = 0; k < 3; k++) rgba[i * 4 + k] = Math.min(255, Math.round(color[k] * shade));
          rgba[i * 4 + 3] = 255;
        }
    }
  }
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      const indices = [
        (2 * y * w + 2 * x) * 4,
        (2 * y * w + 2 * x + 1) * 4,
        ((2 * y + 1) * w + 2 * x) * 4,
        ((2 * y + 1) * w + 2 * x + 1) * 4,
      ];
      const alpha = indices.reduce((sum, i) => sum + rgba[i + 3], 0);
      for (let k = 0; k < 3; k++)
        pixels[dst + k] = alpha
          ? Math.round(indices.reduce((sum, i) => sum + rgba[i + k] * rgba[i + 3], 0) / alpha)
          : 0;
      pixels[dst + 3] = Math.round(alpha / 4);
    }
  return pixels;
}
