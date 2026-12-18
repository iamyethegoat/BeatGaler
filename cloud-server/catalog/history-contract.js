'use strict';

const { PATCH_FIELDS } = require('./metadata-rules');
const { CatalogQueryError, inputInvalid } = require('./cursor');

const HISTORY_PAGE = Object.freeze({ default: 20, max: 50 });
const COWORK = Object.freeze({
  states: Object.freeze(['PENDING', 'ACTIVE', 'CLOSED']),
  inviteDays: 7, mode: 'RESTRICTED', rights: 'LISTEN_DOWNLOAD', requiresFriend: true,
  editable: Object.freeze(PATCH_FIELDS.filter((field) => field !== 'rating')),
  current: Object.freeze(['LISTEN', 'DOWNLOAD', 'SAVE_COPY', 'PATCH', 'REPLACE']),
});
const ERRORS = Object.freeze({
  UNAUTHENTICATED: 401, NOT_FOUND: 404, INPUT_INVALID: 400, PRECONDITION_REQUIRED: 428,
  VERSION_CONFLICT: 409, CATALOG_ERA_MISMATCH: 409, CATALOG_EPOCH_STALE: 409, NAME_TAKEN: 409,
  IDEMPOTENCY_MISMATCH: 409, HISTORY_FILE_UNAVAILABLE: 409, PLAN_REQUIRED: 403,
  RATE_LIMITED: 429, CATALOG_UNAVAILABLE: 503,
});

// Strong decimal ETag on new commands. Existing PATCH accepts a different legacy form.
function expectedVersion(ifMatch, bodyVersion) {
  if (ifMatch == null) throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'If-Match required', {});
  const version = typeof ifMatch === 'string' && /^"([1-9][0-9]{0,17})"$/.exec(ifMatch)?.[1];
  if (!version || (bodyVersion !== undefined && bodyVersion !== version)) throw inputInvalid('IF_MATCH_MISMATCH');
  return version;
}

/** @typedef {{fields:string[],slots:string[]}} Changed
 * @typedef {{historyId:string,version:string,changed:Changed,actor:string|null,archivedAt:string}} HistorySummary
 * @typedef {{currentVersion:string,items:HistorySummary[],next:string|null}} HistoryList
 * @typedef {HistorySummary & {metadata:object,files:{slotKey:string,role:string,filename:string|null}[]}} HistoryDetail
 * @typedef {{slotKey:string}} AccessRequest
 * @typedef {{keepCurrentName?:true}} RestoreBody
 * @typedef {{beatId:string,version:string,revision:string,changed:Changed}} RestoreResult
 * @typedef {{friendId:string,beatId:string}|{friendId:string,folderId:string}} GrantRequest
 * @typedef {{grantId:string,state:'PENDING'|'ACTIVE'|'CLOSED',version:string}} GrantResult
 * @typedef {{era:string,epoch:string,version:string,grantVersion:string}} CoworkContext
 * @typedef {{error:string,code:keyof typeof ERRORS,detail:object}} ErrorBody
 * @example
 * // If-Match "8", restoring version "7" changes the live beat to "9".
 * const result = { beatId: 'b', version: '9', revision: '42', changed: { fields: ['tags'], slots: ['MASTER'] } };
 * const grant = { grantId: '00000000-0000-4000-8000-000000000001', state: 'ACTIVE', version: '2' };
 * const conflict = { error: 'beat changed', code: 'VERSION_CONFLICT', detail: { current_version: '9' } };
 */
module.exports = { HISTORY_PAGE, COWORK, ERRORS, expectedVersion };
