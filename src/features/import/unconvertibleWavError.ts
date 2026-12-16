/** A WAV that cannot become the MP3 (the browser cannot decode it, or it is not mono or stereo): trying again does not help. */
export class UnconvertibleWavError extends Error {
  override name = "UnconvertibleWavError";
}
