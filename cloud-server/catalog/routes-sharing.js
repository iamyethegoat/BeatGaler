'use strict';
// Rutas de lo compartido: acceso por una puerta, Inbox, Quick Packs, enlaces de un beat y copias guardadas. Registradas siempre; con su
// bandera apagada responden 404 como un recurso que no existe.

const { notFound } = require('./cursor');
const { CREATED, CREATED_UNLESS_REPLAY, ifMatchVersion } = require('./http');

function sharingBlocks({ doors, social, copies, cowork }) {
  // Ola 6: {grantId} pide el acceso como colaborador de ese permiso (sin token); sin Cowork, el mismo 404 que una ruta inexistente.
  const grantOf = (b) => {
    const grantId = b.grantId ?? null;
    if (grantId !== null && !cowork) throw notFound('route');
    return grantId !== null && { grantId };
  };
  const packChange = ({ req, order, params }) => ({ ...order(), packId: params.packId, expectedVersion: ifMatchVersion(req) });
  return [
    {
      openIf: Boolean(doors),
      rows: [
        [
          'post',
          '/shared/:ownerId/beats/:beatId/files/:slotKey/access',
          ({ userId, params, b }) =>
            doors.sharedMedia.issueSharedAccess({
              viewerId: userId,
              ownerId: params.ownerId,
              beatId: params.beatId,
              slotKey: params.slotKey,
              doorToken: b.doorToken ?? null,
              ...grantOf(b),
            }),
          CREATED,
        ],
      ],
    },
    {
      openIf: Boolean(doors && social?.send),
      rows: [['post', '/inbox/send', ({ order, b }) => social.send({ ...order(), beatIds: b.beatIds, toUserIds: b.toUserIds }), CREATED]],
    },
    {
      // Quick Packs y enlaces de un beat (Ola 3, §3.2): las mismas reglas de órdenes; el token nunca viaja, solo su ruta (/p/…, /l/…).
      openIf: Boolean(doors),
      rows: [
        ['get', '/shares', ({ userId }) => doors.shares.summary({ userId })],
        [
          'post',
          '/packs',
          ({ order, b }) =>
            doors.shares.createPack({ ...order(), title: b.title, beatIds: b.beatIds, selection: b.selection, expires: b.expires }),
          CREATED,
        ],
        [
          'get',
          '/packs/:packId',
          ({ userId, params }) => doors.shares.getPack({ userId, packId: params.packId }),
          { etag: (pack) => `"${pack.version}"` },
        ],
        ['patch', '/packs/:packId', (call) => doors.shares.updatePack({ ...packChange(call), title: call.b.title, linkOn: call.b.linkOn })],
        ['post', '/packs/:packId/beats', (call) => doors.shares.addPackBeats({ ...packChange(call), beatIds: call.b.add })],
        ['post', '/packs/:packId/beats/remove', (call) => doors.shares.removePackBeats({ ...packChange(call), beatIds: call.b.remove })],
        ['post', '/packs/:packId/delete', (call) => doors.shares.deletePack(packChange(call))],
        ['post', '/beats/:beatId/link', ({ order, params }) => doors.shares.linkForBeat({ ...order(), beatId: params.beatId })],
        [
          'patch',
          '/links/:linkId',
          ({ req, order, params, b }) =>
            doors.shares.updateLink({ ...order(), linkId: params.linkId, expectedVersion: ifMatchVersion(req), linkOn: b.linkOn }),
        ],
      ],
    },
    {
      // Copias guardadas (Ola 5): sin amigos ni Inbox (copies = null), 404.
      openIf: Boolean(copies),
      rows: [
        [
          'post',
          '/copies',
          ({ order, b }) => {
            const grant = grantOf(b);
            return copies.saveCopy({ ...order(), ownerId: b.ownerId, beatId: b.beatId, doorToken: b.doorToken ?? null, ...grant });
          },
          CREATED_UNLESS_REPLAY,
        ],
      ],
    },
  ];
}

module.exports = { sharingBlocks };
