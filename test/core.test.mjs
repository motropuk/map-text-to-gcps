// Run: node --test test/   (set ALLMAPS_ANNOTATION to the @allmaps/annotation entry to validate output)
import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../src/core.js';

function seeded(seed) { return () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; }; }

// A synthetic 8000 x 6000 map of central New Haven, rotated 12 degrees.
const W = 8000, H = 6000;
const centre = C.merc(-72.925, 41.308);
const ang = (12 * Math.PI) / 180, scale = 0.9; // pixels per mercator metre
function geoToPix(lon, lat) {
  const [X, Y] = C.merc(lon, lat);
  const dx = X - centre[0], dy = Y - centre[1];
  const u = dx * Math.cos(ang) - dy * Math.sin(ang), v = dx * Math.sin(ang) + dy * Math.cos(ang);
  return [W / 2 + u * scale, H / 2 - v * scale];
}

function synthCandidates(rng) {
  const cands = [];
  for (let i = 0; i < 30; i++) {
    const lon = -72.925 + (rng() - 0.5) * 0.05, lat = 41.308 + (rng() - 0.5) * 0.035;
    const [px, py] = geoToPix(lon, lat);
    if (px < 0 || py < 0 || px > W || py > H) continue;
    const noise = () => (rng() - 0.5) * 40;
    const options = [{ lon, lat }];
    if (rng() < 0.3) options.unshift({ lon: lon + 0.03, lat: lat - 0.02 }); // wrong first hit
    cands.push({ id: cands.length, px: px + noise(), py: py + noise(), options, truth: true });
  }
  for (let i = 0; i < 10; i++) { // pure outliers
    cands.push({ id: cands.length, px: rng() * W, py: rng() * H, options: [{ lon: -72.9 + rng() * 0.1, lat: 41.25 + rng() * 0.1 }], truth: false });
  }
  return cands;
}

test('RANSAC recovers the transform and rejects outliers', () => {
  const rng = seeded(42);
  const cands = synthCandidates(rng);
  const fit = C.ransacAffine(cands, { width: W, height: H, thresholdPct: 2.5, iterations: 3000, minInliers: 4, rng });
  assert.ok(fit && !fit.failed, 'fit found');
  const inIds = new Set(fit.inliers.map((p) => p.id));
  const truths = cands.filter((c) => c.truth);
  const recall = truths.filter((c) => inIds.has(c.id)).length / truths.length;
  const falsePos = cands.filter((c) => !c.truth && inIds.has(c.id)).length;
  assert.ok(recall > 0.9, `recall ${recall}`);
  assert.ok(falsePos <= 1, `false positives ${falsePos}`);
  for (const p of fit.inliers) {
    const c = cands[p.id];
    if (c.truth) assert.equal(c.options[p.optionIndex].lat, c.options[c.options.length - 1].lat, 'picked the correct geocode option');
  }
  assert.ok(fit.rmse < 40, `rmse ${fit.rmse}`);
  const mpp = C.metresPerPixel(fit.transform, W, H, 41.308);
  const expected = Math.cos((41.308 * Math.PI) / 180) / scale;
  assert.ok(Math.abs(mpp - expected) / expected < 0.05, `mpp ${mpp} vs ${expected}`);
});

test('mirrored or degenerate solutions are rejected', () => {
  const norm = { mx: 0, my: 0, s: 1 };
  assert.equal(C.plausible({ ax: [1, 0, 0], ay: [0, -1, 0], norm }), true);
  assert.equal(C.plausible({ ax: [1, 0, 0], ay: [0, 1, 0], norm }), false); // mirrored
  assert.equal(C.plausible({ ax: [10, 0, 0], ay: [0, -1, 0], norm }), false); // 10:1 stretch
});

test('too few agreeing points reports failure', () => {
  const rng = seeded(7);
  const cands = Array.from({ length: 8 }, (_, i) => ({ id: i, px: rng() * W, py: rng() * H, options: [{ lon: -72.9 + rng() * 0.1, lat: 41.25 + rng() * 0.1 }] }));
  const fit = C.ransacAffine(cands, { width: W, height: H, thresholdPct: 1, iterations: 500, minInliers: 6, rng });
  assert.ok(!fit || fit.failed);
});

test('spreadSelect keeps the requested number, spread out', () => {
  const pts = Array.from({ length: 50 }, (_, i) => ({ px: (i % 10) * 100, py: Math.floor(i / 10) * 100, residual: i % 7 }));
  const sel = C.spreadSelect(pts, 8);
  assert.equal(sel.length, 8);
  const xs = sel.map((p) => p.px);
  assert.ok(Math.max(...xs) - Math.min(...xs) >= 800);
});

test('tiles cover the image with overlap', () => {
  const tiles = C.makeTiles(9000, 5000, 3000, 0.12);
  assert.equal(tiles.length, 3 * 2);
  assert.equal(Math.min(...tiles.map((t) => t.x)), 0);
  assert.equal(Math.max(...tiles.map((t) => t.x + t.w)), 9000);
  assert.equal(Math.max(...tiles.map((t) => t.y + t.h)), 5000);
  assert.ok(tiles[1].x < tiles[0].x + tiles[0].w, 'overlap');
  assert.equal(C.makeTiles(2000, 1500, 3000, 0.12).length, 1);
});

test('label merge converts tile coordinates and drops overlap duplicates', () => {
  const t1 = { x: 0, y: 0, w: 1000, h: 1000 }, t2 = { x: 900, y: 0, w: 1000, h: 1000 };
  const merged = C.mergeLabels([
    { tile: t1, data: { labels: [{ text: 'Yale College', category: 'building', anchor: [500, 950] }], intersections: [{ street_a: 'Chapel Street', street_b: 'College Street', point: [100, 100] }] } },
    { tile: t2, data: { labels: [{ text: 'YALE COLLEGE', category: 'building', anchor: [502, 52] }] } }
  ], 1900, 1000);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].px, 950); assert.deepEqual(merged[0].py, 500);
  assert.equal(merged[1].kind, 'intersection');
});

test('IIIF v2 and v3 manifests parse to canvases with image services', () => {
  const v2 = {
    '@context': 'http://iiif.io/api/presentation/2/context.json', '@id': 'https://ex.org/m2', '@type': 'sc:Manifest', label: 'Plan of New Haven',
    sequences: [{ canvases: [{ '@id': 'https://ex.org/c1', '@type': 'sc:Canvas', label: 'p1', width: 100, height: 80,
      images: [{ resource: { '@id': 'https://img/x/full/full/0/default.jpg', service: { '@context': 'http://iiif.io/api/image/2/context.json', '@id': 'https://img/x', profile: 'http://iiif.io/api/image/2/level2.json' } } }] }] }]
  };
  const v3 = {
    '@context': 'http://iiif.io/api/presentation/3/context.json', id: 'https://ex.org/m3', type: 'Manifest', label: { en: ['Map of Connecticut'] },
    items: [{ id: 'https://ex.org/c3', type: 'Canvas', width: 100, height: 80, label: { none: ['1'] },
      items: [{ type: 'AnnotationPage', items: [{ type: 'Annotation', body: { id: 'https://img/y/full/max/0/default.jpg', type: 'Image', service: [{ id: 'https://img/y/', type: 'ImageService3', profile: 'level1' }] } }] }] }]
  };
  assert.equal(C.classifyIiif(v2), 'manifest');
  const p2 = C.parseManifest(v2), p3 = C.parseManifest(v3);
  assert.equal(p2.canvases[0].service.id, 'https://img/x');
  assert.equal(p2.canvases[0].service.type, 'ImageService2');
  assert.equal(p3.label, 'Map of Connecticut');
  assert.equal(p3.canvases[0].service.id, 'https://img/y');
  assert.equal(p3.canvases[0].service.type, 'ImageService3');
  assert.equal(C.regionUrl(p3.canvases[0].service, 0, 0, 10, 10, 2048), 'https://img/y/0,0,10,10/!2048,2048/0/default.jpg');
  assert.equal(C.classifyIiif({ '@context': 'http://iiif.io/api/image/2/context.json', '@id': 'x', protocol: 'http://iiif.io/api/image' }), 'image');
});

test('Overpass query escapes names and strips suffixes', () => {
  const q = C.overpassIntersectionQuery('Chapel St.', 'College Street', { west: -73, south: 41, east: -72, north: 42 });
  assert.match(q, /"\^Chapel\( \|\$\)"/);
  assert.match(q, /"\^College\( \|\$\)"/);
  assert.match(q, /\(41,-73,42,-72\)/);
});

test('annotation output parses with @allmaps/annotation', async (t) => {
  const gcps = [{ px: 100, py: 200, lon: -72.92, lat: 41.31 }, { px: 3000, py: 400, lon: -72.9, lat: 41.312 }, { px: 1500, py: 2500, lon: -72.91, lat: 41.29 }];
  const ann = C.buildAnnotation({ service: { id: 'https://img/x', type: 'ImageService2' }, width: 4000, height: 3000, canvasId: 'https://ex.org/c1', manifestId: 'https://ex.org/m', gcps });
  assert.equal(ann.body.features.length, 3);
  assert.deepEqual(ann.body.features[0].properties.resourceCoords, [100, 200]);
  assert.ok(C.viewerUrl(ann).startsWith('https://viewer.allmaps.org/#data=%7B'));
  assert.match(C.qgisPoints(gcps), /-72\.92,41\.31,100,-200,1/);
  const mod = process.env.ALLMAPS_ANNOTATION;
  if (!mod) { t.diagnostic('ALLMAPS_ANNOTATION not set; skipped parser validation'); return; }
  const { parseAnnotation } = await import(mod);
  const maps = parseAnnotation(JSON.parse(JSON.stringify(ann)));
  assert.equal(maps.length, 1);
  assert.equal(maps[0].gcps.length, 3);
  assert.equal(maps[0].resource.id, 'https://img/x');
  const page = parseAnnotation(JSON.parse(JSON.stringify(C.annotationPage([ann, ann]))));
  assert.equal(page.length, 2);
});

test('geminiJson builds the request and retries without optional config on 400', async () => {
  const calls = [];
  const fake = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    if (calls.length === 1) return { ok: false, status: 400, json: async () => ({ error: { message: 'Unknown field mediaResolution' } }) };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: '{"labels":[]}' }] } }] }) };
  };
  const { data } = await C.geminiJson(fake, { apiKey: 'k', model: 'gemini-4-hydrogen', thinkingLevel: 'MEDIUM', imageB64: 'AA==', prompt: 'p', schema: C.LABELS_SCHEMA });
  assert.deepEqual(data, { labels: [] });
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent');
  assert.equal(calls[0].body.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
  assert.equal(calls[1].body.generationConfig.thinkingConfig, undefined);
});
