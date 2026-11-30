// Icons shared with the approved project workspace prototype.
const paths = {
  cube: '<path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  up: '<path d="M12 20V4m-6 6 6-6 6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  back: '<path d="m14 6-6 6 6 6"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  folder: '<path d="M3 7V5h6l2 2h10v12H3z"/>',
  rules:
    '<circle cx="5" cy="6" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 6h7a3 3 0 0 1 0 6h-4a3 3 0 0 0 0 6h7"/>',
  scene: '<path d="m2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5"/>',
  checklist:
    '<rect x="4" y="4" width="16" height="17" rx="2"/><path d="m7 10 1 1 2-3m2 2h5m-10 6 1 1 2-3m2 2h5"/>',
  link: '<path d="M10 13a3 3 0 0 0 5 .5l3-3a3.5 3.5 0 0 0-5-5l-2 2m3 3a3 3 0 0 0-5-.5l-3 3a3.5 3.5 0 1 0 5 5l2-2"/>',
  chat: '<path d="M4 4h16v12H9l-5 4z"/>',
  file: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8m-8 4h6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/>',
  edit: '<path d="m14 5 5 5m-13 9 4-1L21 7l-4-4L6 14z"/>',
  user: '<circle cx="12" cy="8" r="3"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
};
export function icon(name) {
  return '<svg class="studio-icon" aria-hidden="true" viewBox="0 0 24 24">' + (paths[name] || '') + '</svg>';
}
