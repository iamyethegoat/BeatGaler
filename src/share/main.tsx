// Entrada de los enlaces `/p/<token>` y `/l/<token>` (§4.1) y de una compra `/o/<token>` (Ola 7): sin sesión, sin galería y sin `webFetchBoundary`.
import "../design-system/tokens.css";
import "../design-system/system.css";
import { WebTransportWorkerClient } from "../features/cloud/webTransportWorkerClient";
import { orderToken } from "../features/store/storeClient";
import { connectShare, startSharePage } from "./ShareApp";

// Worker de datos del visitante: sesiones de solo lectura y nada guardado en el navegador.
const runtime = new WebTransportWorkerClient(undefined, { visitor: true });
const root = document.getElementById("root")!;
const order = orderToken(window.location.pathname);
if (order) {
  runtime.prewarm();
  void import("../features/store/orders/OrderPage").then(({ startOrderPage }) => startOrderPage(root, order, runtime));
} else {
  // El único audio de la página: mientras suena, también de fondo, la clave temporal se sigue renovando.
  const audio = new Audio();
  startSharePage(root, {
    pathname: window.location.pathname,
    prewarm: () => runtime.prewarm(),
    connect: token => connectShare({ token, runtime, audio }),
  });
}
