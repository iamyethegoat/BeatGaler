// share-bundle-budget.mjs [dist]
// Presupuesto de la página de un enlace (Ola 3, §4.1): lo que `dist/share.html` carga al abrir —su script, los trozos que precarga y su
// CSS— medido en gzip. El Worker de datos no cuenta: lo pide la página aparte, en paralelo. Sale con 1 si se pasa o falta share.html.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const JS_BUDGET = 90_000;
const CSS_BUDGET = 15_000;
const dist = path.resolve(process.argv[2] || 'dist');
const page = path.join(dist, 'share.html');
if (!existsSync(page)) {
  console.error(`FAIL share budget: ${page} is missing (npm run build:web)`);
  process.exit(1);
}
const html = readFileSync(page, 'utf8');
const refs = (re) => [...new Set([...html.matchAll(re)].map((m) => m[1]))];
const js = refs(/<(?:script[^>]*\bsrc|link[^>]*\brel="modulepreload"[^>]*\bhref)="([^"]+\.js)"/g);
const css = refs(/<link[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+\.css)"/g);
if (!js.length) {
  console.error('FAIL share budget: share.html loads no script');
  process.exit(1);
}
const gz = (file) => gzipSync(readFileSync(path.join(dist, file))).length;
let failed = false;
for (const [kind, files, budget] of [['js', js, JS_BUDGET], ['css', css, CSS_BUDGET]]) {
  const sizes = files.map((file) => [file, gz(file)]);
  const total = sizes.reduce((sum, [, size]) => sum + size, 0);
  for (const [file, size] of sizes) console.log(`${kind}\t${size}\t${file}`);
  console.log(`${kind} total\t${total}\tbudget ${budget}`);
  if (total > budget) { console.error(`FAIL share budget: ${kind} ${total} B gzip > ${budget} B`); failed = true; }
}
if (failed) process.exit(1);
console.log('PASS share budget');
