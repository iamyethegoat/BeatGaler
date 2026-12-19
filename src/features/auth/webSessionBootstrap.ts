import { hasPossibleWebSession as possibleWebSession } from "../../lib/sessionMarker";

// La señal vive en src/lib (la página de un enlace la lee sin cargar la sesión); aquí sigue la entrada de siempre.
export { WEB_SESSION_ENDED, WEB_SESSION_MARKER_KEY } from "../../lib/sessionMarker";
export function hasPossibleWebSession(): boolean { return possibleWebSession(); }
