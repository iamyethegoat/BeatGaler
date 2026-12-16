// Once the account's gallery is open, brings in the beats this browser holds from the guest gallery (see guestMigration).
// Their cards are there from the first moment, while they upload: the gallery of a new account is never shown empty.
import { useEffect, useRef, useState } from "react";
import type { Beat } from "../../types";
import { track } from "../analytics/analytics";
import { appAlert } from "../../lib/dialog";
import { browserGuestBeatBox, guestAsBeat } from "./guestBeatBox";
import { startGuestMigration, type GuestMigrationPorts } from "./guestMigration";

export function useGuestMigration({ accountId, ready, importBeat, onImported, onLimit }: {
  accountId: string;
  /** The gallery already shows what the server confirms. */
  ready: boolean;
  importBeat: GuestMigrationPorts["importBeat"];
  onImported: () => void;
  onLimit: () => void;
}) {
  const ports = useRef({ importBeat, onImported, onLimit });
  ports.current = { importBeat, onImported, onLimit };
  const again = useRef<() => void>(() => {});
  /** One card per beat on its way; `realId` once it is in the account, until the gallery shows the real one. */
  const [cards, setCards] = useState<{ id: string; beat: Beat; realId: string | null }[]>([]);
  useEffect(() => {
    let current = true;
    void browserGuestBeatBox().list().then((stored) => {
      if (current) setCards(stored.filter((guest) => !guest.accountId || guest.accountId === accountId).map((guest) => ({ id: guest.id, beat: guestAsBeat(guest, ""), realId: null })));
    }, () => {});
    return () => { current = false; setCards([]); };
  }, [accountId]);
  useEffect(() => {
    if (!ready) return;
    let failureCounted = false;
    const run = startGuestMigration(
      { box: browserGuestBeatBox(), accountId, importBeat: (input) => ports.current.importBeat(input), locks: typeof navigator !== "undefined" ? navigator.locks ?? null : null,
        onLanded: (guestId, beatId) => setCards((now) => (beatId ? now.map((card) => (card.id === guestId ? { ...card, realId: beatId } : card)) : now.filter((card) => card.id !== guestId))) },
      (result) => {
        if (result.imported.length) { track("guest_migration_completed", { beats: result.imported.length }); ports.current.onImported(); }
        // Counted once, however many retries follow; the reason tells a full plan from something to retry.
        if (result.waiting && !failureCounted) { failureCounted = true; track("guest_migration_failed", { beats: result.waiting, reason: result.limit ? "plan_limit" : "pending" }); }
        if (result.limit) ports.current.onLimit();
        // A beat that can never be imported has left the box: the same notice as a failed import anywhere else.
        if (result.failed.length) track("guest_migration_failed", { beats: result.failed.length, reason: "unconvertible" });
        for (const { name, reason } of result.failed) void appAlert({ title: "Import failed", message: `"${name}" could not be added to your account. ${reason}`, danger: true });
      },
    );
    again.current = run.again;
    return () => { again.current = () => {}; run.stop(); };
  }, [accountId, ready]);
  /** Tries again at once: the plan changed or room was made. */
  return { again: () => again.current(), cards };
}
