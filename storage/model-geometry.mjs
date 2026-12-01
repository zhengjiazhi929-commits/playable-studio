// Scene instances keep their calibration and reference the immutable geometry of the model.
export function compactCard(card) {
  const result = {};
  for (const key of Object.keys(card)) {
    if (key !== 'points') result[key] = card[key];
  }
  return result;
}

export const compactSceneFields = (key, value) =>
  key === 'assetCard' && value && typeof value === 'object' ? compactCard(value) : value;

export class ModelGeometryStore {
  constructor(repo) {
    this.repo = repo;
    this.recent = new Map();
  }
  read(url) {
    let geometry = this.recent.get(url);
    if (!geometry) {
      geometry = JSON.parse(this.repo.file(url).bytes);
      if (!Array.isArray(geometry.points)) throw Error('模型测量文件缺少表面采样。');
      // The same sample array is shared by scene instances and simultaneous reads.
      for (const point of geometry.points) Object.freeze(point);
      Object.freeze(geometry.points);
      if (geometry.obb) {
        Object.freeze(geometry.obb.center);
        Object.freeze(geometry.obb.halfSize);
        Object.freeze(geometry.obb);
      }
      if (geometry.dimensions) Object.freeze(geometry.dimensions);
      Object.freeze(geometry);
      if (this.recent.size >= 16) this.recent.delete(this.recent.keys().next().value);
    } else {
      this.recent.delete(url);
    }
    this.recent.set(url, geometry);
    return geometry;
  }
  stringify(document) {
    return JSON.stringify(document, (key, card) => {
      if (key !== 'assetCard' || !card || typeof card !== 'object') return card;
      const result = compactCard(card);
      if (!result.geometryUrl && Array.isArray(card.points)) {
        // Old inline cards may predate the measurement index. Keep their samples losslessly.
        result.geometryUrl = (card.modelUrl && this.repo.modelMeasurement(card.modelUrl)) ||
          this.repo.saveFile(Buffer.from(JSON.stringify({ points: card.points })), 'application/json');
      }
      return result;
    });
  }
  parse(json) {
    return JSON.parse(json, (key, card) => {
      if (key === 'assetCard' && card?.geometryUrl && !Object.hasOwn(card, 'points')) {
        Object.defineProperty(card, 'points', { enumerable: true, get: () => this.read(card.geometryUrl).points });
      }
      return card;
    });
  }
}
