// Where the Publisher gets a beat's audio and cover: the catalog's own files, downloaded like any other download.
import type { CatalogBeatFile } from "../library/catalog/catalogCommandsApi";
import type { PublisherPresetsPort } from "./publisherPresets";
import type { PublishPermitsPort } from "./publishPermits";
import type { PublishedTagPort } from "./publishedTag";

export interface PublisherCatalogPorts {
  readonly mutations: PublisherPresetsPort & PublishPermitsPort & PublishedTagPort & { listBeatFiles(beatId: string): Promise<CatalogBeatFile[]> };
  readonly media: { downloadFile(fileId: string): Promise<{ blob: Blob }> };
}
export interface PublisherSources { readonly audio: Blob; readonly artwork: Blob | null }

/** The beat's current audio (required) and cover (optional). */
export async function loadPublisherSources(beatId: string, { mutations, media }: PublisherCatalogPorts): Promise<PublisherSources> {
  const files = await mutations.listBeatFiles(beatId);
  const current = (role: string) => files.find((file) => file.role === role && file.current && file.status !== "DELETED");
  const master = current("MASTER");
  if (!master) throw new Error("This beat has no available audio.");
  const cover = current("ARTWORK");
  const [audio, artwork] = await Promise.all([
    media.downloadFile(master.fileId).then((result) => result.blob),
    cover ? media.downloadFile(cover.fileId).then((result) => result.blob) : null,
  ]);
  return { audio, artwork };
}
