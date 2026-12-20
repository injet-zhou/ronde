const paths = {
  tree: '<rect x="2" y="9" width="6" height="6" rx="1.4"/><rect x="16" y="3" width="6" height="6" rx="1.4"/><rect x="16" y="15" width="6" height="6" rx="1.4"/><path d="M8 12h2q2 0 2-2V8q0-2 2-2h2m-6 6q2 0 2 2v2q0 2 2 2h2"/>',
  chart: '<path d="M4 20V10m8 10V4m8 16v-7" stroke-width="3" />',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  diagonal: '<path d="M6 18 18 6M7 6h11v11"/>',
  external:
    '<path d="M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4M13 4h7v7m0-7L10 14"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1"/>',
  controls:
    '<path d="M3 7h3m6 0h9M3 17h9m6 0h3"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3.5"/>',
  link: '<path d="M10 13a4 4 0 0 0 6 .35l4-4a4.3 4.3 0 0 0-6-6l-2 2m2 5.5a4 4 0 0 0-6-.35l-4 4a4.3 4.3 0 0 0 6 6l2-2"/>',
  pull: '<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M6 8v8m12 0V8q0-3-3-3h-3m2-2-2 2 2 2"/>',
  terminal: '<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m6.5 9 3 3-3 3M13 15h4"/>',
  keyboard:
    '<rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M9 15h6"/>',
  panel: '<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="M14 5v14"/>',
  columns:
    '<rect x="3" y="4" width="7" height="16" rx="2"/><rect x="14" y="4" width="7" height="16" rx="2"/>',
  scope:
    '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2.5"/><path d="M12 1v3m0 16v3M1 12h3m16 0h3"/>',
  history: '<path d="M3 12a9 9 0 1 1 2.3 6M3 5v7h6m3-5v6l4 2"/>',
  edit: '<path d="m4 16 13-13 4 4L8 20l-5 1ZM14 6l4 4"/>',
  eye: '<path d="M1.8 12S5 5 12 5s10.2 7 10.2 7S19 19 12 19 1.8 12 1.8 12Z"/><circle cx="12" cy="12" r="3"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor"/>',
  up: '<path d="m6 15 6-6 6 6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.1" stroke-width="2"/>',
  zoom: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5M7.5 10.5h6m-3-3v6"/>',
  hash: '<path d="M9 3 6 21M18 3l-3 18M4 8h17M3 16h17"/>',
  alert:
    '<path d="M10.4 4.1a1.9 1.9 0 0 1 3.2 0l8.2 14A1.9 1.9 0 0 1 20 21H4a1.9 1.9 0 0 1-1.8-2.9Z"/><path d="M12 9v5m0 3v.1"/>',
  archive:
    '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8m-9 5h4"/>',
  bolt: '<path d="M13 2 4 14h7l-1 8L20 9h-8Z"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.1M4 12h.1M4 18h.1"/>',
  pin: '<path d="M7 3h10m-9 0v7l-3 4v1h14v-1l-3-4V3M12 15v6"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4m8-4v4M3 11h18"/>',
  folder: '<path d="M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  pause: '<path d="M8 5v14m8-14v14" stroke-width="3.5"/>',
  play: '<path d="M6 4 19 12 6 20Z" fill="currentColor"/>',
  reset: '<path d="M3 11a9 9 0 1 1 2.2 7M3 4v7h7"/>',
  refresh: '<path d="M3 10a9 9 0 0 1 15.6-4L21 9m0-5v5h-5m5 5a9 9 0 0 1-15.6 4L3 15m0 5v-5h5"/>',
  shuffle:
    '<path d="M3 6h2c6 0 8 12 14 12h2m-3-3 3 3-3 3M3 18h2c2.2 0 3.8-1.8 5-3.3M14 9.3C15.5 7.2 17 6 19 6h2m-3-3 3 3-3 3"/>',
  export: '<path d="M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4m-9-12v12m-5-5 5 5 5-5"/>',
  back: '<path d="M20 12H4m7-7-7 7 7 7"/>',
  prev: '<path d="m15 6-6 6 6 6"/>',
  next: '<path d="m9 6 6 6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  expand: '<path d="M14 4h6v6m-7 1 7-7M10 20H4v-6m7-1-7 7"/>',
  collapse: '<path d="M20 10h-6V4m0 6 7-7M4 14h6v6m0-6-7 7"/>',
  heart:
    '<path d="M20.8 5.8a5.35 5.35 0 0 0-7.55-.24L12 6.8l-1.25-1.24a5.35 5.35 0 1 0-7.55 7.56l7.7 7.32a1.6 1.6 0 0 0 2.2 0l7.7-7.32a5.35 5.35 0 0 0 0-7.32Z"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  comment:
    '<path d="M5 4h14c1.7 0 2.5 1.2 2.5 2.8v9A2.5 2.5 0 0 1 19 18.3H9L4.2 21c-.8.4-1.7 0-1.7-.9V6.8C2.5 5.2 3.4 4 5 4Z"/><path d="M7 9h10M7 13h6"/>',
  check: '<path d="m5 12 4.3 4.4L19 6.8" stroke-width="2.2"/>',
  saved:
    '<path d="M20 10v7c0 2-1.4 3-3 3H6a2 2 0 0 1-2-2V6c0-1.2.8-2 2-2h9"/><path d="m9 11 3 3 9-10"/>',
  disk: '<path d="M3 10 5.2 4.7c.2-.5.8-.7 1.2-.7h11.2c.5 0 1 .2 1.2.7L21 10v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7Zm0 1h18m-14 4h.1m3.9 0h.1"/>',
  repo: '<path d="M5 18.5V5a2 2 0 0 1 2-2h12v13H7a2.5 2.5 0 0 0 0 5h1m9-5v5h2v-5M9 7h6m-4 12v3l1.5-1 1.5 1v-3"/>',
  branch:
    '<circle cx="6" cy="18" r="3"/><circle cx="18" cy="6" r="3"/><path d="M6 15V3m12 6c0 6-9 3-11 6"/>',
  search: '<circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  running:
    '<circle cx="12" cy="12" r="8.5" opacity=".27"/><path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" stroke-width="2.7"/>',
  attention: '<circle cx="12" cy="12" r="9"/><path d="M12 7.8v5m0 3.6v.1" stroke-width="2.4"/>',
  done: '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.8 2.8 5.5-6"/>',
  waiting: '<circle cx="12" cy="12" r="9" stroke-dasharray="2.3 3.4"/>',
  layers: '<path d="m2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5"/>',
  inbox:
    '<path d="M3 13 6.7 5h10.6l3.7 8v5.5c0 .8-.7 1.5-1.5 1.5h-15c-.8 0-1.5-.7-1.5-1.5V13Zm0 0h5a4 4 0 0 0 8 0h5"/>',
  code: '<path d="m7 7-5 5 5 5M17 7l5 5-5 5M14.5 4l-5 16"/>',
  sheet: '<path d="M6 3h8l5 5v13H5V3Zm8 0v6h5M9 12h6m-6 4h4"/>',
  tests: '<path d="M8 3h8m-6 0v7l-6 9c-.4.8 0 2 1 2h14c1 0 1.5-1.2 1-2l-6-9V3m-7 12h10"/>',
  review: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5M8 11l2 2 4-4"/>',
  verify: '<path d="M12 2 4.5 5v7c0 5 4 8 7.5 10 3.5-2 7.5-5 7.5-10V5Zm-3.5 10 2.5 2.5 4.5-5"/>',
  merge:
    '<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="16" r="2.5"/><path d="M6 7.5v9m0-9C7 13 10 16 15.5 16"/>',
  activity: '<path d="M2 12h5l3-9 4 18 3-9h5"/>',
  send: '<path d="M12 20V4m-6 6 6-6 6 6"/>',
};
export function icon(name, size = 16) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="icon i-${name}">${paths[name]}</svg>`;
}

export function escape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Small, distinct pixel-art agents, keyed by issue across views.
const sprites = [
  [
    "00100000100",
    "00010001000",
    "00111111100",
    "01111111110",
    "11101110111",
    "11101110111",
    "10111111101",
    "10100000101",
    "00011011000",
  ],
  [
    "00000100000",
    "00000100000",
    "00111111100",
    "01111111110",
    "11101110111",
    "11101110111",
    "10111111101",
    "00111111100",
    "00100000100",
  ],
  [
    "00011111000",
    "00111111100",
    "01111111110",
    "11101110111",
    "11101110111",
    "11111111111",
    "11111111111",
    "11011111011",
    "10001010001",
  ],
  [
    "01000000010",
    "01100000110",
    "01111111110",
    "01111111110",
    "11101110111",
    "11101110111",
    "11111111111",
    "00111111100",
    "00011011000",
  ],
  [
    "00000000000",
    "01001110010",
    "01111111110",
    "11111111111",
    "10101110101",
    "10101110101",
    "00111111100",
    "01001110010",
    "01100000110",
  ],
];
export function bot(index) {
  const path = sprites[index]
    .map((row, y) => [...row].map((cell, x) => (cell === "1" ? `M${x} ${y}h1v1h-1z` : "")).join(""))
    .join("");
  return `<svg class="bot tone-${index}" width="24" height="24" viewBox="-.5 -1.5 12 12" fill="currentColor" aria-hidden="true"><path d="${path}"/></svg>`;
}
