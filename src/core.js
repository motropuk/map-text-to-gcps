// Core pipeline logic: no DOM access. Shared by the browser app and the Node tests.
// All network calls go through an injected `fetchFn` so tests can mock them.

export const DEFAULTS = {
  model: 'gemini-4-hydrogen',
  thinkingLevel: 'MEDIUM',
  tileSourcePx: 3000,     // max source pixels per tile side before the image is split
  tileOverlap: 0.12,      // fraction of overlap between neighbouring tiles
  tileRequestPx: 2048,    // longest side of each image sent to Gemini
  ransacThresholdPct: 2.5, // inlier threshold, % of image diagonal
  ransacIterations: 3000,
  minInliers: 4,
  maxGcps: 20,
  maxCanvases: 10,
  geocodeCategories: ['settlement', 'building', 'landmark', 'natural_feature'],
  useIntersections: true,
  nominatimEmail: '',
  geonamesUser: ''
};

export const CATEGORIES = ['settlement', 'building', 'landmark', 'natural_feature', 'water', 'street', 'railway', 'region', 'other'];

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

// ---------- small utilities ----------

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function asArray(v) { return v == null ? [] : Array.isArray(v) ? v : [v]; }

export function labelText(label) {
  if (label == null) return '';
  if (typeof label === 'string') return label;
  if (Array.isArray(label)) return label.map(labelText).filter(Boolean).join(' ');
  if (typeof label === 'object') {
    if ('@value' in label) return String(label['@value']);
    const langs = Object.keys(label);
    const pick = label.en || label.none || label[langs[0]];
    return asArray(pick).join(' ');
  }
  return String(label);
}

export function normText(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function idOf(o) { return o && (o.id || o['@id']); }
function typeOf(o) { return o && (o.type || o['@type']); }

// ---------- IIIF parsing ----------

// Returns { kind: 'manifest'|'collection'|'image', ... }
export function classifyIiif(json) {
  const t = asArray(typeOf(json)).join(' ');
  const ctx = asArray(json['@context']).join(' ');
  if (/Collection/.test(t)) return 'collection';
  if (/Manifest/.test(t)) return 'manifest';
  if (/ImageService/.test(t) || json.protocol === 'http://iiif.io/api/image' || /iiif\.io\/api\/image/.test(ctx)) return 'image';
  return 'unknown';
}

export function collectionMembers(json) {
  const out = [];
  for (const m of asArray(json.manifests)) out.push(idOf(m));
  for (const m of asArray(json.items)) if (/Manifest/.test(typeOf(m))) out.push(idOf(m));
  return out.filter(Boolean);
}

function serviceFrom(resource) {
  if (!resource) return null;
  const services = asArray(resource.service);
  for (const s of services) {
    const t = asArray(typeOf(s)).join(' ');
    const p = asArray(s.profile).join(' ');
    const ctx = asArray(s['@context']).join(' ');
    if (/ImageService/.test(t) || /iiif\.io\/api\/image/.test(p + ' ' + ctx) || /level[012]/.test(p)) {
      let type = 'ImageService2';
      if (/ImageService3/.test(t) || /image\/3/.test(ctx)) type = 'ImageService3';
      else if (/ImageService1/.test(t) || /image\/1/.test(ctx)) type = 'ImageService1';
      return { id: String(idOf(s)).replace(/\/info\.json$/, '').replace(/\/$/, ''), type };
    }
  }
  return null;
}

// Extracts one entry per canvas that has an image service.
export function parseManifest(json) {
  const manifestId = idOf(json);
  const manifestLabel = labelText(json.label);
  const canvases = [];
  const v2canvases = json.sequences ? asArray(json.sequences[0] && json.sequences[0].canvases) : [];
  for (const c of v2canvases) {
    const img = asArray(c.images)[0];
    const res = img && img.resource;
    const res0 = res && /Choice/.test(typeOf(res)) ? asArray(res.default || res.item)[0] : res;
    const svc = serviceFrom(res0);
    if (svc) canvases.push({ canvasId: idOf(c), label: labelText(c.label), width: c.width, height: c.height, service: svc });
  }
  for (const c of asArray(json.items)) {
    if (!/Canvas/.test(typeOf(c))) continue;
    const page = asArray(c.items)[0];
    const anno = page && asArray(page.items)[0];
    let body = anno && anno.body;
    if (Array.isArray(body)) body = body[0];
    if (body && /Choice/.test(typeOf(body))) body = asArray(body.items)[0];
    const svc = serviceFrom(body);
    if (svc) canvases.push({ canvasId: idOf(c), label: labelText(c.label), width: c.width, height: c.height, service: svc });
  }
  return { manifestId, label: manifestLabel, canvases, metadata: json.metadata || [] };
}

export function parseInfo(info, fallbackType) {
  const ctx = asArray(info['@context']).join(' ');
  const t = asArray(typeOf(info)).join(' ');
  let type = fallbackType || 'ImageService2';
  if (/ImageService3/.test(t) || /image\/3/.test(ctx)) type = 'ImageService3';
  else if (/image\/2/.test(ctx) || /ImageService2/.test(t)) type = 'ImageService2';
  const profile = asArray(info.profile).map((p) => (typeof p === 'string' ? p : '')).join(' ');
  const level0 = /level0/.test(profile);
  return { id: String(idOf(info)).replace(/\/$/, ''), type, width: info.width, height: info.height, level0 };
}

export function regionUrl(service, x, y, w, h, maxPx) {
  const size = `!${maxPx},${maxPx}`;
  return `${service.id}/${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}/${size}/0/default.jpg`;
}

export function fullUrl(service, maxPx) {
  return `${service.id}/full/!${maxPx},${maxPx}/0/default.jpg`;
}

// Split the image into overlapping tiles in source-pixel space.
export function makeTiles(width, height, tileSourcePx, overlap) {
  const nx = Math.max(1, Math.ceil(width / tileSourcePx));
  const ny = Math.max(1, Math.ceil(height / tileSourcePx));
  const tw = width / nx, th = height / ny;
  const ox = nx > 1 ? tw * overlap : 0, oy = ny > 1 ? th * overlap : 0;
  const tiles = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const x0 = Math.max(0, i * tw - ox), y0 = Math.max(0, j * th - oy);
      const x1 = Math.min(width, (i + 1) * tw + ox), y1 = Math.min(height, (j + 1) * th + oy);
      tiles.push({ x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0), i, j });
    }
  }
  return tiles;
}

// ---------- Gemini ----------

export const OVERVIEW_SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_map: { type: 'BOOLEAN' },
    title: { type: 'STRING' },
    date: { type: 'STRING' },
    area: { type: 'STRING', description: 'Present-day place name of the area shown, specific enough to geocode, e.g. "New Haven, Connecticut, USA"' },
    bbox_guess: {
      type: 'OBJECT',
      properties: { west: { type: 'NUMBER' }, south: { type: 'NUMBER' }, east: { type: 'NUMBER' }, north: { type: 'NUMBER' } }
    },
    map_type: { type: 'STRING', description: 'e.g. city plan, county map, insurance map, nautical chart' },
    notes: { type: 'STRING' }
  },
  required: ['is_map', 'area']
};

export const LABELS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    labels: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          text: { type: 'STRING' },
          modern_name: { type: 'STRING' },
          category: { type: 'STRING', enum: CATEGORIES },
          box_2d: { type: 'ARRAY', items: { type: 'NUMBER' } },
          anchor: { type: 'ARRAY', items: { type: 'NUMBER' } },
          anchor_is_symbol: { type: 'BOOLEAN' },
          confidence: { type: 'NUMBER' }
        },
        required: ['text', 'category', 'anchor']
      }
    },
    intersections: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          street_a: { type: 'STRING' },
          street_b: { type: 'STRING' },
          point: { type: 'ARRAY', items: { type: 'NUMBER' } }
        },
        required: ['street_a', 'street_b', 'point']
      }
    }
  },
  required: ['labels']
};

export function overviewPrompt(manifestLabel, hint) {
  return [
    'This image is a digitised item from a library collection, probably a historical map.',
    manifestLabel ? `Catalogue title: "${manifestLabel}".` : '',
    hint ? `The user says it shows: "${hint}".` : '',
    'Read the title block and the map itself. Report whether it is a map, its title and date as printed,',
    'the present-day name of the area shown (specific enough for a geocoder, including state or country),',
    'and your best estimate of its geographic bounding box in WGS84 decimal degrees.',
    'Answer in JSON matching the schema.'
  ].filter(Boolean).join(' ');
}

export function labelsPrompt(ctx, tile, width, height) {
  return [
    `You are reading one tile of a scanned historical map${ctx.title ? ` titled "${ctx.title}"` : ''}${ctx.area ? `, showing ${ctx.area}` : ''}.`,
    `The tile covers source pixels x ${tile.x}-${tile.x + tile.w} and y ${tile.y}-${tile.y + tile.h} of a ${width} x ${height} image.`,
    'Transcribe every text label printed on the map face. Skip the title block, legend, scale bar, borders, graticule numbers, publisher imprint and library stamps.',
    'For each label return:',
    '- text: exactly as printed;',
    '- modern_name: the most likely present-day name to search in a gazetteer, abbreviations expanded (e.g. "Chapel St." becomes "Chapel Street", "Ch." becomes "Church"); leave empty if you cannot tell;',
    `- category: one of ${CATEGORIES.join(', ')};`,
    '- box_2d: [ymin, xmin, ymax, xmax] of the lettering, normalised 0-1000 to this tile;',
    '- anchor: [y, x] normalised 0-1000 to this tile, placed on the exact feature the label names: the town dot or circle, the building footprint, the church cross, the summit triangle. If there is no symbol, use the centre of the lettering;',
    '- anchor_is_symbol: true only if the anchor sits on a symbol separate from the lettering;',
    '- confidence: 0-1, your confidence in the transcription.',
    'Also list intersections: points where two streets or roads that are both named on this map visibly cross inside this tile. Give street_a and street_b as present-day full names and point as [y, x] normalised 0-1000 to this tile, placed at the centre of the crossing.',
    'Be precise with coordinates. Return JSON matching the schema.'
  ].join('\n');
}

export async function blobToBase64(blob) {
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1]);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  }
  const buf = Buffer.from(await blob.arrayBuffer());
  return buf.toString('base64');
}

export async function geminiCheck(fetchFn, apiKey, model) {
  const res = await fetchFn(`${GEMINI_BASE}/models/${encodeURIComponent(model)}`, { headers: { 'x-goog-api-key': apiKey } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body.error && body.error.message) || `HTTP ${res.status}`);
  return body;
}

// Sends one image + prompt, returns parsed JSON. Retries on 429/5xx; on 400 drops optional config once.
export async function geminiJson(fetchFn, { apiKey, model, thinkingLevel, imageB64, mimeType = 'image/jpeg', prompt, schema, log = () => {} }) {
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  let lean = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const generationConfig = { responseMimeType: 'application/json', responseSchema: schema };
    if (!lean) {
      if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
      generationConfig.mediaResolution = 'MEDIA_RESOLUTION_HIGH';
    }
    const body = {
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mimeType, data: imageB64 } }, { text: prompt }] }],
      generationConfig
    };
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body)
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      const cand = json.candidates && json.candidates[0];
      const parts = (cand && cand.content && cand.content.parts) || [];
      const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
      if (!text) throw new Error(`Gemini returned no text (finishReason: ${cand && cand.finishReason})`);
      return { data: JSON.parse(text), usage: json.usageMetadata || {} };
    }
    const msg = (json.error && json.error.message) || `HTTP ${res.status}`;
    if (res.status === 400 && !lean) { log(`Gemini rejected optional settings (${msg}); retrying with defaults.`); lean = true; continue; }
    if (res.status === 429 || res.status >= 500) { const wait = 2000 * 2 ** attempt; log(`Gemini ${res.status}; waiting ${wait / 1000}s.`); await sleep(wait); continue; }
    throw new Error(`Gemini: ${msg}`);
  }
  throw new Error('Gemini: too many retries');
}

// Converts tile-normalised [y, x] to source pixels.
export function tileToSource(tile, yx) {
  const [y, x] = yx;
  return [tile.x + (x / 1000) * tile.w, tile.y + (y / 1000) * tile.h];
}

export function mergeLabels(perTile, width, height) {
  const diag = Math.hypot(width, height);
  const out = [];
  for (const { tile, data } of perTile) {
    for (const l of asArray(data.labels)) {
      if (!Array.isArray(l.anchor) || l.anchor.length < 2) continue;
      const [px, py] = tileToSource(tile, l.anchor);
      let box = null;
      if (Array.isArray(l.box_2d) && l.box_2d.length === 4) {
        const [a, b] = tileToSource(tile, [l.box_2d[0], l.box_2d[1]]);
        const [c, d] = tileToSource(tile, [l.box_2d[2], l.box_2d[3]]);
        box = [a, b, c, d]; // x0, y0, x1, y1
      }
      const key = normText(l.text);
      if (!key) continue;
      const dup = out.find((o) => o.kind === 'label' && o.key === key && Math.hypot(o.px - px, o.py - py) < diag * 0.02);
      if (dup) continue;
      out.push({ kind: 'label', key, text: l.text, modern: l.modern_name || '', category: l.category, px, py, box, symbol: !!l.anchor_is_symbol, confidence: l.confidence ?? null });
    }
    for (const it of asArray(data.intersections)) {
      if (!Array.isArray(it.point) || !it.street_a || !it.street_b) continue;
      const [px, py] = tileToSource(tile, it.point);
      const key = [normText(it.street_a), normText(it.street_b)].sort().join(' & ');
      const dup = out.find((o) => o.kind === 'intersection' && o.key === key && Math.hypot(o.px - px, o.py - py) < diag * 0.02);
      if (dup) continue;
      out.push({ kind: 'intersection', key, text: `${it.street_a} & ${it.street_b}`, streets: [it.street_a, it.street_b], category: 'intersection', px, py, symbol: true, confidence: null });
    }
  }
  return out;
}

// ---------- geocoding ----------

export function expandBbox(b, frac) {
  const dx = (b.east - b.west) * frac, dy = (b.north - b.south) * frac;
  return { west: Math.max(-180, b.west - dx), south: Math.max(-85, b.south - dy), east: Math.min(180, b.east + dx), north: Math.min(85, b.north + dy) };
}

export function validBbox(b) {
  return b && [b.west, b.south, b.east, b.north].every((v) => typeof v === 'number' && isFinite(v)) && b.east > b.west && b.north > b.south;
}

export function makeThrottle(ms) {
  let last = 0;
  let chain = Promise.resolve();
  return (fn) => {
    const run = chain.then(async () => {
      const wait = last + ms - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      return fn();
    });
    chain = run.catch(() => {});
    return run;
  };
}

const nominatimThrottle = makeThrottle(1100);
const overpassThrottle = makeThrottle(1500);

export async function nominatimSearch(fetchFn, q, { bbox, email, limit = 3, cache } = {}) {
  const p = new URLSearchParams({ q, format: 'jsonv2', limit: String(limit), 'accept-language': 'en' });
  if (bbox) { p.set('viewbox', `${bbox.west},${bbox.north},${bbox.east},${bbox.south}`); p.set('bounded', '1'); }
  if (email) p.set('email', email);
  const url = `https://nominatim.openstreetmap.org/search?${p}`;
  if (cache && cache.has(url)) return cache.get(url);
  const res = await nominatimThrottle(() => fetchFn(url));
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
  const rows = await res.json();
  const out = rows.map((r) => ({
    lon: +r.lon, lat: +r.lat, name: r.display_name, source: 'nominatim', cls: `${r.category || r.class}/${r.type}`,
    bbox: r.boundingbox ? { south: +r.boundingbox[0], north: +r.boundingbox[1], west: +r.boundingbox[2], east: +r.boundingbox[3] } : null,
    osm: r.osm_type && r.osm_id ? `https://www.openstreetmap.org/${r.osm_type}/${r.osm_id}` : null
  }));
  if (cache) cache.set(url, out);
  return out;
}

export async function geonamesSearch(fetchFn, q, { bbox, user, limit = 3, cache } = {}) {
  if (!user) return [];
  const p = new URLSearchParams({ q, maxRows: String(limit), username: user, style: 'MEDIUM' });
  if (bbox) { p.set('north', bbox.north); p.set('south', bbox.south); p.set('east', bbox.east); p.set('west', bbox.west); }
  const url = `https://secure.geonames.org/searchJSON?${p}`;
  if (cache && cache.has(url)) return cache.get(url);
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`GeoNames HTTP ${res.status}`);
  const json = await res.json();
  if (json.status) throw new Error(`GeoNames: ${json.status.message}`);
  const out = asArray(json.geonames).map((g) => ({ lon: +g.lng, lat: +g.lat, name: [g.name, g.adminName1, g.countryName].filter(Boolean).join(', '), source: 'geonames', cls: g.fcode, osm: `https://www.geonames.org/${g.geonameId}` }));
  if (cache) cache.set(url, out);
  return out;
}

const STREET_SUFFIX = /\b(street|st|avenue|ave|av|road|rd|lane|ln|place|pl|court|ct|boulevard|blvd|drive|dr|terrace|ter|way|alley|square|sq|turnpike|tpke|highway|hwy|row|parkway|pkwy)\.?$/i;

export function streetBase(name) {
  return String(name || '').trim().replace(STREET_SUFFIX, '').trim();
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&'); }

export function overpassIntersectionQuery(a, b, bbox) {
  const ra = `^${escapeRe(streetBase(a))}( |$)`, rb = `^${escapeRe(streetBase(b))}( |$)`;
  const bb = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
  return `[out:json][timeout:25];way["highway"]["name"~"${ra}",i](${bb})->.a;way["highway"]["name"~"${rb}",i](${bb})->.b;node(w.a)(w.b);out;`;
}

export async function overpassIntersection(fetchFn, a, b, bbox, cache) {
  if (!streetBase(a) || !streetBase(b) || normText(streetBase(a)) === normText(streetBase(b))) return [];
  const q = overpassIntersectionQuery(a, b, bbox);
  if (cache && cache.has(q)) return cache.get(q);
  const res = await overpassThrottle(() => fetchFn('https://overpass-api.de/api/interpreter', { method: 'POST', body: new URLSearchParams({ data: q }) }));
  if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
  const json = await res.json();
  const nodes = asArray(json.elements).filter((e) => e.type === 'node');
  let out = [];
  if (nodes.length) {
    // Group nodes closer than ~80 m (dual carriageways, offsets); keep each group's centroid.
    const groups = [];
    for (const n of nodes) {
      const g = groups.find((g) => haversine(g[0].lat, g[0].lon, n.lat, n.lon) < 80);
      if (g) g.push(n); else groups.push([n]);
    }
    out = groups.map((g) => ({
      lat: g.reduce((s, n) => s + n.lat, 0) / g.length,
      lon: g.reduce((s, n) => s + n.lon, 0) / g.length,
      name: `${a} & ${b}`, source: 'overpass', cls: 'intersection',
      osm: `https://www.openstreetmap.org/node/${g[0].id}`
    }));
  }
  if (cache) cache.set(q, out);
  return out;
}

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371008.8, r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// ---------- geometry: Web Mercator + affine RANSAC ----------

const R_MERC = 6378137;
export function merc(lon, lat) {
  const r = Math.PI / 180;
  return [R_MERC * lon * r, R_MERC * Math.log(Math.tan(Math.PI / 4 + (lat * r) / 2))];
}

function solve3(A, b) {
  // Gaussian elimination with partial pivoting for a 3x3 system.
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k];
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

// Least-squares affine from geo (mercator, normalised) to pixel. pts: [{X, Y, px, py}]
export function fitAffine(pts, norm) {
  const n = pts.length;
  if (n < 3) return null;
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bx = [0, 0, 0], by = [0, 0, 0];
  for (const p of pts) {
    const u = (p.X - norm.mx) / norm.s, v = (p.Y - norm.my) / norm.s;
    const row = [u, v, 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) S[i][j] += row[i] * row[j];
      bx[i] += row[i] * p.px; by[i] += row[i] * p.py;
    }
  }
  const ax = solve3(S, bx), ay = solve3(S, by);
  if (!ax || !ay) return null;
  return { ax, ay, norm };
}

export function applyAffine(t, X, Y) {
  const u = (X - t.norm.mx) / t.norm.s, v = (Y - t.norm.my) / t.norm.s;
  return [t.ax[0] * u + t.ax[1] * v + t.ax[2], t.ay[0] * u + t.ay[1] * v + t.ay[2]];
}

// Plausibility: not mirrored (pixel y grows down while northing grows up) and not wildly anisotropic.
export function plausible(t) {
  const a = t.ax[0], b = t.ax[1], c = t.ay[0], d = t.ay[1];
  const det = a * d - b * c;
  if (!(det < 0)) return false;
  const s1 = Math.hypot(a, c), s2 = Math.hypot(b, d);
  if (!s1 || !s2) return false;
  const ratio = Math.max(s1, s2) / Math.min(s1, s2);
  return ratio < 3;
}

function triArea(a, b, c) { return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2; }

// candidates: [{ id, px, py, options: [{lon, lat, ...}] }]
// Returns { transform, inliers: [{id, optionIndex, residual}], rmse } or null.
export function ransacAffine(candidates, { width, height, thresholdPct, iterations, minInliers, rng = Math.random }) {
  const usable = candidates.filter((c) => c.options && c.options.length);
  if (usable.length < 3) return null;
  for (const c of usable) for (const o of c.options) [o.X, o.Y] = merc(o.lon, o.lat);
  const allXY = usable.flatMap((c) => c.options.map((o) => [o.X, o.Y]));
  const mx = allXY.reduce((s, p) => s + p[0], 0) / allXY.length;
  const my = allXY.reduce((s, p) => s + p[1], 0) / allXY.length;
  const s = Math.max(1, Math.sqrt(allXY.reduce((acc, p) => acc + (p[0] - mx) ** 2 + (p[1] - my) ** 2, 0) / allXY.length));
  const norm = { mx, my, s };
  const diag = Math.hypot(width, height);
  const thr = (thresholdPct / 100) * diag;
  const minPixArea = (diag * diag) * 0.001;

  const score = (t) => {
    let count = 0, sum = 0;
    const picks = [];
    for (const c of usable) {
      let best = Infinity, bi = -1;
      c.options.forEach((o, i) => {
        const [x, y] = applyAffine(t, o.X, o.Y);
        const r = Math.hypot(x - c.px, y - c.py);
        if (r < best) { best = r; bi = i; }
      });
      if (best < thr) { count++; sum += best; picks.push({ id: c.id, optionIndex: bi, residual: best }); }
    }
    return { count, sum, picks };
  };

  let best = null;
  for (let it = 0; it < iterations; it++) {
    const idx = new Set();
    while (idx.size < 3) idx.add(Math.floor(rng() * usable.length));
    const sample = [...idx].map((i) => {
      const c = usable[i];
      const o = c.options[Math.floor(rng() * c.options.length)];
      return { X: o.X, Y: o.Y, px: c.px, py: c.py };
    });
    if (triArea(...sample.map((p) => [p.px, p.py])) < minPixArea) continue;
    const t = fitAffine(sample, norm);
    if (!t || !plausible(t)) continue;
    const sc = score(t);
    if (!best || sc.count > best.count || (sc.count === best.count && sc.sum < best.sum)) best = { ...sc, t };
  }
  if (!best || best.count < Math.max(3, minInliers)) return best ? { transform: null, inliers: best.picks, rmse: null, failed: true } : null;

  // Refine with all inliers, re-score, twice.
  let t = best.t, picks = best.picks;
  for (let k = 0; k < 2; k++) {
    const pts = picks.map((p) => {
      const c = usable.find((u) => u.id === p.id);
      const o = c.options[p.optionIndex];
      return { X: o.X, Y: o.Y, px: c.px, py: c.py };
    });
    const t2 = fitAffine(pts, norm);
    if (!t2 || !plausible(t2)) break;
    const sc = score(t2);
    if (sc.count < picks.length * 0.8) break;
    t = t2; picks = sc.picks;
  }
  const rmse = Math.sqrt(picks.reduce((acc, p) => acc + p.residual ** 2, 0) / picks.length);
  return { transform: t, inliers: picks, rmse, failed: false };
}

// Approximate ground metres per source pixel at the map centre.
export function metresPerPixel(t, width, height, centreLat) {
  // Invert the 2x2 linear part: pixel -> normalised mercator.
  const a = t.ax[0], b = t.ax[1], c = t.ay[0], d = t.ay[1];
  const det = a * d - b * c;
  const inv = [d / det, -b / det, -c / det, a / det];
  const sx = Math.hypot(inv[0], inv[2]) * t.norm.s, sy = Math.hypot(inv[1], inv[3]) * t.norm.s;
  return ((sx + sy) / 2) * Math.cos((centreLat * Math.PI) / 180);
}

// Pick up to `max` points, spread over the image (farthest-point sampling, starting from the best residual).
export function spreadSelect(points, max) {
  if (points.length <= max) return points.slice();
  const rest = points.slice().sort((a, b) => a.residual - b.residual);
  const chosen = [rest.shift()];
  while (chosen.length < max && rest.length) {
    let bi = 0, bd = -1;
    rest.forEach((p, i) => {
      const d = Math.min(...chosen.map((c) => Math.hypot(c.px - p.px, c.py - p.py)));
      // Prefer far-away points, lightly penalising large residuals.
      const score = d / (1 + p.residual / 50);
      if (score > bd) { bd = score; bi = i; }
    });
    chosen.push(rest.splice(bi, 1)[0]);
  }
  return chosen;
}

// ---------- outputs ----------

export function buildAnnotation({ service, width, height, canvasId, manifestId, gcps, mask, transformation }) {
  const poly = (mask && mask.length >= 3 ? mask : [[0, 0], [width, 0], [width, height], [0, height]])
    .map((p) => p.map((v) => Math.round(v)).join(',')).join(' ');
  const source = { id: service.id, type: service.type, height, width };
  if (canvasId) {
    source.partOf = [{ id: canvasId, type: 'Canvas', partOf: manifestId ? [{ id: manifestId, type: 'Manifest' }] : undefined }];
  }
  return {
    type: 'Annotation',
    '@context': ['http://iiif.io/api/extension/georef/1/context.json', 'http://iiif.io/api/presentation/3/context.json'],
    motivation: 'georeferencing',
    created: new Date().toISOString(),
    target: {
      type: 'SpecificResource',
      source,
      selector: { type: 'SvgSelector', value: `<svg width="${width}" height="${height}"><polygon points="${poly}" /></svg>` }
    },
    body: {
      type: 'FeatureCollection',
      transformation: transformation || { type: 'polynomial', options: { order: 1 } },
      features: gcps.map((g) => ({
        type: 'Feature',
        properties: { resourceCoords: [Math.round(g.px), Math.round(g.py)] },
        geometry: { type: 'Point', coordinates: [round6(g.lon), round6(g.lat)] }
      }))
    }
  };
}

export function annotationPage(annotations) {
  return { type: 'AnnotationPage', '@context': 'http://www.w3.org/ns/anno.jsonld', items: annotations };
}

function round6(v) { return Math.round(v * 1e6) / 1e6; }

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function candidatesCsv(rows) {
  const head = ['selected', 'status', 'kind', 'category', 'text', 'modern_name', 'pixel_x', 'pixel_y', 'lon', 'lat', 'residual_px', 'matched_name', 'source', 'link'];
  const lines = [head.join(',')];
  for (const r of rows) {
    lines.push([r.selected ? 1 : 0, r.status, r.kind, r.category, r.text, r.modern, Math.round(r.px), Math.round(r.py),
      r.match ? round6(r.match.lon) : '', r.match ? round6(r.match.lat) : '', r.residual != null ? r.residual.toFixed(1) : '',
      r.match ? r.match.name : '', r.match ? r.match.source : '', r.match ? r.match.osm || '' : ''].map(csvCell).join(','));
  }
  return lines.join('\n');
}

// QGIS georeferencer .points file (source y is negative in QGIS convention).
export function qgisPoints(gcps) {
  const lines = ['#CRS: GEOGCRS["WGS 84",DATUM["World Geodetic System 1984",ELLIPSOID["WGS 84",6378137,298.257223563]],CS[ellipsoidal,2],AXIS["latitude",north],AXIS["longitude",east],UNIT["degree",0.0174532925199433],ID["EPSG",4326]]', 'mapX,mapY,sourceX,sourceY,enable,dX,dY,residual'];
  for (const g of gcps) lines.push([round6(g.lon), round6(g.lat), Math.round(g.px), -Math.round(g.py), 1, 0, 0, 0].join(','));
  return lines.join('\n');
}

export function viewerUrl(annotation) {
  return `https://viewer.allmaps.org/#data=${encodeURIComponent(JSON.stringify(annotation))}`;
}

export function editorUrl(manifestId) {
  return `https://editor.allmaps.org/images?url=${encodeURIComponent(manifestId)}`;
}
