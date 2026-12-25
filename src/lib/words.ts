/** «1 beat», «9 beats». */
export const beatsOf = (count: number) => `${count} beat${count === 1 ? "" : "s"}`;

/** A moment or a length of audio: «3:07». */
export const mmss = (seconds: number) =>
  Number.isFinite(seconds) ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}` : "0:00";
