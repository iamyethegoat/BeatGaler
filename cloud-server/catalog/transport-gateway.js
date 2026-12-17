'use strict';
// T11 — Adaptador preciso del contrato de envío Telegram para el gateway de medios (NATIVO r2.1 §8.6; CONTRATO C7.3–C7.8 y C10).
// Sin red propia y sin importar el SDK: recibe `sdk = { Api, bigInt }` (gramjs `telegram` 2.26.x + `big-integer`) y un `client`
// con `invoke(request)` / `uploadFile(...)`. Toda credencial vive en el proceso del gateway; ningún cliente nativo la recibe.
// Evidencia: hasta que exista sandbox autorizado (G2), toda regla marcada ASSUMED es una hipótesis fail-closed, no una garantía.
const crypto = require('crypto');

class GatewayError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = 'GatewayError'; this.code = code; Object.assign(this, extra); }
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const RANDOM_ID_RE = /^-?(0|[1-9][0-9]{0,18})$/;
// Misma gramática que operations.js (createOperation): el cliente usa 'MASTER:0', 'FILES:0:0', 'ARTWORK:0' (T12/T16 hallazgo V09).
const PART_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const OPERATION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CAPTION_PREFIX = 'catalog:v1';
const CAPTION_RE = /^catalog:v1 op=([A-Za-z0-9_-]{1,80}) part=([A-Za-z0-9._:-]{1,64})$/;
// E75: marcador del documento MAIN de prefijos. Lo envía el NAVEGADOR por Direct B; el gateway solo lo comprueba (verifyMessage), nunca lo envía.
const PACK_CAPTION_RE = /^catalog:v1 pack=(pk-[A-Za-z0-9_-]{1,60})$/;
// Ola 4: marcador de la foto de perfil (S7), por el mismo camino que el MAIN.
const IMAGE_CAPTION_RE = /^catalog:v1 image=(pi-[0-9a-f-]{36})$/;
function imageCaptionFor(imageId) { const c = `${CAPTION_PREFIX} image=${imageId}`; if (!IMAGE_CAPTION_RE.test(c)) throw new GatewayError('IMAGE_ID_INVALID', 'invalid image id', { transient: false, effectPossible: false, classification: { kind: 'PERMANENT', effectPossible: false } }); return c; }
function packCaptionFor(packId) { const c = `${CAPTION_PREFIX} pack=${packId}`; if (!PACK_CAPTION_RE.test(c)) throw new GatewayError('PACK_ID_INVALID', 'invalid pack id', { transient: false, effectPossible: false, classification: { kind: 'PERMANENT', effectPossible: false } }); return c; }

const SDK_CONTRACT = Object.freeze({
  package: 'telegram',
  versionRange: '2.26.x',
  long: 'big-integer BigInteger: int64 con signo, 8 bytes little-endian en el TL',
  requests: Object.freeze(['messages.SendMedia', 'messages.Search', 'messages.GetMessages', 'channels.GetMessages']),
  caption: `${CAPTION_PREFIX} op=<operationId> part=<partKey>`,
  randomIdVisibility: 'random_id solo aparece en la respuesta del envío (UpdateMessageID); un Message no lo conserva. La reconciliación posterior busca por caption + remitente + tamaño, y solo con sesión de usuario (MASTER): un bot no puede llamar a messages.Search (D12).',
});

// C7.8: reenviar una parte cuyo envío quedó incierto está prohibido hasta que T11 demuestre en sandbox real la deduplicación por
// random_id para esa identidad, SDK y sesión. Un error RPC explícito es la respuesta a esa petición (no hubo efecto): se puede
// repetir con la misma identidad tras la espera (ASSUMED por protocolo; se confirma en sandbox). Una respuesta perdida pudo tener
// efecto: RECONCILE, nunca reenvío.
const RESEND_POLICY = Object.freeze({ uncertain: 'BLOCKED', afterExplicitRejection: 'RETRY_SAME_IDENTITY', evidence: 'NONE_REAL', provenance: 'T11 fase A (fakes); G2 pendiente' });

// Tabla de errores RPC → clase y acción. Patrones sobre `errorMessage` de gramjs (RPCError) o `code`/`message` de errores de red.
const ERROR_TABLE = Object.freeze([
  { re: /^FLOOD_WAIT_(\d+)$/, kind: 'REJECTED', action: 'RETRY_SAME_IDENTITY_AFTER_WAIT' },
  { re: /^SLOWMODE_WAIT_(\d+)$/, kind: 'REJECTED', action: 'RETRY_SAME_IDENTITY_AFTER_WAIT' },
  { re: /^(FILE_REFERENCE_EXPIRED|FILE_PART_\d+_MISSING|FILE_PARTS_INVALID|FILE_PART_INVALID|FILE_PART_SIZE_INVALID|MEDIA_EMPTY|[A-Z_]+_MIGRATE_\d+)$/, kind: 'REJECTED', action: 'RETRY_SAME_IDENTITY_AFTER_REUPLOAD' },
  { re: /^RANDOM_ID_DUPLICATE$/, kind: 'DUPLICATE_IDENTITY', action: 'RECONCILE' },
  { re: /^(CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|CHAT_SEND_MEDIA_FORBIDDEN|CHAT_RESTRICTED|USER_BANNED_IN_CHANNEL|CHANNEL_PRIVATE|CHANNEL_INVALID|PEER_ID_INVALID|CHAT_ID_INVALID|INPUT_USER_DEACTIVATED|MESSAGE_TOO_LONG|MEDIA_INVALID|DOCUMENT_INVALID|MEDIA_CAPTION_TOO_LONG|TOPIC_CLOSED|TOPIC_DELETED|MSG_ID_INVALID|MESSAGE_ID_INVALID|MESSAGE_DELETE_FORBIDDEN)$/, kind: 'PERMANENT', action: 'BLOCK' },
  { re: /^(AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_PERM_EMPTY|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|USER_DEACTIVATED_BAN|API_ID_INVALID|ACTIVE_USER_REQUIRED|BOT_INVALID)$/, kind: 'REVOKED', action: 'FENCE_REVOKED' },
]);
const UNCERTAIN_RE = /(ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|TIMEOUT|TIMED ?OUT|NOT CONNECTED|DISCONNECT|RPC_CALL_FAIL|RPC_MCGET_FAIL|INTERNAL|MSG_WAIT_FAILED|WORKER_BUSY|-503)/i;

function toInt(v) { if (v == null) return null; const n = Number(typeof v === 'object' ? v.toString() : v); return Number.isSafeInteger(n) ? n : null; }
function longToText(v) { if (v == null) return null; const s = typeof v === 'object' ? v.toString() : String(v); return RANDOM_ID_RE.test(s) ? s : null; }

function randomIdToLong(text, bigInt) {
  if (typeof text !== 'string' || !RANDOM_ID_RE.test(text)) throw new GatewayError('RANDOM_ID_INVALID', 'random_id must be a signed int64 in decimal text', { transient: false });
  const v = BigInt(text);
  if (v < INT64_MIN || v > INT64_MAX) throw new GatewayError('RANDOM_ID_INVALID', 'random_id out of int64 range', { transient: false });
  return bigInt(text);
}
// Identidad de envío nueva (C7.3): int64 con signo uniforme, en texto, para persistir ANTES de cualquier efecto.
function newRandomId() { return crypto.randomBytes(8).readBigInt64BE(0).toString(); }

// ADR-0005: en Telegram el documento de una parte no dice nada del beat: nombre `<opId>.<partKey>.bin` y mime neutro (los reales viven en
// PostgreSQL y vuelven con el acceso). M1 (Telegram real) encontró el nombre del beat y audio/mpeg en el cajón.
const STORED_MIME = 'application/octet-stream';
function storedDocumentFor({ operationId, partKey } = {}) {
  captionFor({ operationId, partKey }); // mismas validaciones que el marcador del caption
  return { filename: `${operationId}.${partKey}.bin`, mime: STORED_MIME };
}

function captionFor({ operationId, partKey } = {}) {
  // Validación previa a cualquier efecto: se declara sin efecto posible y permanente (nunca UNCERTAIN ni reconcile).
  if (typeof operationId !== 'string' || !OPERATION_ID_RE.test(operationId)) throw new GatewayError('OPERATION_ID_INVALID', 'operationId is required for the caption marker', { transient: false, effectPossible: false, classification: { kind: 'PERMANENT', effectPossible: false } });
  if (typeof partKey !== 'string' || !PART_KEY_RE.test(partKey)) throw new GatewayError('PART_KEY_INVALID', 'partKey is required for the caption marker', { transient: false, effectPossible: false, classification: { kind: 'PERMANENT', effectPossible: false } });
  return `${CAPTION_PREFIX} op=${operationId} part=${partKey}`;
}
function parseCaption(text) { const m = typeof text === 'string' ? CAPTION_RE.exec(text.trim()) : null; return m ? { operationId: m[1], partKey: m[2] } : null; }

// ---------- Peticiones TL exactas (gramjs 2.26.x) ----------
function buildSearch(sdk, { peer, fromId, caption, limit = 20, minDate = 0, maxDate = 0 } = {}) {
  const { Api, bigInt } = sdk;
  if (!peer) throw new GatewayError('SEARCH_INPUT_INVALID', 'peer is required', { transient: false });
  if (!parseCaption(caption)) throw new GatewayError('CAPTION_INVALID', 'caption must be the catalog:v1 marker', { transient: false });
  const lim = Math.min(Math.max(1, Number(limit) | 0), 100);
  return new Api.messages.Search({ peer, q: caption, fromId: fromId || undefined, filter: new Api.InputMessagesFilterEmpty(), minDate: Number(minDate) | 0, maxDate: Number(maxDate) | 0, offsetId: 0, addOffset: 0, limit: lim, maxId: 0, minId: 0, hash: bigInt(0) });
}
function buildGetMessages(sdk, { peer, messageId, channel = false } = {}) {
  const { Api } = sdk;
  const id = toInt(messageId);
  if (!id || id <= 0) throw new GatewayError('MESSAGE_ID_INVALID', 'messageId must be a positive integer', { transient: false });
  const ids = [new Api.InputMessageID({ id })];
  if (channel) { if (!peer) throw new GatewayError('GET_INPUT_INVALID', 'channel peer is required', { transient: false }); return new Api.channels.GetMessages({ channel: peer, id: ids }); }
  return new Api.messages.GetMessages({ id: ids });
}

// ---------- Clasificación de errores ----------
// gramjs materializa los errores conocidos como subclases (`FloodWaitError` con `seconds`, `FileMigrateError` con `newDc`,
// `ChatWriteForbiddenError`…) cuyo `errorMessage` es la base ('FLOOD'); el nombre de clase se vuelve a convertir al código TL.
function classNameToCode(error) {
  const name = error && error.constructor && typeof error.constructor.name === 'string' ? error.constructor.name : '';
  if (!/^[A-Z][A-Za-z0-9]+Error$/.test(name) || name === 'RPCError' || name === 'Error' || name === 'TypeError') return null;
  const base = name.slice(0, -'Error'.length).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toUpperCase();
  if (Number.isFinite(error.seconds) && /_WAIT$/.test(base)) return `${base}_${Math.max(0, Math.floor(error.seconds))}`;
  if (Number.isFinite(error.newDc) && /_MIGRATE$/.test(base)) return `${base}_${error.newDc}`;
  return base;
}
function classifyError(error) {
  const candidates = [classNameToCode(error), error && error.errorMessage, error && error.code, error && error.message].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  for (const c of candidates) {
    for (const row of ERROR_TABLE) {
      const m = row.re.exec(c);
      if (!m) continue;
      const seconds = m[1] != null && /^\d+$/.test(m[1]) ? Number(m[1]) : (Number.isFinite(error?.seconds) ? Number(error.seconds) : 0);
      const transient = row.kind === 'REJECTED' || row.kind === 'DUPLICATE_IDENTITY';
      return { kind: row.kind, action: row.action, code: c, retryAfterMs: row.action === 'RETRY_SAME_IDENTITY_AFTER_WAIT' ? Math.max(1000, seconds * 1000) : 0, effectPossible: row.kind === 'DUPLICATE_IDENTITY', transient, evidence: 'ASSUMED' };
    }
  }
  const text = candidates.join(' ');
  const uncertain = UNCERTAIN_RE.test(text) || candidates.length === 0;
  // Fail-closed: cualquier error no clasificado se trata como respuesta perdida (el efecto pudo ocurrir).
  return { kind: 'UNCERTAIN', action: 'RECONCILE', code: candidates[0] || 'UNKNOWN', retryAfterMs: 60_000, effectPossible: true, transient: true, evidence: uncertain ? 'ASSUMED' : 'UNCLASSIFIED' };
}

// ---------- Lectura de mensajes del proveedor ----------
// Chat del mensaje en la forma del catálogo: canal → -100<id>, grupo básico → -<id>, usuario → <id>; null si el proveedor no lo da.
function peerChatId(p) {
  if (!p) return null;
  if (p.channelId != null) return `-100${String(p.channelId)}`;
  if (p.chatId != null) return `-${String(p.chatId)}`;
  return p.userId != null ? String(p.userId) : null;
}
function describeMessage(m) {
  if (!m || m.className === 'MessageEmpty' || m.className === 'MessageService') return null;
  const doc = m.media && m.media.document;
  if (!doc || doc.className === 'DocumentEmpty') return null;
  const chatId = peerChatId(m.peerId);
  const from = m.fromId || null;
  // D12: una publicación de canal no trae from_id (o trae el propio canal) y otro bot la ve con out=false: no hay remitente (senderId = null).
  // Quién la envió lo dice el arriendo en SQL, no Telegram.
  const fromChannel = from && from.channelId != null ? `-100${String(from.channelId)}` : null;
  const ownChannelPost = !from ? m.peerId != null && m.peerId.channelId != null : fromChannel != null && fromChannel === chatId;
  const fromId = !from || ownChannelPost ? null : (from.userId != null ? from.userId : from.channelId);
  const senderId = fromId != null ? String(fromId) : null;
  const fileName = Array.isArray(doc.attributes) ? (doc.attributes.find((a) => a && a.className === 'DocumentAttributeFilename') || {}).fileName ?? null : null;
  return { messageId: toInt(m.id), documentId: longToText(doc.id), size: toInt(doc.size), out: m.out === true, post: m.post === true || ownChannelPost, senderId, chatId, caption: typeof m.message === 'string' ? m.message : '', date: toInt(m.date), fileName };
}
// Candidatos para reconciliar (C7.7): mismo marcador op/part, mismo remitente (propio, o publicación de canal sin remitente), mismo tamaño declarado.
function matchCandidates(messages, { operationId, partKey, senderId, declaredSize } = {}) {
  const want = captionFor({ operationId, partKey });
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    const d = describeMessage(m);
    if (!d || d.caption.trim() !== want) continue;
    if (senderId != null && d.senderId != null && d.senderId !== String(senderId)) continue;
    if (senderId != null && d.senderId == null && !d.out && !d.post) continue;
    if (Number.isSafeInteger(declaredSize) && d.size !== declaredSize) continue;
    out.push(d);
  }
  return out;
}
// 0 → UNCERTAIN (no demuestra que no se envió); 1 → ADOPT; >1 → AMBIGUOUS (BLOCKED: no elegir ni borrar por intuición).
function reconcileDecision(candidates) { const n = Array.isArray(candidates) ? candidates.length : 0; return n === 0 ? 'UNCERTAIN' : n === 1 ? 'ADOPT' : 'AMBIGUOUS'; }

function receiptFromUpdates(result, { randomId } = {}) {
  if (!result) return null;
  if (result.className === 'UpdateShortSentMessage') { const d = result.media && result.media.document ? describeMessage({ className: 'Message', id: result.id, out: true, media: result.media }) : null; const id = toInt(result.id); return id ? { messageId: id, documentId: d?.documentId ?? null, size: d?.size ?? null, randomId, complete: Boolean(d) } : null; }
  const updates = Array.isArray(result.updates) ? result.updates : (typeof result.className === 'string' && /^Update/.test(result.className) ? [result] : []);
  const idUpd = updates.find((u) => u && u.className === 'UpdateMessageID' && longToText(u.randomId) === randomId);
  const messageId = idUpd ? toInt(idUpd.id) : null;
  const msgUpd = updates.find((u) => u && (u.className === 'UpdateNewMessage' || u.className === 'UpdateNewChannelMessage' || u.className === 'UpdateNewScheduledMessage') && u.message && (messageId == null || toInt(u.message.id) === messageId));
  const d = msgUpd ? describeMessage(msgUpd.message) : null;
  if (messageId == null && !d) return null;
  return { messageId: messageId ?? d.messageId, documentId: d ? d.documentId : null, size: d ? d.size : null, randomId, complete: Boolean(d) };
}

// ---------- Gateway: interfaz de transporte del worker (T10). E77: SOLO metadatos del proveedor (verificar, reconciliar, borrar en purga,
// probar ausencia). El Cloud no envía ni descarga bytes de archivos: eso es navegador ↔ Telegram (Direct B); la lectura/envío de bytes para
// herramientas de operador y dobles de prueba vive en cloud-server/operator/telegram-file-io.js. ----------
function createTelegramGateway({ client, sdk, senderId, botId = null, resolvePeer, resolveSenderPeer = null, log = null } = {}) {
  if (!client || typeof client.invoke !== 'function') throw new GatewayError('CLIENT_INVALID', 'client.invoke is required', { transient: false });
  if (!sdk || !sdk.Api || typeof sdk.bigInt !== 'function') throw new GatewayError('SDK_INVALID', 'sdk { Api, bigInt } is required', { transient: false });
  if (typeof resolvePeer !== 'function') throw new GatewayError('PEER_RESOLVER_INVALID', 'resolvePeer(chatId) is required', { transient: false });
  if (senderId == null || !/^[0-9]{1,20}$/.test(String(senderId))) throw new GatewayError('SENDER_INVALID', 'senderId must be the numeric Telegram id of the gateway bot', { transient: false });
  const sid = String(senderId);
  // T12: la identidad persistida en SQL para partes Direct es transport_bots.id (p. ej. 'Bot20'); el proveedor reporta el id numérico del bot.
  // Un remitente esperado igual al botId o vacío se compara contra el id numérico propio; cualquier otro (MASTER numérico) se compara literal.
  const expectedOf = (expected) => (expected == null || String(expected) === sid || (botId != null && String(expected) === String(botId)) ? sid : String(expected));
  const metrics = { uncertain: 0, rejected: 0, permanent: 0, revoked: 0, verifies: 0, searches: 0 };

  function failFromProvider(error, stage) {
    const c = classifyError(error);
    if (c.kind === 'REVOKED') metrics.revoked++; else if (c.kind === 'PERMANENT') metrics.permanent++; else if (c.kind === 'REJECTED') metrics.rejected++; else metrics.uncertain++;
    const code = c.kind === 'REVOKED' ? 'CREDENTIAL_REVOKED' : c.kind === 'PERMANENT' ? `${stage}_REJECTED_PERMANENT` : c.kind === 'REJECTED' ? `${stage}_REJECTED` : `${stage}_UNCERTAIN`;
    if (log && typeof log.warn === 'function') log.warn('catalog-gateway', { stage, code, kind: c.kind, rpc: c.code });
    return new GatewayError(code, `${stage}: ${c.code}`, { classification: c, transient: c.transient, retryAfterMs: c.retryAfterMs, status: c.kind === 'PERMANENT' || c.kind === 'REVOKED' ? 403 : undefined, resend: false });
  }

  // Verificación del proveedor independiente del recibo (C7.4–C7.5). sha256 remoto no se calcula aquí (bytes no descargados). Comprueba el
  // chat, el documento del recibo (si se da) y la marca del pie; el tamaño lo devuelve y lo compara recordVerification con el declarado.
  async function verifyMessage({ chatId, messageId, senderId: expectedSenderRaw = sid, documentId = null, operationId = null, partKey = null, packId = null, imageId = null } = {}) {
    const expectedSender = expectedOf(expectedSenderRaw);
    const { peer, channel } = await resolvePeer(chatId);
    metrics.verifies++;
    let res;
    try { res = await client.invoke(buildGetMessages(sdk, { peer, messageId, channel: Boolean(channel) })); } catch (error) { throw failFromProvider(error, 'VERIFY'); }
    const id = toInt(messageId);
    const d = (Array.isArray(res && res.messages) ? res.messages : []).map(describeMessage).find((x) => x && x.messageId === id);
    if (!d) throw new GatewayError('PROVIDER_MESSAGE_NOT_FOUND', 'the provider has no document message with that id', { transient: false, status: 404 });
    if (d.chatId != null && d.chatId !== String(chatId)) throw new GatewayError('PROVIDER_CHAT_MISMATCH', 'the message is not in the expected chat', { transient: false, status: 409 });
    // D12: sin remitente (publicación de canal) no se compara; el remitente sale del arriendo en SQL y la identidad, de la marca del pie.
    if (expectedSender != null && d.senderId != null && d.senderId !== String(expectedSender)) throw new GatewayError('PROVIDER_SENDER_MISMATCH', 'the message was not sent by the expected bot', { transient: false, status: 409 });
    if (d.senderId == null && (operationId == null || partKey == null) && packId == null && imageId == null) throw new GatewayError('PROVIDER_MARKER_REQUIRED', 'a message without sender is only verified against its catalog marker', { transient: false, status: 409 });
    if (documentId != null && d.documentId !== String(documentId)) throw new GatewayError('PROVIDER_DOCUMENT_MISMATCH', 'the message carries another document than the receipt', { transient: false, status: 409 });
    // E70 (Direct B): con identidad de operación, el mensaje DEBE llevar el marcador catalog:v1 de ESA parte. Un recibo del navegador no puede
    // apuntar a otro mensaje del mismo bot y tamaño (de otra operación o de un duplicado ajeno); sin identidad solo vale un mensaje con remitente.
    if (operationId != null && partKey != null && d.caption.trim() !== captionFor({ operationId, partKey })) throw new GatewayError('PROVIDER_CAPTION_MISMATCH', 'the message does not carry the catalog marker of this operation part', { transient: false, status: 409 });
    // E75: un MAIN de prefijos publicado por el navegador DEBE llevar el marcador de ESE paquete (solo metadatos; nunca se descargan sus bytes).
    if (packId != null && d.caption.trim() !== packCaptionFor(packId)) throw new GatewayError('PROVIDER_CAPTION_MISMATCH', 'the message does not carry the catalog marker of this prefix pack', { transient: false, status: 409 });
    if (imageId != null && d.caption.trim() !== imageCaptionFor(imageId)) throw new GatewayError('PROVIDER_CAPTION_MISMATCH', 'the message does not carry the catalog marker of this profile image', { transient: false, status: 409 });
    return { size: d.size, sha256: null, provider: 'telegram', messageId: d.messageId, documentId: d.documentId, fileName: d.fileName };
  }

  // Reconciliación (C7.7): búsqueda por marcador caption + remitente + tamaño. random_id no es consultable a posteriori (SDK_CONTRACT).
  // Solo con sesión de usuario (MASTER): el gateway de bots del Cloud responde SEARCH_UNSUPPORTED sin llamar aquí (D12).
  async function searchByRandomId({ chatId, senderId: expectedSenderRaw = sid, declaredSize, operationId, partKey } = {}) {
    if (!operationId || !partKey) throw new GatewayError('RECONCILE_IDENTITY_INCOMPLETE', 'operationId and partKey are required to reconcile', { transient: false });
    const expectedSender = expectedOf(expectedSenderRaw);
    const caption = captionFor({ operationId, partKey });
    const { peer } = await resolvePeer(chatId);
    const fromId = typeof resolveSenderPeer === 'function' ? await resolveSenderPeer(expectedSender) : undefined;
    metrics.searches++;
    let res;
    try { res = await client.invoke(buildSearch(sdk, { peer, fromId, caption, limit: 20 })); } catch (error) { throw failFromProvider(error, 'SEARCH'); }
    const size = Number.isSafeInteger(declaredSize) ? declaredSize : Number(declaredSize);
    return matchCandidates(res && res.messages, { operationId, partKey, senderId: expectedSender, declaredSize: Number.isSafeInteger(size) ? size : undefined }).map((c) => ({ messageId: c.messageId, documentId: c.documentId, size: c.size, sha256: null }));
  }

  // T15 (C9): borrado de un mensaje propio del bot. Nunca se llama sin journal externo persistido (lo garantiza catalog/purge.js).
  async function deleteMessage({ chatId, messageId } = {}) {
    const { peer, channel } = await resolvePeer(chatId);
    const id = toInt(messageId);
    if (!id) throw new GatewayError('MESSAGE_ID_INVALID', 'messageId is required', { transient: false });
    const req = channel ? new sdk.Api.channels.DeleteMessages({ channel: peer, id: [id] }) : new sdk.Api.messages.DeleteMessages({ id: [id], revoke: true });
    try { const r = await client.invoke(req); metrics.deletes = (metrics.deletes || 0) + 1; return { requested: true, ptsCount: toInt(r && r.ptsCount) ?? null }; } catch (error) { throw failFromProvider(error, 'DELETE'); }
  }
  // T15 (C9): prueba de ausencia por lector autorizado. Solo `MessageEmpty` para ese id en el peer correcto demuestra ausencia; un
  // resultado sin la entrada, un error RPC, un 403 o un timeout NO prueban nada (→ GatewayError, el purge queda UNCERTAIN).
  async function probeAbsence({ chatId, messageId } = {}) {
    const { peer, channel } = await resolvePeer(chatId);
    const id = toInt(messageId);
    let res;
    try { res = await client.invoke(buildGetMessages(sdk, { peer, messageId: id, channel: Boolean(channel) })); } catch (error) { throw failFromProvider(error, 'PROBE'); }
    const list = Array.isArray(res && res.messages) ? res.messages : [];
    const entry = list.find((m) => m && toInt(m.id) === id);
    metrics.probes = (metrics.probes || 0) + 1;
    if (!entry) throw new GatewayError('PROBE_UNVERIFIED', 'the provider returned no entry for that id: absence is not proven (wrong chat or unauthorized reader)', { transient: true, retryAfterMs: 30_000, status: 502 });
    if (entry.className === 'MessageEmpty') return { absent: true, evidence: 'MESSAGE_EMPTY' };
    const d = describeMessage(entry);
    return { absent: false, evidence: d ? 'DOCUMENT_PRESENT' : 'MESSAGE_PRESENT', size: d ? d.size : null };
  }
  return Object.freeze({ verifyMessage, searchByRandomId, deleteMessage, probeAbsence, metrics, senderId: sid, botId: botId == null ? null : String(botId), SDK_CONTRACT, RESEND_POLICY });
}

module.exports = Object.freeze({
  GatewayError, SDK_CONTRACT, RESEND_POLICY, ERROR_TABLE, CAPTION_PREFIX,
  newRandomId, randomIdToLong, longToText, toInt, captionFor, storedDocumentFor, STORED_MIME, parseCaption, packCaptionFor, PACK_CAPTION_RE, imageCaptionFor, IMAGE_CAPTION_RE,
  buildSearch, buildGetMessages, classifyError,
  describeMessage, matchCandidates, reconcileDecision, receiptFromUpdates,
  createTelegramGateway,
});
