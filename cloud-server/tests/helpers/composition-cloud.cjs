'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { attempts } = require('./catalog-net-guard.cjs');
require('./no-dotenv.cjs');
const { findLocalSecretFiles } = require('./local-secret-files.cjs');

const { webHeaders, webAnswer, oauthCookie } = require('./web-client.cjs');
const { injectMemoryAuthority, memoryCloudEnv } = require('./identity-memory-authority.cjs');

const cloudDir = path.resolve(__dirname, '../..');
const account = {
  id: 'usr_composition',
  username: 'composition',
  email: 'smoke@example.test',
  password: 'composition-fake-password',
  beatgalerUserId: 'composition-installation',
};

async function withCloud(exercise, { inMemory = false, prepare, restoreState, accountOverrides, sessionOverrides, quotaStore, seedAuthority,
  requestTimeoutMs = 2500, warmup = true } = {}) {
  assert.equal(findLocalSecretFiles(path.dirname(cloudDir)).length, 0, 'El Cloud de prueba requiere un worktree limpio.');
  const timeoutMs = Number(process.env.BEATGALER_COMPOSITION_STARTUP_TIMEOUT_MS ?? 60_000);
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2 ** 31 - 1,
    'BEATGALER_COMPOSITION_STARTUP_TIMEOUT_MS debe ser un plazo válido en ms.');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-composition-'));
  const originalEnv = process.env;
  const oauthCookies = new Map();
  const originalHttpsRequest = https.request;
  let restoreListen;
  let server;
  let memory;
  try {
    process.env = {
      NODE_ENV: 'development',
      // E5 · P10: the only authority server.js accepts; the P8-A memory port is injected below (no pool is opened).
      ...memoryCloudEnv(),
      BEATGALER_STATE_DIR: stateDir,
      BEATGALER_PUBLIC_REGISTRATION: '1',
      BEATGALER_DIRECT_TRANSPORT: 'false',
      TRANSPORT_BOTS_FILE: path.join(stateDir, 'no-pool.json'),
      TRANSPORT_POOL_STATE: path.join(stateDir, 'pool-state.json'),
      MASTERS_FILE: path.join(stateDir, 'no-masters.json'),
      VAULT_REGISTRY_FILE: path.join(stateDir, 'vaults.json'),
      DIRECT_DIAGNOSTICS_DIR: path.join(stateDir, 'diag'),
      AWS_CONFIG_FILE: path.join(stateDir, 'no-aws-config'),
      AWS_SHARED_CREDENTIALS_FILE: path.join(stateDir, 'no-aws-credentials'),
      AWS_EC2_METADATA_DISABLED: 'true',
    };
    prepare?.(stateDir);

    // El alta exige PostgreSQL. En el puerto de memoria P8-A solo se siembra el usuario con un vault ficticio ya
    // asignado; el login de A emite la sesión.
    const { hashPassword, PASSWORD_HASH_ALGORITHM } = require('../../password-kdf');
    const passwordSalt = '0123456789abcdef0123456789abcdef';
    memory = injectMemoryAuthority({ accountOverrides, sessionOverrides, quotaStore });
    account.id = memory.seed.user({ username: account.username, email: account.email, password: {
      hash: await hashPassword(account.password, passwordSalt), salt: passwordSalt, algorithm: PASSWORD_HASH_ALGORITHM,
    } });
    memory.seed.vault(account.id, { chatId: '-1001234567890', title: 'Vault de prueba' });
    await seedAuthority?.(memory);
    restoreState?.(stateDir);
    require('../../master-storage').masterStorageReady = () => false;
    https.request = function request(options, ...args) {
      if (options?.hostname !== 'api.telegram.org' || options.method !== 'HEAD') {
        return originalHttpsRequest.call(this, options, ...args);
      }
      const probe = new EventEmitter();
      probe.end = () => queueMicrotask(() => probe.emit('error', new Error('Telegram fake offline')));
      return probe;
    };

    const express = require('express');
    const originalListen = express.application.listen;
    let resolveListen;
    let rejectListen;
    const appListening = new Promise((resolve, reject) => {
      resolveListen = resolve;
      rejectListen = reject;
    });
    // X117d: tras listen, el Cloud precarga @mtcute/web sin esperarlo (productive-temp-auth-boundary). Ese import compila el
    // paquete de forma síncrona y bloquea el bucle de eventos, que esta prueba comparte con su cliente HTTP: ~1 s en frío y
    // >10 s bajo carga. Si cae después del calentamiento, retiene el login hasta su plazo. Cargarlo aquí, antes del arranque
    // medido, deja ese coste fuera de las peticiones; el prewarm de producción se ejecuta igual y encuentra el módulo en caché.
    require(require.resolve('@mtcute/web', { paths: [cloudDir] }));
    const startedAt = performance.now();
    const elapsedMs = () => Math.round(performance.now() - startedAt);
    let startupTimeout;
    function expireStartup() {
      startupTimeout = new Error(`El arranque compuesto no llegó a listen en ${elapsedMs()} ms (límite: ${timeoutMs} ms).`);
      rejectListen(startupTimeout);
    }
    // Se mantiene la cadena de listen de producción. Solo se sustituye el bind.
    express.application.listen = function listen(_port, _host, callback) {
      if (startupTimeout) throw startupTimeout;
      if (inMemory) {
        callback?.();
        resolveListen(this);
        return {};
      }
      server = originalListen.call(this, 0, '127.0.0.1', callback);
      server.once('error', rejectListen);
      server.once('listening', () => {
        if (elapsedMs() >= timeoutMs) expireStartup();
        else resolveListen(this);
      });
      return server;
    };
    restoreListen = () => {
      // Si el arranque se suspendió antes del bind, bloquear un listen tardío
      // en este proceso aislado aunque el temporal ya se haya borrado.
      if (!startupTimeout || server || app) express.application.listen = originalListen;
    };
    const timer = setTimeout(expireStartup, timeoutMs);
    let app;
    try {
      require('../../server');
      app = await appListening;
    } finally {
      clearTimeout(timer);
    }
    console.log(`Arranque compuesto hasta listen: ${elapsedMs()} ms.`);
    assert.equal(process.exitCode || 0, 0, 'Falló el arranque compuesto.');
    if (inMemory) {
      await exercise(app, undefined, memory);
      assert.deepEqual(attempts, [], 'El Cloud en memoria no debe intentar conexiones.');
      return;
    }
    const port = server.address().port;
    // Calentamiento (opt-out: warmup:false): la primera verificación scrypt y la primera POST con cuerpo pagan carga perezosa y JIT en frío
    // (~0,8 s solos, más que el plazo por defecto bajo carga). Ambos pasos son neutros: la verificación es una función pura sobre un usuario
    // ficticio (sin estado, sin red) y /auth/session con un token inexistente da 401 fuera de las tablas del antiabuso (no consume intentos).
    if (warmup) {
      await require('../../password-kdf').verifyPasswordCredential('warmup', { id: 'warmup', passwordSalt: '0123456789abcdef0123456789abcdef', passwordHash: '00' });
      const cold = await send(port, 'POST', '/auth/session', { headers: { 'x-beatgaler-client': 'web', authorization: 'Bearer warmup-unknown-token' }, body: {}, timeoutMs: 60_000 }, requestTimeoutMs);
      assert.equal(cold.status, 401, 'El calentamiento debe ser una petición neutra rechazada.');
    }
    await exercise(app, async (method, url, options = {}) => {
      const { rawWeb = false, ...request } = options;
      const headers = rawWeb ? request.headers : webHeaders(url, request.headers, request.body);
      const state = new URL(url, 'http://127.0.0.1').searchParams.get('state');
      const flowCookie = oauthCookies.get(state || request.body?.flowId);
      const response = await send(port, method, url, {
        ...request, headers: flowCookie && !headers?.cookie ? { ...headers, cookie: flowCookie } : headers,
      }, requestTimeoutMs);
      if (rawWeb || !response.headers['content-type']?.includes('application/json')) return response;
      const payload = JSON.parse(response.data);
      if (url === '/auth/oauth/start' && payload.flow_id && payload.authorization_url) {
        const cookie = oauthCookie(response.headers['set-cookie']);
        oauthCookies.set(payload.flow_id, cookie);
        oauthCookies.set(new URL(payload.authorization_url).searchParams.get('state'), cookie);
      }
      // Tests that already explicitly model Web transport inspect the actual response.
      if (Object.hasOwn(request.headers || {}, 'x-beatgaler-client')) return response;
      return { ...response, data: JSON.stringify(webAnswer(url, response.headers['set-cookie'], payload)) };
    }, memory);
    assert.ok(attempts.length > 0, 'El guard debe observar las peticiones del humo.');
    const unexpected = attempts.filter(({ api, host, port: targetPort, allowed }) => {
      if (!allowed || host !== '127.0.0.1') return true;
      // Node pasa la IP literal del bind por dns.lookup, sin consulta DNS externa.
      return api !== 'dns.lookup' && targetPort !== port;
    });
    assert.deepEqual(unexpected, [], 'El Cloud solo debe usar el listener efímero de esta prueba.');
  } finally {
    try {
      if (server) {
        await new Promise((resolve, reject) => {
          // close también cancela un bind pendiente. Cerrar las conexiones
          // activas evita que una petición fallida mantenga vivo el proceso.
          server.close(error => {
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
            else resolve();
          });
          server.closeAllConnections();
        });
      }
    } finally {
      restoreListen?.();
      https.request = originalHttpsRequest;
      process.env = originalEnv;
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
}

function send(port, method, url, { headers, body, timeoutMs: callTimeoutMs, signal } = {}, defaultTimeoutMs) {
  const timeoutMs = callTimeoutMs ?? defaultTimeoutMs;
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      signal,
      host: '127.0.0.1',
      port,
      method,
      path: url,
      agent: false,
      headers: {
        ...(encoded === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(encoded),
        }),
        ...headers,
      },
    }, res => {
      res.setEncoding('utf8');
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Tiempo agotado: ${method} ${url}`)));
    req.end(encoded);
  });
}

module.exports = { account, withCloud };
