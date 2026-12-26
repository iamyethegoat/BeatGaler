// What friends share with me, inside my Gallery: their folders next to mine, their beats mixed in when I search, filter or turn «Shared» on,
// and an accepted invitation opened in its place. Only with the server's Cowork.
import { useCallback, useMemo, useRef, type RefObject } from "react";
import { useCoworkOpen } from "../../social/cowork/coworkOpen";
import type { CatalogServices } from "./catalogLibraryProvider";
import type { CatalogGalleryScope } from "./useCatalogGalleryScope";
import { useSharedFolders } from "./useSharedFolders";
import { useSharedGallery } from "./useSharedGallery";

export function useSharedWithMe({ services, scope, scrollerRef }: {
  services: CatalogServices; scope: CatalogGalleryScope; scrollerRef: RefObject<HTMLDivElement | null>;
}) {
  const { actions, filters, snapshot } = scope;
  const { drawer, setDrawer } = scope.editor;
  const refreshFolders = useRef<() => void>(() => {});
  // A grant accepted or left changes the Gallery but not my library's revision: beats, tags («Shared» too) and the shared folders again.
  const refresh = useCallback(() => { actions.refreshShared(); refreshFolders.current(); }, [actions]);
  const dropGrant = useCallback((grantId: string) => {
    const items = services.store.getSnapshot().blocks.flatMap((block) => block.items);
    for (const item of items) if (item.grant?.grantId === grantId) services.playback.confirmTrash(item.id);
    refresh();
  }, [services, refresh]);
  const folders = useSharedFolders({
    api: services.cowork ?? null, sharedItems: services.sharedItems ?? null, piles: Boolean(services.folders),
    grant: filters.sharedFolderGrant, changing: filters.changing, myFolderOpen: Boolean(filters.folderId), filtering: filters.filtering,
    revision: snapshot.revision, open: actions.openSharedFolder, notify: actions.notify, rejectOffline: actions.rejectOfflineMutation,
    onLeft: dropGrant,
  });
  refreshFolders.current = folders.refresh;
  const beatActions = useMemo(() => ({ ...actions, refreshShared: refresh }), [actions, refresh]);
  // Their beats have their own menu, and Edit goes through the grant.
  const beats = useSharedGallery({ services, scrollerRef, filters, actions: beatActions, setDrawer });

  // An accepted invitation (Inbox «Open», the /collab page's #cowork=): its shared folder opens. An older grant on a single beat turns
  // «Shared» on with that beat in view. From the /collab page only the grant is known: its target is read first.
  useCoworkOpen(({ grantId, target, targetId }) => {
    const openGrant = (kind: "BEAT" | "FOLDER" | null, beatId: string | null) => {
      const clearFilters = () => { filters.setSearch(""); filters.clearTagFilters(); };
      if (kind === "FOLDER" && folders.enabled) { clearFilters(); actions.openSharedFolder(grantId); folders.refresh(); return; }
      if (beats.reveal({ grantId, beatId })) return;
      actions.openFolder(null);
      clearFilters();
    };
    if (target || !services.cowork) { openGrant(target, target === "BEAT" ? targetId : null); return; }
    void services.cowork.list("received", { grantId }).then((page) => page.items[0] ?? null, () => null)
      .then((grant) => openGrant(grant?.target ?? null, grant?.target === "BEAT" ? grant.targetId : null));
  });

  return { folders, beats, refresh, /** The open window is a friend's beat. */ editing: Boolean(drawer && beats.isShared(drawer.beat.id)) };
}
export type SharedWithMe = ReturnType<typeof useSharedWithMe>;
