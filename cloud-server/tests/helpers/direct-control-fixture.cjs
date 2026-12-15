'use strict';

// An independent Direct control instance over the files named by the test's environment (pool, state, masters).
function createDirectFixture(options) {
  const { createDirectTransportControl } = require('../../direct-transport-control');
  return createDirectTransportControl(options);
}

module.exports = { createDirectFixture };
