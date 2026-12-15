// Avisos flotantes del sistema: el «toast» del diseño aprobado (Studio: .vx-toast). Superpuestos (position: fixed), nunca ocupan
// espacio en el layout ni mueven márgenes, scroll o posición de la Gallery.
//  - Éxito: desaparece solo (4 s). Información: 6 s. Error: permanece (30 s o hasta cerrarlo). Progreso: permanece hasta que lo reemplaza el resultado.
//  - Con una acción (p. ej. «Discard») dura como un error, para dar tiempo a usarla.
//  - Accesible: role=status/alert + aria-live.
import { useEffect, useRef } from "react";
import type { Notice, NoticeTone } from "../lib/notice";
import { Button, Close, Icon } from "../design-system/components";
import "../design-system/tokens.css";
import "../design-system/system.css";
import "./floatingNotice.css";

export const NOTICE_DURATION_MS: Record<NoticeTone, number | null> = { success: 4000, info: 6000, error: 30000, progress: null };

export function FloatingNotice({ notice, onDismiss, lifted = false }: { notice: Notice | null; onDismiss: () => void; /** Hay Playbar. El aviso vive arriba y ya no la tapa; la marca se conserva para quien lo monta. */ lifted?: boolean }) {
  const dismissRef = useRef(onDismiss); dismissRef.current = onDismiss;
  const tone = notice?.tone ?? null;
  const text = notice?.text ?? null;
  const actionable = Boolean(notice?.action);
  useEffect(() => {
    const ms = tone === null ? null : actionable && tone !== "progress" ? NOTICE_DURATION_MS.error : NOTICE_DURATION_MS[tone];
    if (ms === null) return;
    const t = window.setTimeout(() => dismissRef.current(), ms);
    return () => window.clearTimeout(t);
  }, [tone, text, actionable]);
  if (!notice) return null;
  return (
    <div className={"bg-root bg-floating-notices" + (lifted ? " is-lifted" : "")} data-testid="floating-notices">
      <p className={"bg-catalog-notice bg-floating-notice is-" + notice.tone} role={notice.tone === "error" ? "alert" : "status"} aria-live={notice.tone === "error" ? "assertive" : "polite"} data-notice-tone={notice.tone}>
        {notice.tone === "success" ? <Icon name="check" /> : <span className="bg-floating-notice-dot" aria-hidden="true" />}
        <span className="bg-floating-notice-text">{notice.text}</span>
        {notice.action && <Button variant="ghost" size={36} className="bg-floating-notice-action" onClick={notice.action.run}>{notice.action.label}</Button>}
        <Close className="bg-floating-notice-close" variant="bare" size={36} label="Dismiss notice" onClick={onDismiss} />
      </p>
    </div>
  );
}
