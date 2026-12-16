import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('the dev server opens /p/* and /l/* with share.html, painted skeleton included, and the rest with the app', () => withDevServer(async (_server, origin) => {
  for (const path of ['/p/AbCdEfGhIjKlMnOpQrStUv', '/l/AbCdEfGhIjKlMnOpQrStUv']) {
    const html = await (await fetch(origin + path)).text();
    assert.match(html, /src="\/src\/share\/main\.tsx"/, path);
    assert.match(html, /<div id="root"><main class="bg-root share" aria-busy="true">/, `${path} paints the skeleton before any script`);
    assert.match(html, /<meta name="robots" content="noindex, nofollow"/);
    assert.match(html, /<meta name="referrer" content="no-referrer"/);
  }
  for (const path of ['/', '/gallery', '/pricing']) {
    const html = await (await fetch(origin + path)).text();
    assert.match(html, /src="\/src\/main\.tsx"/, path);
  }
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

test('the share entry does not load the gallery, the session or the fetch boundary', () => withDevServer(async (server) => {
  const modules = await runtimeGraph(server, '/src/share/main.tsx');
  assert.ok(modules.includes('/src/share/ShareApp.tsx'));
  assert.ok(modules.includes('/src/features/cloud/webTransportWorkerClient.ts'), 'it starts the data Worker');
  const forbidden = [/\/src\/features\/library\//, /\/src\/app\//, /webSession/, /webFetchBoundary/, /catalogMediaClient/, /@mtcute/];
  const offenders = modules.filter((id) => forbidden.some((re) => re.test(id)));
  assert.deepEqual(offenders, []);
}));
