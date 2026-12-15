"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createAuthAbuseControls } = require("../auth-abuse-controls");

function responseRecorder() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.payload = null;
  res.headers = {};
  res.status = code => { res.statusCode = code; return res; };
  res.json = payload => { res.payload = payload; return res; };
  res.setHeader = (key, value) => { res.headers[String(key).toLowerCase()] = String(value); };
  return res;
}

function authRequest({ ip = "127.0.0.1", identifier = "", tenantId = "" } = {}) {
  return {
    path: "/auth/login",
    headers: {},
    body: { identifier, tenantId },
    ip,
    socket: { remoteAddress: ip },
  };
}

async function invoke(control, req, status = 200) {
  const res = responseRecorder();
  let nextCalled = false;
  // The order of the composition (cloud-account-composition.js): the address first, then the target.
  await control.ip(req.path, req, res, () => control.target(req.path, req, res, () => { nextCalled = true; }));
  if (nextCalled) {
    res.statusCode = status;
    res.emit("finish");
  }
  return { res, nextCalled };
}

(async () => {
  // Credential-stuffing control: IP dimension.
  {
    const control = createAuthAbuseControls({ env: {
      BEATGALER_AUTH_RATE_IP_MAX: "1",
      BEATGALER_AUTH_RATE_ACCOUNT_MAX: "100",
      BEATGALER_AUTH_RATE_TENANT_MAX: "100",
      BEATGALER_AUTH_FAILURE_DELAY_MS: "0",
    }});
    assert.equal((await invoke(control, authRequest({ ip: "10.0.0.1", identifier: "a" }))).nextCalled, true);
    const blocked = await invoke(control, authRequest({ ip: "10.0.0.1", identifier: "b" }));
    assert.equal(blocked.res.statusCode, 429, "same IP must be rate limited independently of account");
    assert.ok(blocked.res.headers["retry-after"]);
  }

  // Credential-stuffing control: account dimension across IP rotation.
  {
    const control = createAuthAbuseControls({ env: {
      BEATGALER_AUTH_RATE_IP_MAX: "100",
      BEATGALER_AUTH_RATE_ACCOUNT_MAX: "1",
      BEATGALER_AUTH_RATE_TENANT_MAX: "100",
      BEATGALER_AUTH_FAILURE_DELAY_MS: "0",
    }});
    assert.equal((await invoke(control, authRequest({ ip: "10.0.0.1", identifier: "victim@example.test" }))).nextCalled, true);
    const blocked = await invoke(control, authRequest({ ip: "10.0.0.2", identifier: "victim@example.test" }));
    assert.equal(blocked.res.statusCode, 429, "same account must be rate limited across IP rotation");
  }

  // Tenant dimension across IP/account rotation.
  {
    const control = createAuthAbuseControls({ env: {
      BEATGALER_AUTH_RATE_IP_MAX: "100",
      BEATGALER_AUTH_RATE_ACCOUNT_MAX: "100",
      BEATGALER_AUTH_RATE_TENANT_MAX: "1",
      BEATGALER_AUTH_FAILURE_DELAY_MS: "0",
    }});
    assert.equal((await invoke(control, authRequest({ ip: "10.0.0.1", identifier: "a", tenantId: "tenant-a" }))).nextCalled, true);
    const blocked = await invoke(control, authRequest({ ip: "10.0.0.2", identifier: "b", tenantId: "tenant-a" }));
    assert.equal(blocked.res.statusCode, 429, "tenant must be rate limited across IP/account rotation");
  }

  // Progressive delay is asynchronous/injected and grows after auth failures.
  {
    const delays = [];
    const control = createAuthAbuseControls({
      env: {
        BEATGALER_AUTH_RATE_IP_MAX: "100",
        BEATGALER_AUTH_RATE_ACCOUNT_MAX: "100",
        BEATGALER_AUTH_RATE_TENANT_MAX: "100",
        BEATGALER_AUTH_FAILURE_DELAY_MS: "7",
        BEATGALER_AUTH_FAILURE_DELAY_MAX_MS: "100",
      },
      sleep: async ms => { delays.push(ms); },
    });
    const req = authRequest({ identifier: "stuffing-target" });
    await invoke(control, req, 401);
    await invoke(control, req, 401);
    await invoke(control, req, 401);
    assert.deepEqual(delays, [7, 14], "failed credentials must receive progressive non-blocking delays");
  }

  // E18: two compositions in one process do not share rate-limit counters.
  {
    const env = { BEATGALER_AUTH_RATE_IP_MAX: "1", BEATGALER_AUTH_FAILURE_DELAY_MS: "0" };
    const controlsA = createAuthAbuseControls({ env });
    const controlsB = createAuthAbuseControls({ env });
    assert.equal((await invoke(controlsA, authRequest({ ip: "10.9.9.9" }))).nextCalled, true);
    assert.equal((await invoke(controlsA, authRequest({ ip: "10.9.9.9" }))).res.statusCode, 429);
    assert.equal((await invoke(controlsB, authRequest({ ip: "10.9.9.9" }))).nextCalled, true, "B must not inherit A's counters");
  }

  console.log("PASS F1 6.2 abuse controls: scoped limits, isolated counters and asynchronous failure delays");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
