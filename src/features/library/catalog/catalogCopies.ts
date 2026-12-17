// Ola 5 · W5 — saved copies in the Web (POST /catalog/v1/copies; cloud-server/catalog/saved-copies.js). A copy is a beat of whoever
// saves it that keeps the author's files: it can be played and downloaded, never shared, and its files are never replaced.
// One switch: where a shared beat can be downloaded, a signed-in person can save it.
import { CatalogApiError } from "./catalogHttp";
import { defaultIdempotencyKey } from "./catalogIdempotencyKey";
import { useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { Beat } from "../../../types";
import type { CatalogBeatDto } from "./catalogApi";
import type { CatalogCommandsApi, CatalogCopyTarget } from "./catalogCommandsApi";
import { beatFromCatalogDetail, type CatalogMutations } from "./catalogMutations";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";

/** What the Web says when someone tries to change the files of a copy. */
export const COPY_READ_ONLY_TEXT = "A saved copy keeps its files: they can't be replaced.";

/** "Save a copy" shows only where the shared beat can be downloaded, to a signed-in person who is not its owner. */
export const canSaveCopy = (shared: { ownerId: string; download: boolean }, viewerId: string | null): boolean =>
  shared.download && viewerId !== null && viewerId !== shared.ownerId;

export type SaveCopyResult =
  | { status: "saved"; beatId: string }
  /** It was saved before: `beatId` is that copy. */
  | { status: "already"; beatId: string | null }
  | { status: "limit"; max: number | null }
  /** The author changed or removed it meanwhile; saving again may work. */
  | { status: "changed" }
  /** Not shared (any more), or never there: Galer Cloud answers both the same way. */
  | { status: "gone" }
  | { status: "failed"; error: unknown };

/** Saves copies with one Idempotency-Key per attempt: a retry after a lost answer repeats the key, so it is saved only once.
 *  A new key comes only after Galer Cloud gave a final answer. */
export function createCatalogCopies({ commands, newKey = defaultIdempotencyKey }: { commands: Pick<CatalogCommandsApi, "saveCopy">; newKey?: () => string }) {
  const keys = new Map<string, string>();
  return {
    async save(target: CatalogCopyTarget): Promise<SaveCopyResult> {
      const attempt = JSON.stringify([target.ownerId, target.beatId, target.doorToken ?? null]);
      const key = keys.get(attempt) ?? newKey();
      keys.set(attempt, key);
      let result: SaveCopyResult;
      try {
        result = { status: "saved", beatId: (await commands.saveCopy(target, key)).beatId };
      } catch (error) {
        const code = error instanceof CatalogApiError ? error.code : "";
        const detail = error instanceof CatalogApiError ? error.detail : {};
        if (code === "ALREADY_SAVED") result = { status: "already", beatId: typeof detail.beatId === "string" ? detail.beatId : null };
        else if (code === "COPY_LIMIT") result = { status: "limit", max: typeof detail.max === "number" ? detail.max : null };
        else if (code === "SOURCE_CHANGED") result = { status: "changed" };
        else if (error instanceof CatalogApiError && error.status === 404) result = { status: "gone" };
        // A lost answer, a busy server or a reused key (IDEMPOTENCY_MISMATCH): the attempt keeps its key, except the last one.
        else { if (code === "IDEMPOTENCY_MISMATCH") keys.delete(attempt); return { status: "failed", error }; }
      }
      keys.delete(attempt);
      return result;
    },
  };
}
export type CatalogCopies = ReturnType<typeof createCatalogCopies>;

/** "Save a copy" for the page that shows a shared beat: it saves, says what happened, shows the new beat in the Gallery and,
 *  when it was saved before, opens that copy. */
export function createSaveCopyAction({ copies, setNotice, refresh, openCopy }: {
  copies: CatalogCopies; setNotice(notice: Notice | null): void; refresh(): void; openCopy(beatId: string): void;
}) {
  return async (target: CatalogCopyTarget): Promise<SaveCopyResult> => {
    const result = await copies.save(target);
    switch (result.status) {
      case "saved": refresh(); setNotice(successNotice("Saved to your gallery")); break;
      case "already": if (result.beatId) openCopy(result.beatId); else setNotice(successNotice("Already in your gallery")); break;
      case "limit": setNotice(errorNotice(`${result.max === null ? "Your plan's saved copies are full." : `Your plan keeps up to ${result.max} saved copies.`} Remove one or upgrade to save more.`)); break;
      case "changed": setNotice(errorNotice("This beat changed while saving. Try again.")); break;
      case "gone": setNotice(errorNotice("This beat is no longer shared.")); break;
      case "failed": setNotice(errorNotice("Couldn't save the copy. Try again.")); break;
    }
    return result;
  };
}

type OpenBeat = { beat: Beat; mode: "detail" | "edit" } | null;
export interface GalleryCopiesPorts {
  mutations: Pick<CatalogMutations, "getBeat" | "saveCopy">;
  knownDto(beatId: string): CatalogBeatDto | undefined;
  setDrawer: Dispatch<SetStateAction<OpenBeat>>;
  setNotice(notice: Notice | null): void;
  refresh(): void;
}
/** Reopen an existing saved copy after a public-page handoff. */
export function useOpenSavedCopy(mutations: GalleryCopiesPorts["mutations"], setDrawer: GalleryCopiesPorts["setDrawer"]) {
  const [copyId] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("copy"));
  useEffect(() => {
    if (!copyId) return;
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    let active = true;
    void mutations.getBeat(copyId).then(detail => {
      const beat = beatFromCatalogDetail(detail, null, true);
      if (active && beat.copy) setDrawer({ beat, mode: "detail" });
    }, () => {});
    return () => { active = false; };
  }, [copyId, mutations, setDrawer]);
}

/** Copies in the signed-in Gallery: the beat object of a copy says whose beat it was (only the detail knows), and "Save a copy"
 *  of a shared beat. */
export function createGalleryCopies({ mutations, knownDto, setDrawer, setNotice, refresh }: GalleryCopiesPorts) {
  const copies = createCatalogCopies({ commands: mutations });
  function openBeat(beat: Beat, mode: "detail" | "edit" = "detail") {
    setDrawer({ beat, mode });
    if (beat.copy && beat.copy.source === undefined) void mutations.getBeat(beat.id).then((detail) => {
      const { copy } = beatFromCatalogDetail(detail);
      setDrawer((open) => (open && open.beat.id === beat.id && copy ? { ...open, beat: { ...open.beat, copy } } : open));
    }, () => {}); // without it the object keeps saying "Saved copy"
  }
  /** `shown`: the beat of a card on screen, with its cover; a copy that is not on screen opens with the cover of a beat without one. */
  const saveCopy = (shared: CatalogCopyTarget, shown: (beatId: string) => Beat) => createSaveCopyAction({
    copies, setNotice, refresh,
    openCopy: (beatId) => { void mutations.getBeat(beatId).then((detail) => openBeat({ ...(knownDto(beatId) ? shown(beatId) : beatFromCatalogDetail(detail, null, true)), copy: beatFromCatalogDetail(detail).copy }), () => {}); },
  })(shared);
  return { openBeat, saveCopy };
}
