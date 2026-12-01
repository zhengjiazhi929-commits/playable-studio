import { BoxGeometry, MathUtils } from 'three';
import { packPng, rasterize } from '../model-production/preview.mjs';

// The local viewport uses a one-metre cube standing on the floor for each
// empty slot. Render the same geometry as an orthographic layout overview.
export function renderGrayboxOverview(scene) {
  const cube = new BoxGeometry(1, 1, 1).toNonIndexed();
  const primitives = scene.objects.filter(o => o.initialVisible !== false).map(object => {
    const slotScale = object.engineTransform?.scale || [1,1,1];
    const geometry = cube.clone().scale(...slotScale)
      .rotateY(MathUtils.degToRad(object.rotation))
      .translate(object.x, (object.engineTransform?.y ?? 0) + slotScale[1] / 2, object.z);
    return {
      positions: geometry.getAttribute('position').array,
      normals: geometry.getAttribute('normal').array,
      material: 0,
    };
  });
  const direction = scene.camera.position.map((v, i) => v - scene.camera.target[i]);
  const width = 576, height = 384;
  const pixels = rasterize(primitives, [{ srgb: [0.65, 0.70, 0.65] }], { width, height, direction });
  return packPng(width, height, pixels, 'Local graybox layout, orthographic overview');
}
