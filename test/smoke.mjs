// End-to-end smoke test of dist/index.html in headless Chromium with every network call mocked.
// Run: node test/smoke.mjs
import { chromium } from 'playwright';
import { merc } from '../src/core.js';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const W = 8000, H = 6000;
const centre = merc(-72.925, 41.308);
const ang = (12 * Math.PI) / 180, scale = 0.9;
const geoToPix = (lon, lat) => {
  const [X, Y] = merc(lon, lat); const dx = X - centre[0], dy = Y - centre[1];
  const u = dx * Math.cos(ang) - dy * Math.sin(ang), v = dx * Math.sin(ang) + dy * Math.cos(ang);
  return [W / 2 + u * scale, H / 2 - v * scale];
};
const places = [];
let s = 3;
const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
for (let i = 0; i < 16; i++) {
  const lon = -72.925 + (rnd() - 0.5) * 0.05, lat = 41.308 + (rnd() - 0.5) * 0.035;
  const [px, py] = geoToPix(lon, lat);
  if (px > 50 && py > 50 && px < W - 50 && py < H - 50) places.push({ name: `Place ${i}`, lon, lat, px, py });
}
places.push({ name: 'Bogus Hall', lon: -72.80, lat: 41.36, px: 1000, py: 1000 }); // geocodes far away

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const manifest = { '@context': 'http://iiif.io/api/presentation/3/context.json', id: 'https://iiif.test/manifest', type: 'Manifest', label: { en: ['Test plan of New Haven'] },
  items: [{ id: 'https://iiif.test/canvas/1', type: 'Canvas', width: W, height: H, items: [{ type: 'AnnotationPage', items: [{ type: 'Annotation', body: { id: 'https://img.test/iiif/map/full/max/0/default.jpg', type: 'Image', service: [{ id: 'https://img.test/iiif/map', type: 'ImageService3', profile: 'level2' }] } }] }] }] };
const info = { '@context': 'http://iiif.io/api/image/3/context.json', id: 'https://img.test/iiif/map', type: 'ImageService3', profile: 'level2', width: W, height: H };

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
let geminiCalls = 0;
await page.route('**/*', async (route) => {
  const req = route.request(); const url = req.url();
  if (url.startsWith('file:')) return route.continue();
  if (url.includes('fonts.')) return route.fulfill({ status: 200, body: '' });
  const json = (o) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(o) });
  if (url === 'https://iiif.test/manifest') return json(manifest);
  if (url.endsWith('/info.json')) return json(info);
  if (url.startsWith('https://img.test/')) return route.fulfill({ status: 200, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: PNG });
  if (url.includes('generativelanguage.googleapis.com')) {
    geminiCalls++;
    const body = JSON.parse(req.postData());
    const prompt = body.contents[0].parts[1].text;
    let out;
    if (prompt.includes('Catalogue title')) out = { is_map: true, title: 'Plan of New Haven', date: '1880', area: 'New Haven, Connecticut, USA', bbox_guess: { west: -72.96, south: 41.28, east: -72.89, north: 41.33 } };
    else {
      const m = prompt.match(/x (\d+)-(\d+) and y (\d+)-(\d+)/);
      const [x0, x1, y0, y1] = m.slice(1).map(Number);
      const labels = places.filter((p) => p.px >= x0 && p.px < x1 && p.py >= y0 && p.py < y1).map((p) => ({ text: p.name, modern_name: p.name, category: 'settlement', anchor: [((p.py - y0) / (y1 - y0)) * 1000, ((p.px - x0) / (x1 - x0)) * 1000], anchor_is_symbol: true }));
      labels.push({ text: 'Chapel St.', modern_name: 'Chapel Street', category: 'street', anchor: [500, 500] });
      out = { labels, intersections: [] };
    }
    return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] });
  }
  if (url.includes('nominatim.openstreetmap.org')) {
    const q = new URL(url).searchParams.get('q');
    if (q.startsWith('New Haven')) return json([{ lat: '41.308', lon: '-72.925', display_name: 'New Haven, CT', category: 'boundary', type: 'administrative', boundingbox: ['41.25', '41.35', '-72.99', '-72.86'] }]);
    const p = places.find((x) => x.name === q);
    return json(p ? [{ lat: String(p.lat), lon: String(p.lon), display_name: `${p.name}, New Haven`, category: 'place', type: 'hamlet', osm_type: 'node', osm_id: 1 }] : []);
  }
  if (url.includes('overpass-api.de')) return json({ elements: [] });
  return route.fulfill({ status: 404, body: '' });
});

await page.goto(pathToFileURL(resolve('dist/index.html')).href);
await page.fill('#apiKey', 'test-key');
await page.fill('#manifests', 'https://iiif.test/manifest');
await page.click('#run');
await page.waitForSelector('.badge[data-s="done"], .badge[data-s="error"], .badge[data-s="needs-review"]', { timeout: 120000 });
const badge = await page.textContent('.badge');
const log = await page.$$eval('.card .log li', (els) => els.map((e) => e.textContent));
const viewer = await page.getAttribute('a[href^="https://viewer.allmaps.org"]', 'href').catch(() => null);
const stored = await page.evaluate(() => [localStorage.getItem('gmt-georef.apiKey'), sessionStorage.getItem('gmt-georef.apiKey')]);
await page.screenshot({ path: 'test/smoke.png', fullPage: true });
console.log({ badge, geminiCalls, places: places.length, errors, stored });
console.log(log.join('\n'));
if (viewer) {
  const ann = JSON.parse(decodeURIComponent(viewer.split('#data=')[1]));
  console.log('GCPs in annotation:', ann.body.features.length);
  const bogus = ann.body.features.some((f) => Math.abs(f.geometry.coordinates[0] + 72.8) < 1e-6);
  console.log('Bogus point included:', bogus);
}
await browser.close();
