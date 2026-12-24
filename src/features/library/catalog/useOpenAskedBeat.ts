// A beat a public page asked the Gallery to open, once: a copy that was saved before (`#copy=`, publicCopy) or one's own beat in Edit
// (galleryIntent). It may not be among the cards on show, so it is read by its id.
import { useEffect, useState } from "react";
import { errorNotice, type Notice } from "../../../lib/notice";
import { takeBeatEditRequest } from "../../profile/galleryIntent";
import type { GalleryCopiesPorts } from "./catalogCopies";
import type { CatalogServices } from "./catalogLibraryProvider";
import { beatFromCatalogDetail } from "./catalogMutations";

export function useOpenAskedBeat({ mutations, media }: Pick<CatalogServices, "mutations" | "media">, setDrawer: GalleryCopiesPorts["setDrawer"], notify: (notice: Notice) => void) {
  const [copyId] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("copy"));
  const [editId] = useState(takeBeatEditRequest);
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
  useEffect(() => {
    if (!editId) return;
    let active = true;
    void mutations.getBeat(editId).then(async detail => {
      if (!active) return;
      setDrawer({ beat: beatFromCatalogDetail(detail), mode: "edit" });
      if (!detail.artwork) return;
      // Its cover follows: Edit does not wait for it.
      const image = await media.loadArtwork(detail.artwork, editId).catch(() => null);
      if (active) setDrawer(open => open?.beat.id === editId ? { ...open, beat: { ...open.beat, image_base64: image, image_preview_base64: image, artwork_pending: false } } : open);
    }, () => { if (active) notify(errorNotice("Couldn't open that beat.")); });
    return () => { active = false; };
  }, [editId, mutations, media, setDrawer, notify]);
}
