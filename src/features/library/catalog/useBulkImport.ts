// The folder import, wired to this account's Gallery.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CurrentPlan } from "../../billing/billingPresentation";
import { createBulkImport, type BulkLimits, type BulkPorts, type Facts } from "../../import/bulk/bulkImport";
import { nameKey } from "../../import/bulk/bulkPlan";
import { canChooseFolder, pickFolder } from "../../import/bulk/folderFiles";
import type { CatalogApi } from "./catalogApi";
import type { CatalogMutations } from "./catalogMutations";

/** The names in the account and how many beats count for the plan (saved copies do not; the trash does). */
export async function readLibrary(api: Pick<CatalogApi, "listBeats">): Promise<{ names: ReadonlySet<string>; used: number }> {
  const names = new Set<string>();
  const trash = await api.listBeats({ state: "TRASH", limit: 1, includeTotal: true });
  let used = trash.totalMatched ?? 0;
  for (let cursor: string | null = null, first = true; first || cursor; first = false) {
    const page: Awaited<ReturnType<CatalogApi["listBeats"]>> = await api.listBeats({ state: "ACTIVE", limit: 240, cursor });
    for (const item of page.items) { names.add(nameKey(item.name)); if (!item.copy) used++; }
    cursor = page.nextCursor;
  }
  return { names, used };
}

/** What was heard only fills what is still empty; a beat the owner changed meanwhile is left as it is. */
export async function fillDetails({ getBeat, patchBeat }: Pick<CatalogMutations, "getBeat" | "patchBeat">, beatId: string, found: Facts): Promise<void> {
  const beat = await getBeat(beatId);
  if (beat.state !== "ACTIVE") return;
  const patch = { ...(found.bpm && !beat.bpm && { bpm: found.bpm }), ...(found.key && !beat.key && { key: found.key }) };
  if (Object.keys(patch).length) await patchBeat({ beatId, expectedVersion: beat.version, patch });
}

const online = () => (navigator.onLine === false ? new Promise<void>((resolve) => window.addEventListener("online", () => resolve(), { once: true })) : Promise.resolve());

export function useBulkImport({ api, plan, mutations, onImported, refreshLibrary }: Pick<BulkPorts, "onImported" | "refreshLibrary"> & { mutations: Pick<CatalogMutations, "importBeat" | "getBeat" | "patchBeat">; api: Pick<CatalogApi, "listBeats">; plan: Pick<CurrentPlan, "quotas" | "entitlements"> | null }) {
  const limits: BulkLimits | null = plan && { maxBeats: plan.quotas.max_beats, projects: plan.entitlements.upload_project, maxProjectBytes: plan.quotas.max_project_zip_bytes };
  const now = useRef({ api, limits, mutations, onImported, refreshLibrary }); now.current = { api, limits, mutations, onImported, refreshLibrary };
  const [bulk] = useState(() => createBulkImport({
    library: () => readLibrary(now.current.api), limits: () => now.current.limits, importBeat: (input) => now.current.mutations.importBeat(input), fillDetails: (beatId, found) => fillDetails(now.current.mutations, beatId, found),
    onImported: () => now.current.onImported(), refreshLibrary: () => now.current.refreshLibrary(), online,
  }));
  useEffect(() => () => bulk.dispose(), [bulk]);
  const state = useSyncExternalStore(bulk.subscribe, bulk.getSnapshot, bulk.getSnapshot);
  const chooseFolder = useCallback(async () => { const files = await pickFolder(); if (files) await bulk.read(files); }, [bulk]);
  return { bulk, state, limits, uploading: state.phase === "uploading", chooseFolder: canChooseFolder() ? chooseFolder : null };
}
