'use strict';
// El registro único de errores: una línea JSON en stderr por error inesperado, con el mismo identificador que recibe el navegador (X-Request-Id).
// Nunca lleva cuerpos, cabeceras, direcciones, correos ni enlaces: de la petición solo sale el patrón de la ruta, y del error solo código,
// mensaje (con lo dudoso tapado), nombres de función y las causas. El `detail` de PostgreSQL, que trae valores de filas, no se escribe.
const { AsyncLocalStorage } = require('node:async_hooks');

const scope = new AsyncLocalStorage();
const RECORDED = Symbol('recorded');
const STACK_FRAMES = 12;
const MAX_CAUSES = 3;
const REPEAT_MS = 60_000;
let lastStack = { key: null, at: 0 };

const IDENTIFIER = /^[A-Za-z_][A-Za-z_.$]{0,62}$/;
const CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const PLAIN_SEGMENT = /^(?:v\d+|[a-z]+(?:-[a-z]+)*)$/;
// Una palabra larga se queda solo si parece un nombre de código: snake_case, MAYÚSCULAS_CON_GUIONES o camelCase con palabras de 3 a 15 letras.
// Que sean todo letras no basta: uno de cada cien enlaces privados no lleva ni cifras ni guiones.
const CODE_NAME = /^(?:[a-z]{2,}[0-9]*(?:_[a-z0-9]+)+|[A-Z]{2,}[0-9]*(?:_[A-Z0-9]+)+|[A-Z]?[a-z]{2,14}(?:[A-Z][a-z]{2,14})*)$/;

function cleanText(value, { hideQuoted = false } = {}) {
  return String(value ?? '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/[^\s@<>"'`(),;:=]+@[^\s@<>"'`(),;:=]+/g, '<email>')
    .replace(/"([^"]*)"|'([^']*)'|`([^`]*)`/g, (whole, a, b, c) => (!hideQuoted && IDENTIFIER.test(a ?? b ?? c) ? whole : '<value>'))
    .replace(/[A-Za-z0-9_+/=-]{20,}/g, word => (CODE_NAME.test(word) ? word : '<secret>'))
    .slice(0, 500);
}

function messageOf(error) {
  // El texto de un JSON mal formado cita el cuerpo; el de un dato rechazado por PostgreSQL (clase 22), el dato.
  if (error instanceof SyntaxError) return 'invalid syntax';
  return cleanText(error.message, { hideQuoted: /^22/.test(String(error.code ?? '')) });
}

function framesOf(error) {
  const stack = String(error.stack ?? '');
  const start = stack.indexOf(String(error.message));
  return stack.slice(start < 0 ? 0 : start + String(error.message).length).split('\n')
    .filter(line => /^\s+at .+:\d+:\d+\)?$/.test(line)).slice(0, STACK_FRAMES)
    .map(line => line.trim().replaceAll(process.cwd(), ''));
}

function describe(error) {
  if (!(error instanceof Error) && typeof error?.message !== 'string') return { name: typeof error, code: null, message: cleanText(error) };
  const code = [error.code, error.type].find(value => CODE.test(String(value ?? ''))) ?? null;
  return { name: IDENTIFIER.test(error.name) ? error.name : 'Error', code, message: messageOf(error) };
}

function causesOf(error) {
  const causes = [];
  for (let next = error?.cause; next && causes.length < MAX_CAUSES && next !== error; next = next.cause) causes.push(next);
  return causes;
}

// El patrón de la ruta (/catalog/v1/beats/:id). Si la petición no llegó a una ruta, su camino con todo lo que no sea una palabra tapado.
function routeOf(req) {
  if (!req) return undefined;
  if (typeof req.route?.path === 'string') return `${maskPath(req.baseUrl)}${req.route.path}`;
  return maskPath(String(req.originalUrl ?? req.url ?? '').split('?')[0]);
}
function maskPath(path) {
  return String(path ?? '').split('/').map(part => (part === '' || (part.length <= 24 && PLAIN_SEGMENT.test(part)) ? part : ':x')).join('/');
}

function firstOfItsKind(key) {
  const now = Date.now();
  if (key === lastStack.key && now - lastStack.at < REPEAT_MS) return false;
  lastStack = { key, at: now };
  return true;
}

// `area`: qué parte del programa lo vio. Un error (o su causa) ya escrito no se repite al subir por las capas.
function recordError(area, error, fields = {}) {
  try {
    const causes = causesOf(error);
    const chain = [error, ...causes].filter(item => item !== null && typeof item === 'object');
    if (chain.some(item => item[RECORDED])) return;
    for (const item of chain) if (Object.isExtensible(item)) Object.defineProperty(item, RECORDED, { value: true });
    const { req, ...context } = scope.getStore() ?? {};
    const own = describe(error);
    const origin = causes.at(-1) ?? error;
    const frames = framesOf(origin instanceof Error ? origin : {});
    const entry = { at: new Date().toISOString(), area, ...context, method: req?.method, route: routeOf(req), ...own, ...fields,
      ...(causes.length && { causes: causes.map(describe) }),
      // Con la base caída cada petición trae el mismo error: la pila sale una vez por minuto.
      ...(firstOfItsKind(`${area}|${own.code}|${own.message}|${frames[0]}`) && { stack: frames }) };
    console.error(`[error] ${JSON.stringify(entry)}`);
  } catch { /* registrar nunca cambia el resultado */ }
}

// Todo error registrado dentro de `run` lleva este contexto: { requestId, req } en una petición, { jobId, kind } en un trabajo.
const withErrorContext = (context, run) => scope.run(context, run);

module.exports = { recordError, withErrorContext };
