// Entrada de los enlaces `/p/<token>` y `/l/<token>` (§4.1): sin sesión, sin galería y sin `webFetchBoundary`.
import { WebTransportWorkerClient } from "../features/cloud/webTransportWorkerClient";
import { createShareApi } from "./shareApi";
import { startSharePage } from "./ShareApp";
import "../design-system/tokens.css";
import "../design-system/system.css";

const transport = new WebTransportWorkerClient();
startSharePage(document.getElementById("root")!, {
  pathname: window.location.pathname,
  prewarm: () => transport.prewarm(),
  createApi: token => createShareApi({ token }),
});
