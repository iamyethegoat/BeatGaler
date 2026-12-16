// Colores de tags (paleta estilo Apple), persistidos y compartidos entre
// todos los lugares donde se muestran tags (barra de filtro arriba,
// TagPill en BeatCard/Drawer, etc). Mismo patrón que jobStore.ts: un store
// chico fuera de React para que cualquier componente lea/escriba sin
// prop drilling.
import { useEffect, useState } from "react";

type TagColorMap = Record<string, string>; // tag (lowercase) -> hex

const STORAGE_KEY = "beatvault:tag-colors:v1";

function loadColors(): TagColorMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

let colors: TagColorMap = loadColors();
type Listener = (colors: TagColorMap) => void;
let listeners: Listener[] = [];

function persist() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(colors)); } catch { /* ignore */ }
}
function notify() {
  for (const l of listeners) l(colors);
}
function key(tag: string) { return tag.trim().toLowerCase(); }

export function getTagColor(tag: string): string | null {
  return colors[key(tag)] ?? null;
}

// hex === null limpia el color ("Ninguno")
export function setTagColor(tag: string, hex: string | null) {
  const next = { ...colors };
  if (hex) next[key(tag)] = hex; else delete next[key(tag)];
  colors = next;
  persist();
  notify();
}

function subscribeTagColors(fn: Listener): () => void {
  listeners = [...listeners, fn];
  fn(colors);
  return () => { listeners = listeners.filter(l => l !== fn); };
}

// Mapa completo — lo usa la barra de filtro para pintar todos los botones.
export function useTagColors(): TagColorMap {
  const [state, setState] = useState<TagColorMap>(colors);
  useEffect(() => subscribeTagColors(setState), []);
  return state;
}

