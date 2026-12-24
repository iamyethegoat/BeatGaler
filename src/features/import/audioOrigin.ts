// Quién exportó un audio y cuánto dura, leyendo solo su principio y su final (no el archivo entero).
// FL Studio escribe su nombre en los metadatos; Ableton Live pone en sus WAV un bloque JUNK de 28 bytes justo tras la cabecera.
// La marca prueba que el archivo salió de ese programa; que falte no prueba nada (se pierde al recodificar).
export type AudioOrigin = { madeBy: "FL Studio" | "Ableton Live" | null; seconds: number | null };

const EDGE = 65_536;
const MP3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const latin1 = new TextDecoder("latin1");

export async function readAudioOrigin(file: Blob): Promise<AudioOrigin> {
  const bytes = async (from: number, to: number) => new Uint8Array(await file.slice(from, to).arrayBuffer());
  const head = await bytes(0, EDGE);
  const text = latin1.decode(head), tail = latin1.decode(await bytes(Math.max(EDGE, file.size - EDGE), file.size));
  const wav = text.startsWith("RIFF") && text.slice(8, 12) === "WAVE";
  const view = new DataView(head.buffer);
  const ableton = wav && text.slice(12, 16) === "JUNK" && view.getUint32(16, true) === 28;
  const madeBy = /FL Studio/.test(text) || /FL Studio/.test(tail) ? "FL Studio" : ableton ? "Ableton Live" : null;
  if (wav) {
    const format = text.indexOf("fmt "), rate = format > 0 && format + 20 <= head.length ? view.getUint32(format + 16, true) : 0;
    return { madeBy, seconds: rate ? file.size / rate : null };
  }
  // MP3: primer fotograma MPEG-1 Layer III después del ID3 (que puede llevar una portada grande).
  const start = text.startsWith("ID3") ? 10 + ((head[6] & 127) << 21 | (head[7] & 127) << 14 | (head[8] & 127) << 7 | (head[9] & 127)) : 0;
  const frames = await bytes(start, start + 8192);
  for (let i = 0; i + 2 < frames.length; i++) if (frames[i] === 0xff && (frames[i + 1] & 0xfe) === 0xfa) {
    const kbps = MP3_KBPS[frames[i + 2] >> 4];
    if (kbps) return { madeBy, seconds: ((file.size - start) * 8) / (kbps * 1000) };
  }
  return { madeBy, seconds: null };
}
