import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from '../../storage/database.mjs';
import { auditScene, sealApproval, stageWitness } from '../../review/scene-review.mjs';
import { planScene, replaceAppearance } from '../../capabilities/tools/scene/tools.mjs';
import { makeModel, makeConcept, makeReference } from '../../capabilities/tools/model-production/tools.mjs';

function example(t) {
  const dir = mkdtempSync(join(tmpdir(), 'scene-approval-'));
  const repository = new Repository(dir);
  t.after(() => {
    repository.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const spec = {
    assets: [
      { id: 'oven', name: '烤箱', kind: 'oven', instances: 1, parts: ['body', 'door'] },
      { id: 'counter', name: '柜台', kind: 'counter', instances: 1, parts: ['body'] },
    ],
  };
  let scene = planScene(spec);
  for (const item of spec.assets) {
    const url = repository.saveFile(makeModel(item), 'model/gltf-binary');
    const id = 'approved-' + item.id;
    repository.putCard({ id, version: 2, url });
    item.match = { status: 'reuse', id, version: 2, url };
    scene = replaceAppearance(scene, item.id, { modelUrl: url, assetVersion: id + '@2' }, scene.version);
  }
  const project = repository.create({
    id: 'kitchen',
    title: 'kitchen',
    updatedAt: 'now',
    status: 'review',
    scene,
    spec,
    events: [],
  });
  const ref = makeReference();
  const asImage = (image) => ({ dataUrl: 'data:image/png;base64,' + image.bytes.toString('base64') });
  const image = asImage(ref),
    otherImage = asImage(makeConcept(spec.assets[0], ref));
  return { repository, project, image, otherImage };
}
test('逐个场景实例比对种类、数量、选定版本及实际文件', (t) => {
  const { repository, project } = example(t);
  assert.equal(auditScene(project, repository).objects.length, 2);
  const bad = (edit) => {
    const p = structuredClone(project);
    edit(p.scene.objects, p);
    assert.throws(
      () => auditScene(p, repository),
      (e) => e.status === 422,
    );
  };
  bad((objects) => {
    objects[0] = { ...objects[1] };
  });
  bad((objects) => {
    objects[0].assetKey = 'counter';
  });
  bad((objects) => {
    objects[0].kind = 'counter';
  });
  bad((objects) => {
    objects[0].modelUrl = objects[1].modelUrl;
  });
  bad((objects) => {
    objects[0].assetVersion = 'approved-oven@1';
  });
  bad((objects) => {
    objects.pop();
  });
  bad((objects, p) => {
    p.spec.assets[0].match.version = 88;
  });
});
test('验收截图与当时的场景快照不可覆盖；新版本单独留存', (t) => {
  const { repository: r, project: p, image, otherImage } = example(t);
  const submit = (v, img, extra = {}) =>
    r.change(p.id, (current) => stageWitness(current, r, { version: v, image: img, ...extra }));
  const seal = (v, witnessUrl) =>
    r.change(p.id, (current) => sealApproval(current, r, { version: v, witnessUrl }));
  const v = p.scene.version;
  const first = submit(v, image).witness.url;
  assert.throws(
    () => submit(v, otherImage),
    (e) => e.status === 409,
  );
  const actual = submit(v, otherImage, { expectedWitnessUrl: first }).witness.url;
  assert.throws(
    () => seal(v, first),
    (e) => e.status === 409,
  );
  assert.throws(
    () => seal(v),
    (e) => e.status === 409,
  );
  seal(v, actual);
  const receipt = r.approval(p.id, v);
  assert.equal(receipt.witness.url, actual);
  assert.deepEqual(JSON.parse(r.file(receipt.sceneUrl).bytes), p.scene);
  assert.throws(
    () => submit(v, image, { expectedWitnessUrl: actual }),
    (e) => e.status === 409,
  );
  assert.equal(seal(v, actual).status, 'complete');
  r.change(p.id, (current) => {
    current.status = 'review';
    current.scene.version++;
    current.scene.objects[0].x = 7;
    current.witness = null;
  });
  submit(v + 1, image);
  seal(v + 1);
  assert.equal(r.approvals(p.id).length, 2);
  assert.deepEqual(r.approval(p.id, v), receipt);
  assert.notEqual(r.approval(p.id, v + 1).sceneUrl, receipt.sceneUrl);
});
test('旧版已验收记录从仍保留的快照迁移，重复启动保持不变', (t) => {
  const { repository: r, project: p, image } = example(t);
  r.change(p.id, (s) => {
    stageWitness(s, r, { version: s.scene.version, image });
    s.status = 'complete';
    s.reviewedVersion = s.scene.version;
  });
  r.archiveLegacyApprovals();
  r.archiveLegacyApprovals();
  const [stored] = r.approvals(p.id);
  assert.ok(stored.legacy);
  assert.equal(stored.sceneVersion, p.scene.version);
  assert.deepEqual(JSON.parse(r.file(stored.sceneUrl).bytes), p.scene);
});
