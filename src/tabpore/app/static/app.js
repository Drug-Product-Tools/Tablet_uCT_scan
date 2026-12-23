'use strict';
// tabpore app: Home, 5-step Setup Wizard + Interactive Slice Calibrator, Compare & Queue.
const $ = id => document.getElementById(id);

let INFO = null;         // /api/info
let RUNS = [];           // latest /api/runs list
let SCAN = null;         // /api/inspect response
let INPUT = null;        // {upload: id} or {path: '...'}
let LOAD = {};           // raw volume parameters
let PREFILL = null;      // settings of an earlier analysis, for "Run again"
let GUIDED_LABEL = null; // label-guided note for Step 5 review
let SOLID_PHASES = null; // multi-density powder cuts from calibrator (optional)
let WIZ_STEP = 1;
let PORE_MODE = null;    // '2d' | '2d3d' | null
let WATER_MODEL = null;  // true | false | null
const CROP = {z0: 0, z1: 0, Z: 1};
let uploadAbort = null;
let calibrator = null;
let section = 'home';

// ---------------------------------------------------------------- theme & toast
const MOON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
const SUN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
const store = {
  get(k) { try { return localStorage.getItem('tabpore.' + k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('tabpore.' + k, v); } catch { /* private mode */ } },
};
function syncThemeButtons() {
  const dark = document.documentElement.classList.contains('dark');
  for (const b of document.querySelectorAll('[data-theme-toggle]')) {
    b.innerHTML = (dark ? SUN_SVG : MOON_SVG) + '<span>' + (dark ? 'Light' : 'Dark') + '</span>';
    b.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  }
}
function toggleTheme() {
  const dark = document.documentElement.classList.toggle('dark');
  store.set('theme', dark ? 'dark' : 'light');
  syncThemeButtons();
}
syncThemeButtons();
for (const b of document.querySelectorAll('[data-theme-toggle]')) b.onclick = toggleTheme;

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

// ---------------------------------------------------------------- helpers
async function api(path, opts = {}) {
  const headers = {...(opts.headers || {})};
  if (typeof opts.body === 'string') headers['Content-Type'] = 'application/json';
  const r = await fetch(path, {credentials: 'same-origin', ...opts, headers});
  const ct = r.headers.get('Content-Type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new Error((data && data.error) || (typeof data === 'string' && data.length < 300 && data) || 'HTTP ' + r.status);
  return data;
}
const post = (path, body) => api(path, {method: 'POST', body: JSON.stringify(body || {})});
const nf = (v, d = 0) => v == null || !isFinite(v) ? '–' : (+v).toLocaleString('en-US', {minimumFractionDigits: d, maximumFractionDigits: d});
const pct = (v, d = 2) => v == null || !isFinite(v) ? '–' : (+v).toFixed(d) + '%';
const niceVs = v => v == null || !isFinite(v) ? '' : +(+v).toPrecision(6);
function fmtBytes(b) { if (b == null) return '–'; const u = ['B', 'kB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; } return (i ? b.toFixed(b < 10 ? 1 : 0) : b) + ' ' + u[i]; }
function fmtDur(s) { if (s == null || !isFinite(s)) return ''; s = Math.max(0, Math.round(s)); if (s < 60) return s + 's'; const m = Math.floor(s / 60); if (m < 60) return m + 'm ' + (s % 60) + 's'; return Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; }
function fmtWhen(iso) { if (!iso) return ''; const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'}); }
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v != null) e.setAttribute(k, v);
  }
  for (const c of kids) if (c != null) e.append(c);
  return e;
}
function confirmBox(title, text, yes) {
  return new Promise(ok => {
    const d = $('confirm');
    $('cf-h').textContent = title; $('cf-text').textContent = text; $('cf-yes').textContent = yes;
    const done = v => { d.close(); $('cf-yes').onclick = $('cf-no').onclick = null; ok(v); };
    $('cf-yes').onclick = () => done(true); $('cf-no').onclick = () => done(false);
    d.oncancel = () => done(false);
    d.showModal();
  });
}

// ---------------------------------------------------------------- navigation & sections
const SEC_META = {
  setup: ['Configure micro-CT scan analysis', 'Crop sample holder slices, calibrate segmentation live, and run locally on this machine.'],
  compare: ['Validation & sensitivity comparison', 'Compare your workspace runs side by side and inspect published Dragonfly benchmarks & filter sensitivity.'],
  queue: ['Analysis queue & run history', 'Monitor running jobs, inspect step logs, and manage local workspace runs.'],
};

function setSection(sec) {
  section = sec;
  $('v-home').hidden = sec !== 'home';
  $('v-setup').hidden = sec !== 'setup';
  $('v-compare').hidden = sec !== 'compare';
  $('v-queue').hidden = sec !== 'queue';
  $('home-util').hidden = sec !== 'home';
  $('ws-util').hidden = sec === 'home';
  if (sec !== 'home') {
    const [t, s] = SEC_META[sec];
    $('u-title').textContent = t;
    $('u-sub').textContent = s;
  }
  $('nav-compare').classList.toggle('active', sec === 'compare');
  $('nav-queue').classList.toggle('active', sec === 'queue');
  $('nav-results').classList.remove('active');
  if (sec !== 'queue') stopRunPoll();
  if (sec === 'compare') renderCompareUser();
}

// ---------------------------------------------------------------- setup wizard state
function setPickStage(s) {
  for (const id of ['pick', 'upl', 'insp', 'rawq']) $(id).hidden = id !== s;
  if (s !== 'pick') $('pick-err').hidden = true;
}
function pickError(msg) {
  setWizStep(1);
  setPickStage('pick');
  const e = $('pick-err'); e.textContent = msg; e.hidden = false;
}
function resetSetup() {
  SCAN = INPUT = null; LOAD = {}; PREFILL = null; GUIDED_LABEL = null; SOLID_PHASES = null;
  PORE_MODE = null; WATER_MODEL = null;
  setPickStage('pick'); $('pick-err').hidden = true;
  setWizStep(1);
}

function goalsComplete() { return PORE_MODE !== null && WATER_MODEL !== null; }

function updateWizNav() {
  for (const b of $('wiz-steps').querySelectorAll('button')) {
    const n = +b.dataset.step;
    const isComplete = WIZ_STEP > n;
    const isCurrent = WIZ_STEP === n;
    const canClick = isComplete || (n > 1 && SCAN && n <= WIZ_STEP && (n < 4 || goalsComplete()));
    b.className = isCurrent ? 'now' : isComplete ? 'done' : '';
    b.disabled = !canClick && !isCurrent;
    b.querySelector('.num').textContent = isComplete ? '✓' : '0' + n;
  }
}

function setWizStep(n) {
  WIZ_STEP = n;
  for (let i = 1; i <= 5; i++) $('step-' + i).hidden = i !== n;
  updateWizNav();
  if (n === 3) syncGoalsUI();
  if (n === 4) enterStep4();
  if (n === 5) renderReview();
  window.scrollTo({top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
}

for (const b of $('wiz-steps').querySelectorAll('button')) {
  b.onclick = () => { const n = +b.dataset.step; if (!b.disabled && n !== WIZ_STEP) setWizStep(n); };
}

// ---------------------------------------------------------------- file drop & upload
const SKIP = n => n.startsWith('.') || n === 'Thumbs.db' || n === 'desktop.ini';
async function filesFromDrop(dt) {
  const items = [...(dt.items || [])].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!items.length) return [...dt.files].map(f => ({file: f, path: f.name}));
  const out = [];
  const walk = async (entry, prefix) => {
    if (entry.isFile) { const f = await new Promise((ok, no) => entry.file(ok, no)); out.push({file: f, path: prefix + f.name}); return; }
    if (!entry.isDirectory) return;
    const rd = entry.createReader();
    for (;;) {
      const batch = await new Promise((ok, no) => rd.readEntries(ok, no));
      if (!batch.length) break;
      for (const e of batch) await walk(e, prefix + entry.name + '/');
    }
  };
  for (const e of items) await walk(e, '');
  return out;
}

async function uploadFiles(list) {
  list = list.filter(x => !SKIP(x.file.name));
  if (!list.length) { location.hash = '#setup'; pickError('No files found there.'); return; }
  if (section !== 'setup') { history.replaceState(null, '', '#setup'); setSection('setup'); }
  setWizStep(1);
  PREFILL = null; LOAD = {}; GUIDED_LABEL = null; SOLID_PHASES = null;
  setPickStage('upl');
  const total = list.reduce((a, x) => a + x.file.size, 0), top = list[0].path.split('/')[0];
  $('upl-name').textContent = list.length === 1 ? list[0].file.name : (list[0].path.includes('/') ? top : list.length + ' files') + ' · ' + nf(list.length) + ' files';
  let id;
  try { ({id} = await post('/api/uploads')); } catch (e) { pickError(e.message); return; }
  let done = 0, aborted = false, next = 0;
  const live = new Map(), t0 = performance.now(), bar = $('upl-bar').firstElementChild;
  const update = () => {
    let got = done; for (const v of live.values()) got += v.loaded;
    bar.style.width = (100 * got / Math.max(total, 1)).toFixed(1) + '%';
    const s = (performance.now() - t0) / 1000, rate = got / Math.max(s, 0.001);
    $('upl-text').textContent = 'Copying into local workspace: ' + fmtBytes(got) + ' of ' + fmtBytes(total) + (s > 1 ? ' · ' + fmtBytes(rate) + '/s' : '');
  };
  uploadAbort = () => { aborted = true; for (const v of live.values()) v.xhr.abort(); };
  const put = (x, i) => new Promise((ok, no) => {
    const xhr = new XMLHttpRequest(), rec = {xhr, loaded: 0};
    live.set(i, rec);
    xhr.open('PUT', '/api/uploads/' + encodeURIComponent(id) + '?path=' + encodeURIComponent(x.path));
    xhr.upload.onprogress = e => { rec.loaded = e.loaded; update(); };
    xhr.onload = () => { live.delete(i); if (xhr.status < 300) { done += x.file.size; update(); ok(); } else { let m = 'The copy failed (' + xhr.status + ')'; try { m = JSON.parse(xhr.responseText).error || m; } catch {} no(new Error(m)); } };
    xhr.onerror = () => { live.delete(i); no(new Error('The copy failed.')); };
    xhr.onabort = () => { live.delete(i); no(new Error('stopped')); };
    xhr.send(x.file);
  });
  update();
  try {
    await Promise.all(Array.from({length: Math.min(4, list.length)}, async () => {
      while (next < list.length && !aborted) { const i = next++; await put(list[i], i); }
    }));
  } catch (e) { uploadAbort = null; if (aborted) resetSetup(); else pickError(e.message); return; }
  uploadAbort = null;
  if (aborted) { resetSetup(); return; }
  INPUT = {upload: id};
  await inspect();
}

async function inspect() {
  if (section !== 'setup') setSection('setup');
  setWizStep(1);
  setPickStage('insp');
  $('insp-text').textContent = 'Reading the scan and making previews…';
  try { SCAN = await post('/api/inspect', {...INPUT, load: LOAD}); }
  catch (e) {
    if (/raw volume needs/i.test(e.message)) { setPickStage('rawq'); return; }
    pickError(e.message); return;
  }
  initStep2();
}

function rawGo() {
  const z = +$('r-z').value, y = +$('r-y').value, x = +$('r-x').value;
  if (!(z > 0 && y > 0 && x > 0)) { $('r-x').focus(); toast('Enter positive X, Y, and Z dimensions'); return; }
  LOAD = {raw_shape: [z, y, x], raw_dtype: $('r-dt').value, raw_big_endian: $('r-be').checked, raw_header_bytes: +$('r-h').value || 0};
  inspect();
}

// ---------------------------------------------------------------- Step 2: Crop & Calibrate
function initStep2() {
  const S = SCAN, [Z, Y, X] = S.shape_zyx;
  $('s-facts').replaceChildren(
    'Input: ', el('strong', {text: S.name}),
    ` · ${nf(X)} × ${nf(Y)} × ${nf(Z)} vox · ${S.kind}, ${S.dtype}, ${fmtBytes(S.size_bytes)}`
    + (S.n_files > 2 ? ` (${nf(S.n_files)} files)` : '')
  );
  $('img-xz').src = S.previews.xz;
  const P = PREFILL || {};
  const stem = S.name.replace(/\.(tiff?|mhd|mha|raw|vol|bin|npy)$/i, '');
  $('i-sample').value = (PREFILL && PREFILL.__sample) ? PREFILL.__sample + ' (Re-run)' : stem;
  $('i-vs').value = P.voxel_size_um != null ? niceVs(P.voxel_size_um) : niceVs(S.voxel_size_um);
  CROP.Z = Z;
  const cr = P.crop;
  CROP.z0 = cr && cr[0] != null ? Math.max(0, Math.min(Z - 1, cr[0])) : 0;
  CROP.z1 = cr && cr[1] != null ? Math.max(CROP.z0, Math.min(Z - 1, cr[1] - 1)) : Z - 1;
  $('i-z0').max = $('i-z1').max = Z - 1;
  fillSettings(INFO.defaults, P);
  if (PREFILL) {
    PORE_MODE = (P.psd === false && P.network === false) ? '2d' : '2d3d';
    WATER_MODEL = P.ingress !== false;
  } else {
    PORE_MODE = null;
    WATER_MODEL = null;
  }
  GUIDED_LABEL = null;
  SOLID_PHASES = (PREFILL && Array.isArray(P.solid_phases) && P.solid_phases.length >= 2) ? P.solid_phases : null;
  $('s2-err').hidden = true;
  syncCrop();
  setWizStep(2);
}

function updateVoxelHint() {
  const S = SCAN; if (!S) return;
  const vs = parseFloat($('i-vs').value);
  const kept = Math.max(1, CROP.z1 - CROP.z0 + 1);
  const hTxt = isFinite(vs) && vs > 0 ? ' · Physical height ' + ((kept * vs) / 1000).toFixed(2) + ' mm' : '';
  $('vs-src').textContent = (S.voxel_size_um ? 'Detected from ' + S.voxel_size_source : 'Required: edge length of one voxel in µm') + hTxt;
}

function syncCrop() {
  const {Z, z0, z1} = CROP;
  const topPct = Math.max(0, Math.min(100, ((Z - 1 - z1) / Z) * 100));
  const botPct = Math.max(0, Math.min(100, (z0 / Z) * 100));
  $('sh-top').style.height = topPct + '%';
  $('sh-bot').style.height = botPct + '%';
  $('sh-mid').style.top = topPct + '%';
  $('sh-mid').style.bottom = botPct + '%';
  // Clamp handles safely so pills never clip off top/bottom edges
  $('hl-top').style.top = `clamp(16px, ${topPct.toFixed(2)}%, calc(100% - 42px))`;
  $('hl-bot').style.bottom = `clamp(16px, ${botPct.toFixed(2)}%, calc(100% - 42px))`;
  $('lbl-top').textContent = `↕ Top · z=${z1}`;
  $('lbl-bot').textContent = `↕ Bottom · z=${z0}`;
  $('hl-top').setAttribute('aria-valuemin', z0);
  $('hl-top').setAttribute('aria-valuemax', Z - 1);
  $('hl-top').setAttribute('aria-valuenow', z1);
  $('hl-top').setAttribute('aria-valuetext', 'slice ' + z1);
  $('hl-bot').setAttribute('aria-valuemin', 0);
  $('hl-bot').setAttribute('aria-valuemax', z1);
  $('hl-bot').setAttribute('aria-valuenow', z0);
  $('hl-bot').setAttribute('aria-valuetext', 'slice ' + z0);
  $('i-z0').value = z0;
  $('i-z1').value = z1;
  $('s-kept').textContent = `Selected ${nf(z1 - z0 + 1)} of ${nf(Z)} slices`;
  updateVoxelHint();
}

function setCrop(which, z) {
  if (!isFinite(z)) return;
  const {Z} = CROP;
  z = Math.round(z);
  if (which === 'top') CROP.z1 = Math.max(CROP.z0, Math.min(Z - 1, z));
  else CROP.z0 = Math.min(CROP.z1, Math.max(0, z));
  syncCrop();
}

function dragHandle(h, which) {
  const box = $('pv-xz');
  const at = e => {
    const r = box.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    setCrop(which, which === 'top' ? CROP.Z - 1 - f * CROP.Z : CROP.Z - f * CROP.Z);
  };
  h.addEventListener('pointerdown', e => { h.classList.add('drag'); h.setPointerCapture(e.pointerId); at(e); e.preventDefault(); });
  h.addEventListener('pointermove', e => { if (h.hasPointerCapture(e.pointerId)) at(e); });
  const end = () => h.classList.remove('drag');
  h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
  h.addEventListener('keydown', e => {
    const st = e.shiftKey ? 10 : 1, cur = which === 'top' ? CROP.z1 : CROP.z0;
    if (e.key === 'ArrowUp') { setCrop(which, cur + st); e.preventDefault(); }
    else if (e.key === 'ArrowDown') { setCrop(which, cur - st); e.preventDefault(); }
    else if (e.key === 'Home') { setCrop(which, which === 'top' ? CROP.z0 : 0); e.preventDefault(); }
    else if (e.key === 'End') { setCrop(which, which === 'top' ? CROP.Z - 1 : CROP.z1); e.preventDefault(); }
  });
}

// ---------------------------------------------------------------- Step 3: Goals
function syncGoalsUI() {
  for (const b of document.querySelectorAll('[data-pore-mode]')) {
    const sel = PORE_MODE === b.dataset.poreMode;
    b.setAttribute('aria-checked', String(sel));
    b.querySelector('.goal-radio').textContent = sel ? '✓' : '';
  }
  for (const b of document.querySelectorAll('[data-water-mode]')) {
    const sel = WATER_MODEL === (b.dataset.waterMode === 'yes');
    b.setAttribute('aria-checked', String(sel));
    b.querySelector('.goal-radio').textContent = sel ? '✓' : '';
  }
  $('g-pore-state').textContent = PORE_MODE === null ? 'Required' : PORE_MODE === '2d' ? 'Selected: 2D only' : 'Selected: 2D and 3D';
  $('g-water-state').textContent = WATER_MODEL === null ? 'Required' : WATER_MODEL ? 'Selected: Yes' : 'Selected: No';
  $('g-water-note').hidden = !(PORE_MODE === '2d' && WATER_MODEL === true);
  const ok = goalsComplete();
  $('s3-next').disabled = !ok;
  $('s3-hint').hidden = ok;
  updateWizNav();
}

function applyGoalSettings() {
  if (PORE_MODE === null || WATER_MODEL === null) return;
  $('i-psd').checked = PORE_MODE === '2d3d';
  $('i-net').checked = PORE_MODE === '2d3d' || WATER_MODEL === true;
  $('i-ing').checked = WATER_MODEL === true;
  const h = document.querySelector('[data-k=html]');
  if (h && !h.disabled) h.checked = PORE_MODE === '2d3d' || WATER_MODEL === true;
  syncDependentFields();
}

// ---------------------------------------------------------------- Step 4: Parameters + Calibrator
function fillSettings(def, given) {
  for (const e of document.querySelectorAll('#setup [data-k]')) {
    const k = e.dataset.k, v = k in given ? given[k] : def[k];
    if (e.type === 'checkbox') e.checked = e.dataset.on ? v === e.dataset.on : !!v;
    else if (e.type === 'number') { const sc = +(e.dataset.scale || 1); e.value = v == null ? '' : +(v * sc).toPrecision(6); }
    else e.value = k === 'low_memory' ? String(v === 'auto' || v == null ? 'auto' : !!v) : String(v);
  }
  syncDependentFields();
}

function syncDependentFields() {
  $('l-thrv').hidden = $('i-thr').value !== 'manual';
  const netOn = $('i-net').checked;
  $('i-ing').disabled = !netOn;
  if (!netOn) $('i-ing').checked = false;
  const ingOn = netOn && $('i-ing').checked;
  for (const f of document.querySelectorAll('[data-water-field]')) f.disabled = !ingOn;
  $('i-memlim').disabled = $('i-lowmem').value === 'false';
}

function setParamTab(tab) {
  for (const b of $('ptab-bar').querySelectorAll('button')) {
    const on = b.dataset.ptab === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  for (const p of document.querySelectorAll('#setup [data-ppanel]')) p.hidden = p.dataset.ppanel !== tab;
}

function collectSettings() {
  const s = {voxel_size_um: parseFloat($('i-vs').value)};
  for (const e of document.querySelectorAll('#setup [data-k]')) {
    const k = e.dataset.k;
    if (e.type === 'checkbox') s[k] = e.dataset.on ? (e.checked ? e.dataset.on : e.dataset.off) : e.checked && !e.disabled;
    else if (e.type === 'number') { const t = e.value.trim(); s[k] = t === '' ? null : parseFloat(t) / +(e.dataset.scale || 1); }
    else s[k] = k === 'low_memory' ? (e.value === 'auto' ? 'auto' : e.value === 'true') : k === 'bin_factor' ? +e.value : e.value;
  }
  if (s.threshold_method !== 'manual') delete s.threshold_value;
  if (SOLID_PHASES && SOLID_PHASES.length >= 2) s.solid_phases = SOLID_PHASES;
  for (const k of ['min_pore_voxels', 'closing_radius_um', 'shell_exclusion_um', 'surface_tension_n_m', 'viscosity_pa_s', 'contact_angle_deg'])
    if (s[k] == null || !isFinite(s[k])) delete s[k];
  if (s.min_pore_voxels != null) s.min_pore_voxels = Math.round(s.min_pore_voxels);
  if (CROP.z0 > 0 || CROP.z1 < CROP.Z - 1) s.crop = [CROP.z0, CROP.z1 + 1, null, null, null, null];
  return s;
}

function enterStep4() {
  $('p-goal-pore').textContent = PORE_MODE === '2d' ? '2D only' : '2D and 3D';
  $('p-goal-water').textContent = WATER_MODEL ? 'Yes' : 'No';
  $('ptab-water-btn').hidden = !WATER_MODEL;
  if (!WATER_MODEL && $('ptab-water-btn').classList.contains('active')) setParamTab('pores');
  $('s4-err').hidden = true;
  syncDependentFields();

  if (!calibrator) {
    calibrator = window.TabporeCalibrator.create($('calibrator-root'), {
      getInput: () => INPUT,
      getConfig: () => ({
        denoise: $('i-denoise').value,
        threshold_method: $('i-thr').value,
        threshold_value: $('i-thrv').value.trim() === '' ? null : parseFloat($('i-thrv').value),
        min_pore_voxels: +$('i-minpore').value || 8,
        pores_are_bright: $('i-bright').checked,
        envelope_mode: $('i-roi').checked ? 'full' : 'auto',
      }),
      fetchSlice: z => post('/api/slice', {...INPUT, load: LOAD, z, max_px: 224, display_range: SCAN.display_range}),
      applySettings: patch => {
        if (patch.denoise) $('i-denoise').value = patch.denoise;
        if (patch.threshold_method) $('i-thr').value = patch.threshold_method;
        if ('threshold_value' in patch) $('i-thrv').value = patch.threshold_value == null ? '' : patch.threshold_value;
        if ('solid_phases' in patch) SOLID_PHASES = patch.solid_phases;
        if ('guided_label' in patch) GUIDED_LABEL = patch.guided_label;
        syncDependentFields();
        if (patch.toast) toast(patch.toast);
      },
    });
  }
  const key = JSON.stringify({INPUT, LOAD});
  calibrator.syncScan(key, CROP.z0, CROP.z1);
}

// ---------------------------------------------------------------- Step 5: Review & Run
function validateParameters(errEl) {
  errEl.hidden = true;
  const s = collectSettings(), fail = m => { errEl.textContent = m; errEl.hidden = false; return null; };
  if (!(s.voxel_size_um > 0)) return fail('Voxel size must be positive.');
  if ((s.tablet_mass_mg == null) !== (s.true_density_g_cm3 == null)) return fail('Provide both tablet mass and true density, or leave both blank.');
  if (s.contact_angle_deg != null && !(s.contact_angle_deg >= 0 && s.contact_angle_deg < 90)) return fail('Contact angle must be in [0°, 90°) for spontaneous capillary uptake.');
  if (s.threshold_method === 'manual' && (s.threshold_value == null || !isFinite(s.threshold_value))) return fail('Provide a manual grey value for the threshold.');
  return s;
}

function estimateText(s) {
  const [, Y, X] = SCAN.shape_zyx, b = s.bin_factor || 1;
  const kept = CROP.z1 - CROP.z0 + 1;
  const n = kept * Y * X / (b * b * b), cores = INFO.cores || 1;
  const mult = PORE_MODE === '2d' && !WATER_MODEL ? 0.45 : s.network ? (s.ingress ? 1.0 : 0.85) : 0.65;
  const min = Math.max(0.2, n / 1e6 * 1.0 * mult * Math.max(0.5, (2 / cores) ** 0.7) / 60);
  const memGb = SCAN.memory.in_memory_gb * n / SCAN.n_voxels, ram = INFO.ram_gb;
  const slabs = s.low_memory === true || (s.low_memory === 'auto' && ram && memGb > 0.7 * ram);
  const vtxt = n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : (n / 1e6).toFixed(1) + 'M';
  const modeTxt = slabs ? `low-memory slabs (~${Math.max(1, Math.round(n * 15 / 1e9))} GB temp disk)` : `in-memory (~${memGb < 1 ? memGb.toFixed(1) : Math.round(memGb)} GB RAM)`;
  return `~${min < 1.5 ? '1 min' : Math.round(min) + ' min'} on ${cores} cores · ${modeTxt} · ${vtxt} voxels`;
}

function renderReview() {
  const s = collectSettings();
  const kept = CROP.z1 - CROP.z0 + 1;
  const effVs = s.voxel_size_um * (s.bin_factor || 1);
  const thrTxt = GUIDED_LABEL && s.threshold_method === 'manual'
    ? GUIDED_LABEL
    : s.threshold_method === 'manual' ? `MANUAL (grey ${s.threshold_value})` : s.threshold_method.toUpperCase();
  const rows = [
    ['Sample name', $('i-sample').value.trim() || SCAN.name],
    ['Input files', `${SCAN.name} (${SCAN.kind}, ${fmtBytes(SCAN.size_bytes)})`],
    ['Analysis goals', `Pore measurements: ${PORE_MODE === '2d' ? '2D only' : '2D and 3D'} · Water model: ${WATER_MODEL ? 'Yes' : 'No'}`],
    ['Analysed slices', `z = ${CROP.z0} to ${CROP.z1} (${nf(kept)} slices · ${((kept * s.voxel_size_um) / 1000).toFixed(2)} mm)`],
    ['Effective voxel size', `${niceVs(effVs)} µm (${s.bin_factor || 1}× binning)`],
    ['Segmentation', `${s.denoise} denoise · ${thrTxt} · ${s.closing_radius_um ?? 100} µm envelope · min ${s.min_pore_voxels ?? 8} vox`],
  ];
  if (s.solid_phases && s.solid_phases.length >= 2) {
    rows.push(['Powder density phases', s.solid_phases.map(p => p.label).join(' · ')]);
  }
  rows.push(
    ['3D network & water', s.network ? `Channel skeleton + ${s.ingress ? 'illustrative capillary model' : 'geometry only'}` : '2D/volumetric porosity only'],
    ['Execution estimate', estimateText(s)],
  );
  $('rev-dl').replaceChildren(...rows.map(([k, v]) => el('div', {class: 'rev-row'}, el('dt', {text: k}), el('dd', {text: v}))));
  $('start-err').hidden = true;
}

async function startAnalysis() {
  const s = validateParameters($('start-err'));
  if (!s) return;
  $('b-start').disabled = true;
  try {
    const r = await post('/api/runs', {input: {...INPUT, load: LOAD}, sample: $('i-sample').value.trim(), settings: s});
    PREFILL = null; GUIDED_LABEL = null; SOLID_PHASES = null;
    toast('Started analysis');
    location.hash = '#run=' + encodeURIComponent(r.id);
  } catch (ex) {
    $('start-err').textContent = ex.message;
    $('start-err').hidden = false;
  } finally {
    $('b-start').disabled = false;
  }
}

async function startFrom(rid) {
  setSection('setup');
  setWizStep(1);
  setPickStage('insp');
  $('insp-text').textContent = 'Reopening scan and previous settings…';
  try {
    const r = await api('/api/runs/' + encodeURIComponent(rid));
    const j = r.job || {};
    if (!j.input) throw new Error('This analysis has no saved settings.');
    INPUT = j.input.upload ? {upload: j.input.upload} : {path: j.input.path};
    LOAD = j.input.load || {};
    PREFILL = {...(j.settings || {}), __sample: j.sample};
    await inspect();
  } catch (e) { pickError('Could not reopen that scan: ' + e.message); }
}

// ---------------------------------------------------------------- local file browser modal
let brCur = null, brSeq = 0;
async function browse(path) {
  const seq = ++brSeq;
  $('br-err').hidden = true;
  try {
    const d = await api('/api/browse?path=' + encodeURIComponent(path || ''));
    if (seq !== brSeq) return;
    brCur = d; store.set('browse', d.path);
    $('br-path').value = d.path;
    $('br-hint').textContent = 'Open the folder that holds the slice images, or pick a volume file.';
    const ul = $('br-list'); ul.replaceChildren();
    const item = (label, kind, fn, extra) => ul.append(el('li', {}, el('button', {type: 'button', onclick: fn},
      el('span', {'aria-hidden': 'true', text: kind === 'folder' || kind === 'up' ? '📁' : kind === 'volume' ? '🧊' : '🖼'}),
      el('span', {text: label}), extra ? el('span', {class: 'k', text: extra}) : null)));
    if (d.parent) item('.. (up one folder)', 'up', () => browse(d.parent));
    else if (d.roots.length > 1) for (const r of d.roots) item(r, 'folder', () => browse(r));
    for (const x of d.entries) {
      const p = d.path.replace(/[\\/]+$/, '') + d.sep + x.name;
      if (x.kind === 'folder') item(x.name, 'folder', () => browse(p));
      else if (x.kind === 'volume') item(x.name, 'volume', () => useLocal(p), fmtBytes(x.bytes));
      else item(x.name, 'image', () => {
        if (d.n_images >= 2) useLocal(d.path);
        else toast('At least 2 slice images are needed to load a folder of slices');
      }, fmtBytes(x.bytes) + (d.n_images >= 2 ? ' · selects folder' : ''));
    }
    if (d.n_images > 3) ul.append(el('li', {style: 'padding:6px 12px;font-size:12px;color:var(--mute)', text: '… and ' + nf(d.n_images - 3) + ' more slice images'}));
    const b = $('br-use');
    b.disabled = d.n_images < 2;
    b.textContent = d.n_images >= 2 ? 'Use this folder (' + nf(d.n_images) + ' images)' : 'Use this folder of slices';
  } catch (e) {
    $('br-err').textContent = e.message;
    $('br-err').hidden = false;
  }
}
function useLocal(path) {
  $('browse').close();
  if (section !== 'setup') { history.replaceState(null, '', '#setup'); setSection('setup'); }
  PREFILL = null; LOAD = {}; INPUT = {path};
  inspect();
}

// ---------------------------------------------------------------- Home & Queue run list
let runsTimer = null;
async function loadRuns() {
  clearTimeout(runsTimer);
  try {
    const data = await api('/api/runs');
    RUNS = data.runs || [];
  } catch (e) {
    $('runs').replaceChildren(el('div', {class: 'banner-err', style: 'margin:16px', text: 'Could not list analyses: ' + e.message}));
    return;
  }

  const activeRuns = RUNS.filter(r => r.state === 'running' || r.state === 'queued');
  const doneRuns = RUNS.filter(r => r.state === 'done');

  // Topbar Queue pill & Results link
  $('nav-q-count').hidden = activeRuns.length === 0;
  $('nav-q-count').textContent = String(activeRuns.length);
  const latestDone = doneRuns[0];
  $('nav-results').href = latestDone ? '/view?run=' + encodeURIComponent(latestDone.id) : '#queue';

  // Home latest card & recent grid
  renderHome(latestDone, RUNS);

  // Queue list
  renderQueueList(RUNS);
  if (section === 'compare') renderCompareUser();

  // If on #queue without an explicit #run= focus, auto-surface active running job
  if (section === 'queue' && !runId && activeRuns.length) showRun(activeRuns[0].id);

  if (activeRuns.length) runsTimer = setTimeout(loadRuns, 3000);
}

function renderHome(latestDone, runs) {
  $('h-manage-q').textContent = `Manage queue (${runs.length})`;
  if (latestDone) {
    const R = latestDone.result || {};
    $('h-latest-kicker').textContent = 'Latest completed run';
    $('h-latest-name').textContent = latestDone.sample;
    $('h-latest-nums').innerHTML = `Total <strong>${pct(R.total_percent)}</strong> · <span class="o">Open ${pct(R.open_percent)}</span> · <span class="c">Closed ${pct(R.closed_percent)}</span>`;
    $('h-latest-links').hidden = false;
    $('h-open-slices').href = '/view?run=' + encodeURIComponent(latestDone.id) + '#slices';
    $('h-open-3d').href = '/view?run=' + encodeURIComponent(latestDone.id) + '#3d';
    const thumb = $('h-latest-thumb');
    const imgUrl = '/runs/' + encodeURIComponent(latestDone.id) + '/figures/qc_slices.png';
    if (thumb.dataset.rid !== latestDone.id) {
      thumb.dataset.rid = latestDone.id;
      const im = new Image();
      im.alt = latestDone.sample;
      im.onload = () => thumb.replaceChildren(im);
      im.onerror = () => { thumb.textContent = pct(R.total_percent, 1); };
      im.src = imgUrl;
    }
  } else {
    $('h-latest-kicker').textContent = 'Local workspace';
    $('h-latest-name').textContent = 'Ready for your first scan';
    $('h-latest-nums').textContent = INFO ? INFO.workspace : 'Drop slices or browse disk below';
    $('h-latest-links').hidden = true;
    $('h-latest-thumb').textContent = 'CT';
  }

  const grid = $('h-recent');
  grid.replaceChildren();
  $('h-recent-empty').hidden = runs.length > 0;
  for (const r of runs.slice(0, 3)) {
    const R = r.result || {};
    const href = r.state === 'done' ? '/view?run=' + encodeURIComponent(r.id) : '#run=' + encodeURIComponent(r.id);
    const meta = [
      R.voxel_size_um ? niceVs(R.voxel_size_um) + ' µm' : null,
      R.runtime_s ? fmtDur(R.runtime_s) : fmtWhen(r.created),
      R.cnr ? 'CNR ' + (+R.cnr).toFixed(2) : r.state !== 'done' ? r.state : null,
    ].filter(Boolean).join(' · ');
    grid.append(el('a', {class: 'rcard', href},
      el('div', {},
        el('div', {class: 'rcard-top'},
          el('span', {class: 'rcard-name', text: r.sample}),
          el('span', {style: 'color:var(--mute);font-size:14px', text: '→'})
        ),
        el('div', {class: 'rcard-sub', text: meta})
      ),
      el('div', {class: 'rcard-kpis'},
        el('div', {}, el('small', {text: 'Total'}), el('b', {text: pct(R.total_percent)})),
        el('div', {class: 'o'}, el('small', {text: 'Open'}), el('b', {text: pct(R.open_percent)})),
        el('div', {class: 'c'}, el('small', {text: 'Closed'}), el('b', {text: pct(R.closed_percent)}))
      )
    ));
  }
}

function renderQueueList(runs) {
  const box = $('runs');
  box.replaceChildren();
  $('runs-empty').hidden = runs.length > 0;
  $('q-count').textContent = runs.length + (runs.length === 1 ? ' run' : ' runs');
  for (const r of runs) {
    const R = r.result || {}, live = r.state === 'running' || r.state === 'queued';
    const stateTxt = {done: 'Complete', running: 'Running', queued: 'Queued' + (r.queue_position ? ' (#' + r.queue_position + ')' : ''), failed: 'Failed', cancelled: 'Stopped', interrupted: 'Interrupted', missing: 'Folder missing'}[r.state] || r.state;
    const href = r.state === 'done' ? '/view?run=' + encodeURIComponent(r.id) : '#run=' + encodeURIComponent(r.id);
    const meta = [
      R.voxel_size_um ? niceVs(R.voxel_size_um) + ' µm' : null,
      R.runtime_s ? fmtDur(R.runtime_s) : fmtWhen(r.created),
      R.peak_memory_gb ? (+R.peak_memory_gb).toFixed(1) + ' GB peak' : null,
      r.input || (r.external ? 'added with --open' : null),
    ].filter(Boolean).join(' · ');

    const metrics = el('div', {class: 'run-metrics'});
    if (r.state === 'done' && R.total_percent != null) {
      metrics.append(
        el('div', {}, el('small', {text: 'Total'}), el('b', {text: pct(R.total_percent)})),
        el('div', {class: 'o'}, el('small', {text: 'Open'}), el('b', {text: pct(R.open_percent)})),
        el('div', {class: 'c'}, el('small', {text: 'Closed'}), el('b', {text: pct(R.closed_percent)}))
      );
    } else if (r.error) {
      metrics.append(el('span', {style: 'font-size:11.5px;color:var(--bad);max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: r.error, text: r.error}));
    }

    const acts = el('div', {class: 'run-acts'});
    if (r.state === 'done') acts.append(el('a', {class: 'btn dark-cta sm', href, text: 'Open results'}));
    else acts.append(el('a', {class: 'btn sm', href, text: live ? 'Progress' : 'Details'}));
    if (!r.external && !live) acts.append(el('a', {class: 'btn sm', href: '#new?from=' + encodeURIComponent(r.id), text: 'Re-run'}));
    if (!live) {
      const del = el('button', {type: 'button', class: 'btn ghost sm icon-only', 'aria-label': 'Delete ' + r.sample, title: 'Delete', onclick: () => delRun(r)});
      del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
      acts.append(del);
    }

    box.append(el('div', {class: 'run-row'},
      el('div', {class: 'run-main'},
        el('div', {class: 'run-top'},
          el('a', {class: 'run-link', href, text: r.sample}),
          el('span', {class: 'st-pill ' + r.state}, el('span', {class: 'st-dot'}), stateTxt)
        ),
        el('div', {class: 'run-sub', text: meta})
      ),
      metrics, acts
    ));
  }
}

async function delRun(r) {
  const txt = r.external ? 'The app forgets this results folder. The folder itself stays untouched.'
    : `This removes “${r.sample}” and its saved results. Scans analysed in place are never modified.`;
  if (!(await confirmBox('Delete this analysis?', txt, 'Delete'))) return;
  try {
    await post('/api/runs/' + encodeURIComponent(r.id) + '/delete');
    if (runId === r.id) { stopRunPoll(); $('q-focus').hidden = true; }
    toast('Analysis deleted');
    loadRuns();
  } catch (e) { toast('Delete failed: ' + e.message); }
}

// ---------------------------------------------------------------- Live Run Progress (in Queue)
const PLAN = [
  ['Loading volume', 'Reading scan & metadata'],
  ['1/6', '1/6 · Denoising'],
  ['2/6', '2/6 · Thresholding'],
  ['3/6', '3/6 · Tablet & pores'],
  ['4/6', '4/6 · Porosity profiles'],
  ['5/6', '5/6 · Pore sizes'],
  ['6/6', '6/6 · 3D channels'],
  ['Writing outputs', 'Writing outputs'],
  ['Preparing the viewer', 'Preparing viewer'],
];
let runTimer = null, runId = null, lastState = null;
function stopRunPoll() { clearTimeout(runTimer); runTimer = null; runId = null; }

async function showRun(rid) {
  if (runId !== rid) { lastState = null; $('r-log').textContent = ''; }
  runId = rid;
  $('q-focus').hidden = false;
  clearTimeout(runTimer);
  let r;
  try { r = await api('/api/runs/' + encodeURIComponent(rid)); }
  catch (e) { $('r-title').textContent = 'Analysis not found'; $('r-sub').textContent = e.message; return; }
  if (runId !== rid) return;

  const st = r.status || {}, job = r.job || {}, set = job.settings || {}, now = r.now;
  $('r-title').textContent = r.sample;
  $('r-sub').textContent = (r.input || '') + (set.voxel_size_um ? ' · ' + niceVs(set.voxel_size_um) + ' µm voxels' : '');
  const label = {done: 'Complete', running: 'Running', queued: 'Queued' + (r.queue_position ? ' (#' + r.queue_position + ' in line)' : ''), failed: 'Failed', cancelled: 'Stopped', interrupted: 'Interrupted'}[r.state] || r.state;
  $('r-badge').replaceChildren(el('span', {class: 'st-pill ' + r.state}, el('span', {class: 'st-dot'}), label));
  const t0 = st.started, t1 = st.finished || (r.state === 'running' ? now : null);
  $('r-time').textContent = t0 && t1 ? (r.state === 'running' ? 'Elapsed ' : 'Took ') + fmtDur(t1 - t0) : '';

  const steps = st.steps || [], ol = $('r-steps');
  ol.replaceChildren();
  const lowmem = st.mode && st.mode.startsWith('low');
  let totalSteps = 0, doneSteps = 0;
  for (const [key, name] of PLAN) {
    const s = [...steps].reverse().find(x => x.name.startsWith(key));
    if (!s) {
      if (key === 'Loading volume' && (lowmem || steps.some(x => x.name.startsWith('1/6')))) continue;
      if (key === '5/6' && set.psd === false) continue;
      if (key === '6/6' && set.network === false) continue;
    }
    totalSteps++;
    const isNow = s && !s.end && r.state === 'running', isDone = s && s.end;
    if (isDone) doneSteps++;
    const prefix = isDone ? '✓ ' : isNow ? '→ ' : '· ';
    ol.append(el('li', {class: isDone ? 'done' : isNow ? 'now' : ''},
      el('span', {text: prefix + name}),
      el('span', {text: isDone ? fmtDur(s.end - s.start) : isNow ? fmtDur(now - s.start) : ''})
    ));
  }
  const progPct = r.state === 'done' ? 100 : totalSteps ? Math.round((doneSteps / totalSteps) * 100) : 0;
  $('r-prog').firstElementChild.style.width = progPct + '%';

  $('r-err').hidden = !r.error || r.state === 'done';
  $('r-err').textContent = r.error || '';
  const w = (st.warnings || []).filter(Boolean);
  $('r-warn').hidden = !w.length;
  if (w.length) $('r-warn').replaceChildren(el('ul', {}, ...w.map(x => el('li', {text: x}))));

  const open = $('r-open');
  open.hidden = r.state !== 'done';
  open.href = '/view?run=' + encodeURIComponent(rid);
  $('r-cancel').hidden = !(r.state === 'running' || r.state === 'queued');
  $('r-again').hidden = r.state === 'running' || r.state === 'queued' || r.external;
  $('r-dismiss').hidden = r.state === 'running' || r.state === 'queued';

  const logEl = $('r-log');
  if (r.log_tail && logEl.textContent !== r.log_tail) {
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 30;
    logEl.textContent = r.log_tail;
    if (atBottom && !logEl.hidden) logEl.scrollTop = logEl.scrollHeight;
  }

  if (r.state === 'done' && lastState && lastState !== 'done') {
    toast(`Completed analysis: ${r.sample}`);
    loadRuns();
    // Only auto-open results if the user is not actively reading the expanded log
    if (logEl.hidden) { location.href = open.href; return; }
  }
  lastState = r.state;
  if (r.state === 'running' || r.state === 'queued') runTimer = setTimeout(() => showRun(rid), 1000);
}

// ---------------------------------------------------------------- Compare & Validation view
const CMP_FILTER = {
  none: {a: 28.79, b: 23.15, note: 'Unfiltered CT noise produces false micro-pores (+0.42 to +1.12 pp above authors).'},
  gaussian: {a: 28.05, b: 22.22, note: 'Default Gaussian σ = 0.5 at CNR 3.6–3.7 agrees within 0.32 pp of manual-refined Dragonfly values.'},
  median: {a: 24.53, b: 19.11, note: '3×3×3 median erases real small pores (−2.9 to −3.8 pp), prompting the CNR cut-off shift from 4 down to 2.'},
};
const CMP_RES = {
  '10um': {a: 28.05, b: 22.22, note: 'Native resolution — preserves 1–2 voxel pores.'},
  '20um': {a: 24.05, b: 18.39, note: '2×2×2 binning drops total porosity by 4.0 pp (Scan A) and 3.8 pp (Scan B).'},
};

function renderCompareFilter(mode) {
  for (const b of $('cmp-filter-seg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.fm === mode);
  const d = CMP_FILTER[mode];
  $('cmp-filter-bars').innerHTML = [
    {label: 'Scan A (25% laser)', val: d.a, ref: 28.37},
    {label: 'Scan B (40% laser)', val: d.b, ref: 22.03},
  ].map(it => `<div style="display:grid;gap:5px;font-size:12px">
    <div style="display:flex;justify-content:space-between">
      <span style="color:var(--ink-2)">${it.label}</span>
      <span class="mono"><strong style="color:var(--ink-strong)">${it.val.toFixed(2)}%</strong> <span style="color:var(--mute)">(authors ${it.ref.toFixed(2)}%)</span></span>
    </div>
    <div class="bar-track"><div class="bar-fill" style="width:${(it.val / 35 * 100).toFixed(1)}%"></div><div class="bar-ref" style="left:${(it.ref / 35 * 100).toFixed(1)}%" title="Published reference ${it.ref}%"></div></div>
  </div>`).join('');
  $('cmp-filter-note').textContent = d.note;
}

function renderCompareRes(mode) {
  for (const b of $('cmp-res-seg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.rm === mode);
  const d = CMP_RES[mode];
  $('cmp-res-cards').innerHTML = [
    ['Scan A Total Porosity', d.a],
    ['Scan B Total Porosity', d.b],
  ].map(([lbl, val]) => `<div style="border:1px solid var(--rule);border-radius:10px;padding:14px">
    <div style="font-size:12px;color:var(--mute)">${lbl}</div>
    <div class="mono" style="font-size:22px;font-weight:600;color:var(--ink-strong);margin-top:4px">${val.toFixed(2)}%</div>
  </div>`).join('');
  $('cmp-res-note').textContent = d.note;
}

function renderCompareUser() {
  const done = RUNS.filter(r => r.state === 'done' && r.result && r.result.total_percent != null);
  $('cmp-user-card').hidden = done.length === 0;
  if (!done.length) return;
  $('cmp-user-count').textContent = done.length + (done.length === 1 ? ' run' : ' runs');
  const tbl = $('cmp-user-tbl');
  tbl.replaceChildren(
    el('thead', {}, el('tr', {},
      el('th', {text: 'Sample'}),
      el('th', {text: 'Voxel'}),
      el('th', {text: 'Total'}),
      el('th', {text: 'Open'}),
      el('th', {text: 'Closed'}),
      el('th', {text: 'Volume'}),
      el('th', {text: 'Channels'}),
      el('th', {text: ''})
    )),
    el('tbody', {}, ...done.map(r => {
      const R = r.result;
      const ch = R.channel_length_mm != null ? (R.channel_length_mm >= 1000 ? (R.channel_length_mm / 1000).toFixed(1) + ' m' : R.channel_length_mm.toFixed(0) + ' mm') : '–';
      return el('tr', {},
        el('td', {text: r.sample}),
        el('td', {text: R.voxel_size_um ? niceVs(R.voxel_size_um) + ' µm' : '–'}),
        el('td', {style: 'font-weight:600;color:var(--ink-strong)', text: pct(R.total_percent)}),
        el('td', {style: 'color:var(--o)', text: pct(R.open_percent)}),
        el('td', {style: 'color:var(--c)', text: pct(R.closed_percent)}),
        el('td', {text: R.envelope_volume_mm3 != null ? nf(R.envelope_volume_mm3, 1) + ' mm³' : '–'}),
        el('td', {text: ch}),
        el('td', {}, el('a', {href: '/view?run=' + encodeURIComponent(r.id), style: 'font-family:var(--font-sans);font-size:12px;font-weight:500', text: 'Inspect →'}))
      );
    }))
  );
}

renderCompareFilter('gaussian');
renderCompareRes('10um');

// ---------------------------------------------------------------- router & startup
function route() {
  const h = location.hash || '';
  const mRun = h.match(/^#run=(.+)$/);
  if (mRun) {
    setSection('queue');
    loadRuns();
    showRun(decodeURIComponent(mRun[1]));
    return;
  }
  const mFrom = h.match(/^#new\?from=(.+)$/);
  if (mFrom) {
    history.replaceState(null, '', '#setup');
    startFrom(decodeURIComponent(mFrom[1]));
    return;
  }
  if (h === '#setup' || h === '#new') {
    setSection('setup');
    if (!SCAN) setWizStep(1);
    loadRuns();
    return;
  }
  if (h === '#compare') {
    setSection('compare');
    loadRuns();
    return;
  }
  if (h === '#queue' || h === '#analyses') {
    setSection('queue');
    $('q-focus').hidden = true;
    loadRuns();
    return;
  }
  setSection('home');
  loadRuns();
}

(async () => {
  try { INFO = await api('/api/info'); }
  catch (e) { document.body.prepend(el('div', {class: 'banner-err', style: 'margin:16px', text: 'The app could not start: ' + e.message})); return; }
  $('ver').textContent = 'v' + INFO.version;
  if (!INFO.plotly) {
    const c = document.querySelector('[data-k=html]');
    c.disabled = true; c.checked = false;
    $('l-html').append(el('small', {style: 'color:var(--mute)', text: '(needs plotly)'}));
  }
  $('ws-note').textContent = INFO.workspace;
  $('q-ws-sub').textContent = 'Stored locally in ' + INFO.workspace + ' · Click any run to inspect slices, 3D channels, and QC';
  $('foot-ws').textContent = INFO.workspace;
  route();
})();
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------- event wiring
$('nav-brand').onclick = () => { location.hash = '#home'; };
$('nav-new').onclick = () => { resetSetup(); location.hash = '#setup'; };
$('h-start').onclick = () => { resetSetup(); location.hash = '#setup'; };
$('nav-results').onclick = e => {
  const done = RUNS.find(r => r.state === 'done');
  if (!done) { e.preventDefault(); toast('Complete an analysis first to open the Results inspector'); location.hash = '#queue'; }
};

// File triggers (both Home quick-drop and Step 1)
$('b-files').onclick = $('h-b-files').onclick = () => $('f-files').click();
$('b-folder').onclick = $('h-b-folder').onclick = () => $('f-folder').click();
$('f-files').onchange = e => { const fs = [...e.target.files].map(f => ({file: f, path: f.name})); e.target.value = ''; if (fs.length) uploadFiles(fs); };
$('f-folder').onchange = e => { const fs = [...e.target.files].map(f => ({file: f, path: f.webkitRelativePath || f.name})); e.target.value = ''; if (fs.length) uploadFiles(fs); };
const openBrowse = () => { browse(store.get('browse') || ''); $('browse').showModal(); };
$('b-local').onclick = $('h-b-local').onclick = openBrowse;
$('br-x').onclick = $('br-cancel').onclick = () => $('browse').close();
$('browse').addEventListener('click', e => { if (e.target === $('browse')) $('browse').close(); });
$('br-go').onclick = () => browse($('br-path').value);
$('br-path').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); browse($('br-path').value); } };
$('br-use').onclick = () => brCur && useLocal(brCur.path);
$('upl-cancel').onclick = () => uploadAbort && uploadAbort();
$('r-go').onclick = rawGo;
$('r-back').onclick = resetSetup;

// Drag-and-drop on both Home and Step 1
for (const zone of [$('drop'), $('h-drop')]) {
  for (const ev of ['dragenter', 'dragover']) zone.addEventListener(ev, e => { e.preventDefault(); zone.classList.add('over'); });
  for (const ev of ['dragleave', 'drop']) zone.addEventListener(ev, () => zone.classList.remove('over'));
  zone.addEventListener('drop', async e => {
    e.preventDefault();
    try { uploadFiles(await filesFromDrop(e.dataTransfer)); }
    catch (ex) { pickError('Could not read what was dropped: ' + ex.message); }
  });
}

// Step 2 wiring
$('s-change').onclick = $('s2-back').onclick = () => setWizStep(1);
$('i-vs').addEventListener('input', updateVoxelHint);
$('i-z0').addEventListener('input', e => { if (e.target.value !== '') setCrop('bot', +e.target.value); });
$('i-z1').addEventListener('input', e => { if (e.target.value !== '') setCrop('top', +e.target.value); });
dragHandle($('hl-top'), 'top');
dragHandle($('hl-bot'), 'bot');
$('s2-next').onclick = () => {
  const vs = parseFloat($('i-vs').value);
  if (!(vs > 0)) { $('s2-err').textContent = 'Enter a positive voxel size in µm before continuing.'; $('s2-err').hidden = false; $('i-vs').focus(); return; }
  $('s2-err').hidden = true;
  setWizStep(3);
};

// Step 3 wiring
for (const b of document.querySelectorAll('[data-pore-mode]')) {
  b.onclick = () => { PORE_MODE = b.dataset.poreMode; applyGoalSettings(); syncGoalsUI(); };
}
for (const b of document.querySelectorAll('[data-water-mode]')) {
  b.onclick = () => { WATER_MODEL = b.dataset.waterMode === 'yes'; applyGoalSettings(); syncGoalsUI(); };
}
$('s3-back').onclick = () => setWizStep(2);
$('s3-next').onclick = () => { if (goalsComplete()) { applyGoalSettings(); setWizStep(4); } };

// Step 4 wiring
for (const b of $('ptab-bar').querySelectorAll('button')) b.onclick = () => setParamTab(b.dataset.ptab);
$('p-change-goals').onclick = () => setWizStep(3);
$('p-reset').onclick = () => {
  fillSettings(INFO.defaults, {});
  applyGoalSettings();
  GUIDED_LABEL = null; SOLID_PHASES = null;
  if (calibrator) calibrator.reset();
  toast('Reset parameters to defaults');
};
for (const id of ['i-denoise', 'i-thr', 'i-thrv', 'i-minpore', 'i-bright', 'i-roi']) {
  $(id).addEventListener(id === 'i-thrv' || id === 'i-minpore' ? 'input' : 'change', () => {
    if (id === 'i-thr' || id === 'i-thrv') { GUIDED_LABEL = null; SOLID_PHASES = null; }
    syncDependentFields();
    if (calibrator) calibrator.refresh();
  });
}
for (const id of ['i-net', 'i-ing', 'i-lowmem']) $(id).addEventListener('change', syncDependentFields);
$('s4-back').onclick = () => setWizStep(3);
$('s4-next').onclick = () => { if (validateParameters($('s4-err'))) setWizStep(5); };

// Step 5 wiring
$('s5-back').onclick = () => setWizStep(4);
$('b-start').onclick = startAnalysis;

// Compare wiring
for (const b of $('cmp-filter-seg').querySelectorAll('button')) b.onclick = () => renderCompareFilter(b.dataset.fm);
for (const b of $('cmp-res-seg').querySelectorAll('button')) b.onclick = () => renderCompareRes(b.dataset.rm);

// Queue focus wiring
$('r-log-btn').onclick = () => {
  const pre = $('r-log');
  pre.hidden = !pre.hidden;
  $('r-log-btn').textContent = pre.hidden ? 'Show process log' : 'Hide process log';
  if (!pre.hidden) pre.scrollTop = pre.scrollHeight;
};
$('r-cancel').onclick = async () => {
  if (!(await confirmBox('Stop this analysis?', 'The results so far are discarded. Your original scan stays untouched.', 'Stop run'))) return;
  try { await post('/api/runs/' + encodeURIComponent(runId) + '/cancel'); toast('Analysis stopped'); }
  catch (e) { toast('Could not stop: ' + e.message); }
  showRun(runId); loadRuns();
};
$('r-again').onclick = () => { location.hash = '#new?from=' + encodeURIComponent(runId); };
$('r-dismiss').onclick = () => { stopRunPoll(); $('q-focus').hidden = true; history.replaceState(null, '', '#queue'); };
