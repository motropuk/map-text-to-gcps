// Inlines src/core.js and src/app.js into dist/index.html so the app is one file
// that works from a web server or opened directly from disk.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const core = readFileSync('src/core.js', 'utf8').replace(/^export (?=(async )?function|const)/gm, '');
const app = readFileSync('src/app.js', 'utf8');
const html = readFileSync('src/index.src.html', 'utf8').replace('/*__CODE__*/', () => `${core}\n${app}`);
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.html', html);
mkdirSync('docs', { recursive: true });
writeFileSync('docs/index.html', html);
console.log(`dist/index.html ${(html.length / 1024).toFixed(1)} KB`);
