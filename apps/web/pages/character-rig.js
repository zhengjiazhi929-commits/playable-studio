import { $, api, html, id, notice, readFile, url } from '../ui.js';
import { sceneViewport } from './scene-view.js';

const statusText = { bound: '检测到有效绑定', unbound: '未绑定', invalid: '绑定数据异常', unsupported: '暂时无法检查' };
const blenderText = { verified: '已验证网格随骨骼移动', unavailable: 'Blender 不可用', failed: '验证失败', inconclusive: '未能确认形变' };

export function rigPanel() {
  return '<section class="mw-card" data-character-rig><header class="mw-cardhead"><h3>骨骼绑定与试动作</h3></header>' +
    '<div class="mw-pad mw-rig-body" data-rig-body><p role="status">正在读取角色模型…</p></div></section>';
}

function button(action, label, primary = false) {
  return '<button type="button" class="mw-btn' + (primary ? ' mw-primary' : '') +
    '" data-rig-action="' + action + '">' + label + '</button>';
}

function blenderEvidence(result) {
  if (!result) return '';
  const title = 'Blender 实测 · ' + html(blenderText[result.status] || result.status);
  if (result.status === 'verified' && result.bone && result.mesh &&
      Number.isSafeInteger(result.movedVertices) && Number.isSafeInteger(result.sampledVertices)) {
    return '<div data-rig-evidence><p>' + title + '</p><p>骨骼 ' + html(result.bone) +
      ' · 网格 ' + html(result.mesh) + ' · ' + html(result.movedVertices) + '/' +
      html(result.sampledVertices) + ' 个采样顶点发生位移</p></div>';
  }
  const detail = result.reason || result.message;
  return '<p>' + title + (detail ? '。' + html(detail) : '') + '</p>';
}

function rigMetrics(report) {
  return '<dl class="mw-stats mw-rig-stats">' + [
    ['骨骼', report.joints], ['蒙皮', report.skins], ['有权重的顶点', report.weightedVertices],
    ['内置动作', report.clips?.length],
  ].map(([name, count]) => '<div><dt>' + name + '</dt><dd>' + html(count ?? '—') + '</dd></div>').join('') + '</dl>';
}

export function wireCharacterRig(host, projectId, asset, refresh) {
  const body = $('[data-rig-body]', host);
  const endpoint = '/api/projects/' + id(projectId) + '/character-rig/' + id(asset.id);
  let state, selectedUrl, viewer, dead = false, busy = false, playing = false, error = '';
  const controller = new AbortController();
  function previousVersions() {
    const uploads = state.history.toReversed();
    const items = [...uploads, state.productionSource, ...uploads.map(row => row.parentSource)].filter(Boolean);
    const byUrl = new Map();
    for (const item of items) {
      if (item.url !== state.source?.url && !byUrl.has(item.url)) byUrl.set(item.url, item);
    }
    return [...byUrl.values()];
  }
  function selection() {
    if (selectedUrl && selectedUrl !== state.source?.url) {
      const row = previousVersions().find(v => v.url === selectedUrl);
      if (row) return { source: row, report: row.report, current: false };
    }
    return { source: state.source, report: state.report, current: true };
  }
  function stop() {
    viewer?.destroy();
    viewer = null;
    playing = false;
  }
  function render() {
    if (dead) return;
    stop();
    const { source, report, current } = selection();
    const tag = statusText[report?.status] || (source ? '待检查' : '待提供模型');
    const badge = '<span class="mw-tag mw-' + (report?.status === 'bound' ? 'done' : 'match') + '">' + tag + '</span>';
    const history = previousVersions();
    const options = history.length ? '<label class="mw-rig-field">查看版本<select data-rig-version>' +
      '<option value="">当前检查版本</option>' + history.map(v =>
        '<option value="' + html(v.url) + '"' + (v.url === selectedUrl ? ' selected' : '') +
        '>v' + html(v.version) + ' · ' + html(v.label) + '</option>').join('') + '</select></label>' : '';
    const details = source ? '<strong>' + html(source.label || asset.name) + '</strong>' +
      (source.version ? ' · v' + html(source.version) : '') : '等待带有网格的角色 GLB。可上传策划提供的人物模型先行检查。';
    const blender = report?.blender || (current && state.blender);
    const clipChoices = report?.status === 'bound' ? '<div class="mw-rig-preview"><label class="mw-rig-field">试播内容<select data-rig-clip>' +
      (report.clips || []).map(clip => '<option value="' + html(clip.index) + '">' + html(clip.name || '动作 ' + (clip.index + 1)) + '</option>').join('') +
      '<option value="pose">测试姿势：关节弯曲</option></select></label>' + button('preview', '试播动作', true) +
      '</div><div data-rig-player class="mw-model-canvas scene-preview" hidden></div><div class="mw-tools" data-rig-controls hidden>' +
      button('pause', '暂停') + button('stop', '结束试播') + '</div>' : '';
    const readout = report ? rigMetrics(report) + (report.reason ? '<p>' + html(report.reason) + '</p>' : '') : '';
    const staticMeshes = report?.status === 'bound' && report.unskinnedMeshes > 0
      ? '<p>另有 ' + html(report.unskinnedMeshes) + ' 个网格未蒙皮，试播时请核对服装和配件是否随人物移动。</p>' : '';
    const download = source && url(source.url) ? '<a class="mw-btn" href="' + html(url(source.url)) +
      '" download="' + html(asset.name) + '.glb">下载此版 GLB</a>' : '';
    const input = current ? '<form data-rig-form class="mw-rig-upload"><label class="mw-rig-field">' +
      (source ? '上传 Blender 手改版' : '上传角色模型') +
      '<input type="file" required accept=".glb,model/gltf-binary" data-rig-upload></label>' +
      '<button type="submit" class="mw-btn" data-rig-action="upload">上传并检查</button></form>' : '';
    body.innerHTML = '<div class="mw-rig-title">' + badge + '<span>' + details + '</span></div>' + options + readout + staticMeshes +
      blenderEvidence(blender) +
      '<div class="mw-tools">' + download + (source && current ? button('inspect', '重新检查绑定') : '') +
      (report?.status === 'bound' && current ? button('blender', '用 Blender 验证形变') : '') + '</div>' +
      clipChoices + input +
      (current && state.canAdopt ? '<div class="mw-footer">' + button('adopt', '采用此版绑定模型', true) + '</div>' : '') +
      (current && state.adopted ? '<p>项目当前使用此版本。</p>' : '') +
      '<p data-rig-error role="alert" class="mw-error"' + (error ? '' : ' hidden') + '>' + html(error) + '</p>' +
      '<p data-rig-status role="status" hidden></p>';
  }
  function showError(message) {
    error = message;
    const el = $('[data-rig-error]', body);
    if (el) { el.hidden = !message; el.textContent = message; }
  }
  async function load() {
    state = await api(endpoint, 'GET', undefined, controller.signal);
    if (dead) return;
    render();
  }
  async function act(action, file) {
    if (busy || dead || !state) return;
    busy = true;
    showError('');
    const base = { action, expectedRevision: state.revision, baseUrl: state.source?.url || null };
    const status = $('[data-rig-status]', body);
    status.hidden = false;
    status.textContent = action === 'blender' ? '正在本机 Blender 验证形变…' : '正在保存和检查…';
    body.querySelectorAll('button, select, input').forEach(el => { el.disabled = true; });
    try {
      if (file) base.file = await readFile(file);
      const result = await api(endpoint, 'POST', base, controller.signal);
      if (dead) return;
      selectedUrl = null;
      state = result;
      if (action === 'adopt') {
        notice('此版角色绑定已采用');
        await refresh();
      } else {
        render();
      }
    } catch (err) {
      if (dead) return;
      error = err.message;
      if (err.status === 409) {
        try { await load(); } catch { if (!dead) render(); }
      } else {
        // Keep the selected local file when an upload fails.
        status.hidden = true;
        body.querySelectorAll('button, select, input').forEach(el => { el.disabled = false; });
        showError(error);
      }
    } finally { busy = false; }
  }
  function preview() {
    stop();
    const { source, report } = selection();
    if (!source || report?.status !== 'bound') return;
    const player = $('[data-rig-player]', body), controls = $('[data-rig-controls]', body);
    const choice = $('[data-rig-clip]', body).value;
    player.hidden = false;
    controls.hidden = true;
    showError('');
    viewer = sceneViewport(player, { objects: [{ id: asset.id, name: asset.name, modelUrl: source.url, x: 0, z: 0 }] }, () => {}, {
      clipIndex: choice === 'pose' ? null : Number(choice),
      onReady() {
        playing = true;
        controls.hidden = false;
        $('[data-rig-action="pause"]', controls).textContent = '暂停';
      },
      onError(message) { showError('无法试播这个版本。' + message); },
    });
  }
  host.onclick = event => {
    const op = event.target.closest('[data-rig-action]')?.dataset.rigAction;
    if (!op || !state || busy) return;
    if (op === 'preview') return preview();
    if (op === 'pause' && viewer) {
      playing = !playing;
      viewer.setPlaying(playing);
      event.target.textContent = playing ? '暂停' : '继续试播';
    } else if (op === 'stop') {
      stop();
      $('[data-rig-player]', body).hidden = true;
      $('[data-rig-controls]', body).hidden = true;
    } else if (['inspect','blender','adopt'].includes(op)) {
      act(op);
    }
  };
  host.onchange = event => {
    if (event.target.matches('[data-rig-version]')) {
      selectedUrl = event.target.value;
      error = '';
      render();
    } else if (event.target.matches('[data-rig-clip]') && viewer) {
      preview();
    }
  };
  host.onsubmit = event => {
    if (!event.target.matches('[data-rig-form]')) return;
    event.preventDefault();
    const file = $('[data-rig-upload]', body).files[0];
    if (!file || !/\.glb$/iu.test(file.name) || !file.size || file.size > 32 * 1024 * 1024)
      return showError('请选择一个有效的 GLB 文件，最大 32 MB。');
    act('upload', file);
  };
  load().then(() => {
    if (!dead && state.source && !state.report) act('inspect');
  }).catch(err => {
    if (!dead) body.textContent = '骨骼检查读取失败。' + err.message;
  });
  return {
    dirty: () => Boolean(busy || viewer || $('[data-rig-upload]', body)?.files.length),
    destroy() { dead = true; controller.abort(); stop(); },
  };
}
