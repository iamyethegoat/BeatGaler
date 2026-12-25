'use strict';
// El texto de una consulta en una sola línea: los dobles reconocen las sentencias por lo que piden, no por dónde se parten sus líneas.
// Lo que va entre comillas no se toca.
function plainSql(sql) {
  if (typeof sql !== 'string') return sql;
  return sql.split(/('[^']*'|"[^"]*")/)
    .map((piece, i) => (i % 2 ? piece : piece.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')')))
    .join('').trim();
}

module.exports = { plainSql };
