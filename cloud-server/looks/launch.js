'use strict';
// Ola 8 · el paso de lanzamiento (decisión del dueño, 19-dic; solo con su sí al desplegar): «nada público sin perfil». Lo público de hoy
// pasa a privado y cada cuenta vuelve a publicarlo después de «Create profile». Lo corre el operador (operator/looks-cli.js launch).
//  - countLaunch: solo cuenta (SELECT), sin escribir nada.
//  - launchInTx: en la transacción del llamador, para las cuentas SIN perfil creado (sin fila en look_profiles; al lanzar, todas):
//    · carpetas PUBLIC → PRIVATE (la FK en cascada de 0071 pasa sus beats a PRIVATE en la misma sentencia; el disparador quita published_at
//      y sube la versión de cada beat);
//    · beats sueltos PUBLIC → PRIVATE (version + 1);
//    · por biblioteca tocada: revision + 1 y los eventos SHARING_CHANGED {all} y FOLDERS_CHANGED {folderIds}, para que la Web recargue.
//  - Los perfiles públicos (catalog_public_profiles) NO se borran: borrarlos soltaría el @ (otro podría tomarlo y el link de invitación
//    beatgaler.com/i/<@> dejaría de servir), dejaría huérfana su puerta PROFILE y dejaría atrás una retirada de moderación (se ata al
//    profile_id; un perfil nuevo nacería limpio). En su lugar, con BEATGALER_LOOKS_ENABLED la página pública de quien aún no creó su
//    perfil responde 404 (catalog/public-gallery.js) y, sin beats públicos, su @ no sale en People ni en el descubrimiento.
// Sin red ni Telegram.

// Cuentas sin perfil creado (alias del llamador para el dueño).
const noLook = (col) => `NOT EXISTS (SELECT 1 FROM look_profiles lp WHERE lp.user_id = ${col})`;

const COUNT_SQL = `SELECT
    (SELECT count(*) FROM catalog_public_profiles p)::int AS public_profiles,
    (SELECT count(*) FROM catalog_public_profiles p WHERE ${noLook('p.user_id')})::int AS profiles_hidden_until_create_profile,
    (SELECT count(*) FROM catalog_folders f WHERE f.visibility = 'PUBLIC' AND ${noLook('f.user_id')})::int AS public_folders,
    (SELECT count(*) FROM catalog_beat_sharing s WHERE s.privacy = 'PUBLIC' AND ${noLook('s.owner_user_id')})::int AS public_beats,
    (SELECT count(*) FROM catalog_beat_sharing s WHERE s.privacy = 'PUBLIC' AND s.folder_id IS NOT NULL AND ${noLook('s.owner_user_id')})::int AS public_beats_in_folders,
    (SELECT count(DISTINCT x.u) FROM (SELECT f.user_id AS u FROM catalog_folders f WHERE f.visibility = 'PUBLIC'
       UNION ALL SELECT s.owner_user_id FROM catalog_beat_sharing s WHERE s.privacy = 'PUBLIC') x WHERE ${noLook('x.u')})::int AS accounts,
    (SELECT count(*) FROM look_profiles)::int AS accounts_with_profile_untouched`;

// → {publicProfiles, profilesHiddenUntilCreateProfile, publicFolders, publicBeats, publicBeatsInFolders, accounts, accountsWithProfileUntouched}
async function countLaunch(queryable) {
  const r = (await queryable.query(COUNT_SQL)).rows[0];
  return {
    publicProfiles: r.public_profiles, profilesHiddenUntilCreateProfile: r.profiles_hidden_until_create_profile,
    publicFolders: r.public_folders, publicBeats: r.public_beats, publicBeatsInFolders: r.public_beats_in_folders,
    accounts: r.accounts, accountsWithProfileUntouched: r.accounts_with_profile_untouched,
  };
}

// → {before: countLaunch, folders, beats (sueltos; los de carpetas pasan con su carpeta), libraries, after: countLaunch}
async function launchInTx(client) {
  const before = await countLaunch(client);
  const folders = (await client.query(`UPDATE catalog_folders f SET visibility = 'PRIVATE', version = version + 1, updated_at = now()
    WHERE f.visibility = 'PUBLIC' AND ${noLook('f.user_id')} RETURNING f.user_id, f.folder_id`)).rows;
  const beats = (await client.query(`UPDATE catalog_beat_sharing s SET privacy = 'PRIVATE', version = version + 1, updated_at = now()
    WHERE s.privacy = 'PUBLIC' AND s.folder_id IS NULL AND ${noLook('s.owner_user_id')} RETURNING s.owner_user_id`)).rows;
  const touched = new Map();
  for (const f of folders) (touched.get(f.user_id) || touched.set(f.user_id, []).get(f.user_id)).push(f.folder_id);
  for (const b of beats) if (!touched.has(b.owner_user_id)) touched.set(b.owner_user_id, []);
  let libraries = 0;
  for (const [uid, folderIds] of [...touched].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const lib = (await client.query(`UPDATE catalog_libraries SET revision = revision + 1, updated_at = now() WHERE user_id = $1
      RETURNING revision::text AS revision, active_generation_id`, [uid])).rows[0];
    if (!lib) continue;
    libraries++;
    if (!lib.active_generation_id) continue;
    const events = [['SHARING_CHANGED', { all: true }], ...(folderIds.length ? [['FOLDERS_CHANGED', { folderIds: [...folderIds].sort() }]] : [])];
    for (const [kind, payload] of events) {
      await client.query(`INSERT INTO catalog_events(user_id, event_seq, generation_id, revision, kind, payload_json)
        SELECT $1, coalesce(max(event_seq), 0) + 1, $2, $3::bigint, $4, $5 FROM catalog_events WHERE user_id = $1`,
      [uid, lib.active_generation_id, lib.revision, kind, JSON.stringify(payload)]);
    }
  }
  return { before, folders: folders.length, beats: beats.length, libraries, after: await countLaunch(client) };
}

module.exports = { countLaunch, launchInTx };
