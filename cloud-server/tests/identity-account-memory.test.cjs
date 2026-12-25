'use strict';

// Runs the common port suite against the memory adapter. The memory adapter has no locks: lock order,
// waits and races are out of its reach (PostgreSQL: identity-account-contract-postgres.integration.cjs).
const { MEMORY_PENDING, defineAccountContract } = require('./identity-account-contract.cjs');
const { createMemoryFixture } = require('./helpers/identity-memory.cjs');

defineAccountContract({ name: 'memory', pending: MEMORY_PENDING,
  create: () => createMemoryFixture({ pending: MEMORY_PENDING }) });
