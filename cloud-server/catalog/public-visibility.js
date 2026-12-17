'use strict';
// Ola 4 · S5 el ÚNICO predicado de «sale en público» (DISENO-OLA4 §1 «Public Gallery: qué sale», §4). Toda lectura pública lo importa:
// el perfil (profiles.resolveHandle y sus recuentos) y la galería pública (public-gallery.js). Nada público se decide fuera de aquí.
//  - Un beat sale si: su fila de compartir es PUBLIC; está ACTIVE en la generación activa de su dueño; no tiene retirada BEAT activa; si está en
//    una carpeta, la carpeta no tiene retirada FOLDER activa (una carpeta retirada no sale en el perfil, y sus beats tampoco); y el perfil del
//    dueño existe y no tiene retirada PROFILE activa. Sin fila de compartir: PRIVATE.
//  - Una carpeta sale si es PUBLIC, no tiene retirada FOLDER y tiene al menos un beat que sale (una carpeta pública vacía no sale).
//  - Un perfil sale si no tiene retirada PROFILE y tiene al menos un beat que sale (D11: todas las cuentas tienen perfil, pero solo se ve
//    desde fuera si tiene algo público; una carpeta que sale tiene un beat que sale).
// Fragmentos SQL sobre alias del llamador; los alias internos llevan el prefijo pv_ para no chocar con los suyos. Sin parámetros: todo se
// ata a las columnas del dueño de la fila, así ninguna consulta puede pasar otra generación u otro dueño por error.

const ALIAS_RE = /^[a-z][a-z0-9_]{0,30}$/;
const alias = (a) => {
  if (!ALIAS_RE.test(a) || a.startsWith('pv_')) throw new TypeError(`invalid SQL alias: ${a}`);
  return a;
};

// Retirada activa del objetivo (moderation_holds, 0072; índice parcial único moderation_holds_active_idx).
const heldSql = (kind, ownerCol, idCol) => `EXISTS (SELECT 1 FROM moderation_holds pv_h WHERE pv_h.target_owner_id = ${ownerCol}
  AND pv_h.target_kind = '${kind}' AND pv_h.target_id = ${idCol} AND pv_h.state = 'ACTIVE')`;

// Condición de JOIN entre la fila de compartir `s` y el beat `b`, más el predicado: `FROM catalog_beat_sharing s JOIN catalog_beats b ON ${publicBeatSql()}`.
const beatOn = (b, s) => `(${b}.user_id = ${s}.owner_user_id AND ${b}.beat_id = ${s}.beat_id AND ${s}.privacy = 'PUBLIC' AND ${b}.state = 'ACTIVE'
  AND ${b}.generation_id = (SELECT pv_l.active_generation_id FROM catalog_libraries pv_l WHERE pv_l.user_id = ${s}.owner_user_id)
  AND NOT ${heldSql('BEAT', `${s}.owner_user_id`, `${s}.beat_id`)}
  AND (${s}.folder_id IS NULL OR NOT ${heldSql('FOLDER', `${s}.owner_user_id`, `${s}.folder_id`)})
  AND EXISTS (SELECT 1 FROM catalog_public_profiles pv_p WHERE pv_p.user_id = ${s}.owner_user_id
    AND NOT ${heldSql('PROFILE', 'pv_p.user_id', 'pv_p.profile_id')}))`;
const publicBeatSql = (b = 'b', s = 's') => beatOn(alias(b), alias(s));

// Carpeta `f` (catalog_folders) que sale en el perfil de su dueño.
function publicFolderSql(f = 'f') {
  alias(f);
  return `(${f}.visibility = 'PUBLIC' AND NOT ${heldSql('FOLDER', `${f}.user_id`, `${f}.folder_id`)}
  AND EXISTS (SELECT 1 FROM catalog_beat_sharing pv_fs JOIN catalog_beats pv_fb ON ${beatOn('pv_fb', 'pv_fs')}
    WHERE pv_fs.owner_user_id = ${f}.user_id AND pv_fs.folder_id = ${f}.folder_id))`;
}

// Perfil `p` (catalog_public_profiles) que se ve desde fuera.
function publicProfileSql(p = 'p') {
  alias(p);
  return `(NOT ${heldSql('PROFILE', `${p}.user_id`, `${p}.profile_id`)}
  AND EXISTS (SELECT 1 FROM catalog_beat_sharing pv_ps JOIN catalog_beats pv_pb ON ${beatOn('pv_pb', 'pv_ps')} WHERE pv_ps.owner_user_id = ${p}.user_id))`;
}

module.exports = { publicBeatSql, publicFolderSql, publicProfileSql, heldSql };
