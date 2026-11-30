import { currentModelFeedback } from '../../../assets/model-feedback.mjs';

// Original local inspection fixtures. Coordinates are metres, Y is up and +Z faces the camera.
const palette = {
  plum: '#575366',
  cream: '#ffdfb4',
  peach: '#ee996f',
  ink: '#353845',
  glass: '#526f7a',
  metal: '#b8d0ca',
  mint: '#7bb8a4',
  wood: '#bf8862',
  apple: '#e96954',
  leaf: '#649b68',
  darkwood: '#765944',
  paper: '#eee6cd',
};

function materialFor(name, hex) {
  const srgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = srgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return {
    name,
    srgb,
    pbrMetallicRoughness: {
      baseColorFactor: [...linear, 1],
      roughnessFactor: name === 'metal' ? 0.37 : 0.78,
      metallicFactor: name === 'metal' ? 0.25 : 0,
    },
  };
}
export const materials = Object.entries(palette).map(([name, hex]) => materialFor(name, hex));

// The offline demo supports a small, explicit set of body recolours. Company
// jobs receive the original free-text feedback and the prior concept image.
export function fixtureMaterials(asset) {
  const colorNames = { 红色: '#c7504d', 蓝色: '#477bb7', 绿色: '#65a56f', 黄色: '#ebbe48',
    紫色: '#996eac', 白色: '#e6e4df', 黑色: '#393a40' };
  const commands = currentModelFeedback(asset)
    .flatMap(r => [...r.feedback.matchAll(/(?<!不)(?<!不要)(?:改成|改为|换成|换为)\s*(红色|蓝色|绿色|黄色|紫色|白色|黑色)/g)]);
  if (!commands.length) return materials;
  const color = colorNames[commands.at(-1)[1]];
  const base = { coffee: 'mint', counter: 'mint', apple: 'apple' }[kindOf(asset)] || 'peach';
  return materials.map(material => material.name === base ? materialFor(base, color) : material);
}

const matIndex = (name) => materials.findIndex((m) => m.name === name);
const unit = (a) => {
  const n = Math.hypot(...a) || 1;
  return a.map((v) => v / n);
};
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const sub = (a, b) => a.map((v, i) => v - b[i]);
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);

export function kindOf(asset = {}) {
  const name = [asset.kind, asset.name, asset.id].join(' ').toLowerCase();
  if (/oven|烤箱|烤炉/.test(name)) return 'oven';
  if (/counter|table|柜台|工作台|桌/.test(name)) return 'counter';
  if (/coffee|咖啡/.test(name)) return 'coffee';
  if (/apple|fruit|苹果|水果/.test(name)) return 'apple';
  if (/plant|盆栽|绿植/.test(name)) return 'plant';
  return 'prop';
}

export function partNames(asset = {}) {
  if (Array.isArray(asset.parts) && asset.parts.length) {
    const names = asset.parts.map((p) => (typeof p === 'string' ? p.trim() : ''));
    if (
      names.length > 64 ||
      names.some((n) => !n || n.length > 160) ||
      new Set(names).size !== names.length
    ) {
      throw new Error('模型分件名称必须非空且唯一，最多 64 项。');
    }
    return names;
  }
  return kindOf(asset) === 'oven' ? ['body', 'door'] : ['body'];
}

function group(name) {
  return { name, primitives: new Map(), origin: [0, 0, 0] };
}
function face(g, material, a, b, c) {
  const normal = cross(sub(b[0], a[0]), sub(c[0], a[0]));
  if (Math.hypot(...normal) < 1e-9) return;
  const order =
    dot(
      normal,
      a[1].map((v, i) => v + b[1][i] + c[1][i]),
    ) >= 0
      ? [a, b, c]
      : [a, c, b];
  if (!g.primitives.has(material))
    g.primitives.set(material, { material: matIndex(material), positions: [], normals: [] });
  const target = g.primitives.get(material);
  for (const [point, n] of order) {
    target.positions.push(...point);
    target.normals.push(...n);
  }
}

function box(g, material, center, dims, radius = 0.045) {
  const half = dims.map((v) => v / 2);
  const r = Math.min(radius, ...half.map((v) => v * 0.75));
  const axes = [
    [0, 1, 2],
    [1, 2, 0],
    [2, 0, 1],
  ];
  for (const [fixed, u, v] of axes)
    for (const sign of [-1, 1]) {
      const cuts = (axis) => [-half[axis], -half[axis] + r, half[axis] - r, half[axis]];
      const uc = cuts(u),
        vc = cuts(v);
      function vertex(x, y) {
        const p = [0, 0, 0];
        p[fixed] = sign * half[fixed];
        p[u] = uc[x];
        p[v] = vc[y];
        const inner = p.map((k, i) => Math.max(-half[i] + r, Math.min(half[i] - r, k)));
        const n = unit(sub(p, inner));
        return [inner.map((k, i) => center[i] + k + r * n[i]), n];
      }
      for (let x = 0; x < 3; x++)
        for (let y = 0; y < 3; y++) {
          const a = vertex(x, y),
            b = vertex(x + 1, y),
            c = vertex(x + 1, y + 1),
            d = vertex(x, y + 1);
          face(g, material, a, b, c);
          face(g, material, a, c, d);
        }
    }
}

function ellipsoid(g, material, center, radius) {
  const n = 20,
    m = 12;
  function vertex(i, j) {
    const phi = (2 * Math.PI * i) / n,
      theta = (Math.PI * j) / m;
    const vec = [Math.sin(theta) * Math.cos(phi), Math.cos(theta), Math.sin(theta) * Math.sin(phi)];
    return [vec.map((v, k) => center[k] + v * radius[k]), unit(vec.map((v, k) => v / radius[k]))];
  }
  for (let i = 0; i < n; i++)
    for (let j = 0; j < m; j++) {
      const a = vertex(i, j),
        b = vertex(i + 1, j),
        c = vertex(i + 1, j + 1),
        d = vertex(i, j + 1);
      face(g, material, a, b, c);
      face(g, material, a, c, d);
    }
}

function feet(g, xs, zs) {
  for (const x of xs) for (const z of zs) box(g, 'ink', [x, 0.055, z], [0.16, 0.11, 0.15], 0.02);
}

export function fixtureGeometry(asset, names = partNames(asset)) {
  const groups = names.map(group);
  const matching = (regex) => groups.find((g) => regex.test(g.name));
  const doorName = /door|炉门|箱门|柜门|门板|门/i;
  let body =
    matching(/body|frame|base|主体|机身|炉体|箱体|柜体|机体|底座/i) ||
    groups.find((g) => !doorName.test(g.name));
  if (!body) {
    body = group('fixture-body');
    groups.unshift(body);
  }
  const kind = kindOf(asset);
  if (kind === 'oven') {
    const door = matching(doorName) || body;
    if (door !== body) door.origin = [0, 0.23, 0.49]; // bottom hinge of the drop-down oven door
    feet(body, [-0.59, 0.59], [-0.32, 0.32]);
    box(body, 'peach', [0, 0.65, 0], [1.54, 1.12, 1.02], 0.09);
    box(body, 'cream', [0, 1.04, 0.517], [1.38, 0.23, 0.036]);
    box(body, 'ink', [-0.1, 1.045, 0.544], [0.39, 0.09, 0.02], 0.014);
    for (const x of [-0.54, 0.4, 0.56]) ellipsoid(body, 'metal', [x, 1.04, 0.55], [0.064, 0.064, 0.035]);
    box(door, 'plum', [0, 0.57, 0.526], [1.36, 0.7, 0.07], 0.055);
    box(door, 'glass', [0, 0.55, 0.568], [1.14, 0.45, 0.023], 0.035);
    box(door, 'ink', [0, 0.81, 0.59], [1.0, 0.058, 0.09], 0.02);
    box(door, 'metal', [0, 0.834, 0.614], [1.03, 0.043, 0.069], 0.014);
  } else if (kind === 'counter') {
    feet(body, [-0.89, 0.89], [-0.35, 0.35]);
    box(body, 'mint', [0, 0.53, 0], [2.05, 0.92, 0.92], 0.045);
    box(body, 'wood', [0, 1.03, 0], [2.21, 0.13, 1.04], 0.046);
    for (const x of [-0.49, 0.49]) {
      box(body, 'cream', [x, 0.53, 0.466], [0.89, 0.72, 0.035], 0.025);
      box(body, 'wood', [x, 0.77, 0.501], [0.26, 0.035, 0.052], 0.012);
    }
  } else if (kind === 'apple') {
    ellipsoid(body, 'apple', [0, 0.3, 0], [0.33, 0.3, 0.305]);
    box(body, 'darkwood', [0.012, 0.619, 0], [0.048, 0.17, 0.043], 0.013);
    ellipsoid(body, 'leaf', [0.115, 0.645, 0.014], [0.12, 0.029, 0.058]);
  } else if (kind === 'plant') {
    box(body, 'peach', [0, 0.24, 0], [0.54, 0.46, 0.54], 0.065);
    box(body, 'cream', [0, 0.46, 0], [0.61, 0.09, 0.61], 0.043);
    box(body, 'darkwood', [0, 0.5, 0], [0.53, 0.04, 0.53], 0.02);
    box(body, 'wood', [0, 0.75, 0], [0.044, 0.51, 0.05], 0.017);
    for (const [x, y, z] of [
      [0.12, 0.75, 0.05],
      [-0.11, 0.91, -0.02],
      [0.01, 1.01, 0.09],
      [0.03, 0.8, -0.12],
    ]) {
      ellipsoid(body, 'leaf', [x, y, z], [0.15, 0.11, 0.08]);
    }
  } else if (kind === 'coffee') {
    box(body, 'plum', [0, 0.07, 0], [0.83, 0.14, 0.7]);
    box(body, 'mint', [0, 0.57, -0.23], [0.77, 1.03, 0.26], 0.074);
    box(body, 'mint', [0, 0.98, 0], [0.87, 0.41, 0.7], 0.07);
    box(body, 'cream', [0, 1.01, 0.35], [0.69, 0.2, 0.025]);
    box(body, 'metal', [0, 0.72, 0.1], [0.12, 0.15, 0.11]);
    ellipsoid(body, 'paper', [0, 0.263, 0.12], [0.142, 0.135, 0.137]);
  } else {
    box(body, 'peach', [0, 0.36, 0], [0.88, 0.72, 0.75], 0.06);
    box(body, 'cream', [0, 0.74, 0], [0.92, 0.08, 0.78], 0.028);
  }
  // Distinct unrecognised requested parts stay inspectable as independent local fixture geometry.
  groups
    .filter((g) => !g.primitives.size)
    .forEach((g, i) => box(g, 'metal', [-0.25 + i * 0.11, 0.39, 0.57], [0.1, 0.1, 0.08], 0.02));
  return groups;
}
