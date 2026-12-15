'use strict';

// Values that PostgreSQL can store: check request data with these rules before writing it.

const { hasPgTextCharacters } = require('./pg-text-characters');
// Installation links share one PostgreSQL row. Applies only to new links; matches the length safeRequestId allows.
const MAX_NEW_INSTALLATION_ID_LENGTH = 160;
const MAX_INSTALLATIONS_PER_ACCOUNT = 1000;

function isStorableText(value) {
  return hasPgTextCharacters(String(value));
}

module.exports = { MAX_NEW_INSTALLATION_ID_LENGTH, MAX_INSTALLATIONS_PER_ACCOUNT, isStorableText };
