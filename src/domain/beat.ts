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
  samples: GalerCloudObjectRef | null;
  stems: GalerCloudObjectRef | null;
  loop: GalerCloudObjectRef | null;
}
