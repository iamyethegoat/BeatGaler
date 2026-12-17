'use strict';
// E72/M1: preflight de SOLO LECTURA (getMe, getWebhookInfo, miembros del chat). Sin escrituras en Telegram.
// Ola 2 (M1): además dice si cada chat es canal (broadcast) o supergrupo y qué derechos de admin tiene el bot (lo que el operador de cajones
// compara con su rol). Credenciales: LAB_REAL_CRED_DIR (por defecto cloud-server de este checkout).
// Uso: BEATGALER_T11_SANDBOX_APPROVAL=<id> node scripts/catalog-lab/real-preflight.cjs <descriptor.json>
const path = require('node:path');
const fs = require('node:fs');
const S = require('../catalog-transport-sandbox.cjs');
const { createRealDeps } = require('../catalog-transport-sandbox-real.cjs');
(async () => {
  const d = S.loadDescriptor(process.argv[2], { env: process.env, execute: true });
  const out = path.resolve(__dirname, '..', '..', 'tmp', 't11b', 'preflight-e72');
  fs.mkdirSync(out, { recursive: true });
  const deps = await createRealDeps(d, { outDir: out, runId: 'preflight' });
  try {
    const facts = await S.preflight(d, deps);
    const { Api } = deps.sdk;
    const master = deps.master.client;
    for (const rec of facts.chats) {
      const entity = await master.getEntity(rec.chatId);
      rec.kind = entity.broadcast ? 'CHANNEL' : entity.megagroup ? 'SUPERGROUP' : entity.className;
      const bot = await master.getInputEntity(d.bot.username);
      const p = (await master.invoke(new Api.channels.GetParticipant({ channel: entity, participant: bot }))).participant;
      rec.bot = { role: p.className, rights: p.adminRights ? Object.keys(p.adminRights).filter((k) => p.adminRights[k] === true) : [] };
    }
    console.log('PREFLIGHT_OK', JSON.stringify(facts));
  } finally { await deps.close().catch(() => {}); }
})().catch((e) => { console.error(`PREFLIGHT_FAIL ${e.code || ''} ${String(e.message).replace(S.TOKEN_RE, '<redacted>')}`); process.exit(1); });
