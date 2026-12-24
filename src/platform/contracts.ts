import type { Facts } from "../features/import/beatFacts";
import type { AppSettings, Beat } from "../types";

export interface PlatformPreferencesPort {
  load(): Promise<AppSettings>;
  setCustomCursor(enabled: boolean): Promise<void>;
}

export interface PlatformTrashItem {
  id: string;
  beat_name: string;
  trashed_at: number;
  is_cloud: boolean;
}

export interface PlatformTrashPort {
  moveBeats(ids: string[]): Promise<string[]>;
  listBeats(): Promise<PlatformTrashItem[]>;
  restoreBeat(id: string): Promise<Beat>;
  purgeBeats(): Promise<number>;
}

export interface PlatformMediaPort {
  resolveUrl(source: string): string;
  preparePlayback(beat: Beat): Promise<{ url: string; completed: Promise<void> }>;
  loadArtwork(beat: Beat): Promise<string | null>;
  releasePlayback(beatId: string | null): void;
}

export interface PlatformExternalPort {
  openUrl(url: string): Promise<void>;
}

export interface PlatformCloudUploadProgress {
  uploadedBytes: number;
  totalBytes: number;
}

export interface PlatformCloudCommitProgress extends PlatformCloudUploadProgress {
  stage: "preparing" | "master" | "wav" | "stems" | "artwork" | "project" | "library";
}

export interface PlatformCloudDataPort {
  commitImportedBeat(beat: Beat, onProgress?: (progress: PlatformCloudCommitProgress) => void): Promise<Beat>;
  disconnect(): Promise<void>;
}

export type PlatformBeatEditSlotKind = "MASTER" | "WAV" | "STEMS" | "PROJECT";
export type PlatformBeatEditFiles = Partial<Record<PlatformBeatEditSlotKind, File>>;

export interface PlatformBeatEditorPort {
  pickFile(kind: PlatformBeatEditSlotKind): Promise<File | null>;
  commit(original: Beat, updated: Beat, files: PlatformBeatEditFiles, onProgress?: (progress: PlatformCloudCommitProgress) => void): Promise<Beat>;
}

export interface PlatformAccountPort {
  getInstallationId(): Promise<string>;
}

export interface PlatformImportCandidate {
  beat: Beat;
  hydrated: Promise<Beat>;
}

export type PlatformImportSlotKind = "MASTER" | "WAV" | "PROJECT";
export type PlatformImportSlotFiles = Partial<Record<PlatformImportSlotKind, File>>;

export interface PlatformImportPort {
  pickBeat(): Promise<PlatformImportCandidate | null>;
  fromFile(file: File): PlatformImportCandidate;
  fileForBeat(beatId: string): File | null;
  slotFilesForBeat(beatId: string): PlatformImportSlotFiles;
  /** The beat's files once the browser has prepared them (the MP3 of a WAV); rejects if that failed or the beat was released. */
  preparedFiles(beatId: string): Promise<PlatformImportSlotFiles>;
  /** Why preparing the beat's files failed, once it has; null while it goes on or after it worked. */
  preparationFailure(beatId: string): Error | null;
  /** The BPM and key its audio says for what is still missing, while it is being listened to; null before, after, and on a phone. */
  hearing(beatId: string): Promise<Facts> | null;
  pickSlotFile(beatId: string, kind: PlatformImportSlotKind): Promise<File | null>;
  releaseBeat(beatId: string): void;
}

export interface PlatformAdapter {
  kind: "web";
  preferences: PlatformPreferencesPort;
  trash: PlatformTrashPort;
  media: PlatformMediaPort;
  external: PlatformExternalPort;
  account: PlatformAccountPort;
  cloudData: PlatformCloudDataPort;
  editor: PlatformBeatEditorPort;
  importer: PlatformImportPort;
}
