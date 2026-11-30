// In offline mode apply only an explicit translation with an unambiguous object.
// More complex feedback stays available to the artist for a scoped manual edit.
function movement(feedback) {
  if (typeof feedback !== 'string') return null;
  const text = feedback.replace(/\s+/g, '').replace(/[。！!]+$/, '');
  return /^(?:请)?(?:把|将|让)?(.*?)(?:再)?(?:往|向|朝)(左|右|前|后)(?:边|侧|面|方)?(?:挪动|移动|平移|挪|移|摆)(?:动)?(一点点|一点|一些|半米|(?:\d+(?:\.\d+)?)(?:米|厘米|cm|m))?$/u.exec(text);
}

// The offline layout planner treats "右边" as a starting position. Relative moves
// are applied to that starting layout later. A negative instruction needs review.
export function isOfflinePlacementHint(feedback) {
  return !movement(feedback) && !/不要|不得|不许|不可以|不能|别把|别放|禁止|避免/.test(feedback);
}

export function localFeedbackPatch(scene, feedback, editableIds) {
  if (!scene?.objects) return null;
  const match = movement(feedback);
  if (!match) return null;
  const [, subject, direction, amount] = match;
  const candidates = scene.objects.filter(o => !editableIds || editableIds.includes(o.id));
  const selected = subject && !['它', '这个物件', '这个模型', '选中物件'].includes(subject)
    ? candidates.filter(o => [o.id, o.assetKey, o.name, o.name?.replace(/\s+\d+$/, '')]
      .some(name => name?.replace(/\s+/g, '') === subject))
    : candidates;
  if (selected.length !== 1) return null;
  const object = selected[0];
  let distance = 0.5;
  if (amount && /^\d/.test(amount)) {
    distance = Number.parseFloat(amount) * (/(?:厘米|cm)$/.test(amount) ? 0.01 : 1);
  }
  if (!(distance > 0 && distance <= 100)) return null;

  // Use the player's view: right is perpendicular to the horizontal look direction.
  const { position, target } = scene.camera;
  const vx = position[0] - target[0], vz = position[2] - target[2];
  const length = Math.hypot(vx, vz);
  const right = length > 0.0001 ? [vz / length, -vx / length] : [1, 0];
  const forward = [-right[1], right[0]]; // towards the foreground
  const axis = ['左', '右'].includes(direction) ? right : forward;
  const sign = ['左', '后'].includes(direction) ? -1 : 1;
  return { changes: [{ id: object.id, x: object.x + sign * distance * axis[0], z: object.z + sign * distance * axis[1] }] };
}
