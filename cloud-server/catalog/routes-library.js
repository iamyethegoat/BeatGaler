'use strict';
// Rutas de la biblioteca del usuario: su contexto, sus listas y conjuntos de consulta, y las órdenes sobre sus beats.

const { notFound } = require('./cursor');
const { CREATED, CREATED_ONCE } = require('./http');

const isTransfer = (id) => typeof id === 'string' && id.startsWith('top-');
const isPurge = (id) => typeof id === 'string' && id.startsWith('op-purge-');
const BULK_KINDS = Object.freeze(['BULK_PATCH', 'BULK_TRASH', 'BULK_RESTORE', 'TAG_RENAME']);
// Una negativa de la propia ruta, con su texto exacto.
const refuse = (res, status, body) => void res.status(status).json(body);

// withCapabilities(context): el contexto con lo que este servidor ofrece; el mismo desde GET /context y al crear la biblioteca.
function readBlocks({ authority, queries, drawers, withCapabilities }) {
  return [
    {
      rows: [
        ['get', '/context', async ({ userId }) => withCapabilities(await authority.resolveContext({ userId }))],
        [
          'post',
          '/library/provision',
          async ({ userId }) => {
            // Ola 2: sin grupo propio. La biblioteca guarda sus archivos en cajones compartidos; sin un cajón abierto y un bot elegible → 503
            // y no se crea nada.
            if (drawers) await drawers.assertReady();
            const r = await authority.provisionLibrary({ userId });
            return { created: r.created, context: r.context && withCapabilities(r.context) };
          },
          CREATED_ONCE,
        ],
        ['get', '/beats', ({ userId, query }) => queries.listBeats({ userId, query })],
        ['get', '/navigation/legacy', ({ userId, query }) => queries.resolveLegacyNavigation({ userId, query })],
        ['get', '/facets', ({ userId, query }) => queries.listFacets({ userId, query })],
        ['get', '/beats/:id', ({ userId, params }) => queries.getBeat({ userId, beatId: params.id }), { etag: (beat) => beat.etag }],
        ['get', '/beats/:id/files', ({ userId, params, query }) => queries.listBeatFiles({ userId, beatId: params.id, query })],
        [
          'post',
          '/query-sets',
          ({ userId, b }) => {
            const query = b.query && typeof b.query === 'object' ? b.query : {};
            return queries.createQuerySet({ userId, query, consumer: b.consumer || {} });
          },
          CREATED_ONCE,
        ],
        ['get', '/query-sets/:id', ({ userId, params }) => queries.getQuerySet({ userId, setId: params.id })],
        ['post', '/query-sets/:id/cancel', ({ userId, params }) => queries.cancelQuerySet({ userId, setId: params.id })],
        ['post', '/query-sets/:id/release', ({ userId, params }) => queries.releaseQuerySet({ userId, setId: params.id })],
      ],
    },
  ];
}

// T07 — mutaciones (C5/C6, r4 §4/§6). Validación antes de la transacción; errores estables; nunca Telegram.
function commandBlocks({ commands, operations, purge, publicSide }) {
  // Ola 4: `sharing` (público o privado) solo existe con el lado público montado; sin él, pedirlo es pedir algo que no existe.
  const sharingOf = (b) => {
    if (b.sharing === undefined) return {};
    if (!publicSide) throw notFound('route');
    return { sharing: b.sharing };
  };
  // Una operación por su tipo: purga (T15, C9: el worker enumera y borra), subida (C7) o lote de beats.
  function createOperation({ res, order, b }) {
    if (b.kind === 'PURGE') {
      if (!purge) return refuse(res, 501, { error: 'purge is not mounted', code: 'NOT_IMPLEMENTED' });
      const items = Array.isArray(b.beatIds);
      return purge.requestPurge({ ...order(), scope: items ? 'ITEMS' : b.scope || 'ALL_TRASH', beatIds: items ? b.beatIds : null });
    }
    if (['IMPORT', 'REPLACE'].includes(b.kind)) {
      if (!operations) return refuse(res, 501, { error: 'transfer operations are not mounted', code: 'NOT_IMPLEMENTED' });
      return operations.createOperation({ ...order(), intent: b });
    }
    if (!BULK_KINDS.includes(b.kind))
      return refuse(res, 400, {
        error: `unknown operation kind ${String(b.kind)}`,
        code: 'INPUT_INVALID',
        detail: { reason: 'OPERATION_KIND' },
      });
    return commands.createOperation({
      ...order(),
      kind: b.kind,
      selectionId: b.selectionId,
      selectionVersion: b.selectionVersion,
      patch: b.patch,
      rename: b.rename,
      tagsOp: b.tagsOp,
      ...sharingOf(b),
    });
  }
  function getOperation({ userId, params: { id }, query }) {
    if (isPurge(id)) {
      if (!purge) throw notFound('operation');
      return purge.getPurge({ userId, purgeId: id });
    }
    if (isTransfer(id)) {
      if (!operations) throw notFound('operation');
      return operations.getOperation({ userId, operationId: id });
    }
    return commands.getOperation({
      userId,
      operationId: id,
      detailsAfter: typeof query.detailsAfter === 'string' ? query.detailsAfter : null,
    });
  }
  function cancelOperation({ fence, params: { id } }) {
    if (isPurge(id) && purge) return purge.cancelPurge({ ...fence(), purgeId: id });
    if (isTransfer(id) && operations) return operations.cancelOperation({ ...fence(), operationId: id });
    return commands.cancelOperation({ ...fence(), operationId: id });
  }

  return [
    {
      mountIf: Boolean(commands),
      rows: [
        [
          'patch',
          '/beats/:id',
          ({ order, ifMatch, params, b }) =>
            commands.patchBeat({
              ...order(),
              beatId: params.id,
              expectedVersion: b.expectedVersion,
              ifMatch: ifMatch() || null,
              patch: b.patch ?? b.set,
              ...sharingOf(b),
            }),
          { etag: ({ beat }) => beat && `W/"${beat.id.length}-${beat.version}"` },
        ],
        ['post', '/beats/trash', ({ order, b }) => commands.trashBeats({ ...order(), items: b.items })],
        ['post', '/beats/restore', ({ order, b }) => commands.restoreBeats({ ...order(), items: b.items })],
        [
          'post',
          '/selections',
          ({ fence, b }) =>
            commands.createSelection({
              ...fence(),
              setId: b.setId,
              sort: b.sort ?? 'rating',
              defaultSelected: b.defaultSelected ?? false,
              consumerId: b.consumerId,
            }),
          CREATED,
        ],
        [
          'get',
          '/selections/:id',
          ({ userId, params, query }) =>
            commands.getSelection({ userId, selectionId: params.id, beatIds: query.beatId === undefined ? [] : [query.beatId].flat() }),
        ],
        [
          'post',
          '/selections/:id/ops',
          ({ order, params, b }) =>
            commands.applySelectionOp({ ...order(), selectionId: params.id, selectionVersion: b.selectionVersion, op: b.op }),
        ],
        ['post', '/selections/:id/release', ({ fence, params }) => commands.releaseSelection({ ...fence(), selectionId: params.id })],
        ['post', '/tags/rename/preview', ({ userId, b }) => commands.previewTagRename({ userId, from: b.from, to: b.to })],
        [
          'post',
          '/tags/rename',
          ({ order, b }) => commands.createOperation({ ...order(), kind: 'TAG_RENAME', rename: { from: b.from, to: b.to } }),
          CREATED_ONCE,
        ],
        // Una purga aceptada es 202: queda en marcha (ENUMERATING) y la termina el worker.
        [
          'post',
          '/operations',
          async (call) => ({ kind: call.b.kind, operation: await createOperation(call) }),
          { status: ({ kind, operation: r }) => (!r.created ? 200 : kind === 'PURGE' ? 202 : 201), body: (r) => r.operation },
        ],
        ['get', '/operations/:id', getOperation],
        ['post', '/operations/:id/cancel', cancelOperation],
      ],
    },
  ];
}

module.exports = { readBlocks, commandBlocks };
