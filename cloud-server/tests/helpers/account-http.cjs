'use strict';

const { once } = require('node:events');
const http = require('node:http');
const express = require('express');

function testGuards({ resolveActor = async () => null, onStep = () => true } = {}) {
  const step = name => path => (req, res, next) => {
    if (onStep(name, req, path) === false) {
      if (name === 'ip' || name === 'objective') res.set('Retry-After', '10');
      return res.sendStatus(name === 'csrf' ? 403 : 429);
    }
    return next();
  };
  const json = express.json({ limit: '16kb' });
  return {
    express, ipQuota: step('ip'), csrfGuard: step('csrf'), bodyGuards: step('objective'),
    credentialFields: () => ({}),
    sessionGuard: mode => async (req, res, next) => {
      onStep('session', req);
      req.accountActor = await resolveActor(req);
      if (!req.accountActor && mode === 'required') return res.status(401).json({ code: 'SESSION_INVALID' });
      return next();
    },
    parseJson: () => (req, res, next) => {
      onStep('parser', req);
      return json(req, res, error => error ? res.sendStatus(error.status === 413 ? 413 : 400) : next());
    },
    clearSession: (_req, res) => res.append('Set-Cookie', 'cleared=; Max-Age=0'),
  };
}

async function listen(router) {
  const app = express();
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
    request(path, { method = 'POST', body, raw, headers } = {}) {
      return new Promise((resolve, reject) => {
        const content = raw ?? (body === undefined ? '' : JSON.stringify(body));
        const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(content), ...headers },
        }, res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { text += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
            cookies: res.headers['set-cookie'] ?? [], body: res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : text }));
        });
        req.on('error', reject);
        req.setTimeout(3000, () => req.destroy(new Error('HTTP test timed out')));
        req.end(content);
      });
    },
  };
}

module.exports = { listen, testGuards };
