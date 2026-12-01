// Pick a deforming joint from the mesh's skin attributes. An arm is easiest to
// review, but imported rigs can use arbitrary joint names.
function diagnosticJoint(root) {
  const joints = new Set();
  root.traverse(object => {
    if (!object.isSkinnedMesh) return;
    const indices = object.geometry.getAttribute('skinIndex'), weights = object.geometry.getAttribute('skinWeight');
    if (!indices || !weights) return;
    for (let vertex = 0; vertex < weights.count; vertex++) {
      for (let slot = 0; slot < weights.itemSize; slot++) {
        if (weights.getComponent(vertex, slot) <= 0) continue;
        const bone = object.skeleton.bones[indices.getComponent(vertex, slot)];
        if (bone) joints.add(bone);
      }
    }
  });
  const bones = [...joints];
  return bones.find(b => /forearm|lowerarm|upperarm|前臂|上臂|ひじ/i.test(b.name)) ||
    bones.find(b => /arm|elbow|leg|knee|手臂|膝/i.test(b.name)) ||
    bones.find(b => b.parent?.isBone) || bones[0];
}

export function characterMotion(THREE, gltf, clipIndex) {
  const model = gltf.scene;
  if (clipIndex !== null) {
    const clip = gltf.animations[clipIndex];
    if (!clip?.tracks.length || !(clip.duration > 0)) throw new Error('所选动作没有可播放的关键帧。');
    const mixer = new THREE.AnimationMixer(model);
    mixer.clipAction(clip).play();
    return {
      update(dt) { mixer.update(dt); },
      dispose() { mixer.stopAllAction(); mixer.uncacheRoot(model); },
    };
  }
  const joint = diagnosticJoint(model);
  if (!joint) throw new Error('查看器未找到能驱动网格的骨骼。');
  const rest = joint.quaternion.clone();
  const axis = new THREE.Vector3(0.25, 0.35, 1).normalize();
  const offset = new THREE.Quaternion();
  let elapsed = 0;
  return {
    update(dt) {
      elapsed += dt;
      offset.setFromAxisAngle(axis, (1 - Math.cos(elapsed * 2.6)) * 0.39);
      joint.quaternion.copy(rest).multiply(offset);
    },
    dispose() { joint.quaternion.copy(rest); },
  };
}
