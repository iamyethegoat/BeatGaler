// Una publicación conserva los /assets de las releases anteriores (pestañas abiertas) y los deja caducar.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const script = path.resolve('deploy/aws/carry-web-assets.sh');
const posix = (p) => p.replace(/\\/g, '/');

function site() {
  const root = mkdtempSync(path.join(tmpdir(), 'bg-carry-'));
  let previous = '';
  /** Publica una release con esos /assets (nombre → contenido) y devuelve lo que sirve. */
  const publish = (id, assets, { recorded = true, keep } = {}) => {
    const dir = path.join(root, id);
    mkdirSync(path.join(dir, 'assets'), { recursive: true });
    for (const [name, content] of Object.entries(assets)) writeFileSync(path.join(dir, 'assets', name), content);
    if (recorded) execFileSync('bash', [posix(script), posix(root), posix(dir), id, previous, ...(keep === undefined ? [] : [String(keep)])]);
    previous = id;
    return Object.fromEntries(readdirSync(path.join(dir, 'assets')).sort().map((name) => [name, readFileSync(path.join(dir, 'assets', name), 'utf8')]));
  };
  return { publish, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test('la release nueva sigue sirviendo los trozos de la anterior, sin pisar los suyos', () => {
  const { publish, clean } = site();
  try {
    publish('aaa', { 'index-1.js': 'a', 'id3-1.js': 'a', 'same.css': 'old' });
    assert.deepEqual(publish('bbb', { 'index-2.js': 'b', 'same.css': 'new' }), { 'id3-1.js': 'a', 'index-1.js': 'a', 'index-2.js': 'b', 'same.css': 'new' });
  } finally { clean(); }
});

test('lo arrastrado caduca: solo quedan los trozos de las tres releases anteriores', () => {
  const { publish, clean } = site();
  try {
    for (const n of [1, 2, 3, 4]) publish(`r${n}`, { [`c${n}.js`]: String(n) });
    assert.deepEqual(Object.keys(publish('r5', { 'c5.js': '5' })), ['c2.js', 'c3.js', 'c4.js', 'c5.js']);
    assert.deepEqual(Object.keys(publish('r6', { 'c6.js': '6' }, { keep: 1 })), ['c5.js', 'c6.js']);
  } finally { clean(); }
});

test('una release anterior a este mecanismo se arrastra entera; la primera de todas y volver a publicar la misma no fallan', () => {
  const { publish, clean } = site();
  try {
    assert.deepEqual(Object.keys(publish('first', { 'a.js': 'a' })), ['a.js']);
    publish('legacy', { 'old.js': 'o' }, { recorded: false });
    assert.deepEqual(Object.keys(publish('next', { 'n.js': 'n' })), ['n.js', 'old.js']);
    assert.deepEqual(Object.keys(publish('next', {})), ['n.js', 'old.js']);
  } finally { clean(); }
});
