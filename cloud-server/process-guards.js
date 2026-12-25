'use strict';
// Un error que nadie atendió deja el proceso en un estado desconocido: se registra, se para con orden (`stop`) y se sale con código 1
// para que el servicio lo arranque de nuevo. Si parar tarda más de `graceMs`, se sale igualmente.
const { recordError } = require('./error-log');

function installProcessGuards({ stop, graceMs = 20_000, processLike = process }) {
  let dying = false;
  const die = async (reason, error) => {
    recordError('process', error, { event: reason });
    if (dying) return;
    dying = true;
    processLike.exitCode = 1;
    const timer = setTimeout(() => processLike.exit(1), graceMs);
    timer.unref?.();
    try { await stop(reason); } catch (stopError) { recordError('process', stopError, { event: reason }); }
  };
  processLike.on('uncaughtException', error => { void die('UNCAUGHT_EXCEPTION', error); });
  processLike.on('unhandledRejection', error => { void die('UNHANDLED_REJECTION', error); });
}

module.exports = { installProcessGuards };
