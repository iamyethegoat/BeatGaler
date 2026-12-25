'use strict';

// Qué monta server.js y en qué orden, sobre el arranque real (autoridad de cuentas en memoria). El orden es seguridad:
// lo público y los avisos con firma van antes de resolver la sesión, las cuentas llevan su propia cadena de guardas, y
// todo lo demás va detrás del resolutor único y de los lectores de cuerpo. Un cambio aquí se hace a propósito.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');

const PREFIXES = ['/share/v1/x', '/catalog/v1/x', '/social/v1/x', '/looks/v1/x', '/store/v1/x'];
const EVERY_PATH = '/any/path';

const describe = layer => {
  if (layer.route) return `${Object.keys(layer.route.methods).join(',').toUpperCase()} ${layer.route.path}`;
  const inner = layer.handle.stack;
  if (!inner) return layer.handle.length === 4 ? 'errores' : layer.match(EVERY_PATH) ? 'filtro' : 'filtro de una ruta';
  const prefix = PREFIXES.find(path => inner.some(item => !item.route && item.match(path)));
  if (prefix) return `router ${prefix.slice(0, -2)}`;
  const routes = inner.filter(item => item.route).map(describe);
  return routes.length ? `router: ${routes.join(' | ')}` : 'router sin rutas';
};

test('server.js monta cada pieza una vez y en este orden', async () => {
  await withCloud(async app => {
    assert.deepEqual(app.router.stack.map(describe), [
      'GET /healthz',
      'GET /readyz',
      'filtro', // cabeceras de seguridad
      'filtro', // CORS de la sesión
      'filtro', // registro de peticiones
      'filtro', // CORS de la Web
      'router /share/v1',
      'router sin rutas', // la tienda pública, apagada en esta prueba
      'POST /webhooks/polar',
      'router: POST /auth/register | POST /auth/signup/verify | POST /auth/signup/resend | POST /auth/signup/status'
        + ' | POST /auth/login | POST /auth/session | POST /auth/account | POST /auth/sessions | POST /auth/sessions/revoke'
        + ' | POST /auth/sessions/revoke-all | POST /auth/logout | POST /auth/password/change'
        + ' | POST /auth/password/reset/request | POST /auth/password/reset/complete',
      'router: POST /auth/mfa/setup | POST /auth/mfa/enable | POST /auth/mfa/disable | POST /auth/mfa/recovery/regenerate'
        + ' | POST /auth/reauth',
      'router: POST /auth/oauth/start | GET /auth/oauth/:provider/callback | POST /auth/oauth/poll | POST /auth/oauth/disconnect',
      'router: POST /auth/email/verification/request | POST /auth/email/verification/confirm | POST /auth/email/change/start'
        + ' | POST /auth/email/change/resend | POST /auth/email/change/confirm | POST /auth/email/app-link',
      'router: POST /auth/account/export | POST /auth/account/delete',
      'filtro', // el resolutor único de la sesión
      'filtro de una ruta', // cuerpo grande de los paquetes de prefijos
      'filtro', // lector de cuerpos JSON
      'router /catalog/v1',
      'router /social/v1',
      'router /looks/v1',
      'router /store/v1',
      'GET /plans/catalog',
      'POST /billing/beta/claim',
      'GET /billing/beta/links',
      'POST /billing/beta/links',
      'GET /plans/me',
      'POST /billing/checkout',
      'GET /billing/portal/availability',
      'POST /billing/portal',
      'POST /image/fetch',
      'errores',
    ]);
  }, { inMemory: true });
});
