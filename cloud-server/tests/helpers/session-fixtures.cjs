'use strict';

const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createSessionSecurityRuntime } = require('../../session-security');
const { sha256String } = require('../../auth-helpers');

// Comparte en `req` el resultado que deja el resolvedor real (session-security) para esa credencial.
async function resolveRequest(req, { dataDir, now, sessions }) {
  const security = createSessionSecurityRuntime({ dataDir, ...(now && { now }), ...(sessions && { sessions }) });
  const res = { setHeader() {}, getHeader() {}, status() { return this; }, json() { return this; } };
  await security.requestMiddleware(req, res, () => {});
  return req;
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}

const noVault = { telegram_chat_id: null, title: null, created_at: null };
const sessionVaultFields = vault => ({
  vault_chat_id: vault?.telegram_chat_id ?? null, vault_title: vault?.title ?? null, vault_created_at: vault?.created_at ?? null,
});

// Puerto de sesiones, instalaciones y vaults en memoria, con la interfaz del de PostgreSQL. `calls` registra cada operación.
// `before[operación]` se espera antes de aplicarla (la respuesta de PG o el COMMIT); si rechaza, no se aplica nada.
// `after[operación]` se espera con la operación ya aplicada: si rechaza, se pierde el acuse. `owners` es instalación →
// usuario; `reserved`, instalación → token; `vaults`, usuario → fila del vault, y `attempts`, usuario → intento.
function createMemorySessionPort({ userExists = () => true } = {}) {
  const rows = new Map();
  const owners = new Map();
  const reserved = new Map();
  const vaults = new Map();
  const attempts = new Map();
  const calls = [];
  const before = {};
  const after = {};
  async function run(operation, input, apply) {
    calls.push([operation, input]);
    await before[operation]?.(input);
    const result = apply();
    await after[operation]?.(input, result);
    return result;
  }
  const live = row => row && row.expires_at > Date.now() && userExists(row.user_id);
  function bind({ installationId, token = null }, userId) {
    const ownerId = owners.get(installationId);
    if (ownerId && ownerId !== userId) throw failure('INSTALLATION_CONFLICT');
    if (!ownerId && token !== null && reserved.get(installationId) !== token) throw failure('INSTALLATION_RESERVATION_LOST');
    if (!ownerId && token === null && reserved.has(installationId)) throw failure('INSTALLATION_CLAIM_BUSY');
    owners.set(installationId, userId);
    reserved.delete(installationId);
  }
  function requireLive({ userId, sessionHash }) {
    const row = rows.get(sessionHash);
    if (!live(row) || row.user_id !== userId) throw failure('SESSION_INVALID');
    return row;
  }
  const unbind = ({ userId, installationId }) => owners.get(installationId) === userId && owners.delete(installationId);
  const installations = {
    check: async ({ installationId, userId }) => owners.get(installationId) !== userId,
    owner: id => run('owner', id, () => owners.get(id) ?? null),
    list: userId => run('listInstallations', userId, () => [...owners].filter(([, owner]) => owner === userId).map(([id]) => id)),
    reserve: input => run('reserve', input, () => {
      const ownerId = owners.get(input.installationId);
      if (ownerId) return ownerId === input.userId ? 'owned' : 'conflict';
      if (![undefined, input.token].includes(reserved.get(input.installationId))) return 'busy';
      reserved.set(input.installationId, input.token);
      return 'reserved';
    }),
    renew: input => run('renew', input, () => {
      const ownerId = owners.get(input.installationId);
      if (ownerId ? ownerId !== input.userId : reserved.get(input.installationId) !== input.token) {
        throw failure('INSTALLATION_RESERVATION_LOST');
      }
    }),
    release: input => run('release', input, () => reserved.get(input.installationId) === input.token
      && reserved.delete(input.installationId)),
    link: input => run('link', input, () => {
      const row = requireLive(input);
      bind(input.installation, input.userId);
      row.installation_id = input.installation.installationId;
    }),
    linkNewAccount: input => run('linkNewAccount', input, () => bind(input.installation, input.userId)),
    unlink: input => run('unlink', input, () => {
      if (requireLive(input).installation_id !== input.installationId) throw failure('INSTALLATION_NOT_AUTHORIZED');
      return unbind(input);
    }),
  };
  function requireUser(userId) {
    if (!userExists(userId)) throw failure('SESSION_INVALID');
  }
  const vaultOperations = {
    read: userId => run('readVault', userId, () => (userExists(userId) && vaults.get(userId)) || null),
    flush: () => run('flush', undefined, () => {}),
    begin: input => run('begin', input, () => {
      requireUser(input.userId);
      if (vaults.has(input.userId)) return { status: 'assigned', vault: vaults.get(input.userId) };
      if (attempts.has(input.userId)) return { status: 'pending' };
      if (new Set([...vaults.keys(), ...attempts.keys()]).size >= input.limit) return { status: 'full' };
      attempts.set(input.userId, { attempt_id: input.attemptId, created_chat_id: null });
      return { status: 'create' };
    }),
    assign: input => run('assign', input, () => {
      const { userId, chatId, title, createdAt, attemptId } = input;
      const attempt = attempts.get(userId);
      if (attemptId !== undefined) {
        if (attempt?.attempt_id !== attemptId || (attempt.created_chat_id ?? chatId) !== chatId) throw failure('IDENTITY_TX_ABORTED');
        attempt.created_chat_id = chatId;
      }
      requireUser(userId);
      const taken = [...vaults].some(([owner, vault]) => owner !== userId && vault.telegram_chat_id === chatId);
      if (!vaults.has(userId) && !taken) vaults.set(userId, { telegram_chat_id: chatId, title, created_at: new Date(createdAt) });
      const vault = vaults.get(userId);
      return vault?.telegram_chat_id === chatId ? { status: 'assigned', vault } : { status: 'conflict' };
    }),
    cancel: input => run('cancel', input, () => {
      const attempt = attempts.get(input.userId);
      return !vaults.has(input.userId) && attempt?.attempt_id === input.attemptId && attempt.created_chat_id === null
        && attempts.delete(input.userId);
    }),
  };
  return {
    rows, owners, reserved, attempts, calls, before, after, installations, vaultRows: vaults, vaults: vaultOperations,
    count: operation => calls.filter(([name]) => name === operation).length,
    resolve: hash => run('resolve', hash, () => {
      const row = rows.get(hash);
      if (!live(row)) return null;
      const own = row.installation_id && owners.get(row.installation_id) === row.user_id;
      return { ...row, installation_id: row.installation_id ?? null, installation_linked_at: own ? new Date(1000) : null,
        ...sessionVaultFields(vaults.get(row.user_id)) };
    }),
    issue: input => run('issue', input, () => {
      if (input.isPasswordOverrideCurrent && !input.isPasswordOverrideCurrent()) {
        throw failure('SESSION_INVALID');
      }
      if (input.installation) bind(input.installation, input.userId);
      const token = randomBytes(32).toString('base64url');
      rows.set(sha256String(token), {
        session_key_hash: sha256String(token), user_id: input.userId, created_at: new Date(), expires_at: new Date(Date.now() + 60_000),
        installation_id: input.installation?.installationId ?? null,
      });
      return token;
    }),
    revoke: input => run('revoke', input, () => {
      const row = rows.get(input.sessionHash);
      if (row?.user_id !== input.userId) return 0;
      if ((row.installation_id ?? input.installationId) === input.installationId) unbind(input);
      return Number(rows.delete(input.sessionHash));
    }),
    revokeAll: input => run('revokeAll', input, () => [...rows.values()]
      .filter(row => row.user_id === input.userId && row.session_key_hash !== (input.exceptHash ?? null))
      .map(row => rows.delete(row.session_key_hash)).length),
    list: userId => run('list', userId, () => [...rows.values()].filter(row => row.user_id === userId && live(row))),
  };
}

// Doble de `pg.Pool` para el SQL de sesiones de identity-accounts, identity-installations e identity-vaults. `rows`
// contiene las sesiones confirmadas; `installations`, los vínculos y reservas; `vaults` y `attempts`, la fila del vault y
// la del intento de cada usuario. No simula bloqueos: las carreras se prueban con PostgreSQL. `before.owner`,
// `before.vault`, `before.userLock`, `before.reserve`, `before.renew`, `before.begin`, `before.assign`, `before.cancel` y
// `before.sessionCommit` se esperan antes de la lectura, la reserva, la renovación, la primera sentencia propia de ese
// comando del vault o un COMMIT que cambia sesiones. `after.commit` se ejecuta con un COMMIT ya aplicado: si rechaza, se
// pierde el acuse. `acquired` cuenta los clientes pedidos y `borrowed`, los que siguen prestados.
function createSessionPoolDouble({ userExists = () => true } = {}) {
  const rows = new Map();
  const installations = new Map();
  const vaults = new Map();
  const attempts = new Map();
  const statements = [];
  const before = {};
  const after = {};
  const commandIds = new Map();
  const double = { rows, installations, vaults, attempts, statements, before, after, borrowed: 0, acquired: 0 };
  const ownerRows = installation => ({ rows: installation?.user_id ? [{ user_id: installation.user_id }] : [] });
  double.query = async (sql, values = []) => {
    statements.push(sql);
    if (sql.startsWith('SELECT i.user_id FROM account_installations')) {
      await before.owner?.(values[0]);
      return ownerRows(installations.get(values[0]));
    }
    if (sql.startsWith('SELECT count(*)::int AS total FROM account_installations')) {
      return { rows: [{ total: [...installations.values()].filter(row => row.user_id === values[0]).length }] };
    }
    if (sql.startsWith('SELECT i.installation_id FROM account_installations')) {
      return { rows: [...installations].filter(([, row]) => row.user_id === values[0]).map(([id]) => ({ installation_id: id })) };
    }
    if (/^SELECT v\.telegram_chat_id[^]* FROM vaults AS v WHERE/.test(sql)) {
      await before.vault?.(values[0]);
      const vault = userExists(values[0]) && vaults.get(values[0]);
      return { rows: vault ? [vault] : [] };
    }
    return { rows: [], rowCount: 1 };
  };

  // Lo mismo para las sentencias sobre `vaults` y `vault_creations`. `staged` guarda las filas nuevas de la transacción.
  async function applyVault(text, values, staged) {
    const [userId, second, third, title, createdAt] = values;
    const current = (map, changes, id) => (changes.has(id) ? changes.get(id) : map.get(id)) ?? null;
    const vault = current(vaults, staged.vaults, userId);
    const attempt = current(attempts, staged.attempts, userId);
    const one = row => ({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
    // E5 §3.2: the capacity is the two-integer key (2, 0).
    if (text === 'SELECT pg_advisory_xact_lock($1::integer, $2::integer)' && values[0] === 2 && values[1] === 0) {
      await before.begin?.();
      return one({});
    }
    if (text.includes(' AS occupied')) {
      return one({ ...(vault ?? noVault), attempt_id: attempt?.attempt_id ?? null,
        occupied: String(new Set([...vaults.keys(), ...attempts.keys()]).size) });
    }
    if (text.startsWith('INSERT INTO vault_creations')) {
      staged.attempts.set(userId, { attempt_id: second, created_chat_id: null });
      return one({});
    }
    if (text.startsWith('INSERT INTO vaults')) {
      const [, owner, chatId] = values;
      await before.assign?.(owner);
      const taken = [...vaults].some(([id, row]) => id === owner || row.telegram_chat_id === chatId);
      if (!taken) staged.vaults.set(owner, { telegram_chat_id: chatId, title, created_at: createdAt ?? new Date() });
      return one(taken ? null : {});
    }
    if (text.includes(' AS other_owner')) {
      const other = [...vaults].find(([id, row]) => id !== userId && row.telegram_chat_id === second);
      return one({ ...(vault ?? noVault), other_owner: other?.[0] ?? null });
    }
    if (text.startsWith('SELECT attempt_id, created_chat_id')) return one(attempt);
    if (text.startsWith('UPDATE vault_creations')) {
      if (attempt?.attempt_id !== second || ![null, third].includes(attempt.created_chat_id)) return one(null);
      staged.attempts.set(userId, { ...attempt, created_chat_id: third });
      return one({});
    }
    if (/^(?:DELETE|SELECT 1) FROM vault_creations/.test(text)) {
      const deletes = text.startsWith('DELETE');
      if (deletes) await before.cancel?.(userId);
      const matches = !vault && attempt?.attempt_id === second && attempt.created_chat_id === null;
      if (matches && deletes) staged.attempts.set(userId, null);
      return one(matches ? {} : null);
    }
    return null;
  }

  // Aplica una sentencia sobre `account_installations` a la copia de la transacción. Devuelve null si no es una de ellas.
  function applyInstallation(text, values, staged) {
    const [id, second, third] = values;
    const row = staged.has(id) ? staged.get(id) : installations.get(id);
    const free = !row || (!row.user_id && row.reserved_until <= Date.now());
    const set = value => { staged.set(id, value); return { rows: [], rowCount: 1 }; };
    const none = { rows: [], rowCount: 0 };
    if (/^INSERT INTO account_installations AS i \(installation_id, user_id/.test(text)) {
      return free || row.user_id === second ? set({ user_id: second, linked_at: new Date() }) : none;
    }
    if (/^UPDATE account_installations\s+SET user_id/.test(text)) {
      return row && (row.user_id === second || (!row.user_id && row.reserved_by === third))
        ? set({ user_id: second, linked_at: new Date() }) : none;
    }
    const reservation = () => set({ reserved_by: third, reserved_until: Date.now() + second });
    if (text.startsWith('INSERT INTO account_installations AS i (installation_id, reserved_until')) {
      return free || (!row.user_id && row.reserved_by === third) ? reservation() : none;
    }
    if (/^UPDATE account_installations SET reserved_until/.test(text)) {
      const vigente = !text.includes('> clock_timestamp()') || row?.reserved_until > Date.now();
      return row && !row.user_id && row.reserved_by === third && vigente ? reservation() : none;
    }
    if (/^DELETE FROM account_installations\s+WHERE installation_id = \$1 AND user_id IS NULL/.test(text)) {
      return row && !row.user_id && row.reserved_by === second ? set(null) : none;
    }
    if (text.startsWith('DELETE FROM account_installations')) return row?.user_id === second ? set(null) : none;
    if (text.startsWith('SELECT count(*)::int AS total FROM account_installations')) {
      return { rows: [{ total: [...installations.values()].filter(row => row.user_id === id).length }] };
    }
    if (text.startsWith('SELECT i.user_id FROM account_installations')) return ownerRows(row);
    if (text.startsWith('SELECT 1 FROM account_installations')) return { rows: [], rowCount: row ? 1 : 0 };
    return null;
  }

  double.connect = async () => {
    double.borrowed += 1;
    double.acquired += 1;
    let changes = [];
    const staged = new Map();
    const stagedVaults = { vaults: new Map(), attempts: new Map() };
    const reset = () => { changes = []; for (const map of [staged, stagedVaults.vaults, stagedVaults.attempts]) map.clear(); };
    const live = row => row && row.expires_at > Date.now() && userExists(row.user_id);
    return Object.assign(new EventEmitter(), {
      async query(input, params) {
        const text = input.text ?? input;
        const values = input.values ?? params ?? [];
        if (text.startsWith('BEGIN')) reset();
        const command = text.trim().split(/\s/)[0];
        statements.push(text);
        if (text.startsWith('INSERT INTO account_installations AS i (installation_id, reserved_until')) await before.reserve?.(values[0]);
        if (text.startsWith('SELECT 1 FROM account_installations')) await before.renew?.(values[0]);
        if (text.startsWith('SELECT id FROM users')) await before.userLock?.(values[0]);
        // E5 §4.3: la admisión de begin por sesión (identity-account-auth.requireSession) lee la sesión viva del doble.
        if (text.includes('FROM auth_sessions s JOIN users u') && text.includes('s.session_key_hash = $2')) {
          const row = rows.get(values[1]);
          return live(row) && row.user_id === values[0]
            ? { command: 'SELECT', rowCount: 1, rows: [{ session_key_hash: row.session_key_hash, expires_at: new Date(row.expires_at),
              installation_id: row.installation_id ?? null }] }
            : { command: 'SELECT', rowCount: 0, rows: [] };
        }
        const applied = applyInstallation(text, values, staged) ?? await applyVault(text, values, stagedVaults);
        if (applied) return { command, ...applied };
        if (text.startsWith('WITH old AS (')) {
          const [userId, keep] = values;
          const current = [...rows.values()].filter(row => row.user_id === userId);
          const ended = current.filter(row => row.expires_at <= Date.now());
          const active = current.filter(row => row.expires_at > Date.now())
            .sort((a, b) => b.created_at - a.created_at || b.session_key_hash.localeCompare(a.session_key_hash));
          changes.push(() => [...ended, ...active.slice(keep)].forEach(row => rows.delete(row.session_key_hash)));
          return { command: 'UPDATE', rows: [], rowCount: 0 };
        }
        if (text.startsWith('INSERT INTO auth_sessions')) {
          const [hash, userId, , installationId] = values;
          changes.push(() => rows.set(hash, {
            session_key_hash: hash, user_id: userId, created_at: new Date(), expires_at: new Date(Date.now() + 60_000),
            installation_id: installationId ?? null,
          }));
        } else if (text.startsWith('UPDATE auth_sessions SET installation_id')) {
          const [userId, hash, installationId] = values;
          if (rows.get(hash)?.user_id !== userId) return { command, rows: [], rowCount: 0 };
          changes.push(() => { if (rows.has(hash)) rows.get(hash).installation_id = installationId; });
        } else if (text.startsWith('UPDATE users SET identity_command_id')) {
          changes.push(() => commandIds.set(values[0], values[1]));
        } else if (text.startsWith('SELECT identity_command_id')) {
          return { command, rows: [{ identity_command_id: commandIds.get(values[0]) ?? null }], rowCount: 1 };
        } else if (text.startsWith('SELECT installation_id FROM auth_sessions')) {
          const row = rows.get(values[1]);
          const own = row?.user_id === values[0] ? [{ installation_id: row.installation_id ?? null }] : [];
          return { command, rows: own, rowCount: own.length };
        } else if (text.startsWith('DELETE FROM auth_sessions')) {
          const [userId, hash] = values;
          const matches = () => [...rows.values()].filter(row => row.user_id === userId && row.session_key_hash === hash);
          changes.push(() => { for (const row of matches()) rows.delete(row.session_key_hash); });
          return { command, rows: matches().map(row => ({ installation_id: row.installation_id ?? null })), rowCount: matches().length };
        } else if (command === 'COMMIT') {
          if (changes.length) await before.sessionCommit?.();
          for (const change of changes) change();
          for (const [target, map] of [[installations, staged], [vaults, stagedVaults.vaults], [attempts, stagedVaults.attempts]]) {
            for (const [id, row] of map) { if (row) target.set(id, row); else target.delete(id); }
          }
          reset();
          await after.commit?.();
        } else if (command === 'ROLLBACK') reset();
        // El comando de identidad exige una fila del usuario.
        if (/^SELECT (?:id|1) FROM users/.test(text.trim())) return { rows: [], rowCount: userExists(values[0]) ? 1 : 0 };
        return { command, rows: [], rowCount: 1 };
      },
      release() { double.borrowed -= 1; },
    });
  };
  return double;
}

module.exports = { createMemorySessionPort, createSessionPoolDouble, resolveRequest };
