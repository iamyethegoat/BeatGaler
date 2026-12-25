'use strict';
// Las rutas de /catalog/v1, en su orden de registro (Express responde con la primera que coincide). La lista se sacó del código anterior a la
// tabla de rutas (34aa7fe): si cambia, cambia el contrato con el cliente. Tras « · », los servicios sin los que la ruta no existe; las demás
// se registran siempre (con su servicio apagado responden 404).
const test = require('node:test');
const assert = require('node:assert/strict');
const { CATALOG_PREFIX, createCatalogRouter } = require('../../catalog/routes.js');

const ROUTES = `
GET /context
POST /library/provision
GET /beats
GET /navigation/legacy
GET /facets
GET /beats/:id
GET /beats/:id/files
POST /query-sets
GET /query-sets/:id
POST /query-sets/:id/cancel
POST /query-sets/:id/release
PATCH /beats/:id · commands
POST /beats/trash · commands
POST /beats/restore · commands
POST /selections · commands
GET /selections/:id · commands
POST /selections/:id/ops · commands
POST /selections/:id/release · commands
POST /tags/rename/preview · commands
POST /tags/rename · commands
POST /operations · commands
GET /operations/:id · commands
POST /operations/:id/cancel · commands
POST /operations/:id/commit · commands operations
POST /operations/:id/reservation/renew · commands operations
POST /operations/:id/parts/:partKey/send-ticket · commands operations direct
POST /operations/:id/parts/:partKey/send-report · commands operations direct
PUT /operations/:id/parts/:partKey/direct-receipt · commands operations direct
GET /prefix-packs/manifest · prefixPacks
POST /prefix-packs/main · prefixPacks
POST /prefix-packs/main/:packId/publish · prefixPacks
POST /prefix-packs/main/:packId/cancel · prefixPacks
GET /publisher/presets · publisherPresets
PUT /publisher/presets · publisherPresets
GET /publisher/permits · publishPermits
POST /publisher/permits · publishPermits
POST /direct/session · direct
POST /direct/session/stop · direct
POST /playback/rounds · playback
POST /playback/rounds/:id/next · playback
POST /playback/rounds/:id/consume · playback
POST /playback/rounds/:id/release · playback
GET /query-sets/:id/neighbor · playback
POST /files/:fileId/access · media
POST /files/:fileId/parts/:partIndex/bytes · media
POST /shared/:ownerId/beats/:beatId/files/:slotKey/access
POST /inbox/send
GET /shares
POST /packs
GET /packs/:packId
PATCH /packs/:packId
POST /packs/:packId/beats
POST /packs/:packId/beats/remove
POST /packs/:packId/delete
POST /beats/:beatId/link
PATCH /links/:linkId
POST /copies
GET /beats/:id/history
GET /beats/:id/history/:historyId
POST /beats/:id/history/:historyId/files/:slotKey/access
POST /beats/:id/history/:historyId/restore
GET /cowork
GET /cowork/folders
POST /cowork/invites
POST /cowork/links
POST /cowork/links/preview
POST /cowork/links/accept
POST /cowork/:grantId/accept
POST /cowork/:grantId/decline
POST /cowork/:grantId/leave
POST /cowork/:grantId/revoke
POST /cowork/:grantId/cancel
GET /cowork/:grantId/beats
GET /cowork/:grantId/beats/:beatId
GET /cowork/:grantId/beats/:beatId/history
GET /cowork/:grantId/beats/:beatId/history/:historyId
POST /cowork/:grantId/beats/:beatId/history/:historyId/files/:slotKey/access
POST /cowork/:grantId/beats/:beatId/history/:historyId/restore
PATCH /cowork/:grantId/beats/:beatId/rating
PATCH /cowork/:grantId/beats/:beatId
POST /cowork/:grantId/operations
GET /cowork/:grantId/operations/:id
POST /cowork/:grantId/operations/:id/cancel
POST /cowork/:grantId/operations/:id/commit
POST /cowork/:grantId/operations/:id/parts/:partKey/send-ticket
POST /cowork/:grantId/operations/:id/parts/:partKey/send-report
PUT /cowork/:grantId/operations/:id/parts/:partKey/direct-receipt
GET /me/profile
PUT /me/profile
GET /me/profile/handle-check
GET /folders
POST /folders
PATCH /folders/:folderId
POST /folders/:folderId/delete
POST /folders/:folderId/items
POST /folders/:folderId/items/remove
GET /moderation
POST /moderation/reports/:reportId/appeal
POST /public/reports
GET /public/profiles/:handle
GET /public/profiles/:handle/beats
GET /public/profiles/:handle/beats/:beatId
GET /public/profiles/:handle/tags
GET /public/profiles/:handle/folders
GET /public/profiles/:handle/folders/:folderId
GET /public/profiles/:handle/folders/:folderId/beats
POST /public/profiles/:handle/session
POST /public/profiles/:handle/session/stop
POST /public/profiles/:handle/session/report
POST /public/profiles/:handle/access
`.trim().split('\n').map((line) => { const [route, needs = ''] = line.split(' · '); return { route, needs: needs.split(' ').filter(Boolean) }; });

const SERVICES = ['authority', 'queries', 'commands', 'operations', 'direct', 'drawers', 'doors', 'social', 'copies', 'playback', 'media', 'purge', 'prefixPacks',
  'publisherPresets', 'publishPermits', 'publicSide', 'history', 'cowork', 'looks', 'store'];
const routesWithout = (off) => createCatalogRouter({ authenticate: () => null, getActor: () => null, ...Object.fromEntries(SERVICES.map((name) => [name, name === off ? null : {}])) })
  .stack.filter((layer) => layer.route).flatMap(({ route }) => Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${route.path}`));
const expected = (off) => ROUTES.filter(({ needs }) => !needs.includes(off)).map(({ route }) => route.replace(' ', ` ${CATALOG_PREFIX}`));

test('las rutas del catálogo son las de siempre y en el mismo orden', () => {
  assert.equal(new Set(ROUTES.map(({ route }) => route)).size, ROUTES.length);
  assert.deepEqual(routesWithout(null), expected(null));
});

test('un servicio apagado solo quita sus rutas; sin autoridad o sin consultas no queda ninguna', () => {
  for (const off of SERVICES.slice(2)) assert.deepEqual(routesWithout(off), expected(off), off);
  for (const off of ['authority', 'queries']) assert.deepEqual(routesWithout(off), []);
});
