import { compactCard } from '../storage/model-geometry.mjs';
import { measureModel } from '../capabilities/tools/model-production/asset-card.mjs';
import { problem } from '../core/errors.mjs';
import { log } from '../core/events.mjs';
import { getTask, hasSceneClaim, lastFile, recompute, task } from '../core/task-state.mjs';

function productionModel(project, asset) {
  if (asset.output?.url) return asset.output;
  if (asset.modelCandidate?.status === 'pending') return { url: asset.modelCandidate.url, version: asset.modelCandidate.version };
  if (asset.match?.status === 'reuse' && asset.match.url) return { url: asset.match.url, version: asset.match.version };
  const file = lastFile(project, 'model', asset.id);
  if (!file) return null;
  return { url: file.url, version: file.version ?? project.artifacts.filter(f => f.kind === 'model' && f.assetKey === asset.id).indexOf(file) + 1 };
}

const active = new WeakMap();
export async function measuredGeometry(repo, url) {
  const stored = repo.modelMeasurement(url);
  if (stored) return { ...repo.geometry.read(stored), geometryUrl: stored };
  if (!active.has(repo)) active.set(repo, new Map());
  const requests = active.get(repo);
  if (!requests.has(url)) {
    const promise = measureModel(repo.file(url).bytes).then(data => {
      const file = repo.saveFile(Buffer.from(JSON.stringify(data)), 'application/json');
      repo.putModelMeasurement(url, file);
      return { ...repo.geometry.read(file), geometryUrl: file };
    }).finally(() => requests.delete(url));
    requests.set(url, promise);
  }
  return requests.get(url);
}

const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const lengths = value => vector(value) && value.every(n => n > 0);
const axes = ['width', 'height', 'depth'];
const recordFor = (asset, model) => asset.spatialAnnotations?.find(row => row.url === model.url && row.version === model.version);

function calibration(asset, measured, annotation, referenceSize) {
  const axis = axes.indexOf(annotation?.targetSize?.axis);
  if (axis >= 0) {
    if (measured[axis] <= 1e-9) throw problem(422, '所选轴没有可用的长度。');
    return { uniformScale: annotation.targetSize.meters / measured[axis], sizeSource: 'artist' };
  }
  const spec = asset.targetDimensions;
  const reference = lengths(spec) ? spec : referenceSize;
  if (!lengths(reference)) return { uniformScale: 1, sizeSource: 'model' };
  // Fit within the approved slot without stretching any single axis.
  const ratios = measured.flatMap((n, index) => n > 1e-9 ? [reference[index] / n] : []);
  return { uniformScale: Math.min(...ratios), sizeSource: lengths(spec) ? 'spec' : 'placeholder' };
}

export async function assetCardFor(repo, project, asset, model = productionModel(project, asset), options = {}) {
  if (!model?.url) throw problem(409, '此资产还没有可测量的模型。');
  const data = await measuredGeometry(repo, model.url);
  const annotation = recordFor(asset, model) ?? { revision: 0 };
  return { ...data, ...calibration(asset, data.dimensions, annotation, options.referenceSize),
    modelUrl: model.url, version: model.version, revision: annotation.revision,
    front: annotation.front ?? null, interaction: annotation.interaction ?? null, targetSize: annotation.targetSize ?? null };
}

function assetOf(project, key) {
  const asset = project.spec?.assets.find(a => a.id === key);
  if (!asset) throw problem(404, '未找到项目中的模型资产。');
  return asset;
}

export async function getProjectAssetCard(repo, id, key) {
  const project = repo.get(id), asset = assetOf(project, key);
  return compactCard(await assetCardFor(repo, project, asset));
}

function parseEdit(input, current) {
  const edits = {};
  const fields = ['front', 'interaction', 'targetSize'];
  if (!input || Object.keys(input).some(k => !['modelUrl','version','expectedRevision', ...fields].includes(k)) ||
      !fields.some(k => Object.hasOwn(input, k))) throw problem(422, '请选择要更新的模型说明卡字段。');
  if ('front' in input) {
    const v = input.front;
    if (v !== null && (!vector(v) || Math.hypot(v[0], v[2]) < 1e-9)) throw problem(422, '请在模型侧面标记水平方向。');
    const len = v && Math.hypot(v[0], v[2]);
    if (v && !Number.isFinite(len)) throw problem(422, '正面方向超出可计算范围。');
    edits.front = v && [v[0] / len, 0, v[2] / len];
  }
  if ('interaction' in input) {
    const v = input.interaction;
    if (v !== null) {
      if (!vector(v)) throw problem(422, '交互点需要模型局部坐标。');
      const { center, halfSize, yaw } = current.obb;
      const [dx, dy, dz] = v.map((n, i) => n - center[i]);
      const angle = yaw * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
      const local = [c * dx - s * dz, dy, s * dx + c * dz];
      const tolerance = 1e-5 * Math.max(1, ...halfSize);
      if (local.some((n, i) => Math.abs(n) > halfSize[i] + tolerance))
        throw problem(422, '请在当前模型上选取交互点。');
    }
    edits.interaction = v;
  }
  if ('targetSize' in input) {
    const v = input.targetSize;
    if (v !== null && (!v || !axes.includes(v.axis) || !Number.isFinite(v.meters) || v.meters <= 0 ||
        current.dimensions[axes.indexOf(v.axis)] <= 1e-9)) throw problem(422, '请输入一个有效的目标尺寸（米）。');
    edits.targetSize = v && { axis: v.axis, meters: v.meters };
  }
  return edits;
}

export async function editProjectAssetCard(repo, id, key, input) {
  const before = await getProjectAssetCard(repo, id, key);
  if (!input || input.modelUrl !== before.modelUrl || input.version !== before.version || input.expectedRevision !== before.revision)
    throw problem(409, '模型或说明卡已变化，请刷新后修改。');
  const edits = parseEdit(input, before);
  const updated = repo.change(id, p => {
    const asset = assetOf(p, key), model = productionModel(p, asset);
    let annotation = model && recordFor(asset, model);
    if (model?.url !== input.modelUrl || model.version !== input.version ||
        model.url !== before.modelUrl || (annotation?.revision ?? 0) !== input.expectedRevision)
      throw problem(409, '模型或说明卡已变化，请刷新后修改。');
    if (p.pendingSceneEdit || hasSceneClaim(p)) throw problem(409, '场景正在保存，请稍后再修改模型说明卡。');
    if (!annotation) {
      annotation = { url: model.url, version: model.version, revision: 0 };
      (asset.spatialAnnotations ??= []).push(annotation);
    }
    Object.assign(annotation, edits);
    annotation.revision++;
    const place = getTask(p, 'place:' + key), check = getTask(p, 'check');
    if (place && check && p.status !== 'draft' && ['blocked','done','failed','skipped'].includes(place.status)) {
      Object.assign(place, task('place', place.deps, asset), { attempt: place.attempt });
      Object.assign(check, task('check', check.deps), { attempt: check.attempt });
      p.witness = null;
      p.reviewedVersion = null;
      p.status = 'running';
      recompute(p);
    }
    log(p, 'manual', asset.name + ' · 已更新模型说明卡', 'place:' + key, { assetKey: key, modelUrl: model.url, cardRevision: annotation.revision });
  });
  return compactCard(await assetCardFor(repo, updated, assetOf(updated, key)));
}
