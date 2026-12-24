// Settings: the approved glass object over the Gallery, with its four places — Plan, Account, Preferences and Trash.
import { useEffect, useState, type ReactNode } from "react";
import type { Beat } from "../types";
import "../design-system/tokens.css";
import "../design-system/system.css";
import "./settings-panel.css";
import { Button, GlassObject, Icon, List, Overlay, Row, Segmented, Switch } from "../design-system/components";
import { PushPage } from "../design-system/PushPage";
import { usePhone } from "../lib/phone";
import { ProfileLook } from "../features/looks/ProfileLook";
import { socialView } from "../features/social/socialView";
import { canUpgrade } from "../features/billing/billingPresentation";
import type { IconName } from "../design-system/components";
import { platform } from "../platform";
import type { PlatformTrashItem as TrashItem } from "../platform/contracts";
import type { CatalogLocalCaches } from "../features/library/catalog/catalogLocalCaches";
import type { PlansEntry } from "../features/billing/checkout";
import PlansView from "../features/billing/PlansView";
import type { Plans } from "../features/billing/usePlans";
import type { AccountLook } from "../features/library/shell/HeaderMenus";
import { useAppTheme } from "./appTheme";
import { AccountPane, ProfileButton, useAccountSettings, type SettingsProfile } from "./SettingsAccount";
import { FormStatus, Pane } from "./settingsParts";

interface Props {
  currentFolder: string | null;
  customCursorEnabled: boolean;
  onCustomCursorChanged: (enabled: boolean) => void;
  telegramConnected: boolean;
  networkOnline: boolean;
  telegramUsername: string | null;
  onDisconnectTelegram: () => Promise<void>;
  onClose: () => void;
  onFolderChanged: (folder: string) => void;
  onBeatRestored?: (beat: Beat) => void;
  /** Papelera propia de la composición (catálogo PostgreSQL). Sin ella se usa `platform.trash` (flujo anterior). */
  /** Oculta el ajuste «Custom cursor» (la Gallery PostgreSQL usa el cursor normal del navegador). */
  hideCustomCursor?: boolean;
  trashSource?: { listBeats(): Promise<import("../platform/contracts").PlatformTrashItem[]>; restoreBeat(id: string): Promise<Beat>; purgeBeats(): Promise<number> };
  /** Catálogo PostgreSQL (E80): copias locales de este dispositivo (metadatos de arranque, inicios de audio, portadas); Settings las vacía todas a la vez. */
  localCaches?: CatalogLocalCaches;
  /** Plan de la cuenta y catálogo de planes: una sola copia, la de quien abre Settings. */
  plans: Plans;
  /** Abre directamente la pantalla de planes y dice desde dónde (límite de beats, bloqueo de PROJECT, vuelta del pago…). */
  plansEntry?: PlansEntry;
  /** La papelera se vació: puede caber el beat que el límite rechazó. */
  onTrashEmptied?: () => void;
  /** Ola 4: el perfil del dueño (su @, su foto y «My profile»), solo donde el servidor tiene perfiles. */
  profile?: SettingsProfile;
  /** Ola 7: selling beats, where the store is on; `first`: Settings opens there. */
  selling?: { pane: ReactNode; first: boolean };
  /** Phone: Settings is the profile page; its header shows the account's picture and «My profile» (F5). */
  me?: { look: AccountLook | null; /** Beats in the library, for «10 of 25 beats used». */ beats?: number | null };
}

type Section = "plan" | "account" | "selling" | "preferences" | "trash";
const SECTIONS: readonly [Section, string, IconName][] = [["plan", "Plan", "card"], ["account", "Account", "user"], ["selling", "Selling", "tag"], ["preferences", "Preferences", "sun"], ["trash", "Trash", "trash"]];
const SETTINGS_PLANS_ENTRY: PlansEntry = { source: "settings" };
// Motivo por el que se abrieron los planes sin pedirlos.
const PLANS_REASON: Partial<Record<PlansEntry["source"], { heading: string; body: string }>> = {
  beat_limit: { heading: "You've reached your plan's beat limit", body: "Upgrade to keep adding beats." },
  project_locked: { heading: "PROJECT uploads aren't included in your plan", body: "Upgrade to store project files with your beats." },
  video_limit: { heading: "You've reached your plan's video limit", body: "Upgrade to publish more videos." },
};
const DAY_MS = 86_400_000;
function deletedWhen(trashedAt: number): string {
  const days = Math.floor((Date.now() - trashedAt) / DAY_MS);
  return days <= 0 ? "Deleted today" : days === 1 ? "Deleted yesterday" : `Deleted ${days} days ago`;
}

export default function SettingsPanel(props: Props) {
  const { customCursorEnabled, onCustomCursorChanged, onDisconnectTelegram, onClose, onBeatRestored, plans } = props;
  const plansEntry = props.plansEntry ?? SETTINGS_PLANS_ENTRY;
  const phone = usePhone();
  // Computer: the open place. Phone: the page pushed over the profile (null = the profile itself).
  const [active, setActive] = useState<Section | null>(props.plansEntry ? "plan" : props.selling?.first ? "selling" : phone ? null : "account");
  const [theme, setTheme] = useAppTheme();
  const account = useAccountSettings();
  const [preferenceBusy, setPreferenceBusy] = useState(false);
  const [trashItems, setTrashItems] = useState<TrashItem[]>([]);
  const [loadingTrash, setLoadingTrash] = useState(true);
  const [restoringIds, setRestoringIds] = useState<Set<string>>(() => new Set());
  const [trashError, setTrashError] = useState<string | null>(null);
  const [trashMessage, setTrashMessage] = useState<string | null>(null);
  const [purging, setPurging] = useState(false);
  const [cache, setCache] = useState<"clearing" | "cleared" | null>(null);

  useEffect(() => {
    let mounted = true;
    void plans.refreshCurrent();
    void plans.refreshCatalog();
    void plans.refreshPortal();
    (props.trashSource ?? platform.trash).listBeats().then(items => { if (mounted) setTrashItems(items); })
      .catch(console.error).finally(() => { if (mounted) setLoadingTrash(false); });
    return () => { mounted = false; };
  }, []);

  const toggleCursor = async () => {
    if (preferenceBusy) return;
    const next = !customCursorEnabled; setPreferenceBusy(true);
    try { await platform.preferences.setCustomCursor(next); onCustomCursorChanged(next); }
    finally { setPreferenceBusy(false); }
  };

  // Copias locales del catálogo: limpiar solo libera espacio en este dispositivo (nunca toca PostgreSQL ni Telegram).
  const clearCache = async () => {
    if (!props.localCaches) return;
    setCache("clearing");
    try { await props.localCaches.clear("all"); setCache("cleared"); } catch { setCache(null); }
  };

  const restore = (item: TrashItem) => {
    // Only this row becomes busy; the other rows stay usable while the restore runs. A second click on it is ignored.
    if (restoringIds.has(item.id)) return;
    setRestoringIds(current => new Set(current).add(item.id));
    setTrashError(null);
    void (props.trashSource ?? platform.trash).restoreBeat(item.id)
      .then(beat => {
        setTrashItems(items => items.filter(x => x.id !== item.id));
        onBeatRestored?.(beat);
      })
      .catch((e: any) => { setTrashError(String(e?.message || e)); })
      .finally(() => {
        setRestoringIds(current => { const next = new Set(current); next.delete(item.id); return next; });
      });
  };

  const emptyTrash = () => {
    if (!props.networkOnline) {
      setTrashMessage(null);
      setTrashError("Connect to the internet before permanently emptying beat Trash.");
      return;
    }
    if (!trashItems.length) return;
    const requested = trashItems.length;
    const cloudPurge = trashItems.some(item => item.is_cloud);

    // Cloud Trash remains visible until the server verifies every asset delete.
    if (!cloudPurge) setTrashItems([]);
    setPurging(true);
    setTrashError(null);
    setTrashMessage(`Deleting ${requested} beat${requested === 1 ? "" : "s"} in background…`);

    void (async () => {
      try {
        const purged = await (props.trashSource ?? platform.trash).purgeBeats();
        const remaining = await (props.trashSource ?? platform.trash).listBeats();
        setTrashItems(remaining);
        if (remaining.length > 0) {
          setTrashError(`${remaining.length} item(s) remain in Trash. The deletion can be retried.`);
          setTrashMessage(null);
        } else {
          setTrashMessage(`${purged || requested} beat${(purged || requested) === 1 ? "" : "s"} ${cloudPurge ? "permanently deleted" : "queued for permanent deletion"}.`);
          window.setTimeout(() => setTrashMessage(null), 3500);
          props.onTrashEmptied?.();
        }
      } catch (e: any) {
        // If the request never reached/committed at the backend, restore the real
        // local Trash instead of pretending deletion succeeded.
        setTrashError(String(e?.message || e));
        setTrashMessage(null);
        try { setTrashItems(await (props.trashSource ?? platform.trash).listBeats()); } catch {}
      } finally {
        setPurging(false);
      }
    })();
  };

  const reason = PLANS_REASON[plansEntry.source];

  const planPane = <PlansView plans={plans} entry={plansEntry} reason={reason && <div className="bgst-reason" data-plans-reason={plansEntry.source}>
    <b>{reason.heading}</b>
    <span>{reason.body}</span>
    {plansEntry.source === "beat_limit" && trashItems.length > 0 && <div>
      <span>Or free up space: the {trashItems.length} beat{trashItems.length === 1 ? "" : "s"} in your Trash still count{trashItems.length === 1 ? "s" : ""} toward the limit.</span>
      <Button size={36} variant="danger" disabled={purging || !props.networkOnline} onClick={() => void emptyTrash()}>{purging ? "Emptying…" : "Empty trash"}</Button>
    </div>}
    {plansEntry.source === "beat_limit" && <FormStatus error={trashError} />}
  </div>} />;

  const logOut = () => void onDisconnectTelegram();
  // Phone: the profile's link and «Log out» are on the profile page itself.
  const accountPane = <AccountPane model={account} plans={plans} onViewPlans={() => setActive("plan")} {...(phone ? null : { profile: props.profile, onLogOut: logOut })} />;

  const preferencesPane = <Pane title={phone ? "Appearance & cache" : "Preferences"}>
    <List>
      <Row hover={false} title="Appearance" end={<Segmented size={36} label="Appearance" options={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} value={theme} onChange={setTheme} />} />
      {!props.hideCustomCursor && <Row hover={false} title="Custom cursor"
        end={<Switch label="Custom cursor" checked={customCursorEnabled} onChange={() => void toggleCursor()} />} />}
      {props.localCaches && <Row hover={false} title="Cache"
        note={cache === "cleared" ? <span role="status">Cleared. Your beats are not deleted.</span> : undefined}
        end={<Button size={36} disabled={cache === "clearing"} onClick={() => void clearCache()}>Clear cache</Button>} />}
    </List>
  </Pane>;

  const trashPane = <Pane title="Trash"
    action={trashItems.length > 0 && <Button size={36} variant="danger" disabled={purging || !props.networkOnline} title={!props.networkOnline ? "Internet connection required" : undefined} onClick={() => void emptyTrash()}>{purging ? "Emptying…" : "Empty Trash"}</Button>}>
    <List>
      {trashItems.map(item => <div key={item.id} data-trash-item-id={item.id} data-trash-beat-name={item.beat_name || "Untitled beat"}>
        <Row title={item.beat_name || "Untitled beat"} note={deletedWhen(item.trashed_at)}
          end={<Button size={36} disabled={restoringIds.has(item.id)} onClick={() => restore(item)}>{restoringIds.has(item.id) ? "Restoring…" : "Restore"}</Button>} />
      </div>)}
      {trashItems.length === 0 && <Row hover={false} title={loadingTrash ? "Loading…" : "Trash is empty"} note={loadingTrash ? undefined : "Deleted beats stay here until you empty the Trash"} />}
    </List>
    {trashMessage && <FormStatus message={trashMessage} />}
    <FormStatus error={trashError} />
  </Pane>;

  const panes: Record<Section, ReactNode> = { plan: planPane, account: accountPane, selling: props.selling?.pane, preferences: preferencesPane, trash: trashPane };

  if (phone) {
    const { me, profile } = props;
    const used = me?.beats ?? null, max = plans.current?.quotas.max_beats ?? null;
    const open = (section: Section) => () => setActive(section);
    const link = (href: string) => () => { window.open(href, "_blank", "noreferrer"); };
    return (
      <div className="bg-root bgst">
        <PushPage title="Profile" onBack={onClose}>
          <div className="bgst-phone">
            <header className="bgst-me">
              {me?.look && <ProfileLook layers={me.look.layers} size={96} />}
              {profile && <h2>@{profile.handle}</h2>}
              <div>
                {profile && <ProfileButton profile={profile} />}
              </div>
            </header>
            <List>
              <Row hover={false} title={used !== null && max ? `${used} of ${max} beats used` : plans.current?.label ?? "Plan"} note={plans.current && max ? plans.current.label : undefined}
                end={canUpgrade(plans.current) ? <Button size={36} variant="primary" onClick={open("plan")}>Upgrade</Button> : undefined} />
            </List>
            <List>
              <Row title="Inbox" onClick={() => { onClose(); socialView.openInbox(); }} />
              {me?.look?.onInvite && <Row title="Invite friends" onClick={me.look.onInvite} />}
            </List>
            <List>
              <Row title="Account" onClick={open("account")} />
              {props.selling && <Row title="Selling" onClick={open("selling")} />}
              <Row title="Appearance & cache" onClick={open("preferences")} />
              <Row title="Trash" onClick={open("trash")} />
            </List>
            <List>
              <Row title="Privacy Policy" onClick={link("/privacy")} />
              <Row title="Terms of Service" onClick={link("/terms")} />
              <Row title="Log out" onClick={logOut} />
            </List>
          </div>
          {active && <PushPage onBack={() => setActive(null)}>{panes[active]}</PushPage>}
        </PushPage>
      </div>
    );
  }

  return (
    <div className="bg-root bgst">
      <Overlay onClose={onClose}>
        <GlassObject size="large" labelledBy="bgst-settings-title" onClose={onClose}>
          <div className="bgst-settings" data-settings={active}>
            <nav aria-label="Settings">
              <h3 id="bgst-settings-title">Settings</h3>
              {SECTIONS.filter(([id]) => panes[id]).map(([id, label, icon]) => <button type="button" key={id} aria-current={active === id ? "true" : undefined} onClick={() => setActive(id)}><Icon name={icon} />{label}</button>)}
              {/* Los textos legales viven solo en /privacy y /terms; se abren aparte para no cerrar la Gallery ni cortar la reproducción. */}
              <p>
                {([["/privacy", "Privacy Policy"], ["/terms", "Terms of Service"]] as const).map(([href, label]) => <a key={href} href={href} target="_blank" rel="noreferrer">{label}</a>)}
              </p>
            </nav>
            {active && panes[active]}
          </div>
        </GlassObject>
      </Overlay>
    </div>
  );
}
