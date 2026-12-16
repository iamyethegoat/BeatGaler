import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createGuardContext, mountAccountRouteGuards } = require("../cloud-server/account-route-guards.js");
const { installationOwner, installHttpContainment } = require("../cloud-server/http-containment.js");
const { createMemoryFixture } = require("../cloud-server/tests/helpers/identity-memory.cjs");
const { createSessionAuthority } = require("../cloud-server/session-authority.js");
const { resolveRequest } = require("../cloud-server/tests/helpers/session-fixtures.cjs");
function responseRecorder() {
  const res = { statusCode: 200, payload: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = payload => { res.payload = payload; return res; };
  return res;
}
function rawRequest({ token = "", headers = {}, body = {}, query = {} } = {}) {
  const req = { headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body };
  // Express 5 exposes req.query as a getter with no setter. Model that contract
  // so containment regressions fail if middleware ever assigns req.query again.
  Object.defineProperty(req, "query", { configurable: true, enumerable: true, get: () => query });
  return req;
}
function guard(req) {
  const res = responseRecorder(); let nextCalled = false;
  installationOwner(req, res, () => { nextCalled = true; });
  return { res, nextCalled };
}

const fixture = createMemoryFixture();
const userId = fixture.seed.user({ username: "tester", email: "tester@example.test" });
const installationId = "install_test";
const proof = { kind: "password", userId, generation: "1" };
const token = await fixture.port.sessions.issue({ userId, proof, installationId });
const unboundToken = await fixture.port.sessions.issue({ userId, proof });
const sessions = createSessionAuthority(fixture.port.sessions);
const request = options => resolveRequest(rawRequest(options), { sessions });

{
  const { res, nextCalled } = guard(await request());
  assert.equal(res.statusCode, 401); assert.equal(nextCalled, false);
}
{
  const { res, nextCalled } = guard(rawRequest({ token }));
  assert.equal(res.statusCode, 401); assert.equal(nextCalled, false, "an unresolved Bearer proves nothing");
}
{
  const req = await request({ token: unboundToken, headers: { "x-beatgaler-installation-id": installationId }, body: { beatgalerUserId: installationId } });
  const { res, nextCalled } = guard(req);
  assert.equal(res.statusCode, 403); assert.equal(nextCalled, false, "client ids cannot authorize an unbound session");
}
{
  const req = await request({ token, headers: { "x-beatgaler-installation-id": "other_install" }, body: { beatgalerUserId: "other_install" }, query: { beatgalerUserId: "other_install" } });
  const { nextCalled } = guard(req);
  assert.equal(nextCalled, true);
  assert.equal(req.body.beatgalerUserId, installationId, "the session's installation replaces the client's");
  assert.equal(req.query.beatgalerUserId, "other_install", "Express query hints remain read-only and are not trusted as canonical authority");
}
{
  const fakeExpress = { application: {} }; const registered = [];
  fakeExpress.application.post = function(route, ...handlers) { registered.push({ method: "post", route, handlers }); return this; };
  fakeExpress.application.get = function(route, ...handlers) { registered.push({ method: "get", route, handlers }); return this; };
  const guardContext = createGuardContext();
  installHttpContainment(guardContext);
  const app = Object.create(fakeExpress.application);
  mountAccountRouteGuards(app, undefined, guardContext);
  const handler = () => {};
  app.post("/events/ticket", handler);
  app.post("/telegram/connect/start", handler);
  app.get("/telegram/connect/status", handler);
  app.post("/image/fetch", handler);
  const handlersOf = (method, route) => registered.find(x => x.method === method && x.route === route).handlers;
  for (const [method, route] of [["post", "/events/ticket"], ["post", "/telegram/connect/start"], ["get", "/telegram/connect/status"]]) {
    assert.deepEqual(handlersOf(method, route), [installationOwner, handler], `installation authorization must precede ${method.toUpperCase()} ${route}`);
  }
  assert.deepEqual(handlersOf("post", "/image/fetch"), [handler], "routes that do not act for an installation are left as registered");
}

console.log("PASS regression-http-containment D6 authz");
