// Las portadas públicas que este navegador ya leyó en un perfil: la segunda visita no vuelve a bajarlas. Es la caché de portadas de la Gallery
// (catalogArtworkCache) en otra base de datos, pequeña y con caducidad: nada de un perfil se queda aquí más de una semana.
// Solo se enseña con la concesión vigente de ese mismo archivo y revisión: una portada que se dejó de publicar no aparece aunque siga guardada.
import { createArtworkCache, type ArtworkCache } from "../library/catalog/catalogArtworkCache";
import type { ShareFile } from "../../share/shareMedia";

const LIMITS = { dbName: "beatgaler-public-artwork", maxBytes: 48 * 1024 * 1024, maxEntryBytes: 8 * 1024 * 1024, maxAgeMs: 7 * 24 * 60 * 60 * 1000 };
const ACCOUNT = "public";

export function visitorArtwork(open: () => ArtworkCache = () => createArtworkCache(LIMITS)) {
  let cache: ArtworkCache | undefined;
  return {
    find: ({ beatId, fileId, revision, plainSize }: ShareFile) => (cache ??= open()).findFile({ account: ACCOUNT, beatId, fileId, revision, size: plainSize }),
    keep: ({ beatId, fileId, revision }: ShareFile, blob: Blob) => void (cache ??= open()).put({ key: `${ACCOUNT}|${fileId}|${revision}`, account: ACCOUNT, beatId, blob }),
  };
}
