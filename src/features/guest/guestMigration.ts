// Brings the guest's beats into the account they just entered, through the normal import. Each beat is independent
// and is forgotten from the guest box only once its import is confirmed; anything else leaves it there for a later
// try with the same key, so a beat is never imported twice (see importBeat's `resume`). Every try of one import
// encrypts its files with the same keys, kept with the beat before the import starts (D11).
import { CatalogApiError } from "../library/catalog/catalogHttp";
import type { ImportResume, TransferFiles, TransferOutcome } from "../library/catalog/catalogMutations";
import type { SlotKey } from "../library/catalog/catalogTransfer";
import { BEAT_NAME_MAX } from "../../lib/metadataValidation";
import { createWebWavMaster } from "../import/webWavMaster";
import { UnconvertibleWavError } from "../import/unconvertibleWavError";
import type { GuestBeat, GuestBeatBox, GuestBeatMeta } from "./guestBeatBox";

export interface GuestMigrationPorts {
  box: GuestBeatBox;
  accountId: string;
  importBeat(input: { beat: Omit<GuestBeatMeta, "tags" | "image_base64"> & { tags: string[]; image_base64: string | null }; files: TransferFiles; resume: ImportResume }): Promise<TransferOutcome>;
  /** The browser's locks, so that only one tab imports at a time. Without them the import key still prevents a duplicate. */
  locks?: Pick<LockManager, "request"> | null;
  newKey?: () => string;
  /** A beat of the box stopped being on its way: it is in the account as `beatId`, or (null) the plan has no room for it or it cannot be imported. */
  onLanded?(guestId: string, beatId: string | null): void;
  /** A beat that can never be imported (its WAV cannot be converted to the MP3) has left the box: its name and why. */
  onFailed?(name: string, reason: string): void;
}
export interface GuestMigrationResult {
  /** Names of the beats now in the account. */
  imported: string[];
  /** Beats still in the box that belong to this account (or to none yet). */
  waiting: number;
  /** The plan does not admit more beats. */
  limit: boolean;
}

const LOCK = "beatgaler:guest-migration";
const codeOf = (error: unknown) => (error instanceof CatalogApiError ? error.code : null);
/** Another name for a beat whose name is taken in the account, within the name limit. */
const renamed = (name: string) => `${Array.from(name).slice(0, BEAT_NAME_MAX - 2).join("")} 2`;
const wavOf = (beat: GuestBeat) => (beat.wav ? new File([beat.wav.file], beat.wav.fileName, { type: beat.wav.file.type || "audio/wav" }) : null);
const filesOf = (beat: GuestBeat, master: Blob): TransferFiles => ({
  master: new File([master], beat.fileName, { type: master.type || "audio/mpeg" }),
  wav: wavOf(beat),
});
/** The beat with the MP3 of its WAV made and kept; null when it cannot be made now (another try may work); the error when it never can. */
async function withMaster(box: GuestBeatBox, beat: GuestBeat): Promise<GuestBeat | UnconvertibleWavError | null> {
  try { return await box.keepMaster(beat.id, await createWebWavMaster(wavOf(beat)!)); }
  catch (error) { return error instanceof UnconvertibleWavError ? error : null; }
}

async function migrate({ box, accountId, importBeat, onLanded, onFailed, newKey = () => crypto.randomUUID() }: GuestMigrationPorts): Promise<GuestMigrationResult> {
  const result: GuestMigrationResult = { imported: [], waiting: 0, limit: false };
  // Another import of the beat: a new import key, and new file keys with it (one key encrypts one content).
  const newImport = () => ({ idempotencyKey: newKey(), fileKeys: null });
  // Newest first: the beat that was waiting for the account goes up before the one already in the guest gallery.
  for (const stored of [...(await box.list())].reverse()) {
    // A beat handed to another account stays for that account.
    if (stored.accountId && stored.accountId !== accountId) continue;
    if (result.limit) { result.waiting++; onLanded?.(stored.id, null); continue; }
    // The account is written down before anything is sent.
    let beat = stored.accountId ? stored : await box.update(stored.id, { accountId });
    // A WAV kept before its MP3 was made (the guest gallery was closed first) gets it now, kept before anything is sent.
    // One that can never be converted leaves the box at once, so that it is not decoded again on every try; it says so
    // right then, as the pass's result is not delivered once the migration is stopped.
    if (beat && !beat.file) {
      const made = await withMaster(box, beat);
      if (made instanceof UnconvertibleWavError) { await box.remove(beat.id); onFailed?.(beat.meta.name, made.message); onLanded?.(beat.id, null); continue; }
      beat = made;
    }
    let done = false;
    // A second try only after what makes it a different import: a new name or a new key.
    for (let attempt = 0; beat?.file && !done && attempt < 2; attempt++) {
      let again: Parameters<GuestBeatBox["update"]>[1] | null = null;
      try {
        const id = beat.id;
        const resume = { idempotencyKey: beat.idempotencyKey, guest: true, keys: beat.fileKeys ?? undefined, persistKeys: async (keys: SlotKey[]) => { await box.update(id, { fileKeys: keys }); } };
        const outcome = await importBeat({ beat: { ...beat.meta, tags: [...beat.meta.tags], image_base64: beat.meta.image_base64 || null }, files: filesOf(beat, beat.file), resume });
        if (outcome.status === "committed") { result.imported.push(beat.meta.name); await box.remove(beat.id); done = true; onLanded?.(beat.id, outcome.beatId ?? null); }
        else if (outcome.status === "conflict" && outcome.error?.code === "NAME_TAKEN") again = { meta: { ...beat.meta, name: renamed(beat.meta.name) }, ...newImport() };
        // The import ended without a beat: the next one is a new operation.
        else if (outcome.status === "failed" || outcome.status === "canceled") again = newImport();
        else break;
      } catch (error) {
        if (codeOf(error) === "QUOTA_EXCEEDED") { result.limit = true; onLanded?.(stored.id, null); break; }
        if (codeOf(error) !== "NAME_TAKEN") break;
        again = { meta: { ...beat.meta, name: renamed(beat.meta.name) }, ...newImport() };
      }
      if (again) beat = await box.update(beat.id, again);
    }
    if (!done) result.waiting++;
  }
  return result;
}

/** One pass over the guest box. Returns null when another tab is already doing it. */
export async function migrateGuestBeats(ports: GuestMigrationPorts): Promise<GuestMigrationResult | null> {
  if (!ports.locks) return migrate(ports);
  let result: GuestMigrationResult | null = null;
  await ports.locks.request(LOCK, { ifAvailable: true }, async (lock) => { if (lock) result = await migrate(ports); });
  return result;
}

const RETRY_AFTER_MS = [5_000, 15_000, 60_000, 300_000];
/**
 * Migrates now and, while beats are left waiting for something that may pass (network, Telegram, a confirmation), again
 * after growing waits. `again()` tries at once (the plan changed, room was made). Returns how to stop it.
 */
export function startGuestMigration(ports: GuestMigrationPorts, onResult: (result: GuestMigrationResult) => void, timers: { set(fn: () => void, ms: number): unknown; clear(id: unknown): void } = { set: (fn, ms) => window.setTimeout(fn, ms), clear: (id) => window.clearTimeout(id as number) }) {
  let stopped = false; let running = false; let tries = 0; let timer: unknown = null;
  async function run() {
    if (stopped || running) return;
    running = true;
    let result: GuestMigrationResult | null = null;
    try { result = await migrateGuestBeats(ports); } catch { result = null; } finally { running = false; }
    if (stopped) return;
    if (result) onResult(result);
    // Another tab at work, or beats still waiting: look again later. A full plan waits for `again()`.
    if ((result === null || (result.waiting > 0 && !result.limit)) && tries < RETRY_AFTER_MS.length) timer = timers.set(() => { timer = null; void run(); }, RETRY_AFTER_MS[tries++]);
  }
  void run();
  return {
    again() { if (timer !== null) { timers.clear(timer); timer = null; } tries = 0; void run(); },
    stop() { stopped = true; if (timer !== null) timers.clear(timer); },
  };
}
