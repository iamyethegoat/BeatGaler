import type { BeatAssets } from "../domain/beat.js";

export interface Beat {
  id: string;
  name: string;
  folder_path: string;
  mp3_path: string;
  wav_path: string | null;
  playback_path: string;   // wav if available, else mp3
  bpm: string;
  key: string;
	needs_resolution: boolean;
  tags: string[];
  rating: number;
  image_base64: string | null;
	image_preview_base64?: string | null;
  /** Catálogo (E80): el beat TIENE portada y aún se está cargando; la carátula no muestra el fondo procedural de «sin portada». */
  artwork_pending?: boolean;
  image_crop?: { x: number; y: number; w: number; h: number; unit: 'ratio' } | null;
  has_wav: boolean;
  has_stems: boolean;
  /** True only when a real Sample/Samples directory exists. Stems do not count. */
  has_samples: boolean;
  samples_path: string | null;
  has_flp: boolean;
  has_als: boolean;
  stems_path: string | null;
  flp_path: string | null;
  als_path: string | null;
  other_files: string[];   // extra mp3/wav not matching folder name
  color: string;
  color2: string;
  has_loop: boolean;
  loop_path: string | null;
  // Telegram Cloud (Fase 12/17)
  cloud_status?: string | null; // undefined/null == LOCAL, "SYNCED" once uploaded
  telegram_file_id?: string | null;
  telegram_message_id?: number | null;
  /** Platform-neutral Cloud slot references used by the beat model. */
  assets?: BeatAssets;
  /** Local-only durable pin. Stored outside the temporary playback cache. */
  offline_available?: boolean;
  visibility?: "PUBLIC" | "PRIVATE";
  /** A saved copy of someone else's beat: its files stay as the author made them and it cannot be shared. */
  copy?: BeatCopy | null;
  /** Ola 6: a friend's beat shared with me to collaborate (mixed in my Gallery): whose it is. Only the owner rates, shares or removes it. */
  sharedBy?: { userId: string; handle: string; displayName: string };
}

/** Where a saved copy came from. `source`: null once the author's account is gone; absent while only the list knows the beat. */
export interface BeatCopy { source?: { userId: string; handle: string } | null }

export interface AppSettings {
  beats_folder: string | null;
  custom_cursor_enabled: boolean;
  beatgaler_user_id?: string | null;
  telegram_cloud_connected?: boolean;
  telegram_cloud_username?: string | null;
  playback_cache_limit_mb?: number;
}
