import { useEffect, useRef, useState } from "react";
import { hasPossibleWebSession } from "../../lib/sessionMarker";

/** Si quien denuncia tiene sesión (perfil público o enlace compartido): sin ella, el paso de entrar va antes del formulario. Entrar abre otra
 *  pestaña; al volver con sesión, `revision` cambia para empezar el formulario de nuevo. Solo el servidor decide si la sesión vive (401). */
export function useVisitorLogin() {
  const [signedIn, setSignedIn] = useState(hasPossibleWebSession);
  const loginPending = useRef(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    function update() {
      const possible = hasPossibleWebSession();
      setSignedIn(possible);
      if (loginPending.current && possible) {
        loginPending.current = false;
        setRevision((value) => value + 1);
      }
    }
    window.addEventListener("storage", update);
    window.addEventListener("focus", update);
    return () => { window.removeEventListener("storage", update); window.removeEventListener("focus", update); };
  }, []);
  function onLogin(method: "x" | "email") {
    loginPending.current = true;
    window.open(method === "email" ? "/login?method=email" : "/login", "_blank", "noopener");
  }
  return { signedIn, revision, onLogin };
}
