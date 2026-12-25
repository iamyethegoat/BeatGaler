'use strict';
// Rutas de los archivos: confirmar una subida, Direct B, el paquete de prefijos, los presets y permisos del Publisher, las rondas de
// reproducción y el acceso a los medios. Ninguna recibe ni sirve bytes (E77).

const { CREATED } = require('./http');

// El informe de un envío (send-report), también el del colaborador (routes-cowork).
const reportOf = (b) => ({ attempt: b.attempt, outcome: b.outcome, code: b.code ?? null, retryAfterMs: b.retryAfterMs ?? null });
const COMMIT_ANSWER = Object.freeze({ status: (r) => r.status, body: (r) => r.operation });

// Transferencias (C7): commit idempotente (202/200/409), renovar la reserva y las partes por Direct B (E70).
// Direct B es el plano de datos navegador ↔ Telegram. La sesión no entrega credenciales permanentes; el ticket fija random_id y despacho
// ANTES del efecto; el recibo del navegador es un candidato que verifica el worker (PROVIDER). E77: único transporte de archivos (PROJECT
// incluido); el Cloud no recibe bytes. El ticket ata el envío al bot del arriendo de esta sesión web (C7.8): sessionId en el cuerpo, la
// sesión web la pone el servidor.
function transferBlocks({ commands, operations, direct }) {
  const partOf = ({ fence, params }) => ({ ...fence(), operationId: params.id, partKey: params.partKey });
  return [
    {
      mountIf: Boolean(commands && operations),
      rows: [
        [
          'post',
          '/operations/:id/commit',
          ({ fence, params }) => operations.commitOperation({ ...fence(), operationId: params.id }),
          COMMIT_ANSWER,
        ],
        [
          'post',
          '/operations/:id/reservation/renew',
          ({ fence, params }) => operations.renewReservation({ ...fence(), operationId: params.id }),
        ],
      ],
    },
    {
      mountIf: Boolean(commands && operations && direct),
      rows: [
        [
          'post',
          '/operations/:id/parts/:partKey/send-ticket',
          (call) => direct.issueSendTicket({ ...partOf(call), webSessionHash: call.sessionHash, sessionId: call.b.sessionId ?? null }),
          CREATED,
        ],
        ['post', '/operations/:id/parts/:partKey/send-report', (call) => direct.reportSend({ ...partOf(call), ...reportOf(call.b) })],
        [
          'put',
          '/operations/:id/parts/:partKey/direct-receipt',
          (call) => direct.submitReceipt({ ...partOf(call), attempt: call.b.attempt, receipt: call.b.receipt }),
        ],
      ],
    },
  ];
}

// E75 — MAIN de prefijos: SOLO metadatos y autorización (el navegador construye y sube el documento por Direct B; el Cloud no ve sus bytes).
function prefixBlock({ prefixPacks }) {
  return {
    mountIf: Boolean(prefixPacks),
    rows: [
      ['get', '/prefix-packs/manifest', ({ userId }) => prefixPacks.manifest({ userId })],
      [
        'post',
        '/prefix-packs/main',
        ({ fence, sessionHash, b }) =>
          prefixPacks.beginMain({
            ...fence(),
            webSessionHash: sessionHash,
            sessionId: b.sessionId ?? null,
            packId: b.packId,
            baseVersion: b.baseVersion,
            plainSize: b.plainSize,
            sizeBytes: b.sizeBytes,
            sha256: b.sha256,
            keyId: b.keyId,
            key: b.key,
            entries: b.entries,
          }),
        CREATED,
      ],
      [
        'post',
        '/prefix-packs/main/:packId/publish',
        ({ fence, params, b }) => prefixPacks.publishMain({ ...fence(), packId: params.packId, receipt: b.receipt }),
      ],
      [
        'post',
        '/prefix-packs/main/:packId/cancel',
        ({ fence, params, b }) => prefixPacks.cancelMain({ ...fence(), packId: params.packId, code: b.code ?? null }),
      ],
    ],
  };
}

function publisherBlocks({ publisherPresets, publishPermits }) {
  return [
    {
      // P-4b — presets del Publisher: el documento entero, con la versión leída como condición para guardar.
      mountIf: Boolean(publisherPresets),
      rows: [
        ['get', '/publisher/presets', ({ userId }) => publisherPresets.get({ userId })],
        [
          'put',
          '/publisher/presets',
          ({ fence, b }) => publisherPresets.put({ ...fence(), presets: b.presets, expectedVersion: b.expectedVersion }),
        ],
      ],
    },
    {
      // P-6/P-7 — permisos de publicación: el plan decide cuántos vídeos; el registro avisa de duplicados.
      mountIf: Boolean(publishPermits),
      rows: [
        ['get', '/publisher/permits', ({ userId }) => publishPermits.status({ userId })],
        ['post', '/publisher/permits', ({ fence, b }) => publishPermits.grant({ ...fence(), beatIds: b.beatIds })],
      ],
    },
  ];
}

function directSessionBlock({ direct }) {
  return {
    mountIf: Boolean(direct),
    rows: [
      // Una ruta, tres cuerpos: {} reserva un arriendo; {sessionId} lo renueva (o lo traspasa); {sessionId, tempAuthMetadata, rebind?} lo vincula.
      [
        'post',
        '/direct/session',
        ({ userId, sessionHash, b }) =>
          direct.startSession({
            userId,
            webSessionHash: sessionHash,
            sessionId: b.sessionId ?? null,
            tempAuthMetadata: b.tempAuthMetadata ?? null,
            rebind: b.rebind === true,
          }),
      ],
      // Libera el arriendo. La clave temporal no se puede revocar en el servidor: caduca sola (≤15 min).
      [
        'post',
        '/direct/session/stop',
        ({ userId, sessionHash, b }) => direct.stopSession({ userId, webSessionHash: sessionHash, sessionId: b.sessionId ?? null }),
      ],
    ],
  };
}

function playbackBlocks({ playback, media }) {
  const roundOf = ({ req, fence, params, b }) => ({
    ...fence(),
    roundId: params.id,
    sequence: b.sequence,
    idempotencyKey: b.idempotencyKey ?? req.get('idempotency-key'),
  });
  return [
    {
      // T14 — rondas Shuffle persistidas (r4 §5) y vecinos de orden (I2). El cliente nunca recibe la permutación ni los IDs del conjunto.
      mountIf: Boolean(playback),
      rows: [
        [
          'post',
          '/playback/rounds',
          ({ fence, b }) =>
            playback.startRound({
              ...fence(),
              setId: b.setId,
              currentBeatId: b.currentBeatId ?? null,
              consumerId: b.consumerId,
              fromRoundId: b.fromRoundId ?? null,
            }),
          CREATED,
        ],
        ['post', '/playback/rounds/:id/next', (call) => playback.nextInRound(roundOf(call))],
        ['post', '/playback/rounds/:id/consume', (call) => playback.consumeInRound({ ...roundOf(call), beatId: call.b.beatId })],
        ['post', '/playback/rounds/:id/release', ({ fence, params }) => playback.releaseRound({ ...fence(), roundId: params.id })],
        [
          'get',
          '/query-sets/:id/neighbor',
          ({ userId, params, query }) =>
            playback.neighbor({
              userId,
              setId: params.id,
              beatId: typeof query.beatId === 'string' ? query.beatId : null,
              direction: query.direction,
              sort: typeof query.sort === 'string' ? query.sort : 'manual',
              order: typeof query.order === 'string' ? query.order : 'asc',
            }),
        ],
      ],
    },
    {
      // T14/E77 — acceso a medios por referencia SQL (§8.6): autorización y referencia directa por parte; los bytes los lee el navegador.
      mountIf: Boolean(media),
      rows: [
        [
          'post',
          '/files/:fileId/access',
          ({ userId, params, epoch }) => media.issueAccess({ userId, fileId: params.fileId, epoch: epoch() || null }),
          CREATED,
        ],
        [
          'post',
          '/files/:fileId/parts/:partIndex/bytes',
          ({ userId, params, b }) =>
            media.confirmBytes({
              userId,
              fileId: params.fileId,
              partIndex: /^[0-9]{1,6}$/.test(params.partIndex) ? Number(params.partIndex) : -1,
              sha256: b.sha256,
              size: b.size,
            }),
        ],
      ],
    },
  ];
}

const fileBlocks = (services) => [
  ...transferBlocks(services),
  prefixBlock(services),
  ...publisherBlocks(services),
  directSessionBlock(services),
  ...playbackBlocks(services),
];

module.exports = { COMMIT_ANSWER, reportOf, fileBlocks };
