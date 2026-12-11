// Browser UI. Inlined after core.js into one module script by build.mjs.

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const KEY_STORE = 'gmt-georef.apiKey';
const SETTINGS_STORE = 'gmt-georef.settings';
const CACHE_STORE = 'gmt-georef.geocache';

const store = {
  get(k, area = localStorage) { try { return area.getItem(k); } catch { return null; } },
  set(k, v, area = localStorage) { try { area.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); sessionStorage.removeItem(k); } catch {} }
};

// ---------- settings ----------

const fields = ['model', 'thinkingLevel', 'tileSourcePx', 'ransacThresholdPct', 'maxGcps', 'maxCanvases', 'nominatimEmail', 'geonamesUser', 'useIntersections'];

function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(store.get(SETTINGS_STORE) || '{}'); } catch {}
  const s = { ...DEFAULTS, ...saved };
  for (const f of fields) {
    const el = document.getElementById(f);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!s[f]; else el.value = s[f];
  }
  const key = store.get(KEY_STORE) || store.get(KEY_STORE, sessionStorage);
  if (key) { $('#apiKey').value = key; $('#remember').checked = !!store.get(KEY_STORE); }
  keyStatus();
}

function readSettings() {
  const s = { ...DEFAULTS };
  for (const f of fields) {
    const el = document.getElementById(f);
    if (!el) continue;
    if (el.type === 'checkbox') s[f] = el.checked;
    else if (el.type === 'number') s[f] = Number(el.value) || DEFAULTS[f];
    else s[f] = el.value.trim() || DEFAULTS[f];
  }
  if (!s.nominatimEmail) s.nominatimEmail = '';
  if (!s.geonamesUser) s.geonamesUser = '';
  store.set(SETTINGS_STORE, JSON.stringify(Object.fromEntries(fields.map((f) => [f, s[f]]))));
  return s;
}

function saveKey() {
  const k = $('#apiKey').value.trim();
  store.del(KEY_STORE);
  if (k) store.set(KEY_STORE, k, $('#remember').checked ? localStorage : sessionStorage);
  keyStatus();
}

function keyStatus(msg) {
  const has = !!$('#apiKey').value.trim();
  const where = $('#remember').checked ? 'this browser’s local storage (kept until you clear it)' : 'this tab’s session storage (cleared when the tab closes)';
  $('#keyNote').textContent = msg || (has ? `Key stored only in ${where}. It is sent only to Google’s Gemini API.` : 'No key entered.');
}

// ---------- geocode cache (localStorage, for convenience only) ----------

const geoCache = new Map();
try { for (const [k, v] of JSON.parse(store.get(CACHE_STORE) || '[]')) geoCache.set(k, v); } catch {}
function persistCache() {
  const entries = [...geoCache.entries()].slice(-3000);
  store.set(CACHE_STORE, JSON.stringify(entries));
}

// ---------- fetch helpers ----------

async function fetchJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/ld+json, application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchImageB64(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Image HTTP ${res.status}: ${url}`);
  const blob = await res.blob();
  return { b64: await blobToBase64(blob), mime: blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg' };
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// ---------- run state ----------

let running = false, stopRequested = false;
const results = []; // one per canvas

function setRunning(v) {
  running = v;
  $('#run').disabled = v;
  $('#stop').hidden = !v;
}

// ---------- pipeline ----------

async function expandInput(lines, log) {
  const out = [];
  for (const url of lines) {
    try {
      const json = await fetchJson(url);
      const kind = classifyIiif(json);
      if (kind === 'collection') {
        const members = collectionMembers(json);
        log(`Collection with ${members.length} manifests: ${url}`);
        for (const m of members) out.push({ url: m });
      } else out.push({ url, json, kind });
    } catch (e) { log(`Could not load ${url}: ${e.message}`, 'err'); }
  }
  return out;
}

async function runAll() {
  if (running) return;
  const s = readSettings();
  const apiKey = $('#apiKey').value.trim();
  if (!apiKey) { keyStatus('Enter your Gemini API key first.'); $('#apiKey').focus(); return; }
  saveKey();
  const lines = $('#manifests').value.split(/\s+/).map((x) => x.trim()).filter((x) => /^https?:\/\//.test(x));
  if (!lines.length) { $('#manifests').focus(); return; }
  const hint = $('#hint').value.trim();
  const bboxText = $('#bbox').value.trim();
  setRunning(true); stopRequested = false;
  const globalLog = makeLog($('#runlog'));
  globalLog(`Starting ${lines.length} input URL(s) with ${s.model}.`);
  try {
    const items = await expandInput(lines, globalLog);
    for (const item of items) {
      if (stopRequested) break;
      let json = item.json, kind = item.kind;
      if (!json) { try { json = await fetchJson(item.url); kind = classifyIiif(json); } catch (e) { globalLog(`Could not load ${item.url}: ${e.message}`, 'err'); continue; } }
      let manifest;
      if (kind === 'image') {
        const info = parseInfo(json);
        manifest = { manifestId: null, label: item.url, canvases: [{ canvasId: null, label: '', service: { id: info.id, type: info.type } }] };
      } else if (kind === 'manifest') manifest = parseManifest(json);
      else { globalLog(`Not a IIIF manifest, collection or image service: ${item.url}`, 'err'); continue; }
      if (!manifest.canvases.length) { globalLog(`No canvases with an image service in ${item.url}`, 'err'); continue; }
      const canvases = manifest.canvases.slice(0, s.maxCanvases);
      if (manifest.canvases.length > canvases.length) globalLog(`${manifest.label}: processing the first ${canvases.length} of ${manifest.canvases.length} canvases (see settings).`);
      for (const [ci, canvas] of canvases.entries()) {
        if (stopRequested) break;
        const r = { manifest, canvas, index: ci, settings: s, rows: [], status: 'running' };
        results.push(r);
        renderCard(r);
        try { await processCanvas(r, { apiKey, s, hint, bboxText }); r.status = r.fit && !r.fit.failed ? 'done' : 'needs-review'; }
        catch (e) { r.log(`Stopped: ${e.message}`, 'err'); r.status = 'error'; }
        updateCard(r);
      }
    }
    globalLog(stopRequested ? 'Stopped by user.' : 'Finished. Review each draft below before using it.');
  } finally { setRunning(false); persistCache(); updateBatchButtons(); }
}

async function processCanvas(r, { apiKey, s, hint, bboxText }) {
  const log = r.log;
  // 1. Image service info
  const info = parseInfo(await fetchJson(`${r.canvas.service.id}/info.json`), r.canvas.service.type);
  r.service = { id: r.canvas.service.id, type: info.type };
  r.width = info.width; r.height = info.height;
  log(`Image ${r.width} × ${r.height} px (${info.type}${info.level0 ? ', level 0' : ''}).`);
  r.previewUrl = fullUrl(r.service, 1400);
  drawPreview(r);

  // 2. Overview
  log('Asking Gemini for the map title and area…');
  const ov = await fetchImageB64(fullUrl(r.service, 1536));
  const { data: overview } = await geminiJson(fetch, { apiKey, model: s.model, thinkingLevel: s.thinkingLevel, imageB64: ov.b64, mimeType: ov.mime, prompt: overviewPrompt(r.manifest.label, hint), schema: OVERVIEW_SCHEMA, log });
  r.overview = overview;
  log(`Gemini: ${overview.is_map === false ? 'NOT a map? ' : ''}“${overview.title || 'untitled'}”${overview.date ? `, ${overview.date}` : ''}; area: ${overview.area || 'unknown'}.`);
  updateCard(r);

  // 3. Search area
  let bbox = null;
  const nums = bboxText.split(/[ ,]+/).map(Number).filter((v) => !isNaN(v));
  if (nums.length === 4) { bbox = { west: nums[0], south: nums[1], east: nums[2], north: nums[3] }; log('Using the bounding box you entered.'); }
  if (!validBbox(bbox)) {
    bbox = null;
    const area = hint || overview.area;
    if (area) {
      try {
        const hits = await nominatimSearch(fetch, area, { email: s.nominatimEmail, limit: 1, cache: geoCache });
        if (hits[0] && validBbox(hits[0].bbox)) { bbox = expandBbox(hits[0].bbox, 0.25); log(`Search area from “${area}”: ${hits[0].name}.`); }
      } catch (e) { log(`Area lookup failed: ${e.message}`, 'warn'); }
    }
    const g = overview.bbox_guess;
    if (validBbox(g)) {
      const gb = expandBbox(g, 0.25);
      if (!bbox) { bbox = gb; log('Search area from Gemini’s bounding-box estimate.'); }
      else if ((g.east - g.west) * (g.north - g.south) > (bbox.east - bbox.west) * (bbox.north - bbox.south)) {
        // The map covers more than the named place (e.g. a county map titled after its seat): use the larger box.
        bbox = { west: Math.min(bbox.west, gb.west), south: Math.min(bbox.south, gb.south), east: Math.max(bbox.east, gb.east), north: Math.max(bbox.north, gb.north) };
        log('Widened the search area to Gemini’s larger estimate.');
      }
    }
  }
  if (!validBbox(bbox)) throw new Error('Could not determine the area the map shows. Enter a place or a bounding box and run again.');
  r.bbox = bbox;
  log(`Search box W ${bbox.west.toFixed(3)}, S ${bbox.south.toFixed(3)}, E ${bbox.east.toFixed(3)}, N ${bbox.north.toFixed(3)}.`);

  // 4. Transcribe tiles
  const tiles = makeTiles(r.width, r.height, s.tileSourcePx, DEFAULTS.tileOverlap);
  log(`Transcribing ${tiles.length} tile(s) with Gemini…`);
  let done = 0;
  const perTile = (await pool(tiles, 3, async (tile) => {
    if (stopRequested) return null;
    const url = info.level0 && tiles.length === 1 ? fullUrl(r.service, DEFAULTS.tileRequestPx) : regionUrl(r.service, tile.x, tile.y, tile.w, tile.h, DEFAULTS.tileRequestPx);
    try {
      const img = await fetchImageB64(url);
      const { data } = await geminiJson(fetch, { apiKey, model: s.model, thinkingLevel: s.thinkingLevel, imageB64: img.b64, mimeType: img.mime, prompt: labelsPrompt({ title: overview.title, area: overview.area }, tile, r.width, r.height), schema: LABELS_SCHEMA, log });
      done++; r.progress(done / tiles.length);
      return { tile, data };
    } catch (e) { log(`Tile ${tile.i + 1},${tile.j + 1} failed: ${e.message}`, 'warn'); return null; }
  })).filter(Boolean);
  const merged = mergeLabels(perTile, r.width, r.height);
  r.rows = merged.map((m, i) => ({ ...m, id: i, status: 'not searched', options: [], match: null, residual: null, selected: false }));
  log(`Found ${merged.filter((m) => m.kind === 'label').length} labels and ${merged.filter((m) => m.kind === 'intersection').length} street intersections.`);
  updateCard(r);
  if (stopRequested) return;

  // 5. Geocode
  const cats = new Set(DEFAULTS.geocodeCategories);
  const toSearch = r.rows.filter((row) => (row.kind === 'label' && cats.has(row.category)) || (row.kind === 'intersection' && s.useIntersections));
  log(`Geocoding ${toSearch.length} candidates (about one per second, as Nominatim requires)…`);
  let g = 0;
  for (const row of toSearch) {
    if (stopRequested) return;
    try {
      if (row.kind === 'intersection') {
        row.options = await overpassIntersection(fetch, row.streets[0], row.streets[1], bbox, geoCache);
      } else {
        const q = row.modern || row.text;
        row.options = await nominatimSearch(fetch, q, { bbox, email: s.nominatimEmail, limit: 3, cache: geoCache });
        if (!row.options.length && row.modern && normText(row.modern) !== normText(row.text)) row.options = await nominatimSearch(fetch, row.text, { bbox, email: s.nominatimEmail, limit: 3, cache: geoCache });
        if (!row.options.length && s.geonamesUser) row.options = await geonamesSearch(fetch, q, { bbox, user: s.geonamesUser, limit: 3, cache: geoCache });
      }
      row.status = row.options.length ? 'matched' : 'no match';
    } catch (e) { row.status = 'error'; row.error = e.message; }
    g++; r.progress(g / toSearch.length);
    if (g % 5 === 0) updateCard(r);
  }
  persistCache();

  // 6. Fit and select
  fitAndSelect(r);
}

function fitAndSelect(r) {
  const s = r.settings;
  const cands = r.rows.filter((row) => row.options.length).map((row) => ({ id: row.id, px: row.px, py: row.py, options: row.options }));
  const fit = ransacAffine(cands, { width: r.width, height: r.height, thresholdPct: s.ransacThresholdPct, iterations: DEFAULTS.ransacIterations, minInliers: DEFAULTS.minInliers });
  r.fit = fit;
  for (const row of r.rows) { row.selected = false; row.residual = null; row.match = row.options[0] || null; if (row.options.length) row.status = 'outlier'; }
  if (!fit || fit.failed) {
    r.log(`Could not find a consistent fit (${fit ? fit.inliers.length : 0} agreeing points; need ${DEFAULTS.minInliers}). Try a place hint, a bounding box, or a larger threshold.`, 'warn');
    updateCard(r); return;
  }
  const inl = fit.inliers.map((p) => { const row = r.rows[p.id]; row.match = row.options[p.optionIndex]; row.residual = p.residual; row.status = 'inlier'; return row; });
  const chosen = spreadSelect(inl, s.maxGcps);
  for (const row of chosen) { row.selected = true; row.status = 'selected'; }
  const lat = (r.bbox.north + r.bbox.south) / 2;
  r.mpp = metresPerPixel(fit.transform, r.width, r.height, lat);
  r.log(`Fit: ${inl.length} agreeing points, RMSE ${fit.rmse.toFixed(1)} px (about ${(fit.rmse * r.mpp).toFixed(0)} m). ${chosen.length} selected as GCPs.`);
  rebuildOutputs(r);
  updateCard(r);
}

function rebuildOutputs(r) {
  const gcps = r.rows.filter((row) => row.selected && row.match).map((row) => ({ px: row.px, py: row.py, lon: row.match.lon, lat: row.match.lat }));
  r.gcps = gcps;
  r.annotation = gcps.length >= 3 ? buildAnnotation({ service: r.service, width: r.width, height: r.height, canvasId: r.canvas.canvasId, manifestId: r.manifest.manifestId, gcps }) : null;
}

// ---------- rendering ----------

function makeLog(el) {
  return (msg, level = 'info') => {
    const li = document.createElement('li');
    li.className = level;
    li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
    el.appendChild(li);
    el.scrollTop = el.scrollHeight;
  };
}

function renderCard(r) {
  const el = document.createElement('article');
  el.className = 'card';
  el.innerHTML = `
    <header><div><h3></h3><p class="sub"></p></div><span class="badge"></span></header>
    <div class="bar"><i></i></div>
    <div class="body">
      <figure><canvas></canvas><figcaption>Green: selected GCP. Amber: agrees with the fit but not selected. Red: outlier. Grey: not matched or not searched.</figcaption></figure>
      <div class="side">
        <ol class="log"></ol>
        <div class="actions"></div>
      </div>
    </div>
    <details><summary>Candidates</summary><div class="scroll"><table class="stack"><thead><tr><th>Use</th><th>Label</th><th>Category</th><th>Pixel</th><th>Match</th><th>Residual</th><th>Status</th></tr></thead><tbody></tbody></table></div></details>`;
  $('#results').prepend(el);
  r.el = el;
  r.log = makeLog($('.log', el));
  r.progress = (f) => { $('.bar i', el).style.width = `${Math.round(f * 100)}%`; };
  el.addEventListener('change', (e) => {
    if (!e.target.matches('input[data-row]')) return;
    const row = r.rows[+e.target.dataset.row];
    row.selected = e.target.checked;
    if (row.selected && !row.match) { row.selected = false; e.target.checked = false; return; }
    rebuildOutputs(r); updateCard(r, { keepTable: true });
  });
  updateCard(r);
}

function updateCard(r, { keepTable } = {}) {
  const el = r.el;
  if (!el) return;
  $('h3', el).textContent = r.overview?.title || r.manifest.label || 'Untitled';
  $('.sub', el).textContent = [r.manifest.label, r.canvas.label && `canvas “${r.canvas.label}”`, r.overview?.date].filter(Boolean).join(' · ');
  const badge = $('.badge', el);
  const labels = { running: 'Running', done: 'Draft ready for review', 'needs-review': 'No reliable fit', error: 'Error' };
  badge.textContent = labels[r.status] || r.status;
  badge.dataset.s = r.status;
  if (r.status !== 'running') $('.bar', el).hidden = true;
  if (!keepTable) {
    const tb = $('tbody', el);
    tb.innerHTML = r.rows.map((row) => `<tr data-st="${esc(row.status)}">
      <td><input type="checkbox" data-row="${row.id}" ${row.selected ? 'checked' : ''} ${row.match ? '' : 'disabled'} aria-label="Use as GCP"></td>
      <td><b>${esc(row.text)}</b>${row.modern && normText(row.modern) !== normText(row.text) ? `<br><small>${esc(row.modern)}</small>` : ''}</td>
      <td>${esc(row.category)}</td>
      <td>${Math.round(row.px)}, ${Math.round(row.py)}</td>
      <td>${row.match ? `${row.match.osm ? `<a href="${esc(row.match.osm)}" target="_blank" rel="noopener">${esc(row.match.name)}</a>` : esc(row.match.name)}<br><small>${row.match.lat.toFixed(5)}, ${row.match.lon.toFixed(5)} · ${esc(row.match.source)}</small>` : esc(row.error || '')}</td>
      <td>${row.residual != null ? `${row.residual.toFixed(1)} px` : ''}</td>
      <td>${esc(row.status)}</td></tr>`).join('');
  }
  const sel = r.rows.filter((x) => x.selected).length;
  $('summary', el).textContent = `Candidates (${r.rows.length}; ${sel} selected)`;
  const act = $('.actions', el);
  const ann = r.annotation;
  act.innerHTML = r.status === 'running' ? '' : `
    ${ann ? `<a class="btn primary" href="${esc(viewerUrl(ann))}" target="_blank" rel="noopener">Preview in Allmaps Viewer</a>` : ''}
    ${r.manifest.manifestId ? `<a class="btn" href="${esc(editorUrl(r.manifest.manifestId))}" target="_blank" rel="noopener">Open manifest in Allmaps Editor</a>` : ''}
    ${ann ? '<button class="btn" data-a="copy">Copy annotation</button><button class="btn" data-a="json">Download annotation</button><button class="btn" data-a="points">Download QGIS .points</button>' : ''}
    ${r.rows.length ? '<button class="btn" data-a="csv">Download candidates CSV</button><button class="btn" data-a="refit">Re-run fit</button>' : ''}
    ${ann ? `<p class="note">${sel} GCPs · polynomial order 1${r.fit && r.fit.rmse != null ? ` · RMSE ${r.fit.rmse.toFixed(1)} px` : ''}. Draft only: nothing has been saved to Allmaps.</p>` : ''}`;
  act.onclick = async (e) => {
    const a = e.target.dataset.a;
    if (!a) return;
    const base = fileBase(r);
    if (a === 'copy') { try { await navigator.clipboard.writeText(JSON.stringify(ann, null, 2)); e.target.textContent = 'Copied'; } catch { e.target.textContent = 'Copy failed'; } }
    if (a === 'json') download(`${base}.georef.json`, JSON.stringify(ann, null, 2), 'application/json');
    if (a === 'points') download(`${base}.points`, qgisPoints(r.gcps), 'text/plain');
    if (a === 'csv') download(`${base}.candidates.csv`, candidatesCsv(r.rows), 'text/csv');
    if (a === 'refit') { r.settings = readSettings(); fitAndSelect(r); }
  };
  drawPreview(r);
  updateBatchButtons();
}

function fileBase(r) {
  const t = (r.overview?.title || r.manifest.label || 'map').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return `${t || 'map'}-${r.index + 1}`;
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const imgCache = new Map();
function drawPreview(r) {
  if (!r.el || !r.previewUrl) return;
  const cv = $('canvas', r.el);
  let img = imgCache.get(r.previewUrl);
  if (!img) {
    img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => drawPreview(r);
    // If the image server sends no CORS headers, load it plainly: drawing still works.
    img.onerror = () => { if (img.crossOrigin) { img.crossOrigin = null; img.removeAttribute('crossorigin'); img.src = r.previewUrl + (r.previewUrl.includes('?') ? '&' : '?') + 'nocors'; } };
    img.src = r.previewUrl;
    imgCache.set(r.previewUrl, img);
  }
  if (!img.complete || !img.naturalWidth) return;
  cv.width = img.naturalWidth; cv.height = img.naturalHeight;
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const k = img.naturalWidth / r.width;
  const colour = { selected: '#12a150', inlier: '#e0a100', outlier: '#d33a2c' };
  const rad = Math.max(4, cv.width / 220);
  for (const row of r.rows) {
    ctx.beginPath();
    ctx.arc(row.px * k, row.py * k, row.selected ? rad * 1.5 : rad, 0, Math.PI * 2);
    ctx.fillStyle = colour[row.selected ? 'selected' : row.status] || 'rgba(120,120,120,.75)';
    ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(1, rad / 3);
    ctx.fill(); ctx.stroke();
  }
}

function updateBatchButtons() {
  const ready = results.filter((r) => r.annotation);
  $('#batch').hidden = !ready.length;
  $('#batchCount').textContent = `${ready.length} draft annotation${ready.length === 1 ? '' : 's'} ready`;
}

function downloadAll() {
  const byManifest = new Map();
  for (const r of results.filter((x) => x.annotation)) {
    const k = r.manifest.manifestId || r.service.id;
    if (!byManifest.has(k)) byManifest.set(k, []);
    byManifest.get(k).push(r.annotation);
  }
  const all = [...byManifest.values()].flat();
  download('georeference-drafts.json', JSON.stringify(annotationPage(all), null, 2), 'application/json');
}

// ---------- wire up ----------

{
  loadSettings();
  $('#apiKey').addEventListener('change', saveKey);
  $('#remember').addEventListener('change', saveKey);
  $('#forget').addEventListener('click', () => { store.del(KEY_STORE); $('#apiKey').value = ''; keyStatus('Key removed from this browser.'); });
  $('#check').addEventListener('click', async () => {
    const k = $('#apiKey').value.trim(); const s = readSettings();
    if (!k) { keyStatus('Enter your Gemini API key first.'); return; }
    saveKey(); keyStatus('Checking…');
    try { const m = await geminiCheck(fetch, k, s.model); keyStatus(`Key works. Model: ${m.displayName || m.name}${m.inputTokenLimit ? `, ${m.inputTokenLimit.toLocaleString()} input tokens` : ''}.`); }
    catch (e) { keyStatus(`Check failed: ${e.message}`); }
  });
  $('#form').addEventListener('submit', (e) => { e.preventDefault(); runAll(); });
  $('#stop').addEventListener('click', () => { stopRequested = true; });
  $('#all').addEventListener('click', downloadAll);
  $('#clearCache').addEventListener('click', () => { geoCache.clear(); store.del(CACHE_STORE); $('#clearCache').textContent = 'Cache cleared'; });
}
