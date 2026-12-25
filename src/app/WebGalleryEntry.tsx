import { later } from "../components/later";
import AuthExperienceGate from "../features/auth/AuthExperienceGate";
import { galleryLocation } from "./galleryLocation";
// E80: el chunk de la Gallery se descarga EN PARALELO a la restauración de la sesión (antes se pedía solo después): es solo código; ningún dato
// ni petición de catálogo sale antes de que el Cloud confirme la cuenta.
const Workspace = later(() => import("./WebGalleryWorkspace").then((module) => module.default),
  { page: true, waiting: <main aria-busy="true" aria-label="Loading Gallery" /> });
void Workspace.preload();
function accountReady() {
  if (window.location.pathname !== "/gallery") {
    window.history.replaceState(null, "", galleryLocation());
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
}
// Closing the entry object (X, Escape, a click outside) shows the Landing it floats over.
function backToLanding() {
  window.history.pushState(null, "", "/");
  window.dispatchEvent(new PopStateEvent("popstate"));
}
export default function WebGalleryEntry({initialPhase}: {initialPhase:"login"|"register"}) {
  return <AuthExperienceGate initialPhase={initialPhase} onAuthenticated={accountReady} onClose={backToLanding}>
    <Workspace />
  </AuthExperienceGate>;
}
