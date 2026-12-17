// Entrada de los enlaces `/p/<token>` y `/l/<token>` (§4.1): sin sesión, sin galería y sin `webFetchBoundary`.
import { WebTransportWorkerClient } from "../features/cloud/webTransportWorkerClient";
import { createShareApi } from "./shareApi";
import { startSharePage } from "./ShareApp";
import { createShareTransport } from "./shareTransport";
import "../design-system/tokens.css";
import "../design-system/system.css";

// Worker de datos del visitante: sesiones de solo lectura y nada guardado en el navegador.
const transport = new WebTransportWorkerClient(undefined, { visitor: true });
startSharePage(document.getElementById("root")!, {
  pathname: window.location.pathname,
  prewarm: () => transport.prewarm(),
  createApi: token => {
    const api = createShareApi({ token });
    const share = createShareTransport({ api, runtime: transport });
    // El arriendo que trae `open` se vincula en cuanto llega: la sesión queda lista antes del toque.
    return { ...api, open: () => api.open().then(open => { share.adopt(open); return open; }) };
  },
});
