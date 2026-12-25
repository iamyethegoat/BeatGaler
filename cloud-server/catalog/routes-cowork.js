'use strict';
// Ola 6: rutas del historial de un beat (dueño) y de Cowork (dueño y colaborador).
// Registradas siempre (el contrato las lista): con su bandera apagada (servicio null) responden 404 NOT_FOUND antes de leer cabeceras,
// cuerpo o SQL. El actor y la sesión web salen de la sesión; del cuerpo solo se toman los campos nombrados.

const { notFound } = require('./cursor');
const { CREATED, CREATED_ONCE, CREATED_UNLESS_REPLAY, pick, queryLimit, queryValue, strongEtag } = require('./http');
const { COMMIT_ANSWER, reportOf } = require('./routes-files');

const COWORK_REPLACE_FIELDS = Object.freeze(['kind', 'parts', 'keys', 'metadata', 'beatId', 'expectedVersion']);
const cursorOf = (req) => ({ limit: queryLimit(req), cursor: queryValue(req, 'cursor') ?? null });
const CURRENT_VERSION = Object.freeze({ etag: (r) => strongEtag(r.currentVersion) });
const NEW_VERSION = Object.freeze({ etag: (r) => strongEtag(r.version) });

// Quien no es el dueño no distingue un plan ausente del dueño de cualquier otra negativa: la misma respuesta 404.
const guest = (run) => async (call) => {
  try {
    return await run(call);
  } catch (error) {
    if (error?.code === 'PLAN_REQUIRED') throw notFound('cowork');
    throw error;
  }
};

// Historial: solo el dueño (la sesión elige su biblioteca). La lista lleva la versión actual como ETag fuerte, la que pide restaurar.
function historyBlock({ history }) {
  const beatOf = ({ userId, params, epoch }) => ({ userId, beatId: params.id, epoch: epoch() });
  return {
    openIf: Boolean(history),
    rows: [
      ['get', '/beats/:id/history', (call) => history.listHistory({ ...beatOf(call), ...cursorOf(call.req) }), CURRENT_VERSION],
      ['get', '/beats/:id/history/:historyId', (call) => history.getHistory({ ...beatOf(call), historyId: call.params.historyId })],
      [
        'post',
        '/beats/:id/history/:historyId/files/:slotKey/access',
        (call) => history.issueHistoryAccess({ ...beatOf(call), historyId: call.params.historyId, slotKey: call.params.slotKey }),
        CREATED,
      ],
      [
        'post',
        '/beats/:id/history/:historyId/restore',
        ({ order, params, ifMatch, b }) =>
          history.restore({
            ...order(),
            beatId: params.id,
            historyId: params.historyId,
            ifMatch: ifMatch(),
            keepCurrentName: b.keepCurrentName,
          }),
        NEW_VERSION,
      ],
    ],
  };
}

// Los permisos: listarlos, invitar, enlaces para colaborar, responder y cerrar.
function grantBlock({ cowork }) {
  // Responder (guest) o cerrar un permiso, con su versión como If-Match.
  const change =
    (op) =>
    ({ order, params, ifMatch }) =>
      cowork.grants[op]({ ...order(), grantId: params.grantId, ifMatch: ifMatch() });
  return {
    openIf: Boolean(cowork),
    rows: [
      // side=mine (los que concedí) | received (los que me concedieron).
      [
        'get',
        '/cowork',
        ({ req, userId }) =>
          cowork.grants.list({ userId, side: queryValue(req, 'side'), ...cursorOf(req), grantId: queryValue(req, 'grantId') ?? null }),
      ],
      // Las carpetas compartidas conmigo (Ola 6: solo se colabora en carpetas), con su portada y la ficha del dueño.
      ['get', '/cowork/folders', guest(({ userId }) => cowork.reads.listFolders({ userId }))],
      [
        'post',
        '/cowork/invites',
        ({ order, b }) =>
          cowork.grants.invite({ ...order(), friendId: b.friendId, beatId: b.beatId ?? null, folderId: b.folderId ?? null }),
        CREATED_UNLESS_REPLAY,
      ],
      [
        'post',
        '/cowork/links',
        ({ order, b }) => cowork.grants.inviteLink({ ...order(), beatId: b.beatId ?? null, folderId: b.folderId ?? null }),
        CREATED_UNLESS_REPLAY,
      ],
      // El token del enlace viaja solo en el cuerpo (nunca en la URL ni en los logs). Aceptar usa la era y la época de la vista previa.
      ['post', '/cowork/links/preview', guest(({ userId, b }) => cowork.grants.previewLink({ userId, token: b.token }))],
      ['post', '/cowork/links/accept', guest(({ order, b }) => cowork.grants.acceptLink({ ...order(), token: b.token }))],
      ['post', '/cowork/:grantId/accept', guest(change('accept'))],
      ['post', '/cowork/:grantId/decline', guest(change('decline'))],
      ['post', '/cowork/:grantId/leave', guest(change('leave'))],
      ['post', '/cowork/:grantId/revoke', change('revoke')],
      ['post', '/cowork/:grantId/cancel', change('cancel')],
    ],
  };
}

// El colaborador lee y edita el beat del dueño. Las lecturas dan la versión del beat como ETag fuerte (If-Match del PATCH y del REPLACE), la
// del permiso (grantVersion) y la era y la época de la biblioteca del dueño.
function sharedBeatBlock({ cowork }) {
  const beatOf = ({ userId, params }) => ({ userId, grantId: params.grantId, beatId: params.beatId });
  const historyOf = (call) => ({ ...beatOf(call), epoch: call.epoch() });
  // Una edición es una orden: Idempotency-Key, era y época del dueño, If-Match de la versión actual y grantVersion del cuerpo.
  const editOf = (call) => ({ ...call.order(), ...beatOf(call), grantVersion: call.b.grantVersion, ifMatch: call.ifMatch() });
  return {
    openIf: Boolean(cowork),
    rows: [
      [
        'get',
        '/cowork/:grantId/beats',
        guest(({ req, userId, params }) => cowork.reads.listBeats({ userId, grantId: params.grantId, ...cursorOf(req) })),
      ],
      [
        'get',
        '/cowork/:grantId/beats/:beatId',
        guest((call) => cowork.reads.getBeat(beatOf(call))),
        { etag: (r) => strongEtag(r.beat.version) },
      ],
      // El historial del beat leído y restaurado por el colaborador (decisiones del propietario, 2026-12-19): el mismo que ve el dueño, por
      // su permiso; nunca las rutas del dueño.
      [
        'get',
        '/cowork/:grantId/beats/:beatId/history',
        guest((call) => cowork.history.listHistory({ ...historyOf(call), ...cursorOf(call.req) })),
        CURRENT_VERSION,
      ],
      [
        'get',
        '/cowork/:grantId/beats/:beatId/history/:historyId',
        guest((call) => cowork.history.getHistory({ ...historyOf(call), historyId: call.params.historyId })),
      ],
      [
        'post',
        '/cowork/:grantId/beats/:beatId/history/:historyId/files/:slotKey/access',
        guest((call) =>
          cowork.history.issueHistoryAccess({ ...historyOf(call), historyId: call.params.historyId, slotKey: call.params.slotKey }),
        ),
        CREATED,
      ],
      [
        'post',
        '/cowork/:grantId/beats/:beatId/history/:historyId/restore',
        guest((call) =>
          cowork.edits.restoreVersion({ ...editOf(call), historyId: call.params.historyId, keepCurrentName: call.b.keepCurrentName }),
        ),
        NEW_VERSION,
      ],
      // Las estrellas personales del colaborador (0094): solo las suyas; nunca cambian la puntuación del dueño ni el beat.
      [
        'patch',
        '/cowork/:grantId/beats/:beatId/rating',
        guest((call) => cowork.ratings.rateBeat({ ...beatOf(call), rating: call.b.rating })),
      ],
      [
        'patch',
        '/cowork/:grantId/beats/:beatId',
        guest((call) => cowork.edits.patchBeat({ ...editOf(call), patch: call.b.patch })),
        NEW_VERSION,
      ],
    ],
  };
}

// Operaciones REPLACE del colaborador (las del dueño, con su permiso) y su Direct B con la sesión y el arriendo del colaborador.
function sharedOperationBlocks({ cowork, operations, direct }) {
  const opOf = ({ fence, params }) => ({ ...fence(), grantId: params.grantId, operationId: params.id });
  const partOf = (call) => ({ ...opOf(call), partKey: call.params.partKey });
  const withOperations = Boolean(cowork && operations?.cowork);
  return [
    {
      openIf: withOperations,
      rows: [
        [
          'post',
          '/cowork/:grantId/operations',
          guest(({ order, params, ifMatch, b }) =>
            operations.cowork.createOperation({
              ...order(),
              grantId: params.grantId,
              grantVersion: b.grantVersion,
              ifMatch: ifMatch(),
              intent: pick(b, COWORK_REPLACE_FIELDS),
            }),
          ),
          CREATED_ONCE,
        ],
        ['get', '/cowork/:grantId/operations/:id', guest((call) => operations.cowork.getOperation(opOf(call)))],
        ['post', '/cowork/:grantId/operations/:id/cancel', guest((call) => operations.cowork.cancelOperation(opOf(call)))],
        ['post', '/cowork/:grantId/operations/:id/commit', guest((call) => operations.cowork.commitOperation(opOf(call))), COMMIT_ANSWER],
      ],
    },
    {
      openIf: Boolean(withOperations && direct?.cowork),
      rows: [
        [
          'post',
          '/cowork/:grantId/operations/:id/parts/:partKey/send-ticket',
          guest((call) =>
            direct.cowork.issueSendTicket({ ...partOf(call), webSessionHash: call.sessionHash, sessionId: call.b.sessionId ?? null }),
          ),
          CREATED,
        ],
        [
          'post',
          '/cowork/:grantId/operations/:id/parts/:partKey/send-report',
          guest((call) => direct.cowork.reportSend({ ...partOf(call), ...reportOf(call.b) })),
        ],
        [
          'put',
          '/cowork/:grantId/operations/:id/parts/:partKey/direct-receipt',
          guest((call) => direct.cowork.submitReceipt({ ...partOf(call), attempt: call.b.attempt, receipt: call.b.receipt })),
        ],
      ],
    },
  ];
}

const coworkBlocks = (services) => [
  historyBlock(services),
  grantBlock(services),
  sharedBeatBlock(services),
  ...sharedOperationBlocks(services),
];

module.exports = { coworkBlocks };
