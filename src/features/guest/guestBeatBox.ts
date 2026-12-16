// The guest's box: the beats of a visitor without an account, kept only in this browser (IndexedDB) until they sign
// up and the beats are imported. Nothing here talks to the network. At most two beats: the first one is the guest
// gallery; the second one only waits for the sign-up.
import { CATALOG_IDB_TIMEOUTS, createIdbConnection, resolveIdbFactory } from "../library/catalog/catalogIdb";
import type { SlotKey } from "../library/catalog/catalogTransfer";
import type { Beat } from "../../types";

export const GUEST_BOX_DB = "beatgaler-guest-box";
/** A guest keeps one beat; the next one asks for an account before anything is read. */
export const GUEST_BOX_CAPACITY = 1;

export interface GuestBeatMeta {
  readonly name: string;
  readonly bpm: string;
  readonly key: string;
  readonly tags: readonly string[];
  readonly rating: number;
  readonly color: string;
  readonly color2: string;
  /** The cover as a data URL, or "" when the beat has none. */
  readonly image_base64: string;
}
export interface GuestBeat {
  readonly id: string;
  /** Position in the gallery: the first beat added is 0. */
  readonly order: number;
  /**
   * The MP3 the beat plays from and is imported with. For a WAV it is the converted MP3, made once: converting again may
   * not give the same bytes. A WAV is kept before its MP3 is made: until then this is null (and fileName empty) and the
   * beat plays its WAV.
   */
  readonly file: Blob | null;
  readonly fileName: string;
  /** The original WAV, when the beat was added from one. */
  readonly wav: { readonly file: Blob; readonly fileName: string } | null;
  readonly meta: GuestBeatMeta;
  /** The same key on every try of this beat's import, so that it is never imported twice. */
  readonly idempotencyKey: string;
  /**
   * The keys its files are encrypted with on that import, kept before the import starts so that every try encrypts the same way (D11). They
   * sit next to the beat's own unencrypted files, so keeping them here exposes nothing more. A new import key goes with new file keys (null).
   * Beats kept before encryption have none (undefined).
   */
  readonly fileKeys?: readonly SlotKey[] | null;
  /** The account this beat was handed to when its import started; it is not imported into another one. */
  readonly accountId: string | null;
}
interface Backend {
  all(): Promise<GuestBeat[]>;
  put(beat: GuestBeat): Promise<void>;
  /** Writes the MP3 into the browser's copy of the beat only if that copy has none; returns that copy as it is now (null: gone). */
  keepMaster(id: string, master: File): Promise<GuestBeat | null>;
  delete(id: string): Promise<void>;
}

function indexedDbBackend(factory?: IDBFactory | null): Backend | null {
  const idb = resolveIdbFactory(factory);
  if (!idb) return null;
  const conn = createIdbConnection({ factory: idb, name: GUEST_BOX_DB, version: 1, stores: [{ name: "beats", keyPath: "id" }], settle: "transaction", retryOpen: true, closeOnVersionChange: true, timeouts: CATALOG_IDB_TIMEOUTS.guestBox });
  const tx = <T,>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void) => conn.run<T>(mode, ["beats"], (t) => fn(t.objectStore("beats")));
  return {
    all: async () => (await tx<GuestBeat[]>("readonly", (store) => store.getAll())) ?? [],
    put: async (beat) => { await tx("readwrite", (store) => { store.put(beat); }); },
    keepMaster: async (id, master) => {
      let now: GuestBeat | null = null;
      // Read and write in one transaction: another tab cannot slip in between.
      await tx("readwrite", (store) => {
        const read = store.get(id) as IDBRequest<GuestBeat | undefined>;
        read.onsuccess = () => {
          const row = read.result ?? null;
          now = row && !row.file ? { ...row, file: master, fileName: master.name } : row;
          if (now !== row) store.put(now);
        };
      });
      return now;
    },
    delete: async (id) => { await tx("readwrite", (store) => { store.delete(id); }); },
  };
}

export class GuestBoxFull extends Error {
  constructor() { super("The guest box is full."); this.name = "GuestBoxFull"; }
}

export function createGuestBeatBox(options: { idb?: IDBFactory | null; newId?: () => string; capacity?: number } = {}) {
  const newId = options.newId ?? (() => crypto.randomUUID());
  const capacity = options.capacity ?? GUEST_BOX_CAPACITY;
  let backend: Backend | null = null;
  try { backend = indexedDbBackend(options.idb); } catch { backend = null; }
  // What this tab holds. It is the truth while the page lives; the browser's copy is what survives a reload.
  let beats: GuestBeat[] | null = null;
  // Beats the browser could not keep (no space, no IndexedDB): they live until the page is closed.
  const unsaved = new Set<string>();

  // This tab's writes reach the browser one at a time, in the order they were made, as IndexedDB runs them anyway.
  let lastWrite: Promise<unknown> = Promise.resolve();
  const write = <T,>(run: (to: Backend) => Promise<T>): Promise<T> => {
    const next = lastWrite.then(() => { if (!backend) throw new Error("no IndexedDB"); return run(backend); });
    lastWrite = next.catch(() => undefined);
    return next;
  };

  const sorted = (list: GuestBeat[]) => [...list].sort((a, b) => a.order - b.order);
  async function list(): Promise<GuestBeat[]> {
    if (!beats) {
      let stored: GuestBeat[] = [];
      try { stored = (await backend?.all()) ?? []; } catch { stored = []; }
      beats ??= sorted(stored);
    }
    return beats;
  }
  async function keep(beat: GuestBeat): Promise<void> {
    try {
      await write((to) => to.put(beat));
      unsaved.delete(beat.id);
    } catch { unsaved.add(beat.id); }
  }
  async function change(id: string, next: (beat: GuestBeat) => GuestBeat): Promise<GuestBeat | null> {
    await list();
    // Read after the wait: another change (the MP3 arriving, an edit) may have landed meanwhile.
    const found = beats!.find((beat) => beat.id === id);
    if (!found) return null;
    const changed = next(found);
    beats = beats!.map((beat) => (beat.id === id ? changed : beat));
    await keep(changed);
    return changed;
  }

  return {
    list,
    /** Whether this beat will still be there after a reload. */
    persisted: (id: string) => !unsaved.has(id),
    /** Adds a beat after the ones already there. Throws GuestBoxFull when the box is at its capacity. */
    async add(input: { file: Blob | null; fileName: string; wav?: GuestBeat["wav"]; meta: GuestBeatMeta }): Promise<GuestBeat> {
      if (!input.file && !input.wav) throw new Error("A beat needs its MP3 or its WAV.");
      const current = await list();
      if (current.length >= capacity) throw new GuestBoxFull();
      const beat: GuestBeat = { id: newId(), order: current.length ? current[current.length - 1].order + 1 : 0, file: input.file, fileName: input.fileName, wav: input.wav ?? null, meta: input.meta, idempotencyKey: newId(), accountId: null };
      beats = [...current, beat];
      await keep(beat);
      return beat;
    },
    /**
     * Changes a beat's metadata, the account it is assigned to, its import key (only once the import made with the
     * old key ended without a beat) or the file keys of that import. Returns the beat as it is now, or null if it is gone.
     */
    async update(id: string, patch: { meta?: GuestBeatMeta; accountId?: string | null; idempotencyKey?: string; fileKeys?: readonly SlotKey[] | null }): Promise<GuestBeat | null> {
      return change(id, (found) => ({ ...found, ...patch }));
    },
    /**
     * Keeps the MP3 made from a beat's WAV. It is made once: a beat that already has one keeps it. The browser's copy
     * decides, as other tabs share it: if it already has an MP3 this tab takes that one, and if the beat is gone there
     * (imported or removed elsewhere) it is gone here too. If the browser has no room for the MP3, this tab keeps it (and
     * imports with it) while the browser keeps the beat saved with its WAV. Returns the beat as it is now, or null.
     */
    async keepMaster(id: string, master: File): Promise<GuestBeat | null> {
      await list();
      const found = beats!.find((beat) => beat.id === id);
      if (!found || found.file) return found ?? null;
      // This tab sees it at once, so that an edit made meanwhile writes it too.
      const set = (now: GuestBeat | null) => { beats = now ? beats!.map((beat) => (beat.id === id ? { ...beat, file: now.file, fileName: now.fileName } : beat)) : beats!.filter((beat) => beat.id !== id); };
      set({ ...found, file: master, fileName: master.name });
      // A beat the browser could not keep lives only in this tab: it is saved whole, now that there may be room.
      if (!backend || unsaved.has(id)) { const now = beats!.find((beat) => beat.id === id)!; await keep(now); return now; }
      try { set(await write((to) => to.keepMaster(id, master))); }
      catch { /* no room: the MP3 stays in this tab only, and the beat stays saved with its WAV */ }
      return beats!.find((beat) => beat.id === id) ?? null;
    },
    /** Forgets a beat. During the migration this is called only once the beat is confirmed in the account. */
    async remove(id: string): Promise<void> {
      beats = (await list()).filter((beat) => beat.id !== id);
      unsaved.delete(id);
      try { if (backend) await write((to) => to.delete(id)); } catch { /* it is gone from this tab; a leftover copy is removed by the next successful delete */ }
    },
  };
}
export type GuestBeatBox = ReturnType<typeof createGuestBeatBox>;

/** The file a stored beat plays: its MP3, or its WAV while that MP3 is still being made. */
export function guestPlayback(guest: GuestBeat): { readonly file: Blob; readonly fileName: string } {
  return guest.file ? { file: guest.file, fileName: guest.fileName } : guest.wav!;
}

/** The stored beat in the shape the card, the player and the editor work with. `url` plays `guestPlayback(guest)`, when there is one to play. */
export function guestAsBeat(guest: GuestBeat, url: string): Beat {
  const { meta } = guest;
  return {
    id: guest.id, name: meta.name, folder_path: `guest://${guest.id}`, mp3_path: guestPlayback(guest).fileName, wav_path: null, playback_path: url,
    bpm: meta.bpm, key: meta.key, needs_resolution: false, tags: [...meta.tags], rating: meta.rating, image_base64: meta.image_base64 || null,
    has_wav: false, has_stems: false, has_samples: false, samples_path: null, has_flp: false, has_als: false, stems_path: null, flp_path: null, als_path: null,
    other_files: [], color: meta.color, color2: meta.color2, has_loop: false, loop_path: null,
  };
}

let shared: GuestBeatBox | null = null;
/** The box of this browser. */
export function browserGuestBeatBox(): GuestBeatBox { return shared ??= createGuestBeatBox(); }
