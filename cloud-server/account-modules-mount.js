'use strict';

// El punto de montaje: cada grupo de rutas de cuentas es un módulo instalable, montado aquí una sola vez sobre la
// autoridad compuesta (identity-authority). Contrato de un módulo:
//
//   { name, routes: [{ method, path, guards: [nombres en orden] }], mount(app, deps) }
//
// `deps` = { port, oauthFlows, epoch, actorOf, ...extra }. El montaje comprueba: nombre único, ninguna ruta declarada
// por dos módulos ni ya presente en la app, y que cada ruta declarada exista después de `mount`. Devuelve el inventario
// método/ruta/guardas que la prueba dorada compara (el orden de guardas es el declarado por el módulo).

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

function fail(message) {
  return Object.assign(new Error(`STOP: ${message}`), { code: 'ACCOUNT_MODULE_MOUNT_INVALID' });
}

function appRoutes(app) {
  const stack = app.router?.stack ?? app._router?.stack ?? [];
  const found = new Set();
  const walk = (layers, prefix) => {
    for (const layer of layers) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) found.add(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
      } else if (layer.handle?.stack) walk(layer.handle.stack, prefix);
    }
  };
  walk(stack, '');
  return found;
}

function mountAccountModules(app, { identity, modules, extra = {} } = {}) {
  if (!app || typeof app.use !== 'function') throw fail('an Express app is required');
  if (app.locals?.beatgalerAccountModules) throw fail('account modules are already mounted on this app');
  if (!identity || typeof identity.isOpen !== 'function' || identity.isOpen() !== true || !identity.port) {
    throw fail('account modules require the open PostgreSQL account authority');
  }
  if (!Array.isArray(modules) || modules.length === 0) throw fail('no account modules to mount');
  const deps = Object.freeze({ ...extra, port: identity.port, oauthFlows: identity.oauthFlows, epoch: identity.epoch,
    actorOf: identity.actorOf });
  const names = new Set();
  const declared = new Map();
  const before = appRoutes(app);
  for (const module of modules) {
    if (!module || typeof module.name !== 'string' || !module.name || typeof module.mount !== 'function'
        || !Array.isArray(module.routes) || module.routes.length === 0) {
      throw fail(`module ${module?.name ?? '?'} does not follow { name, routes, mount }`);
    }
    if (names.has(module.name)) throw fail(`module ${module.name} is listed twice`);
    names.add(module.name);
    for (const route of module.routes) {
      const method = String(route?.method ?? '').toLowerCase();
      if (!METHODS.has(method) || typeof route.path !== 'string' || !route.path.startsWith('/')
          || !Array.isArray(route.guards) || route.guards.some(guard => typeof guard !== 'string' || !guard)) {
        throw fail(`module ${module.name} declares an invalid route`);
      }
      const key = `${method.toUpperCase()} ${route.path}`;
      if (declared.has(key)) throw fail(`${key} is declared by ${declared.get(key).module} and ${module.name}`);
      if (before.has(key)) throw fail(`${key} is already mounted before ${module.name}`);
      declared.set(key, { module: module.name, guards: Object.freeze([...route.guards]) });
    }
  }
  for (const module of modules) module.mount(app, deps);
  const after = appRoutes(app);
  const missing = [...declared.keys()].filter(key => !after.has(key));
  if (missing.length) throw fail(`declared routes were not mounted: ${missing.join(', ')}`);
  const inventory = Object.freeze([...declared].map(([key, { module, guards }]) => `${key} :: ${module} :: ${guards.join(' > ')}`).sort());
  if (app.locals) app.locals.beatgalerAccountModules = inventory;
  return inventory;
}

// Adaptador para los módulos de A y B, que exportan fábricas `create*Routes(deps) → express.Router` sin prefijo.
// Las rutas se leen del propio router y cada una debe tener su cadena de guardas del inventario (account-route-inventory.js):
// una ruta del router sin entrada, o una entrada sin ruta, detiene el montaje. El router se monta una vez en la raíz.
function routerModule(name, router, guardsByRoute) {
  if (typeof router !== 'function' || !Array.isArray(router.stack)) throw fail(`module ${name} is not an Express router`);
  const found = [...appRoutes({ router })];
  const listed = Object.keys(guardsByRoute ?? {});
  const unlisted = found.filter(key => !listed.includes(key));
  const absent = listed.filter(key => !found.includes(key));
  if (unlisted.length || absent.length) {
    throw fail(`module ${name} inventory mismatch (unlisted: ${unlisted.join(', ') || '-'}; absent: ${absent.join(', ') || '-'})`);
  }
  const routes = found.map(key => {
    const [method, ...path] = key.split(' ');
    return { method, path: path.join(' '), guards: guardsByRoute[key] };
  });
  return Object.freeze({ name, routes, mount(app) { app.use(router); } });
}

module.exports = { appRoutes, mountAccountModules, routerModule };
