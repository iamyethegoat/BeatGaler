// El dueño en su propio perfil público: sus portadas ya están en la caché de la Gallery de este navegador (E79, IndexedDB), porque son los
// mismos beats. El perfil las lee con la pila del visitante (concesiones públicas, bytes de Telegram solo en memoria); con esto, antes de ir a
// Telegram se usa la copia local, y solo si:
//  - el servidor dice que mira el dueño (lo decide quien llama) y la sesión restaurada es esa misma cuenta, la activa ahora;
//  - la copia es exactamente el archivo y la revisión que da la concesión vigente, con su tamaño (nunca otra cuenta ni una portada anterior).
// Solo lee: la entrada de la Gallery no se toca (la concesión pública no trae la época que lleva su clave).
import { getActiveWebAccountId } from "../auth/activeWebAccount";
import { createArtworkCache, type ArtworkCache } from "../library/catalog/catalogArtworkCache";
import type { ShareFile } from "../../share/shareMedia";

const browserCache = () => (typeof indexedDB !== "undefined" ? createArtworkCache() : null);

/** `owner()`: la cuenta confirmada del dueño que mira, o null si no es el dueño. La caché se abre la primera vez que hace falta. */
export function ownerArtwork(owner: () => Promise<string | null> | null, open: () => ArtworkCache | null = browserCache) {
  let cache: ArtworkCache | null | undefined;
  return async (file: ShareFile): Promise<Blob | null> => {
    const account = await owner();
    if (!account || getActiveWebAccountId() !== account) return null;
    cache ??= open();
    if (!cache) return null;
    return cache.findFile({ account, beatId: file.beatId, fileId: file.fileId, revision: file.revision, size: file.plainSize });
  };
}
