export const $ = (s, parent = document) => parent.querySelector(s);
export const html = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export const id = (value) => encodeURIComponent(String(value));
export function url(value) {
  if (!value) return '';
  try {
    const parsed = new URL(value, location.origin);
    return parsed.origin === location.origin && ['http:', 'https:'].includes(parsed.protocol)
      ? parsed.href
      : '';
  } catch {
    return '';
  }
}
export const modeName = (value) => (value === 'connected' ? '公司服务' : '本地样例');
const labels = {
  draft: '草稿',
  running: '进行中',
  attention: '待处理',
  review: '待美术验收',
  complete: '已验收',
  queued: '待执行',
  waiting: '等待上游',
  done: '已完成',
  blocked: '待处理',
  failed: '失败',
  skipped: '已跳过',
  reserved: '预留',
};
export function pill(state) {
  const tones = {
    running: 'working',
    done: 'ok',
    complete: 'ok',
    review: 'warn',
    attention: 'warn',
    blocked: 'warn',
    failed: 'error',
  };
  return `<span class="pill ${tones[state] || ''}">${html(labels[state] || state)}</span>`;
}
export async function api(path, method = 'GET', body, signal) {
  const init = { method, cache: 'no-store', signal };
  if (body !== undefined)
    Object.assign(init, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const response = await fetch(path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `请求失败（${response.status}）`);
    error.status = response.status;
    error.code = data.code;
    throw error;
  }
  return data;
}
let noticeTimer;
export function notice(message, bad = false) {
  const el = $('#notice');
  clearTimeout(noticeTimer);
  el.textContent = message;
  el.hidden = false;
  el.classList.toggle('error', bad);
  noticeTimer = setTimeout(
    () => {
      el.hidden = true;
    },
    bad ? 6500 : 3000,
  );
}
export function showDialog(title, body) {
  $('#dialog-title').textContent = title;
  $('#dialog-body').innerHTML = body;
  if (!$('#viewer').open) $('#viewer').showModal();
}
export function editorConnection(services, engine) {
  const entry = services.editors?.[engine];
  const legacy = typeof entry === 'boolean' ? entry : engine === 'cocos' && Boolean(services.integrations?.engine);
  const configured = entry?.configured ?? legacy;
  const explicit = entry?.explicit ?? configured;
  const connected = entry?.connected;
  let label = configured ? '已配置，待检测' : '未配置';
  if (configured && typeof connected === 'boolean') label = connected ? '已连接' : '未连接';
  return { configured, explicit, connected, label, detail: entry?.detail };
}
// Probe when the user opens a connection panel. Ignore a late response after navigation or dismissal.
export async function checkConnections(title, refreshServices, render) {
  showDialog(title, '<p data-check-connections role="status">正在检测编辑器连接…</p>');
  const pending = $('[data-check-connections]');
  try {
    await refreshServices();
    if (pending.isConnected && $('#viewer').open) render();
  } catch (error) {
    if (pending.isConnected) pending.textContent = '连接状态读取失败。' + error.message;
  }
}
export function closeDialog() {
  $('#viewer').close();
}
export const at = (value, short = false) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return short
    ? d.toLocaleTimeString('zh-CN', { hour12: false })
    : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};
export function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, dataUrl: reader.result });
    reader.onerror = () => reject(new Error('文件读取失败，请重新选择。'));
    reader.readAsDataURL(file);
  });
}
export function errorBox(form, message) {
  const node = $('[data-error]', form);
  if (!node) return notice(message, true);
  node.textContent = message;
  node.hidden = false;
}
export function tokens(s) {
  return s
    .split(/[,，、\n]/)
    .map((t) => t.trim())
    .filter(Boolean);
}
