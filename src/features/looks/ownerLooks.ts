// Ola 8: the pictures of other accounts (the owner of a folder shared with me), read in batches from GET /looks/v1/users and kept for
// the session. Without the server's pictures (no source) nobody has one and the initial disc stays.
import { useEffect, useState } from "react";
import type { LookLayer, LooksApi } from "./looksApi";

type Source = Pick<LooksApi, "users">;
let source: Source | null = null;
const known = new Map<string, LookLayer[] | null>();
const waiting = new Map<string, Set<(layers: LookLayer[] | null) => void>>();
let timer: ReturnType<typeof setTimeout> | null = null;
const BATCH = 60;

export function setOwnerLooksSource(next: Source | null) { if (next !== source) { source = next; known.clear(); } }

function flush() {
  timer = null;
  const ids = [...waiting.keys()].filter((id) => !known.has(id)).slice(0, BATCH);
  if (!source || !ids.length) return;
  void source.users(ids).then((looks) => looks, () => ({} as Record<string, { layers: LookLayer[] }>)).then((looks) => {
    for (const id of ids) {
      const layers = looks[id]?.layers ?? null;
      known.set(id, layers);
      for (const done of waiting.get(id) ?? []) done(layers);
      waiting.delete(id);
    }
    if (waiting.size) timer = setTimeout(flush, 0);
  });
}

export function useOwnerLook(userId: string | null | undefined): LookLayer[] | null {
  const [layers, setLayers] = useState<LookLayer[] | null>(() => (userId ? known.get(userId) ?? null : null));
  useEffect(() => {
    if (!userId || !source) { setLayers(null); return; }
    if (known.has(userId)) { setLayers(known.get(userId) ?? null); return; }
    let live = true;
    const done = (next: LookLayer[] | null) => { if (live) setLayers(next); };
    if (!waiting.has(userId)) waiting.set(userId, new Set());
    waiting.get(userId)!.add(done);
    if (!timer) timer = setTimeout(flush, 30);
    return () => { live = false; waiting.get(userId)?.delete(done); };
  }, [userId]);
  return layers;
}
