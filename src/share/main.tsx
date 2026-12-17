// Entrada de los enlaces `/p/<token>` y `/l/<token>` (§4.1): sin sesión, sin galería y sin `webFetchBoundary`.
import { WebTransportWorkerClient } from "../features/cloud/webTransportWorkerClient";
import { connectShare, startSharePage } from "./ShareApp";
import "../design-system/tokens.css";
import "../design-system/system.css";

// Worker de datos del visitante: sesiones de solo lectura y nada guardado en el navegador.
const runtime = new WebTransportWorkerClient(undefined, { visitor: true });
// El único audio de la página: mientras suena, también de fondo, la clave temporal se sigue renovando.
const audio = new Audio();
startSharePage(document.getElementById("root")!, {
  pathname: window.location.pathname,
  prewarm: () => runtime.prewarm(),
  connect: token => connectShare({ token, runtime, audio }),
});
