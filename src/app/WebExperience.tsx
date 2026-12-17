import { lazy, Suspense, useEffect, useState, type ReactElement } from "react";
import { hasPossibleWebSession } from "../features/auth/webSessionBootstrap";
import { parsePublicProfileRoute } from "../features/profile/publicProfileApi";
import { galleryLocation } from "./galleryLocation";
import "../design-system/tokens.css";
import "../design-system/system.css";
import "./public-pages.css";
const PublicProfilePage = lazy(() => import("../features/profile/PublicProfilePage"));
const LandingPage = lazy(() => import("../features/design/LANDING/LandingPage"));
const LegalPage = lazy(() => import("../features/design/LANDING/LegalPage"));
const AuthenticatedPage = lazy(() => import("./WebGalleryEntry"));
const SavePage = lazy(() => import("../features/profile/SavePage"));
const ReportPage = lazy(() => import("../features/moderation/ReportPage"));
const GuestGallery = lazy(() => import("../features/guest/GuestGallery"));

// Las rutas propias de la Web. El primer segmento de cada una nunca puede ser el @ de un perfil público: una prueba compara esta tabla con
// las palabras reservadas del Cloud (cloud-server/catalog/handle-rules.js), así una ruta nueva sin reservar hace fallar CI.
export const WEB_ROUTES: Record<string, () => ReactElement> = {
  "/": () => <LandingPage />,
  "/create": () => <GuestGallery />,
  "/privacy": () => <LegalPage kind="privacy"/>,
  "/terms": () => <LegalPage kind="terms"/>,
  "/gallery": () => <AuthenticatedPage initialPhase="login" />,
  "/login": () => <AuthenticatedPage initialPhase="login" />,
  "/save": () => <SavePage />,
  "/report": () => <ReportPage />,
  "/signup": () => <AuthenticatedPage initialPhase="register" />,
};

// Quien vuelve con una sesión posible (el marcador o, si el navegador perdió su almacenamiento local, la cookie CSRF; o con un marcador antiguo
// de la paginación en la raíz) entra directo a la Gallery. Se resuelve antes del primer render para que la Landing no llegue a pintarse, y con
// replaceState para que Atrás no vuelva a ella. Si la sesión ya caducó, el gate muestra el inicio de sesión y deja el marcador en «terminada»,
// que vale más que la cookie, así que no hay bucle. Lo mismo vale para la galería de invitado (`/create`): quien ya tiene cuenta no es invitado.
function entryPath() {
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
  useEffect(() => { document.title = path === "/" ? "BeatGaler — Your beats, organized" : path === "/privacy" ? "Privacy Policy — BeatGaler" : path === "/terms" ? "Terms of Service — BeatGaler" : "BeatGaler — Gallery"; }, [path]);
  const profileRoute = parsePublicProfileRoute(path);
  const navigatePublic = (next: string) => {
    window.history.pushState(null, "", next);
    setPath(next);
    window.scrollTo(0, 0);
  };
  return <Suspense fallback={<main aria-busy="true" aria-label="Loading BeatGaler" />}>
    {WEB_ROUTES[path]?.() ?? (profileRoute ? <PublicProfilePage key={path} route={profileRoute} onNavigate={navigatePublic} />
      : <main className="bg-root bg-public-note" data-public-page-ready="true"><h1>This page isn't available</h1><a className="bg-btn" href="/">Back to BeatGaler</a></main>)}
  </Suspense>;
}
