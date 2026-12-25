import type { BeatAssets } from "../domain/beat.js";

/** `emptyBeat` (domain/beat.ts) makes one with nothing known about it. */
export interface Beat {
  id: string;
  name: string;
  bpm: string;
  key: string;
  tags: string[];
  rating: number;
  image_base64: string | null;
  image_preview_base64?: string | null;
  /** Catálogo (E80): el beat TIENE portada y aún se está cargando; la carátula no muestra el fondo procedural de «sin portada». */
  artwork_pending?: boolean;
  image_crop?: { x: number; y: number; w: number; h: number; unit: 'ratio' } | null;
  has_wav: boolean;
  has_stems: boolean;
  /** A project file of any DAW. */
  has_project: boolean;
  color: string;
  color2: string;
  /** Platform-neutral Cloud slot references used by the beat model. */
  assets?: BeatAssets;
  visibility?: "PUBLIC" | "PRIVATE";
  /** A saved copy of someone else's beat: its files stay as the author made them and it cannot be shared. */
  copy?: BeatCopy | null;
  /** Ola 6: a friend's beat shared with me to collaborate (mixed in my Gallery): whose it is. Only the owner rates, shares or removes it. */
  sharedBy?: { userId: string; handle: string; displayName: string };
}

/** Where a saved copy came from. `source`: null once the author's account is gone; absent while only the list knows the beat. */
export interface BeatCopy { source?: { userId: string; handle: string } | null }
