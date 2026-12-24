import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

// Ola 3 · W1: the light entry of a shared link, as the real Vite dev server sees it (same config as the build).
async function withDevServer(run) {
  const server = await createServer({
    mode: 'web',
    envFile: false,
    logLevel: 'silent',
    server: { port: 0, strictPort: false, host: '127.0.0.1', watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    await server.listen();
    return await run(server, server.resolvedUrls.local[0].replace(/\/$/, ''));
  } finally {
    await server.close();
  }
}

test('the dev server opens /p/*, /l/* and /o/* with share.html, painted skeleton included, and the rest with the app', () => withDevServer(async (_server, origin) => {
  for (const path of ['/p/AbCdEfGhIjKlMnOpQrStUv', '/l/AbCdEfGhIjKlMnOpQrStUv', '/o/AbCdEfGhIjKlMnOpQrStUv']) {
    const html = await (await fetch(origin + path)).text();
    assert.match(html, /src="\/src\/share\/main\.tsx"/, path);
    assert.match(html, /<div id="root"><main class="sm bg-root" data-kind="pack" aria-busy="true"/, `${path} paints the skeleton before any script`);
    assert.match(html, /<meta name="robots" content="noindex, nofollow"/);
    assert.match(html, /<meta name="referrer" content="no-referrer"/);
  }
  // Ola 8: an invite link (/i/<@>) opens the app, also with a dot in the @.
  for (const path of ['/', '/gallery', '/pricing', '/i/goat_host', '/i/goat.beats']) {
    const html = await (await fetch(origin + path)).text();
    assert.match(html, /src="\/src\/main\.tsx"/, path);
  }
}));

test('share.html paints the skeleton the page renders (no jump when React takes over), and a beat\'s link turns it before any module', () => withDevServer(async (server, origin) => {
  const { ShareSkeleton } = await server.ssrLoadModule('/src/share/SharePackPage.tsx');
  const served = await (await fetch(`${origin}/p/AbCdEfGhIjKlMnOpQrStUv`)).text();
  const rootOf = (html) => new JSDOM(html).window.document.querySelector('#root').innerHTML;
  assert.equal(rootOf(served), rootOf(`<div id="root">${renderToStaticMarkup(createElement(ShareSkeleton, { kind: 'pack' }))}</div>`));
  const kindAt = (path) => new JSDOM(served, { url: `http://share.test${path}`, runScripts: 'dangerously' }).window.document.querySelector('#root > main').getAttribute('data-kind');
  assert.equal(kindAt('/l/AbCdEfGhIjKlMnOpQrStUv'), 'link');
  assert.equal(kindAt('/o/AbCdEfGhIjKlMnOpQrStUv'), 'link');
  assert.equal(kindAt('/p/AbCdEfGhIjKlMnOpQrStUv'), 'pack');
}));

// Runtime import graph of the entry (type-only imports vanish when Vite transforms): what the page would load.
async function runtimeGraph(server, entry) {
  const graph = server.environments.client.moduleGraph;
  const seen = new Set();
  const pending = [entry];
  while (pending.length) {
    const url = pending.pop();
    if (seen.has(url)) continue;
    seen.add(url);
    await server.transformRequest(url);
    const node = await graph.getModuleByUrl(url);
    for (const imported of node?.importedModules ?? []) {
      if (imported.url.startsWith('/src/') && !imported.url.includes('?worker_file')) pending.push(imported.url);
      else seen.add(imported.url);
    }
  }
  return [...seen];
}

// From the owner's library the page takes only the pure pieces of the audio pipeline: the BGE1 layout and decryption, MP3 streaming into
// MediaSource and SHA-256. None of them has a DOM, a session, IndexedDB or the gallery; anything else of the library stays out.
const SHARED_FROM_LIBRARY = new Set([
  '/src/features/library/catalog/catalogFileCipher.ts',
  '/src/features/library/catalog/catalogStreamSource.ts',
  '/src/features/library/catalog/catalogSha256.ts',
  '/src/features/library/catalog/catalogDigest.ts',
]);

test('the share entry does not load the gallery, the session or the fetch boundary', () => withDevServer(async (server) => {
  const modules = await runtimeGraph(server, '/src/share/main.tsx');
  assert.ok(modules.includes('/src/share/ShareApp.tsx'));
  assert.ok(modules.includes('/src/features/cloud/webTransportWorkerClient.ts'), 'it starts the data Worker');
  for (const piece of ['/src/share/SharePackPage.tsx', '/src/share/sharePlayer.ts', '/src/share/shareMedia.ts', '/src/share/shareTransport.ts', '/src/features/store/orders/OrderPage.tsx']) {
    assert.ok(modules.includes(piece), `the page is wired to ${piece}`);
  }
  const forbidden = [/\/src\/features\/library\//, /\/src\/app\//, /webSession/, /webFetchBoundary/, /catalogMediaClient/, /catalogIdb/, /indexedDb/i, /@mtcute/];
  const offenders = modules.filter((id) => !SHARED_FROM_LIBRARY.has(id) && forbidden.some((re) => re.test(id)));
  assert.deepEqual(offenders, []);
}));
