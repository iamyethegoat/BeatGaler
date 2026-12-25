import { useEffect, useState, type ReactElement } from "react";
import { later } from "../components/later";
import { captureOAuthReturn } from "../features/auth/oauthReturn";
import { hasPossibleWebSession } from "../lib/sessionMarker";
import { parsePublicProfileRoute } from "../features/profile/publicProfileApi";
import { galleryLocation } from "./galleryLocation";
import { PublicProfileUnavailable } from "./PublicProfileUnavailable";
import { captureInviteLink } from "../features/looks/inviteLink";
import { captureBetaLink } from "../features/billing/betaLink";
const PAGE = { page: true, waiting: <main aria-busy="true" aria-label="Loading BeatGaler" /> };
const PublicProfilePage = later(() => import("../features/profile/PublicProfilePage").then((page) => page.default), PAGE);
const LandingPage = later(() => import("../features/design/LANDING/LandingPage").then((page) => page.default), PAGE);
const LegalPage = later(() => import("../features/design/LANDING/LegalPage").then((page) => page.default), PAGE);
const StoreTermsPage = later(() => import("../features/design/LANDING/StoreLegalPage").then((page) => page.StoreTermsPage), PAGE);
const CopyrightPage = later(() => import("../features/design/LANDING/StoreLegalPage").then((page) => page.CopyrightPage), PAGE);
const AuthenticatedPage = later(() => import("./WebGalleryEntry").then((page) => page.default), PAGE);
const SavePage = later(() => import("../features/profile/SavePage").then((page) => page.default), PAGE);
const GuestGallery = later(() => import("../features/guest/GuestGallery").then((page) => page.default), PAGE);
const CollabPage = later(() => import("../features/social/cowork/CollabPage").then((page) => page.default), PAGE);

// Las rutas propias de la Web. El primer segmento de cada una nunca puede ser el @ de un perfil público: una prueba compara esta tabla con
// las palabras reservadas del Cloud (cloud-server/catalog/handle-rules.js), así una ruta nueva sin reservar hace fallar CI.
export const WEB_ROUTES: Record<string, () => ReactElement> = {
  "/": () => <LandingPage />,
  "/create": () => <GuestGallery />,
  "/privacy": () => <LegalPage kind="privacy"/>,
  "/terms": () => <LegalPage kind="terms"/>,
  "/copyright": () => <CopyrightPage />,
  "/store-terms": () => <StoreTermsPage />,
  "/gallery": () => <AuthenticatedPage initialPhase="login" />,
  "/login": () => <AuthenticatedPage initialPhase="login" />,
  "/save": () => <SavePage />,
  "/collab": () => <CollabPage />,
  "/signup": () => <AuthenticatedPage initialPhase="register" />,
};

const TITLES: Record<string, string> = {
  "/": "BeatGaler — Your beats, organized", "/privacy": "Privacy Policy — BeatGaler", "/terms": "Terms of Service — BeatGaler",
  "/copyright": "Copyright Policy — BeatGaler", "/store-terms": "Store Terms — BeatGaler",
};

// Quien vuelve con una sesión posible (el marcador o, si el navegador perdió su almacenamiento local, la cookie CSRF; o con un marcador antiguo
// de la paginación en la raíz) entra directo a la Gallery. Se resuelve antes del primer render para que la Landing no llegue a pintarse, y con
// replaceState para que Atrás no vuelva a ella. Si la sesión ya caducó, el gate muestra el inicio de sesión y deja el marcador en «terminada»,
// que vale más que la cookie, así que no hay bucle. Lo mismo vale para la galería de invitado (`/create`): quien ya tiene cuenta no es invitado.
function entryPath() {
  // Ola 8: an invite link (/i/<@>) is kept on this device and the visit goes on as beatgaler.com; the invite is claimed once there is an account.
  captureInviteLink(window.location, window.history);
  // The beta link (/beta) likewise: the place is claimed once there is an account.
  captureBetaLink(window.location, window.history);
  // Back from Google or X: the visit goes on in the page it left.
  captureOAuthReturn();
  const path = window.location.pathname.replace(/\/$/, "") || "/";
  const remembered = hasPossibleWebSession();
  if (!(path === "/" && (remembered || new URLSearchParams(window.location.search).has("bgPage"))) && !(path === "/create" && remembered)) return path;
  window.history.replaceState(null, "", galleryLocation());
  return "/gallery";
}

export default function WebExperience() {
  const [path, setPath] = useState(entryPath);
  useEffect(() => {
    const update = () => setPath(entryPath());
    window.addEventListener("popstate", update);
    // pageshow cubre la vuelta desde la caché de páginas del navegador, que restaura la Landing sin volver a ejecutar el arranque.
    window.addEventListener("pageshow", update);
    return () => { window.removeEventListener("popstate", update); window.removeEventListener("pageshow", update); };
  }, []);
  useEffect(() => { document.title = TITLES[path] ?? "BeatGaler — Gallery"; }, [path]);
  const profileRoute = parsePublicProfileRoute(path);
  const navigatePublic = (next: string) => {
    window.history.pushState(null, "", next);
    setPath(next);
    window.scrollTo(0, 0);
  };
  return WEB_ROUTES[path]?.()
    ?? (profileRoute ? <PublicProfilePage key={path} route={profileRoute} onNavigate={navigatePublic} /> : <PublicProfileUnavailable />);
}
