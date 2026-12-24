// Ajustes y planes del AppShell: la pantalla de planes es la sección «Plan» de Settings; también la abren el límite de beats, el bloqueo de
// PROJECT y la vuelta del pago. También trae a la cuenta los beats que este navegador guarda de la galería de invitado: si el plan no admite
// más, se quedan allí y se muestran los planes; cuando vuelve a haber sitio se reintenta, como el beat rechazado.
import { useCallback, useEffect, useRef, useState } from "react";
import type { PlansEntry, PlansSource } from "../../billing/checkout";
import { betaClaimNotice } from "../../billing/betaLink";
import { usePlans } from "../../billing/usePlans";
import type { Notice } from "../../../lib/notice";
import { beatsRange, track } from "../../analytics/analytics";
import type { GuestMigrationPorts } from "../../guest/guestMigration";
import { useGuestMigration } from "../../guest/useGuestMigration";

export function useGalleryPlans(accountId: string, guest: { /** La galería ya muestra lo que el servidor confirma. */ ready: boolean; importBeat: GuestMigrationPorts["importBeat"]; refresh: () => unknown; /** Cuántos beats tiene la biblioteca; null si aún no se sabe. */ libraryBeats: () => number | null; /** El aviso de la galería. */ notify: (notice: Notice) => void }) {
  const plans = usePlans(accountId);
  // Quien llegó por un enlace de beta se entera de lo que pasó con él (un lugar, enlace no válido, beta terminada).
  const notify = useRef(guest.notify); notify.current = guest.notify;
  useEffect(() => { if (plans.betaClaim) notify.current(betaClaimNotice(plans.betaClaim)); }, [plans.betaClaim]);
  const [entry, setEntry] = useState<{ plans?: PlansEntry } | null>(plans.returnEntry && { plans: plans.returnEntry });
  const setShowSettings = useCallback((show: boolean) => setEntry(show ? {} : null), []);
  const openPlans = useCallback((source: PlansSource) => setEntry({ plans: { source } }), []);
  // Qué reintentar cuando vuelve a haber sitio; lo fija quien importa.
  const retryBlocked = useRef<() => void>(() => {});
  // Lo que la importación cuenta: un beat guardado, o que el plan no admite más.
  const imported = (source: "single" | "folder" | "guest", count = 1) => {
    const before = guest.libraryBeats();
    // De una carpeta entran varios a la vez y la cifra va por detrás: lo dice `folder_finished`.
    track("beat_added", { source, ...(before === null || source === "folder" ? {} : { beats: beatsRange(before + count) }) });
  };
  const importEvents = { onImported: () => imported("single"), onFolderImported: () => imported("folder"), onBeatLimit: () => { track("beat_limit_reached"); openPlans("beat_limit"); } };
  const guestBeats = useGuestMigration({ accountId, ready: guest.ready, importBeat: guest.importBeat, onImported: (count) => { imported("guest", count); void guest.refresh(); }, onLimit: importEvents.onBeatLimit });
  const retryGuestBeats = useRef(guestBeats.again); retryGuestBeats.current = guestBeats.again;
  // Vuelve a haber sitio (plan de pago confirmado o papelera vacía): la pantalla de planes que se abrió sola se cierra y el beat rechazado se guarda.
  const onCapacityChanged = useCallback(() => {
    setEntry((current) => current?.plans && ["beat_limit", "project_locked"].includes(current.plans.source) ? null : current);
    retryBlocked.current();
    retryGuestBeats.current();
  }, []);
  useEffect(() => { if (plans.payment === "active") onCapacityChanged(); }, [plans.payment, onCapacityChanged]);
  /** El plan se comprueba antes de subir nada. Si aún no se conoce, decide el servidor. */
  const requireProjectUpload = (project: unknown) => {
    if (!project || !plans.current || plans.current.entitlements.upload_project) return;
    openPlans("project_locked");
    throw new Error("PROJECT uploads aren't included in your plan.");
  };
  return { plans, entry, importEvents, setShowSettings, openPlans, onCapacityChanged, retryBlocked, requireProjectUpload, guestCards: guestBeats.cards };
}
