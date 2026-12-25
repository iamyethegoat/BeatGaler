import type { Beat } from "../types/index.js";

/** Opaque Galer Cloud reference. Provider-specific identifiers stay behind adapters. */
export interface GalerCloudObjectRef {
  object_id: string;
  revision?: string | null;
  filename?: string | null;
  mime_type?: string | null;
  size_bytes?: number | null;
}

export interface BeatAssets {
  master: GalerCloudObjectRef | null;
  wav: GalerCloudObjectRef | null;
  artwork: GalerCloudObjectRef | null;
  project: GalerCloudObjectRef | null;
  stems: GalerCloudObjectRef | null;
}

/** A beat with nothing known about it yet: whoever builds a Beat starts here and fills in what it has. */
export const emptyBeat = (id: string, name: string): Beat => ({
  id, name, bpm: "", key: "", tags: [], rating: 0, image_base64: null,
  has_wav: false, has_stems: false, has_project: false, color: "#7a7a7a", color2: "#a0a0a0",
});
