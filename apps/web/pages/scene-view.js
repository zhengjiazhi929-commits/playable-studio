import { url } from '../ui.js';

export function sceneViewport(host, layout, choose) {
  const objects = layout.objects || [];
  let dead = false,
    graphics = null,
    selected = null;
  const pos = new Map(objects.map((o) => [o.id, { ...o }]));
  const caption = document.createElement('span');
  caption.className = 'scene-caption';
  const fallback = document.createElement('div');
  fallback.className = 'scene-fallback';
  host.replaceChildren(fallback, caption);
  const buttons = new Map();
  function mapLayout() {
    const values = [...pos.values()];
    const max = Math.max(4, ...values.flatMap((o) => [Math.abs(o.x), Math.abs(o.z)]));
    for (const o of values) {
      let btn = buttons.get(o.id);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'map-pin';
        btn.textContent = o.name;
        btn.onclick = () => choose(o.id);
        buttons.set(o.id, btn);
        fallback.append(btn);
      }
      btn.style.left = 50 + (39 * o.x) / max + '%';
      btn.style.top = 50 + (39 * o.z) / max + '%';
      btn.setAttribute('aria-pressed', String(o.id === selected));
    }
  }
  mapLayout();
  caption.textContent = '正在加载三维场景…';
  let ready = false;
  async function init() {
    const [THREE, { OrbitControls }, { GLTFLoader }] = await Promise.all([
      import('three'),
      import('three/addons/controls/OrbitControls.js'),
      import('three/addons/loaders/GLTFLoader.js'),
    ]);
    if (dead) return;
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL 不可用');
    const renderer = new THREE.WebGLRenderer({
      canvas,
      context: gl,
      antialias: true,
      preserveDrawingBuffer: true,
    });
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 500);
    const controls = new OrbitControls(camera, canvas);
    const hemi = new THREE.HemisphereLight(0xfff5db, 0xa3b7ae, 2.25);
    const key = layout.light || {};
    const color = Array.isArray(key.color)
      ? new THREE.Color().setRGB(...key.color.map((n) => n / 255), THREE.SRGBColorSpace)
      : new THREE.Color(0xfff0d4);
    const intensity = Number.isFinite(key.illuminance) ? key.illuminance / 24000 : 2.65;
    const light = new THREE.DirectionalLight(color, intensity);
    if (Array.isArray(key.euler) && key.euler.length === 3) {
      const angles = key.euler.map(THREE.MathUtils.degToRad);
      // Directional lights illuminate along their node's local -Z axis.
      light.position.set(0, 0, 10).applyEuler(new THREE.Euler(...angles, 'YXZ'));
    } else light.position.set(5, 9, 6);
    scene.add(hemi, light);
    scene.background = new THREE.Color(0xe7ecdf);
    const extent = Math.max(4, ...[...pos.values()].flatMap((o) => [Math.abs(o.x) + 2, Math.abs(o.z) + 2]));
    const grid = new THREE.GridHelper(extent * 3, Math.ceil(extent * 3), 0x9bac9f, 0xc8d4c5);
    grid.position.y = -0.012;
    scene.add(grid);
    const groups = new Map(),
      targets = [];
    const loader = new GLTFLoader();
    const selection = new THREE.BoxHelper(undefined, 0x457839);
    selection.visible = false;
    scene.add(selection);
    const draw = () => {
      if (!dead) renderer.render(scene, camera);
    };
    function resize() {
      const w = host.clientWidth || 1,
        h = host.clientHeight || 1;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      draw();
    }
    function selectedBox() {
      const group = groups.get(selected);
      selection.visible = Boolean(group);
      if (group) {
        group.updateWorldMatrix(true, true);
        selection.setFromObject(group);
      }
    }
    const design = layout.camera;
    function resetCamera() {
      if (!design || !Array.isArray(design.position) || !Array.isArray(design.target)) return false;
      controls.target.fromArray(design.target);
      camera.position.fromArray(design.position);
      if (Number.isFinite(design.fov)) camera.fov = design.fov;
      camera.far = Math.max(500, camera.position.distanceTo(controls.target) * 15);
      camera.updateProjectionMatrix();
      controls.update();
      draw();
      return true;
    }
    function move(o) {
      const group = groups.get(o.id);
      if (!group) return;
      group.position.set(o.x, 0, o.z);
      group.rotation.y = ((o.rotation || 0) * Math.PI) / 180;
      selectedBox();
      draw();
    }
    function pick(event) {
      if (!press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) return;
      const rect = canvas.getBoundingClientRect();
      const mouse = new THREE.Vector2(
        (2 * (event.clientX - rect.left)) / rect.width - 1,
        1 - (2 * (event.clientY - rect.top)) / rect.height,
      );
      const ray = new THREE.Raycaster();
      ray.setFromCamera(mouse, camera);
      let hit = ray.intersectObjects(targets, true)[0]?.object;
      while (hit && !hit.userData.instanceId) hit = hit.parent;
      if (hit) choose(hit.userData.instanceId);
    }
    function disposeObject(root) {
      const textures = new Set(),
        mats = new Set(),
        geo = new Set();
      root.traverse((n) => {
        if (n.geometry) geo.add(n.geometry);
        if (n.material) (Array.isArray(n.material) ? n.material : [n.material]).forEach((m) => mats.add(m));
      });
      mats.forEach((m) => {
        Object.values(m).forEach((v) => {
          if (v?.isTexture) textures.add(v);
        });
        m.dispose();
      });
      textures.forEach((t) => t.dispose());
      geo.forEach((g) => g.dispose());
    }
    const observer = new ResizeObserver(resize);
    let press = null;
    canvas.onpointerdown = (e) => {
      press = { x: e.clientX, y: e.clientY };
    };
    canvas.onpointerup = pick;
    graphics = {
      move,
      resetCamera,
      select() {
        selectedBox();
        draw();
      },
      snapshot() {
        if (!ready) return null;
        const previousPosition = camera.position.clone(),
          previousTarget = controls.target.clone(),
          previousFov = camera.fov;
        resetCamera();
        selection.visible = false;
        draw();
        try {
          return canvas.toDataURL('image/png');
        } finally {
          camera.position.copy(previousPosition);
          controls.target.copy(previousTarget);
          camera.fov = previousFov;
          camera.updateProjectionMatrix();
          controls.update();
          selectedBox();
          draw();
        }
      },
      dispose() {
        observer.disconnect();
        controls.dispose();
        disposeObject(scene);
        renderer.dispose();
        renderer.forceContextLoss();
        canvas.remove();
      },
    };
    host.insertBefore(canvas, caption);
    fallback.hidden = true;
    canvas.setAttribute('aria-label', '三维场景，拖动旋转，滚轮缩放。可用右侧列表选择物件。');
    controls.target.set(0, 0.65, 0);
    camera.position.set(extent * 1.5, extent * 1.3, extent * 1.75);
    controls.maxPolarAngle = Math.PI * 0.475;
    controls.minDistance = 0.75;
    controls.maxDistance = Math.max(40, extent * 6);
    controls.addEventListener('change', draw);
    controls.update();
    resetCamera();
    observer.observe(host);
    resize();
    let missing = 0,
      placeholders = 0;
    await Promise.all(
      objects.map(async (o) => {
        const group = new THREE.Group();
        group.userData.instanceId = o.id;
        groups.set(o.id, group);
        targets.push(group);
        scene.add(group);
        const preview = new THREE.Mesh(
          new THREE.BoxGeometry(1, 1, 1),
          new THREE.MeshStandardMaterial({ color: 0xb1bfa6, roughness: 0.85 }),
        );
        preview.position.y = 0.5;
        group.add(preview);
        move(pos.get(o.id));
        const file = url(o.modelUrl);
        if (!file) {
          placeholders++;
          return;
        }
        try {
          const model = await loader.loadAsync(file);
          if (dead) {
            disposeObject(model.scene);
            return;
          }
          group.remove(preview);
          disposeObject(preview);
          group.add(model.scene);
          selectedBox();
          draw();
        } catch {
          missing++;
        }
      }),
    );
    if (dead) return;
    ready = objects.length > 0 && !missing && !placeholders;
    caption.textContent = missing
      ? `${missing} 个模型读取失败，当前用占位体显示`
      : placeholders
        ? `${placeholders} 个物件使用占位体 · 拖动旋转`
        : '三维预览 · 拖动旋转 / 滚轮缩放';
    if (ready && !resetCamera()) {
      const bounds = new THREE.Box3();
      targets.forEach((g) => bounds.expandByObject(g));
      const center = bounds.getCenter(new THREE.Vector3());
      const size = bounds.getSize(new THREE.Vector3());
      const distance = Math.max(2.2, size.length() * 1.5);
      controls.target.copy(center);
      camera.position.copy(center).add(new THREE.Vector3(0.9, 0.8, 1.1).normalize().multiplyScalar(distance));
      camera.far = Math.max(500, distance * 6);
      camera.updateProjectionMatrix();
      controls.maxDistance = Math.max(40, distance * 6);
      controls.update();
    }
    selectedBox();
    draw();
  }
  init().catch(() => {
    if (dead) return;
    graphics?.dispose();
    graphics = null;
    ready = false;
    fallback.hidden = false;
    caption.textContent = '平面布局 · 三维预览不可用，可下载场景复核';
  });
  return {
    select(key) {
      selected = key;
      mapLayout();
      graphics?.select();
    },
    move(o) {
      pos.set(o.id, { ...pos.get(o.id), ...o });
      mapLayout();
      graphics?.move(pos.get(o.id));
    },
    capture() {
      return graphics?.snapshot() || null;
    },
    resetCamera() {
      return graphics?.resetCamera() || false;
    },
    destroy() {
      dead = true;
      graphics?.dispose();
    },
  };
}
