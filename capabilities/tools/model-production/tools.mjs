import { encodeFixture, inspectGlb } from './glb.mjs';
import { renderFixture } from './preview.mjs';

export function makeReference() {
  return renderFixture({ id: 'fixture-style-reference', kind: 'counter' }, { reference: true });
}

export function makeConcept(asset, reference) {
  if (!reference?.bytes?.length && !(Buffer.isBuffer(reference) && reference.length))
    throw new Error('生成概念图需要有效的风格参考图。');
  return renderFixture(asset);
}

export function makeModel(asset) {
  return encodeFixture(asset);
}
export function validateModel(buffer, asset) {
  return inspectGlb(buffer, asset);
}
