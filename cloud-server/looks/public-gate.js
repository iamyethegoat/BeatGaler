'use strict';
// Ola 8 · «nada público sin perfil» (decisión del dueño, 19-dic). Con BEATGALER_LOOKS_ENABLED, hacer público un beat o una carpeta
// (PATCH del beat, BULK_PATCH, PATCH de la carpeta o meter beats en una carpeta pública) exige que la cuenta ya creó su perfil
// («Create profile», fila en look_profiles). Si no: 409 LOOK_PROFILE_REQUIRED y nada cambia. Bandera apagada: no se mira nada.
// Sin dependencias de looks.js. catalog-assembly la inyecta en commands.js y folders.js (catalog/ no importa looks/).

const { CatalogQueryError } = require('../catalog/cursor');

const LOOK_PROFILE_REQUIRED = 'LOOK_PROFILE_REQUIRED';
const required = () => new CatalogQueryError(LOOK_PROFILE_REQUIRED, 409, 'create your profile before making anything public', {});

const hasLookProfileInTx = async (client, uid) => (await client.query('SELECT 1 FROM look_profiles WHERE user_id = $1', [uid])).rowCount > 0;

// En la transacción del llamador. → nada, o lanza 409 LOOK_PROFILE_REQUIRED.
async function assertLookProfileInTx(client, uid) {
  if (!(await hasLookProfileInTx(client, uid))) throw required();
}

// La regla según la configuración del catálogo: null con la bandera apagada (nada que comprobar).
const lookGateOf = (catalogConfig) => (catalogConfig?.looksEnabled === true
  ? Object.freeze({ code: LOOK_PROFILE_REQUIRED, assertInTx: assertLookProfileInTx, hasInTx: hasLookProfileInTx }) : null);

module.exports = { LOOK_PROFILE_REQUIRED, assertLookProfileInTx, hasLookProfileInTx, lookGateOf };
