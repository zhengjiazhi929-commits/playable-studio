// SVG draws triangles on the CPU. Cluster nearby vertices once to keep orbiting
// a full scene responsive on browsers without WebGL; the stored GLB stays intact.
export function simplifyDraftPreview(THREE, scene) {
  const meshes = [];
  scene.traverse(node => { if (node.isMesh) meshes.push(node); });
  // The SVG painter cannot depth-test broad floor polygons. Draw flat base
  // layers bottom-up beneath the props before sorting ordinary triangles.
  const bounds = new THREE.Box3().setFromObject(scene);
  const size = bounds.getSize(new THREE.Vector3());
  for (const mesh of meshes) {
    const box = new THREE.Box3().setFromObject(mesh);
    const bottom = (box.max.y - bounds.min.y) / (size.y || 1);
    if (bottom < 0.23 && box.max.x - box.min.x > size.x * 0.4 &&
        box.max.z - box.min.z > size.z * 0.4 && box.max.y - box.min.y < size.y * 0.13)
      mesh.renderOrder = -2 + bottom;
  }
  const triangles = geometry => (geometry.index || geometry.attributes.position).count / 3;
  if (meshes.reduce((sum, m) => sum + triangles(m.geometry), 0) < 3500) return;
  const weight = meshes.reduce((sum, m) => sum + Math.sqrt(triangles(m.geometry)), 0);
  const replacements = new Map();
  for (const mesh of meshes) {
    const original = mesh.geometry, count = triangles(original);
    const budget = Math.max(12, Math.floor(3200 * Math.sqrt(count) / weight));
    if (count <= budget) continue;
    if (!replacements.has(original)) replacements.set(original, clusterGeometry(THREE, original, budget));
    mesh.geometry = replacements.get(original);
  }
  for (const [original, reduced] of replacements) if (original !== reduced) original.dispose();
}

function clusterGeometry(THREE, original, budget) {
  original.computeBoundingBox();
  const { min, max } = original.boundingBox;
  const position = original.attributes.position, color = original.attributes.color;
  const indices = original.index;
  const indexCount = indices ? indices.count : position.count;
  // On a surface, retained triangles grow approximately with the square of
  // the grid resolution. Try a coarser grid if folds exceed the target.
  for (let cells = Math.max(2, Math.min(24, Math.ceil(Math.sqrt(budget / 6)))); cells >= 2; cells--) {
    const buckets = new Map(), remap = new Uint32Array(position.count);
    const cell = (v, low, high) => Math.min(cells - 1, Math.floor((v - low) / (high - low || 1) * cells));
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
      const key = (cell(x,min.x,max.x) * cells + cell(y,min.y,max.y)) * cells + cell(z,min.z,max.z);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { id: buckets.size, count: 0, x: 0, y: 0, z: 0, r: 0, g: 0, b: 0 };
        buckets.set(key, bucket);
      }
      bucket.count++; bucket.x += x; bucket.y += y; bucket.z += z;
      if (color) { bucket.r += color.getX(i); bucket.g += color.getY(i); bucket.b += color.getZ(i); }
      remap[i] = bucket.id;
    }
    const faces = [], seen = new Set(), base = buckets.size;
    for (let i = 0; i < indexCount; i += 3) {
      const a = remap[indices ? indices.getX(i) : i];
      const b = remap[indices ? indices.getX(i + 1) : i + 1];
      const c = remap[indices ? indices.getX(i + 2) : i + 2];
      if (a === b || a === c || b === c) continue;
      const low = Math.min(a,b,c), high = Math.max(a,b,c);
      const key = (low * base + (a+b+c-low-high)) * base + high;
      if (seen.has(key)) continue;
      seen.add(key); faces.push(a,b,c);
      if (cells > 2 && faces.length > budget * 3) break;
    }
    if (cells > 2 && faces.length > budget * 3) continue;
    if (!faces.length) return original;
    const positions = [], colors = [];
    for (const bucket of buckets.values()) {
      const n = bucket.count;
      positions.push(bucket.x/n, bucket.y/n, bucket.z/n);
      if (color) colors.push(bucket.r/n, bucket.g/n, bucket.b/n);
    }
    const reduced = new THREE.BufferGeometry();
    reduced.setIndex(faces);
    reduced.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (color) reduced.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    reduced.computeVertexNormals();
    return reduced;
  }
}
