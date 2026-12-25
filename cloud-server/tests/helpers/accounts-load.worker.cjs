'use strict';

// server.js real (accounts-postgres.worker.cjs) que además responde por IPC `{ stats: true }` con el estado de sus pools
// de pg: total, inactivos, en espera y máximo de cada `application_name`. Solo lo usa accounts-load.integration.cjs.
const { Pool } = require('pg');

const pools = new Set();
const { connect } = Pool.prototype;
Pool.prototype.connect = function trackedConnect(...args) {
  pools.add(this);
  return connect.apply(this, args);
};

process.on('message', message => {
  if (!message?.stats) return;
  process.send({ pools: [...pools].map(pool => ({ name: pool.options.application_name, total: pool.totalCount,
    idle: pool.idleCount, waiting: pool.waitingCount, max: pool.options.max })) });
});

require('./accounts-postgres.worker.cjs');
