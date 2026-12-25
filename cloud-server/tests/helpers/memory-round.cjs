'use strict';
// Modelo puro de una ronda Shuffle: la misma aritmética que las tablas de catalog/playback.js, para comparar con ella.
function createMemoryRound(n) {
  const mapping = new Map(); // position → slot (ausencia = identidad)
  const inverse = new Map(); // slot → position (solo movidos)
  const state = { n, remaining: n, consumed: new Set(), drawn: [] };
  const slotAt = (p) => (mapping.has(p) ? mapping.get(p) : p);
  const positionOf = (slot) => (inverse.has(slot) ? inverse.get(slot) : slot);
  function swapOut(position) {
    const m = state.remaining;
    if (position < 0 || position >= m) throw new Error(`position ${position} out of [0,${m})`);
    const drawn = slotAt(position);
    const tail = slotAt(m - 1);
    if (mapping.has(position)) {
      inverse.delete(mapping.get(position));
      mapping.delete(position);
    }
    if (mapping.has(m - 1)) {
      inverse.delete(mapping.get(m - 1));
      mapping.delete(m - 1);
    }
    if (position !== m - 1 && tail !== position) {
      mapping.set(position, tail);
      inverse.set(tail, position);
    }
    state.remaining = m - 1;
    state.consumed.add(drawn);
    state.drawn.push(drawn);
    return drawn;
  }
  return {
    state,
    slotAt,
    positionOf,
    next(j) {
      if (state.remaining === 0) return null;
      if (j < 0 || j >= state.remaining) throw new Error('j out of range');
      return swapOut(j);
    },
    consume(slot) {
      if (state.consumed.has(slot)) return false;
      const p = positionOf(slot);
      if (p >= state.remaining) throw new Error('slot already retired');
      swapOut(p);
      return true;
    },
    mappingSize: () => mapping.size,
  };
}

module.exports = { createMemoryRound };
