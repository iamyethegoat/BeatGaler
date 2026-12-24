import { readMp3Rating } from "../audio/id3Rating";
import { reportError } from "../analytics/analytics";
import { readId3Metadata } from "./webId3Metadata";

export interface WebAudioMetadata {
  bpm: string;
  key: string;
  tags: string[];
  image_base64: string | null;
  /** Estrellas 0–5 del POPM del MP3 (0 si no hay). */
  rating: number;
}

/** Browser-only, best-effort metadata hydration. Import never waits for this. */
export async function parseId3FromFile(file: File): Promise<WebAudioMetadata> {
  const rating = await readMp3Rating(file);
  try {
    // Imported with the app, not on demand: a tab left open across a release could no longer fetch it, and every beat lost its cover in silence.
    const metadata = await readId3Metadata(file);
    return { ...metadata, rating };
  } catch (error) {
    // Not the same as a file without a cover: it is recorded, and the import goes on without it.
    reportError(error);
    return { bpm: "", key: "", tags: [], image_base64: null, rating };
  }
}
