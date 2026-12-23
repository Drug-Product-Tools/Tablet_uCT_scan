'use strict';
// tabpore results inspector: orthogonal slices, full-bleed 3D water channels, profiles & QC/files.
{
const $ = id => document.getElementById(id);
const RID = new URLSearchParams(location.search).get('run') || '';
const D = '/runs/' + encodeURIComponent(RID) + '/viewer/';
let VOX = 20;
let EXT = 10.9;
const OVL = {open: [217, 119, 6], closed: [2, 132, 199], env: [5, 150, 105]};
const mm = um => (um / 1000).toFixed(2);
const pct = (v, d = 2) => v == null || !isFinite(v) ? '–' : (+v).toFixed(d) + '%';
const rnd = (v, d) => v == null || !isFinite(v) ? '–' : d != null ? +(+v).toFixed(d) : Math.abs(v) >= 100 ? Math.round(v) : +(+v).toPrecision(3);
const nf = (v, d = 0) => v == null || !isFinite(v) ? '–' : (+v).toLocaleString('en-US', {minimumFractionDigits: d, maximumFractionDigits: d});
const lenTxt = mmv => mmv >= 1000 ? nf(mmv / 1000, mmv >= 10000 ? 1 : 2) + ' m' : nf(mmv, mmv >= 10 ? 0 : 1) + ' mm';
function fmtBytes(b) { if (b == null) return '–'; const u = ['B', 'kB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; } return (i ? b.toFixed(b < 10 ? 1 : 0) : b) + ' ' + u[i]; }
function fmtDur(s) { if (s == null || !isFinite(s)) return ''; s = Math.max(0, Math.round(s)); if (s < 60) return s + 's'; const m = Math.floor(s / 60); if (m < 60) return m + 'm ' + (s % 60) + 's'; return Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; }
function el(tag, attrs = {}, ...kids) { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v != null) e.setAttribute(k, v); } for (const c of kids) if (c != null) e.append(c); return e; }

// ---------------------------------------------------------------- theme toggle
const MOON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
const SUN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
function syncThemeButtons() {
  const dark = document.documentElement.classList.contains('dark');
  for (const b of document.querySelectorAll('[data-theme-toggle]')) {
    b.innerHTML = (dark ? SUN_SVG : MOON_SVG) + '<span>' + (dark ? 'Light' : 'Dark') + '</span>';
    b.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  }
}
syncThemeButtons();
for (const b of document.querySelectorAll('[data-theme-toggle]')) {
  b.onclick = () => {
    const dark = document.documentElement.classList.toggle('dark');
    try { localStorage.setItem('tabpore.theme', dark ? 'dark' : 'light'); } catch {}
    syncThemeButtons();
  };
}

// ---------------------------------------------------------------- tabs
const TAB_HINTS = {
  slices: 'Synced 3-plane micro-CT slices with phase overlays and Z-porosity profile',
  '3d': 'Drag to orbit · Scroll to zoom · Right-drag to pan · Click any channel to inspect dimensions',
  charts: 'Axial, radial, and surface-depth profiles plus local thickness and capillary uptake',
  qc: 'Threshold sensitivity sweep, quality-check figures, output files, and methods',
};
let ACTIVE_TAB = 'slices';
const CHART_REDRAWS = [];

function setTab(tab, updateHash = true) {
  if (!TAB_HINTS[tab]) tab = 'slices';
  ACTIVE_TAB = tab;
  for (const b of $('res-tabs').querySelectorAll('button')) {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-selected', String(on));
  }
  for (const k of ['slices', '3d', 'charts', 'qc']) $('panel-' + k).hidden = k !== tab;
  $('tab-hint').textContent = TAB_HINTS[tab];
  if (updateHash) history.replaceState(null, '', '#' + tab);
  if (tab === 'slices') {
    requestAnimationFrame(() => { for (const V of Object.values(VIEWS)) draw(V); drawZprof(); });
  } else if (tab === '3d') {
    requestAnimationFrame(() => { if (R) { size3d(); inView = true; needs = true; } });
  } else if (tab === 'charts') {
    requestAnimationFrame(() => { for (const fn of CHART_REDRAWS) fn(); });
  }
}
for (const b of $('res-tabs').querySelectorAll('button')) b.onclick = () => setTab(b.dataset.tab);

// ---------------------------------------------------------------- state & decoders
let M, lab, g40, nz, ny, nx, NZ, NY, NX;
const S = {z: 0, y: 0, x: 0, open: true, closed: true, env: true, cross: true, alpha: 0.75};
const SOLID_MAP = {}; // code (4+) -> {id, label, short_label, hex, rgb, on}
const hexToRgb = h => {
  const m = String(h || '#059669').replace('#', '');
  return [parseInt(m.slice(0, 2), 16) || 5, parseInt(m.slice(2, 4), 16) || 150, parseInt(m.slice(4, 6), 16) || 105];
};
const VIEWS = {}, OBS = [];

async function getBytes(url, tick) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + ': HTTP ' + r.status);
  if (!r.body || !r.body.getReader) { const b = new Uint8Array(await r.arrayBuffer()); tick && tick(b.length); return b; }
  const rd = r.body.getReader(), parts = [];
  let n = 0;
  for (;;) { const {done, value} = await rd.read(); if (done) break; parts.push(value); n += value.length; tick && tick(value.length); }
  const out = new Uint8Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function decodeViaCanvas(bytes, type) {
  const blob = new Blob([bytes], {type});
  let img;
  if (self.createImageBitmap) img = await createImageBitmap(blob);
  else img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = URL.createObjectURL(blob); });
  const w = img.width, h = img.height, c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', {willReadFrequently: true});
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, w, h).data, out = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = d[j];
  if (img.close) img.close();
  c.width = c.height = 0;
  return {w, h, data: out};
}
async function decodePNG(bytes) {
  if (!self.DecompressionStream) return decodeViaCanvas(bytes, 'image/png');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), idat = [];
  let p = 8, w = 0, h = 0;
  while (p < bytes.length) {
    const len = dv.getUint32(p), type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (type === 'IHDR') {
      w = dv.getUint32(p + 8); h = dv.getUint32(p + 12);
      if (bytes[p + 16] !== 8 || bytes[p + 17] !== 0 || bytes[p + 20] !== 0) return decodeViaCanvas(bytes, 'image/png');
    } else if (type === 'IDAT') idat.push(bytes.subarray(p + 8, p + 8 + len));
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const raw = new Uint8Array(await new Response(new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const out = new Uint8Array(w * h);
  let prev = new Uint8Array(w);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (w + 1)], row = raw.subarray(y * (w + 1) + 1, (y + 1) * (w + 1)), o = out.subarray(y * w, (y + 1) * w);
    if (f === 0) o.set(row);
    else if (f === 1) for (let x = 0; x < w; x++) o[x] = row[x] + (x ? o[x - 1] : 0);
    else if (f === 2) for (let x = 0; x < w; x++) o[x] = row[x] + prev[x];
    else if (f === 3) for (let x = 0; x < w; x++) o[x] = row[x] + (((x ? o[x - 1] : 0) + prev[x]) >> 1);
    else for (let x = 0; x < w; x++) {
      const a = x ? o[x - 1] : 0, b = prev[x], c = x ? prev[x - 1] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      o[x] = row[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
    }
    prev = o;
  }
  return {w, h, data: out};
}
function placeAtlas(img, vol, a, info, lut) {
  const [vz, vy, vx] = info.shape_zyx, cols = info.cols, per = info.per;
  for (let k = 0; k < per; k++) {
    const z = a * per + k;
    if (z >= vz) break;
    const i = (k / cols) | 0, j = k % cols;
    for (let y = 0; y < vy; y++) {
      const src = (i * vy + y) * img.w + j * vx, dst = (z * vy + y) * vx;
      if (lut) for (let x = 0; x < vx; x++) vol[dst + x] = lut[img.data[src + x]];
      else vol.set(img.data.subarray(src, src + vx), dst);
    }
  }
}

// ---------------------------------------------------------------- 2D orthogonal views
function syncZoomButtons(V) {
  const at1 = V.k <= 1.001;
  const outB = V.box.querySelector('[data-z=out]'), fitB = V.box.querySelector('[data-z=fit]');
  if (outB) outB.disabled = at1;
  if (fitB) { fitB.disabled = at1; fitB.textContent = at1 ? 'Fit' : V.k.toFixed(1) + '×'; }
}

function makeView(key, w, h) {
  const fig = $('v-' + key), box = fig.querySelector('.cv-box'), cv = box.querySelector('canvas');
  box.style.aspectRatio = w + ' / ' + h;
  const ov = document.createElement('canvas'), gr = document.createElement('canvas');
  ov.width = w; ov.height = h; gr.width = Math.max(1, w >> 1); gr.height = Math.max(1, h >> 1);
  const V = {key, box, cv, ctx: cv.getContext('2d'), w, h, ov, ovx: ov.getContext('2d'), gr, grx: gr.getContext('2d'),
             k: 1, cx: w / 2, cy: h / 2, s: 1, ox: 0, oy: 0, sl: new Uint8Array(w * h)};
  V.oimg = V.ovx.createImageData(w, h);
  V.gimg = V.grx.createImageData(gr.width, gr.height);
  const ro = new ResizeObserver(() => {
    const r = cv.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
    if (!r.width || !r.height) return;
    cv.width = Math.max(1, Math.round(r.width * dpr));
    cv.height = Math.max(1, Math.round(r.height * dpr));
    clampView(V); draw(V);
  });
  ro.observe(box); OBS.push(ro);

  const ptrs = new Map();
  let drag = null, pinch = null;
  const imgAt = e => {
    const r = cv.getBoundingClientRect(), dpr = cv.width / Math.max(1, r.width);
    return [((e.clientX - r.left) * dpr - V.ox) / V.s, ((e.clientY - r.top) * dpr - V.oy) / V.s];
  };
  const spread = () => { const p = [...ptrs.values()]; return Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y); };

  cv.addEventListener('pointerdown', e => {
    ptrs.set(e.pointerId, {x: e.clientX, y: e.clientY});
    if (ptrs.size === 1) drag = {x0: e.clientX, y0: e.clientY, cx: V.cx, cy: V.cy, moved: false};
    if (ptrs.size === 2) { pinch = {d0: spread(), k0: V.k}; drag = null; }
    if (e.pointerType === 'mouse' || V.k > 1 || ptrs.size === 2) cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener('pointermove', e => {
    if (ptrs.has(e.pointerId)) {
      ptrs.set(e.pointerId, {x: e.clientX, y: e.clientY});
      if (pinch && ptrs.size === 2) {
        V.k = Math.min(10, Math.max(1, pinch.k0 * spread() / Math.max(1, pinch.d0)));
        clampView(V); draw(V);
      } else if (drag) {
        const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
        if (Math.hypot(dx, dy) > 5) drag.moved = true;
        if (drag.moved && V.k > 1) {
          const dpr = cv.width / Math.max(1, cv.getBoundingClientRect().width);
          V.cx = drag.cx - dx * dpr / V.s; V.cy = drag.cy - dy * dpr / V.s;
          clampView(V); draw(V);
        }
      }
    }
    if (e.pointerType === 'mouse' && lab) readout(V, ...imgAt(e));
  });
  const end = e => {
    if (e.type === 'pointerup' && drag && !drag.moved && ptrs.size === 1 && lab) {
      const [u, v] = imgAt(e); pickPoint(V, u, v); readout(V, u, v);
    }
    ptrs.delete(e.pointerId);
    if (ptrs.size < 2) pinch = null;
    if (!ptrs.size) drag = null;
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('wheel', e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const [u, v] = imgAt(e), k0 = V.k;
    V.k = Math.min(10, Math.max(1, V.k * Math.exp(-e.deltaY * 0.01)));
    V.cx = u - (u - V.cx) * k0 / V.k; V.cy = v - (v - V.cy) * k0 / V.k;
    clampView(V); draw(V);
  }, {passive: false});
  for (const b of box.querySelectorAll('.zm button')) b.addEventListener('click', () => {
    const z = b.dataset.z, wasAt1 = V.k <= 1.001;
    V.k = z === 'fit' ? 1 : Math.min(10, Math.max(1, V.k * (z === 'in' ? 1.5 : 1 / 1.5)));
    // Only snap to crosshair when zooming in from 1x so panned regions stay centered
    if (z === 'in' && wasAt1 && V.k > 1) { const c = cross(V); V.cx = c[0] + 0.5; V.cy = c[1] + 0.5; }
    clampView(V); draw(V);
  });
  return V;
}

function clampView(V) {
  if (V.k <= 1.0001) { V.k = 1; V.cx = V.w / 2; V.cy = V.h / 2; }
  else {
    const hw = V.w / (2 * V.k), hh = V.h / (2 * V.k);
    V.cx = Math.min(V.w - hw, Math.max(hw, V.cx));
    V.cy = Math.min(V.h - hh, Math.max(hh, V.cy));
  }
  V.cv.style.touchAction = V.k > 1 ? 'none' : 'pan-y';
  syncZoomButtons(V);
}
const cross = V => V.key === 'xy' ? [S.x, S.y] : V.key === 'xz' ? [S.x, nz - 1 - S.z] : [S.y, nz - 1 - S.z];
function toVol(V, u, v) {
  u = Math.floor(u); v = Math.floor(v);
  if (u < 0 || v < 0 || u >= V.w || v >= V.h) return null;
  return V.key === 'xy' ? {x: u, y: v, z: S.z} : V.key === 'xz' ? {x: u, y: S.y, z: nz - 1 - v} : {x: S.x, y: u, z: nz - 1 - v};
}
function fillSlice(V) {
  const sl = V.sl, w = V.w, h = V.h;
  if (V.key === 'xy') sl.set(lab.subarray(S.z * ny * nx, (S.z + 1) * ny * nx));
  else if (V.key === 'xz') for (let v = 0; v < h; v++) { const z = nz - 1 - v, b = (z * ny + S.y) * nx; sl.set(lab.subarray(b, b + nx), v * w); }
  else for (let v = 0; v < h; v++) { const z = nz - 1 - v, b = z * ny * nx + S.x; for (let u = 0; u < w; u++) sl[v * w + u] = lab[b + u * nx]; }
}
function fillGrey(V) {
  const d = V.gimg.data, W = V.gr.width, H = V.gr.height;
  let i = 0;
  const put = g => { d[i] = d[i + 1] = d[i + 2] = g; d[i + 3] = 255; i += 4; };
  if (V.key === 'xy') { const Z = Math.min(S.z >> 1, NZ - 1); for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) put(g40[(Z * NY + Math.min(Y, NY - 1)) * NX + Math.min(X, NX - 1)]); }
  else if (V.key === 'xz') { const Y = Math.min(S.y >> 1, NY - 1); for (let r = 0; r < H; r++) { const Z = Math.max(0, Math.min(NZ - 1, NZ - 1 - r)); for (let X = 0; X < W; X++) put(g40[(Z * NY + Y) * NX + Math.min(X, NX - 1)]); } }
  else { const X = Math.min(S.x >> 1, NX - 1); for (let r = 0; r < H; r++) { const Z = Math.max(0, Math.min(NZ - 1, NZ - 1 - r)); for (let Y = 0; Y < W; Y++) put(g40[(Z * NY + Math.min(Y, NY - 1)) * NX + X]); } }
  V.grx.putImageData(V.gimg, 0, 0);
}
function fillOverlay(V) {
  const sl = V.sl, w = V.w, h = V.h, d = V.oimg.data, a = Math.round(S.alpha * 255), sa = Math.round(S.alpha * 0.55 * 255);
  d.fill(0);
  for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) {
    const i = v * w + u, L = sl[i];
    let c = null, al = a;
    if (L === 2 && S.open) c = OVL.open;
    else if (L === 3 && S.closed) c = OVL.closed;
    else if (L >= 4) { const sp = SOLID_MAP[L]; if (sp && sp.on) { c = sp.rgb; al = sa; } }
    if (S.env && L && ((u && !sl[i - 1]) || (u < w - 1 && !sl[i + 1]) || (v && !sl[i - w]) || (v < h - 1 && !sl[i + w]))) { c = OVL.env; al = 255; }
    if (c) { const j = i * 4; d[j] = c[0]; d[j + 1] = c[1]; d[j + 2] = c[2]; d[j + 3] = al; }
  }
  V.ovx.putImageData(V.oimg, 0, 0);
}
function draw(V) {
  const c = V.cv, g = V.ctx, W = c.width, H = c.height;
  if (!W || !H) return;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = '#090F17'; g.fillRect(0, 0, W, H);
  if (!lab) return;
  const s = Math.min(W / V.w, H / V.h) * V.k;
  const ox = W / 2 - V.cx * s, oy = H / 2 - V.cy * s, dpr = W / (c.getBoundingClientRect().width || W);
  V.s = s; V.ox = ox; V.oy = oy;
  g.setTransform(s, 0, 0, s, ox, oy);
  g.imageSmoothingEnabled = true;
  g.drawImage(V.gr, 0, 0, V.w, V.h);
  g.imageSmoothingEnabled = s < 3;
  g.drawImage(V.ov, 0, 0);
  g.setTransform(1, 0, 0, 1, 0, 0);
  if (S.cross) {
    const [cu, cvv] = cross(V), X = ox + (cu + 0.5) * s, Y = oy + (cvv + 0.5) * s;
    g.strokeStyle = 'rgba(248,250,252,.6)'; g.lineWidth = Math.max(1, dpr); g.setLineDash([4 * dpr, 4 * dpr]);
    g.beginPath(); g.moveTo(X, 0); g.lineTo(X, H); g.moveTo(0, Y); g.lineTo(W, Y); g.stroke(); g.setLineDash([]);
  }
  const pxmm = s * 1000 / VOX, want = W * 0.24 / pxmm;
  const L = [0.05, 0.1, 0.2, 0.5, 1, 2, 5].reduce((b, x) => x <= want ? x : b, 0.05), bw = L * pxmm, bx = 12 * dpr, by = H - 12 * dpr;
  g.fillStyle = 'rgba(9,15,23,.76)'; g.fillRect(bx - 6 * dpr, by - 22 * dpr, Math.max(bw, 44 * dpr) + 12 * dpr, 28 * dpr);
  g.fillStyle = '#F8FAFC'; g.fillRect(bx, by - 3 * dpr, bw, 2.5 * dpr);
  g.font = `500 ${11 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`; g.textBaseline = 'bottom';
  g.fillText(L >= 1 ? L + ' mm' : Math.round(L * 1000) + ' µm', bx, by - 6 * dpr);
}

function rebuild(keys) {
  for (const k of keys) { const V = VIEWS[k]; if (V) { fillSlice(V); fillGrey(V); fillOverlay(V); } }
  for (const V of Object.values(VIEWS)) draw(V);
  $('o-xy').textContent = `z = ${S.z} / ${nz - 1} (${mm((S.z + 0.5) * VOX)} mm)`;
  $('o-xz').textContent = `y = ${S.y} (${mm((S.y + 0.5) * VOX)} mm)`;
  $('o-yz').textContent = `x = ${S.x} (${mm((S.x + 0.5) * VOX)} mm)`;
  $('r-z').value = S.z; $('r-y').value = S.y; $('r-x').value = S.x;
  $('pct-z').textContent = Math.round(100 * S.z / Math.max(1, nz - 1)) + '%';
  updateZStat(S.z);
  drawZprof();
}
function updateZStat(zi) {
  const o = M.slice_open_pct[zi], cl = M.slice_closed_pct[zi];
  const h = mm((zi + 0.5) * VOX);
  $('sl-stat').innerHTML = o == null
    ? `<span style="color:var(--mute)">Height ${h} mm · outside tablet</span>`
    : `<span style="color:var(--mute)">Height ${h} mm</span><span style="color:var(--o)">Open ${pct(o, 1)}</span><span style="color:var(--c)">Closed ${pct(cl, 1)}</span><span style="color:var(--ink-strong)">Total ${pct(o + cl, 1)}</span>`;
}
function pickPoint(V, u, v) {
  const p = toVol(V, u, v); if (!p) return;
  const keys = [];
  if (p.z !== S.z) keys.push('xy');
  if (p.y !== S.y) keys.push('xz');
  if (p.x !== S.x) keys.push('yz');
  Object.assign(S, p);
  rebuild(keys);
}
function readout(V, u, v) {
  const p = toVol(V, u, v); if (!p) return;
  const L = lab[(p.z * ny + p.y) * nx + p.x];
  let phaseHtml;
  if (L >= 4 && SOLID_MAP[L]) {
    const sp = SOLID_MAP[L];
    phaseHtml = `<span style="color:${sp.hex};font-weight:600">${sp.label}</span>`;
  } else {
    const names = ['Outside air', 'Solid matrix', 'Open pore', 'Closed pore'];
    const cls = ['', 'phase-solid', 'phase-open', 'phase-closed'][L] || '';
    phaseHtml = `<span class="${cls}">${names[L] || 'Solid matrix'}</span>`;
  }
  $('readout').innerHTML = `Voxel (${p.x}, ${p.y}, ${p.z}) · ${mm((p.x + 0.5) * VOX)}, ${mm((p.y + 0.5) * VOX)}, ${mm((p.z + 0.5) * VOX)} mm · ${phaseHtml}`;
}

// ---------------------------------------------------------------- SVG Charts (inline card-footer readouts, no clipped tooltips)
function ticks(a, b, n) {
  if (!(b > a)) return [a];
  const st0 = (b - a) / Math.max(1, n), mag = 10 ** Math.floor(Math.log10(st0)), e = st0 / mag;
  const st = (e >= 7.5 ? 10 : e >= 3.5 ? 5 : e >= 1.5 ? 2 : 1) * mag, out = [];
  for (let t = Math.ceil(a / st - 1e-9) * st; t <= b + 1e-9; t += st) out.push(+t.toFixed(10));
  return out;
}
function frame(svg, o) {
  const W = svg.clientWidth || 340, H = svg.clientHeight || 176;
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
  const m = {l: 42, r: o.r ?? 14, t: 12, b: 34};
  const X = v => m.l + (v - o.x0) / Math.max(1e-12, o.x1 - o.x0) * (W - m.l - m.r);
  const Y = v => H - m.b - (v - o.y0) / Math.max(1e-12, o.y1 - o.y0) * (H - m.t - m.b);
  let s = '';
  for (const t of ticks(o.y0, o.y1, o.yn || 3)) {
    s += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${m.l - 6}" y="${Y(t) + 3.5}" text-anchor="end" font-size="10">${t}${o.yu || ''}</text>`;
  }
  for (const t of ticks(o.x0, o.x1, Math.max(2, Math.min(o.xn || 4, Math.floor((W - m.l - m.r) / 64))))) {
    s += `<line class="axis" x1="${X(t)}" x2="${X(t)}" y1="${H - m.b}" y2="${H - m.b + 4}"/><text x="${X(t)}" y="${H - m.b + 15}" text-anchor="middle" font-size="10">${o.xt ? o.xt(t) : t}</text>`;
  }
  s += `<line class="axis" x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}"/>`;
  if (o.xl) s += `<text x="${(m.l + W - m.r) / 2}" y="${H - 3}" text-anchor="middle" font-size="10">${o.xl}</text>`;
  return {W, H, m, X, Y, s};
}
const svgPath = (xs, ys, X, Y) => {
  let d = '', pen = false;
  for (let i = 0; i < xs.length; i++) {
    if (ys[i] == null || !isFinite(ys[i])) { pen = false; continue; }
    d += (pen ? 'L' : 'M') + X(xs[i]).toFixed(1) + ' ' + Y(ys[i]).toFixed(1);
    pen = true;
  }
  return d;
};

let zHover = null;
function drawZprof() {
  const svg = $('zprof');
  if (!M || !svg.clientWidth) return;
  const n = M.slice_open_pct.length;
  if (!n) return;
  const xs = Array.from({length: n}, (_, z) => (z + 0.5) * VOX / 1000);
  const o = M.slice_open_pct, c = M.slice_closed_pct, tot = o.map((v, i) => v == null ? null : v + c[i]);
  const valid = tot.filter(v => v != null && isFinite(v));
  const ymax = valid.length ? Math.max(10, Math.ceil((Math.max(...valid) + 2) / 5) * 5) : 10;
  const fr = frame(svg, {x0: 0, x1: n * VOX / 1000, y0: 0, y1: ymax, xl: 'height (mm)', yu: '%', yn: 3});
  let s = fr.s;
  s += `<path d="${svgPath(xs, o, fr.X, fr.Y)}" fill="none" stroke="var(--o-sw)" stroke-width="2" stroke-linejoin="round"/>`;
  s += `<path d="${svgPath(xs, c, fr.X, fr.Y)}" fill="none" stroke="var(--c-sw)" stroke-width="2" stroke-linejoin="round"/>`;
  const xm = fr.X((S.z + 0.5) * VOX / 1000);
  s += `<line x1="${xm}" x2="${xm}" y1="${fr.m.t}" y2="${fr.H - fr.m.b}" stroke="var(--acc)" stroke-width="1.8"/>`;
  if (o[S.z] != null) s += `<circle cx="${xm}" cy="${fr.Y(o[S.z])}" r="3.8" fill="var(--o-sw)"/>`;
  if (zHover != null && zHover !== S.z) {
    const xh = fr.X((zHover + 0.5) * VOX / 1000);
    s += `<line x1="${xh}" x2="${xh}" y1="${fr.m.t}" y2="${fr.H - fr.m.b}" stroke="var(--mute)" stroke-dasharray="3 3" stroke-width="1"/>`;
  }
  svg.innerHTML = s;

  const at = e => {
    const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) * fr.W / Math.max(1, r.width);
    const frac = Math.max(0, Math.min(1, (px - fr.m.l) / Math.max(1, fr.W - fr.m.l - fr.m.r)));
    return Math.min(n - 1, Math.max(0, Math.round(frac * (n - 1))));
  };
  svg.onpointermove = e => {
    const i = at(e); zHover = i; updateZStat(i);
    if (e.buttons && i !== S.z) { S.z = i; rebuild(['xy']); } else drawZprof();
  };
  svg.onpointerdown = e => { const i = at(e); if (i !== S.z) { S.z = i; rebuild(['xy']); } };
  svg.onpointerleave = () => { zHover = null; updateZStat(S.z); drawZprof(); };
}

function makeLineChart(svg, footEl, defaultFootHtml, xs, ys, o) {
  let hi = null;
  const draw1 = () => {
    if (!svg.clientWidth || !xs.length) return;
    const fr = frame(svg, o);
    let s = fr.s + (o.under ? o.under(fr) : '');
    s += `<path d="${svgPath(xs, ys, fr.X, fr.Y)}" fill="none" stroke="${o.stroke || 'var(--acc)'}" stroke-width="2" stroke-linejoin="round"/>`;
    if (hi != null && ys[hi] != null) {
      const x = fr.X(xs[hi]), y = fr.Y(ys[hi]);
      s += `<line x1="${x}" x2="${x}" y1="${fr.m.t}" y2="${fr.H - fr.m.b}" stroke="var(--mute)" stroke-dasharray="3 3" stroke-width="1"/>`;
      s += `<circle cx="${x}" cy="${y}" r="4" fill="${o.stroke || 'var(--acc)'}"/>`;
    }
    svg.innerHTML = s;
    svg.onpointermove = e => {
      const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) * fr.W / Math.max(1, r.width);
      let best = 0, bd = Infinity;
      for (let i = 0; i < xs.length; i++) { const d = Math.abs(fr.X(xs[i]) - px); if (d < bd) { bd = d; best = i; } }
      hi = best;
      footEl.innerHTML = o.foot(best);
      draw1();
    };
    svg.onpointerleave = () => { hi = null; footEl.innerHTML = defaultFootHtml; draw1(); };
  };
  footEl.innerHTML = defaultFootHtml;
  const ro = new ResizeObserver(draw1); ro.observe(svg); OBS.push(ro);
  CHART_REDRAWS.push(draw1);
  return draw1;
}

function hbars(id, rows, fmtv, amber = false) {
  const box = $(id);
  if (!rows.length) { box.innerHTML = '<p style="font-size:12px;color:var(--mute)">No bins above 0.05%.</p>'; return; }
  const max = Math.max(...rows.map(r => r[1]), 1e-9);
  box.innerHTML = rows.map(r => `<div class="hb-row"><span class="lbl">${r[0]}</span><div class="trk"><i class="${amber ? 'amber' : ''}" style="width:${(100 * r[1] / max).toFixed(2)}%"></i></div><span class="val">${fmtv(r[1])}</span></div>`).join('');
}

// ---------------------------------------------------------------- 3D WebGL (Real Capsule Raytracer + Data3DTexture Volume Raymarcher)
const T = {mode: 'net', color: 'time', detail: 0.1, axis: 2, cut: 1, closed: true, shell: true, time: 1, play: false};
let R, scene, cam, ctl, segs, segMat, pts, ptMat, shell, shellMat, vol = null, volMat = null, NET = null, needs = true, inView = false, moving = false;
let ctr = [0, 0, 0];
const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 100);
const world = (x, y, z) => [x - ctr[0], z - ctr[2], -(y - ctr[1])];
const VIR = [[59, 82, 139], [44, 114, 142], [33, 145, 140], [39, 173, 129], [94, 201, 98], [170, 220, 50], [253, 231, 37]];
const rampCss = () => 'linear-gradient(90deg,' + VIR.map(c => `rgb(${c})`).join(',') + ')';
const OPEN_C = [245 / 255, 158 / 255, 11 / 255], CLOSED_C = [56 / 255, 189 / 255, 248 / 255];
let R_LO = Math.log(10), R_HI = Math.log(150);
const fmtT = s => s >= 1 ? s.toFixed(s >= 10 ? 0 : 1) + ' s' : s >= 1e-3 ? (s * 1e3).toFixed(s >= 0.01 ? 0 : 1) + ' ms' : s >= 1e-6 ? (s * 1e6).toFixed(s >= 1e-5 ? 0 : 1) + ' µs' : (s * 1e9).toFixed(0) + ' ns';

function init3d() {
  const cv = $('gl');
  R = new THREE.WebGLRenderer({canvas: cv, antialias: true});
  R.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  R.setClearColor(0x071019, 1);
  R.localClippingEnabled = true;
  scene = new THREE.Scene();
  cam = new THREE.PerspectiveCamera(35, 1, 0.05, 300);
  ctl = new THREE.OrbitControls(cam, cv);
  ctl.enableDamping = true; ctl.dampingFactor = 0.12;
  ctl.addEventListener('change', () => { needs = true; });
  ctl.addEventListener('start', () => { moving = true; quality(); });
  ctl.addEventListener('end', () => { moving = false; quality(); });
  scene.add(new THREE.AmbientLight(0xffffff, 0.55));
  const dl = new THREE.DirectionalLight(0xffffff, 0.75); dl.position.set(4, 10, 6); scene.add(dl);
  resetView();
  const ro3 = new ResizeObserver(size3d); ro3.observe($('stage')); OBS.push(ro3);
  const io3 = new IntersectionObserver(es => { inView = es[0].isIntersecting; needs = true; }); io3.observe(cv); OBS.push(io3);
  let down = null;
  cv.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; });
  cv.addEventListener('pointerup', e => { if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5 && T.mode === 'net') pickChannel(e); down = null; });
  requestAnimationFrame(loop);
}
function resetView() { const k = EXT / 10.9; cam.position.set(9.5 * k, 8.5 * k, 13.5 * k); cam.near = 0.05 * k; cam.far = 300 * k; ctl.target.set(0, 0, 0); cam.updateProjectionMatrix(); ctl.update(); needs = true; }
function quality() {
  if (!R) return;
  const full = Math.min(devicePixelRatio || 1, 2), low = moving && (T.mode !== 'net' || (NET && NET.heavy));
  R.setPixelRatio(low ? Math.max(0.5, full * 0.5) : full);
  if (volMat) volMat.uniforms.stepSize.value = low ? 1.0 : 0.5;
  size3d();
}
function size3d() {
  if (!R) return;
  const cv = $('gl'), w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  R.setSize(w, h, false);
  cam.aspect = w / h; cam.updateProjectionMatrix();
  const px = R.getDrawingBufferSize(new THREE.Vector2()).y / (2 * Math.tan(cam.fov * Math.PI / 360));
  if (ptMat) ptMat.uniforms.uScale.value = px;
  if (segMat) { segMat.uniforms.uPx.value = px; segMat.uniforms.uProj.value.copy(cam.projectionMatrix); }
  needs = true;
}
let lastT = 0;
function loop(now) {
  requestAnimationFrame(loop);
  if (T.play && segMat) {
    const dt = lastT ? Math.min(0.1, (now - lastT) / 1000) : 0;
    T.time = Math.min(1, T.time + dt / 7);
    setTime(T.time);
    if (T.time >= 1) stopPlay();
  }
  lastT = now;
  if (!inView || ACTIVE_TAB !== '3d') return;
  const moved = ctl.update();
  if (moved || needs) {
    if (volMat) volMat.uniforms.cameraPos.value.copy(cam.position);
    R.render(scene, cam); needs = false;
  }
}

const SEG_VS = `
attribute vec2 corner; attribute vec4 aA; attribute vec4 aTA; attribute vec4 aB; attribute vec4 aTB;
uniform float uMinRank; uniform float uClosed; uniform vec4 uCut; uniform float uPx;
varying vec3 vPos; varying vec3 vA; varying vec3 vB; varying float vR; varying vec2 vT; varying float vOpen; varying float vRum; varying float vSup;
void main(){
  float f = aTA.y;
  float last = mod(floor(f / 2.0 + 0.25), 2.0);
  float open = mod(f, 2.0);
  bool cut = dot(aA.xyz, uCut.xyz) > uCut.w && dot(aB.xyz, uCut.xyz) > uCut.w;
  if (last > 0.5 || aTA.z < uMinRank || (open < 0.5 && uClosed < 0.5) || cut) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec3 a = (modelViewMatrix * vec4(aA.xyz, 1.0)).xyz;
  vec3 b = (modelViewMatrix * vec4(aB.xyz, 1.0)).xyz;
  vec3 mid = 0.5 * (a + b);
  float r = max(0.5 * (aA.w + aB.w), 0.75 * (-mid.z) / uPx);
  vec3 toCam = normalize(-mid);
  vec3 ax = b - a;
  vec3 dp = ax - dot(ax, toCam) * toCam;
  float lp = length(dp);
  vec3 u = lp > 1e-7 ? dp / lp : normalize(cross(toCam, vec3(0.31, 0.83, 0.47)));
  vec3 v = normalize(cross(toCam, u));
  float m = 1.3 * r;
  vec3 p = mid + toCam * r + u * corner.x * (0.5 * lp + m) + v * corner.y * m;
  vPos = p; vA = a; vB = b; vR = r; vT = vec2(aTA.x, aTB.x); vOpen = open; vRum = 500.0 * (aA.w + aB.w); vSup = aTA.w;
  gl_Position = projectionMatrix * vec4(p, 1.0);
}`;
const SEG_FS = `
uniform mat4 uProj; uniform float uMode; uniform float uTime; uniform vec3 uOpenC; uniform vec3 uClosedC;
uniform float uRlo; uniform float uRhi;
varying vec3 vPos; varying vec3 vA; varying vec3 vB; varying float vR; varying vec2 vT; varying float vOpen; varying float vRum; varying float vSup;
vec3 ramp(float t){
  t = clamp(t, 0.0, 1.0) * 6.0;
  vec3 c0 = vec3(59.,82.,139.)/255., c1 = vec3(44.,114.,142.)/255., c2 = vec3(33.,145.,140.)/255., c3 = vec3(39.,173.,129.)/255.,
       c4 = vec3(94.,201.,98.)/255., c5 = vec3(170.,220.,50.)/255., c6 = vec3(253.,231.,37.)/255.;
  if (t < 1.0) return mix(c0, c1, t); if (t < 2.0) return mix(c1, c2, t - 1.0); if (t < 3.0) return mix(c2, c3, t - 2.0);
  if (t < 4.0) return mix(c3, c4, t - 3.0); if (t < 5.0) return mix(c4, c5, t - 4.0); return mix(c5, c6, t - 5.0);
}
void main(){
  vec3 rd = normalize(vPos);
  vec3 ba = vB - vA, oa = -vA;
  float baba = dot(ba, ba), bard = dot(ba, rd), baoa = dot(ba, oa), rdoa = dot(rd, oa), oaoa = dot(oa, oa);
  float t = -1.0, s = 0.0; vec3 n = vec3(0.0, 0.0, 1.0);
  float qa = baba - bard * bard, qb = baba * rdoa - baoa * bard, qc = baba * oaoa - baoa * baoa - vR * vR * baba;
  float h = qb * qb - qa * qc;
  if (baba > 1e-14 && h >= 0.0 && qa > 1e-14) {
    t = (-qb - sqrt(h)) / qa;
    float y = baoa + t * bard;
    if (y > 0.0 && y < baba) { s = y / baba; n = (t * rd - vA - ba * s) / vR; }
    else t = -1.0;
  }
  if (t < 0.0) {
    for (int k = 0; k < 2; k++) {
      vec3 c = k == 0 ? vA : vB;
      float b2 = dot(rd, -c), c2 = dot(c, c) - vR * vR, h2 = b2 * b2 - c2;
      if (h2 > 0.0) { float tt = -b2 - sqrt(h2); if (tt > 0.0 && (t < 0.0 || tt < t)) { t = tt; s = float(k); n = (tt * rd - c) / vR; } }
    }
  }
  if (t < 0.0) discard;
  vec3 p = t * rd;
  vec4 clip = uProj * vec4(p, 1.0);
  gl_FragDepthEXT = 0.5 * clip.z / clip.w + 0.5;
  float tf = mix(vT.x, vT.y, s);
  vec3 col;
  if (uMode < 0.5) col = vOpen > 0.5 ? uOpenC : uClosedC;
  else if (uMode < 1.5) {
    if (vOpen < 0.5 || tf > 1.5) col = uClosedC * 0.32 + vec3(0.03);
    else if (tf <= uTime) col = ramp(tf / max(uTime, 1e-4));
    else col = vec3(0.28, 0.35, 0.42);
  } else if (uMode < 2.5) col = ramp((log(max(vRum, 1.0)) - uRlo) / (uRhi - uRlo));
  else col = vOpen > 0.5 ? ramp(vSup) : uClosedC * 0.32 + vec3(0.03);
  vec3 L = normalize(vec3(0.35, 0.6, 0.72));
  float l = max(dot(n, L), 0.0);
  float sp = pow(max(dot(reflect(-L, n), -rd), 0.0), 24.0);
  gl_FragColor = vec4(col * (0.34 + 0.76 * l) + vec3(0.16) * sp, 1.0);
}`;

async function loadNetwork(tick) {
  const [nb, mj] = await Promise.all([getBytes(D + 'channels.b64.txt', tick), getBytes(D + 'envelope_mesh.json', tick)]);
  const bin = atob(new TextDecoder().decode(nb)), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const buf = u8.buffer, Ly = M.net.layout;
  const TA = {uint32: Uint32Array, float32: Float32Array, uint16: Uint16Array, uint8: Uint8Array};
  const A = {};
  for (const [k, v] of Object.entries(Ly)) A[k] = new TA[v.dtype](buf, v.offset, v.length);
  return {A, mesh: JSON.parse(new TextDecoder().decode(mj))};
}
function buildNetwork(net) {
  const A = net.A, nv = M.net.nv, nc = M.net.nc, ru = M.net.radius_unit_um / 1000, pu = M.net.pos_unit_um / 1000;
  const vb = new Float32Array(nv * 8), cid = new Uint32Array(nv);
  for (let c = 0; c < nc; c++) {
    const a = A.cstart[c], b = A.cstart[c + 1], open = A.cinfo[c] & 1, rk = A.crank[c] / 255, sp = A.csup[c] / 255;
    for (let i = a; i < b; i++) {
      const w = world(A.vpos[3 * i] * pu, A.vpos[3 * i + 1] * pu, A.vpos[3 * i + 2] * pu), q = A.vt[i];
      vb.set([w[0], w[1], w[2], A.vr[i] * ru, q === 65535 ? 2 : q / 65534, open + (i === b - 1 ? 2 : 0), rk, sp], 8 * i);
      cid[i] = c;
    }
  }
  NET = {A, nv, nc, vb, cid, heavy: nv > 250000};
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('corner', new THREE.BufferAttribute(new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]), 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  const ib = new THREE.InstancedInterleavedBuffer(vb, 8, 1);
  geo.setAttribute('aA', new THREE.InterleavedBufferAttribute(ib, 4, 0));
  geo.setAttribute('aTA', new THREE.InterleavedBufferAttribute(ib, 4, 4));
  geo.setAttribute('aB', new THREE.InterleavedBufferAttribute(ib, 4, 8));
  geo.setAttribute('aTB', new THREE.InterleavedBufferAttribute(ib, 4, 12));
  geo.instanceCount = Math.max(0, nv - 1);
  segMat = new THREE.ShaderMaterial({
    vertexShader: SEG_VS, fragmentShader: SEG_FS, extensions: {fragDepth: true},
    uniforms: {uMinRank: {value: 0}, uClosed: {value: 1}, uCut: {value: new THREE.Vector4(0, 1, 0, 1e9)}, uPx: {value: 600},
               uProj: {value: new THREE.Matrix4()}, uMode: {value: 0}, uTime: {value: 1},
               uOpenC: {value: new THREE.Vector3(...OPEN_C)}, uClosedC: {value: new THREE.Vector3(...CLOSED_C)},
               uRlo: {value: R_LO}, uRhi: {value: R_HI}}});
  segs = new THREE.Mesh(geo, segMat); segs.frustumCulled = false; scene.add(segs);
  {
    const r = Array.from(A.crmean, v => v * M.net.radius_unit_um).sort((a, b) => a - b);
    if (r.length) {
      const lo = Math.max(0.5 * M.net.pos_unit_um, r[Math.floor(0.05 * (r.length - 1))]), hi = Math.max(lo * 3, r[Math.floor(0.98 * (r.length - 1))]);
      R_LO = Math.log(lo); R_HI = Math.log(hi); segMat.uniforms.uRlo.value = R_LO; segMat.uniforms.uRhi.value = R_HI;
    }
  }
  const np = M.net.npk, pp = new Float32Array(3 * np), ps = new Float32Array(np), pc = new Float32Array(3 * np);
  for (let i = 0; i < np; i++) {
    pp.set(world(A.pkpos[3 * i] * pu, A.pkpos[3 * i + 1] * pu, A.pkpos[3 * i + 2] * pu), 3 * i);
    ps[i] = 2 * A.pkr[i] * ru; pc.set(A.pkopen[i] ? OPEN_C : CLOSED_C, 3 * i);
  }
  const pg = new THREE.BufferGeometry();
  pg.setAttribute('position', new THREE.BufferAttribute(pp, 3));
  pg.setAttribute('aSize', new THREE.BufferAttribute(ps, 1));
  pg.setAttribute('aColor', new THREE.BufferAttribute(pc, 3));
  const gl = R.getContext(), maxPt = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1];
  ptMat = new THREE.ShaderMaterial({
    uniforms: {uScale: {value: 600}, uMax: {value: maxPt}, uDim: {value: 1}},
    vertexShader: `attribute float aSize; attribute vec3 aColor; uniform float uScale; uniform float uMax; varying vec3 vC;
      void main(){ vC = aColor; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
        gl_PointSize = clamp(aSize * uScale / -mv.z, 1.5, uMax); }`,
    fragmentShader: `varying vec3 vC; uniform float uDim; void main(){ vec2 c = gl_PointCoord * 2.0 - 1.0; float r2 = dot(c, c); if (r2 > 1.0) discard;
        vec3 n = vec3(c.x, -c.y, sqrt(1.0 - r2)); float l = max(dot(n, normalize(vec3(0.35, 0.55, 0.75))), 0.0);
        gl_FragColor = vec4(uDim * (vC * (0.32 + 0.78 * l) + vec3(0.18) * pow(l, 18.0)), 1.0); }`,
  });
  pts = new THREE.Points(pg, ptMat); pts.frustumCulled = false; scene.add(pts);
  NET.pk = pp;

  const mp = net.mesh.positions_xyz_um, sp = new Float32Array(mp.length);
  for (let i = 0; i < mp.length; i += 3) sp.set(world(mp[i] / 1000, mp[i + 1] / 1000, mp[i + 2] / 1000), i);
  const sg = new THREE.BufferGeometry(); sg.setAttribute('position', new THREE.BufferAttribute(sp, 3)); sg.setIndex(net.mesh.triangles); sg.computeVertexNormals();
  shellMat = new THREE.MeshPhongMaterial({color: 0xcbd5e1, transparent: true, opacity: 0.14, depthWrite: false, side: THREE.DoubleSide, clippingPlanes: [clipPlane]});
  shell = new THREE.Mesh(sg, shellMat); shell.renderOrder = 2; scene.add(shell);

  T.color = M.net.timed ? 'time' : 'open';
  $('t-color').value = T.color;
  size3d(); recolor(); refilter(); setTime(1); detailLabel();

  const N = M.net, fl = N.fluid || {};
  $('d3-note').textContent = `Loaded pool (at 100% Detail): ${nf(N.n_open_shown)} of ${nf(N.n_open_total)} open channels, ${nf(N.n_closed_shown)} of ${nf(N.n_closed_total)} closed channels, and ${nf(N.npk)} of ${nf(N.n_pockets_all)} closed pockets. ` +
    (N.timed ? `Model liquid: γ = ${rnd(1000 * fl.surface_tension_n_m, 1)} mN/m, μ = ${rnd(1000 * fl.viscosity_pa_s, 3)} mPa·s, θ = ${rnd(fl.contact_angle_deg, 1)}°.` : 'Water arrival model was not run for this analysis.');
}

function cutValue(ax) { const ext = [nx, ny, nz][ax] * VOX / 1000; return -VOX / 2000 + T.cut * ext; }
function refilter() {
  if (volMat) { const c = volMat.uniforms.cutHi.value; c.set(NX, NY, NZ); c.setComponent(T.axis, Math.max(1, T.cut * [NX, NY, NZ][T.axis])); }
  if (!NET) { needs = true; return; }
  const lim = cutValue(T.axis);
  const w = T.axis === 0 ? lim - ctr[0] : T.axis === 1 ? lim - ctr[1] : lim - ctr[2];
  if (T.axis === 0) { clipPlane.set(new THREE.Vector3(-1, 0, 0), w + 0.003 * EXT); segMat.uniforms.uCut.value.set(1, 0, 0, w); }
  else if (T.axis === 1) { clipPlane.set(new THREE.Vector3(0, 0, 1), w + 0.003 * EXT); segMat.uniforms.uCut.value.set(0, 0, -1, w); }
  else { clipPlane.set(new THREE.Vector3(0, -1, 0), w + 0.003 * EXT); segMat.uniforms.uCut.value.set(0, 1, 0, w); }
  segMat.uniforms.uMinRank.value = 1 - T.detail;
  segMat.uniforms.uClosed.value = T.closed ? 1 : 0;
  const c = segMat.uniforms.uCut.value, pp = NET.pk, rk = NET.A.pkrank, lim255 = 255 * (1 - T.detail), idx = [];
  for (let i = 0; i < rk.length; i++) if (rk[i] >= lim255 && pp[3 * i] * c.x + pp[3 * i + 1] * c.y + pp[3 * i + 2] * c.z <= c.w) idx.push(i);
  pts.geometry.setIndex(idx);
  pts.visible = T.mode === 'net' && T.closed;
  detailLabel();
  needs = true;
}
function recolor() {
  if (!segMat) return;
  segMat.uniforms.uMode.value = {open: 0, time: 1, width: 2, supply: 3}[T.color];
  ptMat.uniforms.uDim.value = T.color === 'open' || T.color === 'width' ? 1 : 0.32;
  for (const el of document.querySelectorAll('.time-only')) el.hidden = !(T.mode === 'net' && T.color === 'time' && M.net && M.net.timed);
  if (T.color !== 'time') stopPlay();
  needs = true; legend();
}
function setTime(u) {
  T.time = u;
  if (segMat) segMat.uniforms.uTime.value = u;
  $('t-time').value = Math.round(u * 1000);
  if (!(M && M.net && M.net.timed)) return;
  const ts = M.net.t_ref_s * u * u, up = M.uptake;
  let frac = null;
  if (up && up.time_s && up.time_s.length) {
    let k = 0; while (k < up.time_s.length - 1 && up.time_s[k + 1] <= ts) k++;
    frac = ts < up.time_s[0] ? 0 : up.fraction[k];
  }
  $('o-time').textContent = fmtT(ts) + (frac != null ? ' · ' + Math.round(100 * frac) + '%' : '');
  needs = true;
}
function stopPlay() { T.play = false; const b = $('t-play'); if (b) { b.textContent = '▶ Play'; b.setAttribute('aria-pressed', 'false'); } }

function legend() {
  const L = $('legend'), net = M && M.net && M.net.stats;
  const title = T.mode === 'net' ? '3D Water Channel Skeleton' : T.mode === 'vol' ? 'Resolved Pore Space Volume' : 'Cut-Open Tablet Matrix';
  const spec = net && net.total_length_mm != null ? `${lenTxt(net.total_length_mm)} centreline · ${nf(M.net.n_open_total + M.net.n_closed_total)} channels` : '';
  let body = '';
  if (T.mode === 'net') {
    if (T.color === 'open') body = `<div class="sw-row"><span><i class="sw sw-open"></i>Open (surface-connected)</span><span><i class="sw sw-closed"></i>Closed</span></div>`;
    else if (T.color === 'time') body = `<div class="grad" style="background:${rampCss()}"></div><div class="ends"><span>surface (early)</span><span>current front</span></div><div class="sw-row"><span><i class="sw" style="background:#47596b"></i>Not reached yet</span><span><i class="sw" style="background:#1c3d4d"></i>Closed</span></div>`;
    else if (T.color === 'supply') body = `<div class="grad" style="background:${rampCss()}"></div><div class="ends"><span>low flow</span><span>high flow supplied</span></div>`;
    else body = `<div class="grad" style="background:${rampCss()}"></div><div class="ends"><span>≤ ${rnd(2 * Math.exp(R_LO))} µm</span><span>≥ ${rnd(2 * Math.exp(R_HI))} µm</span></div>`;
  } else if (T.mode === 'vol') {
    body = `<div class="sw-row"><span><i class="sw sw-open"></i>Open pores</span><span><i class="sw sw-closed"></i>Closed pores</span></div>`;
  } else {
    body = `<div class="sw-row"><span><i class="sw sw-open"></i>Open pore walls</span><span><i class="sw sw-closed"></i>Closed walls</span></div>`;
  }
  L.innerHTML = `<div class="t">${title}</div>${spec ? `<div class="sub">${spec}</div>` : ''}${body}`;
}

function detailLabel() {
  if (!M || !M.net) return;
  const no = Math.round(T.detail * M.net.n_open_shown);
  const nc = T.closed ? Math.round(T.detail * (M.net.n_closed_shown + M.net.npk)) : 0;
  $('o-min').textContent = Math.round(T.detail * 100) + '% (' + nf(no) + ' open' + (T.closed ? ', ' + nf(nc) + ' closed' : '') + ')';
}

const KIND = ['between two junctions', 'reaches surface / dead end', 'isolated branch', 'closed loop'];
function pickChannel(e) {
  if (!NET) return;
  const r = $('gl').getBoundingClientRect(), ndc = new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(ndc, cam);
  const o = rc.ray.origin, d = rc.ray.direction, vb = NET.vb, cut = segMat.uniforms.uCut.value, minRank = 1 - T.detail;
  const pxw = 2 * Math.tan(cam.fov * Math.PI / 360) / r.height;
  let best = -1, bt = Infinity;
  for (let i = 0; i < NET.nv - 1; i++) {
    const k = 8 * i, f = vb[k + 5];
    if (f >= 2 || vb[k + 6] < minRank || (!(f % 2) && !T.closed)) continue;
    const ax = vb[k], ay = vb[k + 1], az = vb[k + 2], bx = vb[k + 8], by = vb[k + 9], bz = vb[k + 10];
    if (ax * cut.x + ay * cut.y + az * cut.z > cut.w && bx * cut.x + by * cut.y + bz * cut.z > cut.w) continue;
    const ux = bx - ax, uy = by - ay, uz = bz - az, wx = o.x - ax, wy = o.y - ay, wz = o.z - az;
    const aa = ux * ux + uy * uy + uz * uz, bb = ux * d.x + uy * d.y + uz * d.z, dd = ux * wx + uy * wy + uz * wz, ee = d.x * wx + d.y * wy + d.z * wz;
    const den = aa - bb * bb;
    const sc = den > 1e-12 ? Math.min(1, Math.max(0, (dd - bb * ee) / den)) : 0;
    const px = ax + ux * sc, py = ay + uy * sc, pz = az + uz * sc;
    const tr = (px - o.x) * d.x + (py - o.y) * d.y + (pz - o.z) * d.z;
    if (tr <= 0 || tr >= bt) continue;
    const qx = o.x + d.x * tr - px, qy = o.y + d.y * tr - py, qz = o.z + d.z * tr - pz;
    const rad = Math.max(vb[k + 3], 4 * pxw * tr);
    if (qx * qx + qy * qy + qz * qz <= rad * rad) { bt = tr; best = i; }
  }
  const box = $('pick');
  if (best < 0) { box.hidden = true; return; }
  const c = NET.cid[best], A = NET.A, info = A.cinfo[c], ru = M.net.radius_unit_um;
  let t0 = Infinity, t1 = -Infinity;
  for (let i = A.cstart[c]; i < A.cstart[c + 1]; i++) {
    const q = A.vt[i];
    if (q !== 65535) { const ts = M.net.t_ref_s * (q / 65534) ** 2; t0 = Math.min(t0, ts); t1 = Math.max(t1, ts); }
  }
  const isOpen = !!(info & 1);
  const rows = [
    ['Topology', KIND[(info >> 1) & 3]],
    ['Length', nf(Math.round(A.clen[c])) + ' µm'],
    ['Avg width', rnd(2 * A.crmean[c] * ru, 1) + ' µm'],
    ['Narrowest', rnd(2 * A.crmin[c] * ru, 1) + ' µm'],
  ];
  if (isFinite(A.ctort[c])) rows.push(['Tortuosity', A.ctort[c].toFixed(2)]);
  if (isOpen && M.net.timed) {
    const f = 10 ** ((A.csup[c] / 255 - 1) * 5) * M.net.max_supply_um3 / Math.max(M.net.open_volume_um3, 1);
    rows.push(['Open supply', f >= 0.01 ? Math.round(100 * f) + '%' : f >= 1e-4 ? (100 * f).toFixed(2) + '%' : '<0.01%']);
    rows.push(['Model arrival', isFinite(t0) ? fmtT(t0) + (t1 > t0 * 1.02 ? ' → ' + fmtT(t1) : '') : 'Not reached']);
  } else if (!isOpen) rows.push(['Model arrival', 'Never reached']);

  box.hidden = false;
  box.replaceChildren(
    el('div', {class: 'pick-head'},
      el('span', {text: (isOpen ? 'Open' : 'Closed') + ' channel #' + (c + 1)}),
      el('button', {type: 'button', class: 'pick-close', 'aria-label': 'Close channel inspector', text: '✕', onclick: () => { box.hidden = true; }})
    ),
    el('dl', {class: 'pick-dl'}, ...rows.flatMap(([k, v]) => [el('dt', {text: k}), el('dd', {text: v})])),
    el('button', {type: 'button', class: 'btn sm', text: 'Show in orthogonal slices', onclick: () => {
      if (!lab) return;
      const pu = M.net.pos_unit_um;
      S.x = Math.max(0, Math.min(nx - 1, Math.round(A.vpos[3 * best] * pu / VOX)));
      S.y = Math.max(0, Math.min(ny - 1, Math.round(A.vpos[3 * best + 1] * pu / VOX)));
      S.z = Math.max(0, Math.min(nz - 1, Math.round(A.vpos[3 * best + 2] * pu / VOX)));
      setTab('slices');
      rebuild(['xy', 'xz', 'yz']);
    }})
  );
}

async function buildVolume() {
  if (vol) return;
  if (!R.capabilities.isWebGL2) throw new Error('This browser has no WebGL 2, which the pore-space views need.');
  const data = new Uint8Array(NX * NY * NZ * 4);
  for (let Z = 0; Z < NZ; Z++) {
    for (let Y = 0; Y < NY; Y++) for (let X = 0; X < NX; X++) {
      let o = 0, c = 0, e = 0;
      for (let dz = 0; dz < 2; dz++) for (let dy = 0; dy < 2; dy++) {
        const b = ((2 * Z + dz) * ny + 2 * Y + dy) * nx + 2 * X;
        for (let dx = 0; dx < 2; dx++) { const L = lab[b + dx]; if (L) { e++; if (L === 2) o++; else if (L === 3) c++; } }
      }
      const i = 4 * ((Z * NY + Y) * NX + X);
      data[i] = o * 31.875; data[i + 1] = c * 31.875; data[i + 2] = e * 31.875; data[i + 3] = 255;
    }
    if (Z % 16 === 15) await new Promise(r => setTimeout(r));
  }
  const tex = new THREE.Data3DTexture(data, NX, NY, NZ);
  tex.format = THREE.RGBAFormat; tex.type = THREE.UnsignedByteType;
  tex.minFilter = tex.magFilter = THREE.LinearFilter; tex.unpackAlignment = 1; tex.needsUpdate = true;
  volMat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3, transparent: true, side: THREE.BackSide, depthWrite: false,
    uniforms: {map: {value: tex}, dims: {value: new THREE.Vector3(NX, NY, NZ)}, cutHi: {value: new THREE.Vector3(NX, NY, NZ)},
      cameraPos: {value: new THREE.Vector3()}, style: {value: 0}, stepSize: {value: 0.5},
      cOpen: {value: new THREE.Color(0xf59e0b)}, cClosed: {value: new THREE.Color(0x38bdf8)}, cSolid: {value: new THREE.Color(0xe4dccb)}},
    vertexShader: `in vec3 position; uniform mat4 modelMatrix; uniform mat4 modelViewMatrix; uniform mat4 projectionMatrix; uniform vec3 cameraPos;
      out vec3 vOrigin; out vec3 vDirection;
      void main(){ vOrigin = vec3(inverse(modelMatrix) * vec4(cameraPos, 1.0)); vDirection = position - vOrigin; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `precision highp float; precision highp sampler3D;
      in vec3 vOrigin; in vec3 vDirection; out vec4 color;
      uniform sampler3D map; uniform vec3 dims; uniform vec3 cutHi; uniform int style; uniform float stepSize; uniform vec3 cOpen; uniform vec3 cClosed; uniform vec3 cSolid;
      vec2 hitBox(vec3 o, vec3 d, vec3 lo, vec3 hi){ vec3 inv = 1.0 / d; vec3 t0 = (lo - o) * inv, t1 = (hi - o) * inv; vec3 a = min(t0, t1), b = max(t0, t1);
        return vec2(max(max(a.x, a.y), a.z), min(min(b.x, b.y), b.z)); }
      vec4 S(vec3 p){ return texture(map, p / dims); }
      float phase(vec4 s){ return style == 0 ? s.r + s.g : s.b - s.r - s.g; }
      float F(vec3 p){ return phase(S(p)); }
      void main(){
        vec3 d = normalize(vDirection);
        vec2 b = hitBox(vOrigin, d, vec3(0.0), cutHi);
        if (b.x > b.y) discard;
        float t0 = max(b.x, 0.0), th = t0, glass = 0.0;
        vec3 p = vOrigin + t0 * d, hp = p, n = vec3(0.0, 0.0, 1.0);
        vec4 s = S(p); bool hit = false, face = false; float prevE = s.b;
        if (phase(s) > 0.5) {
          hit = true; face = true;
          vec3 inv = 1.0 / d, ta = (vec3(0.0) - vOrigin) * inv, tb = (cutHi - vOrigin) * inv, a = min(ta, tb);
          if (a.x >= a.y && a.x >= a.z) n = vec3(-sign(d.x), 0.0, 0.0); else if (a.y >= a.z) n = vec3(0.0, -sign(d.y), 0.0); else n = vec3(0.0, 0.0, -sign(d.z));
        } else {
          float t = t0;
          for (int i = 0; i < 2400; i++) {
            t += stepSize; if (t > b.y) break;
            p = vOrigin + t * d; s = S(p);
            if (style == 0 && prevE < 0.5 && s.b >= 0.5) glass += (1.0 - glass) * 0.12;
            prevE = s.b;
            if (phase(s) > 0.5) {
              float ta = t - stepSize, tb = t;
              for (int k = 0; k < 5; k++) { float tm = 0.5 * (ta + tb); if (F(vOrigin + tm * d) > 0.5) tb = tm; else ta = tm; }
              th = tb; hp = vOrigin + tb * d; hit = true; break;
            }
          }
        }
        if (!hit) { if (glass <= 0.0) discard; color = vec4(0.80, 0.92, 0.97, glass * 0.8); return; }
        if (!face) { float e = 0.8; vec3 g = vec3(F(hp + vec3(e, 0, 0)) - F(hp - vec3(e, 0, 0)), F(hp + vec3(0, e, 0)) - F(hp - vec3(0, e, 0)), F(hp + vec3(0, 0, e)) - F(hp - vec3(0, 0, e)));
          n = -normalize(g + vec3(1e-6)); }
        vec3 base;
        if (style == 0) { vec4 si = S(hp - n * 0.6); base = si.r >= si.g ? cOpen : cClosed; }
        else { base = cSolid; if (!face) { vec4 so = S(hp + n * 1.2); if (so.r > 0.2 && so.r >= so.g) base = mix(cSolid, cOpen, 0.7); else if (so.g > 0.2) base = mix(cSolid, cClosed, 0.7); } }
        vec3 L2 = normalize(vec3(0.35, -0.45, 1.0));
        float dif = max(dot(n, -d), 0.0), key = max(dot(n, L2), 0.0), depth = exp(-(th - t0) / 30.0);
        vec3 c = base * (0.26 + 0.55 * dif + 0.32 * key) * mix(0.5, 1.0, depth) + vec3(0.10) * pow(max(dot(reflect(d, n), -d), 0.0), 24.0);
        color = vec4(mix(c, vec3(0.80, 0.92, 0.97), glass * 0.45), 1.0);
      }`});
  const g = new THREE.BoxGeometry(NX, NY, NZ); g.translate(NX / 2, NY / 2, NZ / 2);
  vol = new THREE.Mesh(g, volMat);
  vol.matrixAutoUpdate = false;
  const s = 2 * VOX / 1000, o = -VOX / 2000;
  vol.matrix.set(s, 0, 0, o - ctr[0], 0, 0, s, o - ctr[2], 0, -s, 0, -(o - ctr[1]), 0, 0, 0, 1);
  vol.frustumCulled = false; vol.visible = false; scene.add(vol);
  refilter();
}

async function setMode(m) {
  T.mode = m;
  for (const [id, k] of [['m-net', 'net'], ['m-vol', 'vol'], ['m-mat', 'mat']]) $(id).setAttribute('aria-pressed', String(k === m));
  for (const x of document.querySelectorAll('.net-only')) x.hidden = m !== 'net';
  for (const x of document.querySelectorAll('.time-only')) x.hidden = !(m === 'net' && T.color === 'time' && M && M.net && M.net.timed);
  $('pick').hidden = true;
  if (m !== 'net') stopPlay();
  if (m !== 'net' && !vol) {
    const st = $('st-3d'); st.hidden = false;
    if (!lab) { st.textContent = 'Waiting for slice data…'; await LAB_READY; }
    st.textContent = 'Building 3D pore volume…';
    try { await buildVolume(); } catch (err) { st.textContent = err.message; return; }
    st.hidden = true;
  }
  if (segs) { segs.visible = m === 'net'; pts.visible = m === 'net' && T.closed; shell.visible = m === 'net' && T.shell; }
  if (vol) { vol.visible = m !== 'net'; volMat.uniforms.style.value = m === 'vol' ? 0 : 1; }
  legend(); quality(); needs = true;
}

// ---------------------------------------------------------------- populate header, charts, QC, files, notes
let LAB_OK, RUN = null;
const LAB_READY = new Promise(r => { LAB_OK = r; });

function header() {
  const s = M.summary, P = s.porosity, Tb = s.tablet || {}, cfg = s.config || {}, net = M.net && M.net.stats, th = s.threshold || {}, mem = s.memory || {};
  const roi = cfg.envelope_mode === 'full';
  const of = P.open_fraction_of_pores != null ? P.open_fraction_of_pores : P.open_percent / Math.max(P.total_percent, 1e-9);
  $('h1').textContent = M.sample;
  const metaParts = [
    rnd(M.voxel_size_um) + ' µm voxel' + ((s.input && s.input.bin_factor > 1) ? ` (${s.input.bin_factor}× binned)` : ''),
    th.contrast_to_noise != null ? 'CNR ' + nf(th.contrast_to_noise, 2) : null,
    s.runtime_s != null ? fmtDur(s.runtime_s) + (mem.peak_gb != null ? ` (${nf(mem.peak_gb, 1)} GB peak)` : '') : null,
    P.percolates_axial != null ? (P.percolates_axial ? 'Axial percolation verified' : 'No axial percolation') : null,
  ].filter(Boolean);
  $('meta-strip').replaceChildren(...metaParts.flatMap((t, i) => i ? [el('span', {'aria-hidden': 'true', text: '·'}), el('span', {text: t})] : [el('span', {text: t})]));

  const psd = s.pore_size_local_thickness, dp = s.density_porosity;
  const volSubParts = [];
  if (!roi && Tb.diameter_mm != null) volSubParts.push(`${nf(Tb.diameter_mm, 2)} × ${nf(Tb.thickness_mm, 2)} mm`);
  if (net && net.total_length_mm != null) volSubParts.push(`${lenTxt(net.total_length_mm)} channels`);
  if (psd && psd.d50_um != null) volSubParts.push(`med ${nf(psd.d50_um, 0)} µm`);

  const kpis = [
    {
      label: 'Total porosity', val: P.total_percent != null ? (+P.total_percent).toFixed(2) : '–', unit: '%', cls: '',
      sub: dp && dp.total_porosity_percent != null
        ? `Density porosity ${pct(dp.total_porosity_percent)}`
        : roi ? 'of analysed region' : `Core porosity ${pct(P.core_percent)} (>${rnd(P.shell_excluded_um)} µm)`,
    },
    {
      label: 'Open (macro) porosity', swatch: 'sw-open', val: P.open_percent != null ? (+P.open_percent).toFixed(2) : '–', unit: '%', cls: 'open',
      sub: `${(100 * of).toFixed(1)}% of pore void` + (net && net.open_length_percent != null ? ` · ${Math.round(net.open_length_percent)}% channel length` : ''),
    },
    {
      label: 'Closed (micro) porosity', swatch: 'sw-closed', val: P.closed_percent != null ? (+P.closed_percent).toFixed(2) : '–', unit: '%', cls: 'closed',
      sub: P.n_closed_pores != null ? `${nf(P.n_closed_pores)} separate closed pores` : 'sealed inside tablet',
    },
    {
      label: roi ? 'Analysed volume' : 'Filled tablet volume',
      val: Tb.envelope_volume_mm3 != null ? nf(Tb.envelope_volume_mm3, Tb.envelope_volume_mm3 >= 100 ? 1 : 2) : '–', unit: 'mm³', cls: '',
      sub: volSubParts.join(' · ') || 'calibrating envelope',
    },
  ];
  $('figs').replaceChildren(...kpis.map(k => el('div', {class: 'kpi-card'},
    el('div', {class: 'kpi-top'}, el('span', {text: k.label}), k.swatch ? el('i', {class: 'sw ' + k.swatch, 'aria-hidden': 'true'}) : null),
    el('div', {class: 'kpi-val ' + k.cls}, el('span', {text: k.val}), el('span', {class: 'unit', text: k.unit})),
    el('div', {class: 'kpi-sub', text: k.sub})
  )));

  const sp = M.solid_phases || s.solid_phases;
  const spList = sp && Array.isArray(sp.phases) && sp.phases.length >= 2 ? sp.phases : null;
  for (const k of Object.keys(SOLID_MAP)) delete SOLID_MAP[k];
  const spToggles = $('s-phases');
  if (spList) {
    // Avoid blue color collision between Closed pores and Low-density powder (#0284C7)
    if (spList.some(x => x.id === 'powder_low' || String(x.hex || '').toUpperCase() === '#0284C7')) {
      OVL.closed = [245, 158, 11];
      document.documentElement.style.setProperty('--c', '#B45309');
      document.documentElement.style.setProperty('--c-sw', '#F59E0B');
    }
    const barSegs = [];
    if (P.open_percent > 0) barSegs.push({w: P.open_percent, hex: '#EA580C', title: `Open pores: ${pct(P.open_percent, 2)}`});
    if (P.closed_percent > 0) barSegs.push({w: P.closed_percent, hex: '#F59E0B', title: `Closed pores: ${pct(P.closed_percent, 2)}`});
    const toggles = [];
    for (let idx = 0; idx < spList.length; idx++) {
      const ph = spList[idx], code = ph.code || (4 + idx), hex = ph.hex || '#059669';
      SOLID_MAP[code] = {...ph, code, hex, rgb: hexToRgb(hex), on: true};
      barSegs.push({w: ph.tablet_percent, hex, title: `${ph.label}: ${pct(ph.tablet_percent, 2)} of tablet (${pct(ph.solid_percent, 1)} of solid)`});
      const cb = el('input', {type: 'checkbox', checked: '', onchange: e => {
        SOLID_MAP[code].on = e.target.checked;
        if (lab) { for (const V of Object.values(VIEWS)) { fillOverlay(V); draw(V); } }
      }});
      toggles.push(el('label', {}, cb, el('i', {class: 'sw', style: 'background:' + hex}), ph.short_label || ph.label));
    }
    spToggles.replaceChildren(...toggles);
    const cutsTxt = (sp.cuts && sp.cuts.length) ? 'Solid cuts: ' + sp.cuts.map(c => nf(c, 0)).join(' / ') : '';
    const pc = $('phase-comp');
    pc.hidden = false;
    pc.replaceChildren(
      el('div', {class: 'phase-comp-h'},
        el('div', {},
          el('h3', {class: 'card-title', text: 'Powder density composition'}),
          el('p', {class: 'card-sub', text: '3D volume breakdown of each classified powder density phase inside the tablet envelope.'}),
        ),
        cutsTxt ? el('span', {class: 'mono', style: 'font-size:11.5px;color:var(--mute)', text: cutsTxt}) : null,
      ),
      el('div', {class: 'phase-bar', role: 'img', 'aria-label': 'Stacked tablet phase composition'},
        ...barSegs.map(seg => el('span', {style: `flex:${Math.max(0.01, seg.w)} 0 0;background:${seg.hex}`, title: seg.title}))
      ),
      el('div', {class: 'phase-cards'},
        ...spList.map(ph => {
          const rng = ph.min != null && ph.max != null ? `grey ${nf(ph.min, 0)}–${nf(ph.max, 0)}`
            : ph.max != null ? `grey < ${nf(ph.max, 0)}`
            : ph.min != null ? `grey ≥ ${nf(ph.min, 0)}` : '';
          return el('div', {class: 'phase-card'},
            el('div', {class: 'phase-card-top'}, el('span', {text: ph.label}), el('i', {class: 'sw', style: 'background:' + (ph.hex || '#059669')})),
            el('div', {class: 'phase-card-val', text: pct(ph.tablet_percent, 2)}),
            el('div', {class: 'phase-card-sub', text: `${pct(ph.solid_percent, 1)} of solid · ${nf(ph.volume_mm3, ph.volume_mm3 >= 10 ? 1 : 2)} mm³`}),
            rng || ph.mean_grey != null ? el('div', {class: 'phase-card-sub', text: [ph.mean_grey != null ? `mean grey ${nf(ph.mean_grey, 0)}` : '', rng].filter(Boolean).join(' · ')}) : null,
          );
        })
      ),
    );
  } else {
    spToggles.replaceChildren();
    $('phase-comp').hidden = true;
  }

  const w = s.warnings || [];
  if (w.length) {
    $('warns').hidden = false;
    $('warns-body').replaceChildren(el('ul', {}, ...w.map(x => el('li', {text: x}))));
  }
  $('probe-dims').textContent = `${rnd(VOX)} µm display · ${nx} × ${ny} × ${nz} vox`;
  $('foot-run').textContent = `tabpore ${s.tabpore_version || ''}`;
}

function filterTxt(pp) {
  if (!pp || !pp.filter) return 'none';
  const f = pp.filter === 'gaussian' ? 'Gaussian' + (pp.sigma != null ? ` σ = ${pp.sigma}` : '') : pp.filter === 'median' ? 'Median' + (pp.size != null ? ` ${pp.size}³` : '') : pp.filter;
  return f + (pp.selected && String(pp.selected).startsWith('auto') ? ` (auto at CNR ${nf(pp.raw_contrast_to_noise, 1)})` : '');
}

function check() {
  const th = M.summary.threshold || {}, pp = M.summary.preprocessing || {};
  const meth = {otsu: 'Otsu', multiotsu: 'Multi-Otsu', iso50: 'ISO-50', manual: 'Manual'}[th.method] || th.method;
  $('thr-text').textContent = `Filter: ${filterTxt(pp)} · Method: ${meth} (cut = ${nf(th.value, 1)})` +
    (th.contrast_to_noise != null ? ` · Post-filter CNR ${nf(th.contrast_to_noise, 2)}` : '');
  const se = M.sensitivity || [];
  if (se.length) {
    $('sens').replaceChildren(
      el('thead', {}, el('tr', {}, el('th', {text: 'Shift'}), el('th', {text: 'Grey value'}), el('th', {text: 'Total porosity'}))),
      el('tbody', {}, ...se.map(r => el('tr', {class: r.step === 0 ? 'ref' : ''},
        el('td', {text: (r.step > 0 ? '+' : r.step < 0 ? '−' : '±') + nf(Math.abs(100 * r.step), 0) + '%'}),
        el('td', {text: nf(r.threshold, 1)}),
        el('td', {text: pct(r.porosity_pct, 2)})
      )))
    );
  } else $('sens').replaceWith(el('p', {style: 'font-size:12.5px;color:var(--mute)', text: 'No histogram peaks to shift threshold between.'}));
  const have = new Set((RUN.files || []).map(f => f.path)), base = '/runs/' + encodeURIComponent(RID) + '/';
  for (const [id, f] of [['qc-hist', 'figures/qc_histogram.png'], ['qc-slices', 'figures/qc_slices.png']]) {
    if (have.has(f)) { $(id).hidden = false; $(id).querySelector('img').src = base + f; }
  }
}

const FDESC = {'summary.json': 'every number of the analysis', 'report.md': 'short report with the figures', 'profiles.csv': 'porosity with height, radius and depth',
  'phases.csv': 'volume and share of each powder density phase',
  'pore_size_distribution.csv': 'pore thickness distribution', 'threshold_sensitivity.csv': 'porosity at shifted thresholds', 'log.txt': 'full analysis log',
  'job.json': 'scan path and settings used', 'network/channels.csv': 'one row per channel', 'network/nodes.csv': 'junctions, dead ends and pockets',
  'network/channels.vtk': 'centre lines with widths, for ParaView', 'network/channel_paths.npz': 'centre-line voxels (NumPy)', 'network/network_openpnm.npz': 'for OpenPNM',
  'network/ingress_uptake.csv': 'uptake curve of the capillary model', 'network/network_summary.json': 'network statistics', 'network/network_3d.html': 'stand-alone 3D view',
  'masks/envelope.tif': 'tablet mask (TIFF stack)', 'masks/pores.tif': 'pore mask (TIFF stack)', 'masks/open_pores.tif': 'open-pore mask (TIFF stack)'};

function files(list) {
  const groups = [
    ['Summary & reports', p => /^(summary\.json|report\.md|log\.txt|job\.json)$/.test(p)],
    ['Tables (CSV)', p => /\.csv$/.test(p) && !p.includes('/')],
    ['3D networks & VTK', p => p.startsWith('network/')],
    ['Figures & QC', p => p.startsWith('figures/')],
    ['Masks (TIFF)', p => p.startsWith('masks/')],
    ['Other', () => true],
  ];
  const used = new Set(), box = $('file-groups'), base = '/runs/' + encodeURIComponent(RID) + '/';
  box.replaceChildren();
  for (const [title, test] of groups) {
    const fs = list.filter(f => !used.has(f.path) && test(f.path));
    if (!fs.length) continue;
    fs.forEach(f => used.add(f.path));
    box.append(el('div', {class: 'fgrp'},
      el('h4', {text: title}),
      el('ul', {}, ...fs.map(f => el('li', {},
        el('div', {style: 'min-width:0'}, el('div', {class: 'fn', text: f.path.split('/').pop()}), FDESC[f.path] ? el('div', {class: 'fd', text: FDESC[f.path]}) : null),
        el('div', {class: 'fr'},
          el('span', {class: 'mono', style: 'font-size:11.5px;color:var(--mute)', text: fmtBytes(f.bytes)}),
          el('a', {class: 'btn sm', href: base + f.path.split('/').map(encodeURIComponent).join('/') + '?download', text: 'Save'})
        )
      )))
    ));
  }
  if (!list.length) box.append(el('p', {style: 'font-size:12.5px;color:var(--mute)', text: 'No output files found.'}));
}

function inertialTime() {
  const st = (M.net && M.net.stats) || {}, ing = st.ingress || {};
  if (ing.inertial_time_s_median_open_channel) return ing.inertial_time_s_median_open_channel;
  const r = (st.channel_radius_um_open_length_weighted || {}).median, mu = ((M.net && M.net.fluid) || {}).viscosity_pa_s;
  return r && mu ? 993.3 * (r * 1e-6) ** 2 / (8 * mu) : null;
}
function citeNodes(text, refs) {
  const out = [], re = /\{cite:([a-z0-9_,]+)\}/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    out.push(text.slice(last, m.index), '(');
    m[1].split(',').forEach((k, i) => { if (i) out.push('; '); const r = refs[k]; out.push(r ? el('a', {href: r.url, target: '_blank', rel: 'noopener', text: r.label}) : k); });
    out.push(')'); last = re.lastIndex;
  }
  out.push(text.slice(last));
  return out;
}
async function ingressNotes() {
  const box = $('ingress-notes');
  if (!(M.net && M.net.timed)) { box.hidden = true; return; }
  let N = null;
  try { const r = await fetch('/api/ingress-notes', {credentials: 'same-origin'}); if (r.ok) N = await r.json(); } catch {}
  box.hidden = false;
  const st = M.net.stats || {}, ing = st.ingress || {}, ti = inertialTime(), r = (st.channel_radius_um_open_length_weighted || {}).median, up = M.uptake;
  if (ing.t50_s) {
    let fr = null;
    if (ti && up && up.time_s && up.time_s.length) { let k = 0; while (k < up.time_s.length - 1 && up.time_s[k + 1] <= ti) k++; fr = ti < up.time_s[0] ? 0 : up.fraction[k]; }
    $('in-run').textContent = `This scan: 50% resolved open pore volume reached at ${fmtT(ing.t50_s)}` +
      (ti && r ? ` · median channel radius ${rnd(r)} µm · inertial regime ≈ ${fmtT(ti)}` + (fr != null ? ` (${Math.round(100 * fr)}% already reached)` : '') : '');
    $('in-run').hidden = false;
  }
  if (!N) {
    $('in-summary').textContent = 'It illustrates how water would travel through resolved rigid pores only. Real tablets also wick through sub-resolution pores and swell, dissolve, gel, or crack.';
    $('in-toggle').hidden = true;
    return;
  }
  const refs = Object.fromEntries(N.references.map(x => [x.key, x]));
  $('in-title').textContent = N.title;
  $('in-summary').replaceChildren(...citeNodes(N.summary, refs));
  $('in-not').textContent = 'Not modelled: ' + N.not_modelled.join(' · ') + '.';
  $('in-assume').replaceChildren(...N.assumptions.map(a => el('li', {}, ...citeNodes(a, refs))));
  $('in-sections').replaceChildren(...N.sections.flatMap(sec => [el('h4', {text: sec.title}), ...sec.blocks.map(b => b.p ? el('p', {style: 'margin:0 0 10px;line-height:1.5'}, ...citeNodes(b.p, refs)) :
    el('ul', {}, ...b.ul.map(item => { const k = item.indexOf('. '); return el('li', {}, el('strong', {text: item.slice(0, k + 1)}), ' ', ...citeNodes(item.slice(k + 2), refs)); })))]));
  $('in-refs').replaceChildren(...N.references.map(x => el('li', {}, x.text + ' ', el('a', {href: x.url, target: '_blank', rel: 'noopener', text: 'doi:' + x.doi}))));
}

function methods() {
  const s = M.summary, inp = s.input || {}, cfg = s.config || {}, P = s.porosity, tb = s.tablet || {}, net = M.net, th = s.threshold || {}, mem = s.memory || {};
  const shp = inp.source_shape ? inp.source_shape.slice().reverse().join(' × ') : '';
  const rows = [
    ['Source volume', (inp.source || '') + (shp ? ` · ${shp} vox (${inp.dtype || ''})` : '')],
    ['Voxel size', `${rnd(M.voxel_size_um)} µm (${!inp.voxel_size_source || inp.voxel_size_source === 'user' ? 'as given' : inp.voxel_size_source})` + (inp.bin_factor > 1 ? ` · ${inp.bin_factor}× binned` : '')],
    ['Analysed Z-range', inp.crop ? `Slices ${inp.crop[0]}–${inp.crop[1] - 1}` : 'Full volume'],
    ['Noise filter', filterTxt(s.preprocessing)],
    ['Thresholding', `${String(th.method || '').toUpperCase()} · cut = ${nf(th.value, 1)}` + (cfg.pores_are_bright ? ' (pores bright)' : '')],
    ...(M.solid_phases && M.solid_phases.phases && M.solid_phases.phases.length >= 2
      ? [['Powder phases', M.solid_phases.phases.map(p => `${p.label} (${pct(p.tablet_percent, 1)})`).join(' · ') + (M.solid_phases.cuts && M.solid_phases.cuts.length ? ` · cuts ${M.solid_phases.cuts.map(c => nf(c, 0)).join(' / ')}` : '')]]
      : []),
    ['Tablet envelope', cfg.envelope_mode === 'full' ? 'Full volume ROI' : `${rnd(tb.envelope_closing_radius_um ?? cfg.closing_radius_um)} µm spherical closing · ${P.connectivity}-connectivity`],
    ['Min pore size', `${cfg.min_pore_voxels} voxels · core excludes outer ${rnd(P.shell_excluded_um)} µm`],
  ];
  if (net && net.timed && net.fluid) {
    const fl = net.fluid;
    rows.push(['Capillary fluid', `γ = ${rnd(1000 * fl.surface_tension_n_m, 1)} mN/m · μ = ${rnd(1000 * fl.viscosity_pa_s, 3)} mPa·s · θ = ${rnd(fl.contact_angle_deg, 1)}°`]);
  }
  rows.push(['Execution', `${fmtDur(s.runtime_s)} · ${mem.mode || ''}` + (mem.peak_gb != null ? ` · peak ${nf(mem.peak_gb, 1)} GB` : '')]);
  $('methods').replaceChildren(...rows.map(([k, v]) => el('div', {class: 'meth-row'}, el('dt', {text: k}), el('dd', {text: v}))));
}

const PRO = {
  axial: ['Axial porosity profile', n => `${n} slabs along the tablet axis`, 'height (mm)', 'Height'],
  radial: ['Radial porosity profile', n => `${n} concentric rings from axis outwards`, 'radius (mm)', 'Radius'],
  depth: ['Depth below outer surface', n => `${n} layers by distance to tablet surface`, 'depth (mm)', 'Depth'],
};
const svgEl = attrs => { const e = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };

function charts() {
  const pr = M.profiles || {}, keys = ['axial', 'radial', 'depth'].filter(k => pr[k] && pr[k].pos_um.length), box = $('profiles');
  const allVals = keys.flatMap(k => pr[k].porosity_pct.filter(v => v != null && isFinite(v)));
  const ymax = allVals.length ? Math.max(10, Math.ceil((Math.max(...allVals) + 2) / 5) * 5) : 10;
  box.replaceChildren();
  for (const k of keys) {
    const [title, sub, xl, lbl] = PRO[k];
    const xs = pr[k].pos_um.map(v => v / 1000), ys = pr[k].porosity_pct;
    const svg = svgEl({role: 'img', 'aria-label': title});
    const foot = el('div', {class: 'chart-foot'});
    const card = el('div', {class: 'card chart-card'},
      el('div', {}, el('h3', {class: 'card-title', text: title}), el('p', {class: 'card-sub', style: 'margin-bottom:8px', text: sub(xs.length)}), svg),
      foot
    );
    box.append(card);
    makeLineChart(svg, foot, `<span style="font-family:var(--font-sans)">Hover curve for exact slab values</span><span>0–${Math.max(...xs).toFixed(2)} mm</span>`,
      xs, ys, {x0: 0, x1: Math.max(...xs) * 1.02, y0: 0, y1: ymax, xl, yu: '%', foot: i => `<span>${lbl} ${xs[i].toFixed(2)} mm</span><strong style="color:var(--ink-strong)">Porosity ${pct(ys[i], 1)}</strong>`});
  }

  const psd = M.summary.pore_size_local_thickness;
  if (M.psd && M.psd.diameter_um.length) {
    hbars('c-psd', M.psd.diameter_um.map((d, i) => [Math.round(d) + ' µm', M.psd.volume_fraction[i]]).filter(r => r[1] > 0.0005), v => (100 * v).toFixed(1) + '%', false);
    $('foot-psd').innerHTML = psd && psd.d50_um != null ? `<span>Median width <strong style="color:var(--ink-strong)">${nf(psd.d50_um, 0)} µm</strong></span><span>d90 ${nf(psd.d90_um, 0)} µm</span>` : '';
  } else $('f-psd').hidden = true;

  if (M.net && M.net.open_length_by_radius_um) {
    const wl = M.net.open_length_by_radius_um, wsum = wl.length_um.reduce((a, b) => a + b, 0), we = wl.edges_um.map(r => 2 * r);
    if (wsum > 0) {
      // Consistent µm units across every bin
      const rows = wl.length_um.map((L, i) => [
        i === 0 ? `< ${rnd(we[1])} µm` : i === we.length - 1 ? `≥ ${rnd(we[i])} µm` : `${rnd(we[i])}–${rnd(we[i + 1])} µm`,
        L / wsum,
      ]);
      hbars('c-width', rows, v => (100 * v).toFixed(1) + '%', true);
      const ns = M.net.stats || {};
      $('foot-width').innerHTML = ns.total_length_mm != null ? `<span>Open share <strong style="color:var(--ink-strong)">${Math.round(ns.open_length_percent || 0)}%</strong></span><span>${lenTxt(ns.total_length_mm)} total</span>` : '';
    } else $('f-width').hidden = true;
  } else $('f-width').hidden = true;

  if (M.uptake && M.uptake.time_s && M.uptake.time_s.length > 1) {
    const up = M.uptake, ux = up.time_s.map(t => Math.log10(Math.max(t, 1e-12))), uy = up.fraction.map(f => 100 * f);
    const x0 = Math.floor(ux[0]), x1 = Math.ceil(ux[ux.length - 1]), ti = inertialTime();
    const band = ti && Math.log10(ti) > x0 ? Math.min(Math.log10(ti), x1) : null;
    const ing = (M.net && M.net.stats && M.net.stats.ingress) || {};
    const defFoot = ing.t50_s ? `<span>t₅₀ = <strong style="color:var(--ink-strong)">${fmtT(ing.t50_s)}</strong></span>` + (ing.t90_s ? `<span>t₉₀ = ${fmtT(ing.t90_s)}</span>` : '') : '<span>Hover curve for model time</span>';
    makeLineChart($('c-uptake'), $('foot-uptake'), defFoot, ux, uy, {
      x0, x1, y0: 0, y1: 100, yn: 4, yu: '%', r: 22, xl: 'model time (log scale)', xt: t => fmtT(10 ** t),
      under: band == null ? null : fr => `<rect x="${fr.X(x0)}" y="${fr.m.t}" width="${Math.max(0, fr.X(band) - fr.X(x0))}" height="${fr.H - fr.m.t - fr.m.b}" fill="var(--mute)" fill-opacity=".14"/><text x="${fr.X(x0) + 5}" y="${fr.m.t + 13}" font-size="9.5">inertia left out</text>`,
      foot: i => `<span>t = ${fmtT(up.time_s[i])}</span><strong style="color:var(--ink-strong)">Reached ${uy[i].toFixed(1)}%</strong>`,
    });
  } else $('f-uptake').hidden = true;
}

function noViewer(info) {
  $('h1').textContent = info.sample;
  $('meta-strip').textContent = info.state === 'done'
    ? 'This analysis has no viewer data (run without --viewer-data). Its output files are available below.'
    : 'This analysis has not finished yet.';
  $('figs').hidden = true;
  $('tab-row').hidden = true;
  $('qc-top').hidden = true;
  $('data-card').hidden = true;
  setTab('qc', false);
}

async function populateSwitcher() {
  try {
    const r = await fetch('/api/runs', {credentials: 'same-origin'});
    if (!r.ok) return;
    const d = await r.json();
    const done = (d.runs || []).filter(x => x.state === 'done');
    if (done.length < 2) return;
    const sel = $('run-switch');
    sel.replaceChildren(...done.map(x => el('option', {value: x.id, text: x.sample})));
    sel.value = RID;
    sel.hidden = false;
    sel.onchange = () => { if (sel.value && sel.value !== RID) location.href = '/view?run=' + encodeURIComponent(sel.value) + '#' + ACTIVE_TAB; };
  } catch {}
}

// ---------------------------------------------------------------- boot
async function boot() {
  if (!RID) throw new Error('No analysis was selected. Return to the Queue to pick a run.');
  const ri = await fetch('/api/runs/' + encodeURIComponent(RID), {credentials: 'same-origin'});
  const info = await ri.json();
  if (!ri.ok) throw new Error(info.error || 'HTTP ' + ri.status);
  RUN = info;
  document.title = info.sample + ' · tabpore';
  $('tb-zip').href = $('zip2').href = '/api/runs/' + encodeURIComponent(RID) + '/zip';
  if (info.external) $('tb-again').hidden = true; else $('tb-again').href = '/#new?from=' + encodeURIComponent(RID);
  files(info.files || []);
  populateSwitcher();

  const r = await fetch(D + 'meta.json', {credentials: 'same-origin'});
  if (!r.ok) { noViewer(info); return; }
  M = await r.json();
  VOX = M.display_voxel_um;
  [nz, ny, nx] = M.labels_atlas.shape_zyx;
  const G = M.grey_atlas;
  [NZ, NY, NX] = G ? G.shape_zyx : [Math.max(1, nz >> 1), Math.max(1, ny >> 1), Math.max(1, nx >> 1)];
  EXT = Math.max(nx, ny, nz) * VOX / 1000;
  header(); check(); methods(); ingressNotes();

  ctr = [(nx * VOX / 2 - VOX / 2) / 1000, (ny * VOX / 2 - VOX / 2) / 1000, (nz * VOX / 2 - VOX / 2) / 1000];
  S.z = nz >> 1; S.y = ny >> 1; S.x = nx >> 1;
  $('r-z').max = nz - 1; $('r-y').max = ny - 1; $('r-x').max = nx - 1;
  VIEWS.xy = makeView('xy', nx, ny); VIEWS.xz = makeView('xz', nx, nz); VIEWS.yz = makeView('yz', ny, nz);
  const roz = new ResizeObserver(drawZprof); roz.observe($('zprof')); OBS.push(roz);
  charts();

  // Respect initial hash tab (#slices, #3d, #charts, #qc)
  const initTab = (location.hash || '').replace(/^#/, '');
  setTab(TAB_HINTS[initTab] ? initTab : 'slices', false);

  // 2D atlases
  const files2d = [...M.labels_atlas.files, ...(G ? G.files : [])], tot2d = files2d.reduce((a, f) => a + (M.file_bytes[f] || 0), 0);
  let got2d = 0;
  const tick2d = n => { got2d += n; $('st-2d').textContent = `Loading slices: ${(got2d / 1e6).toFixed(1)} of ${(tot2d / 1e6).toFixed(1)} MB`; };
  const labelScale = M.label_scale || 85;
  const maxLabel = labelScale < 85 ? 7 : 3;
  const lut = new Uint8Array(256).map((_, v) => Math.min(maxLabel, Math.round(v / labelScale)));
  const L = new Uint8Array(nz * ny * nx), Gv = new Uint8Array(NZ * NY * NX);
  const twoD = (async () => {
    await Promise.all([
      ...M.labels_atlas.files.map(async (f, a) => placeAtlas(await decodePNG(await getBytes(D + f, tick2d)), L, a, M.labels_atlas, lut)),
      ...(G ? G.files.map(async (f, a) => placeAtlas(await decodeViaCanvas(await getBytes(D + f, tick2d), 'image/jpeg'), Gv, a, G, null)) : []),
    ]);
    lab = L; g40 = Gv; LAB_OK();
    rebuild(['xy', 'xz', 'yz']);
    $('st-2d').hidden = true;
  })().catch(err => { $('st-2d').textContent = 'Slices could not be loaded: ' + err.message; });

  // 3D
  if (!self.THREE || !THREE.OrbitControls) { $('st-3d').textContent = 'The 3D library could not be loaded.'; }
  else {
    try { init3d(); } catch (err) { $('st-3d').textContent = 'WebGL unavailable: ' + err.message; await twoD; return; }
    if (M.net && M.net.nv > 0) {
      if (M.net.nc + M.net.npk <= 4000) { T.detail = 1; $('t-min').value = 100; }
      if (!M.net.timed) for (const v of ['time', 'supply']) { const o = $('t-color').querySelector('option[value=' + v + ']'); if (o) o.remove(); }
      const files3d = ['channels.b64.txt', 'envelope_mesh.json'], tot3d = files3d.reduce((a, f) => a + (M.file_bytes[f] || 0), 0);
      let got3d = 0;
      const tick3d = n => { got3d += n; $('st-3d').textContent = `Loading water channels: ${(got3d / 1e6).toFixed(1)} of ${(tot3d / 1e6).toFixed(1)} MB`; };
      try { buildNetwork(await loadNetwork(tick3d)); $('st-3d').hidden = true; setMode(T.mode); }
      catch (err) { $('st-3d').textContent = 'Water channels could not be loaded: ' + err.message; }
    } else {
      $('m-net').hidden = true;
      $('tab-btn-3d').textContent = '3D pore space';
      $('d3-note').textContent = M.net ? 'No channels were found in the pores.' : 'Channel network was not traced for this analysis.';
      T.mode = 'vol'; setMode('vol');
    }
  }
  await twoD;
}
boot().catch(err => { $('h1').textContent = 'Results could not be loaded'; $('meta-strip').textContent = err.message; $('st-2d').textContent = ''; });

// ---------------------------------------------------------------- controls
const on = (id, ev, f) => $(id).addEventListener(ev, f);
on('r-z', 'input', e => { S.z = +e.target.value; if (lab) rebuild(['xy']); });
on('r-y', 'input', e => { S.y = +e.target.value; if (lab) rebuild(['xz']); });
on('r-x', 'input', e => { S.x = +e.target.value; if (lab) rebuild(['yz']); });
const ovl = () => {
  S.open = $('s-open').checked; S.closed = $('s-closed').checked; S.env = $('s-env').checked;
  S.cross = $('s-cross').checked; S.alpha = $('s-alpha').value / 100;
  $('s-alpha-lbl').textContent = $('s-alpha').value + '%';
  if (lab) { for (const V of Object.values(VIEWS)) { fillOverlay(V); draw(V); } }
};
for (const id of ['s-open', 's-closed', 's-env', 's-cross']) on(id, 'change', ovl);
on('s-alpha', 'input', ovl);
on('s-center', 'click', () => {
  if (!lab) return;
  S.z = nz >> 1; S.y = ny >> 1; S.x = nx >> 1;
  for (const V of Object.values(VIEWS)) { V.k = 1; clampView(V); }
  rebuild(['xy', 'xz', 'yz']);
});

on('m-net', 'click', () => setMode('net'));
on('m-vol', 'click', () => setMode('vol'));
on('m-mat', 'click', () => setMode('mat'));
on('t-color', 'change', e => { T.color = e.target.value; recolor(); });
on('t-min', 'input', e => { T.detail = e.target.value / 100; refilter(); });
on('t-time', 'input', e => { stopPlay(); setTime(e.target.value / 1000); });
on('t-play', 'click', () => {
  if (T.play) { stopPlay(); return; }
  if (T.time >= 0.999) T.time = 0;
  T.play = true; lastT = 0;
  $('t-play').textContent = '❚❚ Pause'; $('t-play').setAttribute('aria-pressed', 'true'); needs = true;
});
on('t-axis', 'change', e => { T.axis = +e.target.value; refilter(); });
on('t-cut', 'input', e => { T.cut = e.target.value / 100; $('o-cut').textContent = e.target.value + '%'; refilter(); });
on('t-closed', 'change', e => { T.closed = e.target.checked; refilter(); });
on('t-shell', 'change', e => { T.shell = e.target.checked; if (shell) shell.visible = T.mode === 'net' && T.shell; needs = true; });
on('t-reset', 'click', () => { if (cam) resetView(); });
on('dock-toggle', 'click', () => {
  const collapsed = $('dock-wrap').classList.toggle('collapsed');
  $('dock-toggle').textContent = collapsed ? '▴ Show 3D controls' : '▾ Hide controls';
  $('dock-toggle').setAttribute('aria-expanded', String(!collapsed));
});
on('in-toggle', 'click', () => {
  const det = $('in-details'), open = det.hidden;
  det.hidden = !open;
  $('in-toggle').textContent = open ? 'Hide assumptions ▴' : 'Assumptions & references ▾';
  $('in-toggle').setAttribute('aria-expanded', String(open));
});
}
