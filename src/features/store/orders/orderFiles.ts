// Los archivos de un pedido, leídos como los de un enlace: el mismo transporte de visitante y el mismo descifrado (src/share), con el token del
// pedido en vez del de una puerta. La sesión se abre con la primera lectura (la portada o una descarga), no al abrir la página.
import { cleanName, tagVisitorMp3 } from "../../../share/downloads";
import { createShareMedia } from "../../../share/shareMedia";
import { createShareTransport, type ShareTransportRuntime } from "../../../share/shareTransport";
import { saveBlobWithBrowser } from "../../../lib/saveBlob";
import type { Order, OrderFile, StoreClient } from "../storeClient";

/** Un pedido es de un solo beat: su nombre dentro de la página. */
const THE_BEAT = "order";

export interface OrderFiles {
  cover(): Promise<string | null>;
  /** Descarga un archivo y se lo da al navegador. `onProgress`: fracción leída (0–1). */
  save(order: Order, file: OrderFile, onProgress: (done: number) => void): Promise<void>;
}

export function createOrderFiles({ token, client, runtime, saveBlob = saveBlobWithBrowser }: {
  token: string; client: Pick<StoreClient, "orderMedia">; runtime: ShareTransportRuntime; saveBlob?: typeof saveBlobWithBrowser;
}): OrderFiles {
  const api = client.orderMedia(token);
  const media = createShareMedia({ api, transport: createShareTransport({ api, runtime }) });
  return {
    cover: () => media.artworkUrl(THE_BEAT),
    async save(order, file, onProgress) {
      const blob = await media.download(await media.access(THE_BEAT, file.slot), undefined, onProgress);
      if (file.slot !== "MASTER") return saveBlob(blob, cleanName(file.filename, `${order.beatName}${file.role === "WAV" ? ".wav" : ".zip"}`));
      const tagged = await tagVisitorMp3(blob, { name: order.beatName, bpm: order.bpm, key: order.key }, order.seller.handle, async () => {
        const url = await media.artworkUrl(THE_BEAT);
        if (!url) return null;
        const cover = await (await fetch(url)).blob();
        return { mimeType: cover.type || "image/jpeg", bytes: await cover.arrayBuffer() };
      });
      saveBlob(tagged.blob, tagged.filename);
    },
  };
}
